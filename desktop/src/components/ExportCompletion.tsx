import { useEffect, useRef, useState } from "react";
import { CheckCircle2, FolderOpen, Play } from "lucide-react";
import type { RenderedExportInfo } from "../../../contracts/rebuild/desktop";
import type { VideoExports } from "../types/api";
import * as api from "../lib/api";
import { DownloadAction, formatExportBytes, SaveFiles } from "./DownloadAction";

interface Props {
  videoId: string;
  projectName?: string;
  exportKey?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  sectionClipsAvailable?: boolean;
}

const additionalArtifacts = [
  ["subtitles_srt", "Subtitles (SRT)", api.getSubtitleDownloadUrl],
  ["subtitles_vtt", "Subtitles (VTT)", api.getSubtitleVttUrl],
  ["chapters", "Chapter Markers (TXT)", api.getChaptersDownloadUrl],
  ["edit_plan_json", "Edit Plan (JSON)", api.getPlanExportUrl],
  ["quality_report_json", "Quality Report (JSON)", api.getQualityReportExportUrl],
  ["mode_comparison_json", "Mode Comparison (JSON)", api.getModeComparisonExportUrl],
  ["mode_comparison_markdown", "Mode Comparison (Markdown)", api.getModeComparisonSummaryUrl],
  ["editing_evidence_json", "Editing Evidence (JSON)", api.getEditingEvidenceExportUrl],
  ["editing_evidence_markdown", "Evidence Summary (Markdown)", api.getEditingEvidenceSummaryUrl],
  ["before_after_comparison_json", "Before/After Comparison (JSON)", api.getBeforeAfterComparisonUrl],
  ["timeline_decisions_csv", "Timeline Decisions (CSV)", api.getTimelineDecisionsUrl],
  ["provider_mode_trace_json", "Provider Mode Trace (JSON)", api.getProviderModeTraceUrl],
  ["metrics_summary_json", "Metrics Summary (JSON)", api.getMetricsSummaryUrl],
  ["editing_evidence_bundle", "Evidence Bundle (ZIP)", api.getEditingEvidenceBundleUrl],
  ["original_transcript_txt", "Original Transcript (TXT)", (id: string) => api.getTranscriptExportUrl(id, "txt")],
  ["original_transcript_timestamped_txt", "Timestamped Transcript (TXT)", (id: string) => api.getTranscriptExportUrl(id, "timestamped_txt")],
  ["original_transcript_json", "Original Transcript (JSON)", (id: string) => api.getTranscriptExportUrl(id, "json")],
  ["original_transcript_segments_csv", "Original Transcript Segments (CSV)", (id: string) => api.getTranscriptExportUrl(id, "csv")],
] as const;

