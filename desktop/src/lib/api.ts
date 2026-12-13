/**
 * API Client — communicates with the FastAPI backend.
 *
 * All backend calls go through this module.
 * The desktop app (Tauri) calls these functions from React components.
 */

import type {
  Video, VideoUploadResponse, Segment, EditPlan, TranscriptExportFormat, VideoExports,
  ProcessingStatus, QualityReport,
  ModeComparisonReport,
  RevalidationResult, SegmentAction, BackendAISettings,
  BackendAISettingsUpdate,
  TranscriptTimeline,
  TranscriptCutDecision, TranscriptCutDecisionRequest, TranscriptCutTrimUpdateRequest,
  TranscriptCutWordRestoreRequest,
  EditDecisionSync,
  CleanAnalyzeResult, CleanApplyResult, CleanProfileId,
  LocalTranscriptionModelCatalog, LocalTranscriptionModelDownload,
  LocalTranscriptionModelRemoveResult, NativeModelSelection,
  Project, ProjectAsset, ProjectAssetUploadResponse,
  ProjectAssetSyncUpdateRequest, ProjectAssetMetadataUpdateRequest, ProjectAssetUploadType,
  ProjectCreateRequest, ProjectDetail, ProjectSourceSyncPlan,
  ProjectUpdateRequest,
  TopicSegmentationResult,
  AnnotationActionUpdate,
  CaptionPolicyUpdate,
  EndCardActionUpdate,
  EducationalOverlayActionUpdate,
  LayoutCueUpdate,
  ExportPresetCatalog,
  AppStorageLayout,
  NativeImportProgress,
  NativeImportResult,
  PrimaryImportChunkResponse,
  PrimaryImportInitSession,
  PrimaryImportStatus,
  ApprovePlanResponse,
  RenderCancelResponse,
  SemanticRenderPlan,
  SectionClipExportManifest,
  SlideCue,
  EditorialBlock,
  ProductReadiness,
  ProjectReadiness,
  UnifiedJob,
  ProviderConnectionTestResult,
} from "../types/api";
import type {
  ActivationMetadataInspection,
  DesktopV2BootstrapResult,
  DiagnosticSnapshotResult,
  ResolvedDesktopPaths,
  SafeLogDirectoryResult,
  ShellInfo,
  SupervisorDiagnostics,
  SupervisorStatus,
} from "../desktopV2";

import { readWorkspacePreferences } from "../workspacePreferences";
import type {
  ExportSaveProgress, RenderedExportInfo, SaveExportsResult,
} from "../../../contracts/rebuild/desktop";

const ELECTRON_RUNTIME = typeof window !== "undefined" && Boolean(window.aiveDesktop);
let BASE_URL = ELECTRON_RUNTIME ? "aive://app/api/v1" : "http://localhost:8000/api/v1";
let NATIVE_BRIDGE_ENABLED = false;
const DEFAULT_TIMEOUT_MS = 30_000;
const APPROVAL_TIMEOUT_MS = 10 * 60_000;
const VIDEO_UPLOAD_TIMEOUT_MS = 60 * 60_000;
const MATERIAL_UPLOAD_TIMEOUT_MS = 90_000;
const PRIMARY_BROWSER_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

export class ApiClientError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly remediation: string | null;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { status?: number | null; code?: string; remediation?: string | null; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "ApiClientError";
    this.status = options.status ?? null;
    this.code = options.code ?? "API_ERROR";
    this.remediation = options.remediation ?? null;
    this.retryable = options.retryable ?? true;
  }
}

export function friendlyErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.remediation ? `${error.message} ${error.remediation}` : error.message;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  const lower = message.toLowerCase();
  if (lower.includes("failed to fetch") || lower.includes("networkerror") || lower.includes("load failed")) {
    return "The local backend is offline or not ready. Start the backend/desktop engine, then try again. Your project data is kept.";
  }
  if (lower.includes("abort") || lower.includes("cancel")) return "The operation was cancelled. You can resume it when ready.";
  return message.replace(/^Error:\s*/i, "") || "The operation could not be completed. Try again or open diagnostics.";
}

export function setBaseUrl(url: string) {
  if (ELECTRON_RUNTIME) return;
  BASE_URL = url.replace(/\/+$/, "") + "/api/v1";
}

export function getBackendBaseUrl(): string {
  return NATIVE_BRIDGE_ENABLED ? "bridge://engine" : BASE_URL.replace(/\/api\/v1$/, "");
}

export function setNativeBridgeEnabled(enabled: boolean): void {
  NATIVE_BRIDGE_ENABLED = !ELECTRON_RUNTIME && enabled;
}

export function isElectronDesktopRuntime(): boolean {
  return ELECTRON_RUNTIME;
}

export function isNativeBridgeEnabled(): boolean {
  return NATIVE_BRIDGE_ENABLED;
}

function resourceUrl(path: string): string {
  return NATIVE_BRIDGE_ENABLED ? `bridge://engine-resource${path}` : `${BASE_URL}${path}`;
}

