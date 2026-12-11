"""Persistent AI settings service.

This module keeps the desktop-managed settings separate from process
environment defaults. API keys are write-only: responses only expose whether a
key is configured and a masked display value.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from hashlib import sha256
from typing import Any, Optional

from fastapi import HTTPException, status
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from config import settings
from db.models import AppAISettings
from models.schemas import (
    AICapabilitySettings,
    APIKeyStatus,
    AppSettingsResponse,
    AppSettingsUpdateRequest,
)
from providers.interfaces import ProviderKind
from providers.processing_modes import (
    DEFAULT_HYBRID_FALLBACK_ORDER,
    ProcessingMode,
    parse_processing_mode,
)
from providers.whisper_cpp import normalize_whisper_cpp_model_id

DEFAULT_SETTINGS_ID = "default"
LOCAL_MODEL_IDS_KEY = "_model_ids"

API_KEY_ENV_VARS = {
    "mistral": "MISTRAL_API_KEY",
    "openai": "OPENAI_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "alibaba": "ALIBABA_API_KEY",
}

API_KEY_SETTINGS_FIELDS = {
    "mistral": "MISTRAL_API_KEY",
    "openai": "OPENAI_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "alibaba": "ALIBABA_API_KEY",
}


def apply_desktop_credentials(snapshot: Any) -> dict[str, Any]:
    """Replace a native session's keys only after validating the whole snapshot."""
    if not isinstance(snapshot, dict) or len(snapshot) > 4:
        raise ValueError("Invalid desktop credentials.")
    for provider, value in snapshot.items():
        if provider not in API_KEY_SETTINGS_FIELDS or not isinstance(value, str) or not 1 <= len(value) <= 8192:
            raise ValueError("Invalid desktop credentials.")
        if any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value):
            raise ValueError("Invalid desktop credentials.")
    for provider, field in API_KEY_SETTINGS_FIELDS.items():
        setattr(settings, field, snapshot.get(provider, ""))
    reset_provider_registry_cache()
    return {"status": "applied", "configuredProviders": sorted(snapshot)}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _utc_now_naive() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _mask_secret(value: str, fallback_last_four: Optional[str] = None) -> Optional[str]:
    last_four = (value[-4:] if value else fallback_last_four) or ""
    return f"{'*' * 8}{last_four}" if last_four else None


def _validate_provider_kind(kind: str) -> ProviderKind:
    try:
        return ProviderKind(kind)
    except ValueError as exc:
        valid = ", ".join(item.value for item in ProviderKind)
        raise HTTPException(422, f"Unknown AI capability '{kind}'. Expected one of: {valid}") from exc


def _validate_mode(value: str, field_name: str) -> str:
    try:
        return parse_processing_mode(value, field_name=field_name).value
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def _validate_mode_order(values: list[str], field_name: str) -> list[str]:
    return [_validate_mode(value, field_name) for value in values]


