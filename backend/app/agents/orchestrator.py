"""
LangGraph Orchestrator — the central pipeline that coordinates all 5 agents.

Phase F: Production-ready orchestration.

CRITICAL ORDERING:
  Agent 2 CREATES Segment records (content analysis).
  Agents 3 and 4 UPDATE those Segment records (fluency + visual data).
  Therefore: Agent 2 must finish BEFORE Agents 3 and 4 start.

Correct graph flow:
  transcribe → embed_transcript → content_understanding → [fluency ‖ visual_structure] → plan_edits → END
                                                            (parallel, separate DB sessions)

Key design decisions:
  - Each parallel agent gets its own DB session to avoid write conflicts
  - Progress is tracked per-step for the desktop app to poll
  - Each node catches exceptions and reports them without crashing the pipeline
  - The pipeline PAUSES after edit planning — teacher reviews in the desktop app
  - Rendering is triggered separately after teacher approval
"""

import asyncio
import hashlib
import json
import traceback
import logging
from copy import deepcopy
from config import settings
from desktop_native.agent_transactions import commit_native, fresh_read, snapshot
from typing import TypedDict, Optional

from agents.transcription import run_transcription_agent
from agents.content_understanding import run_content_understanding_agent
from agents.fluency import run_fluency_agent
from agents.visual_structure import run_visual_structure_agent
from agents.edit_planner import (
    run_edit_planner_agent, StaleEditPlanningError,
    _capture_native_plan_guard, _store_native_plan_guard,
    _clear_native_plan_guard, _read_guarded_native_plan,
)
from services.renderer import render_final_video
from services.progress import (
    PipelineStep, init_progress, start_step, complete_step, fail_step, report_activity, warn_analysis,
)
from services.render_jobs import (
    RenderCancelled,
    cancel_render_job,
    claim_render_job,
    complete_render_job,
    fail_render_job,
)
from rag.vector_store import rag_service
from db.models import ProjectAsset, Video, VideoStatus
from db.database import async_session

logger = logging.getLogger(__name__)


def classify_video_type(project_assets: list) -> str:
    """
    Inspect project assets and classify the video type for pipeline routing.

    Returns one of:
    - "camera_with_slides": Camera/face video + PDF slide deck → use slide alignment
    - "screen_recording": Screen capture → use existing PySceneDetect
    - "mixed_pip": Already composited PiP → use existing PySceneDetect
    - "camera_only": Face video with no slides → skip visual analysis
    """
    # sync_role values to check for:
    CAMERA_ROLES = {"camera_overlay", "camera"}
    SCREEN_ROLES = {"screen_reference", "screen"}
    SLIDE_ROLES = {"structure_reference"}

    has_camera = any(
        getattr(a, 'sync_role', None) in CAMERA_ROLES
        or getattr(a, 'role', None) in CAMERA_ROLES
        for a in project_assets
    )
    has_slides = any(
        getattr(a, 'sync_role', None) in SLIDE_ROLES
        or getattr(a, 'role', None) == 'slides'
        or getattr(a, 'kind', None) in ('slide_deck', 'pdf_notes')
        for a in project_assets
    )
    has_screen = any(
        getattr(a, 'sync_role', None) in SCREEN_ROLES
        or getattr(a, 'role', None) in SCREEN_ROLES
        for a in project_assets
    )

    if has_camera and has_slides:
        return "camera_with_slides"
    if has_screen:
        return "screen_recording"
    if has_camera and not has_slides:
        return "camera_only"
    return "mixed_pip"


# ═══════════════════════════════════════════
#  PUBLIC API
# ═══════════════════════════════════════════

async def _checkpoint_inputs(db, video_id):
    """Bind resumable work to the committed transcript and segment identities."""
    from sqlalchemy import select
    from db.models import Transcript, Segment
    transcript = (await db.execute(select(Transcript).where(Transcript.video_id == video_id))).scalar_one()
    segments = (await db.execute(select(Segment.id, Segment.text, Segment.start_time, Segment.end_time)
                .where(Segment.video_id == video_id).order_by(Segment.segment_index))).all()
    def digest(data):
        return hashlib.sha256(json.dumps(data, default=str, sort_keys=True).encode()).hexdigest()
    result = {"speech": digest([str(transcript.id), transcript.segments_json]),
              "segments": digest([tuple(s) for s in segments]) if segments else None}
    await commit_native(db)
    return result


