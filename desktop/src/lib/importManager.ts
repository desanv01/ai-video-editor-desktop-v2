import { useCallback, useSyncExternalStore } from "react";
import * as api from "./api";
import type {
  NativeImportProgress, PrimaryImportStatus, ProjectAsset, ProjectAssetUploadResponse,
  ProjectAssetUploadType, VideoUploadResponse,
} from "../types/api";

type ImportPhase = "idle" | "checking" | "preparing" | "copying" | "finalizing" | "paused"
  | "interrupted" | "cancelling" | "cancelled" | "completed" | "failed";
type ImportResult = { id: string; filename: string; projectId: string | null };

interface PrimaryImport {
  bytesChecked?: number;
  phase: ImportPhase;
  source: "browser" | "native" | null;
  progress: NativeImportProgress | null;
  result: ImportResult | null;
  error: string | null;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  needsFile: boolean;
}

interface Mutation {
  pending: boolean;
  label: string | null;
  error: string | null;
  canCancel: boolean;
  cancelling: boolean;
  message: string | null;
}

interface UploadCancellation {
  controller: AbortController;
  done: Promise<void>;
  settle: () => void;
  message: string | null;
}

interface ProjectImport {
  primary: PrimaryImport;
  assetMutation: Mutation;
  revision: number;
}

interface PrimaryOwner {
  controller: AbortController;
  intent: "pause" | "cancel" | null;
  done: Promise<void>;
  settle: () => void;
}

interface ProjectEntry {
  snapshot: ProjectImport;
  owner: PrimaryOwner | null;
  session: PrimaryImportStatus | null;
  selection: { file: File; fingerprint: string | null } | null;
  checking: Promise<void> | null;
  documentUpload: UploadCancellation | null;
}

const idlePrimary: PrimaryImport = {
  phase: "idle", source: null, progress: null, result: null, error: null,
  canPause: false, canResume: false, canCancel: false, needsFile: false,
};
const idleMutation: Mutation = {
  pending: false, label: null, error: null, canCancel: false, cancelling: false, message: null,
};
const idleProject: ProjectImport = { primary: idlePrimary, assetMutation: idleMutation, revision: 0 };
const projects = new Map<string, ProjectEntry>();
const listeners = new Set<() => void>();
let sharedLibrary = { mutation: idleMutation, revision: 0 };
let sharedUpload: UploadCancellation | null = null;
let importRevision = 0;
let activityRevision = 0;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) listener();
}

function entryFor(projectId: string): ProjectEntry {
  let entry = projects.get(projectId);
  if (!entry) {
    entry = { snapshot: idleProject, owner: null, session: null, selection: null, checking: null, documentUpload: null };
    projects.set(projectId, entry);
  }
  return entry;
}

export function getProjectImport(projectId: string): ProjectImport {
  return projects.get(projectId)?.snapshot ?? idleProject;
}

export function useProjectImport(projectId?: string | null): ProjectImport {
  const snapshot = useCallback(() => projectId ? getProjectImport(projectId) : idleProject, [projectId]);
  return useSyncExternalStore(subscribe, snapshot);
}

export function useSharedLibraryImport() {
  return useSyncExternalStore(subscribe, () => sharedLibrary);
}

export function useImportRevision() {
  return useSyncExternalStore(subscribe, () => importRevision);
}

export function useActivityRevision() {
  return useSyncExternalStore(subscribe, () => activityRevision);
}

function publishPrimary(entry: ProjectEntry, primary: PrimaryImport, refresh = false) {
  const previous = entry.snapshot.primary;
  entry.snapshot = { ...entry.snapshot, primary, revision: entry.snapshot.revision + Number(refresh) };
  if (refresh) importRevision++;
  if (previous.phase !== primary.phase || previous.result !== primary.result) activityRevision++;
  notify();
}

function claimPrimary(entry: ProjectEntry): PrimaryOwner {
  if (entry.owner) throw new Error("A primary video import is already running for this project.");
  let settle = () => {};
  const done = new Promise<void>(resolve => { settle = () => resolve(); });
  const owner: PrimaryOwner = { controller: new AbortController(), intent: null, done, settle };
  entry.owner = owner;
  return owner;
}

