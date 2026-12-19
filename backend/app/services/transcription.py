"""
Transcription Service — Voxtral (primary) + Whisper (fallback).

Phase B: Core transcription pipeline.

Voxtral via Mistral API (official SDK):
  - Model: voxtral-mini-latest
  - Endpoint: /v1/audio/transcriptions
  - Features: diarization, context biasing, word/segment timestamps
  - Limit: ~30 minutes per request (32K token context)
  - Pricing: $0.003/minute
  - IMPORTANT: timestamp_granularities is NOT compatible with language param

Whisper via OpenAI API:
  - Model: whisper-1
  - Limit: 25MB per file
  - No diarization

Audio longer than 25 minutes is automatically split into overlapping chunks,
transcribed separately, and merged with corrected timestamps.
"""

import os
import asyncio
import logging
import math
import re
import tempfile
import wave
from bisect import bisect_left, bisect_right
from collections import Counter
from statistics import median
from typing import List, Optional
from config import settings
from services.tooling import ffmpeg_binary, ffprobe_binary
from services.progress import report_activity
from providers.defaults import get_provider_registry
from providers.interfaces import (
    ProviderCapability,
    ProviderHealth,
    ProviderHealthStatus,
    ProviderKind,
    ProviderMetadata,
    TranscriptionProvider,
    TranscriptionRequest,
    TranscriptionResponse,
)
from providers.processing_modes import ProcessingMode
from providers.whisper_cpp import (
    WhisperCppFailure,
    WhisperCppTranscriptionProvider,
    resolve_whisper_cpp_model_selection,
)

logger = logging.getLogger(__name__)

# Maximum audio duration per API call.
VOXTRAL_MAX_DURATION_SEC = 20 * 60
# Maximum file size for Whisper API
WHISPER_MAX_FILE_SIZE = 23 * 1024 * 1024
# Chunk duration for splitting long audio
CHUNK_DURATION_SEC = 10 * 60
CHUNK_OVERLAP_SEC = 20
API_TRANSCRIPTION_TIMEOUT = 8 * 60
_NON_SPEECH = re.compile(r"\[(?:blank[_ ]audio|silence|no[_ ]speech|music)\]|\((?:silence|no speech|music)\)", re.I)
DEFAULT_ASR_CONTEXT_NOTE = (
    "English software engineering lecture with occasional Malay phrases. "
    "Preserve English technical terms such as object design, design pattern, "
    "bridge pattern, template method, class diagram, inheritance, delegation, "
    "abstraction, and implementation."
)

PROMPT_LEAK_MARKERS = (
    "transcribe exactly",
    "preserving the original language",
    "do not translate",
    "normalize the speech into a single language",
    "this meeting is being transcribed",
)

WORD_CLEAN_RE = re.compile(r"[^a-z0-9]+")
_MAX_OVERLAP_TOKENS = 256


def _source_timed(entries: list[dict], offset: float, duration: float) -> list[dict]:
    return [{**entry, "start": offset + min(entry["start"], duration),
             "end": offset + min(entry["end"], duration)} for entry in entries]


def _word_midpoint(word: dict) -> float:
    return (word["start"] + word["end"]) / 2


def _word_key(word: dict) -> str:
    return "".join(char for char in word["word"].casefold() if char.isalnum())


def _estimated_segment_words(segment: dict) -> list[dict]:
    tokens = segment["text"].split()
    if not tokens:
        return []
    start = segment["start"]
    step = (segment["end"] - start) / len(tokens)
    return [{"word": token, "start": start + index * step, "end": start + (index + 1) * step}
            for index, token in enumerate(tokens)]


def _overlap_words(words: list[dict], segments: list[dict], start: float, end: float) -> list[dict]:
    overlap = [word for word in words if start <= _word_midpoint(word) <= end]
    if overlap:
        return overlap
    return sorted((word for segment in segments if segment["start"] < end and segment["end"] > start
                   for word in _estimated_segment_words(segment) if start <= _word_midpoint(word) <= end),
                  key=_word_midpoint)


def _after_word(words: list[dict], index: int, overlap_end: float) -> float:
    current = words[index]
    if index + 1 == len(words):
        return min(overlap_end, current["end"])
    return (_word_midpoint(current) + _word_midpoint(words[index + 1])) / 2


