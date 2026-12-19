"""
API Routes — Video upload, processing, teacher review, rendering.
"""

import os
import uuid
import shutil
import logging
import json
import asyncio
from hashlib import sha256
from collections import OrderedDict
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from threading import Event
from time import perf_counter
from typing import List, Literal
from urllib.parse import quote
from weakref import WeakValueDictionary

from fastapi import APIRouter, UploadFile, File, HTTPException, Depends, BackgroundTasks, Request
from fastapi.responses import FileResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import load_only, selectinload

from api.file_response import DisconnectAwareFileResponse
from db.database import get_db
from db.models import (
    Video, VideoStatus, Transcript, Segment, EditPlan, Scene,
    CourseMaterial, SegmentAction, Project, ProjectAsset,
    ProjectAssetKind, ProjectAssetRole, ProjectAssetStatus,
    ProjectAssetSyncRole, ProjectMediaSourceType,
    ProjectSourceMode, ProjectStatus,
)
from models.schemas import (
    VideoUploadResponse, VideoResponse, VideoDetailResponse,
    SegmentResponse, SegmentUpdateRequest, BulkSegmentUpdateRequest,
    EditDecisionSyncResponse,
    CleanAnalyzeResponse, CleanApplyRequest, CleanApplyResponse, CleanTimeCutUpdateRequest,
    ChaptersUpdateRequest, TopicSegmentationResponse,
    TranscriptCutDecisionRequest, TranscriptCutDecisionResponse, TranscriptCutTrimUpdateRequest,
    TranscriptCutWordRestoreRequest,
    TranscriptTimelineResponse,
    EditPlanResponse, EditPlanApproveRequest, CaptionPolicyUpdateRequest, WorkflowProgressUpdateRequest,
    LayoutCuesUpdateRequest, LayoutCuesAutoGenerateRequest, SlideCuesUpdateRequest,
    EditorialBlocksUpdateRequest, EditorialBlockHistoryRequest,
    AnnotationActionsUpdateRequest, EducationalOverlayActionsUpdateRequest,
    EndCardActionsUpdateRequest,
    ExportPresetCatalogResponse,
    CourseMaterialUploadResponse, CourseMaterialResponse,
    ProcessingStatus, AppSettingsResponse, AppSettingsUpdateRequest,
    DomainTermsUpdateRequest,
    ProviderConnectionTestRequest,
)
from agents.orchestrator import run_processing_pipeline, run_render_pipeline
from agents.edit_planner import revalidate_edit_plan
from services.ffmpeg import ffmpeg_service
from services.lecture_structure import build_structure_references_from_assets
from services.mode_comparison import (
    build_mode_comparison_markdown,
    build_mode_comparison_report,
)
from services.renderer import generate_quality_report
from services.text_extraction import text_extractor
from services.transcript_timeline import build_transcript_timeline
from services.transcript_exports import (
    TRANSCRIPT_EXPORT_FORMATS,
    TranscriptExportUnavailable,
    format_transcript_export,
    transcript_download_filename,
    transcript_export_catalog,
    write_transcript_artifacts,
)
from services.transcript_edit_decisions import (
    build_synced_timeline_plan,
    create_transcript_cut_decision,
    list_transcript_cut_decisions,
    remove_transcript_cut_decision,
    restore_word_from_transcript_cut,
    update_transcript_cut_trim,
)
from services.clean_tools import (
    analyze_clean_suggestions, apply_clean_suggestions, mark_manual_clean_review,
    redo_automatic_clean, reset_automatic_clean, set_clean_time_cut_active, refresh_saved_automatic_clean_summary,
)
from services.edit_plan_payload import (
    normalize_plan_payload,
    restore_editorial_history,
    update_annotations,
    update_caption_policy,
    update_educational_overlays,
    update_end_cards,
    update_export_metadata,
    update_layout_cues,
    update_slide_cues,
    update_editorial_blocks,
    update_sections_payload,
)
from services.semantic_render_plan import (
    build_semantic_render_plan,
    semantic_slide_image_path,
    with_semantic_render_plan,
)
from services.export_artifacts import (
    artifact_records,
    build_editing_evidence_artifact,
    build_before_after_comparison,
    build_evidence_markdown,
    build_generated_evidence_index,
    build_metrics_summary_artifact,
    build_provider_mode_trace,
    build_timeline_decision_rows,
    build_timeline_decisions_artifact,
    create_artifact_bundle,
    reusable_artifact_bundle,
    shareable_artifact_bytes,
    EvidenceBundleCancelled,
    TIMELINE_DECISION_CSV_FIELDS,
    write_csv_artifact,
    write_json_artifact,
    write_text_artifact,
)
from services.export_presets import get_export_preset, list_grouped_export_presets
from services.topic_segmentation import analyze_topic_sections, saved_topic_sections
from services.progress import get_progress as get_pipeline_progress
from services.render_jobs import (
    create_render_job_with_status,
    get_active_render_job,
    get_latest_render_job,
    request_render_cancel,
)
from desktop_native.jobs import ACTIVE_JOB_STATUSES
from services.analysis_jobs import snapshot_analysis_progress
from services.job_adapter import analysis_job, pipeline_job, render_job as normalize_render_job
from services.readiness import build_project_readiness
from services.product_workflow import map_legacy_status, workflow_label
from services.upload_limits import max_upload_size_bytes, upload_limit_label
from services.app_settings import (
    get_or_create_ai_settings,
    load_and_apply_persisted_ai_settings,
    settings_response,
    update_ai_settings,
)
from providers.whisper_cpp import resolve_whisper_cpp_runtime_status
from providers.defaults import get_provider_registry
from rag.vector_store import rag_service
from config import settings


router = APIRouter()
logger = logging.getLogger(__name__)
UPLOAD_COPY_BUFFER_BYTES = 8 * 1024 * 1024
_PROCESSING_START_LOCK = asyncio.Lock()
_timeline_cache = OrderedDict()
_timeline_locks = WeakValueDictionary()
_chapter_locks = WeakValueDictionary()
_timeline_segment_fields = ("id", "segment_index", "start_time", "end_time", "duration", "text", "speaker")
_timeline_transcript_head = selectinload(Video.transcript).load_only(Transcript.id)


async def _transcript_timeline_for_video(video: Video, db: AsyncSession) -> dict | None:
    transcript = video.transcript
    if transcript is None:
        return None
    started = perf_counter()
    cache_id = (db.bind, video.id)
    segment_fields = _timeline_segment_fields
    segments = sorted(video.segments, key=lambda segment: (segment.start_time, segment.segment_index))
    # Native audio uses an immutable path per transcription attempt. Teacher-only
    # actions do not affect the transcript's words or segment references.
    revision = (transcript.id, video.audio_path, video.duration_seconds,
                tuple(tuple(getattr(segment, field) for field in segment_fields) for segment in segments))
    lock = _timeline_locks.get(cache_id)
    if lock is None:
        lock = asyncio.Lock()
        _timeline_locks[cache_id] = lock
    async with lock:
        cached = _timeline_cache.get(cache_id) if settings.is_native_desktop else None
        if cached and cached[0] == revision:
            _timeline_cache.move_to_end(cache_id)
            logger.debug("Transcript timeline cache hit for %s in %.3fs", video.id, perf_counter() - started)
            return cached[1]
        loaded = await db.scalar(select(Transcript).where(Transcript.id == transcript.id))
        if loaded is None:
            return None
        timeline = await asyncio.to_thread(
            build_transcript_timeline,
            video_id=video.id, transcript=loaded, review_segments=segments,
            duration_seconds=video.duration_seconds,
        )
        if settings.is_native_desktop:
            _timeline_cache[cache_id] = (revision, timeline)
            _timeline_cache.move_to_end(cache_id)
            while len(_timeline_cache) > 4:
                _timeline_cache.popitem(last=False)
        logger.info("Built transcript timeline for %s in %.3fs", video.id, perf_counter() - started)
        return timeline


# ═══════════════════════════════════════════
#  VIDEO ENDPOINTS
# ═══════════════════════════════════════════

