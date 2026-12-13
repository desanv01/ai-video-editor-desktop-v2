"""Deterministic project preflight/readiness checks.

The checks intentionally report configured versus usable capabilities without
making network calls or returning secrets.  A provider warning does not block
manual transcript/segment editing; source and storage blockers do.
"""

from __future__ import annotations

import os
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from services.product_workflow import WorkflowState, map_legacy_status, workflow_label
from services.upload_limits import max_upload_size_bytes, upload_limit_label


SUPPORTED_VIDEO_EXTENSIONS = frozenset(
    {".mp4", ".mpeg", ".mpg", ".mov", ".avi", ".webm", ".mkv"}
)


def _issue(code: str, message: str, remediation: str, *, severity: str = "blocker") -> dict[str, Any]:
    return {
        "code": code,
        "message": message,
        "remediation": remediation,
        "severity": severity,
    }


def _path_capability(value: object, *, label: str) -> dict[str, Any]:
    path = str(value or "").strip()
    configured = bool(path)
    usable = configured and Path(path).is_file()
    return {
        "id": label.lower().replace(" ", "_"),
        "label": label,
        "configured": configured,
        "usable": usable,
        "status": "usable" if usable else "configured" if configured else "unavailable",
        "detail": str(Path(path)) if configured else f"{label} is not configured",
    }


def _api_capability(provider_id: str, label: str, key: object, model: object) -> dict[str, Any]:
    configured = bool(str(key or "").strip())
    return {
        "id": provider_id,
        "label": label,
        "configured": configured,
        "usable": configured,
        "status": "usable" if configured else "unavailable",
        "model": str(model or "") or None,
        "detail": "API key is present; live connection is tested only on explicit user request."
        if configured
        else "No API key is configured.",
    }


def build_system_readiness(settings: Any, *, native_runtime: Any = None) -> dict[str, Any]:
    storage_root = Path(str(getattr(settings, "APP_STORAGE_ROOT", "") or getattr(settings, "UPLOAD_PATH", ".")))
    storage_root.mkdir(parents=True, exist_ok=True)
    usage = shutil.disk_usage(storage_root)
    min_free = int(getattr(settings, "UPLOAD_MIN_FREE_SPACE_BYTES", 0) or 0)
    storage = {
        "root": str(storage_root),
        "exists": storage_root.exists(),
        "writable": os.access(storage_root, os.W_OK),
        "free_bytes": usage.free,
        "total_bytes": usage.total,
        "required_free_bytes": min_free,
        "enough_free_space": usage.free >= min_free,
    }
    capabilities = {
        "transcription_api": _api_capability(
            str(getattr(settings, "ASR_PROVIDER", "transcription")),
            "Transcription API",
            getattr(settings, "MISTRAL_API_KEY", "") or getattr(settings, "OPENAI_API_KEY", ""),
            getattr(settings, "VOXTRAL_MODEL", "") or getattr(settings, "WHISPER_MODEL", ""),
        ),
        "chat_api": _api_capability(
            "chat",
            "Chat / planning API",
            getattr(settings, "DEEPSEEK_API_KEY", "") or getattr(settings, "OPENAI_API_KEY", ""),
            getattr(settings, "AGENT5_MODEL", ""),
        ),
        "embedding_api": _api_capability(
            "embeddings",
            "Embedding API",
            getattr(settings, "OPENAI_API_KEY", ""),
            getattr(settings, "EMBEDDING_MODEL", ""),
        ),
        "ffmpeg": {
            "id": "ffmpeg",
            "label": "FFmpeg media tools",
            "configured": True,
            "usable": bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
            or bool(getattr(settings, "FFMPEG_BINARY_PATH", "") and getattr(settings, "FFPROBE_BINARY_PATH", "")),
            "status": "usable" if (shutil.which("ffmpeg") and shutil.which("ffprobe")) or (getattr(settings, "FFMPEG_BINARY_PATH", "") and getattr(settings, "FFPROBE_BINARY_PATH", "")) else "unavailable",
            "detail": "FFmpeg and FFprobe are available."
            if (shutil.which("ffmpeg") and shutil.which("ffprobe"))
            else "FFmpeg/FFprobe are not available on the configured runtime path.",
        },
        "local_transcription": _path_capability(
            getattr(settings, "WHISPER_CPP_MODEL_PATH", "")
            or getattr(settings, "LOCAL_TRANSCRIPTION_MODEL_PATH", ""),
            label="Local transcription model",
        ),
        "local_runtime": _path_capability(
            getattr(settings, "WHISPER_CPP_BINARY_PATH", ""),
            label="Local model runtime",
        ),
    }
    if native_runtime is not None:
        ffmpeg_ready = bool(getattr(getattr(native_runtime, "ffmpeg_probe", None), "ready", False))
        whisper_ready = bool(getattr(native_runtime, "model_state", {}).get("ready"))
        capabilities["ffmpeg"].update(
            usable=ffmpeg_ready,
            status="usable" if ffmpeg_ready else "unavailable",
            detail="FFmpeg passed the native media probe." if ffmpeg_ready else "FFmpeg media probe has not passed.",
        )
        for key in ("local_transcription", "local_runtime"):
            capability = capabilities[key]
            capability.update(
                usable=whisper_ready,
                status="usable" if whisper_ready else "configured" if capability["configured"] else "unavailable",
                detail="Whisper and its model passed a joint startup probe."
                if whisper_ready else "Verify the managed Whisper component in Local Models.",
            )
        for key in ("transcription_api", "chat_api", "embedding_api"):
            capability = capabilities[key]
            capability.update(usable=False, status="configured" if capability["configured"] else "unavailable")
    blockers: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    if not storage["writable"]:
        blockers.append(_issue("STORAGE_NOT_WRITABLE", "Application storage is not writable.", "Choose a writable per-user storage location."))
    if not storage["enough_free_space"]:
        warnings.append(_issue("LOW_DISK_SPACE", "Available storage is below the recommended safety margin.", "Free disk space before importing a large source.", severity="warning"))
    if not capabilities["ffmpeg"]["usable"]:
        warnings.append(_issue("MEDIA_TOOLS_UNAVAILABLE", "Media tools are not ready for analysis/export.", "Activate the desktop media component or install FFmpeg in the Docker environment.", severity="warning"))
    if not any(cap["usable"] for key, cap in capabilities.items() if key not in {"ffmpeg", "local_runtime"}):
        warnings.append(_issue("AI_PROVIDER_UNAVAILABLE", "No AI provider is currently usable.", "Configure a cloud provider or local transcription/model runtime. Manual editing remains available.", severity="warning"))
    return {
        "schema_version": "phase8.product-readiness.v1",
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "mode": "native" if getattr(settings, "is_native_desktop", False) else "docker",
        "ready": not blockers,
        "storage": storage,
        "capabilities": capabilities,
        "required_actions": [issue["remediation"] for issue in blockers],
        "blockers": blockers,
        "warnings": warnings,
    }


