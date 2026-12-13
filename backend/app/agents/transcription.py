"""
Agent 1 — Transcription & Alignment Agent
Goal: Turn raw lecture video into an accurate, time-aligned transcript with speaker labels.

Pipeline: video → extract audio (ffmpeg) → transcribe (Voxtral/Whisper) → store
Voxtral provides diarization (speaker labels) for free.
"""

import asyncio
import logging
import math
import os
import re
import stat
import uuid
import wave
from collections.abc import Iterable
from pathlib import Path
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from db.models import Video, Transcript, VideoStatus
from services.ffmpeg import ffmpeg_service
from services.progress import report_activity
from services.transcription import TranscriptionFailure, transcript_review_signals, transcription_service, validate_transcript
from config import settings
from desktop_native.agent_transactions import commit_native, fresh_read, snapshot

logger = logging.getLogger(__name__)


async def run_transcription_agent(video_id: str, db: AsyncSession) -> dict:
    if not settings.is_native_desktop:
        return await _run_transcription_agent(video_id, db)
    try:
        return await _run_transcription_agent(video_id, db)
    except BaseException:
        await db.rollback()
        raise


async def _run_transcription_agent(video_id: str, db: AsyncSession) -> dict:
    """
    Execute the transcription pipeline for a video.

    Steps:
        1. Extract audio from video using ffmpeg (16kHz mono WAV)
        2. Transcribe audio using Voxtral (primary) or Whisper (fallback)
        3. Store transcript with word-level timestamps + speaker diarization

    Returns:
        {
            "status": "success",
            "transcript_id": "...",
            "word_count": N,
            "duration": N,
            "speakers": [...],
            "provider": "voxtral" | "whisper",
        }
    """
    video = await db.get(Video, video_id)
    if not video:
        raise ValueError(f"Video {video_id} not found")

    native = settings.is_native_desktop
    if native:
        references = await db.scalars(select(Video.audio_path).where(Video.audio_path.is_not(None)))
        _discard_abandoned_attempt_audio(video.id, references)
    if native and not db.info.get("restart_analysis"):
        existing = await db.scalar(select(Transcript).where(Transcript.video_id == video.id))
        if existing is not None and await asyncio.to_thread(_usable_saved_transcript, existing, video.audio_path):
            duration = video.duration_seconds or 0
            result = await asyncio.to_thread(_summary, existing, duration)
            await commit_native(db)
            report_activity("Reused the saved transcript", fraction=1, provider=result["provider"],
                            processed_seconds=duration or None, total_seconds=duration or None,
                            step="transcribing")
            return result

    video.status = VideoStatus.TRANSCRIBING
    await db.flush()
    if native:
        video = snapshot(video, ("id", "file_path", "duration_seconds"))
        await commit_native(db)

    audio_filename = f"{video.id}_{uuid.uuid4().hex}_audio.wav" if native else f"{video.id}_audio.wav"
    audio_path = os.path.join(settings.TEMP_PATH, audio_filename)
    commit_started = False
    try:
        os.makedirs(settings.TEMP_PATH, exist_ok=True)
        source_duration = video.duration_seconds
        if not source_duration or not math.isfinite(source_duration) or source_duration <= 0:
            source_duration = None

        report_activity("Extracting audio from the source video", fraction=0,
                        total_seconds=source_duration, step="transcribing")
        extract_options = {}
        if native:
            def report_extraction(seconds: float) -> None:
                report_activity("Extracting audio from the source video",
                                fraction=.1 * min(1, seconds / source_duration) if source_duration else None,
                                total_seconds=source_duration, step="transcribing")

            extract_options = {
                "on_progress": report_extraction,
                "timeout": max(15 * 60, 2 * (source_duration or 0)),
            }
        try:
            await ffmpeg_service.extract_audio(
                video_path=video.file_path, output_path=audio_path, format="wav", **extract_options,
            )
        except RuntimeError as error:
            if str(error) == "Audio extraction reached its time limit.":
                raise TranscriptionFailure("Audio extraction reached its time limit.") from None
            raise TranscriptionFailure("Could not extract audio. Check that the source video has a readable audio track.") from None
        report_activity("Audio extracted", fraction=.1, total_seconds=source_duration, step="transcribing")

        result = await transcription_service.transcribe(
            audio_path=audio_path,
            language=settings.ASR_LANGUAGE or None,
            domain_terms=settings.domain_terms_list if settings.domain_terms_list else None,
        )

        audio_duration = result.get("duration") or 0
        route = result.get("transcription_route")
        model = route.get("model") if isinstance(route, dict) else None
        provider = result.get("provider", "unknown")
        report_activity("Validating the transcript", fraction=.98, provider=provider, model=model,
                        processed_seconds=audio_duration or None, total_seconds=audio_duration or None,
                        step="transcribing")
        if native:
            await asyncio.to_thread(validate_transcript, result, audio_duration)
            expected_source = video.file_path
            current = await fresh_read(db, select(Video).where(Video.id == video_id))
            video = current.scalar_one_or_none()
            if not video or video.file_path != expected_source:
                raise TranscriptionFailure("The source video changed while transcription was running.")
        video.audio_path = audio_path
        if not native or not source_duration:
            video.duration_seconds = source_duration or audio_duration or video.duration_seconds

        transcript = await db.scalar(select(Transcript).where(Transcript.video_id == video.id))
        if transcript is None:
            transcript = Transcript(id=uuid.uuid4(), video_id=video.id)
            db.add(transcript)
        transcript.full_text = result["text"]
        transcript.language = result.get("language", "en")
        transcript.word_count = len(result["text"].split())
        transcript.words_json = result.get("words", [])
        transcript.segments_json = result.get("segments", [])
        transcript.speakers_json = result.get("speakers", [])
        transcript.asr_provider = provider

        report_activity("Saving the transcript", fraction=.99, provider=provider, model=model,
                        processed_seconds=audio_duration or None, total_seconds=audio_duration or None,
                        step="transcribing")
        await db.flush()
        summary = await asyncio.to_thread(_summary, transcript, audio_duration, route)
        if native:
            commit_started = True
            await commit_native(db)
        report_activity("Transcript saved", fraction=1, provider=provider, model=model,
                        processed_seconds=audio_duration or None, total_seconds=audio_duration or None,
                        step="transcribing")
        return summary
    except BaseException as error:
        if native and not commit_started:
            _discard_audio(audio_path)
        if not isinstance(error, Exception):
            raise
        safe_error = error if isinstance(error, TranscriptionFailure) else TranscriptionFailure("Could not complete transcription.")
        if not native:
            video.status = VideoStatus.FAILED
            video.error_message = str(safe_error)
            await db.flush()
        raise safe_error from None