function releasePrimary(entry: ProjectEntry, owner: PrimaryOwner) {
  if (entry.owner === owner) entry.owner = null;
  owner.settle();
}

function finalizationToken(projectId: string, token?: string | null): string | null {
  // This is a recovery hint. The backend remains authoritative for the token and result.
  const key = `aive:browser-primary-finalizing:${projectId}`;
  try {
    if (token === undefined) {
      const saved = window.localStorage.getItem(key);
      return saved && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(saved) ? saved : null;
    }
    if (token === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, token);
  } catch {
    // Import still works when renderer storage is disabled.
  }
  return null;
}

function browserProgress(
  session: PrimaryImportStatus,
  phase: ImportPhase,
  message: string,
  speed = 0,
): NativeImportProgress {
  return {
    token: session.token, projectId: session.project_id, filename: session.filename, status: phase,
    bytesCopied: session.bytes_received, totalBytes: session.total_bytes, percent: session.percent,
    bytesPerSecond: speed,
    etaSeconds: speed > 0 ? Math.max(0, session.total_bytes - session.bytes_received) / speed : null,
    message,
  };
}

function pendingFileProgress(projectId: string, file: File, phase: ImportPhase, message: string): NativeImportProgress {
  return {
    token: "", projectId, filename: file.name, status: phase, totalBytes: file.size,
    bytesCopied: 0, percent: 0, bytesPerSecond: 0, etaSeconds: null, message,
  };
}

function sameSelection(session: PrimaryImportStatus, selection: ProjectEntry["selection"]): boolean {
  return Boolean(selection?.fingerprint && session.content_fingerprint === selection.fingerprint
    && session.total_bytes === selection.file.size && session.filename === selection.file.name);
}

function completed(session: PrimaryImportStatus) {
  return session.phase === "completed" || session.status === "finalized";
}

function cancelled(session: PrimaryImportStatus) {
  return session.phase === "cancelled" || session.status === "cancelled";
}

function recoverableSession(session: PrimaryImportStatus | null) {
  return session?.phase === "quarantined" ? null : session;
}

function browserStopped(
  entry: ProjectEntry,
  phase: "paused" | "interrupted" | "failed",
  error: string | null,
  message: string,
) {
  const session = entry.session;
  const hasSelection = session ? sameSelection(session, entry.selection) : Boolean(entry.selection);
  const canResume = session?.phase !== "cancelling" && (hasSelection || Boolean(session?.complete));
  const legacyError = session && !session.content_fingerprint && !session.complete
    ? "This saved upload cannot verify the original file. Discard it before choosing a video." : null;
  publishPrimary(entry, {
    ...idlePrimary, phase, source: "browser", error: error ?? legacyError, canResume,
    canCancel: Boolean(session || entry.selection),
    needsFile: Boolean(session?.content_fingerprint && !canResume && session.phase !== "cancelling"),
    progress: session ? browserProgress(session, phase, message) : null,
  });
}

function recordCancellation(projectId: string, entry: ProjectEntry) {
  const session = entry.session;
  entry.session = null;
  entry.selection = null;
  finalizationToken(projectId, null);
  publishPrimary(entry, {
    ...idlePrimary, source: "browser", phase: "cancelled",
    progress: session ? browserProgress(session, "cancelled", "Video import cancelled") : null,
  }, true);
}

async function readBrowserToken(projectId: string, token: string): Promise<PrimaryImportStatus | null> {
  try {
    return await api.getBrowserPrimaryImportStatus(projectId, token);
  } catch (error) {
    if (error instanceof api.ApiClientError && error.code === "NATIVE_IMPORT_NOT_FOUND") return null;
    throw error;
  }
}

