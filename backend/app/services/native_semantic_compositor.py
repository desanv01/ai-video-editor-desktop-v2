"""Fast native semantic lecture compositor.

This is the production path for full-length lecture exports.  It consumes the
same semantic render plan used by preview/Revideo, but renders with FFmpeg
filters instead of browser frame rendering.
"""

from __future__ import annotations

import asyncio
from collections import deque
import hashlib
import json
import logging
import os
import re
import shutil
import time
from threading import Lock
from pathlib import Path
from typing import Any, Callable

from config import settings
from services.ffmpeg import FFmpegService
from services.tooling import ffmpeg_binary
from services.workspace_preferences import preferences


ProgressCallback = Callable[[float, str], None]
CancelCheck = Callable[[], None]
PhaseCallback = Callable[[str], None]
_proxy_locks: dict[str, asyncio.Lock] = {}
_checkpoint_lock = Lock()
_active_checkpoints: set[Path] = set()
logger = logging.getLogger(__name__)


@FFmpegService.verified_video_encoder()
async def prewarm_render_proxy(
    source_video_path: str,
    *,
    output_width: int = 1920,
    output_height: int = 1080,
    fps: int = 30,
) -> str:
    """Create the reusable editing proxy before the teacher starts export."""
    return await _ensure_render_proxy(
        source_video_path=source_video_path,
        output_width=output_width,
        output_height=output_height,
        fps=fps,
        progress_callback=None,
        cancel_check=None,
    )


@FFmpegService.verified_video_encoder()
async def render_semantic_plan_with_ffmpeg(
    *,
    render_plan: dict[str, Any],
    source_video_path: str,
    output_path: str,
    work_dir: str,
    scene_source_bindings: dict[str, dict[str, Any]] | None = None,
    output_width: int = 1920,
    output_height: int = 1080,
    fps: int = 30,
    video_bitrate: str | None = None,
    audio_bitrate: str | None = "256k",
    progress_callback: ProgressCallback | None = None,
    cancel_check: CancelCheck | None = None,
    phase_callback: PhaseCallback | None = None,
    checkpoint_root: str | None = None,
) -> str:
    """Render semantic scenes with bounded memory, then stream-copy assemble them.

    A single graph that splits a long source once per scene causes FFmpeg to
    buffer future branches while concat consumes the first branch.  Full
    lectures can therefore retain gigabytes of decoded frames.  Rendering one
    scene at a time keeps memory proportional to one scene while preserving the
    exact same semantic timeline.
    """
    scenes = _valid_scenes(render_plan)
    if not scenes:
        raise ValueError("Semantic render plan has no renderable scenes")
    if not os.path.isfile(source_video_path):
        raise FileNotFoundError(f"Source video not found: {source_video_path}")

    os.makedirs(work_dir, exist_ok=True)
    # Export seeks directly in the original; normalizing a full lecture first
    # adds another decode/encode pass and can change the source time base.
    for scene in scenes:
        binding = (scene_source_bindings or {}).get(str(scene.get("id")))
        if binding:
            scene["native_sources"] = binding
    if phase_callback:
        phase_callback("preparing_render_assets")
    slide_paths = await asyncio.to_thread(
        _render_slide_images, render_plan, scenes, work_dir, output_width, output_height,
    )
    scenes, slide_paths = _merge_contiguous_scenes(scenes, slide_paths)
    total_duration = sum(float(scene["duration_seconds"]) for scene in scenes)
    checkpoint = None
    if checkpoint_root:
        checkpoint = await asyncio.to_thread(
            _open_render_checkpoint, checkpoint_root, work_dir, scenes, slide_paths,
            source_video_path, output_width, output_height, fps, video_bitrate,
        )
    if progress_callback:
        progress_callback(0.0, f"Preparing {len(scenes)} bounded render scenes")
    rendered = False
    try:
        await _render_bounded_scene_sequence(
            source_video_path=source_video_path,
            output_path=output_path,
            work_dir=work_dir,
            scenes=scenes,
            slide_paths=slide_paths,
            output_width=output_width,
            output_height=output_height,
            fps=fps,
            video_bitrate=video_bitrate,
            audio_bitrate=audio_bitrate,
            total_duration=total_duration,
            progress_callback=progress_callback,
            cancel_check=cancel_check,
            phase_callback=phase_callback,
            checkpoint=checkpoint,
        )
        if not os.path.isfile(output_path) or os.path.getsize(output_path) <= 0:
            raise RuntimeError("Native semantic compositor did not produce an output file")
        rendered = True
    finally:
        if checkpoint:
            await asyncio.to_thread(_release_render_checkpoint, checkpoint, rendered)
    if progress_callback:
        progress_callback(1.0, "Native FFmpeg semantic composition complete")
    return output_path


