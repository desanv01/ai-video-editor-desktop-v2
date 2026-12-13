"""Manage transcript word selections as structured edit decisions."""

from __future__ import annotations

import uuid
from bisect import bisect_left, bisect_right
from datetime import UTC, datetime
from typing import Any, Iterable, Optional

from services.edit_plan_payload import EDIT_PLAN_SCHEMA_VERSION, normalize_plan_payload


TRANSCRIPT_DECISION_SCHEMA_VERSION = "phase5.transcript-decisions.v1"
MAX_TRIM_TOLERANCE_SECONDS = 5.0
MIN_PLAYABLE_RANGE_SECONDS = 0.05


def list_transcript_cut_decisions(plan: Any) -> list[dict[str, Any]]:
    """Return active transcript cut decisions stored on an edit plan."""
    if not plan:
        return []
    payload = plan.plan_json if isinstance(plan.plan_json, dict) else {}
    return [
        decision
        for decision in payload.get("edit_decisions", [])
        if decision.get("kind") == "transcript_cut" and decision.get("status") == "active"
    ]


def list_active_transcript_cut_intervals(plan: Any) -> list[dict[str, Any]]:
    """Return merged active transcript cut intervals for playback/render sync."""
    payload = plan.plan_json if plan and isinstance(plan.plan_json, dict) else {}
    clean_time_cuts = [
        decision
        for decision in payload.get("clean_cuts", [])
        if decision.get("kind") == "clean_time_cut" and decision.get("status") == "active"
    ]
    decisions = sorted(
        [*list_transcript_cut_decisions(plan), *clean_time_cuts],
        key=lambda decision: (float(decision.get("start_time", 0.0)), float(decision.get("end_time", 0.0))),
    )
    intervals: list[dict[str, Any]] = []

    for decision in decisions:
        start_time = _float_value(decision.get("start_time"))
        end_time = _float_value(decision.get("end_time"))
        if end_time <= start_time:
            continue

        interval = {
            "start_time": round(start_time, 3),
            "end_time": round(end_time, 3),
            "duration": round(end_time - start_time, 3),
            "decision_ids": [decision.get("id")],
            "texts": [decision.get("text") or ""],
            "word_start_index": decision.get("word_start_index"),
            "word_end_index": decision.get("word_end_index"),
            "source": decision.get("source") or "transcript_cut",
        }

        if intervals and start_time <= intervals[-1]["end_time"]:
            current = intervals[-1]
            current["end_time"] = round(max(current["end_time"], end_time), 3)
            current["duration"] = round(current["end_time"] - current["start_time"], 3)
            current["decision_ids"].append(decision.get("id"))
            if decision.get("text"):
                current["texts"].append(decision.get("text"))
            current["word_start_index"] = _min_optional(current.get("word_start_index"), decision.get("word_start_index"))
            current["word_end_index"] = _max_optional(current.get("word_end_index"), decision.get("word_end_index"))
            continue

        intervals.append(interval)

    return intervals