async function readBrowserSession(projectId: string, entry: ProjectEntry): Promise<PrimaryImportStatus | null> {
  const active = await api.getActiveBrowserPrimaryImport(projectId);
  if (active) return active;
  const previous = entry.session?.token ?? finalizationToken(projectId);
  if (!previous) return null;
  const session = await readBrowserToken(projectId, previous);
  if (!session || session.phase === "quarantined") finalizationToken(projectId, null);
  return session;
}

function recordBrowserCompletion(projectId: string, entry: ProjectEntry, result: VideoUploadResponse): ImportResult {
  const imported = { id: result.id, filename: result.filename, projectId: result.project_id };
  const session = entry.session;
  entry.session = null;
  entry.selection = null;
  finalizationToken(projectId, null);
  publishPrimary(entry, {
    ...idlePrimary, source: "browser", phase: "completed", result: imported,
    progress: session ? browserProgress(session, "completed", "Video imported") : null,
  }, true);
  return imported;
}

async function finalizeBrowser(projectId: string, entry: ProjectEntry, session: PrimaryImportStatus): Promise<ImportResult> {
  entry.session = session;
  finalizationToken(projectId, session.token);
  publishPrimary(entry, {
    ...idlePrimary, source: "browser", phase: "finalizing",
    progress: browserProgress(session, "finalizing", "Finalizing uploaded video"),
  });
  const result = await api.finalizeBrowserPrimaryImport(projectId, session.token, session.total_bytes);
  return recordBrowserCompletion(projectId, entry, result);
}

export function reconcilePrimaryImport(projectId: string): Promise<void> {
  const entry = entryFor(projectId);
  if (entry.checking) return entry.checking;
  if (entry.owner) return Promise.resolve();
  const previous = entry.snapshot.primary;
  const owner = claimPrimary(entry);
  entry.checking = Promise.resolve().then(async () => {
    if (previous.phase === "idle") publishPrimary(entry, { ...idlePrimary, phase: "checking" });
    try {
      const session = await readBrowserSession(projectId, entry);
      entry.session = recoverableSession(session);
      if (!session) {
        if (previous.phase === "idle" || previous.phase === "interrupted"
          || (!entry.selection && ["failed", "paused"].includes(previous.phase))) {
          publishPrimary(entry, idlePrimary);
        }
        return;
      }
      if (!entry.session) {
        browserStopped(entry, "failed", session.error?.message ?? "The saved video upload is no longer available.", "Upload failed");
        return;
      }
      if (completed(session)) {
        await finalizeBrowser(projectId, entry, session);
        return;
      }
      if (cancelled(session)) {
        recordCancellation(projectId, entry);
        return;
      }
      const paused = previous.phase === "paused";
      const error = session.error?.message
        ? [session.error.message, session.error.remediation].filter(Boolean).join(" ")
        : previous.error;
      browserStopped(entry, paused ? "paused" : "interrupted", error, paused ? "Upload paused" : "Upload can be resumed");
    } catch (error) {
      if (previous.phase === "completed" || previous.phase === "cancelled") return;
      browserStopped(entry, entry.session ? "interrupted" : "failed", api.friendlyErrorMessage(error), "Could not check saved upload");
    } finally {
      entry.checking = null;
      releasePrimary(entry, owner);
    }
  });
  return entry.checking;
}

async function cancelStagedBrowser(projectId: string, entry: ProjectEntry) {
  const session = entry.session;
  if (session) {
    const didCancel = await api.cancelBrowserPrimaryImport(projectId, session.token);
    if (!didCancel) throw new Error("The backend did not confirm cancellation. Recheck the saved import.");
  }
  recordCancellation(projectId, entry);
}

export async function startPrimaryImport(projectId: string, file: File): Promise<ImportResult | null> {
  return runBrowserImport(projectId, file);
}

export async function resumePrimaryImport(projectId: string): Promise<ImportResult | null> {
  const entry = entryFor(projectId);
  if (!entry.snapshot.primary.canResume) return null;
  const canUseSelection = !entry.session || sameSelection(entry.session, entry.selection);
  return runBrowserImport(projectId, canUseSelection ? entry.selection?.file ?? null : null);
}