async def _render_bounded_scene_sequence(
    *,
    source_video_path: str,
    output_path: str,
    work_dir: str,
    scenes: list[dict[str, Any]],
    slide_paths: list[str],
    output_width: int,
    output_height: int,
    fps: int,
    video_bitrate: str | None,
    audio_bitrate: str | None,
    total_duration: float,
    progress_callback: ProgressCallback | None,
    cancel_check: CancelCheck | None,
    phase_callback: PhaseCallback | None = None,
    checkpoint: Path | None = None,
) -> None:
    scene_dir = os.path.join(work_dir, "bounded_scenes")
    os.makedirs(scene_dir, exist_ok=True)
    scene_outputs: list[str] = []
    assembled_checkpoint = checkpoint / "assembled.mp4" if checkpoint else None
    has_assembled_video = bool(assembled_checkpoint and assembled_checkpoint.is_file())
    completed_duration = 0.0
    completed_frames = 0
    use_cpu_encoder = False
    fps = int(fps or 30)
    total = max(0.1, float(total_duration or 0.1))

    try:
        if phase_callback:
            phase_callback("composing_video")
        scene_inputs = () if has_assembled_video else zip(scenes, slide_paths)
        for index, (scene, slide_path) in enumerate(scene_inputs):
            if cancel_check:
                cancel_check()
            scene_filename = f"scene_{index:04d}.mp4"
            scene_output = os.path.join(scene_dir, scene_filename)
            saved_scene = checkpoint / scene_filename if checkpoint else None
            scene_outputs.append(str(saved_scene) if saved_scene else scene_output)
            duration = float(scene["duration_seconds"])
            # Quantize cumulative time, so each join reuses any rounding
            # error rather than adding up to a frame for every scene.
            next_frame = max(completed_frames + 1, round((completed_duration + duration) * fps))
            if saved_scene and saved_scene.is_file() and saved_scene.stat().st_size > 1024:
                completed_duration += duration
                completed_frames = next_frame
                if progress_callback:
                    progress_callback(0.88 * completed_duration / total, f"Reusing verified scene {index + 1}/{len(scenes)}")
                continue
            command = _build_bounded_scene_command(
                source_video_path=source_video_path,
                slide_path=slide_path,
                output_path=scene_output,
                scene=scene,
                output_width=output_width,
                output_height=output_height,
                fps=fps,
                frame_count=next_frame - completed_frames,
                video_bitrate=video_bitrate,
                audio_bitrate=audio_bitrate,
                previous_scene_path=scene_outputs[index - 1] if index > 0 else None,
                previous_scene_duration=(
                    float(scenes[index - 1]["duration_seconds"])
                    if index > 0
                    else None
                ),
            )

            if use_cpu_encoder and FFmpegService._command_uses_hardware_encoder(command):
                command = FFmpegService._cpu_fallback_command(command)

            def scene_progress(value: float, _message: str, *, scene_index: int = index) -> None:
                rendered = min(duration, max(0.0, value) * duration)
                aggregate = 0.88 * (completed_duration + rendered) / total
                if progress_callback:
                    progress_callback(
                        aggregate,
                        ("Retrying scene with CPU encoding. " if _message.startswith("Retrying") else "")
                        + f"Composing scene {scene_index + 1}/{len(scenes)} "
                        f"({completed_duration + rendered:.1f}s of {total:.1f}s)",
                    )

            fell_back = await _run_ffmpeg_with_progress(
                command,
                total_duration=duration,
                progress_callback=scene_progress,
                cancel_check=cancel_check,
            )
            use_cpu_encoder = use_cpu_encoder or fell_back
            if os.path.getsize(scene_output) <= 1024:
                raise RuntimeError(f"Native renderer produced an empty intermediate for scene {index + 1}")
            if saved_scene:
                os.replace(scene_output, saved_scene)
            completed_duration += duration
            completed_frames = next_frame

        if phase_callback:
            phase_callback("assembling_video")
        assembled_audio_path = os.path.join(scene_dir, "assembled_audio.m4a")
        if has_assembled_video:
            assembled_video_path = str(assembled_checkpoint)
            if progress_callback:
                progress_callback(0.88, "Reusing verified assembled video")
        else:
            if progress_callback:
                progress_callback(0.88, "Assembling rendered scenes")
            concat_path = os.path.join(scene_dir, "concat.txt")
            assembled_video_path = os.path.join(scene_dir, "assembled_video.mp4")
            with open(concat_path, "w", encoding="utf-8") as handle:
                for scene_output in scene_outputs:
                    handle.write(f"file '{FFmpegService._concat_file_path(scene_output)}'\n")
            concat_command = [
                ffmpeg_binary(), "-hide_banner", "-nostdin", "-y",
                "-f", "concat", "-safe", "0", "-i", concat_path,
                "-map", "0:v:0", "-c", "copy", "-an", assembled_video_path,
            ]
            await FFmpegService._run_process(
                concat_command,
                error_prefix="Bounded semantic scene assembly failed",
                stderr_limit=2400,
                cancel_check=cancel_check,
            )
            metadata = await FFmpegService.get_video_metadata(assembled_video_path)
            if not metadata["has_video"] or metadata["video_frame_count"] != completed_frames:
                if checkpoint:
                    await asyncio.to_thread(shutil.rmtree, checkpoint, ignore_errors=True)
                raise RuntimeError(
                    f"Assembled scene video contains {metadata['video_frame_count']} of {completed_frames} expected frames"
                )
            if assembled_checkpoint:
                os.replace(assembled_video_path, assembled_checkpoint)
                assembled_video_path = str(assembled_checkpoint)
                for scene_output in scene_outputs:
                    os.unlink(scene_output)
        for attempt in range(2):
            if phase_callback:
                phase_callback("assembling_audio" if attempt == 0 else "retrying_audio")
            if progress_callback:
                progress_callback(
                    0.90,
                    "Assembling cleaned lecture audio" if attempt == 0 else
                    "Retrying audio assembly with completed video preserved",
                )
            try:
                await _assemble_cleaned_audio(
                    source_video_path=source_video_path,
                    output_path=assembled_audio_path,
                    work_dir=scene_dir,
                    scenes=scenes,
                    audio_bitrate=audio_bitrate,
                    progress_callback=progress_callback,
                    cancel_check=cancel_check,
                )
                break
            except RuntimeError:
                if cancel_check:
                    cancel_check()
                if attempt:
                    raise
        if phase_callback:
            phase_callback("muxing")
        if progress_callback:
            progress_callback(0.98, "Muxing final video and audio")
        mux_command = [
            ffmpeg_binary(), "-hide_banner", "-nostdin", "-y",
            "-i", assembled_video_path, "-i", assembled_audio_path,
            "-map", "0:v:0", "-map", "1:a:0", "-c", "copy",
            "-movflags", "+faststart", output_path,
        ]
        await FFmpegService._run_process(
            mux_command,
            error_prefix="Final semantic video/audio mux failed",
            stderr_limit=2400,
            cancel_check=cancel_check,
        )
    finally:
        # Retain only completed intermediates in the dedicated checkpoint cache.
        shutil.rmtree(scene_dir, ignore_errors=True)