export async function request<T>(path: string, options?: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const headers = new Headers(options?.headers);
  if (options?.body && !(options.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  let res: Response;
  try {
    res = await fetchWithTimeout(url, {
      ...options,
      headers,
    }, timeoutMs);
  } catch (error) {
    throw new ApiClientError(friendlyErrorMessage(error), { code: "BACKEND_UNAVAILABLE" });
  }

  if (!res.ok) {
    const body = await res.text();
    throw parseApiError(res.status, body, res.headers);
  }

  return res.json();
}

function parseApiError(status: number, body: string, headers?: Headers): ApiClientError {
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(body);
    if (candidate && typeof candidate === "object") parsed = candidate as Record<string, unknown>;
  } catch {
    // FastAPI/proxy errors may be plain text.
  }
  const detail = parsed?.detail;
  const detailObject = detail && typeof detail === "object" ? detail as Record<string, unknown> : null;
  const rawMessage = detailObject?.message ?? (typeof detail === "string" ? detail : parsed?.message ?? body);
  const message = String(rawMessage || "Request failed");
  const code = String(detailObject?.code ?? parsed?.code ?? headers?.get("X-AIVE-Error-Code") ?? `HTTP_${status}`);
  const remediation = detailObject?.remediation ?? parsed?.remediation ?? null;
  return new ApiClientError(message.slice(0, 500), {
    status,
    code,
    remediation: typeof remediation === "string" ? remediation : null,
    retryable: detailObject?.retryable !== false && parsed?.retryable !== false,
  });
}

async function fetchWithTimeout(url: string, options: RequestInit, timeoutMs: number): Promise<Response> {
  if (NATIVE_BRIDGE_ENABLED) {
    return nativeBridgeFetch(url, options, timeoutMs);
  }
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  const upstreamSignal = options.signal;
  const abortFromUpstream = () => controller.abort();

  if (upstreamSignal) {
    if (upstreamSignal.aborted) {
      controller.abort();
    } else {
      upstreamSignal.addEventListener("abort", abortFromUpstream, { once: true });
    }
  }

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      if (upstreamSignal?.aborted) {
        throw new Error("Request cancelled");
      }
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)} seconds`);
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
    upstreamSignal?.removeEventListener("abort", abortFromUpstream);
  }
}

type NativeBridgeResponse = {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
};

async function nativeBridgeFetch(url: string, options: RequestInit, timeoutMs: number): Promise<Response> {
  const { invoke } = await import("@tauri-apps/api/core");
  const parsed = new URL(url, window.location.href);
  const headers = new Headers(options.headers);
  let bodyBase64: string | undefined;
  let contentType = headers.get("Content-Type");

  if (options.body !== undefined && options.body !== null) {
    let bodyBytes: ArrayBuffer;
    if (typeof options.body === "string") {
      bodyBytes = new TextEncoder().encode(options.body).buffer;
    } else {
      const encodedRequest = new Request("http://desktop-v2-bridge.invalid", {
        method: options.method ?? "GET",
        headers,
        body: options.body as BodyInit,
      });
      bodyBytes = await encodedRequest.arrayBuffer();
      contentType = contentType ?? encodedRequest.headers.get("Content-Type");
    }
    const bodyView = new Uint8Array(bodyBytes);
    let binary = "";
    for (const byte of bodyView) binary += String.fromCharCode(byte);
    bodyBase64 = btoa(binary);
  }

  const invokePromise = invoke<NativeBridgeResponse>("engine_api_request", {
    request: {
      method: options.method ?? "GET",
      path: parsed.pathname + parsed.search,
      bodyBase64,
      contentType: contentType ?? undefined,
      timeoutMs,
    },
  });
  let timer: number | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(`Engine request timed out after ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
  });
  let result: NativeBridgeResponse;
  try {
    result = await Promise.race([invokePromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }

  const raw = atob(result.bodyBase64);
  const body = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) body[index] = raw.charCodeAt(index);
  return new Response(body, { status: result.status, headers: result.headers });
}

async function errorFromResponse(prefix: string, res: Response): Promise<Error> {
  const body = await res.text();
  const error = parseApiError(res.status, body, res.headers);
  return new ApiClientError(`${prefix}: ${error.message}`, {
    status: error.status,
    code: error.code,
    remediation: error.remediation,
    retryable: error.retryable,
  });
}

type BrowserPrimaryUploadCallbacks = {
  onProgress?: (payload: NativeImportProgress) => void;
  onSession?: (token: string) => void;
  signal?: AbortSignal;
};

type StoredBrowserUploadSession = {
  token: string;
  projectId: string;
  filename: string;
  fileSize: number;
  fileLastModified: number;
};

function browserUploadStorageKey(projectId: string, file: File): string {
  return `aive:browser-primary-upload:${projectId}:${file.name}:${file.size}:${file.lastModified}`;
}

function loadBrowserUploadSession(projectId: string, file: File): StoredBrowserUploadSession | null {
  try {
    const raw = window.localStorage.getItem(browserUploadStorageKey(projectId, file));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredBrowserUploadSession;
    if (parsed.projectId !== projectId || parsed.filename !== file.name || parsed.fileSize !== file.size) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveBrowserUploadSession(projectId: string, file: File, token: string): void {
  const payload: StoredBrowserUploadSession = {
    token,
    projectId,
    filename: file.name,
    fileSize: file.size,
    fileLastModified: file.lastModified,
  };
  window.localStorage.setItem(browserUploadStorageKey(projectId, file), JSON.stringify(payload));
}

function clearBrowserUploadSession(projectId: string, file: File): void {
  window.localStorage.removeItem(browserUploadStorageKey(projectId, file));
}

function toImportProgress(
  projectId: string,
  filename: string,
  status: string,
  bytesCopied: number,
  totalBytes: number,
  bytesPerSecond: number,
  etaSeconds: number | null,
  message: string,
  token: string,
): NativeImportProgress {
  return {
    token,
    projectId,
    filename,
    status,
    bytesCopied,
    totalBytes,
    percent: totalBytes > 0 ? (bytesCopied / totalBytes) * 100 : 0,
    bytesPerSecond,
    etaSeconds,
    message,
  };
}

async function initBrowserPrimaryImport(
  projectId: string,
  file: File,
): Promise<PrimaryImportInitSession> {
  return request(`/projects/${projectId}/imports/browser/primary/init`, {
    method: "POST",
    body: JSON.stringify({
      original_filename: file.name,
      file_size_bytes: file.size,
      mime_type: file.type || null,
    }),
  });
}

async function getBrowserPrimaryImportStatus(projectId: string, token: string): Promise<PrimaryImportStatus> {
  return request(`/projects/${projectId}/imports/browser/primary/${token}`);
}

async function appendBrowserPrimaryImportChunk(
  projectId: string,
  token: string,
  offset: number,
  chunk: Blob,
  signal?: AbortSignal,
): Promise<PrimaryImportChunkResponse> {
  const res = await fetchWithTimeout(
    `${BASE_URL}/projects/${projectId}/imports/browser/primary/${token}/chunk?offset=${offset}`,
    {
      method: "PUT",
      body: chunk,
      headers: {
        "Content-Type": "application/octet-stream",
      },
      signal,
    },
    VIDEO_UPLOAD_TIMEOUT_MS,
  );
  if (!res.ok) throw await errorFromResponse("Browser upload chunk failed", res);
  return res.json();
}

async function finalizeBrowserPrimaryImport(
  projectId: string,
  token: string,
  copiedFileSizeBytes: number,
): Promise<VideoUploadResponse> {
  return request(`/projects/${projectId}/imports/browser/primary/${token}/finalize`, {
    method: "POST",
    body: JSON.stringify({ copied_file_size_bytes: copiedFileSizeBytes }),
  });
}

async function cancelBrowserPrimaryImport(projectId: string, token: string): Promise<void> {
  await request(`/projects/${projectId}/imports/browser/primary/${token}/cancel`, {
    method: "POST",
  });
}

export async function isNativeDesktop(): Promise<boolean> {
  return isTauriDesktopRuntime();
}

export async function isTauriDesktopRuntime(): Promise<boolean> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke<ShellInfo>("get_shell_info");
    setNativeBridgeEnabled(true);
    return true;
  } catch {
    return false;
  }
}