async function runBrowserImport(projectId: string, file: File | null): Promise<ImportResult | null> {
  const entry = entryFor(projectId);
  await entry.checking;
  const owner = claimPrimary(entry);
  const signal = owner.controller.signal;
  const previousSelection = entry.selection;
  let selectedToken = entry.session?.token;
  let selected = file === previousSelection?.file ? previousSelection : null;
  let finalizing = false;
  try {
    publishPrimary(entry, {
      ...idlePrimary, source: "browser", phase: "preparing", canPause: true, canCancel: true,
      progress: entry.session ? browserProgress(entry.session, "preparing", "Checking the source video")
        : file ? pendingFileProgress(projectId, file, "preparing", "Checking the source video") : null,
    });
    const existing = await readBrowserSession(projectId, entry);
    entry.session = recoverableSession(existing);
    signal.throwIfAborted();
    if (existing && completed(existing)) {
      finalizing = true;
      return await finalizeBrowser(projectId, entry, existing);
    }
    if (existing && cancelled(existing)) {
      entry.session = null;
      finalizationToken(projectId, null);
    }
    if (file) {
      const session = entry.session;
      if (session && (!session.content_fingerprint || session.filename !== file.name || session.total_bytes !== file.size)) {
        throw new Error("Select the original video for the saved upload, or discard the saved upload before importing another video.");
      }
      selected ??= { file, fingerprint: null };
      selected.fingerprint ??= await api.fingerprintBrowserPrimaryFile(file, signal, bytesChecked => {
        if (owner.intent || entry.owner !== owner) return;
        publishPrimary(entry, { ...entry.snapshot.primary, bytesChecked });
      });
      signal.throwIfAborted();
      if (session && !sameSelection(session, selected)) {
        throw new Error("This file’s contents differ from the video in the saved upload. Select the original video or discard the saved upload.");
      }
      entry.selection = selected;
      selectedToken = session?.token ?? (await api.initBrowserPrimaryImport(projectId, file, selected.fingerprint)).token;
      const accepted = await api.getBrowserPrimaryImportStatus(projectId, selectedToken);
      entry.session = accepted;
      if (!sameSelection(accepted, selected) || cancelled(accepted) || accepted.phase === "quarantined") {
        throw new Error("The saved upload changed while the video was being checked. Reopen the import and try again.");
      }
      signal.throwIfAborted();
      if (!completed(accepted) && !accepted.complete) {
        entry.session = await api.uploadBrowserPrimaryImportChunks(projectId, file, accepted, signal, (progress, speed) => {
          entry.session = progress;
          if (owner.intent) return;
          publishPrimary(entry, {
            ...idlePrimary, source: "browser", phase: "copying", canPause: true, canCancel: true,
            progress: browserProgress(progress, "copying", "Uploading video", speed),
          });
        });
      }
    }
    signal.throwIfAborted();
    const ready = entry.session;
    if (!ready || (!ready.complete && !completed(ready))) {
      throw new Error("Choose the original source video to resume the saved upload.");
    }
    finalizing = true;
    return await finalizeBrowser(projectId, entry, ready);
  } catch (error) {
    if (!entry.session && !owner.intent) entry.selection = selected ?? previousSelection;
    let recoveryError: unknown = null;
    try {
      const session = await readBrowserSession(projectId, entry);
      entry.session = recoverableSession(session);
      if (entry.session && completed(entry.session)) return await finalizeBrowser(projectId, entry, entry.session);
      if (entry.session && cancelled(entry.session)) {
        recordCancellation(projectId, entry);
        return null;
      }
      if (owner.intent === "cancel") {
        if (!entry.session || entry.session.token === selectedToken || sameSelection(entry.session, selected)) {
          await cancelStagedBrowser(projectId, entry);
        } else {
          browserStopped(entry, "interrupted", null, "A saved browser upload is available");
        }
        return null;
      }
      if (owner.intent === "pause") {
        entry.selection ??= selected ?? (file ? { file, fingerprint: null } : null);
        browserStopped(entry, "paused", null, "Upload paused");
        return null;
      }
    } catch (failure) {
      recoveryError = failure;
    }
    const failure = owner.intent && recoveryError ? recoveryError : error;
    browserStopped(
      entry, entry.session || finalizing ? "interrupted" : "failed", api.friendlyErrorMessage(failure),
      owner.intent === "cancel" ? "Could not confirm cancellation" : "Upload interrupted",
    );
    throw failure;
  } finally {
    releasePrimary(entry, owner);
  }
}

