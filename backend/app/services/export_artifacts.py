"""Evaluation and demo artifact helpers for rendered lecture exports."""

from __future__ import annotations

import json
import math
import os
import csv
import re
import tempfile
import zipfile
from datetime import UTC, datetime
from pathlib import Path, PurePath
from types import SimpleNamespace
from typing import Any, Callable, Iterable
from services.transcript_exports import TRANSCRIPT_EXPORT_FORMATS
from services.transcript_edit_decisions import build_synced_timeline_plan


EXPORT_ARTIFACT_SCHEMA_VERSION = "phase9.evaluation-artifacts.v1"

ARTIFACT_LABELS = {
    **{kind: label for kind, _suffix, _media_type, label in TRANSCRIPT_EXPORT_FORMATS.values()},
    "edited_video": "Edited video",
    "audio_only": "Audio-only export",
    "subtitles_srt": "Captions (SRT)",
    "subtitles_vtt": "Captions (VTT)",
    "transcript_srt": "Transcript captions (SRT)",
    "transcript_vtt": "Transcript captions (VTT)",
    "chapters": "Chapter markers",
    "plan_json": "Edit plan JSON",
    "quality_report": "Quality report JSON",
    "mode_comparison_json": "API/local/hybrid comparison JSON",
    "mode_comparison_markdown": "API/local/hybrid comparison summary",
    "editing_evidence_json": "Editing evidence JSON",
    "editing_evidence_markdown": "Editing evidence summary",
    "before_after_comparison_json": "Before/after comparison JSON",
    "timeline_decisions_json": "Timeline decisions JSON",
    "timeline_decisions_csv": "Timeline decisions CSV",
    "provider_mode_trace_json": "AI provider mode trace JSON",
    "metrics_summary_json": "Metrics summary JSON",
    "generated_evidence_index_json": "Generated evidence file index JSON",
}

MEDIA_TYPES = {
    ".csv": "text/csv",
    ".json": "application/json",
    ".md": "text/markdown",
    ".mp4": "video/mp4",
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".srt": "application/x-subrip",
    ".txt": "text/plain",
    ".vtt": "text/vtt",
    ".wav": "audio/wav",
    ".zip": "application/zip",
}


_LOCAL_PATH_START = r"(?:file:(?:/{1,3}|\\)|[A-Za-z]:[/\\]|\\{2}|//|/)"
_QUOTED_LOCAL_PATH = re.compile(
    rf"""(?P<quote>["'`])(?P<path>{_LOCAL_PATH_START}[^\r\n]+?)(?P=quote)""",
    re.IGNORECASE,
)
_PATH_WORD = r"""[^\s/\\<>"'`|;,()[\]{}]+"""
_PATH_COMPONENT = rf"(?:{_PATH_WORD}[ ])*{_PATH_WORD}"
_LOCAL_PATH_IN_TEXT = re.compile(
    rf"(?<![\w.:/\\<]){_LOCAL_PATH_START}(?:{_PATH_COMPONENT}[/\\]+)*"
    rf"(?:{_PATH_COMPONENT}\.[A-Za-z0-9]{{1,12}}\b|{_PATH_WORD})",
    re.IGNORECASE,
)
_LOCAL_PATH_VALUE = re.compile(rf"^{_LOCAL_PATH_START}", re.IGNORECASE)


def _portable_filename(path: str) -> str:
    name = re.split(r"[/\\]+", path.rstrip("/\\"))[-1]
    if name in {"", ".", ".."} or re.fullmatch(r"[A-Za-z]:", name):
        return "[local path]"
    return name


def _portable_text(text: str) -> str:
    text = _QUOTED_LOCAL_PATH.sub(
        lambda match: match["quote"] + _portable_filename(match["path"]) + match["quote"],
        text,
    )
    return _LOCAL_PATH_IN_TEXT.sub(lambda match: _portable_filename(match[0]), text)


def shareable_value(value: Any) -> Any:
    """Return a copy suitable for sharing, retaining portable names and identifiers."""
    if isinstance(value, PurePath):
        value = str(value)
    if isinstance(value, str):
        if _LOCAL_PATH_VALUE.match(value) and "\n" not in value and "\r" not in value:
            return _portable_filename(value)
        return _portable_text(value)
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            portable_key = shareable_value(key)
            if portable_key != key:
                suffix = 2
                original = portable_key
                while portable_key in result or portable_key in value:
                    portable_key = f"{original} ({suffix})"
                    suffix += 1
            result[portable_key] = shareable_value(item)
        return result
    if isinstance(value, (list, tuple)):
        return [shareable_value(item) for item in value]
    return value