def _default_capabilities() -> dict[str, dict[str, Any]]:
    return {
        ProviderKind.TRANSCRIPTION.value: {
            "mode": settings.AI_TRANSCRIPTION_MODE,
            "api_provider_id": settings.AI_TRANSCRIPTION_API_PROVIDER_ID or settings.ASR_PROVIDER.lower(),
            "local_provider_id": settings.AI_TRANSCRIPTION_LOCAL_PROVIDER_ID or "whisper-cpp",
            "fallback_enabled": settings.AI_PROVIDER_FALLBACK_ENABLED,
            "hybrid_fallback_order": [
                mode.value for mode in DEFAULT_HYBRID_FALLBACK_ORDER[ProviderKind.TRANSCRIPTION]
            ],
        },
        ProviderKind.CHAT.value: {
            "mode": settings.AI_CHAT_MODE,
            "api_provider_id": "deepseek-chat",
            "local_provider_id": None,
            "fallback_enabled": settings.AI_PROVIDER_FALLBACK_ENABLED,
            "hybrid_fallback_order": [
                mode.value for mode in DEFAULT_HYBRID_FALLBACK_ORDER[ProviderKind.CHAT]
            ],
        },
        ProviderKind.EMBEDDING.value: {
            "mode": settings.AI_EMBEDDING_MODE,
            "api_provider_id": "openai-embeddings",
            "local_provider_id": None,
            "fallback_enabled": settings.AI_PROVIDER_FALLBACK_ENABLED,
            "hybrid_fallback_order": [
                mode.value for mode in DEFAULT_HYBRID_FALLBACK_ORDER[ProviderKind.EMBEDDING]
            ],
        },
        ProviderKind.VISION.value: {
            "mode": settings.AI_VISION_MODE,
            "api_provider_id": "vision-unconfigured",
            "local_provider_id": None,
            "fallback_enabled": settings.AI_PROVIDER_FALLBACK_ENABLED,
            "hybrid_fallback_order": [
                mode.value for mode in DEFAULT_HYBRID_FALLBACK_ORDER[ProviderKind.VISION]
            ],
        },
        ProviderKind.LOCAL_RUNTIME.value: {
            "mode": settings.AI_LOCAL_RUNTIME_MODE,
            "api_provider_id": None,
            "local_provider_id": "local-runtime-unconfigured",
            "fallback_enabled": settings.AI_PROVIDER_FALLBACK_ENABLED,
            "hybrid_fallback_order": [
                mode.value for mode in DEFAULT_HYBRID_FALLBACK_ORDER[ProviderKind.LOCAL_RUNTIME]
            ],
        },
    }


def _default_api_keys() -> dict[str, dict[str, Any]]:
    return {
        provider: {
            "source": "env",
            "env_var": env_var,
            "updated_at": None,
        }
        for provider, env_var in API_KEY_ENV_VARS.items()
    }


def _default_local_model_paths() -> dict[str, Optional[str]]:
    return {
        ProviderKind.TRANSCRIPTION.value: (
            settings.WHISPER_CPP_MODEL_PATH
            or settings.LOCAL_TRANSCRIPTION_MODEL_PATH
            or None
        ),
        ProviderKind.CHAT.value: settings.LOCAL_CHAT_MODEL_PATH or None,
        ProviderKind.EMBEDDING.value: settings.LOCAL_EMBEDDING_MODEL_PATH or None,
        ProviderKind.VISION.value: settings.LOCAL_VISION_MODEL_PATH or None,
        ProviderKind.LOCAL_RUNTIME.value: settings.LOCAL_RUNTIME_PATH or None,
    }


def _default_local_model_ids() -> dict[str, Optional[str]]:
    return {
        ProviderKind.TRANSCRIPTION.value: normalize_whisper_cpp_model_id(
            settings.WHISPER_CPP_MODEL_ID
            or settings.LOCAL_TRANSCRIPTION_MODEL_ID
            or "small"
        ),
    }


def _stored_local_model_paths(record: AppAISettings) -> dict[str, Optional[str]]:
    return {
        key: value
        for key, value in (record.local_model_paths_json or {}).items()
        if key != LOCAL_MODEL_IDS_KEY
    }


def _stored_local_model_ids(record: AppAISettings) -> dict[str, Optional[str]]:
    stored_ids = (record.local_model_paths_json or {}).get(LOCAL_MODEL_IDS_KEY)
    if isinstance(stored_ids, dict):
        return {
            key: (
                normalize_whisper_cpp_model_id(value)
                if key == ProviderKind.TRANSCRIPTION.value and value
                else value
            )
            for key, value in stored_ids.items()
        }
    return _default_local_model_ids()


def _persist_local_model_state(
    record: AppAISettings,
    *,
    paths: Optional[dict[str, Optional[str]]] = None,
    model_ids: Optional[dict[str, Optional[str]]] = None,
) -> None:
    current_paths = _stored_local_model_paths(record) or _default_local_model_paths()
    current_ids = _stored_local_model_ids(record) or _default_local_model_ids()
    if paths is not None:
        current_paths.update(paths)
    if model_ids is not None:
        current_ids.update(model_ids)
    record.local_model_paths_json = {
        **current_paths,
        LOCAL_MODEL_IDS_KEY: current_ids,
    }