def _open_render_checkpoint(
    root: str, work_dir: str, scenes: list[dict[str, Any]], slide_paths: list[str],
    source_video_path: str, width: int, height: int, fps: int, bitrate: str | None,
) -> Path | None:
    root_path = Path(root).resolve()
    source_paths = {source_video_path}
    for scene in scenes:
        if _effective_layout(scene) != "full_screen_source":
            camera = (scene.get("native_sources") or {}).get("camera") or {}
            source_paths.add(str(camera.get("file_path") or source_video_path))
        screen = (scene.get("native_sources") or {}).get("screen") or {}
        if screen.get("file_path"):
            source_paths.add(str(screen["file_path"]))
    inputs = []
    for source in sorted(source_paths):
        path = Path(source).resolve()
        stat = path.stat()
        inputs.append((str(path), stat.st_size, stat.st_mtime_ns))
    slide_hashes = {"": ""}
    for source in set(slide_paths) - {""}:
        with open(source, "rb") as handle:
            slide_hashes[source] = hashlib.file_digest(handle, "sha256").hexdigest()
    fingerprint = hashlib.sha256(json.dumps(
        [
            "group2d-ffmpeg-v1", width, height, fps, bitrate, scenes, inputs,
            [slide_hashes[path] for path in slide_paths],
            FFmpegService._preferred_h264_encoder(),
        ],
        sort_keys=True, ensure_ascii=False,
    ).encode("utf-8")).hexdigest()
    project_key = hashlib.sha256(os.path.normcase(os.path.abspath(work_dir)).encode("utf-8")).hexdigest()[:16]
    checkpoint = root_path / f"{project_key}-{fingerprint}"
    with _checkpoint_lock:
        if checkpoint in _active_checkpoints:
            return None
        checkpoint.mkdir(parents=True, exist_ok=True)
        os.utime(checkpoint)
        _active_checkpoints.add(checkpoint)
    return checkpoint


def _release_render_checkpoint(checkpoint: Path, completed: bool) -> None:
    with _checkpoint_lock:
        _active_checkpoints.discard(checkpoint)
        if completed:
            shutil.rmtree(checkpoint, ignore_errors=True)
        elif checkpoint.is_dir():
            # A job may spend hours using only the first open timestamp.
            os.utime(checkpoint)
        try:
            _prune_render_checkpoints(checkpoint.parent)
        except OSError:
            logger.warning("Could not reclaim old render checkpoints in %s", checkpoint.parent, exc_info=True)


def remove_unused_render_checkpoint_file(path: Path) -> bool:
    with _checkpoint_lock:
        if path.parent.resolve() in _active_checkpoints:
            return False
        try:
            path.unlink()
        except OSError:
            return False
        try:
            path.parent.rmdir()
        except OSError:
            pass
        return True


def _prune_render_checkpoints(root: Path) -> None:
    # Called under the checkpoint lock so another running export's media
    # stays available even when more than one export is allowed.
    cutoff = time.time() - 48 * 60 * 60
    retained_bytes = 0
    budget = int(preferences()["cache_limit_gb"]) * 1024**3
    candidates = [
        path for path in root.iterdir()
        if path not in _active_checkpoints and not path.is_symlink() and path.is_dir()
        and re.fullmatch(r"[a-f0-9]{16}-[a-f0-9]{64}", path.name)
    ]
    for candidate in sorted(candidates, key=lambda path: path.stat().st_mtime, reverse=True):
        size = sum(file.stat().st_size for file in candidate.iterdir() if file.is_file())
        if candidate.stat().st_mtime < cutoff or retained_bytes + size > budget:
            shutil.rmtree(candidate, ignore_errors=True)
        else:
            retained_bytes += size


