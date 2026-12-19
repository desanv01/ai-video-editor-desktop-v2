import { useEffect, useRef, useState } from "react";
import { Download, ExternalLink, FolderOpen } from "lucide-react";
import type { ExportSaveProgress, SavedExport, SaveExportsResult } from "../../../contracts/rebuild/desktop";
import * as api from "../lib/api";

interface DownloadFile {
  href: string;
  label: string;
}

interface DownloadProps extends DownloadFile {
  primary?: boolean;
  projectName?: string;
  disabled?: boolean;
  managed?: boolean;
}

interface SaveFilesProps {
  files: DownloadFile[];
  label: string;
  primary?: boolean;
  projectName?: string;
  disabled?: boolean;
  multiple?: boolean;
}

const actionFocus = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export function formatExportBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = ["KiB", "MiB", "GiB", "TiB"];
  const index = Math.min(unit.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)) - 1);
  return `${(bytes / 1024 ** (index + 1)).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit[index]}`;
}

function actionStyle(primary?: boolean): string {
  const color = primary ? "bg-green-700 text-white hover:bg-green-800" : "bg-surface-overlay text-gray-200 hover:bg-surface-border";
  return `flex min-h-11 w-full items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-semibold transition-colors disabled:opacity-50 aria-disabled:opacity-60 ${color} ${actionFocus}`;
}

export function DownloadAction({ href, label, primary, projectName, disabled, managed }: DownloadProps) {
  if ((typeof window === "undefined" || !window.aiveDesktop) && !href.startsWith("bridge:") && !managed && !disabled) {
    return <a className={actionStyle(primary)} href={href} target="_blank" rel="noreferrer"><Download aria-hidden="true" className="h-4 w-4" />{label}</a>;
  }
  return <SaveFiles key={href} files={[{ href, label }]} label={label} primary={primary} projectName={projectName} disabled={disabled} />;
}

export function SaveFiles({ files, label, primary, projectName, disabled, multiple = false }: SaveFilesProps) {
  const active = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<ExportSaveProgress | null>(null);
  const [result, setResult] = useState<SaveExportsResult | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const native = Boolean(typeof window !== "undefined" && window.aiveDesktop);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  const start = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setCancelling(false);
    setProgress(null);
    setResult(null);
    setError("");
    setNotice("");
    try {
      if (native) {
        const saved = await api.saveNativeExports(files.map(file => file.href), {
          multiple, projectName, signal: controller.signal,
          onProgress: update => { if (active.current === controller) setProgress(update); },
        });
        if (active.current === controller) setResult(saved);
      } else {
        const started = await api.downloadEngineResource(files[0].href, files[0].label, { signal: controller.signal });
        if (active.current === controller) setNotice(started ? "Download started." : "Save cancelled.");
      }
    } catch (cause) {
      if (active.current === controller) {
        if (controller.signal.aborted) setNotice("Save cancelled.");
        else setError(api.friendlyErrorMessage(cause));
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
        if (cancelButton.current === document.activeElement) trigger.current?.focus();
      }
    }
  };
  const current = progress && files[progress.index];

  return (
    <div className="min-w-0 space-y-2">
      <button type="button" ref={trigger} className={actionStyle(primary)} disabled={disabled || !files.length} aria-disabled={busy || undefined} aria-busy={busy} onClick={() => void start()}>
        <Download aria-hidden="true" className="h-4 w-4 shrink-0" />{label}
      </button>
      {busy && (
        <div className="space-y-2 text-xs text-gray-300">
          {multiple && progress && current && <p>File {progress.index + 1} of {progress.count} · {current.label}</p>}
          <TransferStatus progress={progress} href={current?.href} />
          <button type="button" ref={cancelButton} aria-disabled={cancelling || undefined} onClick={() => {
            if (cancelling) return;
            setCancelling(true);
            active.current?.abort();
          }} className={`min-h-8 rounded-sm px-1 underline underline-offset-2 aria-disabled:opacity-60 ${actionFocus}`}>{cancelling ? "Cancelling…" : "Cancel save"}</button>
        </div>
      )}
      {notice && <p role="status" className="text-xs text-gray-300">{notice}</p>}
      {error && <p role="alert" className="text-xs text-yellow-200">{error}</p>}
      {result && <SaveResult result={result} files={files} multiple={multiple} />}
    </div>
  );
}