def _encrypt_secret(secret: str) -> str:
    if not settings.APP_SETTINGS_SECRET_KEY:
        raise HTTPException(
            422,
            "APP_SETTINGS_SECRET_KEY must be configured before storing API keys in the database.",
        )

    try:
        from cryptography.fernet import Fernet
    except ImportError as exc:
        raise HTTPException(
            500,
            "cryptography is required to store encrypted API keys. Install backend requirements.",
        ) from exc

    try:
        fernet = Fernet(settings.APP_SETTINGS_SECRET_KEY.encode("utf-8"))
    except Exception as exc:
        raise HTTPException(500, "APP_SETTINGS_SECRET_KEY is not a valid Fernet key.") from exc

    return fernet.encrypt(secret.encode("utf-8")).decode("utf-8")


def _decrypt_secret(encrypted_secret: str) -> Optional[str]:
    if not encrypted_secret or not settings.APP_SETTINGS_SECRET_KEY:
        return None

    try:
        from cryptography.fernet import Fernet

        fernet = Fernet(settings.APP_SETTINGS_SECRET_KEY.encode("utf-8"))
        return fernet.decrypt(encrypted_secret.encode("utf-8")).decode("utf-8")
    except Exception:
        return None


async def get_or_create_ai_settings(db: AsyncSession) -> AppAISettings:
    record = await db.get(AppAISettings, DEFAULT_SETTINGS_ID)
    if record:
        return record

    insert_settings = sqlite_insert if db.get_bind().dialect.name == "sqlite" else postgresql_insert
    insert_default = insert_settings(AppAISettings).values(
        id=DEFAULT_SETTINGS_ID,
        preferred_processing_mode=settings.AI_PROCESSING_MODE,
        fallback_enabled=settings.AI_PROVIDER_FALLBACK_ENABLED,
        capabilities_json=_default_capabilities(),
        api_keys_json=_default_api_keys(),
        local_model_paths_json={
            **_default_local_model_paths(),
            LOCAL_MODEL_IDS_KEY: _default_local_model_ids(),
        },
        domain_terms_json=settings.domain_terms_list,
    )
    await db.execute(insert_default.on_conflict_do_nothing(index_elements=[AppAISettings.id]))
    return await db.get_one(AppAISettings, DEFAULT_SETTINGS_ID)