def build_project_readiness(
    project: Any,
    *,
    video: Any | None,
    assets: list[Any] | None,
    settings: Any,
    native_runtime: Any = None,
) -> dict[str, Any]:
    assets = list(assets or [])
    primary_asset = next((asset for asset in assets if getattr(asset, "is_primary", False)), None)
    primary_asset = primary_asset or next((asset for asset in assets if str(getattr(asset, "role", "")) in {"primary", "ProjectAssetRole.PRIMARY"}), None)
    source_path = getattr(video, "file_path", None) or getattr(primary_asset, "file_path", None)
    filename = getattr(video, "original_filename", None) or getattr(primary_asset, "original_filename", None)
    extension = Path(filename or source_path or "").suffix.lower()
    file_size = getattr(video, "file_size_bytes", None) or getattr(primary_asset, "file_size_bytes", None)
    duration = getattr(video, "duration_seconds", None) or getattr(primary_asset, "duration_seconds", None)
    metadata = dict(getattr(primary_asset, "metadata_json", None) or {})
    blockers: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    try:
        source_bytes = Path(str(source_path)).stat().st_size if source_path and Path(str(source_path)).is_file() else None
    except OSError:
        source_bytes = None
    if not source_path:
        blockers.append(_issue("SOURCE_REQUIRED", "Add a primary video source before analysis.", "Import a video or create a native import session."))
    elif source_bytes is None:
        blockers.append(_issue("SOURCE_MISSING", "The primary source file is not available at its stored path.", "Repair the source or import it again."))
    elif source_bytes == 0 or (file_size and int(file_size) != source_bytes):
        blockers.append(_issue("SOURCE_CHANGED", "The source file differs from the imported copy.",
                               "Import the source again to verify the current file."))
    if extension and extension not in SUPPORTED_VIDEO_EXTENSIONS:
        blockers.append(_issue("SOURCE_FORMAT_UNSUPPORTED", f"{extension} is not a supported video format.", f"Use one of: {', '.join(sorted(SUPPORTED_VIDEO_EXTENSIONS))}."))
    if file_size is not None and int(file_size) > max_upload_size_bytes(settings):
        blockers.append(_issue("SOURCE_TOO_LARGE", f"The source exceeds the {upload_limit_label(settings)} upload limit.", "Choose a smaller source or adjust the configured upload limit."))
    if source_bytes and (duration is None or float(duration) <= 0):
        warnings.append(_issue("MEDIA_DURATION_UNKNOWN", "The source duration has not been detected yet.", "Run media validation before analysis.", severity="warning"))
    if duration is not None and float(duration) > 24 * 60 * 60:
        warnings.append(_issue("MEDIA_LONG_SOURCE", "This source is longer than 24 hours.", "Consider splitting it into smaller project sources.", severity="warning"))

    native = bool(getattr(settings, "is_native_desktop", False))
    system = build_system_readiness(settings, native_runtime=native_runtime)
    mode = getattr(settings, "AI_TRANSCRIPTION_MODE", "api")
    order = [v.strip() for v in getattr(settings, "AI_TRANSCRIPTION_HYBRID_FALLBACK_ORDER", "local,api").split(",")]
    order = [v for v in dict.fromkeys(order) if v in ("api", "local")] or ["local", "api"]
    fallback = getattr(settings, "AI_TRANSCRIPTION_FALLBACK_ENABLED", None)
    if fallback is None:
        fallback = getattr(settings, "AI_PROVIDER_FALLBACK_ENABLED", True)
    if mode != "hybrid":
        order = [mode]
    elif not fallback:
        order = order[:1]
    provider = getattr(settings, "AI_TRANSCRIPTION_API_PROVIDER_ID", "") or getattr(settings, "ASR_PROVIDER", "voxtral")
    route = {
        "mode": mode, "order": order, "api_provider": provider,
        "local_model": getattr(settings, "LOCAL_TRANSCRIPTION_MODEL_ID", "small"),
        "fallback_enabled": len(order) > 1,
    }
    if native:
        # A credential for a different API cannot qualify the selected route.
        caps = system["capabilities"]
        caps["chat_api"]["provider"] = getattr(settings, "AI_CHAT_API_PROVIDER_ID", "") or "deepseek-chat"
        caps["embedding_api"]["provider"] = "openai-embeddings"
        caps["transcription_api"].update(provider=provider, model=(
            getattr(settings, "WHISPER_MODEL", "whisper-1") if provider == "whisper"
            else getattr(settings, "VOXTRAL_MODEL", "voxtral-mini-latest")))
        if "deepseek" in str(caps["chat_api"]["provider"]):
            caps["chat_api"]["model"] = " / ".join(dict.fromkeys([
                getattr(settings, "AGENT2_MODEL", "deepseek-flash"),
                getattr(settings, "AGENT5_MODEL", "deepseek-v4-pro")]))
        for key, secret in (
            ("transcription_api", "MISTRAL_API_KEY" if provider == "voxtral" else "OPENAI_API_KEY"),
            ("chat_api", "OPENAI_API_KEY" if "openai" in str(getattr(settings, "AI_CHAT_API_PROVIDER_ID", "")) else "DEEPSEEK_API_KEY"),
            ("embedding_api", "OPENAI_API_KEY"),
        ):
            configured = bool(str(getattr(settings, secret, "") or "").strip())
            caps[key].update(configured=configured, usable=False,
                             status="configured" if configured else "unavailable",
                             detail="Configured. Test the connection in Settings." if configured else "No key configured.")
        storage = system["storage"]
        # 16 kHz mono PCM plus headroom for analysis metadata. Export is separate.
        storage["estimated_work_bytes"] = int(max(0., float(duration or 0)) * 32000) + 128 * 1024**2
        storage["required_free_bytes"] = max(storage["required_free_bytes"], storage["estimated_work_bytes"])
        storage["enough_free_space"] = storage["free_bytes"] >= storage["required_free_bytes"]
        blockers.extend(system["blockers"])
        if not storage["enough_free_space"]:
            blockers.append(_issue("WORK_SPACE_LOW", "Insufficient room for analysis.", "Free disk space before processing."))
        if not caps["ffmpeg"]["usable"]:
            blockers.append(_issue("MEDIA_TOOLS_REQUIRED", "Media tools are unavailable.", "Repair FFmpeg in Workspace setup."))
        local_ready = caps["local_transcription"]["usable"] and caps["local_runtime"]["usable"]
        if not (("local" in order and local_ready) or ("api" in order and caps["transcription_api"]["configured"])):
            blockers.append(_issue("TRANSCRIPTION_REQUIRED", "No configured speech route is available.",
                                   "Check the selected transcription mode and model in Settings."))
    warnings.extend(system["warnings"])
    workflow_state = map_legacy_status(
        video_status=getattr(video, "status", None),
        project_status=getattr(project, "status", None),
        has_source=bool(source_path),
        has_edit_plan=bool(getattr(video, "edit_plan", None)),
        has_render_output=bool(getattr(video, "processed_video_path", None)),
    )
    if blockers and workflow_state in {WorkflowState.SOURCE_REQUIRED, WorkflowState.VALIDATING, WorkflowState.READY_FOR_ANALYSIS}:
        workflow_state = WorkflowState.SOURCE_REQUIRED if not source_path else WorkflowState.VALIDATING
    if not blockers and source_path and workflow_state == WorkflowState.SOURCE_REQUIRED:
        workflow_state = WorkflowState.READY_FOR_ANALYSIS
    required_actions: list[str] = [item["remediation"] for item in blockers]
    if not blockers and workflow_state == WorkflowState.READY_FOR_ANALYSIS:
        required_actions.append("Start analysis when the source and provider choices are ready.")
    if workflow_state == WorkflowState.REVIEW_SUGGESTIONS:
        required_actions.append("Review the suggestions, then choose an export preset.")
    if workflow_state in {WorkflowState.EXPORT_READY, WorkflowState.EDITING}:
        required_actions.append("Review the preview and export when satisfied.")

    duplicate_names = [
        str(getattr(asset, "original_filename", ""))
        for asset in assets
        if filename and getattr(asset, "original_filename", None) == filename
        and getattr(asset, "file_size_bytes", None) == file_size
    ]
    if len(duplicate_names) > 1:
        warnings.append(_issue("DUPLICATE_SOURCE", "A source with the same name and size is already in this project.", "Keep one copy or deliberately replace the primary source.", severity="warning"))

    materials = []
    for asset in assets:
        details = dict(getattr(asset, "metadata_json", None) or {})
        if not details.get("structure_inference_ready"):
            continue
        status = details.get("text_extraction_status") or "pending"
        materials.append({"asset_id": str(getattr(asset, "id", "")),
                          "filename": getattr(asset, "original_filename", None), "text_extraction_status": status})
    if any(item["text_extraction_status"] == "failed" for item in materials):
        warnings.append(_issue("MATERIAL_TEXT_UNAVAILABLE", "Text extraction failed for one or more materials.",
                               "Replace those files to improve automatic section planning.", severity="warning"))

    source_codes = {issue["code"] for issue in blockers if issue["code"].startswith("SOURCE_")}
    source_advisories = {issue["code"] for issue in warnings if issue["code"] in {
        "MEDIA_DURATION_UNKNOWN", "MEDIA_LONG_SOURCE", "DUPLICATE_SOURCE",
    }}
    project_status = getattr(project, "status", None)
    if str(getattr(project_status, "value", project_status)) == "importing" and not source_bytes:
        validation = "importing"
    elif not source_path:
        validation = "waiting_for_source"
    elif source_codes & {"SOURCE_CHANGED", "SOURCE_MISSING"}:
        validation = "revalidation_required"
    elif source_codes:
        validation = "blocked"
    elif source_advisories:
        validation = "advisory"
    else:
        validation = "verified"

    return {
        "schema_version": "phase8.project-readiness.v1",
        "transcription": route,
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "project_id": str(getattr(project, "id", "")),
        "video_id": str(getattr(video, "id", "")) if video else None,
        "workflow_state": workflow_state.value,
        "workflow_label": workflow_label(workflow_state),
        "ready": not blockers,
        "source": {
            "required": True,
            "valid": bool(source_path) and not source_codes,
            "validation_state": validation,
            "filename": filename,
            "path_available": source_bytes is not None,
            "extension": extension or None,
            "file_size_bytes": file_size,
            "supported_extensions": sorted(SUPPORTED_VIDEO_EXTENSIONS),
        },
        "media": {
            "duration_seconds": duration,
            "resolution": getattr(video, "resolution", None) or metadata.get("resolution"),
            "fps": getattr(video, "fps", None) or metadata.get("fps"),
            "metadata": metadata,
        },
        "materials": materials,
        "capabilities": system["capabilities"],
        "storage": system["storage"],
        "required_actions": required_actions,
        "blockers": blockers,
        "warnings": warnings,
        "manual_operations_available": True,
    }
