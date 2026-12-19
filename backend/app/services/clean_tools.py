"""Rule-based Clean step tools for lecture editing."""

from __future__ import annotations

import logging
import re
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Iterable, Optional, TYPE_CHECKING

logger = logging.getLogger(__name__)

from services.transcript_edit_decisions import (
    build_synced_timeline_plan,
    create_transcript_cut_decision,
    list_active_transcript_cut_intervals,
)
from services.edit_plan_payload import normalize_plan_payload, update_cleaning_payload

if TYPE_CHECKING:
    from db.models import EditPlan


CLEAN_SCHEMA_VERSION = "phase6.clean-tools.v2"
MIN_AUTO_APPLY_CONFIDENCE = 0.75
ACTION_KEEP = "keep"
ACTION_CUT = "cut"
ACTION_SHORTEN = "shorten"
TYPE_FILLER = "filler"
TYPE_PAUSE = "pause"
TYPE_REPETITION = "repetition"


@dataclass(frozen=True)
class CleanProfile:
    id: str
    label: str
    description: str
    filler_phrases: tuple[tuple[str, ...], ...]
    filler_confidence: float
    filler_padding_seconds: float
    dead_air_min_seconds: float
    dead_air_pause_ratio: float
    dead_air_confidence: float
    bad_take_importance_max: float
    bad_take_fluency_max: float
    bad_take_filler_min: int
    bad_take_pause_ratio: float
    bad_take_confidence: float
    repeated_phrase_min_words: int
    repeated_phrase_max_words: int
    repeated_phrase_gap_words: int
    repeated_phrase_confidence: float
    restarted_sentence_min_words: int
    restarted_sentence_confidence: float
    repeated_explanation_similarity: float
    repeated_explanation_min_tokens: int
    repeated_explanation_confidence: float


CLEANING_PROFILES: dict[str, CleanProfile] = {
    "conservative": CleanProfile(
        id="conservative",
        label="Conservative",
        description="Only removes obvious fillers and high-confidence pacing problems.",
        filler_phrases=(("um",), ("uh",), ("erm",), ("er",), ("ah",), ("hmm",), ("mmm",)),
        filler_confidence=0.9,
        filler_padding_seconds=0.02,
        dead_air_min_seconds=1.2,
        dead_air_pause_ratio=0.35,
        dead_air_confidence=0.78,
        bad_take_importance_max=0.25,
        bad_take_fluency_max=0.35,
        bad_take_filler_min=5,
        bad_take_pause_ratio=0.65,
        bad_take_confidence=0.82,
        repeated_phrase_min_words=2,
        repeated_phrase_max_words=7,
        repeated_phrase_gap_words=2,
        repeated_phrase_confidence=0.78,
        restarted_sentence_min_words=5,
        restarted_sentence_confidence=0.84,
        repeated_explanation_similarity=0.72,
        repeated_explanation_min_tokens=7,
        repeated_explanation_confidence=0.76,
    ),
    "moderate": CleanProfile(
        id="moderate",
        label="Moderate",
        description="Balanced lecture cleaning — removes common delivery issues while keeping most teaching content.",
        filler_phrases=(
            ("um",), ("uh",), ("erm",), ("er",), ("ah",), ("hmm",), ("mmm",),
            ("like",), ("basically",), ("actually",), ("you", "know"),
        ),
        filler_confidence=0.75,
        filler_padding_seconds=0.03,
        dead_air_min_seconds=0.9,
        dead_air_pause_ratio=0.28,
        dead_air_confidence=0.75,
        bad_take_importance_max=0.32,
        bad_take_fluency_max=0.42,
        bad_take_filler_min=4,
        bad_take_pause_ratio=0.6,
        bad_take_confidence=0.78,
        repeated_phrase_min_words=2,
        repeated_phrase_max_words=8,
        repeated_phrase_gap_words=3,
        repeated_phrase_confidence=0.74,
        restarted_sentence_min_words=5,
        restarted_sentence_confidence=0.8,
        repeated_explanation_similarity=0.67,
        repeated_explanation_min_tokens=6,
        repeated_explanation_confidence=0.72,
    ),
    "aggressive": CleanProfile(
        id="aggressive",
        label="Aggressive",
        description="Removes more delivery clutter while still preserving likely teaching content.",
        filler_phrases=(
            ("um",),
            ("uh",),
            ("erm",),
            ("er",),
            ("ah",),
            ("hmm",),
            ("mmm",),
            ("like",),
            ("basically",),
            ("actually",),
            ("you", "know"),
            ("i", "mean"),
            ("sort", "of"),
            ("kind", "of"),
            ("okay", "so"),
        ),
        filler_confidence=0.82,
        filler_padding_seconds=0.04,
        dead_air_min_seconds=0.7,
        dead_air_pause_ratio=0.22,
        dead_air_confidence=0.72,
        bad_take_importance_max=0.4,
        bad_take_fluency_max=0.5,
        bad_take_filler_min=3,
        bad_take_pause_ratio=0.55,
        bad_take_confidence=0.74,
        repeated_phrase_min_words=1,
        repeated_phrase_max_words=9,
        repeated_phrase_gap_words=4,
        repeated_phrase_confidence=0.7,
        restarted_sentence_min_words=4,
        restarted_sentence_confidence=0.78,
        repeated_explanation_similarity=0.62,
        repeated_explanation_min_tokens=5,
        repeated_explanation_confidence=0.68,
    ),
}


WORD_LEVEL_SUGGESTION_TYPES = {"filler_word", "false_start", "repeated_phrase", "restarted_sentence"}
REPETITION_SUGGESTION_TYPES = {
    "false_start",
    "repeated_phrase",
    "restarted_sentence",
    "repeated_explanation",
}
FALSE_START_LEADS = {
    "i",
    "we",
    "you",
    "let's",
    "lets",
    "this",
    "that",
    "the",
    "so",
    "now",
}
CONTENT_STOPWORDS = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "by",
    "for",
    "from",
    "if",
    "in",
    "is",
    "it",
    "of",
    "on",
    "or",
    "so",
    "that",
    "the",
    "then",
    "this",
    "to",
    "we",
    "with",
    "you",
}


# ── Regex-based false start patterns ──────────────────────────────────────────
# Self-correction / restart lead-in phrases
FALSE_START_SELF_CORRECTIONS = re.compile(
    r"\b("
    r"let me (?:restart|start over|try that again|rephrase that|say that differently)"
    r"|actually let me"
    r"|what I meant (?:to say|was)"
    r"|or rather"
    r"|that is to say"
    r"|I should say"
    r"|let me clarify"
    r"|sorry[,.]?\s+let me"
    r"|sorry[,.]?\s+I mean"
    r"|I'll start again"
    r"|okay (?:so )?let me (?:restart|rephrase|try)"
    r")\b",
    re.IGNORECASE,
)