async def _publish_review(db, video_id, managed):
    from db.models import EditPlan, Segment, Transcript
    from sqlalchemy import select, func
    video = (await fresh_read(db, select(Video).where(Video.id == video_id))).scalar_one()
    plan = (await db.execute(select(EditPlan).where(EditPlan.video_id == video_id))).scalar_one_or_none()
    segment_count = await db.scalar(select(func.count()).select_from(Segment).where(Segment.video_id == video_id))
    transcript = await db.scalar(select(Transcript).where(Transcript.video_id == video_id))
    if not (plan and plan.plan_json and segment_count and segment_count == plan.segments_total
            and transcript and transcript.segments_json):
        raise ValueError("Incomplete analysis. Retry processing to rebuild the missing review data.")
    if not managed:  # The durable supervisor publishes both rows in one transaction.
        video.status = VideoStatus.AWAITING_REVIEW
        video.error_message = None
    await commit_native(db)


async def run_processing_pipeline(video_id: str, db_session, *, checkpoints=None, save_checkpoint=None) -> dict:
    """
    Run the full processing pipeline (Phases 1-5).

    Flow:
      1. Transcribe (Agent 1)
      2. Embed transcript (RAG)
      3. Content understanding (Agent 2) — creates Segments
      4. Fluency + Visual (Agents 3 & 4) — parallel, updates Segments
      5. Edit planning (Agent 5) — creates EditPlan

    Stops at "awaiting_review". Teacher reviews in the desktop app.
    After approval, call run_render_pipeline() separately.

    Returns:
        Final pipeline state dict with results from each phase.
    """
    native = bool(getattr(settings, "is_native_desktop", False))
    if save_checkpoint and checkpoints is None:
        db_session.info["restart_analysis"] = True
    checkpoints = checkpoints or {}
    init_progress(video_id)

    # Detect video type for pipeline routing
    try:
        video = await db_session.get(Video, video_id)
        if video and video.project_id:
            from sqlalchemy import select
            assets_result = await db_session.execute(
                select(ProjectAsset).where(ProjectAsset.project_id == video.project_id)
            )
            project_assets = list(assets_result.scalars().all())
            video_type = classify_video_type(project_assets)
            logger.info(f"Pipeline: classified video {video_id} as '{video_type}'")
    except Exception:
        pass  # Non-fatal — just log
    finally:
        if native:
            await commit_native(db_session)

    try:
        # ── Phase 1: Transcription ──
        start_step(video_id, PipelineStep.TRANSCRIBING)
        result_transcribe = await _run_node(
            video_id, db_session,
            PipelineStep.TRANSCRIBING,
            run_transcription_agent,
        )
        if result_transcribe.get("status") == "failed":
            return result_transcribe
        inputs = await _checkpoint_inputs(db_session, video_id) if native and save_checkpoint else {}
        if inputs:
            await save_checkpoint(PipelineStep.TRANSCRIBING, {"speech": inputs["speech"]})

        # ── Phase 2: Embed transcript into Qdrant for RAG ──
        start_step(video_id, PipelineStep.EMBEDDING_TRANSCRIPT)
        if inputs and checkpoints.get(PipelineStep.EMBEDDING_TRANSCRIPT, {}).get("speech") == inputs["speech"]:
            result_embed = {"status": "success", "reused": True}
            complete_step(video_id, PipelineStep.EMBEDDING_TRANSCRIPT, result_embed)
        else:
            result_embed = await _run_embed_transcript(video_id, db_session)
            if inputs and result_embed.get("status") == "success":
                await save_checkpoint(PipelineStep.EMBEDDING_TRANSCRIPT, {"speech": inputs["speech"]})
            if result_embed.get("status") == "skipped":
                warn_analysis("Transcript indexing was skipped. Search results may be incomplete.")

        # ── Phase 3.1: Content Understanding (Agent 2) — MUST run first ──
        # Creates Segment records that Agents 3 and 4 will update
        start_step(video_id, PipelineStep.ANALYZING_CONTENT)
        if inputs.get("segments") and checkpoints.get(PipelineStep.ANALYZING_CONTENT) == inputs:
            result_content = {"status": "success", "reused": True}
            complete_step(video_id, PipelineStep.ANALYZING_CONTENT, result_content)
        else:
            result_content = await _run_node(
                video_id, db_session,
                PipelineStep.ANALYZING_CONTENT,
                run_content_understanding_agent,
            )
            if inputs and result_content.get("status") == "success":
                await save_checkpoint(PipelineStep.ANALYZING_CONTENT, await _checkpoint_inputs(db_session, video_id))
        if result_content.get("status") == "failed":
            return result_content

        # Parallel agents use their own sessions, so commit the segments that
        # Agent 2 just created before Agent 3 and Agent 4 try to read them.
        await db_session.commit()

        # ── Phase 3.2 + 3.3: Fluency + Visual — parallel with SEPARATE sessions ──
        # Both UPDATE the Segments created by Agent 2
        # They write to different columns, so separate sessions avoid conflicts
        async def _run_fluency():
            start_step(video_id, PipelineStep.ANALYZING_FLUENCY)
            async with async_session() as session:
                result = await _run_node(
                    video_id, session,
                    PipelineStep.ANALYZING_FLUENCY,
                    run_fluency_agent,
                )
                await session.commit()
                return result

        async def _run_visual():
            start_step(video_id, PipelineStep.ANALYZING_VISUAL)
            async with async_session() as session:
                result = await _run_node(
                    video_id, session,
                    PipelineStep.ANALYZING_VISUAL,
                    run_visual_structure_agent,
                )
                await session.commit()
                return result

        children = [asyncio.create_task(_run_fluency()), asyncio.create_task(_run_visual())]
        try:
            result_fluency, result_visual = await asyncio.gather(*children)
        finally:
            for child in children:
                if not child.done():
                    child.cancel()
            await asyncio.gather(*children, return_exceptions=True)
        if result_fluency.get("fallback_segments"):
            warn_analysis("Some delivery suggestions used local rules. Review them before editing.")
        if result_visual.get("skip_reason") or result_visual.get("planning_status") == "degraded":
            warn_analysis("Visual analysis used limited results. Check the slide matches.")

        # Refresh the main session to see changes from parallel sessions
        db_session.expire_all()

        # ── Phase 4: Edit Planning (Agent 5) ──
        start_step(video_id, PipelineStep.PLANNING_EDITS)
        db_session.info["defer_review"] = native
        try:
            result_plan = await _run_node(
                video_id, db_session,
                PipelineStep.PLANNING_EDITS,
                run_edit_planner_agent,
            )
        finally:
            db_session.info.pop("defer_review", None)
        if result_plan.get("status") != "success":
            raise ValueError("Edit planning did not produce a reviewable plan.")
        start_step(video_id, PipelineStep.AWAITING_REVIEW)
        report_activity("Saving and checking the edit plan")

        # Persist Agent 4's time-ranged slide choices in the edit-plan envelope.
        if isinstance(result_visual, dict) and isinstance(result_visual.get("slide_timeline"), list):
            from db.models import EditPlan
            from sqlalchemy import select
            from services.edit_plan_payload import normalize_plan_payload, update_editorial_blocks

            if native:
                visual_plan, envelope_segments = await _read_guarded_native_plan(db_session, video_id)
            else:
                visual_plan_result = await db_session.execute(
                    select(EditPlan).where(EditPlan.video_id == video_id)
                )
                visual_plan = visual_plan_result.scalar_one_or_none()
            if visual_plan:
                visual_payload = normalize_plan_payload(visual_plan.plan_json)
                editorial_blocks = list(result_visual.get("editorial_blocks") or [])
                if editorial_blocks:
                    visual_payload = update_editorial_blocks(
                        visual_payload,
                        editorial_blocks,
                        source="agent4_editorial_plan",
                    )
                else:
                    visual_payload["slide_cues"] = list(result_visual.get("slide_timeline") or [])
                metadata = dict(visual_payload.get("metadata") or {})
                if result_content.get("material_retrieval"):
                    metadata["material_retrieval"] = result_content["material_retrieval"]
                metadata["editorial_planning"] = {
                    "status": result_visual.get("planning_status") or "verified",
                    "warnings": list(result_visual.get("planning_warnings") or []),
                    "degraded_reason": result_visual.get("degraded_reason"),
                }
                visual_payload["metadata"] = metadata
                visual_payload["visual_analysis"] = {
                    **dict(visual_payload.get("visual_analysis") or {}),
                    "analysis_source": result_visual.get("analysis_source"),
                    "vision_provider": result_visual.get("vision_provider"),
                    "slide_scope": result_visual.get("slide_scope"),
                    "slide_timeline": list(result_visual.get("slide_timeline") or []),
                    "editorial_blocks": editorial_blocks,
                    "slide_assets": list(result_visual.get("slide_assets") or []),
                    "planning_status": result_visual.get("planning_status") or "verified",
                    "planning_warnings": list(result_visual.get("planning_warnings") or []),
                    "degraded_reason": result_visual.get("degraded_reason"),
                    "document_preflight": result_visual.get("document_preflight"),
                    "document_compatibility": result_visual.get("document_compatibility"),
                    "visual_evidence": result_visual.get("visual_evidence"),
                }
                visual_plan.plan_json = visual_payload
                await db_session.flush()
                if native:
                    envelope_guard = _capture_native_plan_guard(visual_plan, envelope_segments)
                    await commit_native(db_session)
                    _store_native_plan_guard(db_session, video_id, envelope_guard)

        # ── Phase 4.5: Auto-clean according to the workspace preference ──
        try:
            from services.clean_tools import apply_clean_suggestions
            from services.transcript_timeline import build_transcript_timeline
            from db.models import EditPlan, Segment, Transcript
            from sqlalchemy import select

            if native:
                from services.workspace_preferences import preferences

                cleanup = preferences()["cleanup"]
                clean_result = None
                if cleanup != "review":
                    clean_result = await _run_native_auto_clean(video_id, db_session, apply_clean_suggestions, cleanup)
                if clean_result is not None:
                    logger.info("Auto-clean saved %d decisions", clean_result.get("applied_total", 0))
            else:
                # Reload segments created/updated by Agents 2–4
                seg_result = await db_session.execute(
                    select(Segment).where(Segment.video_id == video_id).order_by(Segment.segment_index)
                )
                segments = list(seg_result.scalars().all())

                # Load the plan and transcript for clean suggestions
                plan_result = await db_session.execute(
                    select(EditPlan).where(EditPlan.video_id == video_id)
                )
                plan = plan_result.scalar_one_or_none()

                transcript_result = await db_session.execute(
                    select(Transcript).where(Transcript.video_id == video_id)
                )
                transcript = transcript_result.scalar_one_or_none()

                if plan and segments:
                    timeline_words = build_transcript_timeline(
                        video_id=video_id, transcript=transcript, review_segments=segments,
                        duration_seconds=plan.original_duration,
                    )["words"] if transcript else None

                    # Run apply_clean_suggestions in a thread since it's synchronous
                    clean_result = await asyncio.to_thread(
                        apply_clean_suggestions,
                        plan=plan,
                        segments=segments,
                        timeline_words=timeline_words,
                        profile_id="conservative",
                        suggestion_ids=None,
                        suggestion_types=None,
                    )
                    logger.info("Auto-clean saved %d decisions", clean_result.get("applied_total", 0))
                    await db_session.flush()

        except StaleEditPlanningError:
            raise
        except Exception as clean_err:
            warn_analysis("Automatic clean suggestions were skipped. Review the original plan.")
            if native:
                _clear_native_plan_guard(db_session, video_id)
                await db_session.rollback()
            logger.warning(f"Auto-clean failed (non-fatal): {clean_err}")

        # ── Pipeline complete — awaiting teacher review ──
        if native:
            await _publish_review(db_session, video_id, bool(save_checkpoint))
        complete_step(video_id, PipelineStep.AWAITING_REVIEW)

        logger.info(f"Pipeline complete for {video_id} — awaiting teacher review")

        return {
            "status": "awaiting_review",
            "video_id": video_id,
            "transcription": result_transcribe,
            "embedding": result_embed,
            "content_analysis": result_content,
            "fluency_analysis": result_fluency,
            "visual_analysis": result_visual,
            "edit_plan": result_plan,
        }

    except asyncio.CancelledError:
        if native:
            _clear_native_plan_guard(db_session, video_id)
            await db_session.rollback()
        raise
    except StaleEditPlanningError as exc:
        if native:
            _clear_native_plan_guard(db_session, video_id)
        await db_session.rollback()
        start_step(video_id, PipelineStep.AWAITING_REVIEW)
        warn_analysis("The plan changed during processing. Review the saved changes.")
        if native and save_checkpoint:
            await _publish_review(db_session, video_id, True)
            complete_step(video_id, PipelineStep.AWAITING_REVIEW)
        logger.info("Planning requires review for %s: %s", video_id, exc)
        return {
            "status": "awaiting_review", "review_required": True,
            "video_id": video_id, "reason": str(exc),
            "transcription": result_transcribe, "embedding": result_embed,
            "content_analysis": result_content, "fluency_analysis": result_fluency,
            "visual_analysis": result_visual,
            "edit_plan": {"status": "stale", "reason": str(exc)},
        }
    except Exception as e:
        if native:
            await db_session.rollback()
        if native:
            _clear_native_plan_guard(db_session, video_id)
        error_msg = f"Pipeline failed: {str(e)}"
        logger.error(f"{error_msg}\n{traceback.format_exc()}")
        fail_step(video_id, "pipeline", str(e))

        # Mark video as failed
        if save_checkpoint:
            return {"status": "failed", "error": error_msg}
        try:
            video = await db_session.get(Video, video_id)
            if video:
                video.status = VideoStatus.FAILED
                video.error_message = error_msg
                await db_session.flush()
                if native:
                    await commit_native(db_session)
        except Exception:
            pass

        return {"status": "failed", "error": error_msg}