async def _ensure_render_proxy(
    *,
    source_video_path: str,
    output_width: int,
    output_height: int,
    fps: int,
    progress_callback: ProgressCallback | None,
    cancel_check: CancelCheck | None,
) -> str:
    """Normalize large camera sources once and reuse the editing proxy."""
    if cancel_check:
        cancel_check()
    if os.path.getsize(source_video_path) < 512 * 1024 * 1024:
        return source_video_path
    stat = os.stat(source_video_path)
    identity = f"{os.path.abspath(source_video_path)}:{stat.st_size}:{stat.st_mtime_ns}:{output_width}x{output_height}:{fps}"
    digest = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:20]
    proxy_dir = os.path.join(os.path.dirname(source_video_path), ".aive-proxies")
    os.makedirs(proxy_dir, exist_ok=True)
    proxy_path = os.path.join(proxy_dir, f"{digest}.mp4")
    lock = _proxy_locks.setdefault(proxy_path, asyncio.Lock())
    async with lock:
        if cancel_check:
            cancel_check()
        if os.path.isfile(proxy_path) and os.path.getsize(proxy_path) > 1024 * 1024:
            if progress_callback:
                progress_callback(0.0, "Using cached 1080p editing proxy")
            if cancel_check:
                cancel_check()
            return proxy_path

        temp_path = f"{proxy_path}.partial.mp4"
        task_cancelled = False
        callback_error: BaseException | None = None

        def process_cancel_check() -> None:
            nonlocal callback_error
            if task_cancelled:
                raise RuntimeError("Editing proxy generation cancelled")
            if cancel_check:
                try:
                    cancel_check()
                except BaseException as exc:
                    # The process runner kills/drains on Exception, including
                    # cancellation callbacks that otherwise raise BaseException.
                    callback_error = exc
                    raise RuntimeError("Editing proxy generation cancelled") from exc

        try:
            if progress_callback:
                progress_callback(0.0, "Waiting for reusable 1080p editing proxy")
            command = [
                ffmpeg_binary(), "-hide_banner", "-nostdin", "-y", "-i", source_video_path,
                "-map", "0:v:0", "-map", "0:a:0?",
                "-vf", (
                    f"scale={output_width}:{output_height}:force_original_aspect_ratio=decrease,"
                    f"pad={output_width}:{output_height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={int(fps or 30)}"
                ),
                *FFmpegService._video_encoder_args("10M", "fast"),
                "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
                "-movflags", "+faststart", temp_path,
            ]
            if cancel_check:
                cancel_check()
            async def generate_proxy() -> None:
                from config import settings

                current_command = command
                for attempt in range(2):
                    process_cancel_check()
                    error_prefix = (
                        "Editing proxy generation failed" if attempt == 0 else
                        "Editing proxy generation failed after hardware fallback"
                    )
                    _, stderr, returncode = await FFmpegService._run_process(
                        current_command,
                        error_prefix=error_prefix,
                        stderr_limit=1800,
                        cancel_check=process_cancel_check,
                        allow_failure=True,
                    )
                    process_cancel_check()
                    if returncode == 0:
                        return
                    if (attempt == 0
                            and FFmpegService._command_uses_hardware_encoder(command)
                            and bool(getattr(settings, "FFMPEG_HARDWARE_FALLBACK_TO_CPU", True))):
                        current_command = FFmpegService._cpu_fallback_command(command)
                        continue
                    message = FFmpegService._stderr_message(stderr, 1800)
                    raise RuntimeError(f"{error_prefix}: {message}")

            process_task = asyncio.create_task(generate_proxy())
            try:
                await asyncio.shield(process_task)
            except asyncio.CancelledError:
                # Keep this operation's process owner alive until its existing
                # cooperative cancellation path has killed/drained the child.
                task_cancelled = True
                while not process_task.done():
                    try:
                        await asyncio.shield(process_task)
                    except asyncio.CancelledError:
                        continue
                    except Exception:
                        break
                if not process_task.cancelled():
                    process_task.exception()
                raise
            except Exception:
                if callback_error is not None:
                    raise callback_error
                raise
            if cancel_check:
                cancel_check()
            os.replace(temp_path, proxy_path)
            return proxy_path
        finally:
            # Only this locked operation's partial is disposable; a completed
            # proxy is replaced atomically on success and retained on failure.
            try:
                os.remove(temp_path)
            except FileNotFoundError:
                pass


def _valid_scenes(render_plan: dict[str, Any]) -> list[dict[str, Any]]:
    scenes: list[dict[str, Any]] = []
    for item in render_plan.get("scenes") or []:
        if not isinstance(item, dict):
            continue
        duration = _float(item.get("duration_seconds"))
        if duration <= 0:
            duration = max(0.0, _float(item.get("end_time")) - _float(item.get("start_time")))
        if duration <= 0:
            continue
        scene = dict(item)
        scene["duration_seconds"] = max(0.001, round(duration, 3))
        scene["source_start_time"] = round(max(0.0, _float(scene.get("source_start_time"))), 3)
        scenes.append(scene)
    return scenes


def _effective_layout(scene: dict[str, Any]) -> str:
    if scene.get("source_layout") == "original_video":
        return "full_camera_source"
    camera = (scene.get("native_sources") or {}).get("camera") or {}
    if not camera.get("enabled", True):
        return "full_screen_source"
    return str(scene.get("layout") or "picture_in_picture")


def _merge_contiguous_scenes(
    scenes: list[dict[str, Any]], slide_paths: list[str],
) -> tuple[list[dict[str, Any]], list[str]]:
    merged: list[dict[str, Any]] = []
    paths: list[str] = []
    for index, (scene, slide_path) in enumerate(zip(scenes, slide_paths)):
        if merged:
            last = merged[-1]
            layout = _effective_layout(last)
            incoming = str((scene.get("transition") or {}).get("type") or "cut").lower()
            following = scenes[index + 1] if index + 1 < len(scenes) else {}
            outgoing = str((following.get("transition") or {}).get("type") or "cut").lower()
            if (
                layout == _effective_layout(scene)
                and (layout == "full_camera_source" or slide_path == paths[-1])
                and (last.get("native_sources") or {}).get("screen") == (scene.get("native_sources") or {}).get("screen")
                and (layout == "full_screen_source" or (
                    last.get("native_sources") == scene.get("native_sources")
                    and last.get("camera") == scene.get("camera")
                ))
                and incoming in {"cut", "none", ""}
                # A following transition is capped by the original scene length.
                and outgoing in {"cut", "none", ""}
                and round(last["source_start_time"] + last["duration_seconds"], 3)
                    == scene["source_start_time"]
            ):
                last["duration_seconds"] = round(last["duration_seconds"] + scene["duration_seconds"], 3)
                continue
        merged.append(dict(scene))
        paths.append(slide_path)
    return merged, paths