@router.post("/videos/upload", response_model=VideoUploadResponse, tags=["Videos"])
async def upload_video(
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    """Upload a video file and wait for the user to start processing."""
    # Validate file type
    allowed_types = {"video/mp4", "video/mpeg", "video/quicktime", "video/x-msvideo", "video/webm"}
    if file.content_type not in allowed_types:
        raise HTTPException(400, f"Invalid file type: {file.content_type}. Allowed: {allowed_types}")

    # Save file
    video_id = uuid.uuid4()
    ext = os.path.splitext(file.filename)[1] or ".mp4"
    filename = f"{video_id}{ext}"
    file_path = os.path.join(settings.UPLOAD_PATH, filename)

    os.makedirs(settings.UPLOAD_PATH, exist_ok=True)
    with open(file_path, "wb") as f:
        shutil.copyfileobj(file.file, f, length=UPLOAD_COPY_BUFFER_BYTES)

    file_size = os.path.getsize(file_path)
    if file_size > max_upload_size_bytes(settings):
        os.remove(file_path)
        raise HTTPException(413, f"File too large. Maximum: {upload_limit_label(settings)}")

    # Get video metadata
    try:
        metadata = await ffmpeg_service.get_video_metadata(file_path)
    except Exception:
        metadata = {}

    # ── P1: Preprocess iPhone 4K .MOV / HEVC for compatibility ──
    # Detect files that need conversion: .MOV extension or HEVC/H.265 codec.
    # Convert to 1080p H.264 MP4 to avoid slowdown in the render pipeline.
    ext_lower = ext.lower()
    video_codec = str(metadata.get("video_codec", "")).lower() if metadata else ""
    needs_preprocessing = (
        ext_lower == ".mov"
        or video_codec in {"hevc", "h265", "hvc1"}
        or metadata.get("width", 0) > 1920
        or metadata.get("height", 0) > 1080
    )
    was_preprocessed = False
    if needs_preprocessing:
        logger.info(
            "Preprocessing upload %s (ext=%s, codec=%s, %dx%d) for compatibility",
            file.filename, ext_lower, video_codec,
            metadata.get("width", 0), metadata.get("height", 0),
        )
        preprocessed_filename = f"{video_id}_preprocessed.mp4"
        preprocessed_path = os.path.join(settings.UPLOAD_PATH, preprocessed_filename)
        try:
            await ffmpeg_service.preprocess_for_compatibility(
                input_path=file_path,
                output_path=preprocessed_path,
            )
            # Swap to the preprocessed file
            old_path = file_path
            file_path = preprocessed_path
            filename = preprocessed_filename
            ext = ".mp4"
            file_size = os.path.getsize(file_path)
            # Re-read metadata from the converted file
            try:
                metadata = await ffmpeg_service.get_video_metadata(file_path)
            except Exception:
                pass
            was_preprocessed = True
            # Remove the original large file to free space
            try:
                os.remove(old_path)
            except OSError:
                logger.warning("Could not remove original file after preprocessing: %s", old_path)
        except Exception as exc:
            logger.error("Preprocessing failed for %s, falling back to original: %s", file.filename, exc)
            # Continue with the original file — preprocessing is a best-effort optimisation

    # Create database record
    project = Project(
        title=os.path.splitext(file.filename)[0] or file.filename,
        status=ProjectStatus.READY,
        source_mode=ProjectSourceMode.SINGLE_VIDEO,
        project_type="lecture",
        metadata_json={"created_from": "legacy_video_upload"},
    )
    db.add(project)
    await db.flush()

    asset = ProjectAsset(
        project_id=project.id,
        kind=ProjectAssetKind.MIXED_VIDEO,
        role=ProjectAssetRole.PRIMARY,
        source_type=ProjectMediaSourceType.MIXED_VIDEO,
        sync_role=ProjectAssetSyncRole.PRIMARY_TIMELINE,
        status=ProjectAssetStatus.READY,
        is_primary=True,
        filename=filename,
        original_filename=file.filename,
        file_path=file_path,
        file_size_bytes=file_size,
        mime_type="video/mp4" if was_preprocessed else file.content_type,
        duration_seconds=metadata.get("duration"),
        metadata_json={
            "legacy_video_id": str(video_id),
            "source_type": ProjectMediaSourceType.MIXED_VIDEO.value,
            "sync_role": ProjectAssetSyncRole.PRIMARY_TIMELINE.value,
            "resolution": f"{metadata.get('width', 0)}x{metadata.get('height', 0)}" if metadata else None,
            "fps": metadata.get("fps"),
            **({"preprocessed": True, "preprocessed_from_original_filename": file.filename} if was_preprocessed else {}),
        },
    )
    db.add(asset)
    await db.flush()

    video = Video(
        id=video_id,
        project_id=project.id,
        project_asset_id=asset.id,
        filename=filename,
        original_filename=file.filename,
        file_path=file_path,
        file_size_bytes=file_size,
        duration_seconds=metadata.get("duration"),
        resolution=f"{metadata.get('width', 0)}x{metadata.get('height', 0)}",
        fps=metadata.get("fps"),
        status=VideoStatus.UPLOADED,
    )
    db.add(video)
    await db.commit()

    return VideoUploadResponse(
        id=video_id,
        project_id=project.id,
        project_asset_id=asset.id,
        filename=file.filename,
        status=VideoStatus.UPLOADED,
        duration_seconds=metadata.get("duration"),
        resolution=f"{metadata.get('width', 0)}x{metadata.get('height', 0)}" if metadata else None,
        file_size_mb=round(file_size / 1024 / 1024, 1),
        message=f"Video uploaded ({file_size / 1024 / 1024:.1f}MB). Add course materials, then start processing.",
    )


@router.post("/videos/{video_id}/process", tags=["Videos"])
async def start_video_processing(
    video_id: str,
    background_tasks: BackgroundTasks,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    if settings.is_native_desktop:
        return await _start_native_analysis(video_id, request, db, resume=True)
    async with _PROCESSING_START_LOCK:
        return await _start_video_processing(video_id, background_tasks, db)


def _native_analysis(request: Request):
    runtime = getattr(request.app.state, "native_runtime", None)
    return getattr(runtime, "analysis_jobs", None)


async def _start_native_analysis(video_id: str, request: Request, db: AsyncSession, *, resume: bool):
    service = _native_analysis(request)
    if service is None:
        raise HTTPException(503, "The native analysis service is not ready.")
    async with _PROCESSING_START_LOCK:
        video = await db.get(Video, video_id)
        if video is None:
            raise HTTPException(404, "Video not found")
        video_id = str(video.id)
        status = video.status.value
        attempt = await service.latest(video_id)
        if attempt and attempt["status"] in ACTIVE_JOB_STATUSES:
            status = "processing"
            message = "Processing is already running."
        elif status in {"awaiting_review", "completed", "rendering"}:
            message = "Rendering is already running." if status == "rendering" else "This video has already been processed."
        elif get_active_render_job(video_id):
            status = "rendering"
            message = "Rendering is already running."
        else:
            await load_and_apply_persisted_ai_settings(db)
            if _local_transcription_preflight_error():
                raise HTTPException(409, "Local transcription is selected but the runtime or model is unavailable. Check AI Settings or select an available provider.")
            await db.commit()
            disposition, attempt = await service.start(video_id, resume=resume)
            if disposition == "missing":
                raise HTTPException(404, "Video not found")
            if disposition == "unavailable":
                raise HTTPException(503, "The native analysis service is shutting down.")
            status = "processing" if disposition == "already_running" else disposition
            message = {
                "processing": "Processing started.",
                "already_running": "Processing is already running.",
                "rendering": "Rendering is already running.",
            }.get(disposition, "This video has already been processed.")
    return {
        "status": status,
        "video_id": video_id,
        "message": message,
        "workflow_state": map_legacy_status(video_status=status).value,
        "job": analysis_job(attempt) if attempt else pipeline_job(video_id, legacy_status=status),
    }


async def _start_video_processing(
    video_id: str,
    background_tasks: BackgroundTasks,
    db: AsyncSession,
):
    """Start the processing pipeline after video/material uploads are complete."""
    video_result = await db.execute(
        select(Video).options(selectinload(Video.edit_plan).load_only(EditPlan.id)).where(Video.id == video_id)
    )
    video = video_result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")

    in_progress = {
        VideoStatus.PROCESSING,
        VideoStatus.TRANSCRIBING,
        VideoStatus.ANALYZING,
        VideoStatus.PLANNING,
        VideoStatus.RENDERING,
    }
    if video.status in in_progress:
        return {
            "status": video.status.value,
            "video_id": video_id,
            "message": "Processing is already running.",
            "workflow_state": map_legacy_status(video_status=video.status.value).value,
            "job": pipeline_job(video_id, legacy_status=video.status.value),
        }

    if video.status in {VideoStatus.AWAITING_REVIEW, VideoStatus.COMPLETED}:
        return {
            "status": video.status.value,
            "video_id": video_id,
            "message": "This video has already been processed.",
            "workflow_state": map_legacy_status(video_status=video.status.value).value,
            "job": pipeline_job(video_id, legacy_status=video.status.value),
        }

    await load_and_apply_persisted_ai_settings(db)
    preflight_error = _local_transcription_preflight_error()
    if preflight_error:
        raise HTTPException(409, preflight_error)

    video.status = VideoStatus.PROCESSING
    video.error_message = None
    await db.commit()

    background_tasks.add_task(_process_video_bg, str(video_id))

    return {
        "status": VideoStatus.PROCESSING.value,
        "video_id": video_id,
        "message": "Processing started.",
        "workflow_state": map_legacy_status(video_status=VideoStatus.PROCESSING.value).value,
        "job": pipeline_job(video_id, legacy_status=VideoStatus.PROCESSING.value),
    }


@router.post("/videos/{video_id}/process/retry", tags=["Videos"])
async def retry_video_processing(
    video_id: str,
    background_tasks: BackgroundTasks,
    request: Request,
    db: AsyncSession = Depends(get_db),
    mode: Literal["resume", "restart"] = "resume",
):
    """Retry on the original project, optionally starting without saved stage checkpoints."""
    if settings.is_native_desktop:
        return await _start_native_analysis(video_id, request, db, resume=mode == "resume")
    return await start_video_processing(video_id, background_tasks, request, db)


@router.post("/videos/{video_id}/process/cancel", tags=["Videos"])
async def cancel_video_processing(video_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    service = _native_analysis(request)
    if service is None:
        raise HTTPException(409, "Analysis cancellation is available in the native desktop engine.")
    video = await db.get(Video, video_id)
    if video is None:
        raise HTTPException(404, "Video not found")
    video_id = str(video.id)
    attempt = await service.cancel(video_id)
    if attempt is None:
        raise HTTPException(409, "No active analysis attempt to cancel.")
    return {
        "status": "cancel_requested",
        "video_id": video_id,
        "message": "Stopping processing safely.",
        "job": analysis_job(attempt),
    }


@router.get("/videos", response_model=List[VideoResponse], tags=["Videos"])
async def list_videos(db: AsyncSession = Depends(get_db)):
    """List all uploaded videos."""
    result = await db.execute(
        select(Video).order_by(Video.created_at.desc())
    )
    return result.scalars().all()


@router.get("/videos/{video_id}", response_model=VideoDetailResponse, tags=["Videos"])
async def get_video(video_id: str, db: AsyncSession = Depends(get_db)):
    """Get full video details including transcript, segments, and edit plan."""
    result = await db.execute(
        select(Video)
        .options(
            selectinload(Video.transcript),
            selectinload(Video.project),
            selectinload(Video.project_asset),
            selectinload(Video.segments),
            selectinload(Video.edit_plan),
            selectinload(Video.scenes),
        )
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    return video


@router.get("/videos/{video_id}/status", tags=["Videos"])
async def get_processing_status(video_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """
    Get processing status — used by the desktop app for polling.

    Returns both the durable DB status and the live pipeline progress
    (which step is currently running, timing per step, percentage).

    The desktop app should poll this every 2-3 seconds during processing.
    """
    video_result = await db.execute(
        select(Video).options(selectinload(Video.edit_plan)).where(Video.id == video_id)
    )
    video = video_result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")

    video_id = str(video.id)
    analysis = _native_analysis(request)
    attempt = await analysis.latest(video_id) if analysis else None
    attempt_state = attempt["status"] if attempt else None
    analysis_active = attempt_state in ACTIVE_JOB_STATUSES
    if analysis_active:
        progress = snapshot_analysis_progress(video_id)
        if progress.get("current_step") == "unknown":
            progress = attempt["result"].get("progress", {})
    elif attempt:
        progress = attempt["result"].get("progress", {})
    else:
        progress = {} if settings.is_native_desktop else get_pipeline_progress(video_id)
    render_job = get_latest_render_job(str(video_id))
    render_active = bool(render_job and render_job.get("status") in {"queued", "running", "cancel_requested"})
    if video.status == VideoStatus.RENDERING and not render_active:
        terminal_status = str((render_job or {}).get("status") or "")
        if terminal_status == "completed":
            video.status = VideoStatus.COMPLETED
            video.error_message = None
        else:
            video.status = VideoStatus.FAILED
            video.error_message = str(
                (render_job or {}).get("error")
                or "Render interrupted because the backend stopped before completion. Start Export again."
            )
        await db.commit()
        await db.refresh(video)
    status = video.status.value
    error = video.error_message
    if analysis_active:
        status = status if status in {"processing", "transcribing", "analyzing", "planning"} else "processing"
        error = None
    elif attempt_state == "completed" and status in {"processing", "transcribing", "analyzing", "planning"}:
        status = "awaiting_review"
        error = None
    elif attempt_state in {"failed", "cancelled", "interrupted"} and not render_active:
        status = "failed"
        error = attempt["error"]
    managed_job = analysis_job(attempt, progress=progress) if attempt else None
    current_step = progress.get("current_step", status)
    current_step_label = progress.get("current_step_label", status)
    progress_percent = progress.get("progress_percent", 0)
    total_elapsed_seconds = progress.get("total_elapsed_seconds", 0)
    if managed_job:
        progress_percent = managed_job["progress_percent"]
        if attempt_state != "running":
            current_step_label = managed_job["message"]
        if attempt_state == "completed":
            current_step = "awaiting_review"
    if render_active or video.status == VideoStatus.RENDERING:
        current_step = "rendering"
        current_step_label = (render_job or {}).get("phase_label") or "Rendering final video..."
        progress_percent = (render_job or {}).get("progress_percent", progress_percent)
        total_elapsed_seconds = (render_job or {}).get("elapsed_seconds", total_elapsed_seconds)

    unified_render_job = normalize_render_job(render_job, video_id=video_id)
    use_analysis = attempt and (analysis_active or not unified_render_job or (
        attempt_state in {"failed", "cancelled", "interrupted"} and not render_active
    ))
    unified_job = (managed_job if use_analysis else unified_render_job) or pipeline_job(
        video_id,
        legacy_status=status,
        progress=progress,
        error=error,
    )
    workflow_state = map_legacy_status(
        video_status=status,
        has_source=True,
        has_edit_plan=video.edit_plan is not None,
        has_render_output=bool(video.processed_video_path),
    )
    raw_payload = video.edit_plan.plan_json if video.edit_plan else None
    editor_metadata = (raw_payload.get("metadata") or {}) if isinstance(raw_payload, dict) else {}
    if video.edit_plan and not editor_metadata.get("layout_review"):
        editor_metadata = normalize_plan_payload(raw_payload)["metadata"]
    completed_steps = (editor_metadata.get("workflow_progress") or {}).get("completed_steps") or []
    verified_output = bool(video.processed_video_path and os.path.isfile(video.processed_video_path))
    return {
        "video_id": str(video.id),
        "status": status,
        "workflow_state": workflow_state.value,
        "workflow_label": workflow_label(workflow_state),
        "editorial_review": editor_metadata.get("layout_review"),
        "workflow_progress": {"completed_steps": completed_steps, "total_steps": 6,
                              "complete": (len(completed_steps) == 6 and verified_output and not render_active
                                           and bool(video.edit_plan and video.edit_plan.is_approved))},
        "output_state": "rendering" if render_active else "rendered" if verified_output else "pending",
        "error_message": error,
        # Live pipeline progress
        "current_step": current_step,
        "current_step_label": current_step_label,
        "progress_percent": progress_percent,
        "steps_completed": progress.get("steps_completed", []),
        "steps_failed": progress.get("steps_failed", {}),
        "steps_timing": progress.get("steps_timing", {}),
        "total_elapsed_seconds": total_elapsed_seconds,
        "step_progress": progress.get("step_progress", {}),
        "active_steps": progress.get("active_steps", []) if analysis_active or not attempt else [],
        "updated_at": progress.get("updated_at") or (managed_job or {}).get("updated_at"),
        "eta_seconds": ((render_job or {}).get("eta_seconds") if render_active else
                        progress.get("eta_seconds") if attempt_state == "running" or not attempt else None),
        "warnings": progress.get("warnings", []),
        "render_job": render_job,
        "job": unified_job,
    }


@router.get("/videos/{video_id}/readiness", tags=["Workflow"])
async def get_video_readiness(video_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Return the same preflight contract for legacy videos without a project UI."""
    result = await db.execute(
        select(Video)
        .options(selectinload(Video.project).selectinload(Project.assets), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    project = video.project
    if project is None:
        project = Project(
            id=video.project_id,
            title=video.original_filename,
            status=ProjectStatus.READY,
            source_mode=ProjectSourceMode.SINGLE_VIDEO,
        )
    return build_project_readiness(
        project,
        video=video,
        assets=list(project.assets or []),
        settings=settings,
        native_runtime=getattr(request.app.state, "native_runtime", None),
    )


# ═══════════════════════════════════════════
#  TRANSCRIPT TIMELINE ENDPOINTS
# ═══════════════════════════════════════════

@router.get("/videos/{video_id}/transcript/metadata", tags=["Transcript"])
async def get_transcript_metadata(video_id: str, db: AsyncSession = Depends(get_db)):
    """Check transcript availability without reading the full text or timing JSON."""
    row = (await db.execute(
        select(Transcript.id, Transcript.word_count, Transcript.language, Transcript.asr_provider)
        .select_from(Video).outerjoin(Transcript, Transcript.video_id == Video.id).where(Video.id == video_id)
    )).one_or_none()
    if row is None:
        raise HTTPException(404, "Video not found")
    return {"available": row.id is not None, "word_count": row.word_count,
            "asr_reported_word_count": row.word_count, "word_count_basis": "asr_reported",
            "language": row.language,
            "asr_provider": row.asr_provider}


@router.get("/videos/{video_id}/transcript/timeline", response_model=TranscriptTimelineResponse, tags=["Transcript"])
async def get_transcript_timeline(video_id: str, db: AsyncSession = Depends(get_db)):
    """Get word-level transcript timing mapped to the existing review segments."""
    result = await db.execute(
        select(Video)
        .options(_timeline_transcript_head, selectinload(Video.segments).load_only(
            *(getattr(Segment, field) for field in _timeline_segment_fields)
        ))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    timeline = await _transcript_timeline_for_video(video, db)
    if timeline is None:
        raise HTTPException(404, "Transcript not found")
    content = await asyncio.to_thread(lambda: TranscriptTimelineResponse.model_validate(timeline).model_dump_json())
    return Response(content=content, media_type="application/json")


@router.get(
    "/videos/{video_id}/transcript/cuts",
    response_model=List[TranscriptCutDecisionResponse],
    tags=["Transcript"],
)
async def get_transcript_cut_decisions(video_id: str, db: AsyncSession = Depends(get_db)):
    """List manual word-level cut decisions for a video's transcript."""
    result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = result.scalar_one_or_none()
    return list_transcript_cut_decisions(plan)


@router.post(
    "/videos/{video_id}/transcript/cuts",
    response_model=TranscriptCutDecisionResponse,
    tags=["Transcript"],
)
async def create_transcript_cut(
    video_id: str,
    request: TranscriptCutDecisionRequest,
    db: AsyncSession = Depends(get_db),
):
    """Create a cut decision from selected transcript words."""
    plan = await _lock_edit_plan(db, video_id)
    result = await db.execute(
        select(Video)
        .options(_timeline_transcript_head, selectinload(Video.segments), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    timeline = await _transcript_timeline_for_video(video, db)
    if timeline is None:
        raise HTTPException(404, "Transcript not found")

    if not plan:
        plan = EditPlan(
            id=uuid.uuid4(),
            video_id=video.id,
            plan_json=[],
            original_duration=video.duration_seconds,
            estimated_duration=video.duration_seconds,
            segments_total=len(video.segments),
            segments_keep=len(video.segments),
            segments_cut=0,
            segments_highlight=0,
        )
        db.add(plan)
        await db.flush()

    try:
        decision = create_transcript_cut_decision(
            plan=plan,
            timeline_words=timeline["words"],
            word_start_index=request.word_start_index,
            word_end_index=request.word_end_index,
            teacher_note=request.teacher_note,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    await _invalidate_edited_timeline(db, video_id, plan, segments=list(video.segments))
    await db.commit()
    return decision


@router.delete(
    "/videos/{video_id}/transcript/cuts/{decision_id}",
    tags=["Transcript"],
)
async def delete_transcript_cut(
    video_id: str,
    decision_id: str,
    db: AsyncSession = Depends(get_db),
):
    """Remove a manual transcript cut decision."""
    plan = await _lock_edit_plan(db, video_id)
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    if not remove_transcript_cut_decision(plan=plan, decision_id=decision_id):
        raise HTTPException(404, "Transcript cut decision not found")

    await _invalidate_edited_timeline(db, video_id, plan)
    await db.commit()
    return {"status": "removed", "decision_id": decision_id}


@router.put("/videos/{video_id}/clean/time-cuts/{decision_id}", tags=["Edit Plan"])
async def update_clean_time_cut_status(
    video_id: str,
    decision_id: str,
    request: CleanTimeCutUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Undo or redo a saved precise silence cut on this video."""
    statement = select(EditPlan).where(EditPlan.video_id == video_id)
    if settings.is_native_desktop:
        from desktop_native.agent_transactions import fresh_read

        result = await fresh_read(db, statement)
    else:
        result = await db.execute(statement.with_for_update())
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    video = (await db.execute(
        select(Video).where(Video.id == video_id).options(_timeline_transcript_head, selectinload(Video.segments))
    )).scalar_one()
    timeline = await _transcript_timeline_for_video(video, db)
    words = timeline["words"] if timeline else []
    try:
        status = await asyncio.to_thread(
            set_clean_time_cut_active,
            plan=plan, segments=video.segments, timeline_words=words,
            decision_id=decision_id, active=request.active,
        )
    except KeyError as exc:
        raise HTTPException(404, "Clean time cut not found") from exc
    await _invalidate_edited_timeline(db, video_id, plan, segments=list(video.segments), recalculate=False)
    await db.commit()
    return status


@router.put(
    "/videos/{video_id}/transcript/cuts/{decision_id}/trim",
    response_model=TranscriptCutDecisionResponse,
    tags=["Transcript"],
)
async def update_transcript_cut_trim_settings(
    video_id: str,
    decision_id: str,
    request: TranscriptCutTrimUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Adjust exact trim timing and pre/post-roll tolerance for a transcript cut."""
    plan = await _lock_edit_plan(db, video_id)
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    try:
        decision = update_transcript_cut_trim(
            plan=plan,
            decision_id=decision_id,
            start_time=request.start_time,
            end_time=request.end_time,
            pre_roll_seconds=request.pre_roll_seconds,
            post_roll_seconds=request.post_roll_seconds,
            teacher_note=request.teacher_note,
        )
    except ValueError as exc:
        message = str(exc)
        if "not found" in message:
            raise HTTPException(404, message) from exc
        raise HTTPException(400, message) from exc

    await _invalidate_edited_timeline(db, video_id, plan)
    await db.commit()
    return decision


@router.post(
    "/videos/{video_id}/transcript/cuts/{decision_id}/restore-word",
    response_model=List[TranscriptCutDecisionResponse],
    tags=["Transcript"],
)
async def restore_transcript_cut_word(
    video_id: str,
    decision_id: str,
    request: TranscriptCutWordRestoreRequest,
    db: AsyncSession = Depends(get_db),
):
    """Restore a single word from a cut decision and split the remaining cut range."""
    plan = await _lock_edit_plan(db, video_id)
    result = await db.execute(
        select(Video)
        .options(_timeline_transcript_head, selectinload(Video.segments), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    timeline = await _transcript_timeline_for_video(video, db)
    if timeline is None:
        raise HTTPException(404, "Transcript not found")
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    try:
        decisions = restore_word_from_transcript_cut(
            plan=plan,
            timeline_words=timeline["words"],
            decision_id=decision_id,
            word_index=request.word_index,
            teacher_note=request.teacher_note,
        )
    except ValueError as exc:
        message = str(exc)
        if "not found" in message:
            raise HTTPException(404, message) from exc
        raise HTTPException(400, message) from exc

    await _invalidate_edited_timeline(db, video_id, plan, segments=list(video.segments))
    await db.commit()
    return decisions


@router.get(
    "/videos/{video_id}/edit-decision-sync",
    response_model=EditDecisionSyncResponse,
    tags=["Edit Plan"],
)
async def get_edit_decision_sync(video_id: str, db: AsyncSession = Depends(get_db)):
    """Return synchronized transcript cuts, playable ranges, timeline overlays, and export planning."""
    result = await db.execute(
        select(Video)
        .options(selectinload(Video.segments), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")

    return await asyncio.to_thread(
        build_synced_timeline_plan,
        plan=video.edit_plan,
        segments=video.segments,
        duration_seconds=video.duration_seconds,
    )


# ═══════════════════════════════════════════
#  SEGMENT / REVIEW ENDPOINTS
# ═══════════════════════════════════════════

@router.get(
    "/videos/{video_id}/clean/analyze",
    response_model=CleanAnalyzeResponse,
    tags=["Clean"],
)
async def analyze_clean_tools(
    video_id: str,
    profile: str = "conservative",
    db: AsyncSession = Depends(get_db),
):
    """Preview Clean step suggestions for filler removal, repetition, dead air, and bad takes."""
    result = await db.execute(
        select(Video)
        .options(_timeline_transcript_head, selectinload(Video.segments), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")

    timeline = await _transcript_timeline_for_video(video, db)
    timeline_words = timeline["words"] if timeline else []

    try:
        return await asyncio.to_thread(
            analyze_clean_suggestions,
            segments=video.segments,
            timeline_words=timeline_words,
            plan=video.edit_plan,
            profile_id=profile,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post(
    "/videos/{video_id}/clean/apply",
    response_model=CleanApplyResponse,
    tags=["Clean"],
)
async def apply_clean_tools(
    video_id: str,
    request: CleanApplyRequest,
    db: AsyncSession = Depends(get_db),
):
    """Apply auto-clean suggestions as reviewable edit decisions."""
    plan = await _lock_edit_plan(db, video_id)
    result = await db.execute(
        select(Video)
        .options(_timeline_transcript_head, selectinload(Video.segments), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")

    timeline = await _transcript_timeline_for_video(video, db)
    timeline_words = timeline["words"] if timeline else []

    if not plan:
        plan = EditPlan(
            id=uuid.uuid4(),
            video_id=video.id,
            plan_json=[],
            original_duration=video.duration_seconds,
            estimated_duration=video.duration_seconds,
            segments_total=len(video.segments),
            segments_keep=len(video.segments),
            segments_cut=0,
            segments_highlight=0,
        )
        db.add(plan)
        await db.flush()

    try:
        applied = await asyncio.to_thread(
            apply_clean_suggestions,
            plan=plan,
            segments=video.segments,
            timeline_words=timeline_words,
            profile_id=request.profile,
            suggestion_ids=set(request.suggestion_ids) if request.suggestion_ids is not None else None,
            suggestion_types=set(request.suggestion_types) if request.suggestion_types is not None else None,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    if applied["applied_total"]:
        await _invalidate_edited_timeline(db, video_id, plan, recalculate=False)
    await db.commit()
    return applied


@router.delete("/videos/{video_id}/clean/automatic", tags=["Clean"])
async def undo_automatic_clean(video_id: str, db: AsyncSession = Depends(get_db)):
    """Undo saved automatic cleanup while keeping manual edits."""
    return await _change_automatic_clean(video_id, db, reset_automatic_clean)


@router.post("/videos/{video_id}/clean/automatic/redo", tags=["Clean"])
async def restore_automatic_clean(video_id: str, db: AsyncSession = Depends(get_db)):
    """Redo the last automatic cleanup undo while keeping manual edits."""
    return await _change_automatic_clean(video_id, db, redo_automatic_clean)


async def _change_automatic_clean(video_id: str, db: AsyncSession, change):
    plan = await _lock_edit_plan(db, video_id)
    if plan is None:
        raise HTTPException(404, "Edit plan not found")
    video = await db.scalar(select(Video).where(Video.id == video_id).options(
        _timeline_transcript_head, selectinload(Video.segments),
    ))
    if video is None:
        raise HTTPException(404, "Video not found")
    timeline = await _transcript_timeline_for_video(video, db)
    try:
        result = await asyncio.to_thread(change, plan=plan, segments=list(video.segments),
                                         timeline_words=timeline["words"] if timeline else [])
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    await _invalidate_edited_timeline(db, video_id, plan, recalculate=False)
    await db.commit()
    return result


@router.get("/videos/{video_id}/segments", response_model=List[SegmentResponse], tags=["Review"])
async def get_segments(video_id: str, db: AsyncSession = Depends(get_db)):
    """Get all segments with their analysis and edit decisions."""
    result = await db.execute(
        select(Segment)
        .where(Segment.video_id == video_id)
        .order_by(Segment.segment_index)
    )
    return result.scalars().all()


@router.put("/videos/{video_id}/segments/bulk", tags=["Review"])
async def bulk_update_segments(
    video_id: uuid.UUID,
    request: BulkSegmentUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Teacher bulk-updates multiple segments at once."""
    try:
        updates = [
            (uuid.UUID(item["segment_id"]), SegmentAction(item["teacher_action"]), item.get("teacher_note"))
            for item in request.updates
        ]
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        raise HTTPException(400, "Bulk updates require a segment ID and valid teacher action") from exc

    if not updates:
        return {"status": "updated", "segments_updated": 0}
    plan = await _lock_edit_plan(db, video_id)
    result = await db.execute(
        select(Segment).where(Segment.video_id == video_id, Segment.id.in_({item[0] for item in updates}))
    )
    segments = {segment.id: segment for segment in result.scalars()}
    updated = 0
    changed = False
    for segment_id, teacher_action, teacher_note in updates:
        segment = segments.get(segment_id)
        if segment is not None:
            changed |= _set_segment_override(segment, teacher_action, teacher_note, True)
            updated += 1

    if request.complete_clean and (not plan or updated != len(updates)):
        raise HTTPException(409, "The review changed. Reload the segments before accepting them.")
    if plan and updated:
        mark_manual_clean_review(plan, {str(segment_id) for segment_id, _, _ in updates if segment_id in segments})
        if changed:
            await _invalidate_edited_timeline(db, video_id, plan)
        if request.complete_clean:
            # Commit review progress and the accepted decisions together, even if the editor closes.
            payload = normalize_plan_payload(plan.plan_json)
            _complete_review_step(payload, "clean")
            plan.plan_json = payload
    await db.commit()
    return {"status": "updated", "segments_updated": updated}


@router.put("/videos/{video_id}/segments/{segment_id}", tags=["Review"])
async def update_segment(
    video_id: uuid.UUID,
    segment_id: uuid.UUID,
    update: SegmentUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Teacher overrides a segment's action."""
    plan = await _lock_edit_plan(db, video_id)
    result = await db.execute(select(Segment).where(Segment.id == segment_id, Segment.video_id == video_id))
    segment = result.scalar_one_or_none()
    if segment is None:
        raise HTTPException(404, "Segment not found")

    modified = update.is_teacher_modified if update.is_teacher_modified is not None else update.teacher_action is not None
    changed = _set_segment_override(segment, update.teacher_action, update.teacher_note, modified)
    if plan:
        mark_manual_clean_review(plan, {str(segment.id)})
        if changed:
            await _invalidate_edited_timeline(db, video_id, plan)
    await db.commit()
    return {"status": "updated", "segment_id": str(segment_id)}


def _set_segment_override(segment: Segment, action: SegmentAction | None, note: str | None, modified: bool) -> bool:
    previous = (segment.teacher_action, segment.teacher_note, segment.is_teacher_modified)
    segment.teacher_action = action
    segment.teacher_note = note
    segment.is_teacher_modified = modified
    return previous != (action, note, modified)


async def _invalidate_edited_timeline(db, video_id, plan, *, segments=None, recalculate=True):
    if recalculate:
        if segments is None:
            segments = list((await db.scalars(select(Segment).where(Segment.video_id == video_id))).all())
        timeline = await asyncio.to_thread(build_synced_timeline_plan, plan=plan, segments=segments)
        plan.estimated_duration = timeline["export_plan"]["estimated_output_duration_seconds"]
    if isinstance(plan.plan_json, dict):
        payload = dict(plan.plan_json)
        payload.pop("render_plan", None)
        metadata = dict(payload.get("metadata") or {})
        for key in ("render_plan_hash", "render_plan_scene_count", "render_plan_schema_version"):
            metadata.pop(key, None)
        _remove_workflow_step(metadata, "export")
        payload["metadata"] = metadata
        if payload.get("clean_summary"):
            refresh_saved_automatic_clean_summary(payload)
        plan.plan_json = payload
    plan.is_approved = False
    plan.approved_at = None


# ═══════════════════════════════════════════
#  EDIT PLAN / APPROVAL ENDPOINTS
# ═══════════════════════════════════════════

@router.get("/videos/{video_id}/plan", response_model=EditPlanResponse, tags=["Edit Plan"])
async def get_edit_plan(video_id: str, db: AsyncSession = Depends(get_db)):
    """Get the current edit plan."""
    result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")
    content = await asyncio.to_thread(lambda: EditPlanResponse.model_validate(plan).model_dump_json())
    return Response(content=content, media_type="application/json")


@router.put("/videos/{video_id}/plan/workflow-progress", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_workflow_progress(
    video_id: str,
    request: WorkflowProgressUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist reviewed step completion without approving or rendering the plan."""
    statement = select(EditPlan).where(EditPlan.video_id == video_id)
    if settings.is_native_desktop:
        from desktop_native.agent_transactions import fresh_read

        result = await fresh_read(db, statement)
    else:
        result = await db.execute(statement.with_for_update())
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    payload = normalize_plan_payload(plan.plan_json)
    metadata = dict(payload.get("metadata")) if isinstance(payload.get("metadata"), dict) else {}
    review = metadata["layout_review"]
    if request.completed_step == "layout" and (review["outstanding"] or not review["total"]):
        raise HTTPException(409, "Resolve all outstanding Layout decisions before completing Layout.")
    if request.completed_step == "export":
        video = await db.get(Video, video_id)
        if not (video and video.status == VideoStatus.COMPLETED and plan.is_approved
                and video.processed_video_path and os.path.isfile(video.processed_video_path)):
            raise HTTPException(409, "Generate a full export before completing Export.")
    _complete_review_step(payload, request.completed_step)
    plan.plan_json = payload
    await db.commit()
    await db.refresh(plan)
    return plan


def _complete_review_step(payload: dict, step: str) -> None:
    metadata = dict(payload.get("metadata") or {})
    progress = dict(metadata.get("workflow_progress")) if isinstance(metadata.get("workflow_progress"), dict) else {}
    step_order = ("transcribe", "clean", "sections", "layout", "polish", "export")
    saved_steps = progress.get("completed_steps")
    completed_steps = {
        step for step in saved_steps if isinstance(step, str) and step in step_order
    } if isinstance(saved_steps, list) else set()
    completed_steps.add(step)
    progress["completed_steps"] = [step for step in step_order if step in completed_steps]
    metadata["workflow_progress"] = progress
    payload["metadata"] = metadata


def _remove_workflow_step(metadata: dict, step: str) -> None:
    if isinstance(metadata.get("workflow_progress"), dict):
        progress = dict(metadata["workflow_progress"])
        progress["completed_steps"] = [item for item in (progress.get("completed_steps") or []) if item != step]
        metadata["workflow_progress"] = progress


@router.get("/videos/{video_id}/render-plan", tags=["Edit Plan"])
async def get_semantic_render_plan(video_id: str, db: AsyncSession = Depends(get_db)):
    """Return the shared preview/export render plan for a reviewed lecture."""
    video, plan, segments, transcript, assets = await _load_render_plan_context(video_id, db)
    content = await asyncio.to_thread(lambda: json.dumps(build_semantic_render_plan(
        video=video,
        plan=plan,
        segments=segments,
        transcript=transcript,
        assets=assets,
    ), allow_nan=False, ensure_ascii=False, separators=(",", ":")))
    return Response(content=content, media_type="application/json")


@router.post("/videos/{video_id}/render-plan/regenerate", tags=["Edit Plan"])
async def regenerate_semantic_render_plan(video_id: str, db: AsyncSession = Depends(get_db)):
    """Regenerate and persist the semantic render plan after teacher changes."""
    _, render_plan = await _refresh_semantic_plan(video_id, db)
    return render_plan


async def _lock_edit_plan(db: AsyncSession, video_id: str) -> EditPlan | None:
    statement = select(EditPlan).where(EditPlan.video_id == video_id)
    if settings.is_native_desktop:
        from desktop_native.agent_transactions import fresh_read

        result = await fresh_read(db, statement)
    else:
        result = await db.execute(statement.with_for_update().execution_options(populate_existing=True))
    return result.scalar_one_or_none()


async def _refresh_semantic_plan(video_id: str, db: AsyncSession, transform=None):
    """Compute from the current review snapshot and persist only if it is still current."""
    from types import SimpleNamespace

    video, plan, segments, transcript, assets = await _load_render_plan_context(video_id, db)
    original_revision = (plan.id, plan.updated_at)
    original_inputs = _semantic_input_revision(video, segments, transcript, assets)

    def compute():
        payload = deepcopy(plan.plan_json)
        if transform is not None:
            payload = transform(payload)
        render_plan = build_semantic_render_plan(
            video=video, plan=SimpleNamespace(plan_json=payload, original_duration=plan.original_duration),
            segments=segments, transcript=transcript, assets=assets,
        )
        return with_semantic_render_plan(payload, render_plan), render_plan

    started = perf_counter()
    try:
        payload, render_plan = await asyncio.to_thread(compute)
    except ValueError as exc:
        if transform is None:
            raise
        raise HTTPException(409, str(exc)) from exc
    current = await _lock_edit_plan(db, video_id)
    if current is None or (current.id, current.updated_at) != original_revision:
        raise HTTPException(409, "The edit plan changed during regeneration. Reload the plan and try again.")
    current_video, _, current_segments, current_transcript, current_assets = await _load_render_plan_context(
        video_id, db, existing_plan=current, revision_only=True,
    )
    if _semantic_input_revision(current_video, current_segments, current_transcript, current_assets) != original_inputs:
        raise HTTPException(409, "Review or source data changed during regeneration. Reload the plan and try again.")
    if transform is not None:
        _remove_workflow_step(payload["metadata"], "export")
        current.is_approved = False
        current.approved_at = None
    current.plan_json = payload
    current.estimated_duration = render_plan["timeline"]["duration_seconds"]
    await db.commit()
    await db.refresh(current)
    logger.info("Refreshed semantic render plan for %s in %.3fs", video_id, perf_counter() - started)
    return current, render_plan


def _semantic_input_revision(video, segments, transcript, assets):
    return (video.file_path, video.audio_path, video.duration_seconds, video.project_id,
            tuple((row.id, row.updated_at) for row in segments),
            transcript.id if transcript else None, tuple((row.id, row.updated_at) for row in assets))


@router.get("/videos/{video_id}/render-plan/slides/{slide_id}", tags=["Edit Plan"])
@router.head("/videos/{video_id}/render-plan/slides/{slide_id}", include_in_schema=False)
async def get_semantic_render_slide(video_id: str, slide_id: str, db: AsyncSession = Depends(get_db)):
    """Serve the exact extracted PDF/PPTX page used by preview and export."""
    result = await db.execute(
        select(Video.id, Video.project_id, EditPlan.plan_json).join(EditPlan, EditPlan.video_id == Video.id)
        .where(Video.id == video_id)
    )
    video = result.one_or_none()
    await db.rollback()
    if video is None:
        raise HTTPException(404, "Rendered slide page not found")
    payload = video.plan_json
    render_plan = payload.get("render_plan") if isinstance(payload, dict) else None
    slides = render_plan.get("slides") if isinstance(render_plan, dict) else None
    slide = next(
        (item for item in slides if isinstance(item, dict) and str(item.get("id")) == slide_id),
        None,
    ) if isinstance(slides, list) else None
    path = await asyncio.to_thread(_stored_slide_png, (slide or {}).get("image_path"))
    if path is None and video.project_id is not None:
        result = await db.execute(
            select(ProjectAsset.id, ProjectAsset.role, ProjectAsset.original_filename, ProjectAsset.metadata_json)
            .where(ProjectAsset.project_id == video.project_id)
            .order_by(ProjectAsset.created_at, ProjectAsset.id)
        )
        assets = result.all()
        await db.rollback()
        value = await asyncio.to_thread(semantic_slide_image_path, video, assets, slide_id)
        path = await asyncio.to_thread(_stored_slide_png, value)
    if path is None:
        raise HTTPException(404, "Rendered slide page not found")
    return DisconnectAwareFileResponse(path, media_type="image/png", filename=path.name, content_disposition_type="inline")


def _stored_slide_png(value: object) -> Path | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        storage_root = Path(settings.VIDEO_STORAGE_PATH).resolve(strict=True)
        path = Path(value).resolve(strict=True)
        if not path.is_relative_to(storage_root) or path.suffix.lower() != ".png" or not path.is_file():
            return None
        with path.open("rb") as image:
            return path if image.read(8) == b"\x89PNG\r\n\x1a\n" else None
    except (OSError, RuntimeError, ValueError):
        return None


@router.put("/videos/{video_id}/plan/captions", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_plan_captions(
    video_id: str,
    request: CaptionPolicyUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist selective caption appearance, placement, style, and export behavior."""
    result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    plan.plan_json = update_caption_policy(
        plan.plan_json,
        request.model_dump(exclude_none=True),
    )
    await db.commit()
    await db.refresh(plan)
    return plan


@router.put("/videos/{video_id}/plan/layout-cues", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_plan_layout_cues(
    video_id: str,
    request: LayoutCuesUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist studio layout cues for preview, timeline composition, and export."""
    plan, _ = await _refresh_semantic_plan(video_id, db, lambda payload: update_layout_cues(
        payload, request.layout_cues, source=request.source or "teacher_layout_override",
    ))
    return plan


@router.put("/videos/{video_id}/plan/slide-cues", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_plan_slide_cues(
    video_id: str,
    request: SlideCuesUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist teacher-corrected slide timing without changing layout or export settings."""
    plan, _ = await _refresh_semantic_plan(video_id, db, lambda payload: update_slide_cues(
        payload, request.slide_cues, source=request.source or "teacher_slide_override",
    ))
    return plan


@router.put("/videos/{video_id}/plan/editorial-blocks", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_plan_editorial_blocks(
    video_id: str,
    request: EditorialBlocksUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist combined slide and layout decisions, then refresh preview/export parity."""
    plan, _ = await _refresh_semantic_plan(video_id, db, lambda payload: update_editorial_blocks(
        payload, request.editorial_blocks, source=request.source or "teacher_editorial_override",
        expected_revision=request.expected_layout_revision,
    ))
    return plan


@router.post("/videos/{video_id}/plan/editorial-blocks/history", response_model=EditPlanResponse, tags=["Edit Plan"])
async def change_editorial_history(
    video_id: str, request: EditorialBlockHistoryRequest, db: AsyncSession = Depends(get_db),
):
    plan, _ = await _refresh_semantic_plan(video_id, db, lambda payload: restore_editorial_history(
        payload, request.action, request.expected_layout_revision,
    ))
    return plan


@router.post("/videos/{video_id}/plan/layout-cues/auto", response_model=EditPlanResponse, tags=["Edit Plan"])
async def auto_generate_plan_layout_cues(
    video_id: str,
    request: LayoutCuesAutoGenerateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Regenerate the combined semantic slide/layout plan and refresh preview/export."""
    plan_result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = plan_result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    video_result = await db.execute(select(Video).where(Video.id == video_id))
    video = video_result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")

    from agents.visual_structure import run_visual_structure_agent

    visual_result = await run_visual_structure_agent(video_id, db)
    blocks = list(visual_result.get("editorial_blocks") or [])
    if not blocks:
        raise HTTPException(422, "The AI could not produce a semantic editorial plan for this video")
    plan, _ = await _refresh_semantic_plan(video_id, db, lambda payload: _update_agent_editorial_payload(
        payload, blocks, visual_result,
    ))
    return plan


def _update_agent_editorial_payload(plan_payload, blocks, visual_result):
    payload = update_editorial_blocks(
        plan_payload,
        blocks,
        source="agent4_editorial_plan",
    )
    metadata = dict(payload.get("metadata") or {})
    metadata["editorial_planning"] = {
        **dict(metadata.get("editorial_planning") or {}),
        "status": visual_result.get("planning_status") or "verified",
        "warnings": list(visual_result.get("planning_warnings") or []),
        "degraded_reason": visual_result.get("degraded_reason"),
    }
    payload["metadata"] = metadata
    payload["visual_analysis"] = {
        **dict(payload.get("visual_analysis") or {}),
        "analysis_source": visual_result.get("analysis_source"),
        "vision_provider": visual_result.get("vision_provider"),
        "slide_scope": visual_result.get("slide_scope"),
        "slide_timeline": list(visual_result.get("slide_timeline") or []),
        "editorial_blocks": blocks,
        "slide_assets": list(visual_result.get("slide_assets") or []),
        "planning_status": visual_result.get("planning_status") or "verified",
        "planning_warnings": list(visual_result.get("planning_warnings") or []),
        "degraded_reason": visual_result.get("degraded_reason"),
        "document_preflight": visual_result.get("document_preflight"),
        "document_compatibility": visual_result.get("document_compatibility"),
        "visual_evidence": visual_result.get("visual_evidence"),
    }
    return payload


@router.put("/videos/{video_id}/plan/annotations", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_plan_annotations(
    video_id: str,
    request: AnnotationActionsUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist timed annotations and callouts for preview, timeline, and export."""
    result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    plan.plan_json = update_annotations(
        plan.plan_json,
        [item.model_dump(exclude_none=True) for item in request.annotations],
    )
    await db.commit()
    await db.refresh(plan)
    return plan


@router.put("/videos/{video_id}/plan/educational-overlays", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_plan_educational_overlays(
    video_id: str,
    request: EducationalOverlayActionsUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist educational step labels, intro cards, section title cards, and chapter labels."""
    result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    plan.plan_json = update_educational_overlays(
        plan.plan_json,
        [item.model_dump(exclude_none=True) for item in request.overlays],
    )
    await db.commit()
    await db.refresh(plan)
    return plan


@router.put("/videos/{video_id}/plan/end-cards", response_model=EditPlanResponse, tags=["Edit Plan"])
async def update_plan_end_cards(
    video_id: str,
    request: EndCardActionsUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist appended end cards and CTAs for lecture summary, next topic, course link, or custom close."""
    result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    plan.plan_json = update_end_cards(
        plan.plan_json,
        [item.model_dump(exclude_none=True) for item in request.end_cards],
    )
    await db.commit()
    await db.refresh(plan)
    return plan


@router.get("/export/presets", response_model=ExportPresetCatalogResponse, tags=["Export"])
async def get_export_presets():
    """Return grouped export presets for social, professional, and education targets."""
    return list_grouped_export_presets()


@router.post("/videos/{video_id}/plan/approve", tags=["Edit Plan"])
async def approve_edit_plan(
    video_id: str,
    request: EditPlanApproveRequest,
    db: AsyncSession = Depends(get_db),
    background_tasks: BackgroundTasks = BackgroundTasks(),
):
    """Teacher approves the edit plan → triggers rendering."""
    result = await db.execute(
        select(EditPlan).where(EditPlan.video_id == video_id)
    )
    plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    try:
        selected_preset = get_export_preset(request.export_preset_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    active_render_job = get_active_render_job(video_id)
    if active_render_job:
        return {
            "status": "already_rendering",
            "message": "Rendering is already in progress for this video.",
            "video_id": video_id,
            "export_preset_id": active_render_job.get("preset_id") or selected_preset["id"],
            "render_job": active_render_job,
        }

    video, plan, segments, transcript, assets = await _load_render_plan_context(video_id, db, existing_plan=plan)
    original_revision = (plan.id, plan.updated_at)
    original_inputs = _semantic_input_revision(video, segments, transcript, assets)
    render_plan = await asyncio.to_thread(
        build_semantic_render_plan, video=video, plan=plan, segments=segments,
        transcript=transcript, assets=assets,
    )
    begin = request.range_start_seconds
    end = request.range_end_seconds
    override = None
    if begin is not None or end is not None:
        duration = float(render_plan.get("timeline", {}).get("duration_seconds") or 0)
        if (begin is None or end is None or end - begin < 0.1 or end > duration + 0.001
                or selected_preset.get("container") != "mp4"):
            raise HTTPException(422, "Choose a valid range in the edited timeline and an MP4 preset.")
        override = {**selected_preset, "range_start_seconds": begin,
                    "range_end_seconds": min(duration, end)}
    if settings.is_native_desktop:
        from api.routes.storage import budget
        estimate = budget(end - begin if override else video.duration_seconds, selected_preset, source_seconds=video.duration_seconds)
        if not estimate["ready"]:
            raise HTTPException(409, "Insufficient free space for this export. Shorten the range or free disk space.")

    plan = await _lock_edit_plan(db, video_id)
    if plan is None or (plan.id, plan.updated_at) != original_revision:
        raise HTTPException(409, "The edit plan changed while preparing export. Reload and try again.")
    video, _, segments, transcript, assets = await _load_render_plan_context(
        video_id, db, existing_plan=plan, revision_only=True,
    )
    if _semantic_input_revision(video, segments, transcript, assets) != original_inputs:
        raise HTTPException(409, "Source or review data changed while preparing export. Reload and try again.")
    active_render_job = get_active_render_job(video_id)
    if active_render_job:
        return {
            "status": "already_rendering", "message": "Rendering is already in progress for this video.",
            "video_id": video_id, "export_preset_id": active_render_job.get("preset_id"),
            "render_job": active_render_job,
        }

    if override is None:
        payload = normalize_plan_payload(plan.plan_json)
        review = payload["metadata"]["layout_review"]
        outstanding = review["outstanding_block_ids"]
        acknowledged = request.acknowledged_layout_block_ids
        if ((outstanding or acknowledged) and set(acknowledged or []) != set(outstanding)
                or request.acknowledged_layout_revision not in (None, review["revision"])):
            raise HTTPException(409, detail={
                "code": "layout_review_required", "message": "Review or confirm the current Layout decisions.",
                "outstanding_block_ids": outstanding, "layout_revision": review["revision"],
            })
        now = datetime.now(timezone.utc)
        plan.is_approved = True
        plan.approved_at = now.replace(tzinfo=None)
        plan.teacher_notes = request.teacher_notes
        payload = update_export_metadata(
            with_semantic_render_plan(payload, render_plan), target_presets=[selected_preset["id"]],
        )
        payload["export_metadata"]["selected_preset"] = selected_preset
        payload["export_metadata"]["layout_review_acknowledgement"] = ({
            "acknowledged_at": now.isoformat(), "layout_revision": review["revision"],
            "outstanding_block_ids": outstanding,
        } if outstanding else None)
        plan.plan_json = payload
    if video:
        video.status = VideoStatus.RENDERING
        video.error_message = None
    render_job, render_job_created = create_render_job_with_status(video_id, selected_preset["id"])
    if override is None and outstanding and render_job_created:
        plan.plan_json["export_metadata"]["layout_review_acknowledgement"]["render_job_id"] = render_job["job_id"]
    try:
        await db.commit()
    except Exception:
        if render_job_created:
            from services.render_jobs import fail_render_job

            fail_render_job(render_job["job_id"], video_id, "The export request could not be committed")
        await db.rollback()
        raise

    if render_job_created:
        background_tasks.add_task(_render_video_bg, video_id, render_job["job_id"], override)

    return {
        "status": "approved" if render_job_created else "already_rendering",
        "message": (
            "Edit plan approved. Rendering started."
            if render_job_created
            else "Rendering is already in progress for this video."
        ),
        "video_id": video_id,
        "export_preset_id": selected_preset["id"],
        "render_job": render_job,
    }


@router.post("/videos/{video_id}/render/cancel", tags=["Export"])
async def cancel_render(video_id: str, db: AsyncSession = Depends(get_db)):
    """Request cancellation for an active render job."""
    video = await db.get(Video, video_id)
    if not video:
        raise HTTPException(404, "Video not found")

    render_job = request_render_cancel(video_id)
    if not render_job:
        raise HTTPException(409, "No active render job to cancel")

    return {
        "status": "cancel_requested",
        "message": "Render cancellation requested.",
        "video_id": video_id,
        "render_job": render_job,
    }


async def _load_render_plan_context(
    video_id: str,
    db: AsyncSession,
    *,
    existing_plan: EditPlan | None = None,
    revision_only: bool = False,
) -> tuple[Video, EditPlan, list[Segment], Transcript | None, list[ProjectAsset]]:
    video = await db.get(Video, video_id)
    if not video:
        raise HTTPException(404, "Video not found")

    plan = existing_plan
    if plan is None:
        result = await db.execute(select(EditPlan).where(EditPlan.video_id == video_id))
        plan = result.scalar_one_or_none()
    if not plan:
        raise HTTPException(404, "Edit plan not found")

    segment_statement = select(Segment).where(Segment.video_id == video_id).order_by(Segment.start_time, Segment.id)
    if revision_only:
        segment_statement = segment_statement.options(load_only(Segment.id, Segment.updated_at))
    segment_result = await db.execute(segment_statement)
    segments = list(segment_result.scalars().all())
    if not segments:
        raise HTTPException(404, "No transcript segments found for render plan")

    transcript_statement = select(Transcript).where(Transcript.video_id == video_id)
    if revision_only:
        transcript_statement = transcript_statement.options(load_only(Transcript.id))
    transcript_result = await db.execute(transcript_statement)
    transcript = transcript_result.scalar_one_or_none()

    assets: list[ProjectAsset] = []
    if video.project_id:
        asset_statement = select(ProjectAsset).where(ProjectAsset.project_id == video.project_id).order_by(
            ProjectAsset.created_at, ProjectAsset.id,
        )
        if revision_only:
            asset_statement = asset_statement.options(load_only(ProjectAsset.id, ProjectAsset.updated_at))
        asset_result = await db.execute(asset_statement)
        assets = list(asset_result.scalars().all())

    return video, plan, segments, transcript, assets


@router.post("/videos/{video_id}/plan/revalidate", tags=["Edit Plan"])
async def revalidate_plan(
    video_id: str,
    db: AsyncSession = Depends(get_db),
):
    """
    Re-validate the edit plan after teacher modifications.

    Call this after the teacher changes segment actions to get:
    - Coherence warnings (e.g., "cutting this breaks the logical flow")
    - Consequence alerts (e.g., "this removes the only quicksort example")

    The desktop app should call this after every teacher modification
    and display the warnings/alerts in the UI.
    """
    result = await revalidate_edit_plan(video_id, db)
    return result


@router.get("/videos/{video_id}/chapters", response_model=TopicSegmentationResponse, tags=["Edit Plan"])
async def get_chapters(video_id: str, db: AsyncSession = Depends(get_db)):
    """Return saved chapter markers, generating only for projects without them."""
    statement = select(EditPlan).where(EditPlan.video_id == video_id)
    plan = await db.scalar(statement)
    analysis = saved_topic_sections(plan.plan_json) if plan else None
    if analysis is None:
        lock_key = (db.bind, video_id)
        lock = _chapter_locks.get(lock_key)
        if lock is None:
            lock = asyncio.Lock()
            _chapter_locks[lock_key] = lock
        await db.rollback()
        async with lock:
            plan = await db.scalar(statement)
            analysis = saved_topic_sections(plan.plan_json) if plan else None
            if analysis is None:
                started = perf_counter()
                video = await _load_video_for_chapter_analysis(video_id, db)
                if not video.segments:
                    raise HTTPException(404, "No segments found")
                revision = (plan.id, plan.updated_at) if plan else None
                analysis = await _chapter_analysis_for_video(video, db)
                if revision is not None:
                    current = await _lock_edit_plan(db, video_id)
                    if current and (current.id, current.updated_at) == revision:
                        current.plan_json = await asyncio.to_thread(update_sections_payload, current.plan_json, analysis)
                        await db.commit()
                    elif current:
                        analysis = saved_topic_sections(current.plan_json) or analysis
                logger.info("Generated chapters for %s in %.3fs", video_id, perf_counter() - started)
    return _chapters_response(video_id, analysis)


@router.put("/videos/{video_id}/chapters", response_model=TopicSegmentationResponse, tags=["Edit Plan"])
async def update_chapters(video_id: str, request: ChaptersUpdateRequest, db: AsyncSession = Depends(get_db)):
    """Persist the teacher's ordered chapter list without replacing teaching blocks."""
    plan = await _lock_edit_plan(db, video_id)
    if plan is None:
        raise HTTPException(404, "Edit plan not found")
    payload = dict(plan.plan_json) if isinstance(plan.plan_json, dict) else normalize_plan_payload(plan.plan_json)
    timestamps = set()
    chapters = []
    for chapter in request.chapters:
        if not chapter.label.strip() or chapter.timestamp in timestamps:
            raise HTTPException(422, "Chapter labels must be nonempty and timestamps must be unique")
        if plan.original_duration and chapter.timestamp >= plan.original_duration:
            raise HTTPException(422, "Chapter timestamps must be within the video")
        timestamps.add(chapter.timestamp)
        chapters.append({**chapter.model_dump(), "label": chapter.label.strip(), "teacher_modified": True,
                         "source": "teacher_chapter_override"})
    payload["chapters"] = chapters
    payload["section_summary"] = {**(payload.get("section_summary") or {}), "chapters_teacher_modified": True}
    plan.plan_json = payload
    analysis = saved_topic_sections(payload)
    await db.commit()
    return _chapters_response(video_id, analysis)


@router.post("/videos/{video_id}/chapters/regenerate", response_model=TopicSegmentationResponse, tags=["Edit Plan"])
async def regenerate_chapters(video_id: str, db: AsyncSession = Depends(get_db)):
    """Refresh automatic chapter suggestions while keeping teacher-authored markers."""
    video = await _load_video_for_chapter_analysis(video_id, db)
    if not video.edit_plan:
        raise HTTPException(404, "Edit plan not found")
    revision = video.edit_plan.id, video.edit_plan.updated_at
    segment_revision = tuple((segment.id, segment.updated_at) for segment in video.segments)
    analysis = await _chapter_analysis_for_video(video, db, regenerate=True)
    plan = await _lock_edit_plan(db, video_id)
    current_segments = tuple((await db.execute(select(Segment.id, Segment.updated_at).where(
        Segment.video_id == video_id,
    ).order_by(Segment.start_time))).all())
    if plan is None or (plan.id, plan.updated_at) != revision or current_segments != segment_revision:
        raise HTTPException(409, "The project changed during chapter regeneration. Reload and try again.")
    plan.plan_json = await asyncio.to_thread(update_sections_payload, plan.plan_json, analysis)
    await db.commit()
    return _chapters_response(video_id, analysis)


def _chapters_response(video_id: str, analysis: dict) -> dict:
    return {"video_id": video_id, "chapters_count": len(analysis["chapters"]), **analysis}


@router.post("/videos/{video_id}/section-clips/export", tags=["Export"])
async def export_section_clips(video_id: str, db: AsyncSession = Depends(get_db)):
    """Export one MP4 clip per generated lecture section or subtopic."""
    video = await _load_video_for_chapter_analysis(video_id, db)
    analysis = await _chapter_analysis_for_video(video, db)
    chapters = analysis.get("chapters") or []
    if not chapters:
        raise HTTPException(400, "No chapter markers are available for section clip export")

    source_path = video.file_path if video.file_path and os.path.exists(video.file_path) else video.processed_video_path
    source_kind = "source_video" if source_path == video.file_path else "rendered_fallback"
    if not source_path or not os.path.exists(source_path):
        raise HTTPException(404, "Source video for section clip export was not found")

    try:
        metadata = await ffmpeg_service.get_video_metadata(source_path)
        base_duration = float(metadata.get("duration") or video.duration_seconds or 0.0)
    except Exception:
        base_duration = float(video.duration_seconds or 0.0)

    clip_dir = os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_section_clips")
    os.makedirs(clip_dir, exist_ok=True)
    clips = _section_clip_specs(chapters, base_duration)
    if not clips:
        raise HTTPException(400, "Chapter markers did not produce valid section clip ranges")
    exported_clips = []

    for index, clip in enumerate(clips, start=1):
        output_path = os.path.join(
            clip_dir,
            f"{index:02d}_{_safe_filename(clip['label'])}.mp4",
        )
        await ffmpeg_service.trim_video(
            source_path,
            output_path,
            clip["start_time"],
            clip["end_time"],
        )
        exported_clips.append({
            **clip,
            "clip_index": index,
            "filename": os.path.basename(output_path),
            "path": output_path,
            "download_url": f"/api/v1/videos/{video_id}/section-clips/{index}/download",
        })

    manifest = {
        "schema_version": "section-clips.v1",
        "video_id": video_id,
        "source_path": source_path,
        "source_kind": source_kind,
        "project_type": video.project.project_type if video.project else "lecture",
        "clip_count": len(exported_clips),
        "clips": exported_clips,
        "chapter_summary": analysis.get("summary") or {},
    }
    manifest_path = os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_section_clips_manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2)

    return manifest


@router.get("/videos/{video_id}/section-clips/manifest", tags=["Export"])
async def download_section_clip_manifest(video_id: str):
    """Download the section/subtopic clip export manifest."""
    path = os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_section_clips_manifest.json")
    if not os.path.exists(path):
        raise HTTPException(404, "Section clip manifest is not available yet")
    from fastapi.responses import FileResponse

    return FileResponse(path=path, media_type="application/json", filename=f"{video_id}_section_clips_manifest.json")


@router.get("/videos/{video_id}/section-clips/{clip_index}/download", tags=["Export"])
@router.head("/videos/{video_id}/section-clips/{clip_index}/download", include_in_schema=False)
async def download_section_clip(video_id: str, clip_index: int):
    """Download one exported section/subtopic clip."""
    manifest_path = os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_section_clips_manifest.json")
    if not os.path.exists(manifest_path):
        raise HTTPException(404, "Section clip manifest is not available yet")
    with open(manifest_path, "r", encoding="utf-8") as handle:
        manifest = json.load(handle)
    clip = next((item for item in manifest.get("clips", []) if item.get("clip_index") == clip_index), None)
    if not clip or not os.path.exists(clip.get("path", "")):
        raise HTTPException(404, "Section clip file is not available")
    return DisconnectAwareFileResponse(path=clip["path"], media_type="video/mp4", filename=clip["filename"])


async def _load_video_for_chapter_analysis(video_id: str, db: AsyncSession) -> Video:
    result = await db.execute(
        select(Video)
        .options(
            _timeline_transcript_head,
            selectinload(Video.segments),
            selectinload(Video.edit_plan),
            selectinload(Video.project).selectinload(Project.assets),
        )
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    return video


async def _chapter_analysis_for_video(video: Video, db: AsyncSession, *, regenerate: bool = False) -> dict:
    payload = video.edit_plan.plan_json if video.edit_plan else None
    analysis = saved_topic_sections(payload)
    if analysis is not None and not regenerate:
        return analysis
    timeline = await _transcript_timeline_for_video(video, db)
    segments, duration = list(video.segments), video.duration_seconds
    assets = list(video.project.assets) if video.project else []
    project_type = video.project.project_type if video.project else None
    return await asyncio.to_thread(lambda: analyze_topic_sections(
        segments=segments,
        timeline_words=timeline["words"] if timeline else [],
        duration_seconds=duration,
        structure_references=build_structure_references_from_assets(assets),
        project_type=project_type,
        existing_chapters=analysis["chapters"] if analysis else [],
    ))


def _section_clip_specs(chapters: list[dict], duration_seconds: float) -> list[dict]:
    specs: list[dict] = []
    for index, chapter in enumerate(chapters):
        start_time = float(chapter.get("timestamp") or 0.0)
        next_start = (
            float(chapters[index + 1].get("timestamp") or duration_seconds)
            if index + 1 < len(chapters)
            else duration_seconds
        )
        end_time = max(start_time, next_start)
        if end_time <= start_time:
            continue
        specs.append({
            "label": chapter.get("label") or f"Section {index + 1}",
            "start_time": round(start_time, 3),
            "end_time": round(end_time, 3),
            "duration_seconds": round(end_time - start_time, 3),
            "chapter_timestamp": chapter.get("formatted"),
            "segment_index": chapter.get("segment_index"),
        })
    return specs


def _safe_filename(value: object) -> str:
    text = str(value or "section").strip().lower()
    text = "".join(character if character.isalnum() else "_" for character in text)
    text = "_".join(part for part in text.split("_") if part)
    return (text or "section")[:80]


# ═══════════════════════════════════════════
#  QUALITY REPORT
# ═══════════════════════════════════════════

@router.get("/videos/{video_id}/report", tags=["Reports"])
async def get_quality_report(video_id: str, db: AsyncSession = Depends(get_db)):
    """Get quality metrics report for a processed video."""
    report = await generate_quality_report(video_id, db)
    if "error" in report:
        raise HTTPException(404, report["error"])
    return report


@router.get("/videos/{video_id}/mode-comparison", tags=["Reports"])
async def get_mode_comparison_report(video_id: str, db: AsyncSession = Depends(get_db)):
    """Compare API, local, and hybrid mode tradeoffs for the processed video."""
    return await _build_mode_comparison_for_video(video_id, db)


# ═══════════════════════════════════════════
#  COURSE MATERIALS
# ═══════════════════════════════════════════

@router.post("/materials/upload", response_model=CourseMaterialUploadResponse, tags=["Course Materials"])
async def upload_course_material(
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    background_tasks: BackgroundTasks = BackgroundTasks(),
):
    """
    Upload course material (PDF, PPTX, DOCX, TXT, MD) for the RAG knowledge base.

    The file is:
      1. Saved to disk
      2. Text extracted (PDF/PPTX/DOCX/TXT/MD)
      3. Chunked into overlapping segments (page-aware)
      4. Embedded and stored in Qdrant for semantic search

    Agent 2 uses this knowledge base during content analysis to determine
    which parts of a lecture are covering important curriculum topics.
    """
    # Validate extension
    allowed_extensions = {".pdf", ".pptx", ".docx", ".txt", ".md", ".csv"}
    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in allowed_extensions:
        raise HTTPException(400, f"Unsupported file type: {ext}. Allowed: {allowed_extensions}")

    # Save file
    material_id = uuid.uuid4()
    save_path = os.path.join(settings.UPLOAD_PATH, f"material_{material_id}{ext}")
    os.makedirs(settings.UPLOAD_PATH, exist_ok=True)

    with open(save_path, "wb") as f:
        shutil.copyfileobj(file.file, f, length=UPLOAD_COPY_BUFFER_BYTES)

    # Extract text
    try:
        extraction = await text_extractor.extract(save_path)
        content = extraction["text"]
        pages = extraction.get("pages", [])
        meta = extraction.get("metadata", {})
    except Exception as e:
        raise HTTPException(422, f"Failed to extract text from {file.filename}: {str(e)}")

    if not content.strip():
        raise HTTPException(422, f"No text content found in {file.filename}. Is the file empty or image-only?")

    # Create DB record
    material = CourseMaterial(
        id=material_id,
        filename=file.filename,
        file_path=save_path,
        file_type=ext.lstrip("."),
        content_text=content[:50000],  # Store first 50K chars in DB for quick access
    )
    db.add(material)
    await db.commit()

    # Embedding can take a while or fail if the vector/LLM services are still warming up.
    # Keep the upload responsive and surface embedding issues in backend logs.
    background_tasks.add_task(
        _embed_material_bg,
        str(material_id),
        file.filename,
        pages,
    )

    return CourseMaterialUploadResponse(
        id=material_id,
        filename=file.filename,
        file_type=ext.lstrip("."),
        chunk_count=0,
        message=f"Extracted {meta.get('word_count', 0)} words from {meta.get('page_count', '?')} pages. Embedding queued.",
    )


@router.get("/materials", response_model=List[CourseMaterialResponse], tags=["Course Materials"])
async def list_course_materials(db: AsyncSession = Depends(get_db)):
    """List all uploaded course materials."""
    result = await db.execute(
        select(CourseMaterial).order_by(CourseMaterial.created_at.desc())
    )
    return result.scalars().all()


@router.delete("/materials/{material_id}", tags=["Course Materials"])
async def delete_course_material(material_id: str, db: AsyncSession = Depends(get_db)):
    """Delete a course material and its embeddings."""
    material = await db.get(CourseMaterial, material_id)
    if not material:
        raise HTTPException(404, "Material not found")

    # Remove embeddings from Qdrant
    await rag_service.delete_by_source(str(material_id))

    # Remove file
    if material.file_path and os.path.exists(material.file_path):
        os.remove(material.file_path)

    await db.delete(material)
    await db.commit()
    return {"status": "deleted", "material_id": material_id}


# ═══════════════════════════════════════════
#  SETTINGS (for desktop app)
# ═══════════════════════════════════════════

@router.get("/settings", response_model=AppSettingsResponse, tags=["Settings"])
async def get_settings(db: AsyncSession = Depends(get_db)):
    """Get current application settings with API keys redacted."""
    record = await get_or_create_ai_settings(db)
    return settings_response(record)


@router.get("/settings/ai", response_model=AppSettingsResponse, tags=["Settings"])
async def get_ai_settings(db: AsyncSession = Depends(get_db)):
    """Get AI provider settings for the desktop settings UI."""
    record = await get_or_create_ai_settings(db)
    return settings_response(record)


@router.put("/settings/ai", response_model=AppSettingsResponse, tags=["Settings"])
async def update_settings(
    request: AppSettingsUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """Persist AI provider settings, local paths, fallback behavior, and API keys."""
    return await update_ai_settings(db, request)


@router.post("/settings/ai/test-provider", tags=["Settings"])
async def test_provider_connection(
    request: ProviderConnectionTestRequest,
    db: AsyncSession = Depends(get_db),
):
    """Check the selected provider through the authenticated API boundary.

    Desktop cloud cards make an explicit connection test with no project content.
    Other provider IDs keep their existing local health behavior.
    """
    await load_and_apply_persisted_ai_settings(db)
    registry = get_provider_registry()
    from services.provider_connection import PROVIDER_CARD_ROUTES, check_cloud_connection

    native = settings.is_native_desktop
    provider_id = PROVIDER_CARD_ROUTES.get(request.provider_id, request.provider_id) if native else request.provider_id
    provider = None
    for candidate in registry.list():
        if candidate.metadata.provider_id == provider_id:
            provider = candidate
            break
    if provider is None:
        raise HTTPException(404, f"Provider '{request.provider_id}' is not registered")
    family = provider.metadata.provider_name
    model = request.model or provider.metadata.default_model
    if native and family in PROVIDER_CARD_ROUTES:
        return {
            "schema_version": "phase8.provider-test.v1",
            "provider_id": provider.metadata.provider_id,
            "kind": provider.metadata.kind.value,
            "model": model,
            **await check_cloud_connection(settings, family, model),
        }
    health = await provider.health()
    return {
        "schema_version": "phase8.provider-test.v1",
        "provider_id": provider.metadata.provider_id,
        "kind": provider.metadata.kind.value,
        "model": model,
        "status": health.status.value,
        "configured": health.status.value != "not_configured",
        "usable": health.status.value == "available",
        "network_tested": False,
        "message": health.message or "Provider health check completed.",
        "details": health.details,
    }


@router.put("/settings/domain-terms", tags=["Settings"])
async def update_domain_terms(
    request: DomainTermsUpdateRequest,
    db: AsyncSession = Depends(get_db),
):
    """
    Update domain-specific terms for ASR context biasing.
    These terms improve Voxtral's accuracy on specialized vocabulary.
    The settings update follows the configured persistence route.
    """
    response = await update_ai_settings(
        db,
        AppSettingsUpdateRequest(domain_terms=request.terms),
    )
    return {
        "status": "updated",
        "terms_count": len(request.terms),
        "terms": response.domain_terms,
    }


# ═══════════════════════════════════════════
#  FILE DOWNLOAD (for desktop app)
# ═══════════════════════════════════════════

@router.get("/videos/{video_id}/stream", tags=["Videos"])
@router.head("/videos/{video_id}/stream", include_in_schema=False)
async def stream_original_video(video_id: str, db: AsyncSession = Depends(get_db)):
    """Stream the original uploaded video (for the review editor's video player)."""
    result = await db.execute(select(Video.file_path, Video.original_filename).where(Video.id == video_id))
    video = result.one_or_none()
    await db.rollback()
    if video is None:
        raise HTTPException(404, "Video not found")
    if not video.file_path or not await asyncio.to_thread(os.path.isfile, video.file_path):
        raise HTTPException(404, "Original video file not found")

    return DisconnectAwareFileResponse(
        path=video.file_path,
        media_type="video/mp4",
        filename=video.original_filename,
    )


@router.get("/videos/{video_id}/download", tags=["Videos"])
@router.head("/videos/{video_id}/download", include_in_schema=False)
async def download_rendered_video(video_id: str, db: AsyncSession = Depends(get_db)):
    """Get download path for the rendered video or audio-only export."""
    result = await db.execute(
        select(Video.status, Video.processed_video_path, Video.original_filename).where(Video.id == video_id)
    )
    video = result.one_or_none()
    await db.rollback()
    if video is None:
        raise HTTPException(404, "Video not found")
    if video.status == VideoStatus.RENDERING:
        raise HTTPException(409, "Rendered output is still being finalized")
    if not video.processed_video_path or not os.path.exists(video.processed_video_path):
        raise HTTPException(404, "Rendered output not available yet")
    if os.path.getsize(video.processed_video_path) <= 0:
        raise HTTPException(409, "Rendered output is not ready for download")

    extension = os.path.splitext(video.processed_video_path)[1].lower() or ".mp4"
    media_type = {
        ".m4a": "audio/mp4",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
    }.get(extension, "video/mp4")
    suffix = "_audio" if media_type.startswith("audio/") else "_edited"
    base_name = video.original_filename.rsplit(".", 1)[0]

    return DisconnectAwareFileResponse(
        path=video.processed_video_path,
        media_type=media_type,
        filename=f"{base_name}{suffix}{extension}",
        headers={
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, no-transform",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/videos/{video_id}/transcript/export", tags=["Transcript", "Export"])
async def download_original_transcript(
    video_id: uuid.UUID,
    format: Literal["txt", "timestamped_txt", "json", "csv"] = "txt",
    db: AsyncSession = Depends(get_db),
):
    """Download the stored original transcript, independently of edits or rendering."""
    video = await db.get(Video, video_id)
    if not video:
        raise HTTPException(404, "Video not found")
    result = await db.execute(select(Transcript).where(Transcript.video_id == video_id))
    transcript = result.scalar_one_or_none()
    try:
        content = await asyncio.to_thread(format_transcript_export, video, transcript, format)
    except TranscriptExportUnavailable as error:
        raise HTTPException(404, str(error)) from error
    filename = transcript_download_filename(video, format)
    return Response(
        content=content.encode("utf-8"),
        media_type=TRANSCRIPT_EXPORT_FORMATS[format][2],
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/videos/{video_id}/subtitles", tags=["Videos"])
async def download_subtitles(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download SRT subtitle file for the rendered video."""
    from fastapi.responses import FileResponse

    srt_path = os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_subtitles.srt")
    if not os.path.exists(srt_path):
        raise HTTPException(404, "Subtitle file not available yet")

    return FileResponse(
        path=srt_path,
        media_type="application/x-subrip",
        filename=f"{video_id}_subtitles.srt",
    )


@router.get("/videos/{video_id}/subtitles/vtt", tags=["Export"])
async def download_subtitles_vtt(video_id: str):
    """Download WebVTT subtitle file (for web/HTML5 playback)."""
    from fastapi.responses import FileResponse

    vtt_path = os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_subtitles.vtt")
    if not os.path.exists(vtt_path):
        raise HTTPException(404, "VTT file not available yet")

    return FileResponse(
        path=vtt_path,
        media_type="text/vtt",
        filename=f"{video_id}_subtitles.vtt",
    )


@router.get("/videos/{video_id}/chapters/download", tags=["Export"])
async def download_chapters(video_id: str):
    """Download YouTube-compatible chapter markers file."""
    from fastapi.responses import FileResponse

    path = os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_chapters.txt")
    if not os.path.exists(path):
        raise HTTPException(404, "Chapters file not available yet")

    return FileResponse(
        path=path,
        media_type="text/plain",
        filename=f"{video_id}_chapters.txt",
    )


@router.get("/videos/{video_id}/plan/export", tags=["Export"])
async def download_plan_export(video_id: str):
    """Download the full edit plan as JSON for inspection and reproducibility."""
    filename = f"{video_id}_edit_plan.json"
    path = Path(settings.VIDEO_STORAGE_PATH) / filename
    try:
        stored = await asyncio.to_thread(path.read_bytes)
    except FileNotFoundError as exc:
        raise HTTPException(404, "Plan export not available yet — render the video first") from exc
    content = await asyncio.to_thread(shareable_artifact_bytes, stored, filename, "plan_json")
    return Response(
        content,
        media_type="application/json",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}"},
    )


@router.get("/videos/{video_id}/report/export", tags=["Export"])
async def download_quality_report_export(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download the persisted quality report JSON used for evaluation."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["quality_report"]
    if not os.path.exists(path):
        raise HTTPException(404, "Quality report export not available yet")

    return FileResponse(
        path=path,
        media_type="application/json",
        filename=f"{video_id}_quality_report.json",
    )


@router.get("/videos/{video_id}/mode-comparison/export", tags=["Export"])
async def download_mode_comparison_export(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download the API/local/hybrid comparison report JSON."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["mode_comparison_json"]
    if not path or not os.path.exists(path):
        raise HTTPException(404, "Mode comparison export not available yet")

    return FileResponse(
        path=path,
        media_type="application/json",
        filename=f"{video_id}_mode_comparison.json",
    )


@router.get("/videos/{video_id}/mode-comparison/summary", tags=["Export"])
async def download_mode_comparison_summary(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download a Markdown API/local/hybrid comparison summary."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["mode_comparison_markdown"]
    if not path or not os.path.exists(path):
        raise HTTPException(404, "Mode comparison summary not available yet")

    return FileResponse(
        path=path,
        media_type="text/markdown",
        filename=f"{video_id}_mode_comparison.md",
    )


@router.get("/videos/{video_id}/evidence/export", tags=["Export"])
async def download_editing_evidence_export(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download editing evidence JSON for reviewing saved editing decisions."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["editing_evidence_json"]
    if not os.path.exists(path):
        raise HTTPException(404, "Editing evidence export not available yet")

    return FileResponse(
        path=path,
        media_type="application/json",
        filename=f"{video_id}_editing_evidence.json",
    )


@router.get("/videos/{video_id}/evidence/summary", tags=["Export"])
async def download_editing_evidence_summary(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download a human-readable editing evidence summary."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["editing_evidence_markdown"]
    if not os.path.exists(path):
        raise HTTPException(404, "Editing evidence summary not available yet")

    return FileResponse(
        path=path,
        media_type="text/markdown",
        filename=f"{video_id}_editing_evidence.md",
    )


@router.get("/videos/{video_id}/evidence/before-after", tags=["Export"])
async def download_before_after_comparison(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download a before/after duration and editing outcome comparison."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["before_after_comparison_json"]
    if not path or not os.path.exists(path):
        raise HTTPException(404, "Before/after comparison export not available yet")

    return FileResponse(
        path=path,
        media_type="application/json",
        filename=f"{video_id}_before_after_comparison.json",
    )


@router.get("/videos/{video_id}/evidence/timeline-decisions", tags=["Export"])
async def download_timeline_decisions(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download timeline decisions as a CSV table for reviewing saved editing decisions."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["timeline_decisions_csv"]
    if not path or not os.path.exists(path):
        raise HTTPException(404, "Timeline decisions export not available yet")

    return FileResponse(
        path=path,
        media_type="text/csv",
        filename=f"{video_id}_timeline_decisions.csv",
    )


@router.get("/videos/{video_id}/evidence/provider-mode", tags=["Export"])
async def download_provider_mode_trace(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download the AI provider mode trace used for this processed video."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["provider_mode_trace_json"]
    if not path or not os.path.exists(path):
        raise HTTPException(404, "Provider mode trace export not available yet")

    return FileResponse(
        path=path,
        media_type="application/json",
        filename=f"{video_id}_provider_mode_trace.json",
    )


@router.get("/videos/{video_id}/evidence/metrics-summary", tags=["Export"])
async def download_metrics_summary(video_id: str, db: AsyncSession = Depends(get_db)):
    """Download a compact editing metrics summary JSON."""
    from fastapi.responses import FileResponse

    paths = await _ensure_evaluation_exports(video_id, db)
    path = paths["metrics_summary_json"]
    if not path or not os.path.exists(path):
        raise HTTPException(404, "Metrics summary export not available yet")

    return FileResponse(
        path=path,
        media_type="application/json",
        filename=f"{video_id}_metrics_summary.json",
    )


_evidence_bundle_status: OrderedDict[str, dict] = OrderedDict()
_evidence_bundle_cancel: dict[str, Event] = {}


@router.get("/videos/{video_id}/evidence/bundle/status", tags=["Export"])
async def editing_evidence_bundle_status(video_id: uuid.UUID):
    return dict(_evidence_bundle_status.get(str(video_id)) or {
        "status": "idle", "progress_percent": 0, "processed_bytes": 0, "total_bytes": 0,
        "message": "Evidence bundle has not been requested.",
    })


@router.delete("/videos/{video_id}/evidence/bundle", tags=["Export"])
async def cancel_editing_evidence_bundle(video_id: uuid.UUID):
    cancel = _evidence_bundle_cancel.get(str(video_id))
    if cancel:
        cancel.set()
    return {"cancel_requested": cancel is not None}


@router.get("/videos/{video_id}/evidence/bundle", tags=["Export"])
async def download_editing_evidence_bundle(video_id: uuid.UUID, request: Request, db: AsyncSession = Depends(get_db)):
    """Download a verified ZIP of the current edit and evidence artifacts."""
    video_id = str(video_id)
    filename = f"{video_id}_editing_evidence_bundle.zip"
    bundle_path = os.path.join(settings.VIDEO_STORAGE_PATH, filename)
    while video_id in _evidence_bundle_cancel:
        if await request.is_disconnected():
            raise HTTPException(409, "Evidence download cancelled")
        await asyncio.sleep(0.1)

    cancel = _evidence_bundle_cancel[video_id] = Event()
    status = _evidence_bundle_status[video_id] = {
        "status": "preparing", "progress_percent": 0, "processed_bytes": 0, "total_bytes": 0,
        "message": "Preparing evidence reports", "filename": filename,
    }
    _evidence_bundle_status.move_to_end(video_id)
    for key in list(_evidence_bundle_status)[:-100]:
        if key not in _evidence_bundle_cancel:
            _evidence_bundle_status.pop(key, None)

    def progress(phase, processed, total, artifact_name):
        fraction = min(1, processed / total) if total else 0
        status.update(status=phase, processed_bytes=processed, total_bytes=total,
                      progress_percent=round(10 + 75 * fraction if phase == "adding" else 85 + 14 * fraction, 1),
                      message=f"{'Adding' if phase == 'adding' else 'Verifying'} {artifact_name}")

    async def watch_disconnect():
        while not cancel.is_set() and not await request.is_disconnected():
            await asyncio.sleep(0.2)
        cancel.set()

    watcher = asyncio.create_task(watch_disconnect())
    try:
        revision = await _evidence_bundle_revision(video_id, db)
        reused = await asyncio.to_thread(reusable_artifact_bundle, bundle_path, revision)
        if not reused and not cancel.is_set():
            paths = await _ensure_evaluation_exports(video_id, db)
            bundle = await asyncio.to_thread(
                create_artifact_bundle, bundle_path, artifact_records(paths), revision=revision,
                on_progress=progress, cancelled=cancel.is_set,
            )
            if not bundle["available"]:
                raise HTTPException(404, "Editing evidence bundle could not be created")
            await db.rollback()
            if await _evidence_bundle_revision(video_id, db) != revision:
                raise HTTPException(409, "The edit or export files changed during bundle creation. Try again.")
        if cancel.is_set():
            raise EvidenceBundleCancelled()
        status.update(status="completed", progress_percent=100, size_bytes=os.path.getsize(bundle_path),
                      reused=reused, message="Evidence archive verified")
    except EvidenceBundleCancelled as exc:
        status.update(status="cancelled", message="Evidence bundle creation cancelled")
        raise HTTPException(409, status["message"]) from exc
    except Exception as exc:
        status.update(status="failed", message=str(exc.detail) if isinstance(exc, HTTPException)
                      else "Editing evidence bundle could not be created")
        raise
    finally:
        cancel.set()
        watcher.cancel()
        _evidence_bundle_cancel.pop(video_id, None)

    return DisconnectAwareFileResponse(
        path=bundle_path,
        media_type="application/zip",
        filename=filename,
    )


@router.get("/videos/{video_id}/exports", tags=["Export"])
async def list_exports(video_id: uuid.UUID, db: AsyncSession = Depends(get_db)):
    """List all available export files for a video."""
    video = await db.get(Video, video_id)
    if not video:
        raise HTTPException(404, "Video not found")

    transcript_result = await db.execute(select(Transcript).where(Transcript.video_id == video_id))
    transcript = transcript_result.scalar_one_or_none()
    base = settings.VIDEO_STORAGE_PATH
    rendered_output = {
        "path": f"/api/v1/videos/{video_id}/download",
        "available": bool(video.processed_video_path and os.path.exists(video.processed_video_path)),
        "kind": "audio_only" if str(video.processed_video_path or "").lower().endswith((".m4a", ".mp3", ".wav")) else "video",
    }
    files = {
        **transcript_export_catalog(video_id, transcript),
        "edited_video": rendered_output,
        "rendered_output": rendered_output,
        "subtitles_srt": {
            "path": f"/api/v1/videos/{video_id}/subtitles",
            "available": os.path.exists(os.path.join(base, f"{video_id}_subtitles.srt")),
        },
        "subtitles_vtt": {
            "path": f"/api/v1/videos/{video_id}/subtitles/vtt",
            "available": os.path.exists(os.path.join(base, f"{video_id}_subtitles.vtt")),
        },
        "chapters": {
            "path": f"/api/v1/videos/{video_id}/chapters/download",
            "available": os.path.exists(os.path.join(base, f"{video_id}_chapters.txt")),
        },
        "edit_plan_json": {
            "path": f"/api/v1/videos/{video_id}/plan/export",
            "available": os.path.exists(os.path.join(base, f"{video_id}_edit_plan.json")),
        },
        "quality_report_json": {
            "path": f"/api/v1/videos/{video_id}/report/export",
            "available": os.path.exists(os.path.join(base, f"{video_id}_quality_report.json")),
        },
        "mode_comparison_json": {
            "path": f"/api/v1/videos/{video_id}/mode-comparison/export",
            "available": os.path.exists(os.path.join(base, f"{video_id}_mode_comparison.json")),
        },
        "mode_comparison_markdown": {
            "path": f"/api/v1/videos/{video_id}/mode-comparison/summary",
            "available": os.path.exists(os.path.join(base, f"{video_id}_mode_comparison.md")),
        },
        "editing_evidence_json": {
            "path": f"/api/v1/videos/{video_id}/evidence/export",
            "available": os.path.exists(os.path.join(base, f"{video_id}_editing_evidence.json")),
        },
        "editing_evidence_markdown": {
            "path": f"/api/v1/videos/{video_id}/evidence/summary",
            "available": os.path.exists(os.path.join(base, f"{video_id}_editing_evidence.md")),
        },
        "before_after_comparison_json": {
            "path": f"/api/v1/videos/{video_id}/evidence/before-after",
            "available": os.path.exists(os.path.join(base, f"{video_id}_before_after_comparison.json")),
        },
        "timeline_decisions_csv": {
            "path": f"/api/v1/videos/{video_id}/evidence/timeline-decisions",
            "available": os.path.exists(os.path.join(base, f"{video_id}_timeline_decisions.csv")),
        },
        "provider_mode_trace_json": {
            "path": f"/api/v1/videos/{video_id}/evidence/provider-mode",
            "available": os.path.exists(os.path.join(base, f"{video_id}_provider_mode_trace.json")),
        },
        "metrics_summary_json": {
            "path": f"/api/v1/videos/{video_id}/evidence/metrics-summary",
            "available": os.path.exists(os.path.join(base, f"{video_id}_metrics_summary.json")),
        },
        "editing_evidence_bundle": {
            "path": f"/api/v1/videos/{video_id}/evidence/bundle",
            "available": any(
                os.path.exists(os.path.join(base, f"{video_id}_{suffix}"))
                for suffix in [
                    "edit_plan.json",
                    "subtitles.srt",
                    "subtitles.vtt",
                    "chapters.txt",
                    "quality_report.json",
                    "mode_comparison.json",
                    "mode_comparison.md",
                    "editing_evidence.json",
                    "editing_evidence.md",
                    "before_after_comparison.json",
                    "timeline_decisions.csv",
                    "provider_mode_trace.json",
                    "metrics_summary.json",
                    "generated_evidence_index.json",
                ]
            ),
        },
    }

    return {
        "video_id": video_id,
        "status": video.status.value,
        "exports": files,
    }


# ═══════════════════════════════════════════
#  BACKGROUND TASK HELPERS
# ═══════════════════════════════════════════

async def _build_mode_comparison_for_video(video_id: str, db: AsyncSession) -> dict:
    result = await db.execute(
        select(Video)
        .options(selectinload(Video.transcript), selectinload(Video.segments), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    if not video.edit_plan or not video.segments:
        raise HTTPException(404, "Edit plan and segment data are required before comparing provider modes")

    quality_report = await generate_quality_report(video_id, db)
    if "error" in quality_report:
        raise HTTPException(404, quality_report["error"])

    settings_record = await get_or_create_ai_settings(db)
    return build_mode_comparison_report(
        video=video,
        plan=video.edit_plan,
        segments=video.segments,
        transcript=video.transcript,
        plan_payload=normalize_plan_payload(video.edit_plan.plan_json),
        quality_report=quality_report,
        settings_record=settings_record,
        render_job=get_latest_render_job(video_id),
    )


async def _evidence_bundle_revision(video_id: str, db: AsyncSession) -> str:
    video = await db.scalar(select(Video).options(selectinload(Video.edit_plan)).where(Video.id == video_id))
    if not video or not video.edit_plan:
        raise HTTPException(404, "Edit plan and segment data are required before exporting evidence")
    segments = (await db.execute(select(Segment.id, Segment.updated_at).where(
        Segment.video_id == video_id,
    ).order_by(Segment.id))).all()
    transcript_id = await db.scalar(select(Transcript.id).where(Transcript.video_id == video_id))
    settings_record = await get_or_create_ai_settings(db)
    exported = _evaluation_artifact_paths(video)
    fingerprints = []
    for kind in ("edited_video", "audio_only", "subtitles_srt", "subtitles_vtt", "chapters", "plan_json"):
        if path := exported.get(kind):
            try:
                stat = os.stat(path)
            except FileNotFoundError:
                continue
            fingerprints.append((kind, path, stat.st_size, stat.st_mtime_ns))
    revision = ("r8-portable-evidence-v1", video.id, video.updated_at, video.edit_plan.updated_at,
                getattr(settings_record, "updated_at", None), transcript_id, segments, fingerprints)
    return sha256(repr(revision).encode("utf-8")).hexdigest()


async def _ensure_evaluation_exports(video_id: str, db: AsyncSession) -> dict[str, str | None]:
    result = await db.execute(
        select(Video)
        .options(selectinload(Video.transcript), selectinload(Video.segments), selectinload(Video.edit_plan))
        .where(Video.id == video_id)
    )
    video = result.scalar_one_or_none()
    if not video:
        raise HTTPException(404, "Video not found")
    if not video.edit_plan or not video.segments:
        raise HTTPException(404, "Edit plan and segment data are required before exporting evidence")

    quality_report = await generate_quality_report(video_id, db)
    if "error" in quality_report:
        raise HTTPException(404, quality_report["error"])
    settings_record = await get_or_create_ai_settings(db)
    return await asyncio.to_thread(_write_evaluation_exports, video, settings_record, quality_report)


def _write_evaluation_exports(video: Video, settings_record, quality_report: dict) -> dict[str, str | None]:
    paths = _evaluation_artifact_paths(video)
    paths.update(write_transcript_artifacts(video, video.transcript, settings.VIDEO_STORAGE_PATH))
    write_json_artifact(paths["quality_report"], quality_report)
    plan_payload = normalize_plan_payload(video.edit_plan.plan_json)
    mode_comparison = build_mode_comparison_report(
        video=video,
        plan=video.edit_plan,
        segments=video.segments,
        transcript=video.transcript,
        plan_payload=plan_payload,
        quality_report=quality_report,
        settings_record=settings_record,
        render_job=get_latest_render_job(str(video.id)),
    )
    write_json_artifact(paths["mode_comparison_json"], mode_comparison)
    write_text_artifact(paths["mode_comparison_markdown"], build_mode_comparison_markdown(mode_comparison))
    before_after = build_before_after_comparison(
        video=video,
        plan=video.edit_plan,
        segments=video.segments,
        plan_payload=plan_payload,
        quality_report=quality_report,
    )
    timeline_decisions = build_timeline_decisions_artifact(
        segments=video.segments,
        plan_payload=plan_payload,
        quality_report=quality_report,
    )
    provider_trace = build_provider_mode_trace(
        transcript=video.transcript,
        plan_payload=plan_payload,
        quality_report=quality_report,
        mode_comparison=mode_comparison,
    )
    metrics_summary = build_metrics_summary_artifact(quality_report)
    write_json_artifact(paths["before_after_comparison_json"], before_after)
    write_json_artifact(paths["timeline_decisions_json"], timeline_decisions)
    write_csv_artifact(
        paths["timeline_decisions_csv"],
        build_timeline_decision_rows(
            segments=video.segments,
            plan_payload=plan_payload,
            quality_report=quality_report,
        ),
        TIMELINE_DECISION_CSV_FIELDS,
    )
    write_json_artifact(paths["provider_mode_trace_json"], provider_trace)
    write_json_artifact(paths["metrics_summary_json"], metrics_summary)

    recursive_artifacts = {"generated_evidence_index_json", "editing_evidence_json", "editing_evidence_markdown"}
    manifest = artifact_records(paths, pending=recursive_artifacts)
    evidence = build_editing_evidence_artifact(
        video=video,
        plan=video.edit_plan,
        segments=video.segments,
        transcript=video.transcript,
        plan_payload=plan_payload,
        quality_report=quality_report,
        artifact_manifest=manifest,
        mode_comparison=mode_comparison,
    )
    write_json_artifact(paths["editing_evidence_json"], evidence)
    write_text_artifact(paths["editing_evidence_markdown"], build_evidence_markdown(evidence))
    write_json_artifact(paths["generated_evidence_index_json"], build_generated_evidence_index(manifest))

    return paths


def _local_transcription_preflight_error() -> str | None:
    """Return a user-facing error when local transcription cannot run."""
    mode = (settings.AI_TRANSCRIPTION_MODE or settings.AI_PROCESSING_MODE or "api").strip().lower()
    fallback_enabled = (
        settings.AI_TRANSCRIPTION_FALLBACK_ENABLED
        if settings.AI_TRANSCRIPTION_FALLBACK_ENABLED is not None
        else settings.AI_PROVIDER_FALLBACK_ENABLED
    )
    fallback_order = [
        item.strip().lower()
        for item in (settings.AI_TRANSCRIPTION_HYBRID_FALLBACK_ORDER or "").split(",")
        if item.strip()
    ]
    local_is_required = (mode == "local" and (settings.is_native_desktop or not fallback_enabled)) or (
        mode == "hybrid"
        and not bool(fallback_enabled)
        and (not fallback_order or fallback_order[0] == "local")
    )
    if not local_is_required:
        return None

    runtime = resolve_whisper_cpp_runtime_status(settings)
    if runtime.configured:
        return None

    return (
        "Local transcription is selected but whisper.cpp is not ready. "
        f"{runtime.message}. Set the Local runtime path to whisper-cli.exe, configure "
        "WHISPER_CPP_BINARY_PATH, or switch transcription to API/Hybrid fallback."
    )


def _evaluation_artifact_paths(video: Video) -> dict[str, str | None]:
    video_id = str(video.id)
    output_kind = (
        "audio_only"
        if str(video.processed_video_path or "").lower().endswith((".m4a", ".mp3", ".wav"))
        else "edited_video"
    )
    return {
        output_kind: video.processed_video_path,
        "subtitles_srt": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_subtitles.srt"),
        "subtitles_vtt": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_subtitles.vtt"),
        "chapters": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_chapters.txt"),
        "plan_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_edit_plan.json"),
        "quality_report": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_quality_report.json"),
        "mode_comparison_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_mode_comparison.json"),
        "mode_comparison_markdown": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_mode_comparison.md"),
        "editing_evidence_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_editing_evidence.json"),
        "editing_evidence_markdown": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_editing_evidence.md"),
        "before_after_comparison_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_before_after_comparison.json"),
        "timeline_decisions_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_timeline_decisions.json"),
        "timeline_decisions_csv": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_timeline_decisions.csv"),
        "provider_mode_trace_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_provider_mode_trace.json"),
        "metrics_summary_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_metrics_summary.json"),
        "generated_evidence_index_json": os.path.join(settings.VIDEO_STORAGE_PATH, f"{video_id}_generated_evidence_index.json"),
    }


async def _embed_material_bg(material_id: str, filename: str, pages: list[dict]):
    """Embed an uploaded material after the HTTP upload response returns."""
    from db.database import async_session
    from copy import deepcopy
    from desktop_native.agent_transactions import commit_native, fresh_read, snapshot
    native = bool(getattr(settings, "is_native_desktop", False))

    logger.info(f"Embedding queued material {material_id} ({filename})")

    async with async_session() as db:
        material_input = None
        try:
            material = await db.get(CourseMaterial, material_id)
            if not material:
                logger.warning(f"Material {material_id} missing before embedding")
                return

            if native:
                material_fields = ("id", "filename", "file_path", "file_type", "content_text")
                material_input = snapshot(material, material_fields)
                extracted_pages = deepcopy(pages)
                await commit_native(db)
            else:
                extracted_pages = pages
            await rag_service.ensure_collection()
            chunk_count = await rag_service.ingest_course_material(
                source_id=material_id,
                filename=filename,
                pages=extracted_pages,
            )

            if native:
                current = await fresh_read(db, select(CourseMaterial).where(CourseMaterial.id == material_id))
                material = current.scalar_one_or_none()
                if material is None or any(getattr(material, key) != getattr(material_input, key) for key in material_fields):
                    await db.rollback()
                    raise ValueError("Material changed or was deleted during embedding; source result was not applied")
            material.chunk_count = chunk_count
            material.is_embedded = chunk_count > 0
            await db.commit()

            logger.info(
                f"Embedded material {material_id} ({filename}): {chunk_count} chunks"
            )

        except Exception as e:
            logger.error(f"Material embedding failed for {material_id} ({filename}): {e}", exc_info=True)
            if native:
                await db.rollback()
                try:
                    if material_input is not None:
                        current = await fresh_read(db, select(CourseMaterial).where(CourseMaterial.id == material_id))
                        material = current.scalar_one_or_none()
                        if material is not None and all(getattr(material, key) == getattr(material_input, key) for key in material_fields):
                            material.is_embedded = False
                            await commit_native(db)
                        else:
                            await db.rollback()
                except Exception:
                    await db.rollback()
                    logger.error(f"Failed to mark material {material_id} embedding failure", exc_info=True)
                return
            try:
                material = await db.get(CourseMaterial, material_id)
                if material:
                    material.is_embedded = False
                    await db.commit()
            except Exception:
                logger.error(f"Failed to mark material {material_id} embedding failure", exc_info=True)


async def _process_video_bg(video_id: str):
    """
    Background task: run the full processing pipeline.

    This is triggered by the upload endpoint and runs the entire
    LangGraph pipeline (Phases 1-5) asynchronously.
    The desktop app polls /status to track progress.
    """
    import traceback as tb
    import logging
    logger = logging.getLogger("pipeline")

    from db.database import async_session
    from desktop_native.agent_transactions import commit_native
    native = bool(getattr(settings, "is_native_desktop", False))
    from services.progress import init_progress, fail_step

    logger.info(f"🎬 Starting pipeline for video {video_id}")

    async with async_session() as db:
        try:
            # Mark as processing
            video = await db.get(Video, video_id)
            if not video:
                logger.error(f"Video {video_id} not found in DB")
                return

            video.status = VideoStatus.PROCESSING
            await db.commit()

            await load_and_apply_persisted_ai_settings(db)
            if native:
                await commit_native(db)

            # Ensure Qdrant collection exists
            await rag_service.ensure_collection()

            # Run the full pipeline
            result = await run_processing_pipeline(video_id, db)
            await db.commit()

            status = result.get("status", "unknown")
            if status == "awaiting_review":
                logger.info(f"✅ Pipeline complete for {video_id} — awaiting teacher review")
            elif status == "failed":
                logger.error(f"❌ Pipeline failed for {video_id}: {result.get('error', 'unknown')}")
            else:
                logger.info(f"Pipeline ended with status: {status}")

        except Exception as e:
            if native:
                await db.rollback()
            error_msg = f"Pipeline crashed: {str(e)}"
            logger.error(f"❌ {error_msg}\n{tb.format_exc()}")
            fail_step(video_id, "pipeline", str(e))

            try:
                video = await db.get(Video, video_id)
                if video:
                    video.status = VideoStatus.FAILED
                    video.error_message = error_msg
                    await db.commit()
            except Exception:
                logger.error("Failed to update video status after crash")


_render_lane = asyncio.Lock()
_second_render_lane = asyncio.Lock()


async def _render_video_bg(video_id: str, render_job_id: str | None = None,
                           preset_override: dict | None = None):
    """Keep the backend responsive while another export owns the encoder."""
    from services.render_jobs import cancel_render_job, get_render_job
    from db.database import async_session

    async def cancelled():
        job = get_render_job(render_job_id) if render_job_id else None
        if not job or not job.get("cancel_requested"):
            return False
        cancel_render_job(render_job_id, video_id, "Cancelled before rendering started")
        async with async_session() as session:
            video = await session.get(Video, video_id)
            if video and video.status == VideoStatus.RENDERING:
                video.status = VideoStatus.COMPLETED if video.processed_video_path else VideoStatus.AWAITING_REVIEW
                video.error_message = None
                await session.commit()
        return True

    from services.workspace_preferences import preferences
    parallel = settings.is_native_desktop and preferences()["simultaneous_exports"] == 2
    lane = _second_render_lane if parallel and _render_lane.locked() else _render_lane
    waiter = asyncio.create_task(lane.acquire())
    try:
        while not waiter.done():
            await asyncio.wait({waiter}, timeout=.3)
            if await cancelled():
                return
        await waiter
        if not await cancelled():
            await _render_worker(video_id, render_job_id, preset_override)
    finally:
        if not waiter.done():
            waiter.cancel()
            await asyncio.gather(waiter, return_exceptions=True)
        if not waiter.cancelled() and waiter.exception() is None and waiter.result():
            lane.release()


async def _render_worker(video_id: str, render_job_id: str | None, preset_override: dict | None):
    """
    Background task: render final video after teacher approval.

    Triggered by the plan approval endpoint.
    """
    import traceback as tb
    import logging
    logger = logging.getLogger("pipeline")

    from db.database import async_session
    from services.render_jobs import fail_render_job

    logger.info(f"🎬 Starting render for video {video_id}")

    async with async_session() as db:
        try:
            if preset_override:
                db.info["selected_preset_override"] = preset_override
            result = await run_render_pipeline(video_id, db, render_job_id=render_job_id)
            await db.commit()

            if result.get("status") == "completed":
                logger.info(f"✅ Render complete for {video_id}")
            elif result.get("status") == "cancelled":
                logger.info(f"Render cancelled for {video_id}")
            else:
                logger.warning(f"Render ended with status: {result.get('status')}")

        except Exception as e:
            error_msg = f"Render crashed: {str(e)}"
            fail_render_job(render_job_id, video_id, error_msg)
            logger.error(f"❌ {error_msg}\n{tb.format_exc()}")

            try:
                video = await db.get(Video, video_id)
                if video:
                    video.status = VideoStatus.FAILED
                    video.error_message = error_msg
                    await db.commit()
            except Exception:
                logger.error("Failed to update video status after render crash")