export async function pausePrimaryImport(projectId: string): Promise<void> {
  const entry = entryFor(projectId);
  const owner = entry.owner;
  if (!owner || !entry.snapshot.primary.canPause) return;
  owner.intent = "pause";
  owner.controller.abort();
  publishPrimary(entry, {
    ...entry.snapshot.primary, canPause: false, canCancel: false,
  });
  await owner.done;
}

export async function cancelPrimaryImport(projectId: string): Promise<void> {
  const entry = entryFor(projectId);
  const current = entry.snapshot.primary;
  if (!current.canCancel) return;
  if (entry.owner && current.source === "browser") {
    const owner = entry.owner;
    owner.intent = "cancel";
    owner.controller.abort();
    publishPrimary(entry, { ...current, phase: "cancelling", canPause: false, canCancel: false, error: null });
    await owner.done;
    return;
  }
  if (entry.owner && current.source === "native") {
    const owner = entry.owner;
    if (!current.progress?.token) return;
    publishPrimary(entry, { ...current, phase: "cancelling", canCancel: false, error: null });
    try {
      const accepted = await api.cancelNativeImport(current.progress.token);
      if (accepted) owner.intent = "cancel";
      else throw new Error("The native import did not accept cancellation.");
    } catch (error) {
      if (entry.owner === owner) publishPrimary(entry, { ...current, error: api.friendlyErrorMessage(error) });
      throw error;
    }
    return;
  }
  const selectedToken = entry.session?.token;
  await entry.checking;
  const owner = claimPrimary(entry);
  publishPrimary(entry, {
    ...entry.snapshot.primary, phase: "cancelling",
    canPause: false, canCancel: false, canResume: false, needsFile: false, error: null,
  });
  try {
    entry.session = selectedToken ? recoverableSession(await readBrowserToken(projectId, selectedToken)) : null;
    if (entry.session && completed(entry.session)) await finalizeBrowser(projectId, entry, entry.session);
    else if (entry.session && cancelled(entry.session)) recordCancellation(projectId, entry);
    else await cancelStagedBrowser(projectId, entry);
  } catch (error) {
    browserStopped(entry, "interrupted", api.friendlyErrorMessage(error), "Could not confirm cancellation");
    throw error;
  } finally {
    releasePrimary(entry, owner);
  }
}

export async function startNativePrimaryImport(projectId: string, sourcePath: string): Promise<ImportResult> {
  const entry = entryFor(projectId);
  await entry.checking;
  const owner = claimPrimary(entry);
  let unlisten: (() => void) | undefined;
  let browserUploadFound = false;
  try {
    publishPrimary(entry, { ...idlePrimary, source: "native", phase: "preparing" });
    const existing = await readBrowserSession(projectId, entry);
    if (existing && existing.phase !== "quarantined" && !completed(existing) && !cancelled(existing)) {
      browserUploadFound = true;
      entry.session = existing;
      const message = "Resume or discard the saved browser upload before starting another video import.";
      browserStopped(entry, "interrupted", message, "A saved browser upload is available");
      throw new Error(message);
    }
    entry.session = null;
    entry.selection = null;
    finalizationToken(projectId, null);
    unlisten = await api.listenToNativeImportProgress(progress => {
      if (entry.owner !== owner || progress.projectId !== projectId) return;
      const phase = progress.status === "finalizing" ? "finalizing" : "copying";
      const cancelling = entry.snapshot.primary.phase === "cancelling" || progress.status === "cancelled";
      publishPrimary(entry, {
        ...idlePrimary, source: "native", phase: cancelling ? "cancelling" : phase, progress,
        canCancel: !cancelling && progress.status === "copying" && Boolean(progress.token),
      });
    });
    const result = await api.startNativePrimaryImport(projectId, sourcePath);
    const imported = { id: result.videoId, filename: result.filename, projectId: result.projectId };
    publishPrimary(entry, {
      ...idlePrimary, source: "native", phase: "completed", result: imported,
      progress: entry.snapshot.primary.progress,
    }, true);
    return imported;
  } catch (error) {
    if (!browserUploadFound) {
      const progress = entry.snapshot.primary.progress;
      const wasCancelled = owner.intent === "cancel" || progress?.status === "cancelled"
        || String(error) === "Import cancelled.";
      publishPrimary(entry, {
        ...idlePrimary, source: "native", phase: wasCancelled ? "cancelled" : "failed", progress,
        error: wasCancelled ? null : api.friendlyErrorMessage(error),
      }, wasCancelled);
    }
    throw error;
  } finally {
    unlisten?.();
    releasePrimary(entry, owner);
  }
}