async def run_render_pipeline(video_id: str, db_session, render_job_id: str | None = None) -> dict:
    """
    Run the render phase (after teacher approval).

    Separate from the main pipeline because it's triggered
    by the teacher clicking "Approve" in the desktop app.
    """
    claimed_job = claim_render_job(render_job_id, video_id)
    if not claimed_job:
        logger.warning("Skipping duplicate render worker for video %s", video_id)
        return {"status": "already_running"}

    start_step(video_id, PipelineStep.RENDERING)

    try:
        result = await render_final_video(
            video_id=video_id,
            db=db_session,
            render_job_id=render_job_id,
        )
        await db_session.commit()
        complete_render_job(render_job_id, video_id, result)
        complete_step(video_id, PipelineStep.RENDERING, result)
        if not result.get("range_output"):
            start_step(video_id, PipelineStep.COMPLETED)
            complete_step(video_id, PipelineStep.COMPLETED)

        logger.info(f"Render complete for {video_id}")
        return {**result, "status": "completed"}

    except RenderCancelled as e:
        cancel_render_job(render_job_id, video_id, str(e))
        logger.info("Render cancelled for %s", video_id)

        try:
            video = await db_session.get(Video, video_id)
            if video:
                video.status = VideoStatus.COMPLETED if video.processed_video_path else VideoStatus.AWAITING_REVIEW
                video.error_message = "Render cancelled by user"
                await db_session.flush()
        except Exception:
            pass

        return {"status": "cancelled", "error": str(e)}

    except Exception as e:
        error_msg = f"Render failed: {str(e)}"
        logger.error(f"{error_msg}\n{traceback.format_exc()}")
        fail_render_job(render_job_id, video_id, error_msg)
        fail_step(video_id, PipelineStep.RENDERING, str(e))

        try:
            video = await db_session.get(Video, video_id)
            if video:
                video.status = (VideoStatus.COMPLETED if video.processed_video_path else VideoStatus.AWAITING_REVIEW
                                ) if db_session.info.get("selected_preset_override") else VideoStatus.FAILED
                video.error_message = error_msg
                await db_session.flush()
        except Exception:
            pass

        return {"status": "failed", "error": error_msg}


