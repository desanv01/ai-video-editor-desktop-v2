"""
Agent 2 — Content Understanding Agent (LLM + RAG)

Phase D: Full analysis agent.

Goal: Understand WHAT is being taught in each segment of the lecture.

For each transcript chunk (~60s):
  1. Retrieves relevant course materials from Qdrant via semantic search
  2. Labels the main topic
  3. Generates a brief summary
  4. Assigns importance score (0.0 - 1.0)
  5. Classifies type (core_content / example / filler / qa / transition / ...)
  6. Preserves speaker labels from diarization

Also generates auto chapter markers from topic transitions.
"""

import asyncio
import uuid
import logging
import re
from typing import List
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, delete
from services.progress import report_activity, warn_analysis
from db.models import ProjectAsset, Video, Transcript, Segment, SegmentType, VideoStatus
from services.lecture_structure import build_structure_references_from_assets
from services.llm import StructuredBatchAnalysis, is_unit_score, llm_service
from providers import ProviderKind
from rag.vector_store import rag_service
from config import settings
from desktop_native.agent_transactions import commit_native, fresh_read, snapshot

logger = logging.getLogger(__name__)

CONTENT_ANALYSIS_PROMPT = """You are an educational content analyst. Analyze transcript segments from a lecture video and determine their educational value.

For each segment, provide:
1. topic_label: The main topic discussed (short, 2-6 words)
2. summary: Brief summary of the content (1-2 sentences)
3. importance_score: Float from 0.0 to 1.0
   - 0.9-1.0 = Essential core concept that MUST be kept
   - 0.7-0.8 = Important explanation, worked example, or key insight
   - 0.5-0.6 = Supplementary info, context setting, or review
   - 0.3-0.4 = Tangential digression, administrative remark
   - 0.0-0.2 = Pure filler, silence, or completely irrelevant
4. segment_type: One of: core_content, example, filler, qa, transition, intro_outro, repetition, pause

Use course materials only where their content matches what the speaker actually teaches. Treat the transcript as the primary evidence for the topic label. Student Q&A segments that clarify important concepts should also score well.
Prioritize instructional context that later sections rely on, including prerequisite definitions, notation, setup for worked examples, and explanations of why a method works. Preserve exact technical terms, symbols, and distinctions when supported by the transcript.
Use topic_label as a complete, descriptive chapter title. Reuse the same wording for consecutive sections that teach the same topic. Change it when the lecture moves to a distinct concept, method, or worked example. Avoid generic titles, partial sentences, and document headings that the speaker does not substantively discuss.

If a segment contains a speaker transition (e.g. student asking a question), note this in the summary.

IMPORTANT: Return ONLY valid JSON. No markdown, no extra text.

{
  "segments": [
    {
      "segment_index": 0,
      "topic_label": "Bubble Sort Algorithm",
      "summary": "Instructor explains how bubble sort works by comparing adjacent elements and swapping them.",
      "importance_score": 0.85,
      "segment_type": "core_content"
    }
  ]
}"""


async def run_content_understanding_agent(video_id: str, db: AsyncSession) -> dict:
    if not settings.is_native_desktop:
        return await _run_content_understanding_agent(video_id, db)
    try:
        return await _run_content_understanding_agent(video_id, db)
    except BaseException:
        await db.rollback()
        raise