def _usable_saved_transcript(transcript: Transcript, audio_path: str | None) -> bool:
    if not audio_path:
        return False
    try:
        with wave.open(audio_path, "rb") as audio:
            frames = audio.getnframes()
            if not frames or os.path.getsize(audio_path) < frames * audio.getnchannels() * audio.getsampwidth():
                return False
            duration = frames / audio.getframerate()
        validate_transcript({
            "text": transcript.full_text, "segments": transcript.segments_json, "words": transcript.words_json or [],
        }, duration)
    except (EOFError, OSError, wave.Error, TranscriptionFailure):
        return False
    return True


def _summary(transcript: Transcript, duration: float, route=None) -> dict:
    return {
        "status": "success",
        "transcript_id": str(transcript.id),
        "word_count": transcript.word_count,
        "duration": duration,
        "language": transcript.language,
        "segment_count": len(transcript.segments_json or []),
        "speakers": transcript.speakers_json or [],
        "provider": transcript.asr_provider or "unknown",
        "transcription_route": route,
        "review_signals": transcript_review_signals(transcript.segments_json or [], transcript.words_json or [], transcript.word_count),
    }


def _discard_abandoned_attempt_audio(video_id: uuid.UUID, references: Iterable[str]) -> None:
    # The native job manager holds the per-video slot until transcription exits.
    if not isinstance(video_id, uuid.UUID):
        return
    root = Path(settings.TEMP_PATH)
    if not root.is_absolute() or ".." in root.parts:
        return
    filename = re.compile(rf"{video_id}_[0-9a-f]{{32}}_audio\.wav")
    referenced = {os.path.normcase(os.path.abspath(path)) for path in references}

    try:
        for directory in reversed((root, *root.parents)):
            info = directory.lstat()
            if (not stat.S_ISDIR(info.st_mode)
                    or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                return
        with os.scandir(root) as entries:
            for entry in entries:
                if not filename.fullmatch(entry.name) or os.path.normcase(entry.path) in referenced:
                    continue
                try:
                    info = os.lstat(entry.path)
                except FileNotFoundError:
                    continue
                if (stat.S_ISREG(info.st_mode)
                        and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                    _discard_audio(entry.path)
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning("Could not inspect abandoned transcription audio files")


def _discard_audio(audio_path: str) -> None:
    try:
        os.remove(audio_path)
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning("Could not clean up the owned transcription audio file")