# ═══════════════════════════════════════════
#  INTERNAL NODE RUNNERS
# ═══════════════════════════════════════════

async def _run_node(
    video_id: str,
    db_session,
    step_name: str,
    agent_func,
) -> dict:
    """
    Run a single agent node with progress tracking and error handling.

    If the agent fails, logs the error and returns a failure dict
    instead of raising (so the pipeline can continue with partial results).
    """
    try:
        call = agent_func(video_id=video_id, db=db_session)
        if settings.is_native_desktop and step_name != PipelineStep.TRANSCRIBING:
            try:
                result = await asyncio.wait_for(call, timeout=1800)
            except asyncio.TimeoutError as exc:
                raise RuntimeError(f"{step_name} timed out. Check providers and retry.") from exc
        else:
            result = await call
        await db_session.flush()
        if getattr(settings, "is_native_desktop", False):
            await commit_native(db_session)
        complete_step(video_id, step_name, result)
        return result

    except StaleEditPlanningError:
        await db_session.rollback()
        raise
    except Exception as e:
        if getattr(settings, "is_native_desktop", False):
            await db_session.rollback()
        error_msg = f"{step_name} failed: {str(e)}"
        logger.error(f"Node {step_name} failed:\n{traceback.format_exc()}")
        critical_steps = {PipelineStep.TRANSCRIBING, PipelineStep.ANALYZING_CONTENT, PipelineStep.PLANNING_EDITS}
        if step_name in critical_steps:
            fail_step(video_id, step_name, str(e))
            if settings.is_native_desktop:
                raise
            # Transcription failure is fatal — can't proceed
            video = await db_session.get(Video, video_id)
            if video:
                video.status = VideoStatus.FAILED
                video.error_message = error_msg
                await db_session.flush()
                if getattr(settings, "is_native_desktop", False):
                    await commit_native(db_session)
            raise

        warn_analysis(f"{PipelineStep.LABELS[step_name].rstrip('.')} was unavailable. Verify the result manually.")
        complete_step(video_id, step_name, {"skip_reason": "Analysis unavailable"})
        return {"status": "failed", "error": error_msg, "step": step_name}