def _render_slide_images(
    render_plan: dict[str, Any],
    scenes: list[dict[str, Any]],
    work_dir: str,
    width: int,
    height: int,
) -> list[str]:
    slides = {
        str(slide.get("id") or ""): slide
        for slide in render_plan.get("slides") or []
        if isinstance(slide, dict)
    }
    paths: list[str] = []
    generated: dict[str, str] = {}
    for index, scene in enumerate(scenes):
        if _effective_layout(scene) == "full_camera_source" or (scene.get("native_sources") or {}).get("screen"):
            paths.append("")
            continue
        slide = slides.get(str(scene.get("slide_id") or "")) or {}
        exact_path = str(slide.get("image_path") or "")
        if exact_path and os.path.isfile(exact_path):
            paths.append(exact_path)
            continue
        slide_key = str(slide.get("id") or scene.get("slide_id") or f"scene-{index}")
        image_path = generated.get(slide_key) or os.path.join(work_dir, f"semantic_slide_{len(generated):04d}.png")
        if slide_key not in generated:
            _draw_slide_card(
                image_path=image_path,
                title=str(slide.get("title") or scene.get("topic_label") or "Lecture section"),
                body=str(slide.get("body") or scene.get("caption_text") or ""),
                bullets=[str(item) for item in (slide.get("bullets") or []) if str(item).strip()],
                source=str(slide.get("source_filename") or ""),
                width=width,
                height=height,
            )
            generated[slide_key] = image_path
        paths.append(image_path)
    return paths


def _draw_slide_card(
    *,
    image_path: str,
    title: str,
    body: str,
    bullets: list[str],
    source: str,
    width: int,
    height: int,
) -> None:
    import fitz

    doc = fitz.open()
    page = doc.new_page(width=width, height=height)
    page.draw_rect(fitz.Rect(0, 0, width, height), color=(0.965, 0.976, 0.992), fill=(0.965, 0.976, 0.992))
    page.draw_rect(fitz.Rect(0, 0, width, height * 0.055), color=(0.11, 0.16, 0.28), fill=(0.11, 0.16, 0.28))

    if source:
        page.insert_textbox(
            fitz.Rect(width * 0.06, height * 0.075, width * 0.84, height * 0.12),
            _clip_text(source, 68),
            fontsize=24,
            fontname="helv",
            color=(0.14, 0.38, 0.92),
        )

    page.insert_textbox(
        fitz.Rect(width * 0.06, height * 0.15, width * 0.88, height * 0.34),
        _wrap_text(_clip_text(title, 96), 26),
        fontsize=58,
        fontname="helv",
        color=(0.05, 0.09, 0.16),
    )

    if body:
        page.insert_textbox(
            fitz.Rect(width * 0.06, height * 0.37, width * 0.82, height * 0.57),
            _wrap_text(_clip_text(body, 260), 52),
            fontsize=31,
            fontname="helv",
            color=(0.19, 0.27, 0.38),
        )

    y = height * 0.62
    for bullet in (bullets or [])[:4]:
        page.draw_rect(
            fitz.Rect(width * 0.07, y - 14, width * 0.84, y + 54),
            color=(0.80, 0.84, 0.91),
            fill=(1, 1, 1),
        )
        page.insert_textbox(
            fitz.Rect(width * 0.09, y, width * 0.81, y + 48),
            _wrap_text(_clip_text(bullet, 120), 58),
            fontsize=26,
            fontname="helv",
            color=(0.10, 0.15, 0.24),
        )
        y += 82

    pixmap = page.get_pixmap(alpha=False)
    pixmap.save(image_path)
    doc.close()