export async function fetchEngineResource(path: string, timeoutMs = VIDEO_UPLOAD_TIMEOUT_MS): Promise<Blob> {
  const res = await fetchWithTimeout(`${BASE_URL}${path}`, {}, timeoutMs);
  if (!res.ok) throw await errorFromResponse("Engine resource request failed", res);
  return res.blob();
}

function safeDownloadFilename(filename: string): string {
  const clean = filename.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_").trim().replace(/[. ]+$/, "");
  let suggestion = "";
  for (const character of clean) {
    if (suggestion.length + character.length > 180) break;
    suggestion += character;
  }
  return suggestion.replace(/[. ]+$/, "") || "export";
}

function nativeDownloadPath(resource: string): string {
  let parsed: URL;
  try {
    parsed = new URL(resource, "aive://app/");
  } catch {
    throw new ApiClientError("This download address is invalid. Refresh the project's downloads and try again.", { code: "DOWNLOAD_URL_REJECTED" });
  }
  if (parsed.protocol !== "aive:" || parsed.hostname !== "app" || parsed.port
      || parsed.username || parsed.password || parsed.hash || !parsed.pathname.startsWith("/api/v1/")) {
    throw new ApiClientError("This download is not an engine resource. Choose a file from the current project.", { code: "DOWNLOAD_URL_REJECTED" });
  }
  return parsed.pathname + parsed.search;
}

const exportErrors: Record<string, string> = {
  EXPORT_SAVE_BUSY: "Another export save is in progress. Finish or cancel that save first.",
  EXPORT_URL_REJECTED: "This address is not a supported export.",
  EXPORT_RESOURCE_UNAVAILABLE: "The local engine could not provide this file. Check that the export is ready and try again.",
  EXPORT_FORMAT_REJECTED: "The engine returned an unexpected file format. Try generating the export again.",
  EXPORT_FILENAME_INVALID: "Choose a filename without reserved names or invalid characters.",
  EXPORT_EXTENSION_CONFLICT: "Use the file extension shown in the save dialog.",
  EXPORT_INTEGRITY_FAILED: "The transfer did not pass verification. Try saving the file again.",
  EXPORT_DESTINATION_CHANGED: "The file or destination changed during the operation. Try saving again.",
  EXPORT_DESTINATION_UNSAFE: "Choose a writable folder outside Aivora’s private data folder.",
  EXPORT_REPLACEMENT_DECLINED: "The existing file was kept.",
  EXPORT_OPEN_FAILED: "Windows could not open the file. Use Show in Folder to locate it.",
  EXPORT_ACTION_REJECTED: "This saved file is no longer available through Aivora.",
  EXPORT_SAVE_FAILED: "The file could not be saved. Check the destination and available space, then try again.",
};

export function exportErrorMessage(code: string): string {
  return exportErrors[code] ?? exportErrors.EXPORT_SAVE_FAILED;
}

function nativeExportError(error: unknown): ApiClientError {
  const text = error instanceof Error ? error.message : "";
  const code = text.includes("ENGINE_NOT_READY") ? "EXPORT_RESOURCE_UNAVAILABLE"
    : Object.keys(exportErrors).find(key => text.includes(key)) ?? "EXPORT_SAVE_FAILED";
  return new ApiClientError(exportErrorMessage(code), { code });
}

interface ExportSaveOptions {
  projectName?: string;
  multiple?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ExportSaveProgress) => void;
}

async function exportProjectName(path: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const projectId = /^\/api\/v1\/projects\/([^/]+)/.exec(path)?.[1];
    if (projectId) return (await request<ProjectDetail>(`/projects/${projectId}`, { signal }, 5000)).title;
    const videoId = /^\/api\/v1\/(?:videos|storage\/range)\/([^/?]+)/.exec(path)?.[1];
    if (!videoId) return undefined;
    const video = await request<Video>(`/videos/${videoId}`, { signal }, 5000);
    if (video.project_id) {
      try {
        return (await request<ProjectDetail>(`/projects/${video.project_id}`, { signal }, 5000)).title;
      } catch { /* The source name can still identify the recording. */ }
    }
    return video.original_filename.replace(/\.[^.]+$/, "");
  } catch {
    return undefined;
  }
}

export async function saveNativeExports(resources: string[], options: ExportSaveOptions = {}): Promise<SaveExportsResult> {
  const desktop = window.aiveDesktop;
  if (!desktop) throw new ApiClientError("Native saving requires Aivora Desktop.");
  const paths = resources.map(nativeDownloadPath);
  const operationId = crypto.randomUUID();
  const { signal } = options;
  const projectName = options.projectName?.trim() || (paths[0] && await exportProjectName(paths[0], signal));
  if (signal?.aborted) return { cancelled: true, files: [], failures: [] };
  const stopListening = options.onProgress && desktop.onExportSaveProgress(progress => {
    if (progress.operationId === operationId) options.onProgress?.(progress);
  });
  const cancel = () => { void desktop.cancelExportSave(operationId).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = await desktop.saveExports({
      operationId,
      resources: paths,
      projectName: projectName?.slice(0, 512),
      multiple: options.multiple ?? false,
      defaultFolder: readWorkspacePreferences().export_folder ?? null,
    });
    if (!result || typeof result.cancelled !== "boolean" || !Array.isArray(result.files) || !Array.isArray(result.failures) ||
        (!result.cancelled && result.files.length === 0 && result.failures.length === 0) ||
        result.files.length + result.failures.length > paths.length ||
        result.files.some(file => !file || typeof file.id !== "string" || typeof file.path !== "string" ||
          typeof file.canOpen !== "boolean" || !Number.isSafeInteger(file.bytes) || file.bytes < 0) ||
        result.failures.some(failure => !failure || !Number.isSafeInteger(failure.index) ||
          failure.index < 0 || failure.index >= paths.length || typeof failure.code !== "string")) {
      throw new Error("EXPORT_SAVE_FAILED");
    }
    return result;
  } catch (error) {
    throw nativeExportError(error);
  } finally {
    signal?.removeEventListener("abort", cancel);
    stopListening?.();
  }
}