def apply_settings_record(record: AppAISettings) -> None:
    """Overlay persisted settings onto the existing env-backed settings object."""
    settings.AI_PROCESSING_MODE = record.preferred_processing_mode
    settings.AI_PROVIDER_FALLBACK_ENABLED = bool(record.fallback_enabled)
    settings.DOMAIN_TERMS = json.dumps(record.domain_terms_json or [])

    capabilities = record.capabilities_json or {}
    mode_fields = {
        ProviderKind.TRANSCRIPTION.value: "AI_TRANSCRIPTION_MODE",
        ProviderKind.CHAT.value: "AI_CHAT_MODE",
        ProviderKind.EMBEDDING.value: "AI_EMBEDDING_MODE",
        ProviderKind.VISION.value: "AI_VISION_MODE",
        ProviderKind.LOCAL_RUNTIME.value: "AI_LOCAL_RUNTIME_MODE",
    }
    for kind, field_name in mode_fields.items():
        capability = capabilities.get(kind) or {}
        mode = capability.get("mode")
        if mode:
            setattr(settings, field_name, mode)

    transcription_provider = (capabilities.get(ProviderKind.TRANSCRIPTION.value) or {}).get("api_provider_id")
    if transcription_provider:
        settings.ASR_PROVIDER = transcription_provider
        settings.AI_TRANSCRIPTION_API_PROVIDER_ID = transcription_provider

    transcription_capability = capabilities.get(ProviderKind.TRANSCRIPTION.value) or {}
    settings.AI_TRANSCRIPTION_LOCAL_PROVIDER_ID = (
        transcription_capability.get("local_provider_id") or "whisper-cpp"
    )
    if "fallback_enabled" in transcription_capability:
        settings.AI_TRANSCRIPTION_FALLBACK_ENABLED = bool(
            transcription_capability.get("fallback_enabled")
        )
    fallback_order = transcription_capability.get("hybrid_fallback_order") or []
    if fallback_order:
        settings.AI_TRANSCRIPTION_HYBRID_FALLBACK_ORDER = ",".join(fallback_order)

    local_paths = _stored_local_model_paths(record)
    local_model_ids = _stored_local_model_ids(record)
    if settings.is_native_desktop:
        # Runtime/model/root paths belong to the activated Desktop component,
        # including an explicitly absent binding; persisted manual paths cannot
        # replace them when a catalogue or startup reloads AI preferences.
        from desktop_native.model_manager import apply_native_selection
        try:
            apply_native_selection(settings)
        except (RuntimeError, OSError, ValueError):
            # Missing mandatory component remains visible to runtime health.
            settings.LOCAL_TRANSCRIPTION_MODEL_ID = "small"
            settings.LOCAL_TRANSCRIPTION_MODEL_PATH = settings.WHISPER_CPP_MODEL_PATH or ""
    else:
        settings.LOCAL_TRANSCRIPTION_MODEL_PATH = local_paths.get(ProviderKind.TRANSCRIPTION.value) or ""
        settings.WHISPER_CPP_MODEL_PATH = settings.LOCAL_TRANSCRIPTION_MODEL_PATH
        selected_transcription_model_id = local_model_ids.get(ProviderKind.TRANSCRIPTION.value) or "small"
        settings.LOCAL_TRANSCRIPTION_MODEL_ID = normalize_whisper_cpp_model_id(selected_transcription_model_id)
        settings.WHISPER_CPP_MODEL_ID = settings.LOCAL_TRANSCRIPTION_MODEL_ID
    settings.LOCAL_CHAT_MODEL_PATH = local_paths.get(ProviderKind.CHAT.value) or ""
    settings.LOCAL_EMBEDDING_MODEL_PATH = local_paths.get(ProviderKind.EMBEDDING.value) or ""
    settings.LOCAL_VISION_MODEL_PATH = local_paths.get(ProviderKind.VISION.value) or ""
    settings.LOCAL_RUNTIME_PATH = local_paths.get(ProviderKind.LOCAL_RUNTIME.value) or ""
    if not settings.is_native_desktop and settings.LOCAL_RUNTIME_PATH:
        settings.WHISPER_CPP_BINARY_PATH = settings.LOCAL_RUNTIME_PATH

    if settings.is_native_desktop:
        # Persisted Docker/environment keys never replace controller-owned secrets.
        return

    for provider, entry in (record.api_keys_json or {}).items():
        settings_field = API_KEY_SETTINGS_FIELDS.get(provider)
        if not settings_field:
            continue

        if entry.get("source") == "encrypted_db":
            decrypted = _decrypt_secret(entry.get("encrypted_value", ""))
            if decrypted:
                setattr(settings, settings_field, decrypted)
        elif entry.get("source") == "env" and entry.get("env_var"):
            env_value = os.getenv(entry["env_var"])
            if env_value:
                setattr(settings, settings_field, env_value)


def reset_provider_registry_cache() -> None:
    try:
        from providers.defaults import reset_provider_registry

        reset_provider_registry()
    except Exception:
        pass


async def load_and_apply_persisted_ai_settings(db: AsyncSession) -> AppAISettings:
    record = await get_or_create_ai_settings(db)
    apply_settings_record(record)
    reset_provider_registry_cache()
    return record


