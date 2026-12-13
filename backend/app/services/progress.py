"""
Pipeline Progress Tracker — tracks per-step processing status.

The desktop app polls GET /api/v1/videos/{id}/status to see
which step is currently executing, timing for each completed step,
and any errors encountered along the way.

Uses a combination of:
  - In-memory dict (fast reads during active processing)
  - Video.status DB field (durable state that survives restarts)
"""

import time
import logging
from contextvars import ContextVar
from threading import RLock
from functools import wraps
from typing import Optional, Dict
from datetime import datetime, timezone

logger = logging.getLogger(__name__)

# In-memory progress store (keyed by video_id)
_progress: Dict[str, dict] = {}
_bound_video = ContextVar("analysis_video_id", default=None)
_bound_step = ContextVar("analysis_step", default=None)
_lock = RLock()


def _locked(func):
    @wraps(func)
    def invoke(*args, **kwargs):
        with _lock:
            return func(*args, **kwargs)
    return invoke


def bind_analysis(video_id):
    _bound_video.set(str(video_id))
    _bound_step.set(None)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class PipelineStep:
    """Constants for pipeline step names."""
    QUEUED = "queued"
    EXTRACTING_AUDIO = "extracting_audio"
    TRANSCRIBING = "transcribing"
    EMBEDDING_TRANSCRIPT = "embedding_transcript"
    ANALYZING_CONTENT = "analyzing_content"
    ANALYZING_FLUENCY = "analyzing_fluency"
    ANALYZING_VISUAL = "analyzing_visual"
    PLANNING_EDITS = "planning_edits"
    AWAITING_REVIEW = "awaiting_review"
    RENDERING = "rendering"
    COMPLETED = "completed"
    FAILED = "failed"

    # Ordered list for progress percentage calculation
    ALL_STEPS = [
        QUEUED,
        EXTRACTING_AUDIO,
        TRANSCRIBING,
        EMBEDDING_TRANSCRIPT,
        ANALYZING_CONTENT,
        ANALYZING_FLUENCY,   # runs parallel with visual
        ANALYZING_VISUAL,    # runs parallel with fluency
        PLANNING_EDITS,
        AWAITING_REVIEW,
    ]

    # Human-readable labels for the desktop app
    LABELS = {
        QUEUED: "Queued for processing",
        EXTRACTING_AUDIO: "Extracting audio from video...",
        TRANSCRIBING: "Transcribing speech to text...",
        EMBEDDING_TRANSCRIPT: "Building knowledge base from transcript...",
        ANALYZING_CONTENT: "Analyzing educational content (Agent 2)...",
        ANALYZING_FLUENCY: "Analyzing delivery signals and pauses (Agent 3)...",
        ANALYZING_VISUAL: "Detecting slide changes (Agent 4)...",
        PLANNING_EDITS: "Generating edit plan (Agent 5)...",
        AWAITING_REVIEW: "Ready for teacher review",
        RENDERING: "Rendering final video...",
        COMPLETED: "Complete!",
        FAILED: "Processing failed",
    }


# Extraction is the first portion of transcription. Parallel stages earn
# their own weights. Only the committed review handoff can earn the final 3%.
WEIGHTS = {
    PipelineStep.TRANSCRIBING: 40, PipelineStep.EMBEDDING_TRANSCRIPT: 8,
    PipelineStep.ANALYZING_CONTENT: 15, PipelineStep.ANALYZING_FLUENCY: 10,
    PipelineStep.ANALYZING_VISUAL: 15, PipelineStep.PLANNING_EDITS: 9,
    PipelineStep.AWAITING_REVIEW: 3,
}