export async function showSavedExport(id: string, action: "open" | "reveal"): Promise<void> {
  try {
    await window.aiveDesktop?.showSavedExport(id, action);
  } catch (error) { throw nativeExportError(error); }
}

export async function inspectRenderedExport(videoId: string): Promise<RenderedExportInfo> {
  try {
    if (window.aiveDesktop) return await window.aiveDesktop.inspectRenderedExport(videoId);
    const response = await fetchWithTimeout(`${BASE_URL}/videos/${videoId}/download`, { method: "HEAD" }, 15_000);
    if (!response.ok) throw new Error("EXPORT_RESOURCE_UNAVAILABLE");
    const mime = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    const format = mime === "video/mp4" ? "mp4" : mime === "audio/mp4" ? "m4a"
      : mime === "audio/mpeg" ? "mp3" : mime === "audio/wav" ? "wav" : null;
    if (!format) throw new Error("EXPORT_FORMAT_REJECTED");
    const length = response.headers.get("Content-Length");
    const bytes = length === null ? null : Number(length);
    return { format, bytes: Number.isSafeInteger(bytes) ? bytes : null };
  } catch (error) { throw nativeExportError(error); }
}

export async function revealRenderedExport(videoId: string): Promise<void> {
  try {
    await window.aiveDesktop?.revealRenderedExport(videoId);
  } catch (error) { throw nativeExportError(error); }
}

export interface EvidenceBundleStatus {
  status: "idle" | "preparing" | "adding" | "verifying" | "completed" | "cancelled" | "failed";
  progress_percent: number | null;
  processed_bytes: number;
  total_bytes: number | null;
  message: string;
}

export function getEvidenceBundleStatus(resource: string, signal?: AbortSignal): Promise<EvidenceBundleStatus> {
  const path = nativeDownloadPath(resource);
  if (!/^\/api\/v1\/videos\/[0-9a-f-]+\/evidence\/bundle$/i.test(path)) {
    return Promise.reject(new ApiClientError(exportErrorMessage("EXPORT_URL_REJECTED")));
  }
  return request<EvidenceBundleStatus>(path.slice("/api/v1".length) + "/status", { signal }, 5000);
}

const originalTranscriptFilenames: Record<TranscriptExportFormat, string> = {
  txt: "original_transcript.txt",
  timestamped_txt: "original_transcript_timestamped.txt",
  json: "original_transcript.json",
  csv: "original_transcript_segments.csv",
};

function browserDownloadName(url: URL, fallback: string): string {
  if (url.pathname.endsWith("/transcript/export")) {
    const format = url.searchParams.get("format");
    if (format === "txt" || format === "timestamped_txt" || format === "json" || format === "csv") return originalTranscriptFilenames[format];
  }
  if (/^(?:\/api\/v1)?\/storage\/range\//.test(url.pathname)) return "Aivora test range.mp4";
  return safeDownloadFilename(fallback);
}

export async function downloadEngineResource(resource: string, filename: string, options: ExportSaveOptions = {}): Promise<boolean> {
  if (window.aiveDesktop) {
    const result = await saveNativeExports([resource], options);
    if (result.failures[0]) {
      const { code } = result.failures[0];
      throw new ApiClientError(exportErrorMessage(code), { code });
    }
    return result.files.length > 0;
  }
  const parsed = new URL(resource, `${BASE_URL}/`);
  let url: string;
  if (parsed.protocol === "bridge:") {
    const path = parsed.pathname.startsWith("/api/v1/") ? parsed.pathname.slice(7) : parsed.pathname;
    url = `${BASE_URL}${path}${parsed.search}`;
  } else if (resource.startsWith("/api/v1/")) {
    url = new URL(resource, BASE_URL).href;
  } else {
    url = parsed.href;
  }
  const response = await fetchWithTimeout(url, { signal: options.signal }, VIDEO_UPLOAD_TIMEOUT_MS);
  if (!response.ok) throw await errorFromResponse("Download could not start", response);
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plainName = disposition.match(/filename="([^"]+)"/i)?.[1];
  let downloadName = browserDownloadName(parsed, filename);
  try {
    if (encodedName) downloadName = safeDownloadFilename(decodeURIComponent(encodedName));
    else if (plainName) downloadName = safeDownloadFilename(plainName);
  } catch { /* A malformed attachment name uses the safe suggestion. */ }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = downloadName;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
  }
  return true;
}

export async function getShellInfo(): Promise<ShellInfo> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ShellInfo>("get_shell_info");
}

export async function getCanonicalDesktopPaths(): Promise<ResolvedDesktopPaths> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ResolvedDesktopPaths>("get_canonical_paths");
}

export async function inspectDesktopActivationMetadata(): Promise<ActivationMetadataInspection> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ActivationMetadataInspection>("inspect_activation_metadata");
}

export async function getSafeLogDirectory(): Promise<SafeLogDirectoryResult> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SafeLogDirectoryResult>("get_safe_log_directory");
}

export async function bootstrapDesktopV2Shell(): Promise<DesktopV2BootstrapResult> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<DesktopV2BootstrapResult>("desktop_v2_bootstrap");
}

export async function generateDesktopDiagnosticSnapshot(): Promise<DiagnosticSnapshotResult> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<DiagnosticSnapshotResult>("generate_diagnostic_snapshot");
}

export async function getSupervisorStatus(): Promise<SupervisorStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SupervisorStatus>("supervisor_status");
}

export async function startSupervisor(): Promise<SupervisorStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SupervisorStatus>("supervisor_start");
}

export async function stopSupervisor(): Promise<SupervisorStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SupervisorStatus>("supervisor_stop");
}

export async function restartSupervisor(): Promise<SupervisorStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SupervisorStatus>("supervisor_restart");
}

export async function retrySupervisor(): Promise<SupervisorStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SupervisorStatus>("supervisor_retry");
}

export async function getSupervisorDiagnostics(): Promise<SupervisorDiagnostics> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SupervisorDiagnostics>("supervisor_diagnostics");
}

export async function getAppStorageLayout(): Promise<AppStorageLayout> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<AppStorageLayout>("get_app_storage_layout");
}