# Cut-off / trailing-off sentence markers
FALSE_START_CUTOFF = re.compile(
    r"(?:\.\.\.|\u2014)\s*$"  # trailing ellipsis or em-dash at end of sentence
    r"|(?<!\w)(?:\w+)-$"       # hyphenated word fragment at end (already handled by _partial_word_false_starts)
    r"|\b(?:I was going to|I wanted to)\s*$",  # incomplete thought
    re.IGNORECASE,
)

# Repeated sentence-start pattern (same first 2-4 words in adjacent sentences)
FALSE_START_REPEATED_OPENING = re.compile(
    r"^(\w+(?:\s+\w+){0,3})\s+.*?[.!?]\s+\1\b",
    re.IGNORECASE | re.MULTILINE,
)


def detect_false_starts(segments_text: str) -> list[dict]:
    """Detect false starts in transcript text using regex patterns.

    Returns a list of dicts with keys: type, text, position (char index), reason.
    """
    results: list[dict] = []

    # 1. Self-corrections
    for match in FALSE_START_SELF_CORRECTIONS.finditer(segments_text):
        results.append({
            "type": "false_start_self_correction",
            "text": match.group(0),
            "position": match.start(),
            "reason": f"Self-correction phrase: '{match.group(0)}'",
        })

    # 2. Cut-off / trailing-off markers
    for match in FALSE_START_CUTOFF.finditer(segments_text):
        results.append({
            "type": "false_start_cutoff",
            "text": match.group(0).strip(),
            "position": match.start(),
            "reason": "Cut-off or incomplete sentence detected",
        })

    # 3. Repeated sentence openings
    for match in FALSE_START_REPEATED_OPENING.finditer(segments_text):
        results.append({
            "type": "false_start_repeated_opening",
            "text": match.group(0)[:80],
            "position": match.start(),
            "reason": f"Repeated sentence start: '{match.group(1)}...'",
        })

    return results


def filler_stats(segments: list[Any]) -> dict:
    """Compile filler word statistics from a list of Segment objects.

    Returns dict with:
        total_filler_count, unique_filler_types, filler_type_counts,
        segments_with_fillers, per_segment_stats
    """
    total = 0
    filler_type_counts: dict[str, int] = {}
    segments_with_fillers = 0
    per_segment: list[dict] = []

    for seg in segments:
        fillers = seg.filler_words if isinstance(seg.filler_words, list) else (seg.filler_words or [])
        count = int(seg.filler_count or len(fillers))
        if count > 0:
            segments_with_fillers += 1
            total += count
            for word in fillers:
                key = str(word).strip().lower()
                if key:
                    filler_type_counts[key] = filler_type_counts.get(key, 0) + 1
            per_segment.append({
                "segment_id": str(getattr(seg, "id", "")),
                "segment_index": int(getattr(seg, "segment_index", 0)),
                "filler_count": count,
                "filler_words": fillers,
                "start_time": float(getattr(seg, "start_time", 0)),
                "end_time": float(getattr(seg, "end_time", 0)),
            })

    sorted_types = sorted(filler_type_counts.items(), key=lambda item: item[1], reverse=True)
    return {
        "total_filler_count": total,
        "unique_filler_types": len(sorted_types),
        "filler_type_counts": dict(sorted_types),
        "segments_with_fillers": segments_with_fillers,
        "segments_total": len(segments),
        "per_segment_stats": per_segment,
    }


def profile_catalog() -> list[dict[str, Any]]:
    return [
        {"id": profile.id, "label": profile.label, "description": profile.description}
        for profile in CLEANING_PROFILES.values()
    ]


def analyze_clean_suggestions(
    *,
    segments: Iterable[Any],
    timeline_words: Iterable[dict[str, Any]] | None = None,
    plan: Any = None,
    profile_id: str = "moderate",
) -> dict[str, Any]:
    """Build reviewable cleaning suggestions without mutating the edit state."""
    profile = _profile(profile_id)
    segment_list = sorted(list(segments or []), key=lambda segment: segment.segment_index)
    words = list(timeline_words or [])
    active_cut_keys = _active_cut_keys(plan)
    active_cut_ranges = _active_cut_ranges(plan)

    suggestions: list[dict[str, Any]] = []
    filler_suggestions = _filler_suggestions(profile, words, active_cut_keys, active_cut_ranges)
    suggestions.extend(filler_suggestions)
    suggestions.extend(_dead_air_word_gap_suggestions(profile, words, active_cut_ranges))
    suggestions.extend(_repetition_suggestions(profile, words, active_cut_ranges, _claimed_word_indexes(filler_suggestions)))
    suggestions.extend(_segment_suggestions(profile, segment_list, include_dead_air=not any(
        not word.get("is_estimated") for word in words
    )))
    suggestions.extend(_repeated_explanation_suggestions(profile, segment_list))
    suggestions.extend(_text_false_start_suggestions(profile, segment_list))
    for suggestion in suggestions:
        if suggestion["apply_kind"] == "transcript_cut" and any(
            word.get("is_estimated") for word in words[suggestion["word_start_index"]:suggestion["word_end_index"] + 1]
        ):
            suggestion["apply_kind"] = "report_only"
    suggestions.sort(key=lambda item: (item["start_time"], item["type"], item["id"]))
    summary = _summary(suggestions)
    if plan is not None:
        summary.update(saved_automatic_clean_summary(normalize_plan_payload(plan.plan_json)))
    summary["detected_filler_word_count"] = max(
        sum(int(segment.filler_count or 0) for segment in segment_list),
        sum(suggestion["word_end_index"] - suggestion["word_start_index"] + 1
            for suggestion in filler_suggestions),
    )

    return {
        "schema_version": CLEAN_SCHEMA_VERSION,
        "profile": profile.id,
        "profiles": profile_catalog(),
        "summary": summary,
        "suggestions": suggestions,
    }


