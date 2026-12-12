"""Compatibility adapter for native SQLite jobs and Docker render jobs."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from desktop_native.jobs import ANALYSIS_TERMINAL_ERRORS
from services.error_normalization import NormalizedError, normalize_error
from services.product_workflow import WorkflowState, map_legacy_status


ACTIVE_JOB_STATES = frozenset({"queued", "running", "cancel_requested"})
_ANALYSIS_FAILURES = (
    (("could not extract audio", "readable audio track"), NormalizedError(
        "ANALYSIS_SOURCE_AUDIO", "The source has no readable audio track.",
        "Check the original video in a player and choose a source with audio.", True,
    )),
    (("stopped reporting transcription progress", "did not finish loading"), NormalizedError(
        "ANALYSIS_WHISPER_STALLED", "Local transcription stopped reporting progress.",
        "Check the selected model or choose another speech provider before retrying.", True,
    )),
    (("no speech", "no intelligible speech"), NormalizedError(
        "ANALYSIS_NO_SPEECH", "No speech was detected in the recording.",
        "Preview the original audio to check that it contains audible speech, then retry with the appropriate source.", True,
    )),
    (("rejected its credentials", "api credentials", "provider key and permissions", "invalid api key", "unauthorized"), NormalizedError(
        "ANALYSIS_PROVIDER_AUTH", "The transcription API rejected its credentials.",
        "Check the transcription provider key and permissions in AI Settings, then retry.", True,
    )),
    (("quota", "rate limit", "too many requests"), NormalizedError(
        "ANALYSIS_PROVIDER_QUOTA", "The transcription API reached its rate or quota limit.",
        "Check the provider account or select another available transcription provider, then retry.", True,
    )),
    (("timed out", "timeout", "request in time", "time limit", "deadline"), NormalizedError(
        "ANALYSIS_TIMEOUT", "Analysis reached its time limit.",
        "Retry processing. If the same stage times out again, check the provider or choose another transcription provider.", True,
    )),
    (("whisper could not use", "runtime or model", "local whisper runtime"), NormalizedError(
        "ANALYSIS_LOCAL_MODEL", "The local Whisper runtime or model is unavailable.",
        "Verify the local runtime and selected model in AI Settings, then retry.", True,
    )),
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _job_state(status: str | None) -> str:
    normalized = str(status or "unknown")
    if normalized == "interrupted":
        return "failed"
    return normalized


def analysis_failure(error: object) -> NormalizedError:
    """Classify analysis errors using fixed copy instead of raw provider output."""
    lower = str(error or "").lower()
    for patterns, failure in _ANALYSIS_FAILURES:
        if any(pattern in lower for pattern in patterns):
            return failure
    normalized = normalize_error(error, default_code="ANALYSIS_FAILED")
    if normalized.code != "ANALYSIS_FAILED":
        return normalized
    return NormalizedError(
        normalized.code, ANALYSIS_TERMINAL_ERRORS["failed"], normalized.remediation, normalized.retryable,
    )


def normalize_job(
    job: dict[str, Any] | None,
    *,
    job_type: str | None = None,
    video_id: str | None = None,
) -> dict[str, Any] | None:
    """Return the stable Phase 8 job shape while preserving legacy fields."""

    if not job:
        return None
    status = _job_state(str(job.get("state") or job.get("status") or "unknown"))
    error = job.get("error") or job.get("message") if status == "failed" else job.get("error")
    normalized_error = normalize_error(error) if error else None
    state = status
    payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
    progress = job.get("progress_percent")
    if progress is None:
        progress = payload.get("progress_percent", payload.get("progress", 0.0))
    stage = job.get("phase") or job.get("stage") or payload.get("stage") or status
    message = job.get("message") or payload.get("message") or stage.replace("_", " ").title()
    created_at = job.get("created_at") or job.get("started_at") or _now()
    updated_at = job.get("updated_at") or created_at
    completed_at = job.get("completed_at") or job.get("finished_at")
    result = {
        **job,
        "job_id": str(job.get("job_id") or job.get("id") or ""),
        "type": str(job.get("type") or job.get("kind") or job_type or "workflow"),
        "state": state,
        "status": str(job.get("status") or state),
        "progress_percent": max(0.0, min(100.0, float(progress or 0.0))),
        "stage": str(stage),
        "message": str(message),
        "created_at": created_at,
        "updated_at": updated_at,
        "started_at": job.get("started_at") or created_at,
        "completed_at": completed_at,
        "cancellable": bool(job.get("cancellable", status in ACTIVE_JOB_STATES)),
        "retryable": bool(job.get("retryable", status in {"failed", "cancelled", "interrupted"})),
        "error_code": normalized_error.code if normalized_error else job.get("error_code"),
        "error": normalized_error.message if normalized_error else error,
        "remediation": normalized_error.remediation if normalized_error else job.get("remediation"),
        "video_id": str(job.get("video_id") or video_id) if (job.get("video_id") or video_id) else None,
    }
    return result


def pipeline_job(
    video_id: str,
    *,
    legacy_status: str,
    progress: dict[str, Any] | None = None,
    error: str | None = None,
) -> dict[str, Any]:
    progress = progress or {}
    workflow_state = map_legacy_status(video_status=legacy_status, has_source=True).value
    status = "failed" if legacy_status == "failed" else (
        "completed" if legacy_status in {"awaiting_review", "completed"} else "running"
    )
    if legacy_status == "uploaded":
        status = "queued"
    if legacy_status == "awaiting_review":
        status = "completed"
    job = {
        "job_id": f"analysis:{video_id}",
        "type": "analysis",
        "status": status,
        "state": status,
        "video_id": str(video_id),
        "progress_percent": progress.get("progress_percent", 0.0),
        "stage": progress.get("current_step", legacy_status),
        "message": progress.get("current_step_label") or "Analysis is ready for the next step.",
        "started_at": progress.get("started_at"),
        "updated_at": _now(),
        "completed_at": None,
        "cancellable": False,
        "retryable": legacy_status in {"failed", "uploaded"},
        "error_code": None,
        "error": error or progress.get("error"),
        "remediation": None,
        "workflow_state": workflow_state,
    }
    return normalize_job(job, job_type="analysis", video_id=video_id) or job


def native_job(job: dict[str, Any] | None) -> dict[str, Any] | None:
    if job and job.get("kind") == "analysis" and "checkpoints" in (job.get("result") or {}):
        return analysis_job(job)
    return normalize_job(job, job_type=(job or {}).get("kind"))


def analysis_job(job: dict[str, Any], *, progress: dict[str, Any] | None = None) -> dict[str, Any]:
    """Expose a managed attempt without its internal owner or checkpoint payloads."""
    payload = job["payload"]
    result = job["result"]
    state = job["status"]
    progress = progress or result.get("progress", {})
    stage = progress.get("current_step")
    stage = state if stage in {None, "unknown"} else stage
    message = {
        "queued": "Queued for processing",
        "cancel_requested": "Stopping processing safely",
        "completed": "Ready for teacher review",
        "interrupted": "Processing was interrupted",
        "cancelled": "Processing was cancelled",
        "failed": "Processing could not finish",
    }.get(state) or progress.get("current_step_label") or "Processing video"
    shape = normalize_job({
        "job_id": job["job_id"],
        "type": "analysis",
        "status": state,
        "video_id": payload["video_id"],
        "project_id": payload["project_id"],
        "attempt_id": job["job_id"],
        "attempt": payload["attempt"],
        "resumed_from_attempt_id": result.get("resumed_from_attempt_id"),
        "checkpoints": list(result.get("checkpoints", {})),
        "progress_percent": 100.0 if state == "completed" else progress.get("progress_percent", 0.0),
        "stage": stage,
        "message": message,
        "created_at": job["created_at"],
        "updated_at": job["updated_at"],
        "started_at": result.get("started_at"),
        "completed_at": result.get("completed_at"),
        "last_heartbeat_at": result.get("last_heartbeat_at"),
        "last_activity_at": progress.get("updated_at"),
        "cancellable": state in {"queued", "running"},
        "retryable": state in {"failed", "interrupted", "cancelled"},
        "error": job["error"],
    })
    shape["state"] = state
    shape["started_at"] = result.get("started_at")
    shape["error"] = job["error"]
    if state == "interrupted":
        shape["error_code"] = "ANALYSIS_INTERRUPTED"
        shape["remediation"] = "Resume or retry processing to continue with your existing project."
    elif state == "failed":
        failure = analysis_failure(job["error"])
        shape["error_code"] = failure.code
        shape["error"] = failure.message
        shape["remediation"] = failure.remediation
    return shape


def render_job(job: dict[str, Any] | None, *, video_id: str | None = None) -> dict[str, Any] | None:
    return normalize_job(job, job_type="export", video_id=video_id)