def _build_bounded_scene_command(
    *,
    source_video_path: str,
    slide_path: str,
    output_path: str,
    scene: dict[str, Any],
    output_width: int,
    output_height: int,
    fps: int,
    video_bitrate: str | None,
    audio_bitrate: str | None,
    previous_scene_path: str | None = None,
    previous_scene_duration: float | None = None,
    frame_count: int | None = None,
) -> list[str]:
    fps = int(fps or 30)
    duration = float(scene["duration_seconds"])
    frame_count = frame_count or max(1, round(duration * fps))
    source_start = float(scene.get("source_start_time") or 0.0)
    layout = _effective_layout(scene)
    sources = scene.get("native_sources") or {}
    camera = sources.get("camera") or {}
    camera_path = str(camera.get("file_path") or source_video_path)
    camera_start = round(max(0.0, source_start - _float(camera.get("sync_offset_seconds"))), 3)
    screen = sources.get("screen") or {}
    screen_path = screen.get("file_path")
    screen_start = round(max(0.0, source_start - _float(screen.get("sync_offset_seconds"))), 3)
    cmd = [ffmpeg_binary(), "-hide_banner", "-nostdin", "-y"]
    input_count = 0
    if layout != "full_screen_source":
        cmd.extend(["-ss", f"{camera_start:.3f}", "-t", f"{duration:.3f}", "-i", camera_path])
        input_count += 1
    image_input = input_count
    if layout != "full_camera_source":
        if screen_path:
            cmd.extend(["-ss", f"{screen_start:.3f}", "-t", f"{duration:.3f}", "-i", str(screen_path)])
        else:
            cmd.extend(["-framerate", str(fps), "-i", slide_path])
        input_count += 1
    transition = scene.get("transition") if isinstance(scene.get("transition"), dict) else {}
    transition_type = str(transition.get("type") or "cut").lower()
    transition_duration = min(
        max(0.0, _float(transition.get("duration_seconds"))),
        duration / 2,
        max(0.0, float(previous_scene_duration or 0.0)) / 2,
    )
    use_transition = bool(
        previous_scene_path
        and os.path.isfile(previous_scene_path)
        and transition_type not in {"", "cut", "none"}
        and transition_duration >= 0.05
    )
    if use_transition:
        cmd.extend([
            "-sseof", f"-{transition_duration:.3f}",
            "-i", str(previous_scene_path),
        ])
    filter_parts = _scene_filter_parts(
        image_input=image_input,
        static_screen=not screen_path,
        camera_source="0:v",
        scene_index=0,
        duration=duration,
        layout=layout,
        camera_settings=scene.get("camera") if isinstance(scene.get("camera"), dict) else {},
        output_width=output_width,
        output_height=output_height,
        fps=fps,
        output_label="current" if use_transition else "composed",
    )
    if use_transition:
        xfade_name = FFmpegService._xfade_transition_name(transition_type)
        filter_parts.extend([
            f"[{input_count}:v]trim=duration={transition_duration:.3f},setpts=PTS-STARTPTS,"
            f"fps={int(fps or 30)},format=yuv420p[previous]",
            f"[previous][current]xfade=transition={xfade_name}:"
            f"duration={transition_duration:.3f}:offset=0,format=yuv420p[composed]",
        ])
    filter_parts.append(
        f"[composed]tpad=stop_mode=clone:stop_duration=0.1,"
        f"trim=end_frame={frame_count},setpts=N/({fps}*TB)[v]"
    )
    cmd.extend([
        "-filter_complex_threads", "2",
        "-filter_complex",
        ";".join(filter_parts),
        "-map",
        "[v]",
        "-an",
        *FFmpegService._video_encoder_args(video_bitrate, "veryfast"),
        "-threads", "4",
        "-filter_threads", "2",
        "-r",
        str(int(fps or 30)),
        "-pix_fmt",
        "yuv420p",
        "-frames:v", str(frame_count),
        "-movie_timescale", "240000",
        "-progress",
        "pipe:2",
        output_path,
    ])
    return cmd


_AUDIO_SAMPLE_RATE = 48_000
_AUDIO_FRAME_BYTES = 4  # stereo signed 16-bit PCM
_PCM_FORMAT_ARGS = ["-f", "s16le", "-ar", str(_AUDIO_SAMPLE_RATE), "-ac", "2"]