def subtract_cut_intervals(
    start_time: float,
    end_time: float,
    cut_intervals: Iterable[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Split a source range into playable ranges after transcript cuts."""
    start = max(float(start_time), 0.0)
    end = max(float(end_time), start)
    cursor = start
    playable: list[dict[str, Any]] = []

    for interval in sorted(cut_intervals, key=lambda item: item.get("start_time", 0.0)):
        cut_start = max(float(interval.get("start_time", 0.0)), start)
        cut_end = min(float(interval.get("end_time", 0.0)), end)
        if cut_end <= cursor or cut_start >= end:
            continue

        if cut_start - cursor >= MIN_PLAYABLE_RANGE_SECONDS:
            playable.append(_range_payload(cursor, cut_start))
        cursor = max(cursor, cut_end)

    if end - cursor >= MIN_PLAYABLE_RANGE_SECONDS:
        playable.append(_range_payload(cursor, end))

    return playable


def build_synced_timeline_plan(
    *,
    plan: Any,
    segments: Iterable[Any],
    duration_seconds: Optional[float] = None,
) -> dict[str, Any]:
    """Build one synchronized view for timeline, preview, and export planning."""
    segment_list = sorted(list(segments or []), key=lambda segment: segment.start_time)
    cut_intervals = list_active_transcript_cut_intervals(plan)
    base_duration = duration_seconds
    if base_duration is None and plan:
        base_duration = plan.original_duration
    if base_duration is None:
        base_duration = max((float(segment.end_time) for segment in segment_list), default=0.0)
    whole_segment_cuts = [
        {"start_time": float(segment.start_time), "end_time": float(segment.end_time)}
        for segment in segment_list if _segment_final_action(segment) == "cut"
    ]
    playback_cuts = sorted([*cut_intervals, *whole_segment_cuts], key=lambda item: item["start_time"])
    playback_starts, playback_ends = _cut_index(playback_cuts)
    cut_starts, cut_ends = _cut_index(cut_intervals)
    playable_ranges: list[dict[str, Any]] = []
    segment_overlays: list[dict[str, Any]] = []
    cumulative_output_time = 0.0

    def append_playable(start: float, end: float, segment: Any, *, speech: bool) -> None:
        nonlocal cumulative_output_time
        end = min(end, base_duration)
        first = bisect_right(playback_ends, start)
        last = bisect_left(playback_starts, end)
        for playable in subtract_cut_intervals(start, end, playback_cuts[first:last]):
            duration = playable["duration"]
            if duration < MIN_PLAYABLE_RANGE_SECONDS:
                continue
            playable_ranges.append({
                "segment_id": str(segment.id),
                "segment_index": segment.segment_index,
                "source_start_time": playable["start_time"],
                "source_end_time": playable["end_time"],
                "duration": duration,
                "output_start_time": round(cumulative_output_time, 3),
                "output_end_time": round(cumulative_output_time + duration, 3),
                "action": _segment_final_action(segment) if speech else "keep",
                "speech": speech,
            })
            cumulative_output_time += duration

    source_cursor = 0.0
    previous_segment = None
    for segment in segment_list:
        segment_start = float(segment.start_time)
        segment_end = float(segment.end_time)

        overlapping_cuts = cut_intervals[bisect_right(cut_ends, segment_start):bisect_left(cut_starts, segment_end)]
        if overlapping_cuts:
            segment_overlays.append({
                "segment_id": str(segment.id),
                "segment_index": segment.segment_index,
                "cut_intervals": overlapping_cuts,
                "covered_duration": round(_union_duration(
                    (
                        max(segment_start, interval["start_time"]),
                        min(segment_end, interval["end_time"]),
                    )
                    for interval in overlapping_cuts
                ), 3),
            })

        if source_cursor < segment_start:
            append_playable(source_cursor, segment_start, previous_segment or segment, speech=False)
        if _segment_final_action(segment) != "cut":
            append_playable(max(source_cursor, segment_start), segment_end, segment, speech=True)
        source_cursor = max(source_cursor, segment_end)
        previous_segment = segment

    if previous_segment is not None and source_cursor < base_duration:
        append_playable(source_cursor, base_duration, previous_segment, speech=False)

    transcript_cuts = list_transcript_cut_decisions(plan)
    payload = plan.plan_json if plan and isinstance(plan.plan_json, dict) else {}
    silence_cuts = [decision for decision in payload.get("clean_cuts", [])
                    if decision.get("kind") == "clean_time_cut" and decision.get("status") == "active"]

    def removed_seconds(intervals):
        return _union_duration((max(0, float(item["start_time"])), min(base_duration, float(item["end_time"])))
                               for item in intervals)

    segment_removed = removed_seconds(whole_segment_cuts)
    segment_and_transcript_removed = removed_seconds([*whole_segment_cuts, *transcript_cuts])
    total_removed = removed_seconds(playback_cuts)
    union_count = 0
    last_end = -1.0
    for interval in playback_cuts:
        if interval["start_time"] > last_end:
            union_count += 1
        last_end = max(last_end, interval["end_time"])
    editing_summary = {
        "transcript_cut_count": len(transcript_cuts),
        "transcript_removed_seconds": round(segment_and_transcript_removed - segment_removed, 3),
        "silence_cut_count": len(silence_cuts),
        "silence_removed_seconds": round(total_removed - segment_and_transcript_removed, 3),
        "whole_segment_cut_count": len(whole_segment_cuts),
        "whole_segment_removed_seconds": round(segment_removed, 3),
        "total_edit_count": len(transcript_cuts) + len(silence_cuts) + len(whole_segment_cuts),
        "merged_cut_interval_count": union_count,
        "total_removed_seconds": round(total_removed, 3),
        "estimated_output_duration_seconds": round(cumulative_output_time, 3),
    }
    return {
        "schema_version": TRANSCRIPT_DECISION_SCHEMA_VERSION,
        "cut_intervals": cut_intervals,
        "playable_ranges": playable_ranges,
        "segment_overlays": segment_overlays,
        "export_plan": {
            "source_duration_seconds": base_duration,
            "estimated_output_duration_seconds": round(cumulative_output_time, 3),
            "transcript_cut_count": len(transcript_cuts),
            "merged_cut_interval_count": len(cut_intervals),
            "transcript_cut_duration_seconds": round(removed_seconds(transcript_cuts), 3),
            "playable_range_count": len(playable_ranges),
            "editing_summary": editing_summary,
        },
    }


def _cut_index(intervals: list[dict]) -> tuple[list[float], list[float]]:
    starts = []
    ends = []
    for interval in intervals:
        starts.append(interval["start_time"])
        ends.append(max(interval["end_time"], ends[-1]) if ends else interval["end_time"])
    return starts, ends


def create_transcript_cut_decision(
    *,
    plan: Any,
    timeline_words: list[dict[str, Any]],
    word_start_index: int,
    word_end_index: int,
    teacher_note: Optional[str] = None,
    source: str = "manual_text_selection",
    pre_roll_seconds: float = 0.0,
    post_roll_seconds: float = 0.0,
) -> dict[str, Any]:
    """Create and persist a transcript cut decision from inclusive word indexes."""
    if word_start_index > word_end_index:
        word_start_index, word_end_index = word_end_index, word_start_index

    if word_start_index < 0 or word_end_index >= len(timeline_words):
        raise ValueError("Word selection is outside the transcript timeline")

    decision = _build_transcript_cut_decision(
        timeline_words=timeline_words,
        word_start_index=word_start_index,
        word_end_index=word_end_index,
        teacher_note=teacher_note,
        source=source,
        pre_roll_seconds=pre_roll_seconds,
        post_roll_seconds=post_roll_seconds,
    )

    payload = normalize_plan_payload(plan.plan_json)
    payload.setdefault("edit_decisions", []).append(decision)
    _refresh_transcript_cut_summary(payload, plan)
    plan.plan_json = payload
    return decision


def _build_transcript_cut_decision(
    *,
    timeline_words: list[dict[str, Any]],
    word_start_index: int,
    word_end_index: int,
    teacher_note: Optional[str] = None,
    source: str = "manual_text_selection",
    pre_roll_seconds: float = 0.0,
    post_roll_seconds: float = 0.0,
) -> dict[str, Any]:
    selected_words = timeline_words[word_start_index:word_end_index + 1]
    if not selected_words:
        raise ValueError("Select at least one transcript word")

    word_start_time = min(float(word["start_time"]) for word in selected_words)
    word_end_time = max(float(word["end_time"]) for word in selected_words)
    next_pre_roll = _coerce_trim_tolerance(pre_roll_seconds, "pre-roll")
    next_post_roll = _coerce_trim_tolerance(post_roll_seconds, "post-roll")
    start_time = max(0.0, word_start_time - next_pre_roll)
    end_time = word_end_time + next_post_roll
    text = " ".join(str(word.get("text") or "").strip() for word in selected_words).strip()
    segment_ids = _unique_values(word.get("segment_id") for word in selected_words if word.get("segment_id"))
    segment_indexes = _unique_values(
        word.get("segment_index") for word in selected_words if word.get("segment_index") is not None
    )

    return {
        "id": str(uuid.uuid4()),
        "kind": "transcript_cut",
        "action": "cut",
        "source": source,
        "status": "active",
        "text": text,
        "word_start_time": round(word_start_time, 3),
        "word_end_time": round(word_end_time, 3),
        "start_time": round(start_time, 3),
        "end_time": round(end_time, 3),
        "duration": round(max(0.0, end_time - start_time), 3),
        "pre_roll_seconds": round(next_pre_roll, 3),
        "post_roll_seconds": round(next_post_roll, 3),
        "trim_source": "auto_padding" if next_pre_roll or next_post_roll else "word_bounds",
        "word_start_index": word_start_index,
        "word_end_index": word_end_index,
        "segment_ids": segment_ids,
        "segment_indexes": segment_indexes,
        "teacher_note": teacher_note,
        "created_at": _utc_now(),
    }


def update_transcript_cut_trim(
    *,
    plan: Any,
    decision_id: str,
    start_time: Optional[float] = None,
    end_time: Optional[float] = None,
    pre_roll_seconds: Optional[float] = None,
    post_roll_seconds: Optional[float] = None,
    teacher_note: Optional[str] = None,
) -> dict[str, Any]:
    """Update effective trim timing for an active transcript cut decision."""
    payload = normalize_plan_payload(plan.plan_json)
    decision = _find_active_transcript_cut(payload, decision_id)
    if not decision:
        raise ValueError("Transcript cut decision not found")

    word_start_time = _float_value(decision.get("word_start_time", decision.get("start_time")))
    word_end_time = _float_value(decision.get("word_end_time", decision.get("end_time")))
    next_pre_roll = _coerce_trim_tolerance(
        decision.get("pre_roll_seconds", 0.0) if pre_roll_seconds is None else pre_roll_seconds,
        "pre-roll",
    )
    next_post_roll = _coerce_trim_tolerance(
        decision.get("post_roll_seconds", 0.0) if post_roll_seconds is None else post_roll_seconds,
        "post-roll",
    )

    if start_time is None:
        next_start_time = max(0.0, word_start_time - next_pre_roll)
    else:
        next_start_time = _coerce_timeline_time(start_time, "Cut start")

    if end_time is None:
        next_end_time = word_end_time + next_post_roll
    else:
        next_end_time = _coerce_timeline_time(end_time, "Cut end")

    if next_end_time <= next_start_time:
        raise ValueError("Cut end time must be after cut start time")

    decision.update({
        "word_start_time": round(word_start_time, 3),
        "word_end_time": round(word_end_time, 3),
        "start_time": round(next_start_time, 3),
        "end_time": round(next_end_time, 3),
        "duration": round(next_end_time - next_start_time, 3),
        "pre_roll_seconds": round(next_pre_roll, 3),
        "post_roll_seconds": round(next_post_roll, 3),
        "trim_source": "manual_trim",
        "updated_at": _utc_now(),
    })
    if teacher_note is not None:
        decision["teacher_note"] = teacher_note

    _refresh_transcript_cut_summary(payload, plan)
    plan.plan_json = payload
    return decision


def remove_transcript_cut_decision(*, plan: Any, decision_id: str) -> bool:
    """Mark a transcript cut decision inactive and refresh summary metrics."""
    payload = normalize_plan_payload(plan.plan_json)
    removed = False
    for decision in payload.get("edit_decisions", []):
        if decision.get("id") == decision_id and decision.get("kind") == "transcript_cut":
            decision["status"] = "removed"
            decision["removed_at"] = _utc_now()
            removed = True
            break

    if removed:
        _refresh_transcript_cut_summary(payload, plan)
        plan.plan_json = payload

    return removed


def restore_word_from_transcript_cut(
    *,
    plan: Any,
    timeline_words: list[dict[str, Any]],
    decision_id: str,
    word_index: int,
    teacher_note: Optional[str] = None,
) -> list[dict[str, Any]]:
    """Restore one word from an active cut by splitting the remaining cut ranges."""
    payload = normalize_plan_payload(plan.plan_json)
    decision = _find_active_transcript_cut(payload, decision_id)
    if not decision:
        raise ValueError("Transcript cut decision not found")

    start_index = int(decision.get("word_start_index", -1))
    end_index = int(decision.get("word_end_index", -1))
    if word_index < start_index or word_index > end_index:
        raise ValueError("Selected word is not inside this transcript cut")
    if word_index < 0 or word_index >= len(timeline_words):
        raise ValueError("Word selection is outside the transcript timeline")

    decision["status"] = "removed"
    decision["removed_at"] = _utc_now()
    decision["restore_source"] = "single_word_restore"
    decision["restored_word_index"] = word_index

    new_decisions: list[dict[str, Any]] = []
    for next_start, next_end in ((start_index, word_index - 1), (word_index + 1, end_index)):
        if next_start > next_end:
            continue
        new_decisions.append(_build_transcript_cut_decision(
            timeline_words=timeline_words,
            word_start_index=next_start,
            word_end_index=next_end,
            teacher_note=teacher_note or f"Split after restoring word {word_index}",
            source="single_word_restore" if str(decision.get("source") or "").startswith("auto_clean_")
            else str(decision.get("source") or "single_word_restore"),
            pre_roll_seconds=0.0,
            post_roll_seconds=0.0,
        ))

    payload.setdefault("edit_decisions", []).extend(new_decisions)
    _refresh_transcript_cut_summary(payload, plan)
    plan.plan_json = payload
    return list_transcript_cut_decisions(plan)


def _refresh_transcript_cut_summary(payload: dict[str, Any], plan: Any) -> None:
    active_cuts = [
        decision
        for decision in payload.get("edit_decisions", [])
        if decision.get("kind") == "transcript_cut" and decision.get("status") == "active"
    ]
    total_duration = _union_duration(
        (float(cut.get("start_time", 0.0)), float(cut.get("end_time", 0.0)))
        for cut in active_cuts
    )

    summary = payload.get("transcript_edit_summary") or {}
    base_estimated = summary.get("base_estimated_duration_seconds")
    if base_estimated is None:
        base_estimated = plan.estimated_duration if plan.estimated_duration is not None else plan.original_duration

    summary.update({
        "schema_version": EDIT_PLAN_SCHEMA_VERSION,
        "cut_count": len(active_cuts),
        "total_cut_duration_seconds": round(total_duration, 3),
        "base_estimated_duration_seconds": base_estimated,
        "updated_at": _utc_now(),
    })
    payload["transcript_edit_summary"] = summary

    if base_estimated is not None:
        plan.estimated_duration = round(max(0.0, float(base_estimated) - total_duration), 1)


def _union_duration(intervals: Iterable[tuple[float, float]]) -> float:
    normalized = sorted((start, end) for start, end in intervals if end > start)
    if not normalized:
        return 0.0

    merged: list[tuple[float, float]] = []
    for start, end in normalized:
        if not merged or start > merged[-1][1]:
            merged.append((start, end))
            continue
        merged[-1] = (merged[-1][0], max(merged[-1][1], end))

    return sum(end - start for start, end in merged)


def _range_payload(start_time: float, end_time: float) -> dict[str, Any]:
    return {
        "start_time": round(start_time, 3),
        "end_time": round(end_time, 3),
        "duration": round(max(0.0, end_time - start_time), 3),
    }


def _segment_final_action(segment: Any) -> str:
    action = segment.teacher_action if segment.is_teacher_modified and segment.teacher_action else segment.action
    return getattr(action, "value", action or "keep")


def _float_value(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _find_active_transcript_cut(payload: dict[str, Any], decision_id: str) -> Optional[dict[str, Any]]:
    for decision in payload.get("edit_decisions", []):
        if (
            decision.get("id") == decision_id
            and decision.get("kind") == "transcript_cut"
            and decision.get("status") == "active"
        ):
            return decision
    return None


def _coerce_timeline_time(value: Any, label: str) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label} must be a number") from exc
    if parsed < 0:
        raise ValueError(f"{label} cannot be negative")
    return parsed


def _coerce_trim_tolerance(value: Any, label: str) -> float:
    parsed = _coerce_timeline_time(value, label)
    if parsed > MAX_TRIM_TOLERANCE_SECONDS:
        raise ValueError(f"{label} cannot exceed {MAX_TRIM_TOLERANCE_SECONDS:.1f} seconds")
    return parsed


def _min_optional(left: Any, right: Any) -> Any:
    if left is None:
        return right
    if right is None:
        return left
    return min(left, right)


def _max_optional(left: Any, right: Any) -> Any:
    if left is None:
        return right
    if right is None:
        return left
    return max(left, right)


def _unique_values(values: Iterable[Any]) -> list[Any]:
    seen = set()
    unique = []
    for value in values:
        if value in seen:
            continue
        seen.add(value)
        unique.append(value)
    return unique


def _utc_now() -> str:
    return datetime.now(UTC).isoformat()