function formatDuration(seconds: number): string {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

export function ExportCompletion(props: Props) {
  return <CompletedExport key={`${props.videoId}:${props.exportKey ?? ""}`} {...props} />;
}

function CompletedExport({ videoId, projectName, exportKey, durationSeconds, width, height, sectionClipsAvailable }: Props) {
  const [info, setInfo] = useState<RenderedExportInfo | null>(null);
  const [catalog, setCatalog] = useState<VideoExports | null>(null);
  const [detailsError, setDetailsError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [actionError, setActionError] = useState("");
  const [retry, setRetry] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [metadata, setMetadata] = useState({ duration: durationSeconds, width, height });
  const media = useRef<HTMLMediaElement | null>(null);
  const native = Boolean(typeof window !== "undefined" && window.aiveDesktop);
  const audioOnly = Boolean(info && info.format !== "mp4");
  const href = api.getVideoDownloadUrl(videoId);
  const playbackUrl = exportKey ? `${href}?delivery=${encodeURIComponent(exportKey)}` : href;
  const additional: { label: string; href: string }[] = additionalArtifacts
    .filter(([kind]) => catalog?.exports[kind]?.available)
    .map(([, label, url]) => ({ label, href: url(videoId) }));
  if (sectionClipsAvailable) additional.push({ label: "Subtopic Clip Manifest (JSON)", href: api.getSectionClipsManifestUrl(videoId) });

  useEffect(() => {
    let active = true;
    setDetailsError("");
    setCatalogError("");
    void api.inspectRenderedExport(videoId).then(next => {
      if (active) setInfo(next);
    }).catch(error => {
      if (active) setDetailsError(api.friendlyErrorMessage(error));
    });
    void api.getVideoExports(videoId).then(next => {
      if (active) setCatalog(next);
    }).catch(error => {
      if (active) setCatalogError(api.friendlyErrorMessage(error));
    });
    return () => { active = false; };
  }, [videoId, retry]);

  const showOutput = async () => {
    setActionError("");
    try { await api.revealRenderedExport(videoId); }
    catch (error) { setActionError(api.friendlyErrorMessage(error)); }
  };
  const play = async () => {
    setActionError("");
    setPlaying(true);
    try { await media.current?.play(); }
    catch { setActionError("The player could not start. Use the player controls or save a copy to open in another player."); }
  };
  const readMetadata = (element: HTMLMediaElement) => {
    const video = element instanceof HTMLVideoElement ? element : null;
    setMetadata({
      duration: Number.isFinite(element.duration) && element.duration > 0 ? element.duration : durationSeconds,
      width: video?.videoWidth || width,
      height: video?.videoHeight || height,
    });
  };
  const player = {
    src: playbackUrl,
    controls: true,
    preload: "metadata",
    hidden: !playing,
    ref: (element: HTMLMediaElement | null) => { media.current = element; },
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => readMetadata(event.currentTarget),
    onError: () => {
      if (playing) setActionError("The local player could not load this export. Save a copy to open in another player.");
    },
  };
  const openStyle = "inline-flex items-center justify-center gap-2 rounded-md border border-surface-border px-3 py-2 text-sm font-semibold text-gray-100 hover:bg-surface-overlay focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

  return (
    <section aria-label="Export result" className="space-y-4 rounded-xl border border-green-400/30 bg-green-500/5 p-4">
      <div className="space-y-1">
        <h3 className="flex items-center gap-2 font-semibold text-white">
          <CheckCircle2 aria-hidden="true" className="h-5 w-5 shrink-0 text-green-400" />
          {info ? (audioOnly ? "Your audio is ready" : "Your video is ready") : "Export complete"}
        </h3>
        {projectName && <p className="break-words text-sm text-gray-200">{projectName}</p>}
        <p className="text-xs text-gray-400">Aivora generated a local copy. Save a copy to a folder you choose.</p>
      </div>
      {info && (
        <>
          <dl className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
            {typeof metadata.duration === "number" && metadata.duration > 0 && <div><dt className="text-xs text-gray-400">Duration</dt><dd>{formatDuration(metadata.duration)}</dd></div>}
            {!audioOnly && metadata.width && metadata.height && <div><dt className="text-xs text-gray-400">Resolution</dt><dd>{metadata.width} × {metadata.height}</dd></div>}
            <div><dt className="text-xs text-gray-400">Format</dt><dd>{info.format.toUpperCase()}</dd></div>
            {info.bytes !== null && <div><dt className="text-xs text-gray-400">File size</dt><dd>{formatExportBytes(info.bytes)}</dd></div>}
          </dl>
          <div className="flex flex-wrap items-start gap-2">
            <button type="button" className={openStyle} onClick={() => void play()}><Play aria-hidden="true" className="h-4 w-4" />{audioOnly ? "Play audio" : "Play video"}</button>
            {native && <button type="button" className={openStyle} onClick={() => void showOutput()}><FolderOpen aria-hidden="true" className="h-4 w-4" />Show export in Folder</button>}
          </div>
          {audioOnly ? <audio {...player} className="w-full" /> : <video {...player} className="max-h-96 w-full rounded-md bg-black" />}
          {actionError && <p className="text-xs text-yellow-200" role="alert">{actionError}</p>}
        </>
      )}
      <DownloadAction href={href} label={info ? (audioOnly ? "Save audio as…" : "Save video as…") : "Save rendered export as…"} projectName={projectName} primary />
      {catalog && additional.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-semibold text-gray-200">Additional files</h4>
          {native && <SaveFiles label="Save all deliverables…" files={[{ href, label: audioOnly ? "Lecture Audio" : "Rendered Export" }, ...additional]} projectName={projectName} multiple />}
          <div className="grid gap-2 sm:grid-cols-2">
            {additional.map(file => <DownloadAction key={file.href} {...file} projectName={projectName} />)}
          </div>
        </div>
      )}
      {(!info && !detailsError || !catalog && !catalogError) && <p className="text-xs text-gray-400" role="status">Reading available export details…</p>}
      {(detailsError || catalogError) && (
        <div className="space-y-1 text-xs">
          {detailsError && <p className="text-yellow-200" role="alert">{detailsError}</p>}
          {catalogError && <p className="text-yellow-200" role="alert">Additional files could not be listed. {catalogError}</p>}
          <button type="button" className="text-accent-100 underline" onClick={() => setRetry(value => value + 1)}>Refresh export details</button>
        </div>
      )}
    </section>
  );
}
