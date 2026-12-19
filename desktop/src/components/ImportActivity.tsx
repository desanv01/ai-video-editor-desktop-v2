import { Loader2 } from "lucide-react";
import * as imports from "../lib/importManager";

type Primary = ReturnType<typeof imports.useProjectImport>["primary"];
type Mutation = ReturnType<typeof imports.useProjectImport>["assetMutation"];

export function DocumentActivity({ mutation, projectId }: { mutation: Mutation; projectId?: string }) {
  const { pending, label, error, message, canCancel, cancelling } = mutation;
  if (!pending && !error && !message) return null;
  const cancel = () => {
    if (!canCancel || cancelling) return;
    const request = projectId ? imports.cancelProjectAssetUpload(projectId) : imports.cancelMaterialUpload();
    void request.catch(() => {}); // Reconciliation publishes the confirmed outcome to both views.
  };
  return (
    <div className="col-span-full flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-surface-border bg-surface-overlay px-3 py-2">
      <div className="flex min-w-0 flex-1 basis-52 items-center gap-2">
        {pending && <Loader2 aria-hidden className="h-4 w-4 shrink-0 text-accent motion-safe:animate-spin" />}
        <p role={error ? "alert" : "status"} className={`min-w-0 break-words text-sm [overflow-wrap:anywhere] ${error ? "text-red-300" : "text-gray-200"}`}>
          <span className="font-semibold">{projectId ? "This project" : "Shared library"}</span>
          {" · "}{error || message || label}
          {cancelling && <span className="block text-xs text-gray-300">Checking whether the upload finished before cancellation.</span>}
        </p>
      </div>
      {pending && (canCancel || cancelling) && (
        <button type="button" onClick={cancel} disabled={cancelling || !canCancel}
          className="min-h-11 rounded-md border border-surface-border px-3 text-sm text-gray-200 hover:border-accent hover:text-white disabled:cursor-wait disabled:opacity-70">
          {cancelling ? "Cancelling…" : projectId ? "Cancel project upload" : "Cancel library upload"}
        </button>
      )}
    </div>
  );
}

export function isUnfinished(primary: Primary) {
  return !["idle", "completed", "cancelled", "failed"].includes(primary.phase)
    || primary.canResume || primary.needsFile || primary.canCancel;
}

export function transferSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const power = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(bytes) / 10)));
  return `${(bytes / 1024 ** power).toFixed(power ? 1 : 0)} ${units[power]}`;
}

function remaining(seconds: number) {
  const time = Math.max(1, Math.ceil(seconds));
  if (time < 60) return `${time}s`;
  if (time < 3600) return `${Math.floor(time / 60)}m ${time % 60}s`;
  return `${Math.floor(time / 3600)}h ${Math.floor(time / 60) % 60}m`;
}

export function ImportActivity({ projectId, primary, onReselect, compact = false }: {
  projectId: string;
  primary: Primary;
  onReselect?: () => void;
  compact?: boolean;
}) {
  const { phase, progress, error, canPause, canCancel, canResume, needsFile } = primary;
  const stopped = ["interrupted", "paused", "failed"].includes(phase);
  const copying = phase === "copying";
  const checkingFile = phase === "preparing" && primary.bytesChecked !== undefined;
  const title = {
    idle: "", checking: "Checking for existing imports…", preparing: checkingFile ? "Checking video before copying…" : "Preparing video…",
    copying: "Importing video", finalizing: "Verifying and finalizing video…",
    paused: "Video import paused", interrupted: "Video import interrupted",
    cancelling: "Cancelling import…", cancelled: "Video import cancelled",
    completed: "Video imported", failed: "Video import failed",
  }[phase];
  const bytes = checkingFile ? primary.bytesChecked : phase === "preparing" ? undefined : progress?.bytesCopied;
  const percent = progress && progress.totalBytes > 0 && bytes !== undefined
    ? Math.max(0, Math.min(100, bytes * 100 / progress.totalBytes)) : null;
  const action = "min-h-11 rounded-md border border-surface-border px-3 text-sm text-gray-200 hover:border-accent hover:text-white";
  const discard = () => {
    if (stopped && !window.confirm("Discard the partial import? You’ll need to import the video again.")) return;
    void imports.cancelPrimaryImport(projectId).catch(() => {}); // The store publishes operation errors.
  };
  return (
    <section aria-label="Primary video import" className={compact ? "col-span-full min-w-0" : "rounded-lg border border-accent/40 bg-accent/10 p-4"}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <p role="status" className="flex items-center gap-2 text-sm font-semibold text-gray-100">
            {!stopped && isUnfinished(primary) && <Loader2 aria-hidden className="h-4 w-4 shrink-0 motion-safe:animate-spin" />}
            {title}
          </p>
          {progress && <p className="mt-1 break-words text-sm text-gray-200 [overflow-wrap:anywhere]">{progress.filename}</p>}
          {needsFile && <p className="mt-1 text-sm text-gray-300">Select the original video to resume, or discard this import before choosing another file.</p>}
          {error && <p role="alert" className="mt-1 break-words text-sm text-red-300">{error}</p>}
          {!compact && copying && <p className="mt-1 text-xs text-gray-300">You can return to Projects while this video imports. Keep Aivora open.</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {canPause && <button type="button" className={action} onClick={() => void imports.pausePrimaryImport(projectId).catch(() => {})}>Pause import</button>}
          {canResume && <button type="button" className={action} onClick={() => void imports.resumePrimaryImport(projectId).catch(() => {})}>Resume import</button>}
          {needsFile && onReselect && <button type="button" className={action} onClick={onReselect}>Select original video</button>}
          {canCancel && <button type="button" className={action} onClick={discard}>{stopped ? "Discard import" : "Cancel import"}</button>}
          {stopped && !canCancel && !canResume && !needsFile && <button type="button" className={action} onClick={() => void imports.reconcilePrimaryImport(projectId).catch(() => {})}>Check import status</button>}
        </div>
      </div>
      {progress && bytes !== undefined && percent !== null && phase !== "cancelled" && !(phase === "cancelling" && primary.bytesChecked !== undefined) && <>
        <div role="progressbar" aria-label={checkingFile ? "Video check" : "Video transfer"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
          className="mt-3 h-2 overflow-hidden rounded-full bg-surface-overlay">
          <div className="h-full origin-left rounded-full bg-accent motion-safe:transition-transform motion-safe:duration-200" style={{ transform: `scaleX(${percent / 100})` }} />
        </div>
        <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs tabular-nums text-gray-300">
          <span>{transferSize(bytes)} / {transferSize(progress.totalBytes)} {checkingFile ? "checked" : "copied"} · {percent.toFixed(1)}%</span>
          {copying && <span>{progress.bytesPerSecond > 0 && `${transferSize(progress.bytesPerSecond)}/s · `}
            {progress.etaSeconds != null ? `ETA ${remaining(progress.etaSeconds)}` : "Estimating time…"}</span>}
        </div>
      </>}
    </section>
  );
}