def settings_response(record: AppAISettings) -> AppSettingsResponse:
    capabilities = {
        kind: AICapabilitySettings(**payload)
        for kind, payload in (record.capabilities_json or {}).items()
    }

    if settings.is_native_desktop:
        api_keys = {provider: _api_key_status(provider, {}) for provider in API_KEY_SETTINGS_FIELDS}
    else:
        api_keys = {
            provider: _api_key_status(provider, payload)
            for provider, payload in (record.api_keys_json or {}).items()
        }

    local_paths = dict(_stored_local_model_paths(record))
    local_model_ids = dict(_stored_local_model_ids(record))
    if settings.is_native_desktop:
        # Present current activated bindings without mutating the persisted row.
        from desktop_native.model_manager import apply_native_selection
        try:
            selected = apply_native_selection(settings)
        except (RuntimeError, OSError, ValueError):
            selected = {"model_id": "small", "file_path": settings.WHISPER_CPP_MODEL_PATH or None}
        local_paths[ProviderKind.TRANSCRIPTION.value] = selected["file_path"]
        local_model_ids[ProviderKind.TRANSCRIPTION.value] = selected["model_id"]

    return AppSettingsResponse(
        asr_provider=settings.ASR_PROVIDER,
        agent2_model=settings.AGENT2_MODEL,
        agent3_model=settings.AGENT3_MODEL,
        agent5_model=settings.AGENT5_MODEL,
        embedding_model=settings.EMBEDDING_MODEL,
        domain_terms=record.domain_terms_json or [],
        preferred_processing_mode=record.preferred_processing_mode,
        fallback_enabled=record.fallback_enabled,
        capabilities=capabilities,
        api_keys=api_keys,
        local_model_paths=local_paths,
        local_model_ids=local_model_ids,
    )


def _api_key_status(provider: str, entry: dict[str, Any]) -> APIKeyStatus:
    if settings.is_native_desktop:
        has_key = bool(getattr(settings, API_KEY_SETTINGS_FIELDS[provider], ""))
        return APIKeyStatus(provider=provider, source="desktop", env_var=None, has_key=has_key,
                            display_value="********" if has_key else None, updated_at=None)

    source = entry.get("source", "env")
    env_var = entry.get("env_var") or API_KEY_ENV_VARS.get(provider)
    env_value = os.getenv(env_var or "")

    if source == "encrypted_db":
        has_key = bool(entry.get("encrypted_value"))
        display_value = _mask_secret("", entry.get("last_four"))
    else:
        has_key = bool(env_value)
        display_value = _mask_secret(env_value)

    return APIKeyStatus(
        provider=provider,
        source=source,
        env_var=env_var,
        has_key=has_key,
        display_value=display_value,
        updated_at=entry.get("updated_at"),
    )