def finalize_exported_plan(payload: dict[str, Any]) -> dict[str, Any]:
    """Align the published estimates to the synchronized timeline in this export."""
    synchronization = dict_value(payload.get("transcript_edit_sync"))
    duration = dict_value(synchronization.get("export_plan")).get("estimated_output_duration_seconds")
    if duration is None:
        return payload

    def with_duration(values: Any, key: str, historical_key: str) -> dict[str, Any]:
        result = dict(dict_value(values))
        previous = result.get(key)
        if previous is not None and previous != duration:
            result.setdefault(historical_key, previous)
        result[key] = duration
        return result

    editable_payload = dict(dict_value(payload.get("edit_plan_payload")))
    editable_payload["summary"] = with_duration(
        editable_payload.get("summary"), "estimated_duration_seconds", "pre_sync_estimated_duration_seconds",
    )
    export_metadata = with_duration(
        editable_payload.get("export_metadata") or payload.get("export_metadata"),
        "estimated_output_duration_seconds", "pre_sync_estimated_output_duration_seconds",
    )
    if isinstance(export_metadata.get("render"), dict):
        export_metadata["render"] = with_duration(
            export_metadata["render"],
            "estimated_output_duration_seconds", "pre_sync_estimated_output_duration_seconds",
        )
    editable_payload["export_metadata"] = export_metadata
    return {
        **payload,
        "plan": with_duration(payload.get("plan"), "estimated_duration", "pre_sync_estimated_duration"),
        "edit_plan_payload": editable_payload,
        "export_metadata": export_metadata,
    }


def shareable_artifact_bytes(data: bytes, filename: str, kind: str) -> bytes:
    """Sanitize a retained text export without rewriting any local source file."""
    extension = Path(filename).suffix.lower()
    if extension == ".json":
        document = json.loads(data)
        final = finalize_exported_plan(document) if kind == "plan_json" and isinstance(document, dict) else document
        portable = shareable_value(final)
        if document == portable:
            return data
        return (json.dumps(portable, indent=2) + "\n").encode("utf-8")
    content = data.decode("utf-8")
    portable = _portable_text(content)
    return data if portable == content else portable.encode("utf-8")


def artifact_records(artifact_paths: dict[str, str | None], *, pending: set[str] | None = None) -> list[dict[str, Any]]:
    """Return stable artifact metadata for export manifests and edit-plan JSON."""
    records: list[dict[str, Any]] = []
    for kind, path in artifact_paths.items():
        if path and pending and kind in pending:
            available, size = True, None
        else:
            try:
                size = os.path.getsize(path) if path else None
            except FileNotFoundError:
                size = None
            available = size is not None
        records.append(
            {
                "kind": kind,
                "label": ARTIFACT_LABELS.get(kind, kind.replace("_", " ").title()),
                "path": path,
                "filename": os.path.basename(path) if path else None,
                "media_type": media_type_for_path(path),
                "available": available,
                "size_bytes": size,
            }
        )
    return records


def media_type_for_path(path: str | None) -> str:
    if not path:
        return "application/octet-stream"
    return MEDIA_TYPES.get(Path(path).suffix.lower(), "application/octet-stream")


