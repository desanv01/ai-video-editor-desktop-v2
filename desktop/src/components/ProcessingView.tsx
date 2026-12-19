import { SkipForward, ArrowRight, CheckCircle2, Clock, Loader2, RefreshCw, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import * as api from "../lib/api";
import { useProcessingStatus } from "../hooks/useApi";
import { waitingForTranscription } from "../lib/workflow";

interface Props {
  videoId: string;
  onComplete: () => void;
  onOpenSettings?: () => void;
  onBack?: () => void;
}

const STEP_ORDER = [
  { key: "queued", label: "Preparing video" },
  { key: "extracting_audio", label: "Extracting audio" },
  { key: "transcribing", label: "Transcribing speech" },
  { key: "embedding_transcript", label: "Building knowledge base" },
  { key: "analyzing_content", label: "Analyzing content (Agent 2)" },
  { key: "analyzing_fluency", label: "Analyzing delivery signals (Agent 3)" },
  { key: "analyzing_visual", label: "Detecting slides (Agent 4)" },
  { key: "planning_edits", label: "Generating edit plan (Agent 5)" },
  { key: "awaiting_review", label: "Preparing editor" },
];

type Action = "retry" | "restart" | "cancel";

export function ProcessingView(props: Props) {
  const [attempt, setAttempt] = useState(0);
  return <Attempt key={attempt} {...props} reload={() => setAttempt(previous => previous + 1)} />;
}

function Attempt({ videoId, onComplete, onBack, onOpenSettings, reload }: Props & { reload: () => void }) {
  const { status, error } = useProcessingStatus(videoId, 2000);
  const [action, setAction] = useState<Action | null>(null);
  const [cancelSent, setCancelSent] = useState(false);
  const [actionError, setActionError] = useState("");
  const [now, setNow] = useState(Date.now);
  const job = status?.job;
  const interrupted = job?.state === "interrupted";
  const cancelled = job?.state === "cancelled" || status?.workflow_state === "cancelled";
  const isFailed = status?.status === "failed" && !cancelled && !interrupted;
  const stopped = isFailed || cancelled || interrupted;
  const isReady = status?.status === "awaiting_review" || status?.status === "completed";
  const running = !stopped && !isReady;
  const cancelling = running && (cancelSent || job?.state === "cancel_requested" || action === "cancel");

  const updated = Date.parse(status?.updated_at || job?.updated_at || "");
  const age = Number.isFinite(updated) ? Math.max(0, Math.floor((now - updated) / 1000)) : null;
  const quiet = running && age !== null && age >= 90;
  const active = running && status
    ? (status.active_steps ?? [status.current_step]).filter(key => !status.steps_completed?.includes(key) && !status.steps_failed?.[key])
    : [];
  const title = isReady ? "Processing complete"
    : interrupted ? "Processing was interrupted" : cancelled ? "Processing cancelled"
    : isFailed ? "Processing failed" : cancelling ? "Stopping processing"
    : error ? "Reconnecting to the engine" : quiet ? "Waiting for activity"
    : status ? "Processing video" : "Checking processing status";
  const waiting = running && waitingForTranscription(status);
  const percent = isReady ? 100 : !waiting && status && Number.isFinite(status.progress_percent) ? Math.min(99.9, Math.max(0, Math.floor(status.progress_percent * 10) / 10)) : undefined;
  const eta = status?.eta_seconds;
  const timing = status?.steps_timing ?? {};
  const activeLabel = STEP_ORDER.filter(step => active.includes(step.key)).map(step => step.label).join(" · ");

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  async function perform(next: Action) {
    if (action) return;
    if (next === "restart" && !window.confirm("Start analysis from the beginning? This may repeat paid provider requests.")) return;
    setAction(next);
    setActionError("");
    try {
      if (next === "cancel") {
        await api.cancelVideoProcessing(videoId);
        setCancelSent(true);
        setAction(null);
      } else {
        await api.retryVideoProcessing(videoId, next === "restart");
        reload();
      }
    } catch (reason) {
      setActionError(api.friendlyErrorMessage(reason));
      setAction(null);
    }
  }

  const transcriptionSummary = timing.transcribing?.summary;
  const fluencySummary = timing.analyzing_fluency?.summary;
  const visualSummary = timing.analyzing_visual?.summary;
  const agentSummaries = [
    timing.analyzing_content?.summary,
    timing.analyzing_fluency?.summary,
    timing.analyzing_visual?.summary,
    timing.planning_edits?.summary,
  ].filter(Boolean) as Record<string, unknown>[];

  const qualityNotes = STEP_ORDER.flatMap(({ key, label }) => {
    const summary = timing[key]?.summary;
    if (!summary) return [];
    const fallback = Number(summary.fallback_segments);
    const failed = Number(summary.batches_failed);
    const flags = [
      fallback > 0 && `${fallback} segment${fallback === 1 ? "" : "s"} used local rules`,
      failed > 0 && `${failed} batch${failed === 1 ? "" : "es"} failed`,
      (summary.degraded_reason || summary.planning_status === "degraded") && "fallback results need review",
      summary.skip_reason && "skipped",
    ].filter(Boolean);
    return flags.length ? [`${label} · ${flags.join(", ")}`] : [];
  });
  const reviewNotes = [...new Set([...(status?.warnings ?? []), ...qualityNotes])];
  const controls = "min-h-11 rounded-md border border-surface-border px-4 py-2 text-sm text-gray-200 hover:border-accent disabled:opacity-50";
  return (
    <div className="h-full min-w-0 overflow-y-auto bg-surface p-4 text-gray-100 lg:p-6">
      <div className="mx-auto w-full max-w-2xl space-y-4 py-4">
        <header className="space-y-2" role="status">
          <h2 className="flex items-center gap-3 text-xl font-semibold">
            {isReady ? <CheckCircle2 aria-hidden className="text-emerald-400" />
              : cancelled || interrupted ? <Clock aria-hidden className="text-gray-300" />
              : isFailed ? <XCircle aria-hidden className="text-red-400" />
              : quiet || error || cancelling ? <Clock aria-hidden className="text-amber-300" />
              : <Loader2 aria-hidden className="animate-spin text-accent motion-reduce:animate-none" />}
            {title}
          </h2>
          {waiting && !cancelling && !error && (
            <p className="text-sm text-gray-300">Waiting for transcription results. The provider hasn’t reported progress yet.</p>
          )}
          {running && !error && <p className="text-sm text-gray-300">{cancelling ? "Waiting for the current operation to stop" : activeLabel || "Waiting for the next stage"}</p>}
          {quiet && !error && <p className="text-sm text-amber-200">No recent progress reported. The engine may still be working.</p>}
          {error && <p className="text-sm text-amber-200">{error} Checking again automatically.</p>}
        </header>
        <section className="space-y-3 rounded-lg border border-surface-border bg-surface-raised p-4 tabular-nums">
          <div className="flex items-baseline justify-between text-sm">
            Overall progress
            <strong className="text-xl">{percent === undefined ? "—" : `${percent}%`}</strong>
          </div>
          <Meter label="Video processing" percent={percent} />
          <dl className="grid grid-cols-2 gap-3 text-xs text-gray-400 sm:grid-cols-3">
            <div><dt>Elapsed</dt><dd className="mt-1 text-sm text-gray-100">{formatDuration(status?.total_elapsed_seconds)}</dd></div>
            {running && <div><dt>Current stage left</dt><dd className="mt-1 text-sm text-gray-100">
              {waiting || error || quiet || cancelling ? "—" : eta != null && eta > 0 ? `~${formatDuration(eta)}` : "Estimating…"}
            </dd></div>}
            <div><dt>Last activity</dt><dd className="mt-1 text-sm text-gray-100">
              {age === null ? "—" : running ? `${formatDuration(age)} ago` : new Date(updated).toLocaleTimeString()}
            </dd></div>
          </dl>
        </section>
        {(cancelled || interrupted) && <p role="status" className="text-sm text-gray-300">{cancelled ? "Processing stopped at your request." : "Processing stopped unexpectedly."} {job?.retryable && "Resume from verified work or restart with the same recording."}</p>}
        {isFailed && (
          <div role="alert" className="space-y-1 break-words rounded-lg border border-amber-400/30 bg-amber-500/10 p-4 text-sm text-gray-200">
            <p>{job?.error || status?.error_message ? api.friendlyErrorMessage(job?.error || status?.error_message) : "Analysis stopped before the editor was ready."}</p>
            {job?.remediation && <p>{job.remediation}</p>}
            {job?.retryable && <p>Resume from verified work or start again using the same source video.</p>}
          </div>
        )}
        {actionError && <p role="alert" className="text-sm text-red-300">{actionError}</p>}
        {reviewNotes.length > 0 && <section aria-label="Analysis quality" className="rounded-lg border border-amber-400/30 bg-amber-500/10 p-4 text-sm text-amber-100">
          <h3 className="font-semibold">Results to review</h3>
          <ul className="mt-1 list-disc space-y-1 pl-5">{reviewNotes.map(warning => <li key={warning} className="break-words">{warning}</li>)}</ul>
        </section>}
        <div className="flex flex-wrap items-center gap-2">
          {isReady && <button type="button" onClick={onComplete} className="inline-flex min-h-11 items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">Open Editor <ArrowRight aria-hidden className="h-4 w-4" /></button>}
          {stopped && job?.retryable !== false && <>
            <button type="button" disabled={!!action} onClick={() => void perform("retry")} className="inline-flex min-h-11 items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              <RefreshCw aria-hidden className="h-4 w-4" />{action === "retry" ? "Starting…" : cancelled || interrupted ? "Resume processing" : "Retry processing"}
            </button>
            <button type="button" disabled={!!action} onClick={() => void perform("restart")} className={controls}>{action === "restart" ? "Restarting…" : "Restart processing"}</button>
          </>}
          {isFailed && onOpenSettings && <button type="button" disabled={!!action} className={controls} onClick={onOpenSettings}>Change provider</button>}
          {running && job?.cancellable && <button type="button" disabled={cancelling} className={controls} onClick={() => void perform("cancel")}>{cancelling ? "Stopping…" : "Cancel processing"}</button>}
          {onBack && <button type="button" className={controls} onClick={onBack}>Return to Projects</button>}
        </div>
        <ol aria-label="Processing stages" className="space-y-1 text-sm">
          {STEP_ORDER.map(({ key, label }) => {
            if ((key === "queued" || key === "extracting_audio") && !active.includes(key) && !timing[key] && !status?.steps_completed?.includes(key)) return null;
            const skipReason = timing[key]?.summary?.skip_reason;
            const detail = status?.step_progress?.[key];
            const failure = cancelled || interrupted ? undefined : status?.steps_failed?.[key]?.error || timing[key]?.error;
            const done = status?.steps_completed?.includes(key) || (isReady && key === "awaiting_review");
            const current = running && active.includes(key) && !failure && !done;
            const elapsed = timing[key]?.elapsed_seconds ?? status?.steps_failed?.[key]?.elapsed_seconds
              ?? detail?.elapsed_seconds ?? (current && key === status?.current_step ? status.current_step_elapsed_seconds : undefined);
            const providerWait = waiting && key === "transcribing";
            const fraction = providerWait ? undefined : detail?.fraction;
            const progress = fraction != null && Number.isFinite(fraction) ? Math.max(0, Math.min(current ? 99 : 100, Math.floor(fraction * 100))) : undefined;
            const speed = detail?.processed_seconds && elapsed && elapsed > 0 ? detail.processed_seconds / elapsed : null;
            const provider = [detail?.provider, detail?.model].filter(Boolean).join(" · ");
            return (
              <li key={key} className={`flex items-start gap-3 rounded-md border px-3 py-2.5 ${current ? "border-accent/40 bg-accent/10" : "border-transparent"}`}>
                {failure ? <XCircle aria-label="Failed" className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                  : skipReason ? <SkipForward aria-label="Skipped" className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
                  : done ? <CheckCircle2 aria-label="Complete" className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                  : current && !quiet && !error && !cancelling ? <Loader2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-accent motion-reduce:animate-none" />
                  : <Clock aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />}
                <div className="min-w-0 flex-1 space-y-1 break-words">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className={done || current ? "text-gray-100" : "text-gray-400"}>{label}</span>
                    <span className="text-xs tabular-nums text-gray-300">
                      {[current && (cancelling ? "Stopping" : quiet || error ? "Last reported" : progress !== undefined ? `${progress}%` : "In progress"), elapsed != null && formatDuration(elapsed)].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                  {Boolean(skipReason) && <p className="text-xs text-gray-300">Skipped · {String(skipReason).replace(/_/g, " ")}</p>}
                  {provider && <p className="text-xs text-gray-300">{provider}</p>}
                  {key === "embedding_transcript" && Number(status?.steps_timing?.[key]?.summary?.chunks_embedded) > 0 &&
                    <p className="text-xs text-gray-300">{Number(status?.steps_timing?.[key]?.summary?.chunks_embedded)} transcript sections indexed</p>}
                  {key === "awaiting_review" && current && !detail?.message &&
                    <p className="text-xs text-gray-300">Applying cleanup preferences and saving your timeline</p>}
                  {current && detail?.message && <p className="text-xs text-gray-300">{detail.message}</p>}
                  {failure && <p className="text-xs text-red-300">{api.friendlyErrorMessage(failure)}</p>}
                  {current && !providerWait && detail?.processed_seconds != null && detail.total_seconds != null && <p className="text-xs tabular-nums text-gray-300">
                    {formatDuration(detail.processed_seconds)} of {formatDuration(detail.total_seconds)} processed
                    {speed ? ` · ${speed.toFixed(2)}× real time` : ""}
                  </p>}
                  {current && progress !== undefined && <Meter label={label} percent={progress} />}
                </div>
              </li>
            );
          })}
        </ol>
        <details className="space-y-3 text-xs text-gray-300">
          <summary className="cursor-pointer py-3 text-sm">View details</summary>
          {job && <p className="break-words">{job.type} · {job.state.replace(/_/g, " ")} · {job.job_id}</p>}
          {job?.message && <p className="break-words">{job.message}</p>}
        {(transcriptionSummary || fluencySummary || agentSummaries.length > 0) && (
          <div className="space-y-3 rounded-lg border border-surface-border bg-surface-raised p-4 text-xs text-gray-300">
            {transcriptionSummary && (
              <div>
                <div className="font-semibold text-gray-100">Transcription route</div>
                <div className="mt-1 leading-5">{formatTranscriptionRoute(transcriptionSummary)}</div>
              </div>
            )}
            {agentSummaries.length > 0 && (
              <div>
                <div className="font-semibold text-gray-100">Planning routes</div>
                <div className="mt-1 leading-5">{formatAgentRoutes(agentSummaries)}</div>
              </div>
            )}
            {fluencySummary && (
              <div>
                <div className="font-semibold text-gray-100">Delivery analysis</div>
                <div className="mt-1 leading-5">{formatFluencySummary(fluencySummary)}</div>
              </div>
            )}
            {visualSummary && (
              <div>
                <div className="font-semibold text-gray-100">Visual analysis</div>
                <div className="mt-1 leading-5">{formatVisualSummary(visualSummary)}</div>
              </div>
            )}
          </div>
        )}

        </details>
      </div>
    </div>
  );
}

function Meter({ label, percent }: { label: string; percent?: number }) {
  return (
    <div className="h-2 overflow-hidden rounded-full bg-surface-overlay" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      {percent === undefined
        ? <div className="h-full rounded-full bg-accent/40 motion-safe:animate-pulse" />
        : <div className="h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />}
    </div>
  );
}

function formatDuration(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${Number(seconds.toFixed(1))}s`;
  return `${Math.floor(rounded / 60)}m ${String(rounded % 60).padStart(2, "0")}s`;
}

function formatTranscriptionRoute(summary: Record<string, unknown>): string {
  const route = summary.transcription_route as Record<string, unknown> | undefined;
  if (!route) {
    return String(summary.provider ?? "Provider not reported");
  }
  const mode = String(route.mode ?? "unknown");
  const selected = String(route.selected_provider ?? summary.provider ?? "unknown");
  const attempted = Array.isArray(route.attempted_providers)
    ? route.attempted_providers.join(" -> ")
    : selected;
  const fallbackFrom = route.fallback_from ? `, fallback from ${String(route.fallback_from)}` : "";
  return `${mode.toUpperCase()}: ${attempted}; selected ${selected}${fallbackFrom}`;
}

function formatAgentRoutes(summaries: Record<string, unknown>[]): string {
  const routes = summaries
    .map((summary) => {
      const provider = summary.chat_provider ? String(summary.chat_provider) : null;
      const visionProvider = summary.vision_provider ? String(summary.vision_provider) : null;
      const model = summary.model ? String(summary.model) : null;
      if (visionProvider) return `vision: ${visionProvider}`;
      if (!provider && !model) return null;
      return [provider, model].filter(Boolean).join(" / ");
    })
    .filter(Boolean);

  return routes.length > 0 ? Array.from(new Set(routes)).join("; ") : "Provider not reported";
}

function formatFluencySummary(summary: Record<string, unknown>): string {
  const fillers = Number(summary.total_fillers ?? 0);
  const pauses = Number(summary.pauses_detected ?? 0);
  const updated = Number(summary.segments_updated ?? 0);
  const fallbackSegments = Number(summary.fallback_segments ?? 0);
  const failedBatches = Number(summary.batches_failed ?? 0);
  const diagnostics = failedBatches > 0 || fallbackSegments > 0
    ? `; fallback segments ${fallbackSegments}, failed batches ${failedBatches}`
    : "";
  return `${fillers} fillers detected, ${pauses} pause regions, ${updated} segments updated${diagnostics}`;
}

function formatVisualSummary(summary: Record<string, unknown>): string {
  const scenes = Number(summary.scenes_detected ?? 0);
  const source = String(summary.analysis_source ?? "not reported").replace(/_/g, " ");
  const structureCount = Number(summary.structure_reference_count ?? 0);
  const skipReason = summary.skip_reason ? `; ${String(summary.skip_reason)}` : "";
  return `${scenes} scene changes, ${structureCount} structure references, source: ${source}${skipReason}`;
}
