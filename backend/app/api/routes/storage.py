"""Local export budget and managed cache. No client-supplied filesystem paths."""
import asyncio
import hashlib
import os
import time
from typing import Literal
from pydantic import BaseModel
from services.workspace_preferences import preferences, save_preferences
import re
import shutil
import stat
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.file_response import DisconnectAwareFileResponse
from config import settings
from db.database import get_db
from db.models import Project, ProjectAsset, Video, VideoStatus
from services.export_presets import get_export_preset
from services.native_semantic_compositor import remove_unused_render_checkpoint_file
from services.render_jobs import get_active_render_job, get_latest_render_job

router = APIRouter(prefix="/storage", tags=["Storage"])
GIB = 1024**3
_BUSY = {VideoStatus.PROCESSING, VideoStatus.TRANSCRIBING, VideoStatus.ANALYZING,
         VideoStatus.PLANNING, VideoStatus.RENDERING}
_cache_lock = asyncio.Lock()


class Options(BaseModel):
    cleanup: Literal["review", "conservative", "aggressive"]
    cache_limit_gb: Literal[1, 2, 4, 8, 16]
    simultaneous_exports: Literal[1, 2] = 1


@router.get("/preferences")
async def get_options():
    return preferences()


@router.put("/preferences")
async def set_options(options: Options):
    return await asyncio.to_thread(save_preferences, options.model_dump())


def _rate(value, default):
    match = re.search(r"(\d+(?:\.\d+)?)\s*([mk])", str(value).lower())
    return float(match[1]) * (1000000 if match[2] == 'm' else 1000) if match else default


def budget(duration: float, preset: dict, *, source_seconds=None):
    audio = _rate(preset.get("audio_bitrate"), 192000)
    video = _rate(preset.get("video_bitrate"), 6000000) if preset.get("video_codec") else 0
    seconds = max(0, float(duration or 0))
    output = int(seconds * (video + audio) * 1.08 / 8)
    # Encoded scenes, assembled video, decoded 48k stereo PCM and mux overhead.
    temporary = int(2 * output + (seconds + max(seconds, float(source_seconds or 0))) * 192000 + 128 * 1024**2)
    free = shutil.disk_usage(settings.VIDEO_STORAGE_PATH).free
    reserve = 2 * GIB
    return dict(free_bytes=free, temporary_bytes=temporary, output_bytes=output,
                reserve_bytes=reserve, ready=free >= temporary + output + reserve)


