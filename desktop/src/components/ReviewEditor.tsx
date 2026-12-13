import { forwardRef, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import type { CSSProperties, VideoHTMLAttributes } from "react";
import "./ReviewEditor.css";
import { useSegments, usePlaybackSync, useProcessingStatus } from "../hooks/useApi";
import { useCommandShortcuts } from "../hooks/useCommandShortcuts";
import { EditorialTimeline, Timeline } from "./Timeline";
import { TranscriptPanel } from "./TranscriptPanel";
import { SourceSyncPanel } from "./SourceSyncPanel";
import { SyncedSourceVideo } from "./SyncedSourceVideo";
import { useSlidePreview } from "./useSlidePreview";
import { CommandPalette, type CommandPaletteCommand } from "./CommandPalette";
import {
  DEFAULT_LAYOUT_PREVIEW_SETTINGS,
  GUIDED_WORKFLOW_STEPS,
  GuidedWorkflowPanel,
  GuidedWorkflowStepper,
  layoutCueAtTime,
  layoutPreviewSettingsFromCue,
  type LayoutPreviewSettings,
  type PolishPreview,
  type GuidedWorkflowStepId,
} from "./GuidedWorkflow";
import * as api from "../lib/api";
import type {
  Chapter,
  Segment,
  AnnotationAction,
  AnimationSettings,
  EducationalOverlayAction,
  EndCardAction,
  EditPlan,
  CleanApplyResult,
  SegmentAction,
  RevalidationResult,
  EditDecisionSync,
  TranscriptCutDecision,
  TranscriptCutDecisionRequest,
  TranscriptCutTrimUpdateRequest,
  TranscriptTimeline,
  ProjectAsset,
  ProjectReadiness,
  SemanticRenderPlan,
  EditorialBlock,
  Video,
} from "../types/api";
import {
  Activity,
  AlertTriangle,
  CheckSquare,
  Clock3,
  Download,
  Film,
  FileText,
  FolderOpen,
  Keyboard,
  Layers,
  Loader2,
  MonitorPlay,
  Pause,
  Play,
  RadioTower,
  Redo2,
  Scissors,
  Settings,
  SkipBack,
  SkipForward,
  Undo2,
} from "lucide-react";

interface Props {
  videoId: string;
  projectName?: string;
  videoFilename?: string;
  onOpenSettings: () => void;
}

type LeftPanelTab = "transcript" | "assets";

type SegmentOverrideSnapshot = {
  segment_id: string;
  segment_index: number;
  teacher_action: SegmentAction | null;
  teacher_note: string | null;
  is_teacher_modified: boolean;
};

type SegmentHistoryEntry = {
  id: string;
  kind: "segment_override";
  label: string;
  before: SegmentOverrideSnapshot;
  after: SegmentOverrideSnapshot;
};

type BulkSegmentHistoryEntry = {
  id: string;
  kind: "bulk_segment_override";
  label: string;
  before: SegmentOverrideSnapshot[];
  after: SegmentOverrideSnapshot[];
};

type TranscriptCutHistoryEntry = {
  id: string;
  kind: "transcript_cut_create" | "transcript_cut_delete";
  label: string;
  decision: TranscriptCutDecision;
  request: TranscriptCutDecisionRequest;
};

type TranscriptCutTrimHistoryEntry = {
  id: string;
  kind: "transcript_cut_trim_update";
  label: string;
  before: TranscriptCutDecision;
  after: TranscriptCutDecision;
};

type EditHistoryEntry =
  | { id: string; kind: "silence_trims"; label: string; decisionIds: string[] }
  | SegmentHistoryEntry
  | BulkSegmentHistoryEntry
  | TranscriptCutHistoryEntry
  | TranscriptCutTrimHistoryEntry;
type HistoryDirection = "undo" | "redo";

type GeneratedSlidePreview = {
  enabled: boolean;
  title: string;
  subtitle: string;
  sourceName: string;
  bullets: string[];
  imageUrl?: string | null;
};

function savedWorkflowSteps(plan: EditPlan | null): GuidedWorkflowStepId[] {
  const progress = plan?.metadata?.workflow_progress;
  if (!progress || typeof progress !== "object" || Array.isArray(progress)) return [];
  const completed = (progress as Record<string, unknown>).completed_steps;
  if (!Array.isArray(completed)) return [];
  return GUIDED_WORKFLOW_STEPS.filter(step => completed.includes(step.id)).map(step => step.id);
}

export function ReviewEditor({ videoId, videoFilename, projectName, onOpenSettings }: Props) {
  const { segments, loading, loadError, reload: reloadSegments, applySegmentOverride, acceptAllHighConfidence } = useSegments(videoId);
  const { currentTime, setCurrentTime, isPlaying, setIsPlaying, videoRef, seekTo: seekPlayback, togglePlay: togglePlayback } = usePlaybackSync();
  const [selectedSegment, setSelectedSegment] = useState<Segment | null>(null);
  const [activeWorkflowStep, setActiveWorkflowStep] = useState<GuidedWorkflowStepId>("transcribe");
  const [completedWorkflowSteps, setCompletedWorkflowSteps] = useState<Set<GuidedWorkflowStepId>>(() => new Set());
  const [layoutPreviewSettings, setLayoutPreviewSettings] = useState<LayoutPreviewSettings>(DEFAULT_LAYOUT_PREVIEW_SETTINGS);
  const [layoutGesture, setLayoutGesture] = useState<{blockId: string; patch: Partial<LayoutPreviewSettings>} | null>(null);
  const [layoutDraftDirty, setLayoutDraftDirty] = useState(false);
  const [draftSlideIndex, setDraftSlideIndex] = useState<number | null>(null);
  const [layoutDraftBlockId, setLayoutDraftBlockId] = useState<string | null>(null);
  const seekTo = useCallback((time: number) => {
    if (layoutDraftDirty) return;
    seekPlayback(time);
    setSelectedSegment(segments.find(segment => time >= segment.start_time && time < segment.end_time) ?? null);
  }, [layoutDraftDirty, segments, seekPlayback]);
  const togglePlay = useCallback(() => {
    if (!layoutDraftDirty) return togglePlayback();
  }, [layoutDraftDirty, togglePlayback]);
  const [leftPanelTab, setLeftPanelTab] = useState<LeftPanelTab>("transcript");
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [plan, setPlan] = useState<EditPlan | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [selectedEducationalOverlayId, setSelectedEducationalOverlayId] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<RevalidationResult | null>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [chaptersLoading, setChaptersLoading] = useState(true);
  const [chapterError, setChapterError] = useState("");
  const chapterRequest = useRef(0);
  const [polish, setPolish] = useState<PolishPreview | null>(null);
  const [panelDraft, setPanelDraft] = useState(false);
  const [planError, setPlanError] = useState("");
  const [previewState, setPreviewState] = useState<"loading" | "ready" | "error">("loading");
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [transcriptError, setTranscriptError] = useState("");
  const [compositionError, setCompositionError] = useState("");
  const [transcriptTimeline, setTranscriptTimeline] = useState<TranscriptTimeline | null>(null);
  const [transcriptCuts, setTranscriptCuts] = useState<TranscriptCutDecision[]>([]);
  const [editDecisionSync, setEditDecisionSync] = useState<EditDecisionSync | null>(null);
  const [semanticRenderPlan, setSemanticRenderPlan] = useState<SemanticRenderPlan | null>(null);
  const [videoDetail, setVideoDetail] = useState<Video | null>(null);
  const [projectAssets, setProjectAssets] = useState<ProjectAsset[]>([]);
  const [readiness, setReadiness] = useState<ProjectReadiness | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [transcriptCutsLoading, setTranscriptCutsLoading] = useState(false);
  const [undoStack, setUndoStack] = useState<EditHistoryEntry[]>([]);
  const [redoStack, setRedoStack] = useState<EditHistoryEntry[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [approving, setApproving] = useState(false);
  const [cleanApplying, setCleanApplying] = useState(false);
  const segmentLock = useRef(false);
  const [segmentSave, setSegmentSave] = useState<{
    draft: SegmentOverrideSnapshot;
    state: "saving" | "failed" | "saved";
    error?: string;
  } | null>(null);
  const unresolved = segmentSave?.state === "saving" || segmentSave?.state === "failed";
  const editBusy = unresolved || historyBusy || cleanApplying || approving;
  useEffect(() => {
    if (!editBusy && !layoutDraftDirty && !panelDraft) return;
    const guard = (event: Event) => {
      event.preventDefault();
      if (event.type === "beforeunload") event.returnValue = false;
      else window.alert(layoutDraftDirty ? "Apply or discard the layout draft before leaving." :
        "Finish saving or resolve the pending edit before leaving.");
    };
    window.addEventListener("beforeunload", guard);
    window.addEventListener("aivora:before-leave-editor", guard);
    return () => {
      window.removeEventListener("beforeunload", guard);
      window.removeEventListener("aivora:before-leave-editor", guard);
    };
  }, [editBusy, layoutDraftDirty, panelDraft]);
  const [renderCancelling, setRenderCancelling] = useState(false);
  const [renderPollVersion, setRenderPollVersion] = useState(0);
  const [duration, setDuration] = useState(0);
  const [videoSrc, setVideoSrc] = useState("");
  const readinessRequestId = useRef(0);
  const semanticRequestId = useRef(0);
  const planRequestId = useRef(0);
  const syncRequestId = useRef(0);
  const assetRevision = useRef(0);
  const sourceScopeRef = useRef<{ videoId: string; projectId: string | null } | null>(null);
  const currentProjectId = videoDetail?.id === videoId ? videoDetail.project_id : null;

  useLayoutEffect(() => {
    const scope = { videoId, projectId: currentProjectId };
    sourceScopeRef.current = scope;
    ++semanticRequestId.current;
    setSemanticRenderPlan(null);
    return () => {
      if (sourceScopeRef.current === scope) sourceScopeRef.current = null;
      ++semanticRequestId.current;
    };
  }, [videoId, currentProjectId]);
  const workflowScopeRef = useRef<{ videoId: string } | null>(null);
  const workflowSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const planVideoIdRef = useRef<string | null>(null);
  const { status: processingStatus, error: processingError } = useProcessingStatus(videoId, 1500, renderPollVersion);

  const refreshReadiness = useCallback(async () => {
    const requestId = readinessRequestId.current + 1;
    readinessRequestId.current = requestId;
    setReadinessLoading(true);
    try {
      const result = await api.getVideoReadiness(videoId);
      if (requestId === readinessRequestId.current) setReadiness(result);
      return result;
    } catch {
      if (requestId === readinessRequestId.current) setReadiness(null);
      return null;
    } finally {
      if (requestId === readinessRequestId.current) setReadinessLoading(false);
    }
  }, [videoId]);

  useEffect(() => {
    const scope = { videoId };
    workflowScopeRef.current = scope;
    planVideoIdRef.current = null;
    workflowSaveQueue.current = Promise.resolve();
    const request = ++planRequestId.current;
    setPlan(null);
    setSegmentSave(null);
    setCompletedWorkflowSteps(new Set());
    setActiveWorkflowStep("transcribe");
    api.getEditPlan(videoId).then(updatedPlan => {
      if (workflowScopeRef.current !== scope || planRequestId.current !== request) return;
      planVideoIdRef.current = videoId;
      setPlan(updatedPlan);
      setPlanError("");
    }).catch(error => {
      if (workflowScopeRef.current === scope && request === planRequestId.current) setPlanError(api.friendlyErrorMessage(error));
    });
    return () => {
      if (workflowScopeRef.current === scope) workflowScopeRef.current = null;
    };
  }, [videoId]);

  useEffect(() => {
    void refreshReadiness();
  }, [refreshReadiness]);

  const refreshSemanticRenderPlan = useCallback(async () => {
    const scope = sourceScopeRef.current;
    if (!scope || scope.videoId !== videoId || scope.projectId !== currentProjectId) return;
    const requestId = ++semanticRequestId.current;
    try {
      const renderPlan = await api.regenerateSemanticRenderPlan(videoId);
      if (sourceScopeRef.current === scope && requestId === semanticRequestId.current) {
        setSemanticRenderPlan(renderPlan);
        setCompositionError("");
      }
    } catch (error) {
      if (sourceScopeRef.current === scope && requestId === semanticRequestId.current) {
        setCompositionError(api.friendlyErrorMessage(error));
      }
    }
  }, [videoId, currentProjectId]);

  const handleSourceSyncSaved = useCallback(async (assets: ProjectAsset[]) => {
    const scope = sourceScopeRef.current;
    if (!scope || scope.videoId !== videoId || scope.projectId !== currentProjectId || !currentProjectId) return;
    if (assets.some(asset => asset.project_id !== currentProjectId)) return;
    ++assetRevision.current;
    setProjectAssets(previous => {
      if (sourceScopeRef.current !== scope) return previous;
      const merged = new Map(previous.filter(asset => asset.project_id === currentProjectId).map(asset => [asset.id, asset]));
      for (const asset of assets) merged.set(asset.id, asset);
      return Array.from(merged.values());
    });
    await refreshSemanticRenderPlan();
  }, [videoId, currentProjectId, refreshSemanticRenderPlan]);

  const initialPreview = useRef<string | null>(null);
  useEffect(() => {
    if (videoDetail?.id !== videoId || !plan || planVideoIdRef.current !== videoId) return;
    const key = JSON.stringify([videoId, currentProjectId]);
    if (initialPreview.current === key) return;
    initialPreview.current = key;
    const saved = plan.render_plan;
    if (saved?.video?.id === videoId && Array.isArray(saved.scenes) && saved.scenes.length && Array.isArray(saved.slides)) {
      setSemanticRenderPlan(saved as SemanticRenderPlan);
    } else {
      void refreshSemanticRenderPlan();
    }
  }, [videoDetail?.id, videoId, currentProjectId, plan, refreshSemanticRenderPlan]);

  useEffect(() => {
    let cancelled = false;
    ++assetRevision.current;
    setProjectAssets([]);
    api.getVideo(videoId)
      .then(video => {
        if (cancelled) return;
        setVideoDetail(video);
        if (!video.project_id) {
          setProjectAssets([]);
          return;
        }
        const revision = assetRevision.current;
        api.listProjectAssets(video.project_id)
          .then(assets => {
            if (!cancelled && revision === assetRevision.current) {
              setProjectAssets(assets.filter(asset => asset.project_id === video.project_id));
            }
          })
          .catch(() => {
            if (!cancelled && revision === assetRevision.current) setProjectAssets([]);
          });
      })
      .catch(() => {
        if (!cancelled) {
          setVideoDetail(null);
          setProjectAssets([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [videoId]);

  useEffect(() => {
    if (activeWorkflowStep === "layout") return;
    setLayoutPreviewSettings(layoutPreviewSettingsFromCue(layoutCueAtTime(plan?.layout_cues ?? [], currentTime) ?? plan?.layout_cues[0]));
  }, [activeWorkflowStep, currentTime, layoutDraftDirty, plan?.layout_cues]);

  useEffect(() => {
    setUndoStack([]);
    setRedoStack([]);
  }, [videoId]);

  useEffect(() => {
    if (!panelDraft && !layoutDraftDirty && (videoDetail?.status === "rendering" || processingStatus?.current_step === "rendering")) {
      setActiveWorkflowStep("export");
    }
  }, [processingStatus?.current_step, videoDetail?.status]);

  useEffect(() => {
    setSelectedSegment(prev => {
      if (!prev) return prev;
      return segments.find(segment => segment.id === prev.id) ?? null;
    });
  }, [segments]);

  const loadChapters = useCallback(async (mode: "read" | "save" | "regenerate" = "read", draft?: Chapter[]) => {
    const requestId = ++chapterRequest.current;
    setChaptersLoading(true);
    setChapterError("");
    try {
      const result = mode === "read" ? await api.getChapters(videoId)
        : await api.request<{chapters: Chapter[]}>(`/videos/${videoId}/chapters${mode === "regenerate" ? "/regenerate" : ""}`, {
          method: mode === "save" ? "PUT" : "POST",
          body: draft && JSON.stringify({ chapters: draft }),
        }, 30000);
      if (requestId !== chapterRequest.current) return false;
      setChapters(result.chapters);
      if (mode !== "read") setPlan(previous => previous ? { ...previous, chapters: result.chapters.map(c => ({...c})), is_approved: false } : null);
      return true;
    } catch (error) {
      if (requestId === chapterRequest.current) setChapterError(api.friendlyErrorMessage(error));
      return false;
    } finally {
      if (requestId === chapterRequest.current) setChaptersLoading(false);
    }
  }, [videoId]);

  useEffect(() => {
    if (!plan || chapterRequest.current) return;
    const saved = plan.chapters?.filter(c => Number.isFinite(c.timestamp) && typeof c.label === "string") ?? [];
    if (saved.length) {
      ++chapterRequest.current;
      setChapters(saved as unknown as Chapter[]);
      setChaptersLoading(false);
    } else void loadChapters();
  }, [plan, loadChapters]);

  const transcriptRequest = useRef(0);
  const loadTranscriptEditingData = useCallback(async () => {
    const request = ++transcriptRequest.current;
    const syncId = ++syncRequestId.current;
    setTranscriptCutsLoading(true);
    setTranscriptError("");
    const results = await Promise.allSettled([
      api.getTranscriptTimeline(videoId).then(value => { if (request === transcriptRequest.current) setTranscriptTimeline(value); }),
      api.getTranscriptCutDecisions(videoId).then(value => { if (request === transcriptRequest.current) setTranscriptCuts(value); }),
      api.getEditDecisionSync(videoId).then(value => { if (syncId === syncRequestId.current) setEditDecisionSync(value); }),
    ]);
    if (request !== transcriptRequest.current) return;
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") setTranscriptError(api.friendlyErrorMessage(failure.reason));
    setTranscriptCutsLoading(false);
  }, [videoId]);

  useEffect(() => {
    void loadTranscriptEditingData();
  }, [loadTranscriptEditingData]);

  useEffect(() => {
    if (planVideoIdRef.current !== videoId) return;
    setCompletedWorkflowSteps(prev => {
      const next = new Set(prev);
      for (const step of savedWorkflowSteps(plan)) next.add(step);
      if (Number((plan?.metadata?.layout_review as {outstanding?:number} | undefined)?.outstanding) > 0)
        next.delete("layout");
      if (plan?.is_approved && !processingStatus?.render_job?.result?.range_output && (processingStatus?.render_job?.status === "completed" ||
          (!processingStatus?.render_job && processingStatus?.status === "completed"))) next.add("export");
      else next.delete("export");
      return next;
    });
  }, [processingStatus, plan, videoId]);

  useEffect(() => {
    setPreviewState("loading");
    const resource = api.getVideoStreamUrl(videoId);
    if (!api.isNativeBridgeEnabled()) {
      setVideoSrc(resource);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    const parsed = new URL(resource, window.location.href);
    void api.fetchEngineResource(parsed.pathname + parsed.search)
      .then(blob => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setVideoSrc(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setPreviewState("error");
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [videoId, previewAttempt]);

  useEffect(() => {
    if (previewState !== "loading") return;
    const timeout = window.setTimeout(() => setPreviewState("error"), 20000);
    return () => window.clearTimeout(timeout);
  }, [previewState, previewAttempt]);

  const syncedCutIntervals = editDecisionSync?.cut_intervals ?? [];
  const syncedExportPlan = editDecisionSync?.export_plan ?? null;
  const playable = editDecisionSync?.playable_ranges.find(range =>
    currentTime >= range.source_start_time && currentTime < range.source_end_time);
  const outputTime = playable ? playable.output_start_time + Math.min(playable.duration, currentTime - playable.source_start_time) : null;
  const visibleTranscriptCuts = useMemo(() => dedupeTranscriptCuts(transcriptCuts), [transcriptCuts]);
  const annotations = useMemo(() => polish?.annotations ?? annotationsFromPlan(plan), [plan, polish]);
  const educationalOverlays = useMemo(() => polish?.educationalOverlays ?? educationalOverlaysFromPlan(plan), [plan, polish]);
  const endCards = useMemo(() => polish?.endCards ?? endCardsFromPlan(plan), [plan, polish]);
  const enabledEndCardDuration = endCards.reduce((total, card) => total + (card.enabled ? card.duration_seconds : 0), 0);
  const contentDuration = duration || plan?.original_duration || 0;
  const effectiveDuration = contentDuration + enabledEndCardDuration;
  const layoutPreviewActive = activeWorkflowStep === "layout" && !!layoutDraftBlockId;
  const savedLayoutCue = (layoutPreviewActive && layoutDraftBlockId ? plan?.layout_cues.find(cue => cue.editorial_block_id === layoutDraftBlockId) : null)
    ?? layoutCueAtTime(plan?.layout_cues ?? [], currentTime) ?? plan?.layout_cues?.[0] ?? null;
  const activeLayoutCue = layoutPreviewActive && savedLayoutCue ? {
    ...savedLayoutCue, layout: layoutPreviewSettings.layout,
    sources: {
      ...savedLayoutCue.sources,
      screen: { ...savedLayoutCue.sources.screen, track:layoutPreviewSettings.originalScreen ? "screen" : "generated_slides", asset_id:layoutPreviewSettings.screenAsset ?? null },
      camera: { ...savedLayoutCue.sources.camera, asset_id:layoutPreviewSettings.cameraAsset ?? null },
    },
  } : savedLayoutCue;
  const currentAssets = projectAssets.filter(asset => asset.project_id === currentProjectId);
  const screenSource = resolvePreviewSource("screen", activeLayoutCue, currentAssets, videoDetail?.id === videoId ? videoDetail : null);
  const cameraSource = resolvePreviewSource("camera", activeLayoutCue, currentAssets, videoDetail?.id === videoId ? videoDetail : null);
  const syncableSourceCount = currentAssets.filter(asset =>
    ["primary", "screen", "camera", "audio"].includes(asset.role) && asset.sync_role !== "structure_reference",
  ).length;
  const editorialBlocks = plan?.editorial_blocks ?? [];
  const activeEditorialBlock = (
    layoutPreviewActive && layoutDraftBlockId
      ? editorialBlocks.find((block) => block.id === layoutDraftBlockId)
      : null
  ) ?? editorialBlocks.find(
    (block) => currentTime >= block.start_time && currentTime < block.end_time,
  ) ?? editorialBlocks[0] ?? null;
  const activeRenderScene = useMemo(
    () => activeRenderSceneAtTime(semanticRenderPlan, currentTime),
    [currentTime, semanticRenderPlan],
  );
  const slidePreview = useMemo(
    () => buildSemanticSlidePreview(semanticRenderPlan, activeRenderScene, layoutPreviewActive ? draftSlideIndex : activeEditorialBlock?.teacher_modified ? activeEditorialBlock.slide_index : undefined) ?? buildGeneratedSlidePreview({
      cue: activeLayoutCue,
      currentTime,
      segments,
      chapters,
      projectAssets,
    }),
    [activeLayoutCue, activeRenderScene, chapters, currentTime, projectAssets, segments, semanticRenderPlan, draftSlideIndex, layoutPreviewActive, activeEditorialBlock],
  );
  const ownsLayoutDraft = layoutPreviewActive
    && (!layoutDraftBlockId || activeEditorialBlock?.id === layoutDraftBlockId);
  const previewLayoutSettings = useMemo(
    () => {
      const current = ownsLayoutDraft ? layoutPreviewSettings : activeEditorialBlock?.teacher_modified
        ? { ...layoutPreviewSettingsFromCue(activeLayoutCue), layout:activeEditorialBlock.layout }
        : layoutSettingsFromRenderScene(layoutPreviewSettings, activeRenderScene);
      if (current.cameraPlacement !== "manual" && current.layout === "picture_in_picture" &&
          activeRenderScene?.camera.placement === "auto" && (!ownsLayoutDraft || activeEditorialBlock?.slide_index === draftSlideIndex))
        return layoutSettingsFromRenderScene(current, activeRenderScene);
      return current;
    },
    [activeRenderScene, layoutPreviewSettings, ownsLayoutDraft, activeEditorialBlock, activeLayoutCue, draftSlideIndex],
  );

  const caption = polish?.captionPolicy;
  const captionText = useMemo(() => {
    if (!caption?.enabled || caption.appearance === "off" || !playable) return "";
    const segment = segments.find(s => s.start_time <= currentTime && currentTime < s.end_time);
    if (caption.appearance === "highlight_segments" && (segment?.teacher_action ?? segment?.action) !== "highlight") return "";
    if (caption.appearance === "manual_ranges" && !caption.ranges.some(range => range.start_time <= currentTime && range.end_time > currentTime)) return "";
    if (caption.appearance === "section_starts" && !chapters.some(c => c.timestamp <= currentTime && c.timestamp + caption.section_intro_seconds > currentTime)) return "";
    const words = transcriptTimeline?.words ?? [];
    const i = words.findIndex(w => w.start_time <= currentTime && currentTime < w.end_time + 0.15);
    if (i < 0) return words.length ? "" : activeRenderScene?.caption_text ?? "";
    const start = Math.floor(i / 8)*8;
    return words.slice(start, start+8).filter(w => !syncedCutIntervals.some(c => w.start_time >= c.start_time && w.start_time < c.end_time)).map(w => w.text).join(" ");
  }, [caption, playable, segments, currentTime, chapters, transcriptTimeline, activeRenderScene, syncedCutIntervals]);
  const originalScreen = layoutDraftDirty ? !!layoutPreviewSettings.originalScreen :
    activeEditorialBlock?.layout === "full_screen_source" && activeEditorialBlock.slide_index == null;
  const slide = useSlidePreview(semanticRenderPlan, originalScreen ? undefined : slidePreview.imageUrl);
  const fallbackToSource = !originalScreen && slidePreview.enabled && !!slidePreview.imageUrl && !slide.url &&
    previewLayoutSettings.layout !== "full_camera_source" && (!screenSource || screenSource.structure);
  const handleTimeUpdate = useCallback(() => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime);
    }
  }, [videoRef, setCurrentTime]);

  useEffect(() => {
    if (!isPlaying || !videoRef.current || syncedCutIntervals.length === 0) return;
    const activeCut = syncedCutIntervals.find(
      interval => currentTime >= interval.start_time && currentTime < interval.end_time,
    );
    if (!activeCut) return;

    const nextTime = Math.min(activeCut.end_time + 0.03, effectiveDuration || activeCut.end_time);
    videoRef.current.currentTime = nextTime;
    setCurrentTime(nextTime);
  }, [currentTime, effectiveDuration, isPlaying, setCurrentTime, syncedCutIntervals, videoRef]);

  const handleLoadedMetadata = useCallback(() => {
    if (videoRef.current) {
      setDuration(videoRef.current.duration || plan?.original_duration || 0);
      if (currentTime > 0) seekPlayback(currentTime);
    }
  }, [videoRef, plan, currentTime, seekPlayback]);

  const handleSelectSegment = useCallback((seg: Segment) => {
    setSelectedSegment(seg);
  }, []);

  const handleSelectAnnotation = useCallback((annotation: AnnotationAction) => {
    setSelectedAnnotationId(annotation.id);
    setSelectedEducationalOverlayId(null);
    setActiveWorkflowStep("polish");
    seekTo(annotation.start_time);
  }, [seekTo]);

  const handleSelectEducationalOverlay = useCallback((overlay: EducationalOverlayAction) => {
    setSelectedEducationalOverlayId(overlay.id);
    setSelectedAnnotationId(null);
    setActiveWorkflowStep("polish");
    seekTo(overlay.start_time);
  }, [seekTo]);

  const pushHistory = useCallback((entry: EditHistoryEntry) => {
    setUndoStack(prev => {
      const next = [...prev, entry];
      if (prev.length === 50) {
        console.warn("Undo stack limit reached (50). Oldest entry dropped.");
      }
      return next.slice(-50);
    });
    setRedoStack([]);
  }, []);

  const refreshEditWarnings = useCallback(async () => {
    try {
      const result = await api.revalidatePlan(videoId);
      setWarnings(result);
    } catch {
      console.warn("Revalidation failed (non-fatal), editing continues");
    }
  }, [videoId]);

  const refreshEditPlan = useCallback(async () => {
    const request = ++planRequestId.current;
    const scope = workflowScopeRef.current;
    try {
      const updatedPlan = await api.getEditPlan(videoId);
      if (!scope || workflowScopeRef.current !== scope || scope.videoId !== videoId || request !== planRequestId.current) return;
      planVideoIdRef.current = videoId;
      setPlan(updatedPlan);
      setPlanError("");
      void refreshSemanticRenderPlan();
    } catch {
      setPlanError("Could not reload the saved plan.");
    }
  }, [refreshSemanticRenderPlan, videoId]);

  const handlePlanUpdated = useCallback((updatedPlan: EditPlan) => {
    if (workflowScopeRef.current?.videoId !== videoId) return;
    ++planRequestId.current;
    planVideoIdRef.current = videoId;
    setPlan(updatedPlan);
    setPlanError("");
    const saved = updatedPlan.render_plan;
    if (saved?.video?.id === videoId && Array.isArray(saved.scenes) && saved.scenes.length && Array.isArray(saved.slides)) {
      ++semanticRequestId.current;
      setSemanticRenderPlan(saved as SemanticRenderPlan);
      setCompositionError("");
    } else void refreshSemanticRenderPlan();
    const sync = ++syncRequestId.current;
    void api.getEditDecisionSync(videoId).then(result => {
      if (sync === syncRequestId.current) setEditDecisionSync(result);
    }).catch(() => { if (sync === syncRequestId.current) setTranscriptError("Could not refresh edited timing."); });
  }, [refreshSemanticRenderPlan, videoId]);

  const refreshEditDecisionSync = useCallback(async () => {
    const request = ++syncRequestId.current;
    try {
      const sync = await api.getEditDecisionSync(videoId);
      if (request === syncRequestId.current) setEditDecisionSync(sync);
    } catch {
      if (request === syncRequestId.current) setTranscriptError("Could not refresh edited timing.");
    }
  }, [videoId]);

  const applySegmentSnapshot = useCallback(async (snapshot: SegmentOverrideSnapshot) => {
    await applySegmentOverride(
      snapshot.segment_id,
      snapshot.teacher_action,
      snapshot.teacher_note,
      snapshot.is_teacher_modified,
    );
  }, [applySegmentOverride]);

  const applySegmentSnapshots = useCallback(async (snapshots: SegmentOverrideSnapshot[]) => {
    for (const snapshot of snapshots) {
      await applySegmentSnapshot(snapshot);
    }
  }, [applySegmentSnapshot]);

  const handleUpdateAction = useCallback(async (segId: string, action: SegmentAction | null, note?: string, retry = false) => {
    if (segmentLock.current || (editBusy && !(retry && segmentSave?.state === "failed"))) return;
    const segment = segments.find(candidate => candidate.id === segId);
    if (!segment) {
      console.error("handleUpdateAction: segment not found in local state", segId);
      alert("Cannot update: segment not found");
      return;
    }
    if (!retry && action !== null && (segment.teacher_action ?? segment.action) === action && note === undefined) return;
    const before = snapshotSegmentOverride(segment);
    const after: SegmentOverrideSnapshot = {
      ...before,
      teacher_action: action,
      teacher_note: action == null ? null : retry && segmentSave ? segmentSave.draft.teacher_note : note === undefined ? before.teacher_note : note || null,
      is_teacher_modified: action !== null,
    };

    segmentLock.current = true;
    const scope = workflowScopeRef.current;
    setSegmentSave({ draft: after, state: "saving" });
    try {
      await applySegmentOverride(segId, action, after.teacher_note, after.is_teacher_modified);
      if (workflowScopeRef.current !== scope) return;

      if (!sameSegmentOverrideSnapshot(before, after)) {
        pushHistory({
          id: createHistoryId(),
          kind: "segment_override",
          label: `Segment ${before.segment_index} ${action}`,
          before,
          after,
        });
      }
      setSegmentSave({ draft: after, state: "saved" });
      if (!sameSegmentOverrideSnapshot(before, after)) setPlan(current => current ? { ...current, is_approved: false } : current);
      void Promise.all([refreshEditWarnings(), refreshEditDecisionSync(), refreshEditPlan()]);
    } catch (err) {
      if (workflowScopeRef.current === scope) {
        setSegmentSave({ draft: after, state: "failed", error: api.friendlyErrorMessage(err) });
      }
    } finally {
      segmentLock.current = false;
    }
  }, [applySegmentOverride, editBusy, segmentSave, pushHistory, refreshEditDecisionSync, refreshEditPlan, refreshEditWarnings, segments]);

  const handleCreateTranscriptCut = useCallback(async (wordStartIndex: number, wordEndIndex: number) => {
    const request: TranscriptCutDecisionRequest = {
      word_start_index: wordStartIndex,
      word_end_index: wordEndIndex,
      teacher_note: "Marked for cut from transcript text selection",
    };
    try {
      const decision = await api.createTranscriptCutDecision(videoId, request);
      setTranscriptCuts(prev => [...prev, decision]);
      pushHistory({
        id: createHistoryId(),
        kind: "transcript_cut_create",
        label: "Transcript text cut",
        decision,
        request,
      });
      setActiveWorkflowStep("clean");
      await refreshEditPlan();
      await refreshEditDecisionSync();
    } catch (err) {
      console.error("handleCreateTranscriptCut: API call failed", err);
      alert(`Transcript cut could not be saved: ${api.friendlyErrorMessage(err)}`);
    }
  }, [pushHistory, refreshEditDecisionSync, refreshEditPlan, videoId]);

  const handleDeleteTranscriptCut = useCallback(async (decisionId: string) => {
    const decision = transcriptCuts.find(candidate => candidate.id === decisionId);
    try {
      await api.deleteTranscriptCutDecision(videoId, decisionId);
      setTranscriptCuts(prev => prev.filter(decision => decision.id !== decisionId));
      if (decision) {
        pushHistory({
          id: createHistoryId(),
          kind: "transcript_cut_delete",
          label: "Remove transcript cut",
          decision,
          request: {
            word_start_index: decision.word_start_index,
            word_end_index: decision.word_end_index,
            teacher_note: decision.teacher_note,
          },
        });
      }
      await refreshEditPlan();
      await refreshEditDecisionSync();
    } catch (err) {
      console.error("handleDeleteTranscriptCut: API call failed", err);
      alert(`Transcript cut could not be removed: ${api.friendlyErrorMessage(err)}`);
    }
  }, [pushHistory, refreshEditDecisionSync, refreshEditPlan, transcriptCuts, videoId]);

  const handleRestoreTranscriptCutWord = useCallback(async (decisionId: string, wordIndex: number) => {
    const decision = transcriptCuts.find(candidate => candidate.id === decisionId);
    try {
      const nextCuts = await api.restoreTranscriptCutWord(videoId, decisionId, {
        word_index: wordIndex,
        teacher_note: "Restored one word from transcript cut",
      });
      setTranscriptCuts(nextCuts);
      if (decision) {
        pushHistory({
          id: createHistoryId(),
          kind: "transcript_cut_delete",
          label: "Restore one cut word",
          decision,
          request: {
            word_start_index: decision.word_start_index,
            word_end_index: decision.word_end_index,
            teacher_note: decision.teacher_note,
          },
        });
      }
      await refreshEditPlan();
      await refreshEditDecisionSync();
    } catch (err) {
      console.error("handleRestoreTranscriptCutWord: API call failed", err);
      alert(`Cut word could not be restored: ${api.friendlyErrorMessage(err)}`);
    }
  }, [pushHistory, refreshEditDecisionSync, refreshEditPlan, transcriptCuts, videoId]);

  const handleUpdateTranscriptCutTrim = useCallback(async (
    decisionId: string,
    update: Required<Pick<TranscriptCutTrimUpdateRequest, "start_time" | "end_time" | "pre_roll_seconds" | "post_roll_seconds">>,
  ) => {
    const before = transcriptCuts.find(candidate => candidate.id === decisionId) ?? null;
    try {
      const updated = await api.updateTranscriptCutTrim(videoId, decisionId, update);
      setTranscriptCuts(prev => prev.map(decision => decision.id === decisionId ? updated : decision));
      if (before && !sameTranscriptCutTiming(before, updated)) {
        pushHistory({
          id: createHistoryId(),
          kind: "transcript_cut_trim_update",
          label: "Adjust transcript cut trim",
          before,
          after: updated,
        });
      }
      setActiveWorkflowStep("clean");
      await refreshEditPlan();
      await refreshEditDecisionSync();
    } catch (err) {
      console.error("handleUpdateTranscriptCutTrim: API call failed", err);
      alert(`Cut trim could not be saved: ${api.friendlyErrorMessage(err)}`);
    }
  }, [pushHistory, refreshEditDecisionSync, refreshEditPlan, transcriptCuts, videoId]);

  const handleAcceptAll = useCallback(async () => {
    if (editBusy || segmentLock.current) return;
    setHistoryBusy(true);
    const candidates = segments.filter(segment => (segment.action_confidence ?? 0) >= 0.85 && !segment.is_teacher_modified);
    const before = candidates.map(snapshotSegmentOverride);
    const after = candidates.map(segment => ({
      ...snapshotSegmentOverride(segment),
      teacher_action: segment.action,
      teacher_note: "Auto-accepted (high confidence)",
      is_teacher_modified: true,
    }));

    try {
      const scope = workflowScopeRef.current;
      const count = await acceptAllHighConfidence(0.85);
      if (!scope || scope !== workflowScopeRef.current) return;
      if (count && count > 0) {
        pushHistory({
          id: createHistoryId(),
          kind: "bulk_segment_override",
          label: `Auto-accept ${count} segments`,
          before,
          after,
        });
        setCompletedWorkflowSteps(prev => new Set(prev).add("clean"));
        await refreshEditWarnings();
        await refreshEditDecisionSync();
        alert(`Accepted ${count} high-confidence segments and saved Clean completion.`);
      } else {
        alert("No segments to auto-accept (all already reviewed or below threshold)");
      }
    } catch (err) {
      console.error("handleAcceptAll: API call failed", err);
    } finally {
      setHistoryBusy(false);
    }
  }, [acceptAllHighConfidence, editBusy, pushHistory, refreshEditDecisionSync, refreshEditWarnings, segments]);

  const handleCleanApplied = useCallback(async (result?: CleanApplyResult) => {
    if (!result) { setUndoStack([]); setRedoStack([]); }
    if (result) {
      const updatedSegmentIds = new Set(result.updated_segments.map(update => update.segment_id));
      const before = segments
        .filter(segment => updatedSegmentIds.has(segment.id))
        .map(snapshotSegmentOverride);
      const updatesById = new Map(result.updated_segments.map(update => [update.segment_id, update]));
      const after = before.map(snapshot => {
        const update = updatesById.get(snapshot.segment_id);
        return {
          ...snapshot,
          teacher_action: normalizeSegmentAction(update?.teacher_action) ?? snapshot.teacher_action,
          teacher_note: update?.teacher_note ?? null,
          is_teacher_modified: true,
        };
      });

      if (before.length > 0) {
        pushHistory({
          id: createHistoryId(),
          kind: "bulk_segment_override",
          label: `Auto-clean ${before.length} segments`,
          before,
          after,
        });
      }

      if (result.created_time_cuts?.length) {
        const decisionIds = result.created_time_cuts.map(trim => trim.id);
        pushHistory({
          id: createHistoryId(),
          kind: "silence_trims",
          label: `Auto-clean ${decisionIds.length} silence trim${decisionIds.length === 1 ? "" : "s"}`,
          decisionIds,
        });
      }

      for (const decision of result.created_transcript_cuts) {
        pushHistory({
          id: createHistoryId(),
          kind: "transcript_cut_create",
          label: `Auto-clean transcript cut: ${truncateHistoryLabel(decision.text || "cut")}`,
          decision,
          request: transcriptCutRequestFromDecision(decision),
        });
      }
    }

    await Promise.all([
      reloadSegments(),
      loadTranscriptEditingData(),
      refreshEditPlan(),
      refreshEditWarnings(),
    ]);
  }, [loadTranscriptEditingData, pushHistory, refreshEditPlan, refreshEditWarnings, reloadSegments, segments]);

  const handleApprove = useCallback(async (exportPresetId?: string, range?: api.ExportRange, acknowledgedLayoutBlockIds?: string[]) => {
    if (editBusy || segmentLock.current || layoutDraftDirty) return;
    ++planRequestId.current;
    setApproving(true);
    try {
      const latestReadiness = await refreshReadiness();
      if (!latestReadiness) {
        throw new api.ApiClientError("Export prerequisites could not be checked.", {
          code: "READINESS_UNAVAILABLE",
          remediation: "Reconnect the local backend, then try export again. Manual review remains available.",
        });
      }
      if (latestReadiness.blockers.length > 0) {
        const blocker = latestReadiness.blockers[0];
        throw new api.ApiClientError(blocker.message, {
          code: blocker.code,
          remediation: blocker.remediation,
          retryable: false,
        });
      }
      await api.approvePlan(videoId, undefined, exportPresetId, range, acknowledgedLayoutBlockIds, acknowledgedLayoutBlockIds ? (plan?.metadata?.layout_review as {revision?:number} | undefined)?.revision : undefined);
      setRenderPollVersion(value => value + 1);
      const updatedPlan = await api.getEditPlan(videoId);
      setPlan(updatedPlan);
      // The render job owns export completion.
    } catch (e) {
      try {
        const [status, updatedPlan] = await Promise.all([
          api.getProcessingStatus(videoId),
          api.getEditPlan(videoId),
        ]);
        const renderAccepted = Boolean(
          status.render_job && ["queued", "running", "cancel_requested"].includes(status.render_job.status),
        );
        if (renderAccepted) {
          setPlan(updatedPlan);
          setRenderPollVersion(value => value + 1);
          // Queued and running jobs are still in progress.
          return;
        }
      } catch {
        // Preserve the original approval error when status reconciliation also fails.
      }
      alert(`Export could not start: ${api.friendlyErrorMessage(e)}`);
    } finally {
      setApproving(false);
    }
  }, [editBusy, layoutDraftDirty, refreshReadiness, videoId, plan]);

  const handleCancelRender = useCallback(async () => {
    setRenderCancelling(true);
    try {
      await api.cancelRender(videoId);
      setRenderPollVersion(value => value + 1);
    } catch (e) {
      alert(`Cancel failed: ${api.friendlyErrorMessage(e)}`);
    } finally {
      setRenderCancelling(false);
    }
  }, [videoId]);

  const persistWorkflowStep = useCallback((step: GuidedWorkflowStepId): Promise<boolean> => {
    const scope = workflowScopeRef.current;
    const save = workflowSaveQueue.current.then(async () => {
      if (!scope || scope.videoId !== videoId || workflowScopeRef.current !== scope) return false;
      try {
        const updatedPlan = await api.updateWorkflowProgress(videoId, step);
        if (workflowScopeRef.current !== scope) return false;
        const savedSteps = savedWorkflowSteps(updatedPlan);
        setCompletedWorkflowSteps(prev => new Set([...prev, ...savedSteps]));
        // Merge progress only; a delayed save must not replace newer edit/approval data.
        setPlan(current => current ? {
          ...current,
          metadata: { ...current.metadata, workflow_progress: updatedPlan.metadata.workflow_progress },
        } : current);
        return true;
      } catch (error) {
        if (workflowScopeRef.current === scope) {
          alert(`Review progress could not be saved: ${api.friendlyErrorMessage(error)}`);
        }
        return false;
      }
    });
    workflowSaveQueue.current = save.then(() => {});
    return save;
  }, [videoId]);

  const handleCompleteWorkflowStep = useCallback((step: GuidedWorkflowStepId) => {
    void persistWorkflowStep(step);
  }, [persistWorkflowStep]);

  const handleNextWorkflowStep = useCallback(() => {
    if (editBusy || layoutDraftDirty) return;
    const currentIndex = GUIDED_WORKFLOW_STEPS.findIndex(step => step.id === activeWorkflowStep);
    const nextStep = GUIDED_WORKFLOW_STEPS[currentIndex + 1];
    if (nextStep) setActiveWorkflowStep(nextStep.id);
  }, [activeWorkflowStep, editBusy, layoutDraftDirty]);

  const handlePreviousWorkflowStep = useCallback(() => {
    const currentIndex = GUIDED_WORKFLOW_STEPS.findIndex(step => step.id === activeWorkflowStep);
    const previousStep = GUIDED_WORKFLOW_STEPS[currentIndex - 1];
    if (previousStep) setActiveWorkflowStep(previousStep.id);
  }, [activeWorkflowStep]);

  const applyHistoryEntry = useCallback(async (
    entry: EditHistoryEntry,
    direction: HistoryDirection,
  ): Promise<EditHistoryEntry> => {
    if (entry.kind === "silence_trims") {
      // Replaying the same target state is safe after an interrupted group.
      try {
        for (const id of entry.decisionIds) {
          await api.setCleanTimeCutActive(videoId, id, direction === "redo");
        }
      } finally {
        await Promise.all([refreshEditPlan(), refreshEditDecisionSync(), refreshEditWarnings()]);
      }
      return entry;
    }

    if (entry.kind === "segment_override") {
      await applySegmentSnapshot(direction === "undo" ? entry.before : entry.after);
      await Promise.all([refreshEditPlan(), refreshEditDecisionSync(), refreshEditWarnings()]);
      return entry;
    }

    if (entry.kind === "bulk_segment_override") {
      await applySegmentSnapshots(direction === "undo" ? entry.before : entry.after);
      await Promise.all([refreshEditPlan(), refreshEditDecisionSync(), refreshEditWarnings()]);
      return entry;
    }

    if (entry.kind === "transcript_cut_create") {
      if (direction === "undo") {
        await api.deleteTranscriptCutDecision(videoId, entry.decision.id);
        setTranscriptCuts(prev => prev.filter(decision => decision.id !== entry.decision.id));
        await refreshEditPlan();
        await refreshEditDecisionSync();
        return entry;
      }

      const decision = await api.createTranscriptCutDecision(videoId, entry.request);
      setTranscriptCuts(prev => [...prev, decision]);
      await refreshEditPlan();
      await refreshEditDecisionSync();
      return { ...entry, decision };
    }

    if (entry.kind === "transcript_cut_trim_update") {
      const target = direction === "undo" ? entry.before : entry.after;
      const updated = await api.updateTranscriptCutTrim(videoId, target.id, transcriptCutTrimRequest(target));
      setTranscriptCuts(prev => prev.map(decision => decision.id === target.id ? updated : decision));
      await refreshEditPlan();
      await refreshEditDecisionSync();
      return direction === "undo" ? { ...entry, before: updated } : { ...entry, after: updated };
    }

    if (direction === "undo") {
      const decision = await api.createTranscriptCutDecision(videoId, entry.request);
      setTranscriptCuts(prev => [...prev, decision]);
      await refreshEditPlan();
      await refreshEditDecisionSync();
      return { ...entry, decision };
    }

    await api.deleteTranscriptCutDecision(videoId, entry.decision.id);
    setTranscriptCuts(prev => prev.filter(decision => decision.id !== entry.decision.id));
    await refreshEditPlan();
    await refreshEditDecisionSync();
    return entry;
  }, [applySegmentSnapshot, applySegmentSnapshots, refreshEditDecisionSync, refreshEditPlan, refreshEditWarnings, videoId]);

  const handleUndo = useCallback(async () => {
    const entry = undoStack[undoStack.length - 1];
    if (!entry || historyBusy) return;

    setHistoryBusy(true);
    try {
      const updatedEntry = await applyHistoryEntry(entry, "undo");
      setUndoStack(prev => prev.slice(0, -1));
      setRedoStack(prev => [...prev, updatedEntry].slice(-50));
    } catch (error) {
      alert(`Undo failed: ${api.friendlyErrorMessage(error)}`);
    } finally {
      setHistoryBusy(false);
    }
  }, [applyHistoryEntry, historyBusy, undoStack]);

  const handleRedo = useCallback(async () => {
    const entry = redoStack[redoStack.length - 1];
    if (!entry || historyBusy) return;

    setHistoryBusy(true);
    try {
      const updatedEntry = await applyHistoryEntry(entry, "redo");
      setRedoStack(prev => prev.slice(0, -1));
      setUndoStack(prev => [...prev, updatedEntry].slice(-50));
    } catch (error) {
      alert(`Redo failed: ${api.friendlyErrorMessage(error)}`);
    } finally {
      setHistoryBusy(false);
    }
  }, [applyHistoryEntry, historyBusy, redoStack]);

  const nextUndoEntry = undoStack[undoStack.length - 1] ?? null;
  const nextRedoEntry = redoStack[redoStack.length - 1] ?? null;
  const canUndo = Boolean(nextUndoEntry) && !editBusy && !panelDraft && !layoutDraftDirty;
  const canRedo = Boolean(nextRedoEntry) && !editBusy && !panelDraft && !layoutDraftDirty;

  const editorCommands = useMemo<CommandPaletteCommand[]>(() => [
    {
      id: "open-command-palette",
      label: "Open command palette",
      category: "Workspace",
      bindings: [{ key: "k", label: "Ctrl+K", ctrlOrMeta: true }],
      icon: Keyboard,
      run: () => setCommandPaletteOpen(true),
    },
    {
      id: "play-pause",
      label: isPlaying ? "Pause preview" : "Play preview",
      category: "Playback",
      bindings: [
        { key: " ", label: "Space" },
        { key: "k", label: "K" },
      ],
      icon: isPlaying ? Pause : Play,
      run: togglePlay,
    },
    {
      id: "seek-backward",
      label: "Seek backward 5 seconds",
      category: "Playback",
      bindings: [
        { key: "j", label: "J" },
        { key: "ArrowLeft", label: "Left" },
      ],
      icon: SkipBack,
      run: () => seekTo(Math.max(0, currentTime - 5)),
    },
    {
      id: "seek-forward",
      label: "Seek forward 5 seconds",
      category: "Playback",
      bindings: [
        { key: "l", label: "L" },
        { key: "ArrowRight", label: "Right" },
      ],
      icon: SkipForward,
      run: () => seekTo(effectiveDuration > 0 ? Math.min(effectiveDuration, currentTime + 5) : currentTime + 5),
    },
    {
      id: "cut-selection",
      label: "Cut selected segment",
      category: "Editing",
      bindings: [{ key: "x", label: "X" }],
      disabledReason: editBusy || panelDraft || layoutDraftDirty ? "Resolve pending edits first" : selectedSegment ? undefined : "Select a transcript or timeline segment first",
      icon: Scissors,
      run: async () => {
        if (!selectedSegment) return;
        await handleUpdateAction(selectedSegment.id, "cut", "Marked for cut via shortcut");
        setActiveWorkflowStep("clean");
      },
    },
    {
      id: "undo",
      label: nextUndoEntry ? `Undo ${nextUndoEntry.label}` : "Undo",
      category: "Editing",
      bindings: [{ key: "z", label: "Ctrl+Z", ctrlOrMeta: true }],
      disabledReason: canUndo ? undefined : historyBusy ? "Applying edit history" : "Nothing to undo",
      icon: Undo2,
      run: handleUndo,
    },
    {
      id: "redo",
      label: nextRedoEntry ? `Redo ${nextRedoEntry.label}` : "Redo",
      category: "Editing",
      bindings: [
        { key: "z", label: "Ctrl+Shift+Z", ctrlOrMeta: true, shift: true },
        { key: "y", label: "Ctrl+Y", ctrlOrMeta: true },
      ],
      disabledReason: canRedo ? undefined : historyBusy ? "Applying edit history" : "Nothing to redo",
      icon: Redo2,
      run: handleRedo,
    },
    {
      id: "open-export",
      label: "Open export step",
      category: "Navigation",
      bindings: [{ key: "e", label: "Ctrl+E", ctrlOrMeta: true }],
      icon: Download,
      disabledReason: editBusy || panelDraft || layoutDraftDirty ? "Resolve pending edits first" : undefined,
      run: () => setActiveWorkflowStep("export"),
    },
    {
      id: "open-settings",
      label: "Open settings",
      category: "Workspace",
      bindings: [{ key: ",", label: "Ctrl+,", ctrlOrMeta: true }],
      icon: Settings,
      run: onOpenSettings,
    },
  ], [
    currentTime,
    canRedo,
    canUndo,
    editBusy,
    layoutDraftDirty,
    panelDraft,
    effectiveDuration,
    handleUpdateAction,
    handleRedo,
    handleUndo,
    historyBusy,
    isPlaying,
    nextRedoEntry,
    nextUndoEntry,
    onOpenSettings,
    seekTo,
    selectedSegment,
    togglePlay,
  ]);

  useCommandShortcuts(editorCommands);

  const paletteCommands = useMemo(
    () => editorCommands.filter((command) => command.id !== "open-command-palette"),
    [editorCommands],
  );

  const activeWorkflowLabel = GUIDED_WORKFLOW_STEPS.find((step) => step.id === activeWorkflowStep)?.label ?? "Editor";
  const reviewedSegments = segments.filter((segment) => segment.is_teacher_modified).length;
  const reviewCount = editorialBlocks.filter(b => b.review_required || b.slide_relation === "uncertain" ||
    b.planning_status === "needs_review" || b.planning_status === "degraded" ||
    (!b.teacher_modified && b.slide_index != null && b.confidence < 0.5)).length;
  const warningCount = (warnings?.warnings.length ?? 0) + (warnings?.consequence_alerts.length ?? 0) + reviewCount;
  const sourceName = videoFilename || videoDetail?.original_filename || "Lecture source";

  return (
    <div className="review-workspace flex h-full min-h-0 min-w-0 flex-col bg-surface text-gray-100">
      {processingError && activeWorkflowStep === "export" && <p className="p-2 text-sm text-amber-200" role="alert">Status refresh failed. Retrying... {processingError}</p>}
      {loadError && <p className="p-2 text-sm text-amber-200" role="alert">{loadError} <button className="underline" disabled={loading} onClick={() => void reloadSegments().catch(() => {})}>Retry segments</button></p>}
      {planError && <p className="p-2 text-sm text-amber-200" role="alert">{planError} <button className="underline" onClick={() => void refreshEditPlan()}>Retry plan</button></p>}
      {transcriptError && <p className="p-2 text-sm text-amber-200" role="alert">{transcriptError} <button className="underline" onClick={() => void loadTranscriptEditingData()}>Retry transcript timing</button></p>}
      {compositionError && <p className="p-2 text-sm text-amber-200" role="alert">Preview could be out of date. {compositionError} <button className="underline" onClick={() => void refreshSemanticRenderPlan()}>Refresh preview</button></p>}
      {segmentSave && (
        <div role={segmentSave.state === "failed" ? "alert" : "status"}
          className={`flex flex-wrap items-center gap-3 px-4 py-2 text-sm ${segmentSave.state === "failed" ? "bg-amber-500/10 text-amber-200" : "bg-surface-raised text-gray-200"}`}>
          Segment {segmentSave.draft.segment_index} · {segmentSave.draft.teacher_action ?? "AI restored"} · {" "}
          {segmentSave.state === "saving" ? "Saving…" : segmentSave.state === "saved" ? "Saved" :
            `Unsaved changes. Could not confirm save. ${segmentSave.error}`}
          {segmentSave.state === "failed" && <>
            <button type="button" className="underline" onClick={() => {
              const draft = segmentSave.draft;
              void handleUpdateAction(draft.segment_id, draft.teacher_action, draft.teacher_note ?? undefined, true);
            }}>Retry save</button>
            <button type="button" className="underline" onClick={async () => {
              if (segmentLock.current || !window.confirm("Discard the unsaved change and reload saved decisions?")) return;
              segmentLock.current = true;
              setSegmentSave({ ...segmentSave, state: "saving" });
              try {
                await reloadSegments();
                await Promise.all([refreshEditDecisionSync(), refreshEditPlan(), refreshEditWarnings()]);
                setSegmentSave(null);
              } catch (error) {
                setSegmentSave({ ...segmentSave, error: api.friendlyErrorMessage(error) });
              } finally { segmentLock.current = false; }
            }}>Discard and reload</button>
          </>}
          {segmentSave.state === "saved" && <button type="button" className="underline" onClick={() => setSegmentSave(null)}>Dismiss</button>}
        </div>
      )}
      <GuidedWorkflowStepper
        locked={editBusy || layoutDraftDirty || panelDraft}
        activeStep={activeWorkflowStep}
        completedStepIds={completedWorkflowSteps}
        onStepChange={setActiveWorkflowStep}
      />

      <div className="review-grid min-h-0 min-w-0 flex-1" inert={unresolved || historyBusy}>
        <div className="contents">
          <aside inert={cleanApplying || layoutDraftDirty || panelDraft} className="review-source flex min-h-0 min-w-0 flex-col border-r border-surface-border bg-surface-raised" aria-label="Transcript and source assets">
            <div className="border-b border-surface-border px-3 py-3">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Source panel</p>
                  <h2 className="truncate text-sm font-semibold text-white">Transcript & Assets</h2>
                </div>
                <span className="rounded bg-surface-overlay px-2 py-1 text-[11px] text-gray-400">
                  {loading ? "Loading clips..." : segments.length + " clips"}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1 rounded-md bg-surface-overlay p-1">
                <button
                  type="button"
                  aria-pressed={leftPanelTab === "transcript"}
                  onClick={() => setLeftPanelTab("transcript")}
                  className={`flex items-center justify-center gap-1.5 min-h-8 rounded px-2 py-1.5 text-xs font-semibold transition-colors ${
                    leftPanelTab === "transcript" ? "bg-accent text-white" : "text-gray-400 hover:text-gray-200"
                  }`}
                >
                  <FileText className="h-3.5 w-3.5" />
                  Transcript
                </button>
                <button
                  type="button"
                  aria-pressed={leftPanelTab === "assets"}
                  onClick={() => setLeftPanelTab("assets")}
                  className={`flex items-center justify-center gap-1.5 min-h-8 rounded px-2 py-1.5 text-xs font-semibold transition-colors ${
                    leftPanelTab === "assets" ? "bg-accent text-white" : "text-gray-400 hover:text-gray-200"
                  }`}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  Assets
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {leftPanelTab === "transcript" ? (
                <TranscriptPanel
                  segments={segments}
                  timeline={transcriptTimeline}
                  cutDecisions={visibleTranscriptCuts}
                  cutsLoading={transcriptCutsLoading}
                  currentTime={currentTime}
                  onSeek={seekTo}
                  selectedSegmentId={selectedSegment?.id ?? null}
                  onSelectSegment={handleSelectSegment}
                  onCreateTranscriptCut={handleCreateTranscriptCut}
                  onDeleteTranscriptCut={handleDeleteTranscriptCut}
                  onRestoreTranscriptCutWord={handleRestoreTranscriptCutWord}
                  onUpdateTranscriptCutTrim={handleUpdateTranscriptCutTrim}
                />
              ) : (
                <AssetPanel
                  sourceName={sourceName}
                  segments={segments}
                  chapters={chapters}
                  plan={plan}
                  duration={effectiveDuration}
                  sourceSync={currentProjectId && syncableSourceCount >= 2 ? (
                    <SourceSyncPanel
                      key={`${videoId}:${currentProjectId}`}
                      projectId={currentProjectId}
                      disabled={approving || historyBusy || videoDetail?.status === "rendering"}
                      onSaved={handleSourceSyncSaved}
                    />
                  ) : null}
                />
              )}
            </div>
          </aside>

          <section className="review-preview flex min-h-0 min-w-0 flex-col border-b border-surface-border bg-surface" aria-label="Program preview and playback">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-surface-border bg-surface-raised px-3 py-2">
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-accent">{activeWorkflowLabel} workspace</p>
                <h2 className="truncate text-sm font-semibold text-white">{sourceName}</h2>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
                <span className="inline-flex items-center gap-1 rounded bg-surface-overlay px-2 py-1">
                  <Clock3 className="h-3.5 w-3.5" />
                  Source {formatDuration(currentTime)} / {formatDuration(contentDuration)}
                  {editDecisionSync && <span className="ml-1">· Output {outputTime == null ? "—" : formatDuration(outputTime)}</span>}
                </span>
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={!canUndo}
                  className="flex h-8 w-8 items-center justify-center rounded-md bg-surface-overlay text-gray-300 transition-colors hover:bg-surface-border disabled:cursor-not-allowed disabled:opacity-40"
                  aria-label={nextUndoEntry ? `Undo ${nextUndoEntry.label}` : "Undo"}
                  title={nextUndoEntry ? `Undo ${nextUndoEntry.label} (Ctrl+Z)` : "Nothing to undo"}
                >
                  <Undo2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={handleRedo}
                  disabled={!canRedo}
                  className="flex h-8 w-8 items-center justify-center rounded-md bg-surface-overlay text-gray-300 transition-colors hover:bg-surface-border disabled:cursor-not-allowed disabled:opacity-40"
                  aria-label={nextRedoEntry ? `Redo ${nextRedoEntry.label}` : "Redo"}
                  title={nextRedoEntry ? `Redo ${nextRedoEntry.label} (Ctrl+Shift+Z)` : "Nothing to redo"}
                >
                  <Redo2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setCommandPaletteOpen(true)}
                  className="flex h-8 w-8 items-center justify-center rounded-md bg-surface-overlay text-gray-300 transition-colors hover:bg-surface-border"
                  aria-label="Open command palette"
                  title="Open command palette (Ctrl+K)"
                >
                  <Keyboard className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={layoutDraftDirty}
                  onClick={togglePlay}
                  className="inline-flex items-center gap-1.5 min-h-8 rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-hover"
                >
                  {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  {isPlaying ? "Pause" : "Play"}
                </button>
              </div>
            </div>

            <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black px-4 py-3 xl:px-5 xl:py-4">
              <div className="absolute left-4 top-4 z-10 rounded bg-black/65 px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-gray-300">
                {layoutDraftDirty ? "Layout draft / current source frame" : "Program preview"}
              </div>
              {previewState !== "ready" && <div role="status" className="absolute z-30 flex items-center gap-2 rounded bg-black/80 px-4 py-2 text-sm text-white">
                {previewState === "loading" ? <><Loader2 className="h-4 w-4 animate-spin" />Preparing source preview...</> :
                  <>Preview could not load. <button className="underline" type="button" onClick={() => {setPreviewAttempt(v => v + 1); videoRef.current?.load();}}>Retry video</button></>}
              </div>}
              {activeWorkflowStep === "layout" && activeEditorialBlock && <span className="absolute right-3 top-3 z-20 rounded bg-black/80 px-2 py-1 text-xs text-white">
                Block {editorialBlocks.indexOf(activeEditorialBlock)+1} · {draftSlideIndex == null ? (layoutPreviewSettings.originalScreen ? "Screen" : "Lecturer") : "Slide "+(draftSlideIndex+1)}
                {activeRenderScene?.camera.collision_warning ? " · Check inset overlap" : activeRenderScene?.camera.safe_area_strategy === "slide_clear_panels" ? " · Side by side for readability" : ""}
              </span>}
              <LayoutProgramPreview
                onInsetChange={activeWorkflowStep === "layout" && activeEditorialBlock && !isPlaying && !editBusy
                  ? patch => setLayoutGesture({blockId:activeEditorialBlock.id,patch}) : undefined}                ref={videoRef}
                src={videoSrc}
                settings={fallbackToSource ? { ...previewLayoutSettings, layout: "full_camera_source" } : previewLayoutSettings}
                generatedSlidePreview={{ ...slidePreview, enabled:!originalScreen && slidePreview.enabled, imageUrl: slide.url }}
                caption={caption}
                captionText={captionText}
                screenSource={fallbackToSource ? null : screenSource}
                cameraSource={fallbackToSource ? null : cameraSource}
                isPlaying={isPlaying}
                annotations={annotations}
                educationalOverlays={educationalOverlays}
                endCards={endCards}
                currentTime={currentTime}
                contentDuration={duration || plan?.original_duration || 0}
                onTimeUpdate={handleTimeUpdate}
                onLoadedMetadata={handleLoadedMetadata}
                onLoadedData={() => setPreviewState("ready")}
                onCanPlay={() => setPreviewState("ready")}
                onWaiting={() => setPreviewState("loading")}
                onError={() => setPreviewState("error")}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onClick={togglePlay}
              />
              {fallbackToSource && (
                <div role="status" className="absolute bottom-4 left-4 right-4 z-30 rounded bg-black/85 px-3 py-2 text-sm text-white">
                  {slide.failed ? "Slide unavailable. Showing the original video." : "Loading slide… Showing the original video."}
                  {slide.failed && <button type="button" onClick={slide.retry} className="ml-3 underline">Retry slide</button>}
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-px border-t border-surface-border bg-surface-border text-xs">
              <PreviewMetric icon={<Activity className="h-3.5 w-3.5" />} label="Segment decisions" value={`${reviewedSegments}/${segments.length}`} />
              <PreviewMetric icon={<Layers className="h-3.5 w-3.5" />} label="Step" value={activeWorkflowLabel} />
              <PreviewMetric icon={<RadioTower className="h-3.5 w-3.5" />} label={reviewCount ? `Warnings · ${reviewCount} in Layout` : "Warnings"} value={String(warningCount)} tone={warningCount > 0 ? "warn" : "good"} />
              <PreviewMetric
                icon={<MonitorPlay className="h-3.5 w-3.5" />}
                label="Output"
                value={formatDuration(syncedExportPlan?.estimated_output_duration_seconds ?? plan?.estimated_duration ?? effectiveDuration)}
              />
            </div>
          </section>

          <aside className="review-inspector min-h-0 min-w-0 overflow-hidden border-l border-surface-border bg-surface-raised" aria-label="Workflow inspector">
            <GuidedWorkflowPanel
              editingSummary={syncedExportPlan?.editing_summary}
              timedWordCount={transcriptTimeline?.words.length}
              projectName={projectName}
              layoutGesture={layoutGesture}
              activeStep={activeWorkflowStep}
              completedStepIds={completedWorkflowSteps}
              onStepChange={setActiveWorkflowStep}
              videoId={videoId}
              transcriptId={transcriptTimeline?.transcript_id ?? null}
              segments={segments}
              selectedSegment={selectedSegment}
              selectedAnnotationId={selectedAnnotationId}
              selectedEducationalOverlayId={selectedEducationalOverlayId}
              plan={plan}
              synchronizedEstimatedDurationSeconds={syncedExportPlan?.estimated_output_duration_seconds}
              readiness={readiness}
              readinessLoading={readinessLoading}
              currentTime={currentTime}
              layoutSettings={layoutPreviewSettings}
              warnings={warnings}
              chapters={chapters}
              chaptersLoading={chaptersLoading}
              approving={approving}
              renderStatus={processingStatus}
              renderCancelling={renderCancelling}
              onLayoutSettingsChange={setLayoutPreviewSettings}
              previewThumbnail={slide.url}
              previewPlan={semanticRenderPlan}
              sourceAssets={currentAssets}
              onDraftSlideChange={setDraftSlideIndex}
              onLayoutDraftDirtyChange={(dirty, blockId) => {
                if (dirty) videoRef.current?.pause();
                setLayoutDraftDirty(dirty);
                setLayoutDraftBlockId(blockId ?? null);
              }}
              onPolishPlanUpdated={handlePlanUpdated}
              onSelectedAnnotationChange={setSelectedAnnotationId}
              onSelectedEducationalOverlayChange={setSelectedEducationalOverlayId}
              onAcceptAll={handleAcceptAll}
              onCleanApplied={handleCleanApplied}
              onCleanApplying={setCleanApplying}
              locked={editBusy}
              onApprove={handleApprove}
              onCancelRender={handleCancelRender}
              onRefreshChapters={loadChapters}
              chapterError={chapterError}
              onPanelDraft={setPanelDraft}
              onPreviewPolish={setPolish}
              automaticCuts={visibleTranscriptCuts.filter(cut => cut.source?.startsWith("auto_clean_") && cut.trim_source !== "manual_trim").length}
              onSeekToTime={time => {
                if (activeWorkflowStep === "polish" && time >= (plan?.original_duration ?? Infinity)) {
                  videoRef.current?.pause();
                  seekPlayback(contentDuration);
                } else if (layoutDraftDirty) seekPlayback(time);
                else seekTo(time);
              }}
              onUpdateAction={handleUpdateAction}
              onCompleteStep={handleCompleteWorkflowStep}
              onNextStep={handleNextWorkflowStep}
              onPreviousStep={handlePreviousWorkflowStep}
            />
          </aside>
        </div>

        <footer inert={layoutDraftDirty || (panelDraft && activeWorkflowStep !== "polish")} className="review-timeline flex min-h-0 min-w-0 flex-col bg-surface-raised" aria-label="Review timeline">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-surface-border px-3 py-2">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white">
                {activeWorkflowStep === "layout" ? "Content Layout Timeline" : "Review Timeline"}
              </h2>
              <p className="text-xs text-gray-500">
                {activeWorkflowStep === "layout"
                  ? "The same AI teaching blocks shown in Content Layout Decisions"
                  : "Segment decisions, current playhead, and teacher review status"}
              </p>
            </div>
            <div className="flex items-center gap-3 text-xs">
              {activeWorkflowStep !== "layout" && <button
                onClick={handleAcceptAll}
                disabled={editBusy || panelDraft}
                className="flex items-center gap-1.5 min-h-8 rounded-md bg-green-600/20 px-3 py-1.5 font-semibold text-green-300 transition-all hover:bg-green-600/30"
              >
                <CheckSquare className="h-3.5 w-3.5" /> Accept All High-Confidence
              </button>}
              {warningCount > 0 && (
                <span className="flex items-center gap-1 rounded bg-yellow-500/10 px-2 py-1 text-yellow-300">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {warningCount} warnings
                </span>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
            {activeWorkflowStep === "sections" && chapters.length > 0 && contentDuration > 0 && <div className="relative mb-1 h-6 bg-surface-overlay" aria-label="Chapter markers">
              {chapters.map((chapter,index) => <button key={index} type="button" title={chapter.label} aria-label={chapter.label} onClick={() => seekTo(chapter.timestamp)} className="absolute h-6 w-2 border-l-2 border-accent hover:bg-accent" style={{left:(chapter.timestamp/contentDuration)*100+"%"}} />)}
            </div>}
            {activeWorkflowStep === "layout" && editorialBlocks.length > 0 ? (
              <EditorialTimeline
                blocks={editorialBlocks}
                duration={contentDuration}
                currentTime={currentTime}
                selectedBlockId={activeEditorialBlock?.id ?? null}
                onSeek={seekTo}
                onSelectBlock={(block: EditorialBlock) => {
                  if (layoutDraftDirty) return;
                  seekTo(Math.min(block.end_time - 0.001, block.start_time + 0.001));
                }}
              />
            ) : (
              <Timeline
                segments={segments}
                duration={effectiveDuration}
                currentTime={currentTime}
                onSeek={seekTo}
                onSelectSegment={handleSelectSegment}
                selectedSegmentId={selectedSegment?.id ?? null}
                cutIntervals={syncedCutIntervals}
                annotations={annotations}
                educationalOverlays={educationalOverlays}
                endCards={endCards}
                onSelectAnnotation={handleSelectAnnotation}
                onSelectEducationalOverlay={handleSelectEducationalOverlay}
              />
            )}
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
              <span>{activeWorkflowStep === "layout" ? `${editorialBlocks.length} teaching blocks` : `${segments.length} transcript segments`}</span>
              <span>
                {syncedExportPlan?.merged_cut_interval_count ?? visibleTranscriptCuts.length} removed intervals synced to preview, timeline, and export
                {enabledEndCardDuration > 0 ? `, plus ${formatDuration(enabledEndCardDuration)} end card` : ""}
              </span>
            </div>
          </div>
        </footer>
      </div>
      <CommandPalette
        isOpen={commandPaletteOpen}
        commands={paletteCommands}
        onClose={() => setCommandPaletteOpen(false)}
      />
    </div>
  );
}

function AssetPanel({
  sourceName,
  segments,
  chapters,
  plan,
  duration,
  sourceSync,
}: {
  sourceName: string;
  segments: Segment[];
  chapters: Chapter[];
  plan: EditPlan | null;
  duration: number;
  sourceSync: React.ReactNode;
}) {
  return (
    <div className="h-full overflow-y-auto p-3">
      <div className="space-y-2">
        <AssetRow icon={<MonitorPlay className="h-4 w-4 text-sky-300" />} label="Primary video" value={sourceName} detail={formatDuration(duration)} />
        <AssetRow icon={<FileText className="h-4 w-4 text-green-300" />} label="Transcript" value={`${segments.length} segments`} detail={segments.length > 0 ? "Ready for review" : "Waiting"} />
        <AssetRow icon={<Layers className="h-4 w-4 text-yellow-300" />} label="Chapters" value={`${chapters.length} markers`} detail="Generated structure" />
        <AssetRow icon={<Activity className="h-4 w-4 text-purple-300" />} label="Edit plan" value={plan ? "Loaded" : "Pending"} detail={plan?.is_approved ? "Approved" : "Draft"} />
        {sourceSync}
      </div>
    </div>
  );
}

function AssetRow({ icon, label, value, detail }: { icon: React.ReactNode; label: string; value: string; detail: string }) {
  return (
    <div className="rounded-md border border-surface-border bg-surface-overlay p-3">
      <div className="flex items-start gap-3">
        <span className="mt-0.5">{icon}</span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">{label}</p>
          <p className="mt-1 truncate text-sm font-semibold text-gray-100">{value}</p>
          <p className="mt-1 text-xs text-gray-500">{detail}</p>
        </div>
      </div>
    </div>
  );
}

type PreviewSource = {
  url: string | null;
  label: string;
  offsetSeconds: number;
  isPrimary: boolean;
  structure?: boolean;
};

function resolvePreviewSource(
  role: "screen" | "camera",
  cue: EditPlan["layout_cues"][number] | null,
  assets: ProjectAsset[],
  video: Video | null,
): PreviewSource | null {
  if (!video?.project_id) return null;
  const reference = cue?.sources?.[role];
  const explicitId = reference?.asset_id;
  if (role === "screen" && (reference?.track === "generated_slides" || explicitId === "generated_slides")) return null;
  const current = assets.filter(asset => asset.project_id === video.project_id);
  const asset = explicitId ? current.find(item => item.id === explicitId) : current.find(item => item.role === role);
  if (!asset) return explicitId
    ? { url: null, label: `Selected ${role} source unavailable`, offsetSeconds: 0, isPrimary: false }
    : null;
  const structure = asset.sync_role === "structure_reference"
    || ["slides", "notes", "supporting_material"].includes(asset.role)
    || ["slide_deck", "pdf_notes", "text_notes", "course_material", "image", "transcript"].includes(asset.kind);
  const isVideo = !structure && (["mixed_video", "screen_video", "camera_video", "b_roll"].includes(asset.kind)
    || asset.mime_type?.startsWith("video/"));
  const assetOffset = Number.isFinite(asset.sync_offset_seconds) ? asset.sync_offset_seconds : 0;
  const cueOffset = Number.isFinite(reference?.sync_offset_seconds) ? reference!.sync_offset_seconds : 0;
  const available = isVideo && asset.status !== "failed" && asset.status !== "archived";
  return {
    url: available ? api.getProjectAssetDownloadUrl(video.project_id, asset.id) : null,
    label: asset.original_filename || asset.filename || `${role} source`,
    offsetSeconds: assetOffset || cueOffset || 0,
    isPrimary: Boolean(available && (video.project_asset_id ? asset.id === video.project_asset_id : asset.is_primary || asset.role === "primary")),
    structure,
  };
}

type LayoutProgramPreviewProps = Pick<
  VideoHTMLAttributes<HTMLVideoElement>,
  "onLoadedData" | "onCanPlay" | "onWaiting" | "onError" | "onTimeUpdate" | "onLoadedMetadata" | "onPlay" | "onPause" | "onClick"
> & {
  src: string;
  onInsetChange?: (patch:Partial<LayoutPreviewSettings>) => void;
  settings: LayoutPreviewSettings;
  generatedSlidePreview: GeneratedSlidePreview;
  caption?: PolishPreview["captionPolicy"];
  captionText: string;
  screenSource: PreviewSource | null;
  cameraSource: PreviewSource | null;
  isPlaying: boolean;
  annotations: AnnotationAction[];
  educationalOverlays: EducationalOverlayAction[];
  endCards: EndCardAction[];
  currentTime: number;
  contentDuration: number;
};

const LayoutProgramPreview = forwardRef<HTMLVideoElement, LayoutProgramPreviewProps>(function LayoutProgramPreview(
  { src, settings, onInsetChange, caption, captionText, generatedSlidePreview, screenSource, cameraSource, isPlaying, annotations, educationalOverlays, endCards, currentTime, contentDuration, ...videoProps },
  ref,
) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number } | null>(null);
  const aspectRatio = previewAspectRatio(settings.aspectRatio);
  const [aspectWidth, aspectHeight] = aspectRatio.split(" / ").map(Number);
  const ratio = aspectWidth / aspectHeight;
  const fittedWidth = viewportSize ? Math.min(viewportSize.width, viewportSize.height * ratio) : null;
  const overlayCanvas = previewOverlayCanvasDimensions(settings.aspectRatio);
  const overlayScale = fittedWidth === null ? null : Math.min(
    fittedWidth / overlayCanvas.width,
    (fittedWidth / ratio) / overlayCanvas.height,
  );

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let active = true;
    const updateSize = (width: number, height: number) => {
      if (!active || width <= 0 || height <= 0) return;
      setViewportSize(previous => previous?.width === width && previous.height === height
        ? previous
        : { width, height });
    };
    const measure = () => {
      const { width, height } = viewport.getBoundingClientRect();
      updateSize(width, height);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(entries => {
        const entry = entries[0];
        if (entry) updateSize(entry.contentRect.width, entry.contentRect.height);
      });
      observer.observe(viewport);
      return () => {
        active = false;
        observer.disconnect();
      };
    }
    window.addEventListener("resize", measure);
    return () => {
      active = false;
      window.removeEventListener("resize", measure);
    };
  }, []);

  const activeAnnotations = annotations.filter(
    (annotation) => currentTime >= annotation.start_time && currentTime <= annotation.end_time,
  );
  const activeEducationalOverlays = educationalOverlays.filter(
    (overlay) => currentTime >= overlay.start_time && currentTime <= overlay.end_time,
  );
  const activeEndCard = activeEndCardAtTime(endCards, currentTime, contentDuration);
  const shouldUseSlideScreen = generatedSlidePreview.enabled && settings.layout !== "full_camera_source"
    && (!screenSource || screenSource.structure);
  const screenUsesMaster = !shouldUseSlideScreen && (!screenSource || screenSource.isPrimary);
  // Preserve the legacy primary-as-camera fallback for generated slides and
  // full-camera layouts only when no explicit/distinct camera was selected.
  const cameraUsesMaster = cameraSource?.isPrimary
    || (!cameraSource && (shouldUseSlideScreen || settings.layout === "full_camera_source"));
  const screenVisible = settings.layout !== "full_camera_source";
  const cameraVisible = settings.layout !== "full_screen_source";
  const masterInScreen = screenVisible && screenUsesMaster;
  const masterInCamera = cameraVisible && cameraUsesMaster && !masterInScreen;
  const masterVisible = masterInScreen || masterInCamera;
  const reverseInset = settings.layout === "picture_in_picture" && settings.reverseInset;
  const masterInset = settings.layout === "picture_in_picture" && (reverseInset ? masterInScreen : masterInCamera);
  const masterStyle: CSSProperties = !masterVisible
    ? { position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }
    : masterInset
      ? { position: "absolute", ...cameraInsetStyle(settings), zIndex: 10,
          transition: `all ${settings.transitionDurationSeconds}s ease-out` }
      : { position: "absolute", inset: 0,
          ...(settings.layout === "side_by_side" ? { width: "50%", left: masterInCamera ? "50%" : 0 } : {}) };
  const secondary = (source: PreviewSource | null, label: string) => (
    <SyncedSourceVideo
      sourceUrl={source?.url ?? null}
      label={source?.label ?? label}
      currentTime={currentTime}
      offsetSeconds={source?.offsetSeconds ?? 0}
      isPlaying={isPlaying}
    />
  );
  const screenSurface = shouldUseSlideScreen
    ? <GeneratedSlidePreviewSurface preview={generatedSlidePreview} />
    : screenUsesMaster ? null : secondary(screenSource, "Screen source unavailable");
  const cameraSurface = cameraUsesMaster
    ? masterInScreen ? secondary(cameraSource ?? { url: src, label: "Primary camera", offsetSeconds: 0, isPrimary: true }, "Camera source") : null
    : cameraSource ? secondary(cameraSource, "Camera source unavailable") : null;

  return (
    <div ref={viewportRef} className="program-preview-viewport">
      <div
        className="program-preview-canvas relative flex overflow-hidden bg-[#08080d] shadow-2xl ring-1 ring-white/10"
        style={{
          aspectRatio,
          width: fittedWidth ?? "100%",
          height: fittedWidth === null ? undefined : fittedWidth / ratio,
        }}
      >
      {onInsetChange && settings.layout === "picture_in_picture" &&
        <InsetHandles settings={settings} apply={onInsetChange} />}
      {/* Keep one stable master element across layout changes, including when
          its visual is hidden. It alone owns audio, time and playback events. */}
      <video
        ref={ref}
        src={src || undefined}
        preload="auto"
        playsInline
        aria-label="Primary playback"
        aria-hidden={!masterVisible}
        className={`bg-black object-contain ${masterInset ? `overflow-hidden border border-white/25 shadow-xl ${cameraShapeClass(settings.cameraShape)}` : "h-full w-full"}`}
        style={masterStyle}
        {...videoProps}
      />
      {settings.layout === "side_by_side" ? (
        <div className="pointer-events-none absolute inset-0 grid grid-cols-2 gap-px">
          <div className="relative min-w-0" style={{ transitionDuration: `${settings.transitionDurationSeconds}s` }}>
            {screenSurface}
          </div>
          <div className="relative min-w-0" style={{ transitionDuration: `${settings.transitionDurationSeconds}s` }}>
            {cameraUsesMaster || cameraSource ? cameraSurface : <CameraPreviewSurface settings={settings} variant="panel" />}
          </div>
        </div>
      ) : (
        <div className="pointer-events-none absolute inset-0" style={{ transitionDuration: `${settings.transitionDurationSeconds}s` }}>
          {settings.layout === "full_camera_source" || reverseInset ? cameraSurface : screenSurface}
          {settings.layout === "picture_in_picture" && (
            cameraUsesMaster || cameraSource ? (
              <div
                className={`absolute z-10 overflow-hidden border border-white/25 shadow-xl ${cameraShapeClass(settings.cameraShape)}`}
                style={{ ...cameraInsetStyle(settings), transition: `all ${settings.transitionDurationSeconds}s ease-out` }}
              >
                {reverseInset ? screenSurface : cameraSurface}
              </div>
            ) : <CameraPreviewSurface settings={settings} variant="inset" />
          )}
        </div>
      )}
      {overlayScale !== null && overlayScale > 0 && (
        <div
          className="pointer-events-none absolute left-0 top-0 z-20"
          style={{
            width: overlayCanvas.width,
            height: overlayCanvas.height,
            transform: `scale(${overlayScale})`,
            transformOrigin: "top left",
          }}
        >
          {activeAnnotations.map((annotation) => (
            <AnnotationPreviewOverlay key={annotation.id} annotation={annotation} />
          ))}
          {activeEducationalOverlays.map((overlay) => (
            <EducationalOverlayPreview key={overlay.id} overlay={overlay} />
          ))}
          {caption && captionText && <div style={{
            position:"absolute", left:"5%", right:"5%", [caption.placement.startsWith("top") ? "top" : "bottom"]:`${caption.style.safe_margin_percent ?? 5}%`,
            textAlign:caption.placement.endsWith("left") ? "left" : caption.placement.endsWith("right") ? "right" : "center",
            fontSize:caption.style.font_size*1.6, fontFamily:caption.style.font_family, color:caption.style.primary_color,
            textShadow:`0 1px ${caption.style.outline_width+2}px ${caption.style.outline_color}`
          }}><span style={{background:caption.style.background === "box" ? `rgba(0,0,0,${caption.style.background_opacity ?? .75})` : undefined,padding:"0.1em 0.35em"}}>{captionText}</span></div>}
          {activeEndCard && <EndCardPreview card={activeEndCard} />}
        </div>
      )}
      </div>
    </div>
  );
});

function GeneratedSlidePreviewSurface({ preview }: { preview: GeneratedSlidePreview }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let active = true;
    const updateScale = (width: number, height: number) => {
      if (!active || width <= 0 || height <= 0) return;
      setScale(Math.min(width / 1280, height / 720));
    };
    const measure = () => {
      const { width, height } = viewport.getBoundingClientRect();
      updateScale(width, height);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(entries => {
        const entry = entries[0];
        if (entry) updateScale(entry.contentRect.width, entry.contentRect.height);
      });
      observer.observe(viewport);
      return () => {
        active = false;
        observer.disconnect();
      };
    }
    window.addEventListener("resize", measure);
    return () => {
      active = false;
      window.removeEventListener("resize", measure);
    };
  }, [preview.imageUrl]);

  if (preview.imageUrl) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-black">
        <img src={preview.imageUrl} alt={preview.title || "Lecture slide"} className="h-full w-full object-contain" />
      </div>
    );
  }
  const bullets = preview.bullets.length > 0 ? preview.bullets : [preview.subtitle].filter(Boolean);
  return (
    <div ref={viewportRef} className="relative h-full w-full overflow-hidden bg-black">
      <div
        className="absolute flex flex-col justify-between overflow-hidden bg-[#f8fafc] text-[#111827]"
        style={{
          width: 1280,
          height: 720,
          left: "50%",
          top: "50%",
          padding: "64px 76.8px",
          transform: `translate(-50%, -50%) scale(${scale})`,
          transformOrigin: "center",
          overflowWrap: "anywhere",
        }}
      >
        <div className="min-w-0">
          <div className="mb-3 inline-flex max-w-full items-center gap-2 rounded bg-[#2563eb]/10 px-3 py-1 text-[14px] font-semibold uppercase text-[#1d4ed8]">
            <span className="h-2 w-2 rounded-full bg-[#2563eb]" />
            <span className="truncate">{preview.sourceName}</span>
          </div>
          <h3 className="max-w-[88%] text-[46px] font-bold leading-tight text-[#111827]">
            {preview.title}
          </h3>
          {preview.subtitle && (
            <p className="mt-3 max-w-[78%] text-[22px] leading-snug text-[#475569]">
              {preview.subtitle}
            </p>
          )}
        </div>
        <div className="grid max-w-[82%] gap-3">
          {bullets.slice(0, 4).map((bullet, index) => (
            <div key={`${bullet}-${index}`} className="flex items-start gap-3 rounded border border-[#cbd5e1] bg-white/80 px-4 py-3 shadow-sm">
              <span className="mt-1 h-2.5 w-2.5 flex-none rounded-full bg-[#f59e0b]" />
              <span className="min-w-0 text-[20px] font-medium leading-snug text-[#1f2937]">{compactPreviewText(bullet, 150)}</span>
            </div>
          ))}
        </div>
        <div className="h-1.5 w-32 rounded-full bg-[#7c3aed]" />
      </div>
    </div>
  );
}

function AnnotationPreviewOverlay({ annotation }: { annotation: AnnotationAction }) {
  const style = annotation.style;
  return (
    <div
      className="pointer-events-none absolute z-20 max-w-[42%] rounded border px-3 py-2 text-left font-semibold leading-tight shadow-xl"
      style={{
        left: `${annotation.x_percent}%`,
        top: `${annotation.y_percent}%`,
        transform: annotationPreviewTransform(annotation.position),
        color: style.text_color,
        backgroundColor: hexWithAlpha(style.background_color, style.opacity),
        borderColor: style.border_color,
        fontSize: `${style.font_size}px`,
        animation: previewAnimationCss(annotation.animation),
      }}
    >
      {annotation.pointer.enabled && annotation.annotation_type === "callout" && (
        <span className="mr-1 text-current">{pointerGlyph(annotation.pointer.direction)}</span>
      )}
      {annotation.text}
    </div>
  );
}

function EducationalOverlayPreview({ overlay }: { overlay: EducationalOverlayAction }) {
  const style = overlay.style;
  const isCard = overlay.overlay_type === "intro_card" || overlay.overlay_type === "section_title_card";
  return (
    <div
      className={`pointer-events-none absolute z-30 border text-left font-semibold shadow-2xl ${
        isCard ? "w-[58%] rounded-md px-5 py-4 text-center" : "max-w-[42%] rounded px-3 py-2"
      }`}
      style={{
        left: `${overlay.x_percent}%`,
        top: `${overlay.y_percent}%`,
        transform: educationalOverlayTransform(overlay.position),
        color: style.text_color,
        backgroundColor: hexWithAlpha(style.background_color, style.opacity),
        borderColor: style.accent_color,
        fontSize: `${style.font_size}px`,
        animation: previewAnimationCss(overlay.animation),
      }}
    >
      <div className="mb-1 text-[0.56em] font-bold uppercase tracking-wider" style={{ color: style.accent_color }}>
        {educationalOverlayEyebrow(overlay)}
      </div>
      <div className="leading-tight">{overlay.title}</div>
      {overlay.subtitle && (
        <div className="mt-1 font-medium leading-tight" style={{ color: style.subtitle_color, fontSize: `${style.subtitle_font_size}px` }}>
          {overlay.subtitle}
        </div>
      )}
    </div>
  );
}

function EndCardPreview({ card }: { card: EndCardAction }) {
  const style = card.style;
  return (
    <div
      className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center px-8 text-center"
      style={{
        color: style.text_color,
        backgroundColor: hexWithAlpha(style.background_color, style.opacity),
        animation: previewAnimationCss(card.animation),
      }}
    >
      <div className="w-[78%] max-w-3xl">
        <div className="mb-3 text-[11px] font-bold uppercase tracking-wider" style={{ color: style.accent_color }}>
          {endCardEyebrow(card.card_type)}
        </div>
        <div className="font-semibold leading-tight" style={{ fontSize: `${style.font_size}px` }}>
          {card.title}
        </div>
        {card.summary_points.length > 0 && (
          <div className="mt-3 space-y-1 text-left font-medium" style={{ color: style.body_color, fontSize: `${style.body_font_size}px` }}>
            {card.summary_points.slice(0, 5).map((point, index) => (
              <div key={`${point}-${index}`}>- {point}</div>
            ))}
          </div>
        )}
        {card.message && (
          <div className="mt-3 font-medium leading-snug" style={{ color: style.body_color, fontSize: `${style.body_font_size}px` }}>
            {card.message}
          </div>
        )}
        {card.next_topic && (
          <div className="mt-3 text-sm font-semibold" style={{ color: style.accent_color }}>
            Next: {card.next_topic}
          </div>
        )}
        {card.course_url && (
          <div className="mx-auto mt-4 inline-flex max-w-full rounded border px-3 py-1.5 text-xs font-semibold" style={{ borderColor: style.accent_color, color: style.accent_color }}>
            <span className="truncate">{card.button_text}: {card.course_url}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function CameraPreviewSurface({ settings, variant }: { settings: LayoutPreviewSettings; variant: "inset" | "panel" }) {
  if (variant === "panel") {
    return (
      <div className="flex min-w-0 items-center justify-center bg-[#141421] p-5">
        <div className={`flex items-center justify-center border border-white/20 bg-surface-raised/90 ${cameraShapeClass(settings.cameraShape)} ${settings.cameraShape === "circle" ? "aspect-square h-[56%]" : "aspect-video w-full"}`}>
          <Film className="h-6 w-6 text-gray-400" />
        </div>
      </div>
    );
  }

  return (
    <div
      className={`absolute z-10 flex items-center justify-center border border-white/25 bg-surface-raised/95 shadow-xl ${cameraShapeClass(settings.cameraShape)}`}
      style={{
        ...cameraInsetStyle(settings),
        transition: `all ${settings.transitionDurationSeconds}s ease-out`,
      }}
    >
      <Film className="h-5 w-5 text-gray-300" />
    </div>
  );
}

function PreviewMetric({
  icon,
  label,
  value,
  tone = "muted",
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  tone?: "muted" | "good" | "warn";
}) {
  const toneClass = {
    muted: "text-gray-100",
    good: "text-green-300",
    warn: "text-yellow-300",
  }[tone];

  return (
    <div className="min-w-0 bg-surface-raised px-3 py-2">
      <div className="mb-1 flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-gray-500">
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div className={`truncate text-sm font-semibold ${toneClass}`}>{value}</div>
    </div>
  );
}

function createHistoryId(): string {
  return `history-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function snapshotSegmentOverride(segment: Segment): SegmentOverrideSnapshot {
  return {
    segment_id: segment.id,
    segment_index: segment.segment_index,
    teacher_action: segment.teacher_action,
    teacher_note: segment.teacher_note,
    is_teacher_modified: segment.is_teacher_modified,
  };
}

function sameSegmentOverrideSnapshot(a: SegmentOverrideSnapshot, b: SegmentOverrideSnapshot): boolean {
  return (
    a.teacher_action === b.teacher_action &&
    a.teacher_note === b.teacher_note &&
    a.is_teacher_modified === b.is_teacher_modified
  );
}

function sameTranscriptCutTiming(a: TranscriptCutDecision, b: TranscriptCutDecision): boolean {
  return (
    a.start_time === b.start_time &&
    a.end_time === b.end_time &&
    (a.pre_roll_seconds ?? 0) === (b.pre_roll_seconds ?? 0) &&
    (a.post_roll_seconds ?? 0) === (b.post_roll_seconds ?? 0)
  );
}

function transcriptCutTrimRequest(decision: TranscriptCutDecision): TranscriptCutTrimUpdateRequest {
  return {
    start_time: decision.start_time,
    end_time: decision.end_time,
    pre_roll_seconds: decision.pre_roll_seconds ?? 0,
    post_roll_seconds: decision.post_roll_seconds ?? 0,
    teacher_note: decision.teacher_note,
  };
}

function transcriptCutRequestFromDecision(decision: TranscriptCutDecision): TranscriptCutDecisionRequest {
  return {
    word_start_index: decision.word_start_index,
    word_end_index: decision.word_end_index,
    teacher_note: decision.teacher_note,
  };
}

function normalizeSegmentAction(value: SegmentAction | string | undefined): SegmentAction | null {
  if (value === "keep" || value === "cut" || value === "shorten" || value === "highlight") {
    return value;
  }
  return null;
}

function truncateHistoryLabel(value: string): string {
  const text = value.trim().replace(/\s+/g, " ");
  return text.length > 34 ? `${text.slice(0, 31)}...` : text;
}

function dedupeTranscriptCuts(decisions: TranscriptCutDecision[]): TranscriptCutDecision[] {
  const seen = new Set<string>();
  return decisions.filter(decision => {
    const key = decision.id || `${decision.word_start_index}-${decision.word_end_index}-${decision.start_time}-${decision.end_time}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}


function activeRenderSceneAtTime(renderPlan: SemanticRenderPlan | null, currentTime: number): SemanticRenderPlan["scenes"][number] | null {
  if (!renderPlan?.scenes?.length) return null;
  return renderPlan.scenes.find(
    (scene) => currentTime >= scene.source_start_time && currentTime < scene.source_end_time,
  ) ?? null;
}

function buildSemanticSlidePreview(
  renderPlan: SemanticRenderPlan | null,
  scene: SemanticRenderPlan["scenes"][number] | null,
  draftIndex?: number | null,
): GeneratedSlidePreview | null {
  if (!renderPlan || (!scene && draftIndex == null)) return null;
  const slide = draftIndex === undefined
    ? renderPlan.slides.find(item => item.id === scene?.slide_id)
    : draftIndex == null ? undefined : renderPlan.slides[draftIndex];
  if (!slide) return null;
  return {
    enabled: true,
    title: compactPreviewText(slide.title || scene?.slide_title || "Teaching slide", 72),
    subtitle: compactPreviewText(slide.body || scene?.caption_text || scene?.topic_label, 220),
    sourceName: compactPreviewText(slide.source_filename || "AI teaching slide", 70),
    imageUrl: slide.image_url,
    bullets: (slide.bullets?.length ? slide.bullets : [scene?.caption_text])
      .filter((item): item is string => Boolean(item && item.trim()))
      .map((item) => compactPreviewText(item, 150))
      .slice(0, 4),
  };
}

function layoutSettingsFromRenderScene(
  current: LayoutPreviewSettings,
  scene: SemanticRenderPlan["scenes"][number] | null,
): LayoutPreviewSettings {
  if (!scene) return current;
  const layout = normalizePreviewLayout(scene.layout, current.layout);
  return {
    ...current,
    layout,
    cameraShape: scene.camera.shape === "circle" ? "circle" : current.cameraShape,
    cameraCorner: normalizeCameraCorner(scene.camera.corner, current.cameraCorner),
    cameraSize: scene.camera.size === "small" || scene.camera.size === "large" || scene.camera.size === "medium" ? scene.camera.size : current.cameraSize,
    cameraMarginPercent:scene.camera.margin_percent ?? current.cameraMarginPercent,
    cameraPlacement:scene.camera.placement ?? current.cameraPlacement,
    transitionPreset: scene.transition.type || current.transitionPreset,
    transitionDurationSeconds: normalizePreviewTransitionDuration(scene.transition.duration_seconds, current.transitionDurationSeconds),
  };
}

function normalizePreviewLayout(value: unknown, fallback: LayoutPreviewSettings["layout"]): LayoutPreviewSettings["layout"] {
  if (value === "picture_in_picture" || value === "side_by_side" || value === "full_screen_source" || value === "full_camera_source") {
    return value;
  }
  return fallback;
}

function normalizeCameraCorner(value: unknown, fallback: LayoutPreviewSettings["cameraCorner"]): LayoutPreviewSettings["cameraCorner"] {
  if (value === "top_left" || value === "top_right" || value === "bottom_left" || value === "bottom_right") {
    return value;
  }
  return fallback;
}

function normalizePreviewTransitionDuration(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(2, Math.max(0, Math.round(value * 100) / 100));
}

function buildGeneratedSlidePreview({
  cue,
  currentTime,
  segments,
  chapters,
  projectAssets,
}: {
  cue: EditPlan["layout_cues"][number] | null;
  currentTime: number;
  segments: Segment[];
  chapters: Chapter[];
  projectAssets: ProjectAsset[];
}): GeneratedSlidePreview {
  const structureAssets = projectAssets.filter((asset) =>
    asset.role === "slides" ||
    asset.role === "notes" ||
    asset.role === "supporting_material" ||
    asset.kind === "slide_deck" ||
    asset.kind === "pdf_notes" ||
    asset.kind === "course_material",
  );
  const hasGeneratedSlideCue = cue?.sources?.screen?.track === "generated_slides" || cue?.sources?.screen?.asset_id === "generated_slides";
  const enabled = hasGeneratedSlideCue || (!!cue && structureAssets.length > 0);
  const activeSegment = segments.find((segment) => currentTime >= segment.start_time && currentTime <= segment.end_time) ?? segments[0] ?? null;
  const activeChapter = chapters.find((chapter, index) => {
    const next = chapters[index + 1];
    const end = next?.timestamp ?? Number.POSITIVE_INFINITY;
    return currentTime >= chapter.timestamp && currentTime < end;
  }) ?? chapters[0] ?? null;
  const sourceName = structureAssets[0]?.original_filename || structureAssets[0]?.filename || "Generated lecture slides";
  const title = compactPreviewText(
    activeSegment?.topic_label || activeChapter?.label || structureAssets[0]?.original_filename || "Teaching slide",
    72,
  );
  const subtitle = compactPreviewText(activeSegment?.summary || activeSegment?.text || activeChapter?.label || "", 180);
  const bullets = [
    activeSegment?.summary,
    activeSegment?.text,
    activeChapter?.label,
    ...structureAssets.slice(0, 2).map((asset) => asset.original_filename || asset.filename),
  ]
    .filter((item): item is string => Boolean(item && item.trim()))
    .map((item) => compactPreviewText(item, 150));

  return {
    enabled,
    title,
    subtitle,
    sourceName: compactPreviewText(sourceName, 70),
    bullets: Array.from(new Set(bullets)).slice(0, 4),
  };
}

function compactPreviewText(value: string | null | undefined, limit = 120): string {
  const text = (value || "").trim().replace(/\s+/g, " ");
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3)).trim()}...`;
}

function annotationsFromPlan(plan: EditPlan | null): AnnotationAction[] {
  return (plan?.polish_actions ?? []).filter((item): item is AnnotationAction => {
    return typeof item === "object" && item != null && "kind" in item && item.kind === "annotation";
  });
}

function educationalOverlaysFromPlan(plan: EditPlan | null): EducationalOverlayAction[] {
  return (plan?.polish_actions ?? []).filter((item): item is EducationalOverlayAction => {
    return typeof item === "object" && item != null && "kind" in item && item.kind === "educational_overlay";
  });
}

function endCardsFromPlan(plan: EditPlan | null): EndCardAction[] {
  return (plan?.polish_actions ?? []).filter((item): item is EndCardAction => {
    return typeof item === "object" && item != null && "kind" in item && item.kind === "end_card";
  }).filter((card) => card.enabled);
}

function activeEndCardAtTime(cards: EndCardAction[], currentTime: number, contentDuration: number): EndCardAction | null {
  let cursor = contentDuration;
  for (const card of cards) {
    if (!card.enabled) continue;
    const end = cursor + card.duration_seconds;
    if (currentTime >= cursor && currentTime <= end) {
      return card;
    }
    cursor = end;
  }
  return null;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const minutes = Math.floor(Math.round(seconds) / 60);
  const remainingSeconds = Math.round(seconds) % 60;
  return `${minutes}:${remainingSeconds.toString().padStart(2, "0")}`;
}

function previewOverlayCanvasDimensions(value: LayoutPreviewSettings["aspectRatio"]): { width: number; height: number } {
  if (value === "4:3") return { width: 1440, height: 1080 };
  if (value === "1:1") return { width: 1080, height: 1080 };
  if (value === "9:16") return { width: 1080, height: 1920 };
  return { width: 1920, height: 1080 };
}

function previewAspectRatio(value: LayoutPreviewSettings["aspectRatio"]): string {
  if (value === "4:3") return "4 / 3";
  if (value === "1:1") return "1 / 1";
  if (value === "9:16") return "9 / 16";
  return "16 / 9";
}

function cameraShapeClass(shape: LayoutPreviewSettings["cameraShape"]): string {
  if (shape === "circle") return "rounded-full";
  if (shape === "rectangle") return "rounded";
  return "rounded-xl";
}

function cameraInsetStyle(settings: LayoutPreviewSettings): CSSProperties {
  const [w,h] = previewAspectRatio(settings.aspectRatio).split(" / ").map(Number);
  const aspect = w / h;
  const maxWidth = 45 / aspect * (settings.cameraShape === "circle" ? 1 : 16 / 9);
  const width = Math.min(maxWidth, settings.cameraSize === "small" ? 20 : settings.cameraSize === "large" ? 34 : 26);
  return {
    width: `${width}%`,
    aspectRatio: settings.cameraShape === "circle" ? "1 / 1" : "16 / 9",
    [settings.cameraCorner.startsWith("top") ? "top" : "bottom"]: `${settings.cameraMarginPercent * Math.min(aspect,1)}%`,
    [settings.cameraCorner.endsWith("left") ? "left" : "right"]: `${settings.cameraMarginPercent * Math.min(1/aspect,1)}%`,
  };
}

// The same four anchors, three sizes and safe margin used by the compositor.
// Commit once on release so a pointer move never produces a sequence of saves.
function InsetHandles({settings, apply}: {settings: LayoutPreviewSettings; apply: (patch: Partial<LayoutPreviewSettings>) => void}) {
  const [ghost, setGhost] = useState<Partial<LayoutPreviewSettings> | null>(null);
  const grip = useRef<{x:number; resize:boolean; bounds:DOMRect; width:number} | null>(null);
  const current = { ...settings, ...ghost };
  const start = (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.button !== 0 || !event.currentTarget.parentElement) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    grip.current = {x:event.clientX, resize:(event.target as HTMLElement).dataset.resize === "true",
      bounds:event.currentTarget.parentElement.getBoundingClientRect(), width:event.currentTarget.getBoundingClientRect().width};
  };
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!grip.current) return;
    const {x, resize, bounds, width} = grip.current;
    if (resize) {
      const ratio = (width + (event.clientX-x)*(settings.cameraCorner.endsWith("right") ? -1 : 1)) / bounds.width;
      setGhost({ cameraSize:ratio < .23 ? "small" : ratio > .30 ? "large" : "medium" });
    } else {
      const px = event.clientX-bounds.left, py = event.clientY-bounds.top;
      const corner = ((py < bounds.height/2 ? "top_" : "bottom_") + (px < bounds.width/2 ? "left" : "right")) as LayoutPreviewSettings["cameraCorner"];
      setGhost({cameraCorner:corner});
    }
  };
  return <div style={{...cameraInsetStyle(current), touchAction:"none"}} onPointerDown={start} onPointerMove={move}
    onPointerCancel={() => {grip.current=null; setGhost(null);}}
    onPointerUp={() => {if (ghost && grip.current) apply({...ghost, cameraPlacement:"manual"}); grip.current=null;setGhost(null);}}
    className="absolute z-20 cursor-move rounded-md border border-dashed border-teal-300 hover:ring-2 hover:ring-teal-300"
    title="Drag to a corner. Drag the square to resize. You can also use the Layout controls.">
    <span data-resize="true" className={`absolute bottom-0 h-5 w-5 cursor-ew-resize rounded-sm border border-black bg-teal-300 ${settings.cameraCorner.endsWith("right") ? "left-0" : "right-0"}`} />
  </div>;
}

function annotationPreviewTransform(position: string): string {
  if (position.includes("center")) return "translate(-50%, 0)";
  if (position.includes("right")) return "translate(-100%, 0)";
  return "translate(0, 0)";
}

function educationalOverlayTransform(position: string): string {
  if (position === "center") return "translate(-50%, -50%)";
  if (position.includes("center")) return "translate(-50%, 0)";
  if (position.includes("right")) return "translate(-100%, 0)";
  return "translate(0, 0)";
}

function educationalOverlayEyebrow(overlay: EducationalOverlayAction): string {
  if (overlay.overlay_type === "step_label" && overlay.step_number) return `Step ${overlay.step_number}`;
  if (overlay.overlay_type === "chapter_label" && overlay.chapter_index != null) return `Chapter ${overlay.chapter_index + 1}`;
  if (overlay.overlay_type === "section_title_card") return "Section";
  if (overlay.overlay_type === "intro_card") return "Intro";
  return "Label";
}

function endCardEyebrow(cardType: string): string {
  if (cardType === "next_topic") return "Next Topic";
  if (cardType === "course_link") return "Course Link";
  if (cardType === "custom_message") return "Closing";
  return "Summary";
}

function previewAnimationCss(animation: AnimationSettings | undefined): string | undefined {
  if (!animation || animation.preset === "none") return undefined;
  let name: string | null = null;
  if (animation.preset === "fade") name = "ave-fade-in";
  if (animation.preset === "pop") name = "ave-pop-in";
  if (animation.preset === "zoom") name = "ave-zoom-in";
  if (animation.preset === "slide_up") name = "ave-slide-up";
  if (animation.preset === "slide_down") name = "ave-slide-down";
  if (animation.preset === "slide_left") name = "ave-slide-left";
  if (animation.preset === "slide_right") name = "ave-slide-right";
  if (!name) return undefined;
  const duration = Math.min(2, Math.max(0.08, animation.duration_seconds || 0.35));
  return `${name} ${duration}s ease-out both`;
}

function hexWithAlpha(hex: string, opacity: number): string {
  const value = hex?.startsWith("#") ? hex : "#111827";
  const alpha = Math.round(Math.min(1, Math.max(0.2, opacity || 0.88)) * 255).toString(16).padStart(2, "0");
  return `${value}${alpha}`;
}

function pointerGlyph(direction: string): string {
  if (direction === "right") return "->";
  if (direction === "up") return "^";
  if (direction === "down") return "v";
  if (direction === "left") return "<-";
  return "";
}