export async function pickNativePrimaryVideoPath(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    multiple: false,
    filters: [
      {
        name: "Video",
        extensions: ["mp4", "mov", "avi", "webm", "mkv", "mpeg", "mpg"],
      },
    ],
  });
  if (Array.isArray(selected)) return selected[0] ?? null;
  return selected;
}

export async function listenToNativeImportProgress(
  onProgress: (payload: NativeImportProgress) => void,
): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen<NativeImportProgress>("native-import-progress", event => {
    onProgress(event.payload);
  });
}

export async function startNativePrimaryImport(
  projectId: string,
  sourcePath: string,
): Promise<NativeImportResult> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeImportResult>("start_native_primary_import", {
    projectId,
    sourcePath,
  });
}

export async function cancelNativeImport(token: string): Promise<boolean> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("cancel_native_import", { token });
}

export async function createProject(requestBody: ProjectCreateRequest): Promise<ProjectDetail> {
  return request("/projects", {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
}

export async function listProjects(): Promise<Project[]> {
  return request("/projects");
}

export async function getProject(projectId: string): Promise<ProjectDetail> {
  return request(`/projects/${projectId}`);
}

export async function updateProject(projectId: string, requestBody: ProjectUpdateRequest): Promise<ProjectDetail> {
  return request(`/projects/${projectId}`, {
    method: "PATCH",
    body: JSON.stringify(requestBody),
  });
}

export async function deleteProject(projectId: string): Promise<void> {
  await request(`/projects/${projectId}`, { method: "DELETE" });
}

export async function getProductReadiness(): Promise<ProductReadiness> {
  return request("/product-readiness");
}

export async function getProjectReadiness(projectId: string): Promise<ProjectReadiness> {
  return request(`/projects/${projectId}/readiness`);
}

export async function getVideoReadiness(videoId: string): Promise<ProjectReadiness> {
  return request(`/videos/${videoId}/readiness`);
}

export async function listProjectAssets(projectId: string): Promise<ProjectAsset[]> {
  return request(`/projects/${projectId}/assets`);
}

export async function getProjectSourceSyncPlan(projectId: string): Promise<ProjectSourceSyncPlan> {
  return request(`/projects/${projectId}/source-sync`);
}

export async function applyProjectSourceSyncMetadata(projectId: string, force = false): Promise<ProjectSourceSyncPlan> {
  return request(`/projects/${projectId}/source-sync/apply-metadata`, {
    method: "POST",
    body: JSON.stringify({ force }),
  });
}

export async function updateProjectAssetSyncOffset(
  projectId: string,
  assetId: string,
  payload: ProjectAssetSyncUpdateRequest,
): Promise<ProjectAsset> {
  return request(`/projects/${projectId}/assets/${assetId}/sync`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function updateProjectAssetMetadata(
  projectId: string,
  assetId: string,
  payload: ProjectAssetMetadataUpdateRequest,
): Promise<ProjectAsset> {
  return request(`/projects/${projectId}/assets/${assetId}/metadata`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function uploadProjectAsset(
  projectId: string,
  assetType: ProjectAssetUploadType,
  file: File,
  isPrimary = false,
  metadata?: Record<string, unknown>,
): Promise<ProjectAssetUploadResponse> {
  const form = new FormData();
  form.append("asset_type", assetType);
  form.append("is_primary", String(isPrimary));
  if (metadata) {
    form.append("metadata", JSON.stringify(metadata));
  }
  form.append("file", file);

  const res = await fetchWithTimeout(
    `${BASE_URL}/projects/${projectId}/assets/upload`,
    { method: "POST", body: form },
    VIDEO_UPLOAD_TIMEOUT_MS,
  );
  if (!res.ok) throw await errorFromResponse("Project asset upload failed", res);
  return res.json();
}

export async function uploadProjectPrimaryVideo(
  projectId: string,
  file: File,
  callbacks?: BrowserPrimaryUploadCallbacks,
): Promise<VideoUploadResponse> {
  const callbacksSafe = callbacks ?? {};
  let token = loadBrowserUploadSession(projectId, file)?.token ?? null;
  let status: PrimaryImportStatus | null = null;

  if (token) {
    try {
      status = await getBrowserPrimaryImportStatus(projectId, token);
      if (
        status.total_bytes !== file.size ||
        status.filename !== file.name ||
        ["cancelled", "finalized"].includes(status.status)
      ) {
        clearBrowserUploadSession(projectId, file);
        token = null;
        status = null;
      }
    } catch {
      clearBrowserUploadSession(projectId, file);
      token = null;
      status = null;
    }
  }

  if (!token) {
    const session = await initBrowserPrimaryImport(projectId, file);
    token = session.token;
    saveBrowserUploadSession(projectId, file, token);
    callbacksSafe.onSession?.(token);
    status = {
      token,
      project_id: session.project_id,
      filename: file.name,
      status: "initialized",
      bytes_received: 0,
      total_bytes: file.size,
      percent: 0,
      complete: false,
      updated_at: null,
      warnings: session.warnings,
    };
  } else {
    callbacksSafe.onSession?.(token);
  }

  let bytesUploaded = status?.bytes_received ?? 0;
  const startedAt = performance.now();
  const resumedAt = bytesUploaded;
  let transferSpeed = 0;
  callbacksSafe.onProgress?.(
    toImportProgress(
      projectId,
      file.name,
      bytesUploaded >= file.size ? "finalizing" : "copying",
      bytesUploaded,
      file.size,
      0,
      null,
      bytesUploaded > 0 ? "Resuming browser upload" : "Uploading video in resumable chunks",
      token,
    ),
  );

  try {
    while (bytesUploaded < file.size) {
      const nextChunk = file.slice(bytesUploaded, bytesUploaded + PRIMARY_BROWSER_UPLOAD_CHUNK_BYTES);
      const chunkResult = await appendBrowserPrimaryImportChunk(
        projectId,
        token,
        bytesUploaded,
        nextChunk,
        callbacksSafe.signal,
      );

      const deltaBytes = chunkResult.bytes_received - resumedAt;
      const elapsedSeconds = Math.max((performance.now() - startedAt) / 1000, 0.001);
      transferSpeed = Math.max(0, deltaBytes) / elapsedSeconds;
      bytesUploaded = chunkResult.bytes_received;
      const remainingBytes = Math.max(file.size - bytesUploaded, 0);
      const etaSeconds = transferSpeed > 0 ? remainingBytes / transferSpeed : null;

      callbacksSafe.onProgress?.(
        toImportProgress(
          projectId,
          file.name,
          chunkResult.complete ? "finalizing" : "copying",
          bytesUploaded,
          file.size,
          transferSpeed,
          etaSeconds,
          chunkResult.complete ? "Finalizing uploaded video" : "Uploading video in resumable chunks",
          token,
        ),
      );
    }

    const result = await finalizeBrowserPrimaryImport(projectId, token, file.size);
    clearBrowserUploadSession(projectId, file);
    callbacksSafe.onProgress?.(
      toImportProgress(
        projectId,
        file.name,
        "completed",
        file.size,
        file.size,
        transferSpeed,
        null,
        "Video imported",
        token,
      ),
    );
    return result;
  } catch (error) {
    if (callbacksSafe.signal?.aborted) {
      clearBrowserUploadSession(projectId, file);
      try {
        await cancelBrowserPrimaryImport(projectId, token);
      } catch {
        // Ignore cleanup failures after an explicit cancel.
      }
      callbacksSafe.onProgress?.(
        toImportProgress(
          projectId,
          file.name,
          "cancelled",
          bytesUploaded,
          file.size,
          0,
          null,
          "Browser upload cancelled",
          token,
        ),
      );
    }
    throw error;
  }
}

export async function deleteProjectAsset(projectId: string, assetId: string): Promise<void> {
  await request(`/projects/${projectId}/assets/${assetId}`, { method: "DELETE" });
}

export function getProjectAssetDownloadUrl(projectId: string, assetId: string): string {
  return resourceUrl(`/projects/${projectId}/assets/${assetId}/download`);
}

// ═══════════════════════════════════════════
//  VIDEO
// ═══════════════════════════════════════════

export async function uploadVideo(file: File): Promise<VideoUploadResponse> {
  const form = new FormData();
  form.append("file", file);

  const res = await fetchWithTimeout(
    `${BASE_URL}/videos/upload`,
    { method: "POST", body: form },
    VIDEO_UPLOAD_TIMEOUT_MS,
  );
  if (!res.ok) throw await errorFromResponse("Upload failed", res);
  return res.json();
}

export async function startVideoProcessing(id: string): Promise<{ status: string; message: string }> {
  return request(`/videos/${id}/process`, { method: "POST" });
}

export async function cancelVideoProcessing(id: string): Promise<unknown> {
  return request(`/videos/${id}/process/cancel`, { method: "POST" });
}

export async function retryVideoProcessing(id: string, restart = false): Promise<{ status: string; message: string; job?: UnifiedJob | null }> {
  return request(`/videos/${id}/process/retry${restart ? "?mode=restart" : ""}`, { method: "POST" });
}

export async function listVideos(): Promise<Video[]> {
  return request("/videos");
}

export async function getVideo(id: string): Promise<Video> {
  return request(`/videos/${id}`);
}

export async function getProcessingStatus(id: string): Promise<ProcessingStatus> {
  return request(`/videos/${id}/status`);
}

export async function getTranscriptTimeline(videoId: string): Promise<TranscriptTimeline> {
  return request(`/videos/${videoId}/transcript/timeline`);
}

export async function getTranscriptCutDecisions(videoId: string): Promise<TranscriptCutDecision[]> {
  return request(`/videos/${videoId}/transcript/cuts`);
}

export async function createTranscriptCutDecision(
  videoId: string,
  payload: TranscriptCutDecisionRequest,
): Promise<TranscriptCutDecision> {
  return request(`/videos/${videoId}/transcript/cuts`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function deleteTranscriptCutDecision(videoId: string, decisionId: string): Promise<void> {
  await request(`/videos/${videoId}/transcript/cuts/${decisionId}`, {
    method: "DELETE",
  });
}

export async function updateTranscriptCutTrim(
  videoId: string,
  decisionId: string,
  payload: TranscriptCutTrimUpdateRequest,
): Promise<TranscriptCutDecision> {
  return request(`/videos/${videoId}/transcript/cuts/${decisionId}/trim`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function restoreTranscriptCutWord(
  videoId: string,
  decisionId: string,
  payload: TranscriptCutWordRestoreRequest,
): Promise<TranscriptCutDecision[]> {
  return request(`/videos/${videoId}/transcript/cuts/${decisionId}/restore-word`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function getEditDecisionSync(videoId: string): Promise<EditDecisionSync> {
  return request(`/videos/${videoId}/edit-decision-sync`);
}

// ═══════════════════════════════════════════
//  SEGMENTS
// ═══════════════════════════════════════════

export async function analyzeCleanSuggestions(
  videoId: string,
  profile: CleanProfileId | string = "moderate",
): Promise<CleanAnalyzeResult> {
  return request(`/videos/${videoId}/clean/analyze?profile=${encodeURIComponent(profile)}`);
}

export async function setCleanTimeCutActive(videoId: string, decisionId: string, active: boolean): Promise<void> {
  const result = await request<{ status: "active" | "removed"; decision_id: string }>(
    `/videos/${videoId}/clean/time-cuts/${encodeURIComponent(decisionId)}`,
    { method: "PUT", body: JSON.stringify({ active }) },
  );
  if (result.decision_id !== decisionId || result.status !== (active ? "active" : "removed")) {
    throw new Error("The silence trim update was not confirmed. Try again.");
  }
}

export async function applyCleanSuggestions(
  videoId: string,
  profile: CleanProfileId | string = "moderate",
  suggestionIds?: string[],
  suggestionTypes?: string[],
): Promise<CleanApplyResult> {
  return request(`/videos/${videoId}/clean/apply`, {
    method: "POST",
    body: JSON.stringify({
      profile,
      suggestion_ids: suggestionIds && suggestionIds.length > 0 ? suggestionIds : null,
      suggestion_types: suggestionTypes && suggestionTypes.length > 0 ? suggestionTypes : null,
    }),
  });
}

export async function getSegments(videoId: string): Promise<Segment[]> {
  return request(`/videos/${videoId}/segments`);
}

export async function updateSegment(
  videoId: string,
  segmentId: string,
  action: SegmentAction | null,
  note?: string | null,
  isTeacherModified?: boolean,
): Promise<void> {
  await request(`/videos/${videoId}/segments/${segmentId}`, {
    method: "PUT",
    body: JSON.stringify({
      teacher_action: action,
      teacher_note: note || null,
      is_teacher_modified: isTeacherModified,
    }),
  });
}

export async function bulkUpdateSegments(
  videoId: string,
  updates: { segment_id: string; teacher_action: SegmentAction; teacher_note?: string }[],
): Promise<void> {
  await request(`/videos/${videoId}/segments/bulk`, {
    method: "PUT",
    body: JSON.stringify({ updates }),
  });
}

// ═══════════════════════════════════════════
//  EDIT PLAN
// ═══════════════════════════════════════════

export async function getEditPlan(videoId: string): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan`);
}

export async function updateWorkflowProgress(
  videoId: string,
  completedStep: "transcribe" | "clean" | "sections" | "layout" | "polish" | "export",
): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/workflow-progress`, {
    method: "PUT",
    body: JSON.stringify({ completed_step: completedStep }),
  });
}

export async function getSemanticRenderPlan(videoId: string): Promise<SemanticRenderPlan> {
  return request(`/videos/${videoId}/render-plan`);
}

export async function regenerateSemanticRenderPlan(videoId: string): Promise<SemanticRenderPlan> {
  return request(`/videos/${videoId}/render-plan/regenerate`, { method: "POST" });
}

export async function updateCaptionPolicy(videoId: string, payload: CaptionPolicyUpdate): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/captions`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function updateLayoutCues(videoId: string, layoutCues: LayoutCueUpdate[]): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/layout-cues`, {
    method: "PUT",
    body: JSON.stringify({ layout_cues: layoutCues }),
  });
}

export async function updateSlideCues(videoId: string, slideCues: SlideCue[]): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/slide-cues`, {
    method: "PUT",
    body: JSON.stringify({ slide_cues: slideCues, source: "teacher_slide_override" }),
  });
}

export async function updateEditorialBlocks(videoId: string, editorialBlocks: EditorialBlock[], expectedRevision?: number): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/editorial-blocks`, {
    method: "PUT",
    body: JSON.stringify({ editorial_blocks: editorialBlocks, expected_layout_revision: expectedRevision, source: "teacher_editorial_override" }),
  });
}

export async function layoutReviewHistory(videoId: string, action: "undo" | "redo", expectedRevision?: number): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/editorial-blocks/history`, {
    method: "POST",
    body: JSON.stringify({action, expected_layout_revision: expectedRevision}),
  });
}

export async function autoGenerateLayoutCues(videoId: string, profile = "balanced"): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/layout-cues/auto`, {
    method: "POST",
    body: JSON.stringify({ profile }),
  }, 15 * 60_000);
}

export async function updateAnnotations(videoId: string, annotations: AnnotationActionUpdate[]): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/annotations`, {
    method: "PUT",
    body: JSON.stringify({ annotations }),
  });
}

export async function updateEducationalOverlays(
  videoId: string,
  overlays: EducationalOverlayActionUpdate[],
): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/educational-overlays`, {
    method: "PUT",
    body: JSON.stringify({ overlays }),
  });
}

export async function updateEndCards(
  videoId: string,
  endCards: EndCardActionUpdate[],
): Promise<EditPlan> {
  return request(`/videos/${videoId}/plan/end-cards`, {
    method: "PUT",
    body: JSON.stringify({ end_cards: endCards }),
  });
}

let presetCatalog: Promise<ExportPresetCatalog> | null = null;
export function getExportPresets(): Promise<ExportPresetCatalog> {
  return presetCatalog ??= request<ExportPresetCatalog>("/export/presets", {}, 20000).catch(error => {
    presetCatalog = null;
    throw error;
  });
}

export type ExportRange = { range_start_seconds: number; range_end_seconds: number };
export type ExportSpace = { free_bytes: number; temporary_bytes: number; output_bytes: number; reserve_bytes: number; ready: boolean };

export function exportSpace(videoId: string, preset: string, duration?: number) {
  const query = new URLSearchParams({preset_id: preset});
  if (duration != null) query.set("duration_seconds", String(duration));
  return request<ExportSpace>(`/storage/export/${videoId}?${query}`);
}

export function rangeDownloadUrl(videoId: string) {
  return resourceUrl(`/storage/range/${videoId}`);
}

export async function approvePlan(videoId: string, notes?: string, exportPresetId?: string, range?: ExportRange, acknowledgedLayoutBlockIds?: string[], acknowledgedLayoutRevision?: number): Promise<ApprovePlanResponse> {
  const url = `${BASE_URL}/videos/${videoId}/plan/approve`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ teacher_notes: notes || null, acknowledged_layout_block_ids: acknowledgedLayoutBlockIds, acknowledged_layout_revision: acknowledgedLayoutRevision, export_preset_id: exportPresetId || null, ...range }),
  }, APPROVAL_TIMEOUT_MS);
  if (!res.ok) {
    throw await errorFromResponse("Export could not start", res);
  }
  return res.json();
}