async def _run_embed_transcript(video_id: str, db_session) -> dict:
    """Embed transcript chunks into Qdrant for RAG. Non-fatal if it fails."""
    try:
        from sqlalchemy import select
        from db.models import Transcript

        result = await db_session.execute(
            select(Transcript).where(Transcript.video_id == video_id)
        )
        transcript = result.scalar_one_or_none()

        transcript_segments = (deepcopy(transcript.segments_json) if getattr(settings, "is_native_desktop", False)
                               else transcript.segments_json) if transcript else None
        if getattr(settings, "is_native_desktop", False):
            await commit_native(db_session)

        if transcript_segments:
            report_activity("Indexing transcript sections")
            chunk_count = await asyncio.wait_for(rag_service.ingest_transcript(
                source_id=str(video_id),
                segments=transcript_segments,
                target_duration=60.0,
            ), timeout=300)
            if not chunk_count:
                raise ValueError("No searchable transcript sections were produced")
            result = {"status": "success", "chunks_embedded": chunk_count}
            complete_step(video_id, PipelineStep.EMBEDDING_TRANSCRIPT, result)
            return result
        else:
            complete_step(video_id, PipelineStep.EMBEDDING_TRANSCRIPT)
            return {"status": "skipped", "reason": "No transcript segments"}

    except Exception as e:
        if getattr(settings, "is_native_desktop", False):
            await db_session.rollback()
        logger.warning(f"Transcript embedding failed (non-fatal): {e}")
        complete_step(video_id, PipelineStep.EMBEDDING_TRANSCRIPT, {"skip_reason": "Index unavailable"})
        return {"status": "skipped", "reason": str(e)}