function createUploadCancellation(): UploadCancellation {
  let settle = () => {};
  const done = new Promise<void>(resolve => { settle = () => resolve(); });
  return { controller: new AbortController(), done, settle, message: null };
}

export function mutateProjectAsset<T>(projectId: string, label: string, action: () => Promise<T>): Promise<T> {
  return runProjectAssetMutation(projectId, label, action);
}

async function runProjectAssetMutation<T>(
  projectId: string,
  label: string,
  action: () => Promise<T>,
  cancellation: UploadCancellation | null = null,
): Promise<T> {
  const entry = entryFor(projectId);
  if (entry.snapshot.assetMutation.pending) throw new Error("A source update is already running for this project.");
  entry.documentUpload = cancellation;
  entry.snapshot = {
    ...entry.snapshot, assetMutation: { ...idleMutation, pending: true, label, canCancel: Boolean(cancellation) },
  };
  activityRevision++;
  notify();
  let errorMessage: string | null = null;
  try {
    return await action();
  } catch (error) {
    errorMessage = api.friendlyErrorMessage(error);
    throw error;
  } finally {
    entry.documentUpload = null;
    entry.snapshot = {
      ...entry.snapshot, assetMutation: { ...idleMutation, error: errorMessage, message: cancellation?.message ?? null },
      revision: entry.snapshot.revision + 1,
    };
    activityRevision++;
    importRevision++;
    cancellation?.settle();
    notify();
  }
}

const documentUploadMarker = "aivora_document_upload_id";

function ownsUploadedDocument(asset: ProjectAsset, projectId: string, operationId: string): boolean {
  const userMetadata = asset.metadata_json?.user_metadata;
  return asset.project_id === projectId && asset.is_primary === false
    && typeof userMetadata === "object" && userMetadata !== null
    && (userMetadata as Record<string, unknown>)[documentUploadMarker] === operationId;
}

async function uploadCancellableDocument(
  projectId: string,
  assetType: ProjectAssetUploadType,
  file: File,
  cancellation: UploadCancellation,
  metadata?: Record<string, unknown>,
) {
  const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
  const { signal } = cancellation.controller;
  let uploaded: ProjectAssetUploadResponse;
  try {
    uploaded = await api.uploadProjectAsset(
      projectId, assetType, file, false, { ...metadata, [documentUploadMarker]: operationId }, signal,
    );
  } catch (error) {
    if (!signal.aborted) throw error;
    // An aborted request may have crossed the engine's commit boundary. Refresh
    // the list, but leave any asset intact when there is no upload response.
    try {
      const assets = await api.listProjectAssets(projectId);
      if (assets.some(asset => ownsUploadedDocument(asset, projectId, operationId))) {
        cancellation.message = "The engine finished adding the document. You can remove it from this project’s sources.";
        return null;
      }
    } catch {
      // The normal revision update will also ask the current view to refresh.
    }
    cancellation.message = "Cancellation was requested. The engine may still finish adding the document. Check this project’s sources before trying again.";
    return null;
  }
  if (!signal.aborted) return uploaded;
  if (!uploaded.id || !ownsUploadedDocument(uploaded, projectId, operationId)) {
    cancellation.message = "The engine finished adding the document. Check this project’s sources to remove it.";
    return null;
  }
  try {
    await api.deleteProjectAsset(projectId, uploaded.id);
  } catch (error) {
    if (!(error instanceof api.ApiClientError && error.status === 404)) {
      throw new Error(`The document uploaded, but its removal could not be confirmed. Check this project’s sources. ${api.friendlyErrorMessage(error)}`);
    }
  }
  cancellation.message = "Document upload cancelled. The document is no longer in this project.";
  return null;
}