def apply_clean_suggestions(
    *,
    plan: "EditPlan",
    segments: Iterable[Any],
    timeline_words: Iterable[dict[str, Any]] | None = None,
    profile_id: str = "moderate",
    suggestion_ids: Optional[set[str]] = None,
    suggestion_types: Optional[set[str]] = None,
) -> dict[str, Any]:
    """Apply Clean suggestions as transcript cuts and teacher overrides."""
    segment_list = sorted(list(segments or []), key=lambda segment: segment.segment_index)
    words = list(timeline_words or [])
    analysis = analyze_clean_suggestions(
        segments=segment_list,
        timeline_words=words,
        plan=plan,
        profile_id=profile_id,
    )
    filler_count = analysis["summary"]["filler_word_count"]
    segment_count = sum(1 for s in analysis["suggestions"] if s.get("apply_kind") == "segment_override")
    logger.info("Clean: %s suggestions generated with profile=%s (%s filler, %s segment_override)",
                analysis["summary"]["suggestions_total"], analysis["profile"], filler_count, segment_count)
    allowed_types = suggestion_types if suggestion_types is not None else None
    selected = []
    for suggestion in analysis["suggestions"]:
        if suggestion_ids is not None and suggestion["id"] not in suggestion_ids:
            continue
        if allowed_types is not None and suggestion["type"] not in allowed_types:
            continue
        selected.append(suggestion)

    created_transcript_cuts: list[dict[str, Any]] = []
    updated_segments: list[dict[str, Any]] = []
    segments_by_id = {str(segment.id): segment for segment in segment_list}
    before = _effective_clean_totals(plan, segment_list, words)
    plan.plan_json = deepcopy(plan.plan_json)
    applied_ids = set()
    created_time_cuts: list[dict[str, Any]] = []
    cut_ranges = _saved_cut_ranges(plan, segment_list)
    existing_clean_cut_ids = {
        str(item.get("id"))
        for item in normalize_plan_payload(plan.plan_json).get("clean_cuts", [])
        if item.get("kind") == "clean_time_cut"
    }
    saved_payload = normalize_plan_payload(plan.plan_json)
    saved_suggestions = {item["id"]: item for item in saved_payload["cleaning_suggestions"]
                         if item.get("id") and item.get("status") in ("applied", "reviewed", "undone")}

    for suggestion in sorted(selected, key=lambda item: item["apply_kind"] != "segment_override"):
        apply_kind = suggestion.get("apply_kind", "")
        if not _is_applicable(suggestion):
            continue
        start, end = suggestion["start_time"], suggestion["end_time"]
        if _uncovered_seconds(start, end, cut_ranges) < .001:
            continue
        if apply_kind == "time_cut":
            if suggestion["id"] in existing_clean_cut_ids:
                continue
            payload = normalize_plan_payload(plan.plan_json)
            decision = {
                "id": suggestion["id"],
                "kind": "clean_time_cut",
                "status": "active",
                "type": suggestion["type"],
                "start_time": suggestion["start_time"],
                "end_time": suggestion["end_time"],
                "duration": suggestion["duration"],
                "confidence": suggestion["confidence"],
                "reason": suggestion["reason"],
                "source": f"auto_clean_{suggestion['type']}",
            }
            payload.setdefault("clean_cuts", []).append(decision)
            plan.plan_json = payload
            existing_clean_cut_ids.add(suggestion["id"])
            cut_ranges.append((start, end))
            created_time_cuts.append(decision)
            applied_ids.add(suggestion["id"])
            continue
        if apply_kind == "segment_override":
            # Segment-level suggestions (bad_take, dead_air, text-based false starts)
            segment = segments_by_id.get(str(suggestion.get("segment_id")))
            if (segment is None or segment.is_teacher_modified
                    or _final_action(segment) in (suggestion["target_action"], ACTION_CUT)):
                continue
            target_action = _segment_action(suggestion["target_action"])
            segment.teacher_action = target_action
            segment.teacher_note = suggestion["reason"]
            segment.is_teacher_modified = True
            updated_segments.append({
                "segment_id": str(segment.id),
                "segment_index": segment.segment_index,
                "teacher_action": _enum_value(target_action) or str(target_action),
                "teacher_note": segment.teacher_note,
                "start_time": start,
                "end_time": end,
            })
            if suggestion["target_action"] == ACTION_CUT:
                cut_ranges.append((start, end))
            applied_ids.add(suggestion["id"])
            continue

        if apply_kind == "transcript_cut" and suggestion["type"] in WORD_LEVEL_SUGGESTION_TYPES:
            word_start, word_end = suggestion["word_start_index"], suggestion["word_end_index"]
            selected_words = words[word_start:word_end + 1]
            if not selected_words or any(word.get("is_estimated") for word in selected_words):
                continue
            if all(_uncovered_seconds(float(word["start_time"]), float(word["end_time"]), cut_ranges) < .001
                   for word in selected_words):
                continue
            try:
                decision = create_transcript_cut_decision(
                    plan=plan,
                    timeline_words=words,
                    word_start_index=suggestion["word_start_index"],
                    word_end_index=suggestion["word_end_index"],
                    teacher_note=f"Auto-clean {analysis['profile']}: {suggestion['title']}",
                    source=f"auto_clean_{suggestion['type']}",
                    pre_roll_seconds=suggestion.get("padding_seconds", 0.0),
                    post_roll_seconds=suggestion.get("padding_seconds", 0.0),
                )
            except ValueError:
                continue
            created_transcript_cuts.append(decision)
            decision["suggestion_id"] = suggestion["id"]
            cut_ranges.append((decision["start_time"], decision["end_time"]))
            applied_ids.add(suggestion["id"])

    after = _effective_clean_totals(plan, segment_list, words)
    applied_time = round(max(0.0, before["estimated_duration"] - after["estimated_duration"]), 3)
    summary = _summary(selected)
    summary["detected_total"] = analysis["summary"]["suggestions_total"]
    summary["detected_filler_word_count"] = analysis["summary"]["detected_filler_word_count"]
    suggestions_by_id = {**{item["id"]: item for item in selected}, **saved_suggestions}
    for suggestion in selected:
        if suggestion["id"] in applied_ids:
            suggestions_by_id[suggestion["id"]] = {**suggestion, "status": "applied"}
    payload = update_cleaning_payload(
        normalize_plan_payload(plan.plan_json), profile=analysis["profile"],
        summary=summary, suggestions=suggestions_by_id.values(), applied=bool(applied_ids),
    )
    saved_segment_overrides = dict(payload.get("automatic_clean_segment_overrides") or {})
    saved_segment_overrides.update({item["segment_id"]: item for item in updated_segments})
    if saved_segment_overrides:
        payload["automatic_clean_segment_overrides"] = saved_segment_overrides
    for suggestion in payload["cleaning_suggestions"]:
        suggestion["status"] = suggestions_by_id[suggestion["id"]].get("status", "suggested")
    if applied_ids:
        payload["clean_summary"]["applied_at"] = datetime.now(UTC).isoformat()
        payload.pop("automatic_clean_redo", None)
        _apply_effective_clean_totals(plan, after)
    elif previous_applied_at := (saved_payload.get("clean_summary") or {}).get("applied_at"):
        payload["clean_summary"]["applied_at"] = previous_applied_at
    refresh_saved_automatic_clean_summary(payload)
    plan.plan_json = payload

    return {
        "schema_version": CLEAN_SCHEMA_VERSION,
        "profile": analysis["profile"],
        "summary": summary,
        "applied_total": len(applied_ids),
        "applied_time_saved_seconds": applied_time,
        "created_time_cut_count": len(created_time_cuts),
        "created_time_cuts": created_time_cuts,
        "created_transcript_cuts": created_transcript_cuts,
        "updated_segments": updated_segments,
        "suggestions": selected,
    }