async def _run_content_understanding_agent(video_id: str, db: AsyncSession) -> dict:
    """
    Analyze transcript segments for educational content and importance.

    Creates Segment records in the database — these are used by
    Agents 3 and 4 to attach their own analysis, and by Agent 5
    to build the final edit plan.

    Returns:
        {"status": "success", "segments_analyzed": N, "chapters": [...]}
    """
    video = await db.get(Video, video_id)
    if not video:
        raise ValueError(f"Video {video_id} not found")

    video.status = VideoStatus.ANALYZING
    await db.flush()

    result = await db.execute(
        select(Transcript).where(Transcript.video_id == video_id)
    )
    transcript = result.scalar_one_or_none()
    if not transcript or not transcript.segments_json:
        raise ValueError(f"No transcript found for video {video_id}")

    project_references = []
    if settings.is_native_desktop:
        if video.project_id:
            assets = (await db.scalars(select(ProjectAsset).where(ProjectAsset.project_id == video.project_id))).all()
            project_references = build_structure_references_from_assets(assets)
        video = snapshot(video, ("id",))
        transcript = snapshot(transcript, ("segments_json",))
        await commit_native(db)

    # ── Step 1: Chunk transcript into ~60s segments ──
    raw_segments = transcript.segments_json
    chunks = await asyncio.to_thread(rag_service.chunk_transcript_segments, raw_segments, target_duration=60.0)

    if not chunks:
        return {
            "status": "success",
            "segments_analyzed": 0,
            "chapters": [],
            "chat_provider": llm_service.provider_id_for_kind(ProviderKind.CHAT),
            "model": settings.AGENT2_MODEL,
        }

    logger.info(f"Agent 2: Analyzing {len(chunks)} chunks for video {video_id}")

    # ── Step 2: Analyze each batch with RAG context ──
    analysis = StructuredBatchAnalysis("segments")
    provider = llm_service.provider_id_for_kind(ProviderKind.CHAT)
    batch_size = 5
    shared_material_matches = 0
    project_material_matches = 0
    retrieval_errors = 0

    for batch_start in range(0, len(chunks), batch_size):
        report_activity(f"Analyzing sections {batch_start + 1}–{min(batch_start + batch_size, len(chunks))} of {len(chunks)}",
                        fraction=batch_start / len(chunks), provider=provider, model=settings.AGENT2_MODEL)
        batch = chunks[batch_start:batch_start + batch_size]

        # RAG: retrieve relevant course materials for this batch
        query_prefix_length = 500 // len(batch)
        batch_query = " ".join(c["text"][:query_prefix_length] for c in batch)
        try:
            rag_results = await rag_service.search(
                query=batch_query[:500], top_k=4, source_type="course_material", score_threshold=0.3,
            )
        except Exception:
            if not settings.is_native_desktop:
                raise
            retrieval_errors += 1
            if retrieval_errors == 1:
                warn_analysis("Shared course material search was unavailable. Content analysis continued with the transcript and available project materials.")
            rag_results = []

        project_matches = await asyncio.to_thread(_relevant_project_material, batch, project_references)
        project_material_matches += len(project_matches)
        shared_material_matches += len(rag_results)
        context_parts = list(project_matches)
        for match in rag_results:
            metadata = match.get("metadata") or {}
            filename = metadata.get("filename") or "Shared course material"
            page = f", page {metadata['page_num']}" if metadata.get("page_num") else ""
            context_parts.append(f"Shared resource ({filename}{page}): {match['text'][:1000]}")
        context = "\n\n".join(context_parts) if context_parts else "No relevant material was found for these transcript sections."

        # Build segment descriptions
        segment_descriptions = {}
        for i, chunk in enumerate(batch):
            idx = batch_start + i
            meta = chunk.get("metadata", {})
            speakers = meta.get("speakers", "")
            speaker_info = f" [Speakers: {speakers}]" if speakers else ""
            segment_descriptions[idx] = (
                f"Segment {idx} [{meta.get('start_time', 0):.1f}s - {meta.get('end_time', 0):.1f}s]{speaker_info}:\n{chunk['text']}"
            )

        async def request(indices: list[int], retry: bool) -> dict:
            if retry:
                report_activity(
                    f"Retrying content analysis for sections {indices[0] + 1}–{indices[-1] + 1} of {len(chunks)}",
                    fraction=indices[0] / len(chunks), provider=provider, model=settings.AGENT2_MODEL,
                )
            segments_text = "\n\n".join(segment_descriptions[index] for index in indices)
            prior = analysis.results.get(indices[0] - 1)
            continuity = f"\n\nPrevious section topic: {prior['topic_label']}" if prior else ""
            messages = [
                {"role": "system", "content": CONTENT_ANALYSIS_PROMPT},
                {"role": "user", "content": (
                    f"## Relevant Course Materials\n{context}{continuity}"
                    f"\n\n## Transcript Segments to Analyze\n{segments_text}"
                    f"\n\nReturn one complete JSON entry per segment, matching exactly these segment_index values: {indices}."
                )},
            ]
            return await llm_service.chat_json(messages, model=settings.AGENT2_MODEL, temperature=0.1, max_tokens=4096)

        await analysis.collect(list(segment_descriptions), request, _valid_content_entry)

    summary = analysis.summary(len(chunks))
    summary["material_retrieval"] = {"project_matches": project_material_matches,
                                     "shared_matches": shared_material_matches, "shared_search_errors": retrieval_errors}
    if summary["fallback_segments"]:
        warn_analysis("Some sections used local content rules. Check the topic labels.")
        logger.warning("Agent 2 used local content rules for %d sections", summary["fallback_segments"])

    # ── Step 3: Create Segment records in DB ──
    if settings.is_native_desktop:
        current = await fresh_read(db, select(Video).where(Video.id == video_id))
        video = current.scalar_one_or_none()
        if not video:
            raise ValueError(f"Video {video_id} not found")
        # An interrupted attempt may already have committed its segments. Replace
        # only unreviewed generated rows within this same writer transaction.
        existing = (await db.execute(select(Segment).where(Segment.video_id == video_id))).scalars().all()
        if any(seg.is_teacher_modified or seg.teacher_note or seg.teacher_action for seg in existing):
            raise ValueError("This project has saved decisions. Reopen the saved review before regenerating sections.")
        if existing:
            await db.execute(delete(Segment).where(Segment.video_id == video_id))
    created_segments = []
    for i, chunk in enumerate(chunks):
        meta = chunk.get("metadata", {})
        entry = analysis.results.get(i) or _fallback_content_analysis(i, chunk)

        # Extract speaker from chunk metadata
        speaker_label = meta.get("speakers")

        segment = Segment(
            id=uuid.uuid4(),
            video_id=video.id,
            segment_index=i,
            start_time=meta.get("start_time", 0),
            end_time=meta.get("end_time", 0),
            duration=meta.get("duration", 0),
            text=chunk["text"],
            speaker=speaker_label,
            topic_label=entry["topic_label"].strip(),
            summary=entry["summary"].strip(),
            importance_score=float(entry["importance_score"]),
            segment_type=SegmentType(entry["segment_type"]),
        )
        db.add(segment)
        created_segments.append(segment)

    await db.flush()

    # ── Step 4: Generate auto chapter markers ──
    chapters = _generate_chapters(created_segments)
    if settings.is_native_desktop:
        await commit_native(db)

    logger.info(
        f"Agent 2 complete: {len(created_segments)} segments, "
        f"{len(chapters)} chapters"
    )

    return {
        "status": "success",
        "segments_analyzed": len(created_segments),
        "chapters": chapters,
        **summary,
        "chat_provider": provider,
        "model": settings.AGENT2_MODEL,
    }