def _overlap_cuts(left: list[dict], right: list[dict], start: float, end: float) -> tuple[float, float]:
    """Use one matching spoken token as a splice anchor on both source clocks."""
    midpoint = (start + end) / 2
    # Keep work bounded even when a provider emits an unusual number of tokens.
    def central_tokens(words: list[dict]) -> list[dict]:
        middle = bisect_left(words, midpoint, key=_word_midpoint)
        half = _MAX_OVERLAP_TOKENS // 2
        return words[max(0, middle - half):middle + half]

    left, right = central_tokens(left), central_tokens(right)
    left_keys, right_keys = list(map(_word_key, left)), list(map(_word_key, right))
    left_counts, right_counts = Counter(left_keys), Counter(right_keys)
    unique_right_times = {key: _word_midpoint(word) for key, word in zip(right_keys, right)
                          if key and right_counts[key] == 1}
    offsets = [unique_right_times[key] - _word_midpoint(word) for key, word in zip(left_keys, left)
               if key in unique_right_times and left_counts[key] == 1
               and abs(unique_right_times[key] - _word_midpoint(word)) <= 1.25]
    typical_offset = median(offsets) if len(offsets) >= 3 else 0.0
    best_score = float("inf")
    cuts = (midpoint, midpoint)
    for i, word in enumerate(left):
        if not left_keys[i]:
            continue
        left_time = _word_midpoint(word)
        for j, other in enumerate(right):
            if left_keys[i] != right_keys[j]:
                continue
            right_time = _word_midpoint(other)
            drift = abs(right_time - left_time - typical_offset)
            if abs(right_time - left_time) > 1.25:
                continue
            context = sum(
                0 <= i + delta < len(left) and 0 <= j + delta < len(right)
                and bool(left_keys[i + delta]) and left_keys[i + delta] == right_keys[j + delta]
                for delta in (-2, -1, 1, 2)
            )
            if not context and drift > .2:
                continue
            score = abs((left_time + right_time) / 2 - midpoint) + 2 * drift - .3 * context
            if score < best_score:
                best_score = score
                cuts = _after_word(left, i, end), _after_word(right, j, end)
    return cuts


def _owned_chunk_side(words: list[dict], segments: list[dict], cut: float, seam: float, *, before: bool):
    def owned(word: dict) -> bool:
        return (_word_midpoint(word) <= cut) == before

    def clamp(entry: dict) -> dict:
        if before and entry["end"] > seam:
            return {**entry, "start": min(entry["start"], seam), "end": seam}
        if not before and entry["start"] < seam:
            return {**entry, "start": seam, "end": max(seam, entry["end"])}
        return entry

    kept_words = [clamp(word) for word in words if owned(word)]
    kept_segments = []
    for segment in segments:
        if (before and segment["end"] <= cut) or (not before and segment["start"] > cut):
            kept_segments.append(clamp(segment))
            continue
        if (before and segment["start"] > cut) or (not before and segment["end"] <= cut):
            continue

        # Preserve provider punctuation outside the splice. Only reconstruct a
        # segment divided by the splice, using its actual words where available.
        first = bisect_left(words, segment["start"], key=_word_midpoint)
        last = bisect_right(words, segment["end"], key=_word_midpoint)
        segment_words = words[first:last] or _estimated_segment_words(segment)
        retained = [word for word in segment_words if owned(word)]
        if retained:
            text = " ".join(word["word"].strip() for word in retained).strip()
            text = re.sub(r"\s+([,.;:!?%])", r"\1", text)
            if text:
                kept_segments.append(clamp({**segment, "text": text, "start": retained[0]["start"],
                                            "end": retained[-1]["end"]}))
    return kept_words, kept_segments


class TranscriptionFailure(RuntimeError):
    """Contains only app-authored messages safe to show to the user."""


class TranscriptionConfigurationFailure(TranscriptionFailure, ValueError):
    pass


class NoSpeechDetected(TranscriptionFailure):
    pass