def set_clean_time_cut_active(
    *, plan: "EditPlan", segments: list[Any], timeline_words: list[dict[str, Any]], decision_id: str, active: bool,
) -> dict:
    """Toggle a saved clean silence cut while preserving its original timing and ID."""
    payload = normalize_plan_payload(deepcopy(plan.plan_json))
    decision = next((item for item in payload.get("clean_cuts", [])
                     if item.get("kind") == "clean_time_cut" and item.get("id") == decision_id), None)
    if decision is None:
        raise KeyError(decision_id)
    status = "active" if active else "removed"
    if decision.get("status") != status:
        decision["status"] = status
        for suggestion in payload.get("cleaning_suggestions", []):
            if suggestion.get("id") == decision_id:
                suggestion["status"] = "applied" if active else "undone"
        refresh_saved_automatic_clean_summary(payload)
        plan.plan_json = payload
        _apply_effective_clean_totals(plan, _effective_clean_totals(plan, segments, timeline_words))
    return {"status": status, "decision_id": decision_id}


def reset_automatic_clean(*, plan: "EditPlan", segments: list[Any], timeline_words: list[dict]) -> dict:
    """Undo automatic changes while retaining manually revised decisions."""
    payload = normalize_plan_payload(deepcopy(plan.plan_json))
    removed = []
    for decision in [*payload["edit_decisions"], *payload["clean_cuts"]]:
        if (str(decision.get("source") or "").startswith("auto_clean_") and decision.get("status") == "active"
                and decision.get("trim_source") != "manual_trim"):
            decision["status"] = "removed"
            removed.append(deepcopy(decision))
    tracked = dict(payload.get("automatic_clean_segment_overrides") or {})
    for suggestion in payload["cleaning_suggestions"]:
        if suggestion.get("status") != "applied":
            continue
        if suggestion.get("apply_kind") == "segment_override" and suggestion.get("segment_id"):
            tracked.setdefault(str(suggestion["segment_id"]), {
                "teacher_action": suggestion.get("target_action"), "teacher_note": suggestion.get("reason"),
            })
        suggestion["status"] = "undone"
    restored = {}
    for segment in segments:
        saved = tracked.get(str(segment.id))
        if saved and segment.is_teacher_modified and _enum_value(segment.teacher_action) == saved["teacher_action"] and segment.teacher_note == saved["teacher_note"]:
            segment.teacher_action = None
            segment.teacher_note = None
            segment.is_teacher_modified = False
            restored[str(segment.id)] = saved
    if removed or restored:
        payload["automatic_clean_redo"] = {"cuts": removed, "segments": restored}
    payload["automatic_clean_segment_overrides"] = {}
    refresh_saved_automatic_clean_summary(payload)
    plan.plan_json = payload
    totals = _effective_clean_totals(plan, segments, timeline_words)
    _apply_effective_clean_totals(plan, totals)
    return {"status": "reset", "removed_automatic_cuts": len(removed), "restored_segments": len(restored),
            "estimated_output_duration_seconds": totals["estimated_duration"]}


def redo_automatic_clean(*, plan: "EditPlan", segments: list[Any], timeline_words: list[dict]) -> dict:
    payload = normalize_plan_payload(deepcopy(plan.plan_json))
    redo = payload.pop("automatic_clean_redo", None)
    if not redo:
        raise ValueError("No automatic cleanup to redo.")
    removed = {item["id"]: item for item in redo["cuts"]}
    restored_ids, suggestion_ids = set(), set()
    for decision in [*payload["edit_decisions"], *payload["clean_cuts"]]:
        original = removed.get(decision.get("id"))
        if original is not None and decision == original:
            decision["status"] = "active"
            restored_ids.add(decision["id"])
            suggestion_ids.add(decision.get("suggestion_id") or decision["id"])
    overrides = dict(payload.get("automatic_clean_segment_overrides") or {})
    redone_segments = set()
    for segment in segments:
        segment_id = str(segment.id)
        saved = redo["segments"].get(segment_id)
        if saved and not segment.is_teacher_modified:
            segment.teacher_action = _segment_action(saved["teacher_action"])
            segment.teacher_note = saved["teacher_note"]
            segment.is_teacher_modified = True
            overrides[segment_id] = saved
            redone_segments.add(segment_id)
    payload["automatic_clean_segment_overrides"] = overrides
    for suggestion in payload["cleaning_suggestions"]:
        if suggestion.get("id") in suggestion_ids or (
            suggestion.get("segment_id") in redone_segments and suggestion.get("apply_kind") == "segment_override"
        ):
            suggestion["status"] = "applied"
    refresh_saved_automatic_clean_summary(payload)
    plan.plan_json = payload
    totals = _effective_clean_totals(plan, segments, timeline_words)
    _apply_effective_clean_totals(plan, totals)
    return {"status": "restored", "restored_automatic_cuts": len(restored_ids),
            "restored_segments": len(redone_segments),
            "estimated_output_duration_seconds": totals["estimated_duration"]}


def mark_manual_clean_review(plan: "EditPlan", segment_ids: set[str]) -> None:
    """Transfer edited segment decisions from automatic cleanup to teacher review."""
    if not isinstance(plan.plan_json, dict):
        return
    payload = deepcopy(plan.plan_json)
    tracked = payload.get("automatic_clean_segment_overrides") or {}
    for segment_id in segment_ids:
        tracked.pop(segment_id, None)
    if "automatic_clean_segment_overrides" in payload:
        payload["automatic_clean_segment_overrides"] = tracked
    for suggestion in payload.get("cleaning_suggestions") or []:
        if str(suggestion.get("segment_id")) in segment_ids and suggestion.get("apply_kind") == "segment_override":
            suggestion["status"] = "reviewed"
    refresh_saved_automatic_clean_summary(payload)
    plan.plan_json = payload


def saved_automatic_clean_summary(payload: dict) -> dict:
    active_cuts = [decision for decision in [*payload.get("edit_decisions", []), *payload.get("clean_cuts", [])]
                   if decision.get("status") == "active" and str(decision.get("source") or "").startswith("auto_clean_")]
    time_cuts = sum(decision.get("kind") == "clean_time_cut" for decision in active_cuts)
    tracked = dict(payload.get("automatic_clean_segment_overrides") or {})
    if "automatic_clean_segment_overrides" not in payload:
        tracked = {item["segment_id"]: item for item in payload.get("cleaning_suggestions", [])
                   if item.get("segment_id") and item.get("status") == "applied"
                   and item.get("apply_kind") == "segment_override"}
    applied_total = len(active_cuts) + len(tracked)
    ranges = [(float(item.get("start_time") or 0), float(item.get("end_time") or 0)) for item in active_cuts]
    ranges.extend((float(item["start_time"]), float(item["end_time"]))
                  for item in tracked.values() if item.get("start_time") is not None and item.get("end_time") is not None
                  and item.get("teacher_action", item.get("target_action")) == ACTION_CUT)
    covered = []
    duration = 0.0
    for start, end in sorted(ranges):
        duration += _uncovered_seconds(start, end, covered[-1:])
        if covered and start <= covered[-1][1]:
            covered[-1] = (covered[-1][0], max(end, covered[-1][1]))
        else:
            covered.append((start, end))
    return {"applied": bool(applied_total), "applied_total": applied_total,
            "created_time_cut_count": time_cuts, "applied_time_saved_seconds": round(duration, 3)}