async def _assemble_cleaned_audio(
    *,
    source_video_path: str,
    output_path: str,
    work_dir: str,
    scenes: list[dict[str, Any]],
    audio_bitrate: str | None,
    progress_callback: ProgressCallback | None,
    cancel_check: CancelCheck | None,
) -> None:
    source_pcm_path = os.path.join(work_dir, "master.pcm")
    edited_pcm_path = os.path.join(work_dir, "edited.pcm")
    metadata = await FFmpegService.get_video_metadata(source_video_path)
    source_start_sample = min(round(scene["source_start_time"] * _AUDIO_SAMPLE_RATE) for scene in scenes)
    # Seek to a whole second before the first selected sample. This keeps
    # seek/resample preroll bounded for samples taken late in long lectures.
    source_seek = max(0, source_start_sample // _AUDIO_SAMPLE_RATE - 1)
    source_end = max(scene["source_start_time"] + scene["duration_seconds"] for scene in scenes)
    source_window = max(0.001, source_end - source_seek)
    prefix = [ffmpeg_binary(), "-hide_banner", "-nostdin", "-y"]
    try:
        if metadata["has_audio"]:
            # Align the resampled audio clock to the original media clock,
            # including sources whose audio starts later than their video.
            await _run_ffmpeg_with_progress(
                prefix + [
                    "-ss", str(source_seek), "-i", source_video_path, "-map", "0:a:0", "-vn",
                    "-t", f"{source_window:.3f}",
                    "-af", f"aresample={_AUDIO_SAMPLE_RATE}:async=1:first_pts=0",
                    "-c:a", "pcm_s16le", *_PCM_FORMAT_ARGS,
                    "-progress", "pipe:2", source_pcm_path,
                ],
                total_duration=source_window,
                progress_callback=(
                    lambda value, _message: progress_callback(0.90 + 0.035 * value, "Decoding master audio")
                ) if progress_callback else None,
                cancel_check=cancel_check,
            )

        if progress_callback:
            progress_callback(0.935, "Joining cleaned audio ranges")
        # Each seek and length is an integer sample count. PCM joins have no
        # AAC priming, and each read is bounded regardless of lecture length.
        source = open(source_pcm_path, "rb") if metadata["has_audio"] else None
        zeros = bytes(512 * 1024)
        try:
            with open(edited_pcm_path, "wb") as edited:
                source_size = os.fstat(source.fileno()).st_size if source else 0
                for scene in scenes:
                    offset = (
                        round(scene["source_start_time"] * _AUDIO_SAMPLE_RATE)
                        - source_seek * _AUDIO_SAMPLE_RATE
                    ) * _AUDIO_FRAME_BYTES
                    remaining = round(scene["duration_seconds"] * _AUDIO_SAMPLE_RATE) * _AUDIO_FRAME_BYTES
                    available = min(remaining, max(0, source_size - offset))
                    if source and available:
                        source.seek(offset)
                    while remaining > 0:
                        if cancel_check:
                            cancel_check()
                        if source and available:
                            chunk = source.read(min(available, len(zeros)))
                            available = available - len(chunk) if chunk else 0
                            if not chunk:
                                continue
                        else:
                            chunk = zeros[:remaining]
                        edited.write(chunk)
                        remaining -= len(chunk)
                        await asyncio.sleep(0)
        finally:
            if source is not None:
                source.close()

        duration = sum(scene["duration_seconds"] for scene in scenes)
        await _run_ffmpeg_with_progress(
            prefix + [
                *_PCM_FORMAT_ARGS, "-i", edited_pcm_path, "-vn",
                "-c:a", "aac", "-b:a", FFmpegService._normalize_audio_bitrate(audio_bitrate),
                "-movflags", "+faststart", "-progress", "pipe:2", output_path,
            ],
            total_duration=duration,
            progress_callback=(
                lambda value, _message: progress_callback(0.94 + 0.035 * value, "Encoding cleaned lecture audio")
            ) if progress_callback else None,
            cancel_check=cancel_check,
        )
    finally:
        for path in (source_pcm_path, edited_pcm_path):
            try:
                os.remove(path)
            except FileNotFoundError:
                pass


def _scene_filter_parts(
    *,
    image_input: int,
    camera_source: str,
    static_screen: bool = True,
    scene_index: int,
    duration: float,
    layout: str,
    camera_settings: dict[str, Any],
    output_width: int,
    output_height: int,
    fps: int,
    output_label: str,
) -> list[str]:
    bg = f"bg{scene_index}"
    cam = f"cam{scene_index}"
    parts: list[str] = []

    if layout == "picture_in_picture" and camera_settings.get("inset_role") == "screen":
        shape = str(camera_settings.get("shape") or "rounded_rectangle")
        inset_width, inset_height = FFmpegService._pip_camera_dimensions(
            output_width, output_height, str(camera_settings.get("size") or "medium"), shape,
        )
        margin_percent = min(12.0, max(0.0, _float(camera_settings.get("margin_percent") or 4.0)))
        margin = _even(min(output_width, output_height) * margin_percent / 100.0)
        corner = str(camera_settings.get("corner") or "top_right")
        overlay_x = margin if corner.endswith("left") else output_width - inset_width - margin
        overlay_y = margin if corner.startswith("top") else output_height - inset_height - margin
        inset_filter = FFmpegService._pip_camera_filter(inset_width, inset_height, shape)
        return [
            f"[{camera_source}]scale={output_width}:{output_height}:force_original_aspect_ratio=decrease,"
            f"pad={output_width}:{output_height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p[{cam}]",
            f"[{image_input}:v]{inset_filter},fps={fps}[{bg}]",
            f"[{cam}][{bg}]overlay={overlay_x}:{overlay_y}:eof_action=repeat:format=auto,format=yuv420p[{output_label}]",
        ]

    if layout == "full_camera_source":
        parts.append(
            f"[{camera_source}]scale={output_width}:{output_height}:force_original_aspect_ratio=decrease,"
            f"pad={output_width}:{output_height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={int(fps or 30)},format=yuv420p[{output_label}]"
        )
        return parts

    screen_clock = (
        f"loop=loop=-1:size=1:start=0,setpts=N/({fps}*TB)" if static_screen else
        f"fps={fps},setpts=PTS-STARTPTS"
    )
    parts.append(
        f"[{image_input}:v]scale={output_width}:{output_height}:force_original_aspect_ratio=decrease,"
        f"pad={output_width}:{output_height}:(ow-iw)/2:(oh-ih)/2:color=0xf8fafc,"
        f"setsar=1,format=yuv420p,{screen_clock},trim=duration={duration:.3f}[{bg}]"
    )

    if layout == "full_screen_source":
        parts.append(f"[{bg}]null[{output_label}]")
        return parts

    if layout == "side_by_side":
        left_width = _even(output_width * 0.58)
        right_width = _even(output_width - left_width)
        parts.append(
            f"[{camera_source}]scale={right_width}:{output_height}:force_original_aspect_ratio=decrease,"
            f"pad={right_width}:{output_height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={int(fps or 30)},format=yuv420p[{cam}]"
        )
        parts.append(
            f"[{bg}]scale={left_width}:{output_height}:force_original_aspect_ratio=decrease,"
            f"pad={left_width}:{output_height}:(ow-iw)/2:(oh-ih)/2,setsar=1[left{scene_index}]"
        )
        parts.append(f"[left{scene_index}][{cam}]hstack=inputs=2[{output_label}]")
        return parts

    camera_shape = str(camera_settings.get("shape") or "rounded_rectangle")
    camera_width, camera_height = FFmpegService._pip_camera_dimensions(
        output_width,
        output_height,
        str(camera_settings.get("size") or "medium"),
        camera_shape,
    )
    margin_percent = min(12.0, max(0.0, _float(camera_settings.get("margin_percent") or 4.0)))
    margin = _even(min(output_width, output_height) * margin_percent / 100.0)
    corner = str(camera_settings.get("corner") or "top_right")
    overlay_x = margin if corner.endswith("left") else output_width - camera_width - margin
    overlay_y = margin if corner.startswith("top") else output_height - camera_height - margin
    parts.extend(_native_camera_inset(
        camera_source, cam, camera_width, camera_height, camera_shape, fps,
    ))
    parts.append(
        f"[{bg}][{cam}]overlay={overlay_x}:{overlay_y}:format=auto,"
        f"format=yuv420p[{output_label}]"
    )
    return parts


def _native_camera_inset(
    source: str, label: str, width: int, height: int, shape: str, fps: int,
) -> list[str]:
    shape = shape.lower()
    if shape == "circle":
        resize = f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}"
        radius = max(1, min(width, height) // 2)
        distance = "(X-W/2)*(X-W/2)+(Y-H/2)*(Y-H/2)"
    else:
        resize = (
            f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2"
        )
        radius = max(6, min(width, height) // 10)
        distance = f"pow(max(abs(X-W/2)-(W/2-{radius}),0),2)+pow(max(abs(Y-H/2)-(H/2-{radius}),0),2)"
    if shape not in {"circle", "rounded_rectangle"}:
        return [f"[{source}]{resize},setsar=1,fps={fps}[{label}]"]
    # The matte is constant. Evaluate its mask once and let framesync reuse
    # the grayscale frame, avoiding RGB pixel expressions on every camera frame.
    return [
        f"[{source}]{resize},setsar=1,fps={fps},format=yuv420p[{label}pixels]",
        f"color=c=black:s={width}x{height}:r={fps},format=gray,trim=end_frame=1,"
        f"geq=lum='if(lte({distance},{radius * radius}),255,0)'[{label}mask]",
        f"[{label}pixels][{label}mask]alphamerge=eof_action=repeat,format=yuva420p[{label}]",
    ]


async def _run_ffmpeg_with_progress(
    cmd: list[str],
    *,
    total_duration: float,
    progress_callback: ProgressCallback | None,
    cancel_check: CancelCheck | None,
) -> bool:
    """Run the pass and report whether it required the CPU encoder."""
    FFmpegService._check_command_size(cmd)
    if cancel_check:
        cancel_check()
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    stderr_lines: deque[str] = deque(maxlen=30)
    total = max(0.1, float(total_duration or 0.1))
    stall_timeout = max(30.0, float(os.getenv("AIVE_FFMPEG_STALL_TIMEOUT_SECONDS", "180")))
    last_output_at = asyncio.get_running_loop().time()
    assert proc.stderr is not None
    try:
        while True:
            if cancel_check:
                cancel_check()
            try:
                line = await asyncio.wait_for(proc.stderr.readline(), timeout=1.0)
            except asyncio.TimeoutError:
                if asyncio.get_running_loop().time() - last_output_at < stall_timeout:
                    continue
                raise RuntimeError(
                    f"Native semantic composition stalled with no FFmpeg progress for {stall_timeout:.0f} seconds"
                )
            if not line:
                break
            last_output_at = asyncio.get_running_loop().time()
            text = line.decode(errors="ignore").strip()
            if text:
                stderr_lines.append(text)
            if text.startswith("out_time_us=") and progress_callback:
                value = _float(text.split("=", 1)[1]) / 1_000_000
                progress_callback(min(0.995, max(0, value) / total), f"Composed {value:.1f}s of {total:.1f}s")
        _, stderr = await proc.communicate()
    except BaseException:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.communicate()
        raise
    if stderr:
        stderr_lines.append(stderr.decode(errors="ignore"))
    if proc.returncode != 0:
        message = "\n".join(stderr_lines)[-1800:]
        if (
            FFmpegService._command_uses_hardware_encoder(cmd)
            and bool(getattr(settings, "FFMPEG_HARDWARE_FALLBACK_TO_CPU", True))
        ):
            logger.warning("Retrying current scene with CPU encoding: %s", message)
            if progress_callback:
                progress_callback(0.0, "Retrying current scene with CPU encoding")
            await _run_ffmpeg_with_progress(
                FFmpegService._cpu_fallback_command(cmd),
                total_duration=total,
                progress_callback=progress_callback,
                cancel_check=cancel_check,
            )
            return True
        raise RuntimeError(f"Native semantic composition failed: {message}")
    if progress_callback:
        progress_callback(1.0, "FFmpeg pass complete")
    return False


def _wrap_text(text: str, width: int) -> str:
    words = re.split(r"\s+", str(text or "").strip())
    lines: list[str] = []
    line = ""
    for word in words:
        candidate = f"{line} {word}".strip()
        if len(candidate) > width and line:
            lines.append(line)
            line = word
        else:
            line = candidate
    if line:
        lines.append(line)
    return "\n".join(lines)


def _clip_text(text: str, limit: int) -> str:
    value = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(value) <= limit:
        return value
    return value[: max(0, limit - 3)].rstrip() + "..."


def _even(value: float) -> int:
    number = max(2, int(round(float(value))))
    return number if number % 2 == 0 else number - 1


def _float(value: Any) -> float:
    try:
        return float(value or 0.0)
    except (TypeError, ValueError):
        return 0.0