async def update_ai_settings(
    db: AsyncSession,
    request: AppSettingsUpdateRequest,
) -> AppSettingsResponse:
    if settings.is_native_desktop:
        if request.api_keys:
            raise HTTPException(status.HTTP_409_CONFLICT, "Desktop credentials are managed by secure Desktop storage.")
        detail = (
            "Native runtime paths are protected. Activate an owned verified model before saving its selected ID/path; "
            "prepare or repair the Whisper component if its mandatory binding is missing."
        )
        from desktop_native.model_manager import get_native_model_store
        try:
            selected = get_native_model_store(settings).selection()
        except (RuntimeError, OSError, ValueError):
            selected = {"model_id": "small", "file_path": settings.WHISPER_CPP_MODEL_PATH or ""}
        requested_paths = request.local_model_paths or {}
        transcription = ProviderKind.TRANSCRIPTION.value
        local_runtime = ProviderKind.LOCAL_RUNTIME.value

        def path_value(value: Optional[str]) -> str:
            return value.strip() if isinstance(value, str) else ""

        if transcription in requested_paths and path_value(requested_paths[transcription]) != path_value(selected["file_path"]):
            raise HTTPException(status.HTTP_409_CONFLICT, detail)
        if local_runtime in requested_paths and path_value(requested_paths[local_runtime]) not in {
            path_value(settings.LOCAL_RUNTIME_PATH), path_value(settings.WHISPER_CPP_BINARY_PATH),
        }:
            raise HTTPException(status.HTTP_409_CONFLICT, detail)
        if transcription in (request.local_model_ids or {}) and request.local_model_ids[transcription] != selected["model_id"]:
            raise HTTPException(status.HTTP_409_CONFLICT, detail)

    # Reject native binding changes before even creating or mutating a row.
    record = await get_or_create_ai_settings(db)

    if request.preferred_processing_mode is not None:
        record.preferred_processing_mode = _validate_mode(
            request.preferred_processing_mode,
            "preferred_processing_mode",
        )

    if request.fallback_enabled is not None:
        record.fallback_enabled = request.fallback_enabled

    if request.capabilities:
        capabilities = dict(record.capabilities_json or _default_capabilities())
        for kind, update in request.capabilities.items():
            provider_kind = _validate_provider_kind(kind)
            existing = dict(capabilities.get(kind) or {})
            update_data = update.model_dump(exclude_unset=True)

            if "mode" in update_data and update_data["mode"] is not None:
                update_data["mode"] = _validate_mode(update_data["mode"], f"capabilities.{kind}.mode")

            if "hybrid_fallback_order" in update_data and update_data["hybrid_fallback_order"] is not None:
                update_data["hybrid_fallback_order"] = _validate_mode_order(
                    update_data["hybrid_fallback_order"],
                    f"capabilities.{kind}.hybrid_fallback_order",
                )

            existing.update(update_data)
            existing.setdefault("mode", ProcessingMode.HYBRID.value)
            existing.setdefault("fallback_enabled", record.fallback_enabled)
            existing.setdefault(
                "hybrid_fallback_order",
                [mode.value for mode in DEFAULT_HYBRID_FALLBACK_ORDER[provider_kind]],
            )
            capabilities[kind] = existing
        record.capabilities_json = capabilities

    if request.local_model_paths:
        local_paths = dict(_stored_local_model_paths(record) or _default_local_model_paths())
        for kind, path in request.local_model_paths.items():
            _validate_provider_kind(kind)
            local_paths[kind] = path.strip() if isinstance(path, str) and path.strip() else None
        _persist_local_model_state(record, paths=local_paths)

    if request.local_model_ids:
        model_ids = dict(_stored_local_model_ids(record) or _default_local_model_ids())
        for kind, model_id in request.local_model_ids.items():
            _validate_provider_kind(kind)
            normalized = model_id.strip() if isinstance(model_id, str) and model_id.strip() else None
            if kind == ProviderKind.TRANSCRIPTION.value and normalized:
                normalized = normalize_whisper_cpp_model_id(normalized)
            model_ids[kind] = normalized
        _persist_local_model_state(record, model_ids=model_ids)

    if request.api_keys:
        api_keys = dict(record.api_keys_json or _default_api_keys())
        for provider, update in request.api_keys.items():
            if provider not in API_KEY_ENV_VARS:
                valid = ", ".join(sorted(API_KEY_ENV_VARS))
                raise HTTPException(422, f"Unknown API key provider '{provider}'. Expected one of: {valid}")

            existing = dict(api_keys.get(provider) or {})
            if update.clear:
                api_keys[provider] = {
                    "source": "env",
                    "env_var": update.env_var or API_KEY_ENV_VARS[provider],
                    "updated_at": _utc_now(),
                }
                continue

            if update.use_env or update.env_var:
                api_keys[provider] = {
                    "source": "env",
                    "env_var": update.env_var or API_KEY_ENV_VARS[provider],
                    "updated_at": _utc_now(),
                }
                continue

            if update.api_key is not None:
                api_key = update.api_key.strip()
                if not api_key:
                    api_keys[provider] = {
                        "source": "env",
                        "env_var": API_KEY_ENV_VARS[provider],
                        "updated_at": _utc_now(),
                    }
                else:
                    api_keys[provider] = {
                        "source": "encrypted_db",
                        "encrypted_value": _encrypt_secret(api_key),
                        "fingerprint": sha256(api_key.encode("utf-8")).hexdigest()[:12],
                        "last_four": api_key[-4:],
                        "updated_at": _utc_now(),
                    }
                continue

            api_keys[provider] = existing
        record.api_keys_json = api_keys

    if request.domain_terms is not None:
        record.domain_terms_json = request.domain_terms[:100]

    record.updated_at = _utc_now_naive()
    await db.flush()
    apply_settings_record(record)
    reset_provider_registry_cache()
    return settings_response(record)