export function uploadProjectAsset(
  projectId: string,
  assetType: ProjectAssetUploadType,
  file: File,
  label: string,
  metadata?: Record<string, unknown>,
) {
  const uploadLabel = `${label} · ${file.name}`;
  if (assetType !== "slides" && assetType !== "notes" && assetType !== "materials") {
    return mutateProjectAsset(projectId, uploadLabel, () => api.uploadProjectAsset(projectId, assetType, file, false, metadata));
  }
  const cancellation = createUploadCancellation();
  return runProjectAssetMutation(
    projectId, uploadLabel, () => uploadCancellableDocument(projectId, assetType, file, cancellation, metadata), cancellation,
  );
}

export async function cancelProjectAssetUpload(projectId: string): Promise<void> {
  const entry = entryFor(projectId);
  const cancellation = entry.documentUpload;
  const mutation = entry.snapshot.assetMutation;
  if (!cancellation || !mutation.canCancel) return;
  entry.snapshot = {
    ...entry.snapshot, assetMutation: { ...mutation, label: "Cancelling document upload…", canCancel: false, cancelling: true },
  };
  cancellation.controller.abort();
  notify();
  await cancellation.done;
}

async function mutateSharedLibrary<T>(
  label: string,
  action: () => Promise<T>,
  cancellation: UploadCancellation | null = null,
): Promise<T> {
  if (sharedLibrary.mutation.pending) throw new Error("A shared library update is already running.");
  sharedUpload = cancellation;
  sharedLibrary = {
    ...sharedLibrary, mutation: { ...idleMutation, pending: true, label, canCancel: Boolean(cancellation) },
  };
  activityRevision++;
  notify();
  let errorMessage: string | null = null;
  try {
    return await action();
  } catch (error) {
    errorMessage = api.friendlyErrorMessage(error);
    throw error;
  } finally {
    sharedUpload = null;
    sharedLibrary = {
      mutation: { ...idleMutation, error: errorMessage, message: cancellation?.message ?? null },
      revision: sharedLibrary.revision + 1,
    };
    activityRevision++;
    cancellation?.settle();
    notify();
  }
}

export function uploadMaterial(file: File) {
  const cancellation = createUploadCancellation();
  const { signal } = cancellation.controller;
  return mutateSharedLibrary(`Uploading ${file.name}`, async () => {
    try {
      const result = await api.uploadMaterial(file, signal);
      if (!signal.aborted) return result;
      cancellation.message = "The engine finished adding this material. It is still in the Shared Library.";
    } catch (error) {
      if (!signal.aborted) throw error;
      cancellation.message = "Cancellation was requested. The engine may still finish adding the material. Check the Shared Library before trying again.";
    }
    return null;
  }, cancellation);
}

export async function cancelMaterialUpload(): Promise<void> {
  const cancellation = sharedUpload;
  const mutation = sharedLibrary.mutation;
  if (!cancellation || !mutation.canCancel) return;
  sharedLibrary = {
    ...sharedLibrary, mutation: { ...mutation, label: "Cancelling shared material upload…", canCancel: false, cancelling: true },
  };
  cancellation.controller.abort();
  notify();
  await cancellation.done;
}

export function deleteMaterial(id: string) {
  return mutateSharedLibrary("Removing shared material", () => api.deleteMaterial(id));
}