def refresh_saved_automatic_clean_summary(payload: dict) -> None:
    summary = dict(payload.get("clean_summary") or {})
    summary.update(saved_automatic_clean_summary(payload))
    summary["status"] = "applied" if summary["applied"] else "suggested"
    payload["clean_summary"] = summary


def _filler_suggestions(
    profile: CleanProfile,
    words: list[dict[str, Any]],
    active_cut_keys: set[tuple[int | None, int | None]],
    active_cut_ranges: list[tuple[int, int]],
) -> list[dict[str, Any]]:
    suggestions: list[dict[str, Any]] = []
    normalized = [_normalize_word(word.get("text")) for word in words]
    claimed_indexes: set[int] = set()

    for start_index, _ in enumerate(words):
        if start_index in claimed_indexes:
            continue

        for phrase in profile.filler_phrases:
            end_index = start_index + len(phrase) - 1
            if end_index >= len(words):
                continue
            if any(index in claimed_indexes for index in range(start_index, end_index + 1)):
                continue
            if tuple(normalized[start_index:end_index + 1]) != phrase:
                continue

            first_word = words[start_index]
            last_word = words[end_index]
            word_start_index = int(first_word["word_index"])
            word_end_index = int(last_word["word_index"])
            if (word_start_index, word_end_index) in active_cut_keys or _word_range_overlaps(
                word_start_index,
                word_end_index,
                active_cut_ranges,
            ):
                break

            text = " ".join(str(words[index].get("text") or "") for index in range(start_index, end_index + 1))
            start_time = max(0.0, float(first_word["start_time"]) - profile.filler_padding_seconds)
            end_time = float(last_word["end_time"]) + profile.filler_padding_seconds
            suggestions.append({
                "id": f"clean-filler-{word_start_index}-{word_end_index}",
                "type": "filler_word",
                "title": "Remove filler word",
                "text": text.strip(),
                "reason": f"Remove filler phrase: {text.strip()}",
                "confidence": profile.filler_confidence,
                "start_time": round(start_time, 3),
                "end_time": round(end_time, 3),
                "duration": round(max(0.0, end_time - start_time), 3),
                "word_start_index": word_start_index,
                "word_end_index": word_end_index,
                "segment_id": first_word.get("segment_id"),
                "segment_index": first_word.get("segment_index"),
                "target_action": "cut",
                "apply_kind": "transcript_cut",
                "padding_seconds": profile.filler_padding_seconds,
            })
            claimed_indexes.update(range(start_index, end_index + 1))
            break

    return suggestions


def _dead_air_word_gap_suggestions(
    profile: CleanProfile,
    words: list[dict[str, Any]],
    active_cut_ranges: list[tuple[int, int]],
) -> list[dict[str, Any]]:
    """Create precise silence ranges between words, preserving teaching pauses."""
    suggestions: list[dict[str, Any]] = []
    ordered = sorted(words, key=lambda word: float(word.get("start_time", 0.0)))
    for previous, current in zip(ordered, ordered[1:]):
        if previous.get("is_estimated") or current.get("is_estimated"):
            continue
        previous_end = float(previous.get("end_time", 0.0))
        current_start = float(current.get("start_time", previous_end))
        gap = current_start - previous_end
        if gap < profile.dead_air_min_seconds:
            continue
        previous_index = int(previous.get("word_index", -1))
        current_index = int(current.get("word_index", -1))
        if _word_range_overlaps(previous_index, current_index, active_cut_ranges):
            continue
        # Keep a natural breath on both sides. Only the accidental excess is cut.
        keep_edge = 0.18
        cut_start = previous_end + keep_edge
        cut_end = current_start - keep_edge
        if cut_end - cut_start < 0.25:
            continue
        suggestions.append({
            "id": f"clean-dead-air-{previous_index}-{current_index}",
            "type": "dead_air",
            "title": "Trim dead air",
            "text": "",
            "reason": f"Trim {gap:.1f}s silent gap while preserving a natural pause",
            "confidence": profile.dead_air_confidence,
            "start_time": round(cut_start, 3),
            "end_time": round(cut_end, 3),
            "duration": round(cut_end - cut_start, 3),
            "word_start_index": None,
            "word_end_index": None,
            "segment_id": current.get("segment_id") or previous.get("segment_id"),
            "segment_index": current.get("segment_index"),
            "target_action": "shorten",
            "apply_kind": "time_cut",
        })
    return suggestions


def _repetition_suggestions(
    profile: CleanProfile,
    words: list[dict[str, Any]],
    active_cut_ranges: list[tuple[int, int]],
    claimed_indexes: set[int],
) -> list[dict[str, Any]]:
    suggestions: list[dict[str, Any]] = []
    normalized = [_normalize_word(word.get("text")) for word in words]

    for start_index in range(len(words)):
        if start_index in claimed_indexes or not normalized[start_index]:
            continue

        match = _find_repetition_match(profile, normalized, start_index, claimed_indexes)
        if not match:
            continue

        phrase_length, next_start = match
        cut_start = start_index
        cut_end = start_index + phrase_length - 1
        first_word = words[cut_start]
        last_word = words[cut_end]
        word_start_index = int(first_word["word_index"])
        word_end_index = int(last_word["word_index"])
        if _word_range_overlaps(word_start_index, word_end_index, active_cut_ranges):
            continue

        repeated_text = _join_words(words, cut_start, cut_end)
        resumed_text = _join_words(words, next_start, next_start + phrase_length - 1)
        suggestion_type, title, confidence = _repetition_kind(profile, normalized, start_index, phrase_length)
        reason = _repetition_reason(suggestion_type, repeated_text, resumed_text)
        padding = profile.filler_padding_seconds
        start_time = max(0.0, float(first_word["start_time"]) - padding)
        end_time = float(last_word["end_time"]) + padding

        suggestions.append({
            "id": f"clean-{suggestion_type}-{word_start_index}-{word_end_index}",
            "type": suggestion_type,
            "title": title,
            "text": repeated_text,
            "reason": reason,
            "confidence": confidence,
            "start_time": round(start_time, 3),
            "end_time": round(end_time, 3),
            "duration": round(max(0.0, end_time - start_time), 3),
            "word_start_index": word_start_index,
            "word_end_index": word_end_index,
            "segment_id": first_word.get("segment_id"),
            "segment_index": first_word.get("segment_index"),
            "target_action": "cut",
            "apply_kind": "transcript_cut",
            "padding_seconds": padding,
            "matched_text": resumed_text,
        })
        claimed_indexes.update(range(cut_start, next_start + phrase_length))

    suggestions.extend(_partial_word_false_starts(profile, words, normalized, active_cut_ranges, claimed_indexes))
    return suggestions