@_locked
def report_activity(message: str, *, fraction=None, provider=None, model=None,
                    processed_seconds=None, total_seconds=None, step=None):
    prog = _progress.get(_bound_video.get())
    step = step or _bound_step.get()
    if not prog or step not in prog["_step_start_times"] or prog.get("_ended"):
        return
    prev = prog["step_progress"].get(step, {})
    now = _utc_now_iso()
    detail = dict(prev, message=message, updated_at=now)
    if provider and provider != prev.get("provider"):
        # The new provider has its own clock and media position.
        detail = dict(message=message, updated_at=now, provider=provider)
        prog["_rate"].pop(step, None)
    if model:
        detail["model"] = model
    if fraction is not None:
        detail["fraction"] = max(0., min(float(fraction), .999))
    if fraction is not None and processed_seconds is None and .05 <= detail["fraction"] < .999:
        elapsed = time.time() - prog["_step_start_times"][step]
        if elapsed > 3:
            remaining = elapsed * (1 - detail["fraction"]) / detail["fraction"]
            old = prev.get("eta_seconds")
            detail["eta_seconds"] = round(remaining if old is None else .35 * old + .65 * remaining)
    if total_seconds and total_seconds > 0:
        detail["total_seconds"] = total_seconds
    if processed_seconds is not None:
        detail["processed_seconds"] = max(0, processed_seconds)
        old = prog["_rate"].get(step)
        if not old or processed_seconds < old[0]:
            prog["_rate"][step] = (processed_seconds, time.monotonic())
            detail.pop("eta_seconds", None)
        elif processed_seconds > old[0] and total_seconds:
            elapsed = time.monotonic() - old[1]
            if elapsed >= 1:
                speed = (processed_seconds - old[0]) / elapsed
                detail["eta_seconds"] = round(max(0, total_seconds - processed_seconds) / speed)
                detail["speed"] = round(speed, 3)
    prog["step_progress"][step] = detail
    prog["updated_at"] = now


@_locked
def warn_analysis(message):
    prog = _progress.get(_bound_video.get())
    if prog and message not in prog["warnings"]:
        prog["warnings"].append(message)


@_locked
def init_progress(video_id: str):
    """Initialize progress tracking for a new pipeline run."""
    bind_analysis(video_id)
    _progress[video_id] = {
        "step_progress": {}, "warnings": [], "_rate": {}, "updated_at": _utc_now_iso(),
        "video_id": video_id,
        "current_step": PipelineStep.QUEUED,
        "steps_completed": [],
        "steps_failed": {},
        "steps_timing": {},
        "started_at": _utc_now_iso(),
        "error": None,
        "_step_start_times": {},
    }
    logger.info(f"Pipeline progress initialized for {video_id}")


@_locked
def start_step(video_id: str, step: str):
    """Mark a step as started."""
    prog = _progress.get(video_id)
    if not prog:
        init_progress(video_id)
        prog = _progress[video_id]

    prog["current_step"] = step
    _bound_step.set(step)
    prog["updated_at"] = _utc_now_iso()
    prog.setdefault("_step_start_times", {})[step] = time.time()
    logger.info(f"Pipeline [{video_id[:8]}...] → {PipelineStep.LABELS.get(step, step)}")


@_locked
def complete_step(video_id: str, step: str, result: Optional[dict] = None):
    """Mark a step as completed with timing."""
    prog = _progress.get(video_id)
    if not prog:
        return

    started_at = prog.setdefault("_step_start_times", {}).pop(step, None)
    elapsed = round(time.time() - started_at, 2) if started_at else 0.0

    if step not in prog["steps_completed"]:
        prog["steps_completed"].append(step)
    prog["updated_at"] = _utc_now_iso()
    if step == PipelineStep.AWAITING_REVIEW:
        prog["_ended"] = time.time()
    elif prog["_step_start_times"]:
        prog["current_step"] = next(iter(prog["_step_start_times"]))
    prog.setdefault("steps_failed", {}).pop(step, None)
    prog["steps_timing"][step] = {
        "elapsed_seconds": elapsed,
        "completed_at": _utc_now_iso(),
    }

    # Attach key metrics from result if available
    if result and isinstance(result, dict):
        summary = {}
        for key in ["word_count", "segment_count", "segments_analyzed",
                     "total_fillers", "scenes_detected", "segments_keep",
                     "segments_cut", "time_saved_seconds", "provider",
                     "transcription_route", "batches_attempted",
                     "batches_failed", "fallback_segments", "pauses_detected",
                     "segments_updated", "chat_provider", "model",
                     "analysis_source", "structure_reference_count",
                     "vision_provider", "skip_reason", "chunks_embedded", "planning_status",
                     "degraded_reason", "coverage", "retrieval_count"]:
            if key in result:
                summary[key] = result[key]
        if summary:
            prog["steps_timing"][step]["summary"] = summary

    logger.info(f"Pipeline [{video_id[:8]}...] ✓ {step} ({elapsed:.1f}s)")


