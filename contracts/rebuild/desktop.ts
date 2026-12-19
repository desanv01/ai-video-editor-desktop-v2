export type SetupPhase = 'checking' | 'awaiting_confirmation' | 'acquiring' | 'verifying' | 'extracting' | 'probing' | 'activating' | 'starting' | 'ready' | 'cancelled' | 'error';
export type EngineState = 'stopped' | 'starting' | 'ready' | 'failed';
export interface ComponentState { readonly id: string; readonly version: string; readonly phase: SetupPhase; readonly bytes: number; readonly installed: boolean; readonly error?: string }
export interface DesktopState {
  readonly schemaVersion: 'aive.desktop-state.v1'; readonly releaseVersion: string; readonly phase: SetupPhase;
  readonly setupComplete: boolean; readonly engineState: EngineState; readonly components: readonly ComponentState[];
  readonly capabilities: Readonly<Record<string, { readonly state: 'ready' | 'unavailable' | 'degraded'; readonly reason?: string; readonly providerRequired?: boolean }>>;
  readonly progress: { readonly operationId: string | null; readonly selected: readonly string[]; readonly totalBytes: number; readonly acquiredBytes: number; readonly completedWork: number; readonly totalWork: number };
  readonly error: { readonly code: string; readonly message: string; readonly retryable: boolean; readonly retainedStaging?: string } | null;
  readonly canCancel: boolean; readonly canRetry: boolean;
  readonly credentials: readonly { readonly provider: string; readonly configured: boolean }[];
}
export interface SaveExportsRequest {
  operationId: string;
  resources: string[];
  projectName?: string;
  defaultFolder: string | null;
  multiple: boolean;
}
export interface ExportSaveProgress {
  operationId: string;
  phase: 'choosing' | 'preparing' | 'transferring' | 'verifying';
  index: number;
  count: number;
  bytes: number;
  totalBytes: number | null;
  destination?: string;
}
export interface SavedExport {
  id: string;
  path: string;
  bytes: number;
  canOpen: boolean;
}
export interface SaveExportsResult {
  files: SavedExport[];
  cancelled: boolean;
  failures: { index: number; code: string }[];
}
export interface RenderedExportInfo {
  format: 'mp4' | 'm4a' | 'mp3' | 'wav';
  bytes: number | null;
}
export interface DesktopBridge {
  getState(): Promise<DesktopState>; onState(listener: (state: DesktopState) => void): () => void;
  prepare(): Promise<void>; cancel(): Promise<void>; retry(): Promise<void>; restartEngine(): Promise<void>;
  pickMedia(): Promise<readonly string[]>;
  chooseExportFolder(currentFolder: string | null): Promise<string | null>;
  saveExports(request: SaveExportsRequest): Promise<SaveExportsResult>;
  cancelExportSave(operationId: string): Promise<void>;
  onExportSaveProgress(listener: (progress: ExportSaveProgress) => void): () => void;
  showSavedExport(id: string, action: 'open' | 'reveal'): Promise<void>;
  inspectRenderedExport(videoId: string): Promise<RenderedExportInfo>;
  revealRenderedExport(videoId: string): Promise<void>;
  openDiagnostics(): Promise<void>; setCredential(provider: string, value: string): Promise<void>;
  removeCredential(provider: string): Promise<void>; openExternal(url: string): Promise<void>;
}
export type ProbeKind = 'engine-self-test' | 'ffmpeg-version' | 'ffprobe-version' | 'filter-codec-check' | 'whisper-runtime' | 'whisper-model' | 'document-tool-version' | 'msvc-runtime-files';
export interface ComponentManifest { id: string; version: string; archive: string; sha256: string; sizeBytes: number; expandedBytes: number; required: boolean; entrypoints: Record<string,string>; probes: { kind: ProbeKind; entrypoint: string; args?: string[]; runtimeEntrypoint?: string; audioEntrypoint?: string; expectedText?: string }[]; url?: string; /** Default ZIP; MSI administrative image is restricted to documents. */ archiveFormat?: 'zip' | 'msi-admin' | 'msvc-burn-private'; /** New ZIP omits bundled CRT; supplier composition is mandatory before probing/launch. */ requiresMsvcSupplier?: boolean; /** Vendor rows are acquired directly; verified download cache is still reusable. */ distribution?: 'bundled' | 'vendor-download'; /** Canonical HTTPS origins, including the initial URL origin; default: initial origin only. Maximum eight. */ downloadOrigins?: string[]; /** Safe ZIP directory prefix without a trailing slash, removed after original entry validation. */ archiveRoot?: string }
export interface ReleaseManifest { schemaVersion: 'aive.components.v1'; releaseVersion: string; platform: 'win32'; architecture: 'x64'; components: ComponentManifest[] }