async def _run_native_auto_clean(video_id, db_session, apply_clean_suggestions, profile="conservative"):
    from sqlalchemy import select
    from db.models import EditPlan, Segment, Transcript
    from services.transcript_timeline import build_transcript_timeline

    try:
        segment_fields = tuple(column.key for column in Segment.__table__.columns)
        plan_fields = tuple(column.key for column in EditPlan.__table__.columns)
        plan, segments = await _read_guarded_native_plan(db_session, video_id)
        transcript = (await db_session.execute(select(Transcript).where(Transcript.video_id == video_id))).scalar_one_or_none()
        original_segments = [snapshot(row, segment_fields) for row in segments]
        original_plan = snapshot(plan, plan_fields) if plan else None
        original_transcript = snapshot(
            transcript, ("id", "words_json", "segments_json", "full_text", "language", "asr_provider"),
        ) if transcript else None
        await commit_native(db_session)
        if not original_plan or not original_segments:
            _clear_native_plan_guard(db_session, video_id)
            return None
        candidate_plan = deepcopy(original_plan)
        candidate_segments = deepcopy(original_segments)
        def compute_clean():
            timeline_words = build_transcript_timeline(
                video_id=video_id, transcript=original_transcript, review_segments=candidate_segments,
                duration_seconds=candidate_plan.original_duration,
            )["words"] if original_transcript else None
            return apply_clean_suggestions(plan=candidate_plan, segments=candidate_segments,
                                           timeline_words=timeline_words, profile_id=profile)

        clean_result = await asyncio.to_thread(compute_clean)
        # One fresh_read reserves the writer; all further checks share its transaction.
        current = await fresh_read(db_session, select(EditPlan).where(EditPlan.video_id == video_id))
        current_plan = current.scalar_one_or_none()
        current_segments = list((await db_session.execute(
            select(Segment).where(Segment.video_id == video_id).order_by(Segment.segment_index)
        )).scalars().all())
        current_transcript = (await db_session.execute(select(Transcript).where(Transcript.video_id == video_id))).scalar_one_or_none()
        def matches(row, saved, fields):
            return row is not None and all(getattr(row, key) == getattr(saved, key) for key in fields)
        if (
            not matches(current_plan, original_plan, plan_fields)
            or len(current_segments) != len(original_segments)
            or any(not matches(row, saved, segment_fields) for row, saved in zip(current_segments, original_segments))
            or (current_transcript is None) != (original_transcript is None)
            or (original_transcript is not None and not matches(
                current_transcript, original_transcript, ("id", "words_json", "segments_json"),
            ))
        ):
            await db_session.rollback()
            raise StaleEditPlanningError("Teacher review or clean inputs changed; computed auto-clean was not applied.")
        for row, candidate in zip(current_segments, candidate_segments):
            for key in ("teacher_action", "teacher_note", "is_teacher_modified"):
                setattr(row, key, deepcopy(getattr(candidate, key)))
        for key in ("plan_json", "estimated_duration", "segments_total", "segments_keep", "segments_cut",
                    "segments_highlight", "filler_words_removed", "silence_removed_seconds"):
            setattr(current_plan, key, deepcopy(getattr(candidate_plan, key)))
        await db_session.flush()
        await commit_native(db_session)
        _clear_native_plan_guard(db_session, video_id)
        return clean_result
    except BaseException:
        _clear_native_plan_guard(db_session, video_id)
        await db_session.rollback()
        raise