def write_json_artifact(path: str, payload: dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(shareable_value(payload), handle, indent=2, default=str)


def write_text_artifact(path: str, content: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(_portable_text(content))


def write_csv_artifact(path: str, rows: Iterable[dict[str, Any]], fieldnames: list[str]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow(shareable_value(row))


def build_editing_evidence_artifact(
    *,
    video: Any,
    plan: Any,
    segments: Iterable[Any],
    transcript: Any | None,
    plan_payload: dict[str, Any],
    quality_report: dict[str, Any],
    artifact_manifest: list[dict[str, Any]],
    render_metadata: dict[str, Any] | None = None,
    mode_comparison: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a compact evidence payload for reviewing edits and export quality."""
    segment_list = list(segments)
    teacher_modified = sum(1 for segment in segment_list if bool(getattr(segment, "is_teacher_modified", False)))
    teacher_overrides = sum(
        1
        for segment in segment_list
        if bool(getattr(segment, "is_teacher_modified", False))
        and getattr(segment, "teacher_action", None) != getattr(segment, "action", None)
    )
    total_segments = len(segment_list)
    override_rate = round(teacher_overrides / total_segments, 4) if total_segments else 0.0

    export_metadata = dict_value(plan_payload.get("export_metadata"))
    selected_preset = dict_value(export_metadata.get("selected_preset"))
    evaluation_metrics = dict_value(quality_report.get("evaluation_metrics"))
    evaluation_summary = dict_value(evaluation_metrics.get("summary"))
    before_after = build_before_after_comparison(
        video=video,
        plan=plan,
        segments=segment_list,
        plan_payload=plan_payload,
        quality_report=quality_report,
    )
    timeline_decisions = build_timeline_decisions_artifact(
        segments=segment_list,
        plan_payload=plan_payload,
        quality_report=quality_report,
    )
    metrics_summary = build_metrics_summary_artifact(quality_report)
    provider_trace = build_provider_mode_trace(
        transcript=transcript,
        plan_payload=plan_payload,
        quality_report=quality_report,
        mode_comparison=mode_comparison,
    )

    return {
        "schema_version": EXPORT_ARTIFACT_SCHEMA_VERSION,
        "generated_at": utc_now(),
        "purpose": "editing_decision_audit",
        "video": {
            "id": str(getattr(video, "id", "")),
            "filename": getattr(video, "original_filename", None),
            "duration_seconds": getattr(video, "duration_seconds", None),
            "resolution": getattr(video, "resolution", None),
            "fps": getattr(video, "fps", None),
            "status": enum_value(getattr(video, "status", None)),
        },
        "provider_trace": provider_trace,
        "metrics_summary": {
            "original_duration_seconds": quality_report.get("original_duration_seconds"),
            "estimated_duration_seconds": quality_report.get("estimated_duration_seconds"),
            "actual_output_duration_seconds": quality_report.get("actual_output_duration_seconds"),
            "time_saved_seconds": quality_report.get("time_saved_seconds"),
            "reduction_percent": quality_report.get("reduction_percent"),
            "total_segments": total_segments,
            "teacher_modifications": teacher_modified,
            "teacher_overrides": teacher_overrides,
            "teacher_override_rate": override_rate,
            "transcript_cut_count": dict_value(quality_report.get("transcript_edit_sync")).get("transcript_cut_count"),
            "transcription_accuracy_proxy_score": evaluation_summary.get("transcription_accuracy_proxy_score"),
            "processing_time_seconds": evaluation_summary.get("processing_time_seconds"),
            "estimated_cost_usd": evaluation_summary.get("estimated_cost_usd"),
            "filler_removal_rate": evaluation_summary.get("filler_removal_rate"),
            "dead_air_removal_rate": evaluation_summary.get("dead_air_removal_rate"),
            "segment_quality_score": evaluation_summary.get("segment_quality_score"),
            "layout_correctness_score": evaluation_summary.get("layout_correctness_score"),
        },
        "before_after_comparison": before_after,
        "editing_summary": dict_value(quality_report.get("transcript_edit_sync")).get("editing_summary", {}),
        "layout_review": dict_value(plan_payload.get("metadata")).get("layout_review"),
        "layout_review_acknowledgement": export_metadata.get("layout_review_acknowledgement"),
        "timeline_decisions": timeline_decisions,
        "editing_metrics_summary": metrics_summary,
        "evaluation_metrics": evaluation_metrics,
        "decision_audit": [
            {
                "segment_index": getattr(segment, "segment_index", None),
                "start_time": getattr(segment, "start_time", None),
                "end_time": getattr(segment, "end_time", None),
                "topic": getattr(segment, "topic_label", None),
                "ai_action": enum_value(getattr(segment, "action", None)),
                "ai_confidence": getattr(segment, "action_confidence", None),
                "ai_reason": getattr(segment, "action_reason", None),
                "teacher_action": enum_value(getattr(segment, "teacher_action", None)),
                "teacher_note": getattr(segment, "teacher_note", None),
                "final_action": enum_value(getattr(segment, "teacher_action", None) or getattr(segment, "action", None)),
            }
            for segment in segment_list
        ],
        "chapters": list(plan_payload.get("chapters") or []),
        "sections": list(plan_payload.get("sections") or []),
        "caption_policy": next(
            (
                action
                for action in plan_payload.get("polish_actions", [])
                if isinstance(action, dict) and action.get("kind") == "caption_policy"
            ),
            {},
        ),
        "render_metadata": render_metadata or dict_value(dict_value(plan_payload.get("export_metadata")).get("render")),
        "quality_report": quality_report,
        "artifact_manifest": artifact_manifest,
        "generated_evidence_files": build_generated_evidence_index(artifact_manifest),
        "reproducibility": {
            "edit_plan_id": str(getattr(plan, "id", "")),
            "edit_plan_schema_version": plan_payload.get("schema_version"),
            "export_metadata": export_metadata,
        },
    }


def build_evidence_markdown(evidence: dict[str, Any]) -> str:
    """Build a human-readable summary for demos and supervisor review."""
    evidence = shareable_value(evidence)
    video = dict_value(evidence.get("video"))
    metrics = dict_value(evidence.get("metrics_summary"))
    provider = dict_value(evidence.get("provider_trace"))
    before_after = dict_value(evidence.get("before_after_comparison"))
    editing = dict_value(evidence.get("editing_summary"))
    artifacts = list(evidence.get("artifact_manifest") or [])
    chapters = list(evidence.get("chapters") or [])

    lines = [
        "# AI Video Editor Evidence Summary",
        "",
        f"Generated: {evidence.get('generated_at')}",
        "",
        "## Source",
        "",
        f"- Video: {video.get('filename') or video.get('id')}",
        f"- Duration: {format_seconds(metrics.get('original_duration_seconds'))}",
        f"- Resolution: {video.get('resolution') or 'unknown'}",
        f"- Processing mode used: {provider.get('processing_mode') or 'unknown'}",
        "",
        "## Editing Outcome",
        "",
        f"- Estimated edited duration: {format_seconds(metrics.get('estimated_duration_seconds'))}",
        f"- Actual output duration: {format_seconds(metrics.get('actual_output_duration_seconds'))}",
        f"- Time saved: {format_seconds(metrics.get('time_saved_seconds'))}",
        f"- Reduction: {metrics.get('reduction_percent', 0)}%",
        f"- Kept timeline: {format_seconds(dict_value(before_after.get('after')).get('kept_duration_seconds'))}",
        f"- Removed timeline: {format_seconds(dict_value(before_after.get('after')).get('removed_duration_seconds'))}",
        f"- Teacher overrides: {metrics.get('teacher_overrides', 0)} of {metrics.get('total_segments', 0)} segments",
        f"- Transcript cuts: {metrics.get('transcript_cut_count') or 0}",
        f"- Silence cuts: {editing.get('silence_cut_count', 0)}",
        f"- Whole segment cuts: {editing.get('whole_segment_cut_count', 0)}",
        f"- Total active edits: {editing.get('total_edit_count', 0)}",
        f"- Transcription accuracy proxy: {format_score(metrics.get('transcription_accuracy_proxy_score'))}",
        f"- Processing time: {format_seconds(metrics.get('processing_time_seconds')) if metrics.get('processing_time_seconds') is not None else 'n/a'}",
        f"- Estimated cost: {format_usd(metrics.get('estimated_cost_usd'))}",
        f"- Segment quality score: {format_score(metrics.get('segment_quality_score'))}",
        f"- Layout correctness score: {format_score(metrics.get('layout_correctness_score'))}",
        "",
        "## AI Trace",
        "",
        f"- Processing mode: {provider.get('processing_mode') or 'unknown'}",
        f"- Transcription provider: {provider.get('transcription_provider') or 'unknown'}",
        f"- Transcript language: {provider.get('transcript_language') or 'unknown'}",
        f"- Plan source: {provider.get('plan_source') or 'unknown'}",
        f"- Export preset: {provider.get('selected_preset_id') or 'unknown'}",
        "",
        "## Chapters",
        "",
    ]

    if chapters:
        for chapter in chapters[:20]:
            if isinstance(chapter, dict):
                label = chapter.get("label") or chapter.get("title") or "Chapter"
                timestamp = chapter.get("formatted") or format_seconds(chapter.get("timestamp"))
                lines.append(f"- {timestamp}: {label}")
    else:
        lines.append("- No chapter records were available in the edit plan.")

    lines.extend(["", "## Exported Artifacts", ""])
    for artifact in artifacts:
        if not isinstance(artifact, dict):
            continue
        status = "available" if artifact.get("available") else "missing"
        lines.append(f"- {artifact.get('label') or artifact.get('kind')}: {artifact.get('filename') or 'not generated'} ({status})")

    lines.append("")
    return "\n".join(lines)


def build_before_after_comparison(
    *,
    video: Any,
    plan: Any,
    segments: Iterable[Any],
    plan_payload: dict[str, Any],
    quality_report: dict[str, Any],
) -> dict[str, Any]:
    """Summarize the source timeline versus the edited/exported timeline."""
    segment_list = list(segments or [])
    original_duration = first_number(
        quality_report.get("original_duration_seconds"),
        getattr(plan, "original_duration", None),
        getattr(video, "duration_seconds", None),
        sum(segment_duration(segment) for segment in segment_list),
    ) or 0.0
    estimated_duration = first_number(quality_report.get("estimated_duration_seconds"))
    if estimated_duration is None:
        sync_plan = build_synced_timeline_plan(
            plan=plan,
            segments=segment_list,
            duration_seconds=getattr(video, "duration_seconds", None),
        )
        estimated_duration = sync_plan["export_plan"]["estimated_output_duration_seconds"]
    actual_duration = first_number(quality_report.get("actual_output_duration_seconds"))
    removed_duration = max(0.0, original_duration - estimated_duration)
    action_summary = summarize_segment_actions(segment_list)
    transcript_sync = dict_value(quality_report.get("transcript_edit_sync"))

    return {
        "schema_version": EXPORT_ARTIFACT_SCHEMA_VERSION,
        "before": {
            "duration_seconds": round(original_duration, 3),
            "segment_count": len(segment_list),
            "filename": getattr(video, "original_filename", None),
            "resolution": getattr(video, "resolution", None),
            "fps": getattr(video, "fps", None),
        },
        "after": {
            "estimated_duration_seconds": round(estimated_duration, 3),
            "actual_output_duration_seconds": round(actual_duration, 3) if actual_duration is not None else None,
            "kept_duration_seconds": round(estimated_duration, 3),
            "removed_duration_seconds": round(removed_duration, 3),
            "reduction_percent": round((removed_duration / original_duration * 100.0), 3) if original_duration else 0.0,
            "segments_kept": action_summary["segments_kept"],
            "segments_cut": action_summary["segments_cut"],
            "segments_shortened": action_summary["segments_shortened"],
            "segments_highlighted": action_summary["segments_highlighted"],
            "transcript_cut_count": transcript_sync.get("transcript_cut_count"),
            "transcript_cut_duration_seconds": transcript_sync.get("transcript_cut_duration_seconds"),
            "editing_summary": transcript_sync.get("editing_summary"),
        },
        "comparison": {
            "time_saved_seconds": quality_report.get("time_saved_seconds"),
            "reduction_percent": quality_report.get("reduction_percent"),
            "teacher_override_rate": quality_report.get("teacher_override_rate"),
            "caption_policy": next(
                (
                    action
                    for action in plan_payload.get("polish_actions", [])
                    if isinstance(action, dict) and action.get("kind") == "caption_policy"
                ),
                {},
            ),
            "selected_preset": dict_value(dict_value(plan_payload.get("export_metadata")).get("selected_preset")),
        },
    }


def build_timeline_decisions_artifact(
    *,
    segments: Iterable[Any],
    plan_payload: dict[str, Any],
    quality_report: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a product review-friendly timeline decision audit from AI and teacher actions."""
    rows = build_timeline_decision_rows(segments=segments, plan_payload=plan_payload, quality_report=quality_report)
    counts: dict[str, int] = {}
    for row in rows:
        action = str(row.get("final_action") or "unknown")
        counts[action] = counts.get(action, 0) + 1
    return {
        "schema_version": EXPORT_ARTIFACT_SCHEMA_VERSION,
        "decision_count": len(rows),
        "action_distribution": counts,
        "edit_decision_count": len([item for item in plan_payload.get("edit_decisions", []) if isinstance(item, dict)]),
        "rows": rows,
    }


def build_timeline_decision_rows(
    *,
    segments: Iterable[Any],
    plan_payload: dict[str, Any],
    quality_report: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    segment_list = list(segments)
    source_duration = first_number(dict_value(quality_report or {}).get("original_duration_seconds"))
    if source_duration is None or not math.isfinite(source_duration):
        endpoints = [first_number(getattr(segment, "end_time", None)) for segment in segment_list]
        source_duration = max((end for end in endpoints if end is not None and math.isfinite(end)), default=0.0)
    sync_plan = build_synced_timeline_plan(
        plan=SimpleNamespace(plan_json=plan_payload, original_duration=source_duration),
        segments=segment_list,
        duration_seconds=source_duration,
    )
    ranges_by_segment: dict[str, list[dict[str, Any]]] = {}
    for playable in sync_plan["playable_ranges"]:
        if playable.get("speech", True):
            ranges_by_segment.setdefault(str(playable["segment_id"]), []).append(playable)

    def source_span_duration(segment: Any) -> float | None:
        start = first_number(getattr(segment, "start_time", None))
        end = first_number(getattr(segment, "end_time", None))
        if start is None or end is None or not math.isfinite(start) or not math.isfinite(end):
            return None
        return round(max(0.0, end - start), 3)

    rows = [
        {
            "kind": "segment",
            "decision_id": str(getattr(segment, "id", "")),
            "segment_index": getattr(segment, "segment_index", None),
            "start_time": getattr(segment, "start_time", None),
            "end_time": getattr(segment, "end_time", None),
            "duration_seconds": source_span_duration(segment),
            "stored_duration_seconds": getattr(segment, "duration", None),
            "topic": getattr(segment, "topic_label", None),
            "summary": getattr(segment, "summary", None),
            "ai_action": enum_value(getattr(segment, "action", None)),
            "ai_confidence": getattr(segment, "action_confidence", None),
            "ai_reason": getattr(segment, "action_reason", None),
            "teacher_action": enum_value(getattr(segment, "teacher_action", None)),
            "teacher_note": getattr(segment, "teacher_note", None),
            "final_action": final_action(segment),
            "included_in_output": bool(ranges_by_segment.get(str(getattr(segment, "id", "")))),
            "output_ranges_json": json.dumps(ranges_by_segment.get(str(getattr(segment, "id", "")), [])),
        }
        for segment in segment_list
    ]

    for decision in plan_payload.get("edit_decisions", []) or []:
        if not isinstance(decision, dict):
            continue
        rows.append(
            {
                "kind": decision.get("kind") or "edit_decision",
                "decision_id": decision.get("id"),
                "segment_index": ",".join(str(item) for item in decision.get("segment_indexes", [])),
                "start_time": decision.get("start_time"),
                "end_time": decision.get("end_time"),
                "duration_seconds": decision.get("duration"),
                "topic": None,
                "summary": decision.get("text"),
                "ai_action": decision.get("source"),
                "ai_confidence": None,
                "ai_reason": decision.get("trim_source"),
                "teacher_action": decision.get("action"),
                "teacher_note": decision.get("teacher_note"),
                "final_action": decision.get("action"),
                "included_in_output": decision.get("action") not in {"cut", "remove"},
                "output_ranges_json": "[]",
            }
        )
    return rows


TIMELINE_DECISION_CSV_FIELDS = [
    "kind",
    "decision_id",
    "segment_index",
    "start_time",
    "end_time",
    "duration_seconds",
    "topic",
    "summary",
    "ai_action",
    "ai_confidence",
    "ai_reason",
    "teacher_action",
    "teacher_note",
    "final_action",
    "included_in_output",
    "output_ranges_json",
    "stored_duration_seconds",
]


def build_provider_mode_trace(
    *,
    transcript: Any | None,
    plan_payload: dict[str, Any],
    quality_report: dict[str, Any],
    mode_comparison: dict[str, Any] | None = None,
) -> dict[str, Any]:
    metadata = dict_value(plan_payload.get("metadata"))
    export_metadata = dict_value(plan_payload.get("export_metadata"))
    evaluation_metrics = dict_value(quality_report.get("evaluation_metrics"))
    cost = dict_value(evaluation_metrics.get("cost"))
    selected_preset = dict_value(export_metadata.get("selected_preset"))
    mode = first_text(
        dict_value(mode_comparison).get("current_mode"),
        metadata.get("processing_mode"),
        export_metadata.get("processing_mode"),
        cost.get("processing_mode"),
    )
    provider_name = str(getattr(transcript, "asr_provider", "") or "").lower()
    if not mode and any(key in provider_name for key in ("local", "whisper-cpp", "synthetic")):
        mode = "local"
    elif not mode and provider_name:
        mode = "api"
    mode = mode or "unknown"

    return {
        "schema_version": EXPORT_ARTIFACT_SCHEMA_VERSION,
        "processing_mode": mode,
        "transcription_provider": getattr(transcript, "asr_provider", None) if transcript else None,
        "transcript_language": getattr(transcript, "language", None) if transcript else None,
        "plan_source": metadata.get("source"),
        "created_by": metadata.get("created_by"),
        "selected_preset_id": selected_preset.get("id"),
        "provider_cost": cost,
        "mode_comparison_current_mode": dict_value(mode_comparison).get("current_mode"),
        "mode_comparison_recommendation": dict_value(dict_value(mode_comparison).get("comparison")).get("recommended_mode"),
        "stage_matrix": dict_value(mode_comparison).get("stage_matrix"),
        "workflow": dict_value(mode_comparison).get("workflow"),
    }


def build_metrics_summary_artifact(quality_report: dict[str, Any]) -> dict[str, Any]:
    metrics = dict_value(quality_report.get("evaluation_metrics"))
    summary = dict_value(metrics.get("summary"))
    return {
        "schema_version": EXPORT_ARTIFACT_SCHEMA_VERSION,
        "video_id": quality_report.get("video_id"),
        "video_filename": quality_report.get("video_filename"),
        "duration": {
            "original_seconds": quality_report.get("original_duration_seconds"),
            "estimated_output_seconds": quality_report.get("estimated_duration_seconds"),
            "actual_output_seconds": quality_report.get("actual_output_duration_seconds"),
            "time_saved_seconds": quality_report.get("time_saved_seconds"),
            "reduction_percent": quality_report.get("reduction_percent"),
        },
        "processing": {
            "processing_time_seconds": summary.get("processing_time_seconds") or quality_report.get("processing_time_seconds"),
            "estimated_cost_usd": summary.get("estimated_cost_usd") or quality_report.get("estimated_cost_usd"),
            "processing_mode": dict_value(metrics.get("cost")).get("processing_mode"),
        },
        "quality": {
            "transcription_accuracy_proxy_score": summary.get("transcription_accuracy_proxy_score"),
            "segment_quality_score": summary.get("segment_quality_score"),
            "layout_correctness_score": summary.get("layout_correctness_score"),
            "filler_removal_rate": summary.get("filler_removal_rate"),
            "dead_air_removal_rate": summary.get("dead_air_removal_rate"),
        },
        "teacher_review": {
            "teacher_modifications": quality_report.get("teacher_modifications"),
            "teacher_overrides": quality_report.get("teacher_overrides"),
            "teacher_override_rate": quality_report.get("teacher_override_rate"),
        },
        "editing_summary": dict_value(quality_report.get("transcript_edit_sync")).get("editing_summary", {}),
        "source_metrics": metrics,
    }


def build_generated_evidence_index(artifact_manifest: Iterable[dict[str, Any]]) -> dict[str, Any]:
    artifacts = [artifact for artifact in artifact_manifest if isinstance(artifact, dict)]
    return {
        "schema_version": EXPORT_ARTIFACT_SCHEMA_VERSION,
        "total_files": len(artifacts),
        "available_files": sum(1 for artifact in artifacts if artifact.get("available")),
        "missing_files": sum(1 for artifact in artifacts if not artifact.get("available")),
        "files": [
            {
                "kind": artifact.get("kind"),
                "label": artifact.get("label"),
                "filename": artifact.get("filename"),
                "media_type": artifact.get("media_type"),
                "available": artifact.get("available"),
                "size_bytes": artifact.get("size_bytes"),
            }
            for artifact in artifacts
        ],
    }


class EvidenceBundleCancelled(Exception):
    pass


def reusable_artifact_bundle(bundle_path: str, revision: str) -> bool:
    try:
        with zipfile.ZipFile(bundle_path) as bundle:
            return bundle.comment == revision.encode("ascii") and bool(bundle.infolist())
    except (OSError, zipfile.BadZipFile):
        return False


def create_artifact_bundle(
    bundle_path: str, artifacts: Iterable[dict[str, Any]], *, revision: str = "",
    on_progress: Callable[[str, int, int, str], None] | None = None,
    cancelled: Callable[[], bool] = lambda: False,
) -> dict[str, Any]:
    """Create and verify a ZIP before atomically publishing it."""
    os.makedirs(os.path.dirname(bundle_path), exist_ok=True)
    included = [
        {**artifact, "bundle_filename": _portable_filename(artifact.get("filename") or artifact["path"])}
        for artifact in artifacts
        if isinstance(artifact, dict) and artifact.get("path") and os.path.isfile(artifact["path"])
    ]
    if not included:
        return {"available": False, "included_artifacts": []}
    expected = {artifact["bundle_filename"]: os.stat(artifact["path"]) for artifact in included}
    if len(expected) != len(included):
        raise ValueError("Evidence archive contains duplicate artifact filenames")
    total = sum(stat.st_size for stat in expected.values())
    stored_extensions = {".mp4", ".m4a", ".mp3", ".aac", ".mov", ".webm", ".mkv", ".ogg", ".opus", ".flac"}
    text_extensions = {".json", ".md", ".csv", ".txt", ".srt", ".vtt"}
    archived_sizes = {}
    chunk_size = 1024 * 1024
    fd, temporary = tempfile.mkstemp(prefix=".evidence-", suffix=".zip", dir=os.path.dirname(bundle_path))
    os.close(fd)
    try:
        processed = 0
        with zipfile.ZipFile(temporary, "w") as bundle:
            bundle.comment = revision.encode("ascii")
            for artifact in included:
                path, filename = artifact["path"], artifact["bundle_filename"]
                extension = Path(filename).suffix.lower()
                info = zipfile.ZipInfo(filename)
                info.compress_type = (zipfile.ZIP_STORED if extension in stored_extensions
                                      else zipfile.ZIP_DEFLATED)
                if cancelled():
                    raise EvidenceBundleCancelled()
                with open(path, "rb") as source, bundle.open(info, "w", force_zip64=True) as destination:
                    if extension in text_extensions:
                        data = source.read()
                        portable = shareable_artifact_bytes(data, filename, artifact["kind"])
                        if cancelled():
                            raise EvidenceBundleCancelled()
                        destination.write(portable)
                        archived_sizes[filename] = len(portable)
                        processed += len(data)
                        if on_progress:
                            on_progress("adding", processed, total, filename)
                    else:
                        archived_sizes[filename] = expected[filename].st_size
                        while data := source.read(chunk_size):
                            if cancelled():
                                raise EvidenceBundleCancelled()
                            destination.write(data)
                            processed += len(data)
                            if on_progress:
                                on_progress("adding", processed, total, filename)
                actual = os.stat(path)
                stat = expected[filename]
                if (stat.st_size, stat.st_mtime_ns) != (actual.st_size, actual.st_mtime_ns):
                    raise OSError(f"Artifact changed during archive creation: {filename}")

        checked = 0
        archived_total = sum(archived_sizes.values())
        with zipfile.ZipFile(temporary) as bundle:
            for info in bundle.infolist():
                if info.file_size != archived_sizes[info.filename]:
                    raise OSError(f"Unexpected size for archived artifact: {info.filename}")
                # Reading each member to EOF validates its CRC.
                with bundle.open(info) as entry:
                    while data := entry.read(chunk_size):
                        if cancelled():
                            raise EvidenceBundleCancelled()
                        checked += len(data)
                        if on_progress:
                            on_progress("verifying", checked, archived_total, info.filename)
        if cancelled():
            raise EvidenceBundleCancelled()
        os.replace(temporary, bundle_path)
    finally:
        Path(temporary).unlink(missing_ok=True)

    return {
        "kind": "editing_evidence_bundle",
        "path": bundle_path,
        "filename": os.path.basename(bundle_path),
        "media_type": "application/zip",
        "available": os.path.exists(bundle_path),
        "size_bytes": os.path.getsize(bundle_path) if os.path.exists(bundle_path) else None,
        "included_artifacts": included,
    }


def summarize_segment_actions(segments: Iterable[Any]) -> dict[str, Any]:
    summary = {
        "segments_kept": 0,
        "segments_cut": 0,
        "segments_shortened": 0,
        "segments_highlighted": 0,
        "kept_duration_seconds": 0.0,
    }
    for segment in segments:
        action = final_action(segment)
        duration = segment_duration(segment)
        if action == "cut":
            summary["segments_cut"] += 1
            continue
        if action == "shorten":
            summary["segments_shortened"] += 1
            summary["kept_duration_seconds"] += duration
            continue
        if action == "highlight":
            summary["segments_highlighted"] += 1
            summary["kept_duration_seconds"] += duration
            continue
        if action == "keep":
            summary["segments_kept"] += 1
            summary["kept_duration_seconds"] += duration
    return summary


def segment_duration(segment: Any) -> float:
    duration = first_number(getattr(segment, "duration", None))
    if duration is not None:
        return round(max(0.0, duration), 3)
    start = first_number(getattr(segment, "start_time", None))
    end = first_number(getattr(segment, "end_time", None))
    if start is None or end is None:
        return 0.0
    return round(max(0.0, end - start), 3)


def final_action(segment: Any) -> str:
    return str(enum_value(getattr(segment, "teacher_action", None) or getattr(segment, "action", None)) or "unknown")


def first_number(*values: Any) -> float | None:
    for value in values:
        if value is None:
            continue
        try:
            return float(value)
        except (TypeError, ValueError):
            continue
    return None


def first_text(*values: Any) -> str | None:
    for value in values:
        text = str(value or "").strip()
        if text:
            return text
    return None


def dict_value(value: Any) -> dict[str, Any]:
    return dict(value) if isinstance(value, dict) else {}


def enum_value(value: Any) -> Any:
    return getattr(value, "value", value)


def format_seconds(value: Any) -> str:
    try:
        seconds = max(0.0, float(value or 0.0))
    except (TypeError, ValueError):
        seconds = 0.0
    minutes = int(seconds // 60)
    remaining = int(round(seconds % 60))
    return f"{minutes}:{remaining:02d}"


def format_score(value: Any) -> str:
    try:
        return f"{float(value):.2f}"
    except (TypeError, ValueError):
        return "n/a"


def format_usd(value: Any) -> str:
    try:
        return f"${float(value):.5f}"
    except (TypeError, ValueError):
        return "n/a"


def utc_now() -> str:
    return datetime.now(UTC).isoformat()