export async function cancelRender(videoId: string): Promise<RenderCancelResponse> {
  return request(`/videos/${videoId}/render/cancel`, { method: "POST" });
}

export async function revalidatePlan(videoId: string): Promise<RevalidationResult> {
  return request(`/videos/${videoId}/plan/revalidate`, { method: "POST" });
}

export async function getChapters(videoId: string): Promise<TopicSegmentationResult> {
  return request(`/videos/${videoId}/chapters`);
}

// ═══════════════════════════════════════════
//  QUALITY REPORT
// ═══════════════════════════════════════════

export async function getQualityReport(videoId: string): Promise<QualityReport> {
  return request(`/videos/${videoId}/report`);
}

export async function getModeComparisonReport(videoId: string): Promise<ModeComparisonReport> {
  return request(`/videos/${videoId}/mode-comparison`);
}

// ═══════════════════════════════════════════
//  COURSE MATERIALS
// ═══════════════════════════════════════════

export async function uploadMaterial(file: File): Promise<{ id: string; chunk_count: number; message: string }> {
  const form = new FormData();
  form.append("file", file);

  const res = await fetchWithTimeout(
    `${BASE_URL}/materials/upload`,
    { method: "POST", body: form },
    MATERIAL_UPLOAD_TIMEOUT_MS,
  );
  if (!res.ok) throw await errorFromResponse("Material upload failed", res);
  return res.json();
}