def _relevant_project_material(batch: list[dict], references: list[dict]) -> list[str]:
    """Retrieve a bounded amount of project-local evidence from extracted pages."""
    def terms(text):
        return {word for word in re.findall(r"[^\W\d_]+", str(text).casefold()) if len(word) >= 4}

    spoken = [terms(chunk.get("text") or "") for chunk in batch]
    matches = []
    for reference in references:
        for page in reference.get("items") or []:
            if not isinstance(page, dict):
                continue
            text = page.get("text") or page.get("title") or ""
            document_terms = terms(text)
            overlap = max((len(document_terms & words) for words in spoken), default=0)
            score = overlap / max(8, min(32, len(document_terms)))
            if overlap >= 3 and score >= .18:
                label = reference.get("source_filename") or "Project document"
                page_info = f", page {page['index']}" if page.get("index") is not None else ""
                matches.append((score, f"Project resource ({label}{page_info}): {str(text)[:800]}"))
    matches.sort(reverse=True)
    return list(dict.fromkeys(description for _, description in matches))[:3]


def _valid_content_entry(entry: dict) -> bool:
    segment_type = entry.get("segment_type")
    return (
        isinstance(segment_type, str) and segment_type in SegmentType._value2member_map_
        and is_unit_score(entry.get("importance_score"))
        and isinstance(entry.get("topic_label"), str) and 0 < len(entry["topic_label"].strip()) <= 255
        and isinstance(entry.get("summary"), str) and bool(entry["summary"].strip())
    )


def _generate_chapters(segments: List[Segment]) -> List[dict]:
    """
    Generate YouTube-style chapter markers from topic transitions.

    A new chapter starts when the topic_label changes significantly
    from the previous segment (and the segment has reasonable importance).
    """
    if not segments:
        return []

    chapters = []
    current_topic = None

    for seg in segments:
        topic = (seg.topic_label or "").strip()
        topic_key = " ".join(topic.casefold().split()).rstrip(".!?")

        # New chapter if topic changed and importance is reasonable
        if topic_key and topic_key != current_topic and (seg.importance_score or 0) >= 0.3:
            minutes = int(seg.start_time // 60)
            seconds = int(seg.start_time % 60)
            chapters.append({
                "timestamp": seg.start_time,
                "label": f"{minutes:02d}:{seconds:02d} — {topic}",
                "topic": topic,
                "segment_index": seg.segment_index,
            })
            current_topic = topic_key

    return chapters


def _fallback_content_analysis(segment_index: int, chunk: dict) -> dict:
    """Conservative local analysis when the LLM/RAG call is unavailable."""
    text = (chunk.get("text") or "").strip()
    words = text.split()
    lower = text.lower()

    filler_markers = [
        "um", "uh", "erm", "ah", "okay", "okay so", "you know",
        "sekejap", "kejap", "macam", "aa", "aaa",
    ]
    filler_pattern = r"\b(?:" + "|".join(map(re.escape, sorted(filler_markers, key=len, reverse=True))) + r")\b"
    filler_hits = len(re.findall(filler_pattern, lower))
    word_count = len(words)

    if word_count < 8:
        importance = 0.15
        segment_type = "pause"
        topic = "Pause or filler"
    elif filler_hits >= max(5, word_count // 12):
        importance = 0.25
        segment_type = "filler"
        topic = "Delivery filler"
    elif any(term in lower for term in ("introduction", "intro", "recap", "summary", "kesimpulan")):
        importance = 0.45
        segment_type = "intro_outro"
        topic = "Intro or recap"
    elif "?" in text or any(term in lower for term in ("question", "soalan", "jawapan")):
        importance = 0.55
        segment_type = "qa"
        topic = "Question discussion"
    else:
        importance = 0.65
        segment_type = "core_content"
        topic = "Lecture content"

    return {
        "segment_index": segment_index,
        "topic_label": topic,
        "summary": text[:180] if text else "No meaningful speech detected.",
        "importance_score": importance,
        "segment_type": segment_type,
    }