def _is_digital_silence(audio_path: str) -> bool:
    """Check complete 16-bit PCM WAV audio for an exactly zero signal."""
    try:
        with wave.open(os.fspath(audio_path), "rb") as audio:
            remaining = audio.getnframes()
            if not remaining or audio.getsampwidth() != 2 or audio.getcomptype() != "NONE":
                return False
            frame_size = 2 * audio.getnchannels()
            frames_per_chunk = max(1, 65536 // frame_size)
            while remaining:
                frames = min(remaining, frames_per_chunk)
                data = audio.readframes(frames)
                if len(data) != frames * frame_size or data.strip(b"\x00"):
                    return False
                remaining -= frames
            return True
    except (EOFError, OSError, wave.Error):
        return False


def _speech_text(text: str) -> bool:
    return bool(any(character.isalnum() for character in _NON_SPEECH.sub("", text)))


def validate_transcript(result: dict, duration: float) -> None:
    text = result.get("text")
    if not isinstance(text, str):
        raise TranscriptionFailure("The transcription provider returned an invalid transcript.")
    if not _speech_text(text):
        raise NoSpeechDetected("No speech was detected in the recording.")
    for field, content_key in (("segments", "text"), ("words", "word")):
        entries = result.get(field, [])
        if not isinstance(entries, list) or (field == "segments" and not entries):
            raise TranscriptionFailure("The transcription provider returned no valid segment timestamps.")
        for entry in entries:
            if not isinstance(entry, dict) or not isinstance(entry.get(content_key), str):
                raise TranscriptionFailure("The transcription provider returned an invalid transcript entry.")
            start, end = entry.get("start"), entry.get("end")
            if (not isinstance(start, (int, float)) or not isinstance(end, (int, float))
                    or not math.isfinite(start) or not math.isfinite(end)
                    or start < 0 or end < start or (duration and end > duration + 1)):
                raise TranscriptionFailure("The transcription timestamps are outside the recording.")


def transcript_review_signals(segments: list[dict], words: list[dict], word_count: int | None) -> dict:
    """Expose available timing and confidence signals for transcript review."""
    low_confidence = []
    confidence_count = 0
    for word in words:
        confidence = word.get("confidence", word.get("probability"))
        if not isinstance(confidence, (int, float)) or not 0 <= confidence <= 1:
            continue
        confidence_count += 1
        if confidence < .6 and len(low_confidence) < 25:
            low_confidence.append({"start_time": word.get("start"), "end_time": word.get("end")})
    return {"timing_source": "provider_words" if words else "segment_estimate",
            "timed_words": len(words), "reported_words": word_count,
            "timed_segments": len(segments), "words_with_confidence": confidence_count,
            "low_confidence_ranges": low_confidence}


class ExistingAPITranscriptionProvider(TranscriptionProvider):
    """Provider adapter for the existing Voxtral/Whisper transcription pipelines."""

    def __init__(
        self,
        *,
        provider_id: str,
        label: str,
        provider_name: str,
        default_model: str,
        api_key: str,
        service: "TranscriptionService",
    ):
        self._provider_id = provider_id
        self._api_key = api_key
        self._service = service
        self._metadata = ProviderMetadata(
            provider_id=provider_id,
            kind=ProviderKind.TRANSCRIPTION,
            label=label,
            provider_name=provider_name,
            default_model=default_model,
            capabilities=(
                ProviderCapability("audio_transcription", "Speech-to-text transcription."),
                ProviderCapability("timestamps", "Word and segment timestamps when available."),
            ),
        )

    @property
    def metadata(self) -> ProviderMetadata:
        return self._metadata

    async def health(self) -> ProviderHealth:
        if not self._api_key:
            return ProviderHealth(
                status=ProviderHealthStatus.NOT_CONFIGURED,
                message=f"{self.metadata.label} API key is not configured.",
            )
        return await super().health()

    async def transcribe(self, request: TranscriptionRequest) -> TranscriptionResponse:
        duration = request.metadata.get("duration")
        if duration is None:
            duration = await self._service._get_audio_duration(request.audio_path)

        if self._provider_id == "voxtral":
            transcript = await self._service._transcribe_voxtral_pipeline(
                request.audio_path,
                float(duration),
                request.language,
                request.domain_terms,
            )
        elif self._provider_id == "whisper":
            transcript = await self._service._transcribe_whisper_pipeline(
                request.audio_path,
                float(duration),
                request.language,
                request.domain_terms,
            )
        else:
            raise RuntimeError(f"Unsupported transcription provider: {self._provider_id}")

        transcript = dict(transcript)
        if settings.is_native_desktop and not transcript.get("segments"):
            transcript["segments"] = self._service._segments_from_text(transcript.get("text", ""), duration)
        transcript["provider"] = self.metadata.provider_id
        return TranscriptionResponse(
            transcript=transcript,
            provider_id=self.metadata.provider_id,
            model=self.metadata.default_model,
        )


class TranscriptionService:
    """Unified ASR service: Voxtral primary, Whisper fallback."""

    def __init__(self):
        # Preserve constructor configuration without loading the cloud SDK.
        self._mistral = None
        self._mistral_api_key = settings.MISTRAL_API_KEY
        self._mistral_base_url = settings.MISTRAL_BASE_URL
        self._openai = None
        self._openai_api_key = settings.OPENAI_API_KEY
        self._registered_registry = None
        self._registry()

    def _get_mistral_client(self):
        if self._mistral is None:
            from openai import AsyncOpenAI

            self._mistral = AsyncOpenAI(
                api_key=self._mistral_api_key,
                base_url=self._mistral_base_url,
            )
        return self._mistral

    def _get_openai_client(self):
        if self._openai is None:
            from openai import AsyncOpenAI

            self._openai = AsyncOpenAI(api_key=self._openai_api_key)
        return self._openai

    def _registry(self):
        registry = get_provider_registry()
        if registry is not self._registered_registry:
            self._register_transcription_providers(registry)
            self._registered_registry = registry
        return registry

    def _register_transcription_providers(self, registry) -> None:
        default_provider = settings.ASR_PROVIDER.lower()
        registry.register(
            ExistingAPITranscriptionProvider(
                provider_id="voxtral",
                label="Voxtral Transcription",
                provider_name="mistral",
                default_model=settings.VOXTRAL_MODEL,
                api_key=settings.MISTRAL_API_KEY,
                service=self,
            ),
            set_default=default_provider == "voxtral",
            replace=True,
        )
        registry.register(
            ExistingAPITranscriptionProvider(
                provider_id="whisper",
                label="Whisper Transcription",
                provider_name="openai",
                default_model=settings.WHISPER_MODEL,
                api_key=settings.OPENAI_API_KEY,
                service=self,
            ),
            set_default=default_provider == "whisper",
            replace=True,
        )
        whisper_cpp_selection = resolve_whisper_cpp_model_selection(settings)
        registry.register(
            WhisperCppTranscriptionProvider(
                binary_path=whisper_cpp_selection.binary_path,
                model_path=whisper_cpp_selection.model_path,
                model_id=whisper_cpp_selection.model_id,
                work_dir=settings.TEMP_PATH,
            ),
            set_default=default_provider == "whisper-cpp",
            replace=True,
        )

    def _transcription_provider_route(self, mode_config) -> list[tuple[ProcessingMode, str]]:
        legs = []
        modes = mode_config.mode_order()
        if not mode_config.fallback_enabled:
            modes = modes[:1]
        for mode in modes:
            if mode == ProcessingMode.LOCAL:
                legs.append((mode, mode_config.local_provider_id or "whisper-cpp"))
            elif mode == ProcessingMode.API:
                legs.extend(
                    (mode, provider_id)
                    for provider_id in self._api_transcription_provider_ids(mode_config.api_provider_id)
                )

        if (
            not settings.is_native_desktop
            and mode_config.mode == ProcessingMode.LOCAL
            and mode_config.fallback_enabled
        ):
            legs.extend(
                (ProcessingMode.API, provider_id)
                for provider_id in self._api_transcription_provider_ids(mode_config.api_provider_id)
            )

        return list(dict.fromkeys((mode, provider_id.strip().lower()) for mode, provider_id in legs))

    def _api_transcription_provider_ids(
        self,
        preferred_provider_id: Optional[str],
    ) -> list[str]:
        primary = (
            preferred_provider_id
            or self._registry().default_provider_id(ProviderKind.TRANSCRIPTION)
            or settings.ASR_PROVIDER
            or "voxtral"
        ).strip().lower()
        if settings.is_native_desktop:
            return [primary or "voxtral"]
        if primary == "whisper-cpp":
            primary = settings.ASR_PROVIDER.lower() if settings.ASR_PROVIDER else "voxtral"
            if primary == "whisper-cpp":
                primary = "voxtral"

        provider_ids = [primary]
        provider_ids.extend(provider_id for provider_id in ("whisper", "voxtral") if provider_id != primary)
        return self._dedupe_provider_ids(provider_ids)

    @staticmethod
    def _dedupe_provider_ids(provider_ids: list[str]) -> list[str]:
        route: list[str] = []
        seen: set[str] = set()
        for provider_id in provider_ids:
            normalized = (provider_id or "").strip().lower()
            if normalized and normalized not in seen:
                route.append(normalized)
                seen.add(normalized)
        return route

    def _get_transcription_provider(self, provider_id: str) -> TranscriptionProvider:
        provider = self._registry().get(ProviderKind.TRANSCRIPTION, provider_id)
        if not isinstance(provider, TranscriptionProvider):
            raise TypeError(
                f"Provider {provider_id} does not implement TranscriptionProvider"
            )
        return provider

    # ═══════════════════════════════════════════
    #  PUBLIC API
    # ═══════════════════════════════════════════

    async def transcribe(
        self,
        audio_path: str,
        language: Optional[str] = None,
        domain_terms: Optional[List[str]] = None,
    ) -> dict:
        """
        Transcribe an audio file.

        Automatically:
          - Picks provider based on config (ASR_PROVIDER)
          - Splits long audio into chunks if needed
          - Falls back to Whisper if Voxtral fails

        Returns unified format:
        {
            "text": "Full transcript...",
            "language": "en",
            "duration": 1234.5,
            "words": [{"word": "Hello", "start": 0.0, "end": 0.5, "speaker": "S1"}, ...],
            "segments": [{"text": "...", "start": 0.0, "end": 30.0, "speaker": "S1"}, ...],
            "speakers": [{"label": "Speaker 1", "segments_count": 15}, ...],
            "provider": "voxtral" | "whisper" | "whisper_fallback",
        }
        """
        mode_config = self._registry().processing_mode_for(ProviderKind.TRANSCRIPTION)
        provider_route = self._transcription_provider_route(mode_config)
        if not provider_route:
            raise TranscriptionFailure("No transcription providers are configured for the selected mode.")

        terms = domain_terms or settings.domain_terms_list

        # Get audio duration to decide if chunking is needed
        duration = await self._get_audio_duration(audio_path)
        if settings.is_native_desktop:
            if not duration:
                raise TranscriptionFailure("Could not determine the extracted audio duration. Check the source audio and try again.")
            if await asyncio.to_thread(_is_digital_silence, audio_path):
                raise NoSpeechDetected("No speech was detected in the recording.")
        request = TranscriptionRequest(
            audio_path=audio_path,
            language=language,
            domain_terms=terms,
            metadata={
                "duration": duration,
                "threads": getattr(settings, "WHISPER_CPP_THREADS", 0),
            },
        )

        attempted_providers: list[str] = []
        failures: list[tuple[str, str]] = []

        for leg, provider_id in provider_route:
            provider_label = provider_id if provider_id in {"whisper-cpp", "voxtral", "whisper"} else leg.value
            attempted_providers.append(provider_label)
            try:
                provider = self._get_transcription_provider(provider_id)
                if settings.is_native_desktop and provider.metadata.is_local != (leg == ProcessingMode.LOCAL):
                    raise TranscriptionFailure("The selected transcription provider does not match the processing mode.")
                model = provider.metadata.default_model
                report_activity(
                    "Transcribing speech on this computer" if provider.metadata.is_local else
                    "Waiting for the transcription provider to return speech results",
                    fraction=.1 if provider.metadata.is_local else None, provider=provider_id, model=model,
                    processed_seconds=0 if provider.metadata.is_local else None, total_seconds=duration or None,
                    step="transcribing",
                )
                response = await provider.transcribe(request)
                result = dict(response.transcript)
                if settings.is_native_desktop:
                    validate_transcript(result, duration)
                if duration:
                    result["duration"] = duration
                fallback_from = failures[-1][0] if failures else None
                result["provider"] = self._provider_result_label(
                    response.provider_id,
                    fallback_from,
                )
                result["transcription_mode"] = mode_config.mode.value
                result["transcription_route"] = {
                    "mode": mode_config.mode.value,
                    "fallback_enabled": mode_config.fallback_enabled and len(provider_route) > 1,
                    "attempted_providers": attempted_providers,
                    "selected_provider": response.provider_id,
                    "model": response.model,
                    "fallback_from": fallback_from,
                }
                logger.info(
                    "%s transcription complete via %s: %.0fs, %s segments, %s speakers",
                    mode_config.mode.value.title(),
                    response.provider_id,
                    result.get("duration", 0),
                    len(result.get("segments", [])),
                    len(result.get("speakers", [])),
                )
                report_activity(
                    "Transcription received", fraction=.97, provider=response.provider_id,
                    model=response.model, processed_seconds=duration or None,
                    total_seconds=duration or None, step="transcribing",
                )
                return result
            except NoSpeechDetected:
                raise
            except Exception as e:
                if not settings.is_native_desktop and not mode_config.fallback_enabled:
                    raise
                failure = self._provider_failure(e, leg)
                failures.append((provider_label, failure))
                if not mode_config.fallback_enabled or len(attempted_providers) == len(provider_route):
                    break
                logger.warning("Transcription provider %s failed: %s", provider_label, failure)

        failure_summary = "; ".join(
            f"{provider_id}: {error}" for provider_id, error in failures
        )
        raise TranscriptionFailure(
            f"Transcription failed after trying {', '.join(attempted_providers)}: "
            f"{failure_summary}"
        ) from None

    @staticmethod
    def _provider_failure(error: Exception, leg: ProcessingMode) -> str:
        if isinstance(error, (WhisperCppFailure, TranscriptionFailure)):
            return str(error)
        if leg == ProcessingMode.LOCAL:
            return "Local Whisper could not use the selected runtime or model. Check the local model settings."
        status = getattr(error, "status_code", None)
        if status in (401, 403):
            return "The API rejected its credentials. Check the provider key and permissions."
        if status in (402, 429):
            return "The API has reached a rate or quota limit. Check the provider account."
        if isinstance(error, TimeoutError) or type(error).__name__ == "APITimeoutError":
            return "The API did not complete the transcription request in time."
        if type(error).__name__ == "APIConnectionError":
            return "Could not connect to the transcription API. Check the network and try again."
        return "The transcription API could not process the audio."

    @staticmethod
    def _provider_result_label(provider_id: str, fallback_from: Optional[str]) -> str:
        if provider_id == "whisper" and fallback_from == "voxtral":
            return "whisper_fallback"
        return provider_id

    async def _api_request(self, client_factory, api_key: str, kwargs: dict):
        try:
            async with asyncio.timeout(API_TRANSCRIPTION_TIMEOUT):
                client = client_factory().with_options(
                    api_key=api_key, timeout=API_TRANSCRIPTION_TIMEOUT, max_retries=1,
                )
                return await client.audio.transcriptions.create(**kwargs)
        except Exception as error:
            raise TranscriptionFailure(self._provider_failure(error, ProcessingMode.API)) from None

    # ═══════════════════════════════════════════
    #  VOXTRAL (Mistral API)
    # ═══════════════════════════════════════════

    async def _transcribe_voxtral_pipeline(
        self,
        audio_path: str,
        duration: float,
        language: Optional[str],
        domain_terms: Optional[List[str]],
    ) -> dict:
        """Route to single-call or chunked transcription based on duration."""
        if duration <= VOXTRAL_MAX_DURATION_SEC and os.path.getsize(audio_path) <= WHISPER_MAX_FILE_SIZE:
            return await self._voxtral_single(audio_path, language, domain_terms)
        else:
            logger.info(f"Audio is {duration:.0f}s — splitting into chunks for Voxtral")
            return await self._transcribe_chunked(
                audio_path, duration,
                chunk_fn=lambda path, lang=language, terms=domain_terms: (
                    self._voxtral_single(path, lang, terms)
                ),
                provider="voxtral", model=settings.VOXTRAL_MODEL,
            )

    async def _voxtral_single(
        self,
        audio_path: str,
        language: Optional[str],
        domain_terms: Optional[List[str]],
    ) -> dict:
        """
        Single Voxtral API call for audio <= 25 min.

        Uses the OpenAI-compatible /v1/audio/transcriptions endpoint.
        NOTE: timestamp_granularities and language are mutually exclusive
              in the current Mistral API — we prioritize timestamps.
        """
        if not settings.MISTRAL_API_KEY:
            raise TranscriptionConfigurationFailure("A Mistral API key is required to use Voxtral transcription.")
        kwargs = {
            "model": settings.VOXTRAL_MODEL,
            "file": open(audio_path, "rb"),
            "response_format": "verbose_json",
            "timestamp_granularities": ["word", "segment"],
        }

        # Context biasing for domain-specific terms (Voxtral feature)
        # Passed as part of the prompt field
        prompt_parts = [settings.ASR_CONTEXT_PROMPT or DEFAULT_ASR_CONTEXT_NOTE]
        if domain_terms:
            bias_text = ", ".join(domain_terms[:100])
            prompt_parts.append(f"Domain terms: {bias_text}")
        kwargs["prompt"] = "\n".join(prompt_parts)

        # NOTE: Cannot use language + timestamp_granularities together.
        # If user explicitly wants language forced (no timestamps), uncomment:
        # if language:
        #     del kwargs["timestamp_granularities"]
        #     kwargs["language"] = language

        try:
            response = await self._api_request(self._get_mistral_client, settings.MISTRAL_API_KEY, kwargs)
            return self._clean_transcription_result(self._parse_voxtral_response(response))
        finally:
            # Close file handle
            kwargs["file"].close()

    def _parse_voxtral_response(self, response) -> dict:
        """Parse Voxtral/Mistral transcription response into unified format."""
        text = getattr(response, "text", "") or ""

        # Parse words
        words = []
        raw_words = getattr(response, "words", None) or []
        for w in raw_words:
            words.append({
                "word": getattr(w, "word", getattr(w, "text", "")),
                "start": getattr(w, "start", 0),
                "end": getattr(w, "end", 0),
                "speaker": getattr(w, "speaker", None),
            })

        # Parse segments with speaker labels (diarization)
        segments = []
        speaker_counts = {}
        raw_segments = getattr(response, "segments", None) or []
        for seg in raw_segments:
            speaker = getattr(seg, "speaker", None)
            seg_text = getattr(seg, "text", "")
            if isinstance(seg_text, str):
                seg_text = seg_text.strip()

            segments.append({
                "text": seg_text,
                "start": getattr(seg, "start", 0),
                "end": getattr(seg, "end", 0),
                "speaker": speaker,
            })
            if speaker:
                speaker_counts[speaker] = speaker_counts.get(speaker, 0) + 1

        # Build speaker summary
        speakers = [
            {"label": label, "segments_count": count}
            for label, count in sorted(speaker_counts.items())
        ]

        return {
            "text": text,
            "language": getattr(response, "language", "en") or "en",
            "duration": getattr(response, "duration", 0) or 0,
            "words": words,
            "segments": segments,
            "speakers": speakers,
        }

    # ═══════════════════════════════════════════
    #  WHISPER (OpenAI API) — Fallback
    # ═══════════════════════════════════════════

    async def _transcribe_whisper_pipeline(
        self,
        audio_path: str,
        duration: float,
        language: Optional[str],
        domain_terms: Optional[List[str]] = None,
    ) -> dict:
        """Route to single or chunked Whisper transcription."""
        file_size = os.path.getsize(audio_path)

        if file_size <= WHISPER_MAX_FILE_SIZE and duration <= VOXTRAL_MAX_DURATION_SEC:
            return await self._whisper_single(audio_path, language, domain_terms)
        else:
            logger.info(f"Audio is {duration:.0f}s / {file_size/1024/1024:.1f}MB — chunking for Whisper")
            return await self._transcribe_chunked(
                audio_path, duration,
                chunk_fn=lambda path: self._whisper_single(path, language, domain_terms),
                provider="whisper", model=settings.WHISPER_MODEL,
            )

    async def _whisper_single(
        self,
        audio_path: str,
        language: Optional[str] = None,
        domain_terms: Optional[List[str]] = None,
    ) -> dict:
        """Single Whisper API call (file <= 25MB)."""
        if not settings.OPENAI_API_KEY:
            raise TranscriptionConfigurationFailure("An OpenAI API key is required to use Whisper API transcription.")
        kwargs = {
            "model": settings.WHISPER_MODEL,
            "file": open(audio_path, "rb"),
            "response_format": "verbose_json",
            "timestamp_granularities": ["word", "segment"],
        }
        if language:
            kwargs["language"] = language

        prompt_parts = [settings.ASR_CONTEXT_PROMPT or DEFAULT_ASR_CONTEXT_NOTE]
        if domain_terms:
            prompt_parts.append(", ".join(domain_terms[:100]))
        kwargs["prompt"] = "\n".join(part for part in prompt_parts if part)

        try:
            response = await self._api_request(self._get_openai_client, settings.OPENAI_API_KEY, kwargs)
        finally:
            kwargs["file"].close()

        words = []
        if hasattr(response, "words") and response.words:
            words = [
                {"word": w.word, "start": w.start, "end": w.end, "speaker": None}
                for w in response.words
            ]

        segments = []
        if hasattr(response, "segments") and response.segments:
            segments = [
                {
                    "text": s.text.strip(),
                    "start": s.start,
                    "end": s.end,
                    "speaker": None,
                }
                for s in response.segments
            ]

        return self._clean_transcription_result({
            "text": response.text,
            "language": getattr(response, "language", "en"),
            "duration": getattr(response, "duration", 0),
            "words": words,
            "segments": segments or self._segments_from_text(response.text, getattr(response, "duration", 0)),
            "speakers": [],
        })

    # â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
    #  HALLUCINATION / PROMPT LEAK CLEANUP
    # â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

    def _clean_transcription_result(self, result: dict) -> dict:
        """
        Remove ASR prompt echoes/hallucinated instruction loops.

        Whisper's prompt field is context, not an instruction channel. Older
        runs used an instruction-style prompt, and during long silences the
        model echoed it into the transcript. This guard keeps future sidecar
        files and edit plans from treating that as lecture content.
        """
        segments = result.get("segments") or []
        words = result.get("words") or []

        cleaned_segments = []
        leak_seen = False
        for seg in segments:
            if leak_seen:
                continue

            original_text = (seg.get("text") or "").strip()
            cleaned_text, leaked = self._strip_prompt_leak(original_text)

            if cleaned_text:
                cleaned = dict(seg)
                cleaned["text"] = cleaned_text
                if leaked:
                    original_len = max(len(original_text), 1)
                    keep_ratio = min(0.95, max(0.05, len(cleaned_text) / original_len))
                    start = float(cleaned.get("start", 0) or 0)
                    end = float(cleaned.get("end", start) or start)
                    cleaned["end"] = start + ((end - start) * keep_ratio)
                cleaned_segments.append(cleaned)

            if leaked:
                leak_seen = True

        cleaned_words = self._strip_prompt_words(words)

        if leak_seen:
            logger.warning("ASR prompt leakage detected and removed from transcript")

        if cleaned_segments:
            result["segments"] = cleaned_segments
            result["text"] = " ".join(s["text"] for s in cleaned_segments).strip()

        else:
            result["segments"] = []
            result["text"] = "" if leak_seen else self._strip_prompt_leak(result.get("text", "") or "")[0]

        result["words"] = cleaned_words
        return result

    @staticmethod
    def _strip_prompt_leak(text: str) -> tuple[str, bool]:
        lower = text.lower()
        marker_positions = [
            lower.find(marker)
            for marker in PROMPT_LEAK_MARKERS
            if lower.find(marker) >= 0
        ]
        if not marker_positions:
            return text.strip(), False

        first_marker = min(marker_positions)
        return text[:first_marker].strip(" ,.;:-"), True

    @staticmethod
    def _strip_prompt_words(words: List[dict]) -> List[dict]:
        if not words:
            return []

        normalized = [
            WORD_CLEAN_RE.sub("", (w.get("word") or w.get("text") or "").lower())
            for w in words
        ]

        cutoff = len(words)
        for i, token in enumerate(normalized):
            window = normalized[i:i + 12]
            if token == "transcribe" and "exactly" in window and "spoken" in window:
                cutoff = i
                break
            if token == "preserving" and "original" in window and "language" in window:
                cutoff = i
                break
            if token == "normalize" and "speech" in window and "language" in window:
                cutoff = i
                break

        return words[:cutoff]

    # ═══════════════════════════════════════════
    #  AUDIO CHUNKING (shared by both providers)
    # ═══════════════════════════════════════════

    async def _transcribe_chunked(
        self,
        audio_path: str,
        total_duration: float,
        chunk_fn,
        *,
        provider: str,
        model: str,
    ) -> dict:
        """
        Split audio into overlapping chunks, transcribe each, and merge.

        Prepare and upload one chunk at a time. Adjust timestamps to the
        source clock and remove duplicate entries in the overlap.
        """
        if not total_duration:
            raise TranscriptionFailure("Could not determine the audio duration needed to prepare API chunks.")
        all_words = []
        all_segments = []
        pending_words: list[dict] = []
        pending_segments: list[dict] = []
        pending_end = 0.0
        languages = set()
        advance = CHUNK_DURATION_SEC - CHUNK_OVERLAP_SEC
        count = 1 + math.ceil(max(0, total_duration - CHUNK_DURATION_SEC) / advance)
        os.makedirs(settings.TEMP_PATH, exist_ok=True)

        with tempfile.TemporaryDirectory(prefix="asr-chunks-", dir=settings.TEMP_PATH) as directory:
            chunk_path = os.path.join(directory, "audio.mp3")
            for index in range(count):
                offset = index * advance
                actual_duration = min(CHUNK_DURATION_SEC, total_duration - offset)
                await self._run_audio_tool([
                    ffmpeg_binary(), "-v", "error", "-nostdin", "-ss", str(offset),
                    "-i", audio_path, "-t", str(actual_duration), "-c:a", "libmp3lame",
                    "-ar", "16000", "-ac", "1", "-b:a", "64k", "-y", chunk_path,
                ], timeout=180, failure="Could not prepare audio for the transcription API.")
                if os.path.getsize(chunk_path) > WHISPER_MAX_FILE_SIZE:
                    raise TranscriptionFailure("The prepared audio exceeds the transcription API upload limit.")
                report_activity(
                    f"Transcribing audio part {index + 1} of {count}", provider=provider, model=model,
                    total_seconds=total_duration, step="transcribing",
                )
                result = await chunk_fn(chunk_path)
                text = result.get("text", "")
                segments = result.get("segments") or self._segments_from_text(text, actual_duration)
                if text and _speech_text(text):
                    validate_transcript({**result, "segments": segments}, actual_duration)
                    words = sorted(_source_timed(result.get("words", []), offset, actual_duration), key=_word_midpoint)
                    segments = sorted(_source_timed(segments, offset, actual_duration), key=lambda segment: segment["start"])
                    if offset < pending_end:
                        left = _overlap_words(pending_words, pending_segments, offset, pending_end)
                        right = _overlap_words(words, segments, offset, pending_end)
                        if left and right:
                            left_cut, right_cut = _overlap_cuts(left, right, offset, pending_end)
                            seam = (left_cut + right_cut) / 2
                            pending_words, pending_segments = _owned_chunk_side(
                                pending_words, pending_segments, left_cut, seam, before=True,
                            )
                            words, segments = _owned_chunk_side(words, segments, right_cut, seam, before=False)
                    all_words.extend(pending_words)
                    all_segments.extend(pending_segments)
                    pending_words, pending_segments = words, segments
                    pending_end = offset + actual_duration
                    if result.get("language"):
                        languages.add(result["language"])
                processed = offset + actual_duration
                report_activity(
                    f"Transcribed audio part {index + 1} of {count}",
                    fraction=.1 + .87 * (processed / total_duration), provider=provider, model=model,
                    processed_seconds=processed, total_seconds=total_duration, step="transcribing",
                )

        all_words.extend(pending_words)
        all_segments.extend(pending_segments)
        all_words.sort(key=lambda word: word["start"])
        speakers = {}
        for segment in all_segments:
            if speaker := segment.get("speaker"):
                speakers[speaker] = speakers.get(speaker, 0) + 1
        return {
            "text": " ".join(segment["text"] for segment in all_segments),
            "language": next(iter(languages)) if len(languages) == 1 else "mixed",
            "duration": total_duration,
            "words": all_words,
            "segments": all_segments,
            "speakers": [{"label": label, "segments_count": count} for label, count in sorted(speakers.items())],
        }

    @staticmethod
    def _segments_from_text(text: str, duration: float) -> List[dict]:
        """Fallback for ASR responses that include text but omit segment timestamps."""
        clean_text = (text or "").strip()
        if not clean_text:
            return []
        return [{
            "text": clean_text,
            "start": 0.0,
            "end": float(duration or 0.0),
            "speaker": None,
        }]

    # ═══════════════════════════════════════════
    #  UTILITIES
    # ═══════════════════════════════════════════

    @staticmethod
    async def _run_audio_tool(command: list[str], *, timeout: float, failure: str) -> bytes:
        launch = asyncio.create_task(asyncio.create_subprocess_exec(
            *command, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        ))
        process = None
        completion = None
        try:
            async with asyncio.timeout(timeout):
                process = await asyncio.shield(launch)
                completion = asyncio.create_task(process.communicate())
                output, _ = await asyncio.shield(completion)
        except (asyncio.CancelledError, TimeoutError):
            # Keep the process handle available even if cancellation raced launch.
            async def cleanup():
                child = process if process is not None else await launch
                if child.returncode is None:
                    try:
                        child.kill()
                    except ProcessLookupError:
                        pass
                if completion is None:
                    await child.communicate()
                else:
                    await completion

            owner = asyncio.create_task(cleanup())
            while not owner.done():
                try:
                    await asyncio.shield(owner)
                except asyncio.CancelledError:
                    continue
                except OSError:
                    break
            if not owner.cancelled():
                owner.exception()
            if asyncio.current_task().cancelling():
                raise asyncio.CancelledError
            raise TranscriptionFailure(failure) from None
        except OSError:
            raise TranscriptionFailure(failure) from None
        if process.returncode:
            raise TranscriptionFailure(failure)
        return output

    @staticmethod
    async def _get_audio_duration(audio_path: str) -> float:
        """Get audio duration in seconds using ffprobe."""
        cmd = [
            ffprobe_binary(), "-v", "quiet",
            "-show_entries", "format=duration",
            "-of", "csv=p=0",
            audio_path,
        ]
        try:
            stdout = await TranscriptionService._run_audio_tool(
                cmd, timeout=30, failure="Could not read the extracted audio duration.",
            )
            duration = float(stdout.decode().strip())
            return duration if math.isfinite(duration) and duration > 0 else 0.0
        except (TranscriptionFailure, ValueError):
            return 0.0


# Singleton
transcription_service = TranscriptionService()