export async function listMaterials(): Promise<{ id: string; filename: string; chunk_count: number }[]> {
  return request("/materials");
}

export async function deleteMaterial(id: string): Promise<void> {
  await request(`/materials/${id}`, { method: "DELETE" });
}

// ═══════════════════════════════════════════
//  SETTINGS
// ═══════════════════════════════════════════

export async function getSettings(): Promise<BackendAISettings> {
  return request("/settings");
}

export async function getAISettings(): Promise<BackendAISettings> {
  return request("/settings/ai");
}

export async function updateAISettings(settings: BackendAISettingsUpdate): Promise<BackendAISettings> {
  let payload = settings;
  if (window.aiveDesktop) {
    const allowed = new Set(["mistral", "openai", "deepseek", "alibaba"]);
    const updates = settings.api_keys ?? {};
    const invalid = () => new ApiClientError("Use secure Desktop storage for a valid provider key. Environment keys are unavailable in Desktop.", { code: "INVALID_CREDENTIAL" });
    if (typeof updates !== "object" || Array.isArray(updates)) throw invalid();
    // Validate the complete request before the first durable vault mutation.
    const operations: { provider: string; key: string | null }[] = [];
    for (const [provider, update] of Object.entries(updates)) {
      if (!allowed.has(provider) || !update || typeof update !== "object" || Array.isArray(update)
          || Object.keys(update).some(name => !["api_key", "clear", "use_env", "env_var"].includes(name))
          || (update.clear !== undefined && typeof update.clear !== "boolean")
          || (update.use_env !== undefined && typeof update.use_env !== "boolean")
          || update.use_env || (update.env_var !== undefined && update.env_var !== null && update.env_var !== "")
          || (update.api_key !== undefined && update.api_key !== null && (typeof update.api_key !== "string" || update.api_key.length > 8192 || /[\x00-\x1f\x7f-\x9f]/.test(update.api_key)))) throw invalid();
      if (update.clear || update.api_key === null || (typeof update.api_key === "string" && !update.api_key.trim())) operations.push({provider,key:null});
      else if (typeof update.api_key === "string") operations.push({provider,key:update.api_key.trim()});
    }
    try {
      for (const {provider,key} of operations) {
        if (key === null) await window.aiveDesktop.removeCredential(provider);
        else await window.aiveDesktop.setCredential(provider,key);
      }
    } catch {
      throw new ApiClientError("The Desktop credential update could not complete. Check secure storage and restart the engine, then try again.", { code: "CREDENTIAL_SYNC_FAILED" });
    }
    payload = { ...settings };
    delete payload.api_keys;
  }
  return request("/settings/ai", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function testProviderConnection(
  providerId: string,
  model?: string | null,
): Promise<ProviderConnectionTestResult> {
  return request("/settings/ai/test-provider", {
    method: "POST",
    body: JSON.stringify({ provider_id: providerId, model: model ?? null }),
  });
}

export async function updateDomainTerms(terms: string[]): Promise<void> {
  await request("/settings/domain-terms", {
    method: "PUT",
    body: JSON.stringify({ terms }),
  });
}
export async function getLocalTranscriptionModels(): Promise<LocalTranscriptionModelCatalog> {
  return request("/settings/models/local-transcription");
}

export async function downloadLocalTranscriptionModel(
  modelId: string,
  makeActive = true,
): Promise<LocalTranscriptionModelDownload> {
  return request(`/settings/models/local-transcription/${modelId}/download`, {
    method: "POST",
    body: JSON.stringify({ make_active: makeActive }),
  });
}

export async function cancelLocalTranscriptionModel(modelId: string): Promise<LocalTranscriptionModelDownload> {
  return request(`/settings/models/local-transcription/${encodeURIComponent(modelId)}/cancel`, { method: "POST" });
}

export async function activateLocalTranscriptionModel(modelId: string): Promise<NativeModelSelection> {
  // Full-file hashing plus the bounded runtime probe can exceed ordinary API deadlines.
  return request(`/settings/models/local-transcription/${encodeURIComponent(modelId)}/activate`, { method: "POST" }, 10 * 60_000);
}

export async function getLocalTranscriptionModelDownload(
  modelId: string,
): Promise<LocalTranscriptionModelDownload> {
  return request(`/settings/models/local-transcription/${modelId}/download`);
}

export async function removeLocalTranscriptionModel(
  modelId: string,
): Promise<LocalTranscriptionModelRemoveResult> {
  return request(`/settings/models/local-transcription/${modelId}`, {
    method: "DELETE",
  });
}

// ═══════════════════════════════════════════
//  DOWNLOADS
// ═══════════════════════════════════════════

export async function getVideoExports(videoId: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<VideoExports> {
  return request(`/videos/${videoId}/exports`, undefined, timeoutMs);
}

export function getTranscriptExportUrl(videoId: string, format: TranscriptExportFormat = "txt"): string {
  return resourceUrl(`/videos/${videoId}/transcript/export?format=${format}`);
}

export async function downloadOriginalTranscript(videoId: string, format: TranscriptExportFormat, projectName?: string): Promise<boolean> {
  return downloadEngineResource(getTranscriptExportUrl(videoId, format), originalTranscriptFilenames[format], { projectName });
}

export function getVideoDownloadUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/download`);
}

export function getSubtitleDownloadUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/subtitles`);
}

export function getSubtitleVttUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/subtitles/vtt`);
}

export function getChaptersDownloadUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/chapters/download`);
}

export async function exportSectionClips(videoId: string): Promise<SectionClipExportManifest> {
  return request(`/videos/${videoId}/section-clips/export`, { method: "POST" });
}

export function getSectionClipsManifestUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/section-clips/manifest`);
}

export function getPlanExportUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/plan/export`);
}

export function getQualityReportExportUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/report/export`);
}

export function getModeComparisonExportUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/mode-comparison/export`);
}

export function getModeComparisonSummaryUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/mode-comparison/summary`);
}

export function getEditingEvidenceExportUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/evidence/export`);
}

export function getEditingEvidenceSummaryUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/evidence/summary`);
}

export function getEditingEvidenceBundleUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/evidence/bundle`);
}

export function getBeforeAfterComparisonUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/evidence/before-after`);
}

export function getTimelineDecisionsUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/evidence/timeline-decisions`);
}

export function getProviderModeTraceUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/evidence/provider-mode`);
}

export function getMetricsSummaryUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/evidence/metrics-summary`);
}

export function getVideoStreamUrl(videoId: string): string {
  return resourceUrl(`/videos/${videoId}/stream`);
}