@_locked
def fail_step(video_id: str, step: str, error: str):
    """Mark a step as failed."""
    prog = _progress.get(video_id)
    if not prog:
        return

    prog["current_step"] = PipelineStep.FAILED
    prog["_ended"] = time.time()
    prog["updated_at"] = _utc_now_iso()
    prog["error"] = f"[{step}] {error}"
    started_at = prog.setdefault("_step_start_times", {}).pop(step, None)
    elapsed = round(prog["_ended"] - started_at, 2) if started_at else 0.0
    failure = {
        "error": error,
        "elapsed_seconds": elapsed,
        "failed_at": _utc_now_iso(),
    }
    prog.setdefault("steps_failed", {})[step] = failure
    prog.setdefault("steps_timing", {})[step] = failure
    logger.error(f"Pipeline [{video_id[:8]}...] ✗ {step}: {error}")


@_locked
def get_progress(video_id: str) -> dict:
    """
    Get current progress for a video.

    Returns a clean dict suitable for the desktop app:
    {
        "video_id": "...",
        "current_step": "analyzing_content",
        "current_step_label": "Analyzing educational content (Agent 2)...",
        "progress_percent": 55.0,
        "steps_completed": ["queued", "extracting_audio", "transcribing", ...],
        "steps_timing": { "transcribing": {"elapsed_seconds": 12.5}, ... },
        "total_elapsed_seconds": 45.2,
        "error": null
    }
    """
    prog = _progress.get(video_id)
    if not prog:
        return {
            "video_id": video_id,
            "current_step": "queued",
            "current_step_label": "Waiting for processing status",
            "progress_percent": 0.0,
            "steps_completed": [],
            "steps_failed": {},
            "steps_timing": {},
            "total_elapsed_seconds": 0,
            "error": None,
        }

    active = [] if prog.get("_ended") else list(prog["_step_start_times"])
    details = prog["step_progress"]
    settled = set(prog["steps_completed"])
    progress_pct = sum(w * (1 if k in settled else details.get(k, {}).get("fraction", 0))
                       for k, w in WEIGHTS.items())
    if PipelineStep.AWAITING_REVIEW in prog["steps_completed"]:
        progress_pct = 100.
    else:
        progress_pct = min(97., round(progress_pct, 1))

    current = prog.get("current_step", "unknown")
    step_started_at = prog.setdefault("_step_start_times", {}).get(current)
    current_step_elapsed = round(prog.get("_ended", time.time()) - step_started_at, 2) if step_started_at else 0.0
    started_at_epoch = _parse_iso_epoch(prog.get("started_at"))
    total_elapsed = prog.get("_ended", time.time()) - started_at_epoch if started_at_epoch else sum(
        t.get("elapsed_seconds", 0) for t in prog.get("steps_timing", {}).values()
    ) + current_step_elapsed

    return {
        "video_id": video_id,
        "current_step": current,
        "current_step_label": PipelineStep.LABELS.get(current, current),
        "progress_percent": progress_pct,
        "step_progress": {**details, **{key: {**details.get(key, {}),
                          "elapsed_seconds": round(max(0., time.time() - prog["_step_start_times"][key]), 1)}
                          for key in active}},
        "active_steps": active,
        "updated_at": prog["updated_at"],
        "warnings": list(prog["warnings"]),
        "eta_seconds": details.get(current, {}).get("eta_seconds") if current in active else None,
        "steps_completed": list(prog.get("steps_completed", [])),
        "steps_failed": dict(prog.get("steps_failed", {})),
        "steps_timing": {
            k: {sk: sv for sk, sv in v.items() if not sk.startswith("_")}
            for k, v in prog.get("steps_timing", {}).items()
        },
        "total_elapsed_seconds": round(max(0.0, total_elapsed), 2),
        "current_step_elapsed_seconds": current_step_elapsed,
        "started_at": prog.get("started_at"),
        "error": prog.get("error"),
    }


def _parse_iso_epoch(value: object) -> float | None:
    if not value:
        return None
    try:
        text = str(value).replace("Z", "+00:00")
        return datetime.fromisoformat(text).timestamp()
    except (TypeError, ValueError):
        return None


@_locked
def cleanup_progress(video_id: str):
    """Remove progress data after pipeline completes (free memory)."""
    _progress.pop(video_id, None)