function TransferStatus({ progress, href }: { progress: ExportSaveProgress | null; href?: string }) {
  const bundlePreparing = progress?.phase === "preparing" && progress.destination && href?.endsWith("/evidence/bundle") ? href : null;
  const [bundle, setBundle] = useState<api.EvidenceBundleStatus | null>(null);
  useEffect(() => {
    setBundle(null);
    if (!bundlePreparing) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const next = await api.getEvidenceBundleStatus(bundlePreparing, controller.signal);
        if (!controller.signal.aborted) setBundle(next);
      } catch { /* Preparing status remains visible when polling is unavailable. */ }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 600);
    };
    timer = window.setTimeout(() => void poll(), 600);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [bundlePreparing]);

  const preparation = bundlePreparing && bundle && ["preparing", "adding", "verifying"].includes(bundle.status) ? bundle : null;
  const preparingMessage = preparation?.message || (bundlePreparing ? "Preparing evidence bundle…" : "Preparing file…");
  const phase = !progress ? "Starting save…" : {
    choosing: "Choose where to save.",
    preparing: preparingMessage,
    transferring: "Saving file…",
    verifying: "Verifying saved bytes…",
  }[progress.phase];
  const transferred = preparation?.processed_bytes ?? (progress && progress.phase !== "choosing" && progress.phase !== "preparing" ? progress.bytes : null);
  const totalBytes = preparation?.total_bytes ?? progress?.totalBytes ?? null;
  const total = totalBytes !== null && totalBytes > 0 ? totalBytes : null;
  const percent = preparation?.progress_percent ?? (transferred !== null && total ? transferred / total * 100 : null);
  const showBar = Boolean(preparation) || progress?.phase === "transferring" || progress?.phase === "verifying";

  return (
    <div className="space-y-1">
      <p role="status">{phase}</p>
      {progress?.destination && <p className="break-all text-gray-400">{progress.destination}</p>}
      {showBar && <progress className="h-2 w-full accent-green-500" max={100} value={percent === null ? undefined : Math.max(0, Math.min(100, percent))} aria-label={preparation ? "Evidence bundle preparation" : "File transfer"} />}
      {transferred !== null && <p>{formatExportBytes(transferred)}{total !== null ? ` / ${formatExportBytes(total)}` : ""}</p>}
    </div>
  );
}

function SaveResult({ result, files, multiple }: { result: SaveExportsResult; files: DownloadFile[]; multiple: boolean }) {
  const kept = result.failures.filter(item => item.code === "EXPORT_REPLACEMENT_DECLINED");
  const errors = result.failures.filter(item => item.code !== "EXPORT_REPLACEMENT_DECLINED");
  const rows = result.files.map(file => <SavedFile key={file.id} file={file} />);
  return (
    <div className="space-y-2 text-xs">
      {(multiple || result.files.length > 0) && (
        <p role="status" className="text-green-200">{multiple ? `${result.files.length} saved · ${kept.length} existing retained · ${errors.length} failed` : "File saved."}</p>
      )}
      {result.cancelled && <p role="status" className="text-gray-300">Save cancelled.</p>}
      {multiple && rows.length > 0
        ? <details><summary className={`cursor-pointer rounded-sm text-gray-300 ${actionFocus}`}>Saved files</summary><ul className="mt-2 space-y-3">{rows}</ul></details>
        : rows.length > 0 && <ul>{rows}</ul>}
      {kept.length > 0 && <p role="status" className="text-gray-300">Kept existing {kept.map(item => files[item.index]?.label ?? "file").join(", ")}.</p>}
      {errors.length > 0 && (
        <ul role="alert" className="space-y-1 text-yellow-200">
          {errors.map(({ index, code }) => <li key={index}>{multiple && <span className="font-semibold">{files[index]?.label}. </span>}{api.exportErrorMessage(code)}</li>)}
        </ul>
      )}
    </div>
  );
}

function SavedFile({ file }: { file: SavedExport }) {
  const [error, setError] = useState("");
  const selectAction = async (action: "open" | "reveal") => {
    setError("");
    try { await api.showSavedExport(file.id, action); }
    catch (cause) { setError(api.friendlyErrorMessage(cause)); }
  };
  return (
    <li className="space-y-1">
      <p className="break-all text-gray-300">{file.path} <span className="text-gray-400">({formatExportBytes(file.bytes)})</span></p>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {file.canOpen && <button type="button" onClick={() => void selectAction("open")} className={`inline-flex min-h-8 items-center gap-1 rounded-sm text-accent-100 hover:underline ${actionFocus}`}><ExternalLink aria-hidden="true" className="h-3 w-3" />Open File</button>}
        <button type="button" onClick={() => void selectAction("reveal")} className={`inline-flex min-h-8 items-center gap-1 rounded-sm text-accent-100 hover:underline ${actionFocus}`}><FolderOpen aria-hidden="true" className="h-3 w-3" />Show in Folder</button>
      </div>
      {error && <p role="alert" className="text-yellow-200">{error}</p>}
    </li>
  );
}