def _find_repetition_match(
    profile: CleanProfile,
    normalized: list[str],
    start_index: int,
    claimed_indexes: set[int],
) -> tuple[int, int] | None:
    max_len = min(profile.repeated_phrase_max_words, (len(normalized) - start_index) // 2)
    for phrase_length in range(max_len, profile.repeated_phrase_min_words - 1, -1):
        phrase = normalized[start_index:start_index + phrase_length]
        if any(not token for token in phrase):
            continue
        if any(index in claimed_indexes for index in range(start_index, start_index + phrase_length)):
            continue

        latest_next_start = min(
            len(normalized) - phrase_length,
            start_index + phrase_length + profile.repeated_phrase_gap_words,
        )
        for next_start in range(start_index + phrase_length, latest_next_start + 1):
            if any(index in claimed_indexes for index in range(next_start, next_start + phrase_length)):
                continue
            if normalized[next_start:next_start + phrase_length] == phrase:
                return phrase_length, next_start

    return None


def _partial_word_false_starts(
    profile: CleanProfile,
    words: list[dict[str, Any]],
    normalized: list[str],
    active_cut_ranges: list[tuple[int, int]],
    claimed_indexes: set[int],
) -> list[dict[str, Any]]:
    suggestions: list[dict[str, Any]] = []
    for index, word in enumerate(words):
        if index in claimed_indexes:
            continue
        raw_text = str(word.get("text") or "").strip()
        normalized_text = normalized[index]
        if len(normalized_text) < 2 or not raw_text.endswith("-"):
            continue

        word_start_index = int(word["word_index"])
        if _word_range_overlaps(word_start_index, word_start_index, active_cut_ranges):
            continue

        padding = profile.filler_padding_seconds
        start_time = max(0.0, float(word["start_time"]) - padding)
        end_time = float(word["end_time"]) + padding
        suggestions.append({
            "id": f"clean-false-start-{word_start_index}-{word_start_index}",
            "type": "false_start",
            "title": "Remove false start",
            "text": raw_text,
            "reason": f"Remove abandoned word fragment before the sentence continues: {raw_text}",
            "confidence": profile.repeated_phrase_confidence,
            "start_time": round(start_time, 3),
            "end_time": round(end_time, 3),
            "duration": round(max(0.0, end_time - start_time), 3),
            "word_start_index": word_start_index,
            "word_end_index": word_start_index,
            "segment_id": word.get("segment_id"),
            "segment_index": word.get("segment_index"),
            "target_action": "cut",
            "apply_kind": "transcript_cut",
            "padding_seconds": padding,
        })
        claimed_indexes.add(index)

    return suggestions


def _repeated_explanation_suggestions(profile: CleanProfile, segments: list[Any]) -> list[dict[str, Any]]:
    suggestions: list[dict[str, Any]] = []
    claimed_segment_ids: set[str] = set()

    for index, segment in enumerate(segments):
        if segment.is_teacher_modified or str(segment.id) in claimed_segment_ids:
            continue
        segment_tokens = _content_tokens(segment.text)
        if len(segment_tokens) < profile.repeated_explanation_min_tokens:
            continue

        for next_segment in segments[index + 1:index + 3]:
            if next_segment.is_teacher_modified or str(next_segment.id) in claimed_segment_ids:
                continue
            next_tokens = _content_tokens(next_segment.text)
            if len(next_tokens) < profile.repeated_explanation_min_tokens:
                continue

            similarity = _jaccard_similarity(segment_tokens, next_tokens)
            if similarity < profile.repeated_explanation_similarity:
                continue

            duplicate = _less_useful_segment(segment, next_segment)
            original = next_segment if duplicate is segment else segment
            duration = float(duplicate.duration or max(0.0, duplicate.end_time - duplicate.start_time) or 0.0)
            suggestions.append({
                "id": f"clean-repeated-explanation-{duplicate.id}",
                "type": "repeated_explanation",
                "title": "Review repeated explanation",
                "text": _clip_text(duplicate.text),
                "reason": (
                    "Cut likely repeated explanation "
                    f"(similar to segment {original.segment_index}, {similarity * 100:.0f}% token overlap)"
                ),
                "confidence": profile.repeated_explanation_confidence,
                "start_time": round(float(duplicate.start_time), 3),
                "end_time": round(float(duplicate.end_time), 3),
                "duration": round(duration, 3),
                "segment_id": str(duplicate.id),
                "segment_index": duplicate.segment_index,
                "target_action": "cut",
                "apply_kind": "report_only",
                "duplicate_of_segment_id": str(original.id),
                "duplicate_of_segment_index": original.segment_index,
            })
            claimed_segment_ids.add(str(duplicate.id))
            break

    return suggestions


def _text_false_start_suggestions(profile: CleanProfile, segments: list[Any]) -> list[dict[str, Any]]:
    """Detect false starts in segment text via regex: self-corrections, cut-offs, repeated openings."""
    suggestions: list[dict[str, Any]] = []
    for segment in segments:
        if segment.is_teacher_modified or not segment.text:
            continue
        text = str(segment.text)

        detected = detect_false_starts(text)
        for item in detected:
            # Map the position to segment timing (rough estimate)
            offset_ratio = item["position"] / max(len(text), 1)
            estimated_time = float(segment.start_time) + offset_ratio * float(
                segment.end_time - segment.start_time
            )
            suggestions.append({
                "id": f"clean-text-false-start-{segment.id}-{item['position']}",
                "type": "false_start",
                "title": "Review false start",
                "text": _clip_text(item["text"]),
                "reason": item["reason"],
                "confidence": profile.restarted_sentence_confidence,
                "start_time": round(max(float(segment.start_time), estimated_time - 0.5), 3),
                "end_time": round(min(float(segment.end_time), estimated_time + 0.5), 3),
                "duration": 1.0,
                "segment_id": str(segment.id),
                "segment_index": segment.segment_index,
                "target_action": "cut",
                "apply_kind": "report_only",
                "word_start_index": None,
                "word_end_index": None,
                "padding_seconds": 0.0,
            })

    return suggestions


def _segment_suggestions(profile: CleanProfile, segments: list[Any], *, include_dead_air: bool = True) -> list[dict[str, Any]]:
    suggestions: list[dict[str, Any]] = []
    for segment in segments:
        if segment.is_teacher_modified:
            continue

        duration = float(segment.duration or max(0.0, segment.end_time - segment.start_time) or 0.0)
        pause_seconds = float(segment.pause_duration_total or 0.0)
        pause_ratio = pause_seconds / max(duration, 0.1)
        importance = float(segment.importance_score if segment.importance_score is not None else 0.5)
        fluency = float(segment.fluency_score if segment.fluency_score is not None else 1.0)
        filler_count = int(segment.filler_count or 0)
        segment_type = _enum_value(segment.segment_type)

        if _is_bad_take(profile, segment, pause_ratio, importance, fluency, filler_count, segment_type):
            suggestions.append({
                "id": f"clean-bad-take-{segment.id}",
                "type": "bad_take",
                "title": "Cut bad take",
                "text": _clip_text(segment.text),
                "reason": _bad_take_reason(segment_type, importance, fluency, filler_count, pause_ratio),
                "confidence": profile.bad_take_confidence,
                "start_time": round(float(segment.start_time), 3),
                "end_time": round(float(segment.end_time), 3),
                "duration": round(duration, 3),
                "segment_id": str(segment.id),
                "segment_index": segment.segment_index,
                "target_action": "cut",
                "apply_kind": "segment_override",
            })
            continue

        if include_dead_air and pause_seconds >= profile.dead_air_min_seconds and pause_ratio >= profile.dead_air_pause_ratio:
            suggestions.append({
                "id": f"clean-dead-air-{segment.id}",
                "type": "dead_air",
                "title": "Trim dead air",
                "text": _clip_text(segment.text),
                "reason": f"{pause_seconds:.1f}s of dead air in segment {segment.segment_index}",
                "confidence": profile.dead_air_confidence,
                "start_time": round(float(segment.start_time), 3),
                "end_time": round(float(segment.end_time), 3),
                "duration": round(pause_seconds, 3),
                "segment_id": str(segment.id),
                "segment_index": segment.segment_index,
                "target_action": "shorten",
                "apply_kind": "segment_override",
            })

        # Report filler words per segment for actionable insights
        filler_count = int(segment.filler_count or 0)
        if filler_count > 0 and not _is_bad_take(profile, segment, pause_ratio, importance, fluency, filler_count, segment_type):
            filler_list = segment.filler_words if isinstance(segment.filler_words, list) else []
            filler_sample = ", ".join(str(w) for w in (filler_list[:3] if filler_list else []))
            if filler_sample:
                suggestions.append({
                    "id": f"clean-filler-report-{segment.id}",
                    "type": "filler_word",
                    "title": "Filler words detected",
                    "text": _clip_text(segment.text),
                    "reason": f"{filler_count} filler words in segment {segment.segment_index} ({filler_sample})",
                    "confidence": profile.filler_confidence * 0.75,
                    "start_time": round(float(segment.start_time), 3),
                    "end_time": round(float(segment.end_time), 3),
                    "duration": round(duration, 3),
                    "segment_id": str(segment.id),
                    "segment_index": segment.segment_index,
                    "target_action": "keep",
                    "apply_kind": "report_only",
                    "word_start_index": None,
                    "word_end_index": None,
                    "padding_seconds": 0.0,
                })

    return suggestions


def _is_bad_take(
    profile: CleanProfile,
    segment: Any,
    pause_ratio: float,
    importance: float,
    fluency: float,
    filler_count: int,
    segment_type: str | None,
) -> bool:
    if segment_type in {TYPE_FILLER, TYPE_PAUSE, TYPE_REPETITION}:
        return importance <= profile.bad_take_importance_max + 0.1
    if getattr(segment, "has_repetition", False) and importance <= profile.bad_take_importance_max:
        return True
    if pause_ratio >= profile.bad_take_pause_ratio and importance <= profile.bad_take_importance_max + 0.15:
        return True
    return (
        importance <= profile.bad_take_importance_max
        and fluency <= profile.bad_take_fluency_max
        and filler_count >= profile.bad_take_filler_min
    )


def _active_cut_keys(plan: Any) -> set[tuple[int | None, int | None]]:
    if not plan:
        return set()
    payload = normalize_plan_payload(plan.plan_json)
    return {
        (decision.get("word_start_index"), decision.get("word_end_index"))
        for decision in payload.get("edit_decisions", [])
        if decision.get("kind") == "transcript_cut" and decision.get("status") == "active"
    }


def _active_cut_ranges(plan: Any) -> list[tuple[int, int]]:
    if not plan:
        return []
    payload = normalize_plan_payload(plan.plan_json)
    ranges: list[tuple[int, int]] = []
    for decision in payload.get("edit_decisions", []):
        if decision.get("kind") != "transcript_cut" or decision.get("status") != "active":
            continue
        start = decision.get("word_start_index")
        end = decision.get("word_end_index")
        if start is None or end is None:
            continue
        ranges.append((int(start), int(end)))
    return ranges


def _summary(suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    by_type = {
        "filler_word": 0,
        "dead_air": 0,
        "bad_take": 0,
        "false_start": 0,
        "repeated_phrase": 0,
        "restarted_sentence": 0,
        "repeated_explanation": 0,
    }
    estimated_time_saved = 0.0
    applicable_total = 0
    report_only_total = 0
    for suggestion in suggestions:
        by_type[suggestion["type"]] = by_type.get(suggestion["type"], 0) + 1
        if suggestion.get("apply_kind") == "report_only":
            report_only_total += 1
        elif _is_applicable(suggestion):
            applicable_total += 1
            estimated_time_saved += float(suggestion.get("duration") or 0.0)

    return {
        "suggestions_total": len(suggestions),
        "detected_total": len(suggestions),
        "applicable_total": applicable_total,
        "report_only_total": report_only_total,
        "filler_word_count": by_type.get("filler_word", 0),
        "dead_air_count": by_type.get("dead_air", 0),
        "bad_take_count": by_type.get("bad_take", 0),
        "false_start_count": by_type.get("false_start", 0),
        "repeated_phrase_count": by_type.get("repeated_phrase", 0),
        "restarted_sentence_count": by_type.get("restarted_sentence", 0),
        "repeated_explanation_count": by_type.get("repeated_explanation", 0),
        "repetition_suggestion_count": sum(by_type.get(kind, 0) for kind in REPETITION_SUGGESTION_TYPES),
        "estimated_time_saved_seconds": round(estimated_time_saved, 3),
    }


def _is_applicable(suggestion: dict[str, Any]) -> bool:
    return suggestion.get("apply_kind") in ("segment_override", "time_cut", "transcript_cut") and (
        float(suggestion.get("confidence") or 0.0) >= MIN_AUTO_APPLY_CONFIDENCE
    )


def _uncovered_seconds(start: float, end: float, ranges: list[tuple[float, float]]) -> float:
    cursor = start
    uncovered = 0.0
    for left, right in sorted(ranges):
        if right <= cursor:
            continue
        if left >= end:
            break
        uncovered += max(0.0, left - cursor)
        cursor = max(cursor, right)
    return uncovered + max(0.0, end - cursor)


def _saved_cut_ranges(plan: "EditPlan", segments: list[Any]) -> list[tuple[float, float]]:
    return [
        (float(segment.start_time), float(segment.end_time))
        for segment in segments if _final_action(segment) == ACTION_CUT
    ] + [
        (interval["start_time"], interval["end_time"])
        for interval in list_active_transcript_cut_intervals(plan)
    ]


def _effective_clean_totals(plan: "EditPlan", segments: list[Any], words: list[dict[str, Any]]) -> dict:
    counts = {"keep": 0, "cut": 0, "shorten": 0, "highlight": 0}
    full_cuts = []
    filler_count = 0
    silence = 0.0
    for segment in segments:
        action = _final_action(segment)
        counts[action] = counts.get(action, 0) + 1
        if action == ACTION_CUT:
            full_cuts.append((float(segment.start_time), float(segment.end_time)))
            filler_count += int(segment.filler_count or 0)
            silence += float(segment.pause_duration_total or 0.0)

    payload = normalize_plan_payload(plan.plan_json)
    accounted_silence_ranges = list(full_cuts)
    for decision in payload.get("clean_cuts", []):
        if decision.get("status") == "active" and decision.get("type") == "dead_air":
            start, end = float(decision["start_time"]), float(decision["end_time"])
            silence += _uncovered_seconds(start, end, accounted_silence_ranges)
            accounted_silence_ranges.append((start, end))

    filler_indexes = set()
    for decision in payload.get("edit_decisions", []):
        if decision.get("status") != "active" or decision.get("source") != "auto_clean_filler_word":
            continue
        first, last = decision.get("word_start_index"), decision.get("word_end_index")
        if type(first) is not int or type(last) is not int or first < 0 or last < first:
            continue
        if _uncovered_seconds(float(decision["start_time"]), float(decision["end_time"]), full_cuts) < .001:
            continue
        for index in range(first, last + 1):
            word = words[index] if index < len(words) else None
            if word is None or _uncovered_seconds(float(word["start_time"]), float(word["end_time"]), full_cuts) >= .001:
                filler_indexes.add(index)

    timeline = build_synced_timeline_plan(plan=plan, segments=segments)
    return {
        "estimated_duration": timeline["export_plan"]["estimated_output_duration_seconds"],
        "segments_total": len(segments),
        "segments_keep": counts["keep"],
        "segments_cut": counts["cut"],
        "segments_highlight": counts["highlight"],
        "filler_words_removed": filler_count + len(filler_indexes),
        "silence_removed_seconds": round(silence, 2),
    }


def _apply_effective_clean_totals(plan: "EditPlan", totals: dict) -> None:
    for key, value in totals.items():
        setattr(plan, key, value)


def _profile(profile_id: str) -> CleanProfile:
    try:
        return CLEANING_PROFILES[profile_id]
    except KeyError as exc:
        raise ValueError(f"Unknown cleaning profile: {profile_id}") from exc


def _normalize_word(value: Any) -> str:
    text = str(value or "").lower()
    return re.sub(r"^[^\w']+|[^\w']+$", "", text)


def _claimed_word_indexes(suggestions: list[dict[str, Any]]) -> set[int]:
    indexes: set[int] = set()
    for suggestion in suggestions:
        start = suggestion.get("word_start_index")
        end = suggestion.get("word_end_index")
        if start is None or end is None:
            continue
        indexes.update(range(int(start), int(end) + 1))
    return indexes


def _word_range_overlaps(start: int, end: int, ranges: list[tuple[int, int]]) -> bool:
    return any(end >= range_start and start <= range_end for range_start, range_end in ranges)


def _join_words(words: list[dict[str, Any]], start: int, end: int) -> str:
    return " ".join(str(words[index].get("text") or "").strip() for index in range(start, end + 1)).strip()


def _repetition_kind(
    profile: CleanProfile,
    normalized: list[str],
    start_index: int,
    phrase_length: int,
) -> tuple[str, str, float]:
    if phrase_length >= profile.restarted_sentence_min_words:
        return "restarted_sentence", "Remove restarted sentence", profile.restarted_sentence_confidence
    if normalized[start_index] in FALSE_START_LEADS and phrase_length <= 4:
        return "false_start", "Remove false start", profile.repeated_phrase_confidence
    return "repeated_phrase", "Remove repeated phrase", profile.repeated_phrase_confidence


def _repetition_reason(suggestion_type: str, repeated_text: str, resumed_text: str) -> str:
    if suggestion_type == "restarted_sentence":
        return f"Remove the first attempt at a sentence that restarts as: {resumed_text}"
    if suggestion_type == "false_start":
        return f"Remove the false start before the speaker resumes: {resumed_text}"
    return f"Remove repeated phrase: {repeated_text}"


def _content_tokens(value: Any) -> set[str]:
    return {
        token
        for token in re.findall(r"[a-z0-9']+", str(value or "").lower())
        if token and token not in CONTENT_STOPWORDS and len(token) > 2
    }


def _jaccard_similarity(left: set[str], right: set[str]) -> float:
    if not left or not right:
        return 0.0
    return len(left & right) / len(left | right)


def _less_useful_segment(left: Any, right: Any) -> Any:
    left_importance = float(left.importance_score if left.importance_score is not None else 0.5)
    right_importance = float(right.importance_score if right.importance_score is not None else 0.5)
    if abs(left_importance - right_importance) >= 0.1:
        return left if left_importance < right_importance else right

    left_fluency = float(left.fluency_score if left.fluency_score is not None else 1.0)
    right_fluency = float(right.fluency_score if right.fluency_score is not None else 1.0)
    if abs(left_fluency - right_fluency) >= 0.1:
        return left if left_fluency < right_fluency else right

    return right


def _clip_text(value: Any, limit: int = 140) -> str:
    text = " ".join(str(value or "").split())
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + "..."


def _bad_take_reason(
    segment_type: str | None,
    importance: float,
    fluency: float,
    filler_count: int,
    pause_ratio: float,
) -> str:
    if segment_type in {TYPE_FILLER, TYPE_PAUSE, TYPE_REPETITION}:
        return f"Cut low-value {segment_type.replace('_', ' ')} segment"
    if pause_ratio >= 0.55:
        return f"Cut mostly dead air ({pause_ratio * 100:.0f}% pause)"
    return f"Cut low-importance bad take (importance {importance:.2f}, fluency {fluency:.2f}, {filler_count} fillers)"


def _final_action(segment: Any) -> str:
    action = segment.teacher_action if segment.is_teacher_modified and segment.teacher_action else segment.action
    return _enum_value(action) or ACTION_KEEP


def _enum_value(value: Any) -> str | None:
    return getattr(value, "value", value) if value is not None else None


def _segment_action(value: str) -> Any:
    try:
        from db.models import SegmentAction

        return SegmentAction(value)
    except Exception:
        return value