@router.get("/export/{video_id}")
async def export_budget(video_id: uuid.UUID, preset_id: str | None = None,
                        duration_seconds: float | None = Query(default=None, gt=0, allow_inf_nan=False),
                        db: AsyncSession = Depends(get_db)):
    video = await db.get(Video, video_id)
    if not video:
        raise HTTPException(404, "Video not found")
    try:
        preset = get_export_preset(preset_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return budget(duration_seconds or video.duration_seconds, preset, source_seconds=video.duration_seconds)


@router.get("/range/{video_id}")
async def range_download(video_id: uuid.UUID):
    path = Path(settings.VIDEO_STORAGE_PATH) / f"{video_id}_sample.mp4"
    job = get_latest_render_job(str(video_id)) or {}
    if job.get("status") != "completed" or not (job.get("result") or {}).get("range_output"):
        raise HTTPException(404, "This sample is no longer current.")
    if not path.is_file() or path.is_symlink():
        raise HTTPException(404, "Finish a sample export first.")
    return DisconnectAwareFileResponse(str(path), filename="Aivora-sample.mp4", media_type="video/mp4")


def _managed(path: Path) -> bool:
    root = Path(settings.APP_STORAGE_ROOT).absolute()
    if not path.is_absolute() or not path.is_relative_to(root) or ".." in path.parts:
        return False
    for item in (path, *path.parents):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 1024:
            return False
        if item == root:
            return True
    return False


def _temporary_cache_files(videos):
    root = Path(settings.TEMP_PATH).absolute()
    try:
        if not _managed(root):
            return
    except OSError:
        return
    project_by_video = {str(video_id): str(project_id) for video_id, project_id in videos}
    project_by_checkpoint = {}
    for video_id, project_id in project_by_video.items():
        for suffix in ("full", "sample"):
            work_dir = root / f"clips_{video_id}_{suffix}" / "native_semantic"
            key = hashlib.sha256(os.path.normcase(str(work_dir)).encode("utf-8")).hexdigest()[:16]
            project_by_checkpoint[key] = project_id

    # Unreferenced attempt audio uses a per-attempt UUID. Allow a grace period
    # for a process that has started creating the file but has yet to report it.
    cutoff = time.time() - 24 * 60 * 60
    try:
        for item in root.iterdir():
            match = re.fullmatch(r"([0-9a-f-]{36})_[0-9a-f]{32}_audio\.wav", item.name)
            if match and match[1] in project_by_video:
                try:
                    if item.lstat().st_mtime < cutoff:
                        yield item, project_by_video[match[1]], False
                except OSError:
                    continue
    except OSError:
        return

    checkpoint_root = root / ".render-checkpoints"
    try:
        if not _managed(checkpoint_root):
            return
        for folder in checkpoint_root.iterdir():
            match = re.fullmatch(r"([0-9a-f]{16})-[0-9a-f]{64}", folder.name)
            if not match or not _managed(folder):
                continue
            for item in folder.iterdir():
                if re.fullmatch(r"(?:scene_[0-9]{4,}|assembled)\.mp4", item.name):
                    yield item, project_by_checkpoint.get(match[1]), True
    except OSError:
        return


def _inventory(projects, assets, protected, busy, clear, videos=()):
    rows = {str(pid): dict(id=str(pid), title=title, media_bytes=0, cache_bytes=0)
            for pid, title in projects}
    total = eligible = cleared = 0

    def consider(item, project_id, checkpoint=False):
        nonlocal total, eligible, cleared
        try:
            if item in protected or not _managed(item):
                return
            info = item.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                return
            if not busy and clear:
                if checkpoint:
                    removed = remove_unused_render_checkpoint_file(item)
                else:
                    item.unlink()
                    removed = True
                if removed:
                    cleared += info.st_size
                    return
            total += info.st_size
            if project_id in rows:
                rows[project_id]["cache_bytes"] += info.st_size
            if not busy:
                eligible += info.st_size
        except OSError:
            return

    seen = set()
    for pid, name, size in assets:
        project_id = str(pid)
        if project_id not in rows:
            continue
        rows[project_id]["media_bytes"] += int(size or 0)
        if not name:
            continue
        folder = Path(name).parent / ".aive-proxies"
        try:
            if folder in seen or not _managed(folder):
                continue
            seen.add(folder)
            for item in folder.iterdir():
                if re.fullmatch(r"[0-9a-f]{20}(?:\.partial)?\.mp4", item.name):
                    consider(item, project_id)
        except OSError:
            continue
    for item, project_id, checkpoint in _temporary_cache_files(videos):
        consider(item, project_id, checkpoint)

    return dict(cache_bytes=total, removable_bytes=eligible, cleared_bytes=cleared,
                free_bytes=shutil.disk_usage(settings.VIDEO_STORAGE_PATH).free,
                busy=busy, projects=list(rows.values()))


async def _cache(db, clear):
    async with _cache_lock:
        projects = (await db.execute(select(Project.id, Project.title))).all()
        assets = (await db.execute(select(ProjectAsset.project_id, ProjectAsset.file_path,
                                          ProjectAsset.file_size_bytes))).all()
        videos = (await db.execute(select(Video.id, Video.project_id, Video.status, Video.file_path,
                                           Video.processed_video_path, Video.audio_path))).all()
        protected = {Path(p).absolute() for _, p, _ in assets if p}
        protected.update(Path(p).absolute() for _, _, _, source, output, audio in videos
                         for p in (source, output, audio) if p)
        busy = any(status in _BUSY or get_active_render_job(str(vid)) for vid, _, status, _, _, _ in videos)
        return await asyncio.to_thread(
            _inventory, projects, assets, protected, busy, clear,
            [(vid, project_id) for vid, project_id, _, _, _, _ in videos],
        )


@router.get("/cache")
async def cache(db: AsyncSession = Depends(get_db)):
    return await _cache(db, False)


@router.post("/cache/cleanup")
async def cleanup(db: AsyncSession = Depends(get_db)):
    return await _cache(db, True)
