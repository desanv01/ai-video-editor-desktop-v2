import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import {
  ArrowLeft,
  ArrowRight,
  AlertTriangle,
  Captions,
  CheckCircle2,
  Circle,
  Crosshair,
  Download,
  ExternalLink,
  FileText,
  Film,
  Layers,
  ListChecks,
  Loader2,
  MessageSquare,
  MessageSquareOff,
  Palette,
  Plus,
  RefreshCw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  SplitSquareHorizontal,
  TextSelect,
  Trash2,
  Wand2,
  Volume2,
  XCircle,
} from "lucide-react";
import { SlideGallery } from "./SlideGallery";
import { SegmentDetail } from "./SegmentDetail";
import * as api from "../lib/api";
import type {
  CameraCorner,
  CameraShape,
  AnnotationAction,
  AnnotationActionUpdate,
  AnnotationPosition,
  AnnotationType,
  AnimationPreset,
  AnimationSettings,
  CaptionAppearance,
  CaptionExportBehavior,
  CaptionPlacement,
  CaptionPolicy,
  CaptionPolicyUpdate,
  Chapter,
  CleanAnalyzeResult,
  CleanApplyResult,
  CleanProfileId,
  EducationalOverlayAction,
  EducationalOverlayActionUpdate,
  EducationalOverlayPosition,
  EducationalOverlayType,
  EndCardAction,
  EndCardActionUpdate,
  EndCardType,
  EditPlan,
  EditorialBlock,
  ExportPreset,
  ExportPresetCatalog,
  TranscriptExportFormat,
  SemanticRenderPlan,
  LayoutAspectRatio,
  LayoutCue,
  LayoutCueUpdate,
  LayoutMode,
  ProcessingStatus,
  ProjectReadiness,
  ProjectAsset,
  RevalidationResult,
  Segment,
} from "../types/api";

export type GuidedWorkflowStepId = "transcribe" | "clean" | "sections" | "layout" | "polish" | "export";

export type GuidedWorkflowStep = {
  id: GuidedWorkflowStepId;
  label: string;
  shortLabel: string;
  eyebrow: string;
  description: string;
  icon: LucideIcon;
};

export type CameraSize = "small" | "medium" | "large";
type EditorialBlockFilter = "all" | "manual" | "draft" | "needs_review" | "lecturer_only" | "slide_focus";

function editorialBlockNeedsReview(block: EditorialBlock): boolean {
  return Boolean(
    (!block.teacher_modified && block.slide_index != null && block.confidence < 0.5)
    || block.review_required
    || block.slide_relation === "uncertain"
    || block.planning_status === "needs_review"
    || block.planning_status === "degraded"
  );
}

function editorialBlockStatus(block: EditorialBlock): string {
  if (block.teacher_modified || block.planning_status === "teacher_adjusted") return "Teacher adjusted";
  if (block.planning_status === "degraded") return "Fallback needs review";
  if (editorialBlockNeedsReview(block)) return "Uncertain match";
  if (block.layout === "full_screen_source" && block.slide_index == null) return "Original screen";
  if (block.slide_relation === "unrelated" || block.slide_index == null) return "Lecturer only";
  return "Matched to slide";
}

export type PolishPreview = {
  captionPolicy: CaptionPolicy;
  annotations: AnnotationAction[];
  educationalOverlays: EducationalOverlayAction[];
  endCards: EndCardAction[];
};
export type LayoutPreviewSettings = {
  reverseInset?: boolean;
  cameraAsset?: string | null;
  screenAsset?: string | null;
  originalScreen?: boolean;
  layout: LayoutMode;
  aspectRatio: LayoutAspectRatio;
  cameraCorner: CameraCorner;
  cameraShape: CameraShape;
  cameraSize: CameraSize;
  cameraMarginPercent: number;
  transitionPreset: string;
  transitionDurationSeconds: number;
};

export const DEFAULT_LAYOUT_PREVIEW_SETTINGS: LayoutPreviewSettings = {
  layout: "picture_in_picture",
  aspectRatio: "16:9",
  cameraCorner: "bottom_right",
  cameraShape: "rounded_rectangle",
  cameraSize: "medium",
  cameraMarginPercent: 4,
  transitionPreset: "crossfade",
  transitionDurationSeconds: 0.35,
};

const DEFAULT_CAPTION_POLICY: CaptionPolicy = {
  id: "polish-default-captions",
  kind: "caption_policy",
  schema_version: "phase6.edit-plan.v2",
  status: "planned",
  enabled: true,
  appearance: "always",
  placement: "bottom_center",
  export_behavior: "sidecar",
  style: {
    font_size: 24,
    font_family: "Arial",
    primary_color: "#FFFFFF",
    outline_color: "#000000",
    outline_width: 2,
    background: "transparent",
    max_chars_per_line: 80,
    max_duration_per_cue: 5,
  },
  ranges: [],
  section_intro_seconds: 6,
  reason: "Keep captions available as SRT/VTT without forcing burn-in.",
};

const DEFAULT_ANNOTATION_STYLE = {
  font_size: 28,
  text_color: "#FFFFFF",
  background_color: "#111827",
  border_color: "#38BDF8",
  opacity: 0.88,
};

const DEFAULT_EDUCATIONAL_OVERLAY_STYLE = {
  font_size: 34,
  subtitle_font_size: 18,
  text_color: "#FFFFFF",
  subtitle_color: "#CBD5E1",
  background_color: "#111827",
  accent_color: "#FACC15",
  opacity: 0.9,
};

const DEFAULT_END_CARD_STYLE = {
  font_size: 42,
  body_font_size: 24,
  text_color: "#FFFFFF",
  body_color: "#CBD5E1",
  background_color: "#111827",
  accent_color: "#38BDF8",
  opacity: 1,
};

const DEFAULT_CALLOUT_ANIMATION: AnimationSettings = {
  preset: "pop",
  direction: "left",
  duration_seconds: 0.35,
  easing: "ease_out",
};

const DEFAULT_TITLE_CARD_ANIMATION: AnimationSettings = {
  preset: "fade",
  direction: "up",
  duration_seconds: 0.45,
  easing: "ease_out",
};

export function layoutPreviewSettingsFromCue(cue: LayoutCue | null | undefined): LayoutPreviewSettings {
  return {
    reverseInset: cue?.camera?.inset_role === "screen",
    cameraAsset: cue?.sources?.camera?.asset_id,
    screenAsset: cue?.sources?.screen?.asset_id,
    layout: cue?.layout ?? DEFAULT_LAYOUT_PREVIEW_SETTINGS.layout,
    aspectRatio: cue?.output.aspect_ratio ?? DEFAULT_LAYOUT_PREVIEW_SETTINGS.aspectRatio,
    cameraCorner: cue?.camera.corner ?? DEFAULT_LAYOUT_PREVIEW_SETTINGS.cameraCorner,
    cameraShape: cue?.camera.shape ?? DEFAULT_LAYOUT_PREVIEW_SETTINGS.cameraShape,
    cameraSize: normalizeCameraSize(cue?.camera.size),
    cameraMarginPercent: normalizeMarginPercent(cue?.camera.margin_percent),
    transitionPreset: String(cue?.timing.transition_in ?? DEFAULT_LAYOUT_PREVIEW_SETTINGS.transitionPreset),
    transitionDurationSeconds: normalizeTransitionDuration(cue?.timing.transition_duration_seconds),
  };
}

export const GUIDED_WORKFLOW_STEPS: GuidedWorkflowStep[] = [
  {
    id: "transcribe",
    label: "Transcribe",
    shortLabel: "Transcript",
    eyebrow: "Speech to text",
    description: "Confirm the generated transcript and timing are ready for editing.",
    icon: TextSelect,
  },
  {
    id: "clean",
    label: "Clean",
    shortLabel: "Cleanup",
    eyebrow: "Decision review",
    description: "Review cuts, filler words, silence, and teacher overrides.",
    icon: Scissors,
  },
  {
    id: "sections",
    label: "Sections",
    shortLabel: "Sections",
    eyebrow: "Lecture structure",
    description: "Check generated chapters and the teaching flow before layout work.",
    icon: ListChecks,
  },
  {
    id: "layout",
    label: "Layout",
    shortLabel: "Layout",
    eyebrow: "Composition",
    description: "Choose the intended screen, camera, and slide framing direction.",
    icon: SplitSquareHorizontal,
  },
  {
    id: "polish",
    label: "Polish",
    shortLabel: "Polish",
    eyebrow: "Presentation",
    description: "Prepare captions, labels, cards, transitions, and review polish.",
    icon: Sparkles,
  },
  {
    id: "export",
    label: "Export",
    shortLabel: "Export",
    eyebrow: "Delivery",
    description: "Approve the edit and download video, subtitle, chapter, and plan files.",
    icon: Download,
  },
];

type StepperProps = {
  locked?: boolean;
  activeStep: GuidedWorkflowStepId;
  completedStepIds: Set<GuidedWorkflowStepId>;
  onStepChange: (step: GuidedWorkflowStepId) => void;
};

type PanelProps = StepperProps & {
  videoId: string;
  transcriptId?: string | null;
  segments: Segment[];
  selectedSegment: Segment | null;
  selectedAnnotationId: string | null;
  selectedEducationalOverlayId: string | null;
  plan: EditPlan | null;
  synchronizedEstimatedDurationSeconds?: number | null;
  readiness: ProjectReadiness | null;
  readinessLoading: boolean;
  currentTime: number;
  layoutSettings: LayoutPreviewSettings;
  warnings: RevalidationResult | null;
  chapters: Chapter[];
  chaptersLoading: boolean;
  approving: boolean;
  renderStatus: ProcessingStatus | null;
  renderCancelling: boolean;
  onLayoutSettingsChange: (settings: LayoutPreviewSettings) => void;
  previewThumbnail?: string;
  previewPlan?: SemanticRenderPlan | null;
  sourceAssets?: ProjectAsset[];
  onDraftSlideChange?: (slideIndex: number | null) => void;
  onLayoutDraftDirtyChange: (dirty: boolean, blockId?: string | null) => void;
  onPolishPlanUpdated: (plan: EditPlan) => void;
  onSelectedAnnotationChange: (annotationId: string | null) => void;
  onSelectedEducationalOverlayChange: (overlayId: string | null) => void;
  onAcceptAll: () => void;
  onCleanApplying?: (applying: boolean) => void;
  onCleanApplied: (result?: CleanApplyResult) => Promise<void> | void;
  onApprove: (exportPresetId?: string, range?: api.ExportRange) => void;
  onCancelRender: () => void;
  onRefreshChapters: (mode?: "save" | "read" | "regenerate", draft?: Chapter[]) => Promise<boolean>;
  chapterError: string;
  onPanelDraft: (dirty: boolean) => void;
  onPreviewPolish: (preview: PolishPreview | null) => void;
  automaticCuts?: number;
  onSeekToTime: (time: number) => void;
  onUpdateAction: (segId: string, action: Segment["action"] | null, note?: string) => void;
  onCompleteStep: (step: GuidedWorkflowStepId) => void;
  onNextStep: () => void;
  onPreviousStep: () => void;
};

export function GuidedWorkflowStepper({ locked, activeStep, completedStepIds, onStepChange }: StepperProps) {
  const completedCount = GUIDED_WORKFLOW_STEPS.filter((step) => completedStepIds.has(step.id)).length;
  const progressPercent = Math.round((completedCount / GUIDED_WORKFLOW_STEPS.length) * 100);

  return (
    <nav className="workflow-stepper shrink-0 border-b border-surface-border bg-surface-raised px-3 py-3" aria-label="Six-stage editing workflow">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-white">Editing workflow</h2>
          <p className="text-xs text-gray-400">{completedCount} of {GUIDED_WORKFLOW_STEPS.length} steps complete</p>
        </div>
        <div className="w-40 max-w-full">
          <div className="mb-1 flex items-center justify-between text-[11px] text-gray-400">
            <span>Progress</span>
            <span>{progressPercent}%</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-overlay" role="progressbar" aria-label="Workflow steps completed" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}>
            <div className="h-full rounded-full bg-accent transition-colors" style={{ width: `${progressPercent}%` }} />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2 lg:grid-cols-6">
        {GUIDED_WORKFLOW_STEPS.map((step, index) => {
          const Icon = step.icon;
          const isActive = activeStep === step.id;
          const isComplete = completedStepIds.has(step.id);

          return (
            <button
              key={step.id}
              type="button"
              disabled={locked}
              onClick={() => onStepChange(step.id)}
              aria-current={isActive ? "step" : undefined}
              className={`flex min-h-11 min-w-0 items-center gap-2 rounded-md border px-2.5 py-2 text-left transition-colors ${
                isActive
                  ? "border-accent bg-accent/15 text-white"
                  : isComplete
                    ? "border-green-500/30 bg-green-500/10 text-gray-100 hover:bg-green-500/15"
                    : "border-surface-border bg-surface-overlay text-gray-400 hover:border-gray-500 hover:text-gray-200"
              }`}
            >
              <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded ${
                isComplete ? "bg-green-500/20 text-green-300" : isActive ? "bg-accent text-white" : "bg-surface-raised"
              }`}>
                {isComplete ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Icon className="h-3.5 w-3.5" />}
              </span>
              <span className="min-w-0">
                <span className="block break-words text-xs font-semibold">{index + 1}. {step.label}</span>
                <span className="block break-words text-xs leading-4 text-gray-400">{step.eyebrow}</span>
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export function GuidedWorkflowPanel({
  locked,
  onCleanApplying,
  activeStep,
  completedStepIds,
  videoId,
  transcriptId = null,
  segments,
  selectedSegment,
  selectedAnnotationId,
  selectedEducationalOverlayId,
  plan,
  synchronizedEstimatedDurationSeconds,
  readiness,
  readinessLoading,
  currentTime,
  layoutSettings,
  warnings,
  chapters,
  chaptersLoading,
  approving,
  renderStatus,
  renderCancelling,
  onLayoutSettingsChange,
  onLayoutDraftDirtyChange,
  onDraftSlideChange,
  previewThumbnail,
  previewPlan,
  sourceAssets = [],
  onPolishPlanUpdated,
  onSelectedAnnotationChange,
  onSelectedEducationalOverlayChange,
  onAcceptAll,
  onCleanApplied,
  onApprove,
  onCancelRender,
  onRefreshChapters,
  chapterError,
  onPanelDraft,
  onPreviewPolish,
  automaticCuts = 0,
  onSeekToTime,
  onUpdateAction,
  onCompleteStep,
  onNextStep,
  onPreviousStep,
  onStepChange,
}: PanelProps) {
  const [cleanProfile, setCleanProfile] = useState<CleanProfileId>("conservative");
  const [cleanPreview, setCleanPreview] = useState<CleanAnalyzeResult | null>(null);
  const [cleanTask, setCleanTask] = useState<string | null>(null);
  const cleanBusy = cleanTask !== null || !!locked;
  const [cleanMessage, setCleanMessage] = useState<string | null>(null);
  const [captionPolicy, setCaptionPolicy] = useState<CaptionPolicy>(DEFAULT_CAPTION_POLICY);
  const [captionSaving, setCaptionSaving] = useState(false);
  const [captionMessage, setCaptionMessage] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<AnnotationAction[]>([]);
  const [annotationSaving, setAnnotationSaving] = useState(false);
  const [annotationMessage, setAnnotationMessage] = useState<string | null>(null);
  const [educationalOverlays, setEducationalOverlays] = useState<EducationalOverlayAction[]>([]);
  const [educationalOverlaySaving, setEducationalOverlaySaving] = useState(false);
  const [educationalOverlayMessage, setEducationalOverlayMessage] = useState<string | null>(null);
  const [endCards, setEndCards] = useState<EndCardAction[]>([]);
  const [endCardSaving, setEndCardSaving] = useState(false);
  const [endCardMessage, setEndCardMessage] = useState<string | null>(null);
  const [exportPresetCatalog, setExportPresetCatalog] = useState<ExportPresetCatalog | null>(null);
  const [selectedExportPresetId, setSelectedExportPresetId] = useState<string>("youtube_1080p");
  const [exportPresetMessage, setExportPresetMessage] = useState<string | null>(null);
  const [sectionClipsExporting, setSectionClipsExporting] = useState(false);
  const [sectionClipsMessage, setSectionClipsMessage] = useState<string | null>(null);
  const [layoutSaving, setLayoutSaving] = useState(false);
  const [layoutAutoGenerating, setLayoutAutoGenerating] = useState(false);
  const [layoutMessage, setLayoutMessage] = useState<string | null>(null);
  type Draft = { settings: LayoutPreviewSettings; index: number | null; restore?: boolean };
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const layoutDirty = Object.keys(drafts).length > 0;
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [rangeFrom, setRangeFrom] = useState(1);
  const [rangeTo, setRangeTo] = useState(1);
  const [draftBlockId, setDraftBlockId] = useState<string | null>(null);
  const [draftSlideIndex, setDraftSlideIndex] = useState<number | null>(null);
  const downloadCache = useRef<{ scope: string; catalog: TranscriptMetadata } | null>(null);
  const [editorialFilter, setEditorialFilter] = useState<EditorialBlockFilter>("all");

  const activeStepMeta = GUIDED_WORKFLOW_STEPS.find((step) => step.id === activeStep) ?? GUIDED_WORKFLOW_STEPS[0];
  const activeIndex = GUIDED_WORKFLOW_STEPS.findIndex((step) => step.id === activeStep);
  const isFirstStep = activeIndex === 0;
  const isLastStep = activeIndex === GUIDED_WORKFLOW_STEPS.length - 1;

  const actionCounts = useMemo(() => {
    return segments.reduce(
      (counts, segment) => {
        const action = segment.is_teacher_modified && segment.teacher_action ? segment.teacher_action : segment.action;
        counts[action] += 1;
        return counts;
      },
      { keep: 0, cut: 0, shorten: 0, highlight: 0 },
    );
  }, [segments]);

  const original = plan?.original_duration ?? 0;
  const estimated = synchronizedEstimatedDurationSeconds ?? plan?.estimated_duration ?? 0;
  const saved = Math.max(0, original - estimated);
  const suggestions = plan?.cleaning_suggestions ?? [];
  const segmentOverrides = segments.filter(s => s.is_teacher_modified);
  const automaticSegments = segmentOverrides.filter(s => suggestions.some(item =>
    item.status === "applied" && item.apply_kind === "segment_override" && item.segment_id === s.id &&
    item.target_action === s.teacher_action && item.reason === s.teacher_note)).length;
  const autoTrims = suggestions.filter(item => item.status === "applied" && item.apply_kind === "time_cut").length;
  const manualSegments = segmentOverrides.length - automaticSegments;
  const warningCount = (warnings?.warnings.length ?? 0) + (warnings?.consequence_alerts.length ?? 0);
  const StepIcon = activeStepMeta.icon;
  const layoutCues = plan?.layout_cues ?? [];
  const slideCues = plan?.slide_cues ?? [];
  const slides = previewPlan?.slides ?? plan?.render_plan?.slides ?? [];
  const slideCount = slides.length;
  const availableSlideCount = Math.max(slideCount, ...slideCues.map(cue => (cue.slide_index ?? -1) + 1), 0);
  const slideOptions = useMemo(() => Array.from({ length: availableSlideCount }, (_, index) => (
    <option key={index} value={index}>Slide {index + 1}{slides[index]?.title ? " - " + slides[index].title.slice(0,45) : ""}</option>
  )), [slides, availableSlideCount]);
  const editorialBlocks = useMemo<EditorialBlock[]>(() => {
    if (plan?.editorial_blocks?.length) return plan.editorial_blocks;
    return slideCues.map((cue, index) => ({
      id: cue.editorial_block_id || `compat-editorial-${index + 1}`,
      start_time: cue.start_time,
      end_time: cue.end_time,
      title: cue.slide_index == null ? "Lecturer context" : `Slide ${cue.slide_index + 1} discussion`,
      summary: cue.reason || "Existing slide decision",
      slide_index: cue.slide_index,
      slide_relevance: cue.slide_index == null ? "none" : "direct",
      slide_relation: cue.slide_index == null ? "unrelated" : "related",
      layout: cue.slide_index == null ? "full_camera_source" : (layoutCueAtTime(layoutCues, cue.start_time)?.layout ?? "picture_in_picture"),
      confidence: cue.confidence ?? 0.5,
      review_required: false,
      planning_status: "verified",
      reason: cue.reason,
      source: cue.source,
    }));
  }, [layoutCues, plan?.editorial_blocks, slideCues]);
  const filteredEditorialBlocks = useMemo(() => editorialBlocks.filter(block => {
    if (search.trim() && ![block.title, block.summary, block.transcript_excerpt, formatTime(block.start_time), block.slide_index == null ? "" : "slide " + (block.slide_index + 1)].join(" ").toLowerCase().includes(search.trim().toLowerCase())) return false;
    if (editorialFilter === "needs_review") return editorialBlockNeedsReview(block);
    if (editorialFilter === "manual") return block.teacher_modified;
    if (editorialFilter === "draft") return !!drafts[block.id];
    if (editorialFilter === "lecturer_only") return block.layout === "full_camera_source";
    if (editorialFilter === "slide_focus") return block.slide_index != null;
    return true;
  }), [editorialBlocks, editorialFilter, search, drafts]);
  const editorialPlanning = (plan?.metadata?.editorial_planning ?? {}) as {
    status?: string;
    warnings?: string[];
    degraded_reason?: string | null;
  };
  const activeEditorialBlock = editorialBlocks.find(block => layoutDirty && block.id === draftBlockId)
    ?? editorialBlocks.find(block => (
    currentTime >= block.start_time && currentTime < block.end_time
  )) ?? editorialBlocks[0] ?? null;
  const activeLayoutCue = (
    activeEditorialBlock
      ? layoutCues.find(cue => cue.editorial_block_id === activeEditorialBlock.id)
      : null
  ) ?? layoutCueAtTime(layoutCues, currentTime) ?? layoutCues[0] ?? null;
  const exportPresets = useMemo(() => exportPresetCatalog?.groups.flatMap((group) => group.presets) ?? [], [exportPresetCatalog]);
  const selectedExportPreset =
    exportPresets.find((preset) => preset.id === selectedExportPresetId) ?? exportPresets[0] ?? null;
  const renderJob = renderStatus?.render_job ?? null;
  const renderActive = Boolean(renderJob && ["queued", "running", "cancel_requested"].includes(renderJob.status));
  const renderFailed = renderJob?.status === "failed";
  const renderCancelled = renderJob?.status === "cancelled";
  const renderComplete = Boolean(plan?.is_approved && (renderJob ? renderJob.status === "completed" : renderStatus?.status === "completed"));
  const [presetAttempt, setPresetAttempt] = useState(0);
  const [spaceAttempt, setSpaceAttempt] = useState(0);
  const [space, setSpace] = useState<api.ExportSpace | null>(null);
  const [spaceError, setSpaceError] = useState("");
  const [sample, setSample] = useState(false);
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("30");
  const rangeSupported = selectedExportPreset && !selectedExportPreset.audio_only && selectedExportPreset.container.toLowerCase() === "mp4";
  const range = sample && rangeSupported ? { range_start_seconds: Number(start), range_end_seconds: Number(end) } : undefined;
  const invalidRange = !!range && !(start && end && Number(start) >= 0 && Number(end) - Number(start) >= 0.1 && Number(end) <= estimated);
  const sampleDuration = range && !invalidRange ? range.range_end_seconds - range.range_start_seconds : undefined;
  const rangeComplete = renderJob?.status === "completed" && renderJob.result?.range_output === true;
  const exportBlocked = Boolean(locked || renderActive || layoutDirty || readinessLoading || readiness?.blockers.length ||
    !selectedExportPreset || !space?.ready || invalidRange);
  useEffect(() => {
    setSpace(null);
    setSpaceError("");
    if (activeStep !== "export" || !selectedExportPreset || renderActive || invalidRange) return;
    let current = true;
    const timer = window.setTimeout(() => {
      api.exportSpace(videoId, selectedExportPreset.id, sampleDuration)
        .then(result => { if (current) setSpace(result); })
        .catch(error => { if (current) setSpaceError(api.friendlyErrorMessage(error)); });
    }, sampleDuration ? 250 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [activeStep, videoId, selectedExportPreset, renderActive, spaceAttempt, sampleDuration, invalidRange]);
  const pendingBlocks = editorialBlocks.filter(editorialBlockNeedsReview).length;
  const [polishEdits, setPolishEdits] = useState(new Set<string>());
  const polishBusy = captionSaving || annotationSaving || educationalOverlaySaving || endCardSaving;
  const polishPending = polishEdits.size > 0 || polishBusy;
  const trackPolish = (part: string, dirty = true) => setPolishEdits(previous => {
    const next = new Set(previous);
    if (dirty) next.add(part); else next.delete(part);
    return next;
  });
  useEffect(() => {
    onPreviewPolish(activeStep === "polish" ? {captionPolicy,annotations,educationalOverlays,endCards} : null);
  }, [onPreviewPolish, activeStep, captionPolicy, annotations, educationalOverlays, endCards]);
  const [chapterDraft, setChapterDraft] = useState<Chapter[] | null>(null);
  const visibleChapters = chapterDraft ?? chapters;
  const chapterInvalid = visibleChapters.some((c,i) => !c.label?.trim() || !Number.isFinite(c.timestamp) || c.timestamp < 0 ||
    (original > 0 && c.timestamp >= original) || (i > 0 && visibleChapters[i-1].timestamp >= c.timestamp));
  const chapterPending = chapterDraft !== null || (activeStep === "sections" && chaptersLoading);
  useEffect(() => onPanelDraft(chapterPending || layoutAutoGenerating || polishPending), [onPanelDraft, chapterPending, layoutAutoGenerating, polishPending]);
  const navigationLocked = locked || chapterPending || polishPending || layoutDirty || layoutSaving || layoutAutoGenerating;
  const cameraEnabled = layoutUsesCamera(layoutSettings.layout);
  const cueFor = (block: EditorialBlock) => layoutCues.find(cue => cue.editorial_block_id === block.id)
    ?? layoutCueAtTime(layoutCues, block.start_time);
  const readDraft = (block: EditorialBlock): Draft => drafts[block.id] ?? {
    settings: { ...layoutPreviewSettingsFromCue(cueFor(block)), layout: block.layout, originalScreen:block.slide_index == null && block.layout === "full_screen_source" },
    index: block.slide_index,
  };
  const editBlock = (block: EditorialBlock, patch: Partial<LayoutPreviewSettings>, index = readDraft(block).index, restore = false) => {
    if (layoutSaving || layoutAutoGenerating || locked) return;
    const settings = { ...readDraft(block).settings, ...patch };
    const next = { settings, index, restore };
    setDrafts(prev => ({ ...prev, [block.id]: next }));
    onLayoutSettingsChange(settings);
    setDraftSlideIndex(index);
    onDraftSlideChange?.(index);
    setDraftBlockId(block.id);
    onLayoutDraftDirtyChange(true, block.id);
    setLayoutMessage(null);
  };
  const updateLayoutSettings = (patch: Partial<LayoutPreviewSettings>) => {
    if (activeEditorialBlock) editBlock(activeEditorialBlock, patch);
  };
  const chooseSlide = (block: EditorialBlock, index: number | null) => {
    const mode = readDraft(block).settings.layout;
    editBlock(block, { originalScreen:false, screenAsset:null, layout: index == null ? "full_camera_source" : mode === "full_camera_source" ? "picture_in_picture" : mode }, index);
  };
  const clearDrafts = () => {
    setDrafts({});
    onDraftSlideChange?.(null);
    setDraftBlockId(null);
    setSelected([]);
    onLayoutDraftDirtyChange(false, null);
    setLayoutMessage(null);
  };

  useEffect(() => {
    if (activeStep !== "layout" || layoutDirty) return;
    onLayoutSettingsChange({ ...layoutPreviewSettingsFromCue(activeLayoutCue), ...(activeEditorialBlock && {
      layout:activeEditorialBlock.layout, originalScreen:activeEditorialBlock.layout === "full_screen_source" && activeEditorialBlock.slide_index == null,
    }) });
    setDraftSlideIndex(activeEditorialBlock?.slide_index ?? null);
  }, [activeEditorialBlock?.id, activeLayoutCue?.id, activeStep, layoutDirty, onLayoutSettingsChange]);

  const handleAutoGenerateLayoutCues = async () => {
    setLayoutAutoGenerating(true);
    setLayoutMessage(null);
    try {
      const updatedPlan = await api.autoGenerateLayoutCues(videoId, "balanced");
      onPolishPlanUpdated(updatedPlan);
      const needsReview = updatedPlan.editorial_blocks.some(editorialBlockNeedsReview);
      const planning = (updatedPlan.metadata?.editorial_planning ?? {}) as { status?: string };
      if (!needsReview && planning.status !== "degraded") {
        setLayoutMessage(`${updatedPlan.editorial_blocks.length} verified teaching block${updatedPlan.editorial_blocks.length === 1 ? "" : "s"} generated`);
      } else {
        setLayoutMessage("The AI plan was generated, but uncertain or fallback decisions need review before Layout is complete");
      }
    } catch (error) {
      setLayoutMessage(`AI layout generation failed: ${error}`);
    } finally {
      setLayoutAutoGenerating(false);
    }
  };

  const handleSaveLayoutOverride = async () => {
    setLayoutSaving(true);
    setLayoutMessage(null);
    try {
      const targets = Object.keys(drafts);
      if (targets.some(id => editorialBlocks.filter(block => block.id === id).length !== 1))
        throw new Error("Teaching blocks changed. Discard your drafts and reload the plan.");
      const blocks = editorialBlocks.map(block => {
        const draft = drafts[block.id];
        if (!draft) return block;
        const { settings, index } = draft;
        if (settings.layout !== "full_camera_source" && !settings.originalScreen && index == null && !draft.restore)
          throw new Error("Choose a slide for " + block.title + " before applying this layout.");
        const cue = cueFor(block) ?? createLayoutCueDraft(settings, block.start_time, block.end_time);
        const style = layoutCueForSave(mergeLayoutCueWithSettings({...cue,start_time:block.start_time,end_time:block.end_time}, settings, block.start_time, block.end_time));
        return {
          ...block, layout: settings.layout, slide_index: index, slide_id: index == null ? null : slides[index]?.id, layout_style: style,
          slide_relevance: index == null ? "none" : "direct",
          slide_relation: index == null ? "unrelated" : "related",
          confidence: 1, review_required: false, planning_status: "teacher_adjusted",
          source: "teacher_editorial_override", teacher_modified: true,
          reason: "Teacher confirmed this layout and slide choice",
          restore_ai: draft.restore,
        };
      });
      const updatedPlan = await api.updateEditorialBlocks(videoId, blocks);
      if (!targets.every(id => {
        const source = editorialBlocks.find(item => item.id === id)!;
        const draft = drafts[id];
        const match = updatedPlan.editorial_blocks.find(item => item.start_time <= source.start_time+0.001 && item.end_time > source.start_time);
        return draft.restore ? !!match && !match.teacher_modified : match?.teacher_modified && match.layout === draft.settings.layout && match.slide_index === draft.index;
      })) throw new Error("The saved plan did not confirm each change. Your drafts are still available.");
      onPolishPlanUpdated(updatedPlan);
      clearDrafts();
      setLayoutMessage(`Saved ${targets.length} teaching block${targets.length === 1 ? "" : "s"}`);
    } catch (error) {
      setLayoutMessage(`Layout save failed: ${error}`);
    } finally {
      setLayoutSaving(false);
    }
  };

  useEffect(() => {
    if (activeStep !== "layout" || !layoutDirty || layoutSaving || locked) return;
    const handle = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "s" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void handleSaveLayoutOverride();
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  });
  const handleExportSectionClips = async () => {
    setSectionClipsExporting(true);
    setSectionClipsMessage(null);
    try {
      const manifest = await api.exportSectionClips(videoId);
      setSectionClipsMessage(`${manifest.clip_count} subtopic clip${manifest.clip_count === 1 ? "" : "s"} exported`);
    } catch (error) {
      setSectionClipsMessage(`Section clip export failed: ${error}`);
    } finally {
      setSectionClipsExporting(false);
    }
  };
  useEffect(() => {
    if (!polishEdits.has("Captions")) setCaptionPolicy(captionPolicyFromPlan(plan));
    if (!polishEdits.has("Annotations")) setAnnotations(annotationsFromPlan(plan));
    if (!polishEdits.has("Overlays")) setEducationalOverlays(educationalOverlaysFromPlan(plan));
    if (!polishEdits.has("End card")) setEndCards(endCardsFromPlan(plan));
  }, [plan?.polish_actions, polishEdits]);

  useEffect(() => {
    let cancelled = false;
    if (activeStep !== "export" || exportPresetCatalog) return;
    api.getExportPresets()
      .then((catalog) => {
        if (cancelled) return;
        setExportPresetCatalog(catalog);
        setSelectedExportPresetId((current) => {
          const planPreset = selectedExportPresetIdFromPlan(plan);
          const preferred = planPreset || current || catalog.default_preset_id;
          const knownIds = new Set(catalog.groups.flatMap((group) => group.presets.map((preset) => preset.id)));
          return knownIds.has(preferred) ? preferred : catalog.default_preset_id;
        });
        setExportPresetMessage(null);
      })
      .catch((error) => {
        if (!cancelled) setExportPresetMessage(`Preset catalog unavailable: ${error}`);
      });
    return () => {
      cancelled = true;
    };
  }, [activeStep, presetAttempt, exportPresetCatalog]);

  useEffect(() => {
    const planPreset = selectedExportPresetIdFromPlan(plan);
    if (planPreset) {
      setSelectedExportPresetId(planPreset);
    }
  }, [plan?.export_metadata]);

  const selectedAnnotation = annotations.find((annotation) => annotation.id === selectedAnnotationId) ?? annotations[0] ?? null;
  const selectedEducationalOverlay =
    educationalOverlays.find((overlay) => overlay.id === selectedEducationalOverlayId) ?? educationalOverlays[0] ?? null;
  const selectedEndCard = endCards[0] ?? null;

  const updateCaptionPolicyDraft = (patch: CaptionPolicyUpdate) => {
    trackPolish("Captions");
    setCaptionPolicy((prev) => ({
      ...prev,
      ...patch,
      style: { ...prev.style, ...(patch.style ?? {}) },
    }));
    setCaptionMessage(null);
  };

  const undoAutomatic = async () => {
    if (!window.confirm("Undo automatic cleanup and keep manual edits?")) return;
    setCleanTask("undo");
    onCleanApplying?.(true);
    try {
      const result = await api.request<{removed_automatic_cuts:number; restored_segments:number}>(`/videos/${videoId}/clean/automatic`, { method: "DELETE" }, 30000);
      await onCleanApplied();
      setCleanPreview(null);
      setCleanMessage(`Removed ${result.removed_automatic_cuts} automatic cuts and restored ${result.restored_segments} segments. Manual decisions kept.`);
    } catch (error) {
      setCleanMessage(api.friendlyErrorMessage(error));
    } finally {
      setCleanTask(null);
      onCleanApplying?.(false);
    }
  };
  const handleAnalyzeClean = async () => {
    if (cleanBusy) return;
    setCleanTask("analyze");
    setCleanMessage(null);
    try {
      const result = await api.analyzeCleanSuggestions(videoId, cleanProfile);
      setCleanPreview(result);
      const summary = result.summary;
      setCleanMessage([
        `${summary.detected_total ?? summary.suggestions_total} detected`,
        summary.applicable_total != null && `${summary.applicable_total} can be applied`,
        summary.report_only_total != null && `${summary.report_only_total} for review only`,
      ].filter(Boolean).join(" · "));
    } catch (error) {
      setCleanMessage(`Clean analysis failed: ${error}`);
    } finally {
      setCleanTask(null);
    }
  };

  const handleApplyClean = async (suggestionTypes?: string[]) => {
    if (cleanBusy) return;
    setCleanTask(suggestionTypes?.join(",") || "all");
    onCleanApplying?.(true);
    setCleanMessage(null);
    try {
      const result = await api.applyCleanSuggestions(videoId, cleanProfile, undefined, suggestionTypes);
      setCleanPreview({
        schema_version: result.schema_version,
        profile: result.profile,
        profiles: cleanPreview?.profiles ?? [],
        summary: result.summary,
        suggestions: result.suggestions,
      });
      const cuts = result.created_transcript_cuts.length;
      const trims = result.created_time_cut_count ?? result.created_time_cuts?.length ?? 0;
      const changes = result.updated_segments.length;
      const removals = result.updated_segments.filter(edit => ["cut", "shorten"].includes(edit.teacher_action)).length;
      const total = result.applied_total ?? cuts + trims + changes;
      const saved = [
        cuts && `${cuts} transcript cut${cuts === 1 ? "" : "s"}`,
        trims && `${trims} silence trim${trims === 1 ? "" : "s"}`,
        changes && `${changes} segment edit${changes === 1 ? "" : "s"}`,
      ].filter(Boolean).join(", ");
      const savedTime = result.applied_time_saved_seconds;
      const outcome = total > 0
        ? `Saved ${saved || `${total} decisions`}. ${cuts || trims || removals
          ? savedTime == null ? "" : `${savedTime.toFixed(1)}s removed.`
          : "No new cuts or trims."}`
        : "No new cuts or trims. The edit is unchanged.";
      const reportOnly = result.summary.report_only_total;
      const message = reportOnly ? `${outcome} ${reportOnly} suggestions are for review only.` : outcome;
      setCleanMessage(message);
      if (total > 0) {
        try {
          await onCleanApplied(result);
        } catch {
          setCleanMessage(`${message} The preview could not refresh. Reopen this project to see saved edits.`);
        }
      }
    } catch (error) {
      setCleanMessage(`Could not confirm cleaning changes. ${api.friendlyErrorMessage(error)} Check saved decisions before trying again.`);
    } finally {
      setCleanTask(null);
      onCleanApplying?.(false);
    }
  };

  const handleSaveCaptionPolicy = async () => {
    setCaptionSaving(true);
    setCaptionMessage(null);
    try {
      const updatedPlan = await api.updateCaptionPolicy(videoId, {
        enabled: captionPolicy.enabled,
        appearance: captionPolicy.enabled ? captionPolicy.appearance : "off",
        placement: captionPolicy.placement,
        export_behavior: captionPolicy.enabled ? captionPolicy.export_behavior : "none",
        style: captionPolicy.style,
        ranges: captionPolicy.ranges,
        section_intro_seconds: captionPolicy.section_intro_seconds,
      });
      onPolishPlanUpdated(updatedPlan);
      trackPolish("Captions", false);
      setCaptionMessage("Caption policy saved");
    } catch (error) {
      setCaptionMessage(`Caption settings failed: ${error}`);
    } finally {
      setCaptionSaving(false);
    }
  };

  const handleAddAnnotation = () => {
    const annotation = createAnnotationDraft(currentTime, plan?.original_duration ?? currentTime + 4);
    trackPolish("Annotations");
    setAnnotations((prev) => [...prev, annotation]);
    onSelectedAnnotationChange(annotation.id);
    onSelectedEducationalOverlayChange(null);
    setAnnotationMessage(null);
  };

  const handleUpdateAnnotationDraft = (id: string, patch: AnnotationActionUpdate) => {
    trackPolish("Annotations");
    setAnnotations((prev) => prev.map((annotation) => (
      annotation.id === id ? mergeAnnotationDraft(annotation, patch) : annotation
    )));
    setAnnotationMessage(null);
  };

  const handleDeleteAnnotation = (id: string) => {
    trackPolish("Annotations");
    setAnnotations((prev) => prev.filter((annotation) => annotation.id !== id));
    if (selectedAnnotationId === id) {
      onSelectedAnnotationChange(null);
    }
    setAnnotationMessage(null);
  };

  const handleSaveAnnotations = async () => {
    setAnnotationSaving(true);
    setAnnotationMessage(null);
    try {
      const updatedPlan = await api.updateAnnotations(videoId, annotations.map(annotationForSave));
      onPolishPlanUpdated(updatedPlan);
      trackPolish("Annotations", false);
      setAnnotationMessage(`${annotations.length} annotations saved`);
    } catch (error) {
      setAnnotationMessage(`Annotation save failed: ${error}`);
    } finally {
      setAnnotationSaving(false);
    }
  };

  const handleAddEducationalOverlay = (overlayType: EducationalOverlayType) => {
    const overlay = createEducationalOverlayDraft(
      overlayType,
      currentTime,
      plan?.original_duration ?? currentTime + 4,
      educationalOverlays.length + 1,
    );
    trackPolish("Overlays");
    setEducationalOverlays((prev) => [...prev, overlay]);
    onSelectedEducationalOverlayChange(overlay.id);
    onSelectedAnnotationChange(null);
    setEducationalOverlayMessage(null);
  };

  const handleGenerateEducationalOverlays = () => {
    const generated = createEducationalOverlaysFromChapters(chapters, plan?.original_duration ?? 0);
    trackPolish("Overlays");
    setEducationalOverlays(generated);
    onSelectedEducationalOverlayChange(generated[0]?.id ?? null);
    onSelectedAnnotationChange(null);
    setEducationalOverlayMessage(`${generated.length} overlays prepared from chapters`);
  };

  const handleUpdateEducationalOverlayDraft = (id: string, patch: EducationalOverlayActionUpdate) => {
    trackPolish("Overlays");
    setEducationalOverlays((prev) => prev.map((overlay) => (
      overlay.id === id ? mergeEducationalOverlayDraft(overlay, patch) : overlay
    )));
    setEducationalOverlayMessage(null);
  };

  const handleDeleteEducationalOverlay = (id: string) => {
    trackPolish("Overlays");
    setEducationalOverlays((prev) => prev.filter((overlay) => overlay.id !== id));
    if (selectedEducationalOverlayId === id) {
      onSelectedEducationalOverlayChange(null);
    }
    setEducationalOverlayMessage(null);
  };

  const handleSaveEducationalOverlays = async () => {
    setEducationalOverlaySaving(true);
    setEducationalOverlayMessage(null);
    try {
      const updatedPlan = await api.updateEducationalOverlays(videoId, educationalOverlays.map(educationalOverlayForSave));
      onPolishPlanUpdated(updatedPlan);
      trackPolish("Overlays", false);
      setEducationalOverlayMessage(`${educationalOverlays.length} educational overlays saved`);
    } catch (error) {
      setEducationalOverlayMessage(`Educational overlays failed: ${error}`);
    } finally {
      setEducationalOverlaySaving(false);
    }
  };

  const handleCreateEndCard = (cardType: EndCardType) => {
    trackPolish("End card");
    setEndCards([createEndCardDraft(cardType, plan?.original_duration ?? 0)]);
    setEndCardMessage(null);
  };

  const handleUpdateEndCardDraft = (id: string, patch: EndCardActionUpdate) => {
    trackPolish("End card");
    setEndCards((prev) => prev.map((card) => (
      card.id === id ? mergeEndCardDraft(card, patch) : card
    )));
    setEndCardMessage(null);
  };

  const handleDeleteEndCard = (id: string) => {
    trackPolish("End card");
    setEndCards((prev) => prev.filter((card) => card.id !== id));
    setEndCardMessage(null);
  };

  const handleSaveEndCards = async () => {
    setEndCardSaving(true);
    setEndCardMessage(null);
    try {
      const updatedPlan = await api.updateEndCards(videoId, endCards.map(endCardForSave));
      onPolishPlanUpdated(updatedPlan);
      trackPolish("End card", false);
      setEndCardMessage(endCards.length > 0 ? "End card saved for export" : "End card removed");
    } catch (error) {
      setEndCardMessage(`End card save failed: ${error}`);
    } finally {
      setEndCardSaving(false);
    }
  };

  return (
    <aside className="flex h-full flex-col bg-surface-raised">
      <div className="border-b border-surface-border p-4">
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-accent">{activeStepMeta.eyebrow}</p>
            <h3 className="mt-1 flex items-center gap-2 text-base font-semibold text-white">
              <StepIcon className="h-4 w-4" />
              {activeStepMeta.label}
            </h3>
          </div>
          <StepStatus complete={completedStepIds.has(activeStep)} />
        </div>
        <p className="text-xs leading-5 text-gray-400">{activeStepMeta.description}</p>
      </div>

      <div inert={polishBusy || (!plan && ["layout","sections","polish","clean"].includes(activeStep))} className="min-h-0 flex-1 overflow-y-auto p-4">
        {!plan && <p role="status" className="mb-3 text-sm text-gray-300">Waiting for editing plan...</p>}
        {(pendingBlocks > 0 || editorialPlanning.status === "degraded" || editorialPlanning.warnings?.length) ? (
          <div role="status" className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-5 text-amber-100">
            {editorialPlanning.status === "degraded" ? "Fallback edit plan. " : ""}
            {pendingBlocks ? `${pendingBlocks} teaching block${pendingBlocks === 1 ? "" : "s"} need${pendingBlocks === 1 ? "s" : ""} review in Layout.` : "Review the layout decisions before export."}
            {editorialPlanning.warnings?.[0] && <p>{editorialPlanning.warnings[0]}</p>}
          </div>
        ) : null}
        {activeStep === "transcribe" && (
          <PanelStack>
            <OriginalTranscriptDownloads cache={downloadCache} key={`${videoId}:${transcriptId ?? ""}`} videoId={videoId} transcriptId={transcriptId} />
            <MetricGrid>
              <Metric label="Transcript segments" value={String(segments.length)} />
              <Metric label="Source duration" value={formatDuration(original)} />
              <Metric label="Timing state" value={segments.length > 0 ? "Ready" : "Waiting"} tone={segments.length > 0 ? "good" : "muted"} />
            </MetricGrid>
            <WorkflowCard title="Transcript Review" icon={<FileText className="h-4 w-4 text-sky-300" />}>
              <p className="text-xs leading-5 text-gray-400">
                {segments.length ? "Transcript generated." : "Waiting for transcription."}{" "}
                {completedStepIds.has("transcribe") ? "Transcript review complete." : "Check wording and timing, then mark your review complete."}{" "}
                {manualSegments} manual segment decisions. {automaticCuts + automaticSegments + autoTrims} automatic cleanup decisions.
              </p>
            </WorkflowCard>
          </PanelStack>
        )}

        {activeStep === "clean" && (
          <PanelStack>
            <WorkflowCard title="Saved cleanup" icon={<Scissors className="h-4 w-4 text-accent" />}>
              <p className="text-xs leading-5 text-gray-300">Segment choices and automatic trims are counted separately. Review the timeline before applying more cleanup.</p>
              <div className="my-2 grid grid-cols-2 gap-2">
                <MiniMetric label="Manual segments" value={String(manualSegments)} />
                <MiniMetric label="Automatic segments" value={String(automaticSegments)} />
                <MiniMetric label="Silence trims" value={String(autoTrims)} />
                <MiniMetric label="Transcript corrections" value={String(automaticCuts)} />
              </div>
              <p className="my-2 text-xs">{suggestions.filter(item => item.status === "suggested").length} saved suggestions awaiting review</p>
              <details className="my-2 text-xs">
                <summary className="cursor-pointer py-1">Review cleanup decisions</summary>
                {suggestions.map((item,i) => <button type="button" className="block w-full border-t border-surface-border py-2 text-left" key={String(item.id ?? i)} onClick={() => onSeekToTime(Number(item.start_time))}>
                  {formatTime(Number(item.start_time))} / {String(item.status)} / {String(item.title || item.reason || item.type)}
                </button>)}
              </details>
              <button type="button" className="text-xs underline disabled:opacity-50" disabled={cleanBusy} onClick={undoAutomatic}>Undo automatic cleanup</button>
            </WorkflowCard>
            <WorkflowCard title="Auto-Clean" icon={<Wand2 className="h-4 w-4 text-sky-300" />}>
              <div className="space-y-3">
                <OptionGroup
                  value={cleanProfile}
                  disabled={cleanBusy}
                  onChange={(value) => {
                    setCleanProfile(value as CleanProfileId);
                    setCleanPreview(null);
                    setCleanMessage(null);
                  }}
                  options={[
                    { value: "conservative", label: "Conservative", icon: SlidersHorizontal },
                    { value: "aggressive", label: "Aggressive", icon: Sparkles },
                  ]}
                />
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={handleAnalyzeClean}
                    disabled={cleanBusy}
                    className="flex items-center justify-center gap-2 rounded-md bg-surface-raised px-3 py-2 text-xs font-semibold text-gray-200 transition-colors hover:bg-surface-border disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {cleanTask === "analyze" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                    Analyze
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyClean(["filler_word", "dead_air"])}
                    disabled={cleanBusy}
                    className="flex items-center justify-center gap-2 rounded-md bg-accent px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {cleanTask === "filler_word,dead_air" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Scissors className="h-3.5 w-3.5" />}
                    Auto-clean
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => handleApplyClean(["filler_word"])}
                    disabled={cleanBusy}
                    className="rounded-md border border-surface-border bg-surface-raised px-3 py-2 text-xs font-semibold text-gray-200 transition-colors hover:border-accent/60 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Filler words
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyClean(["dead_air"])}
                    disabled={cleanBusy}
                    className="rounded-md border border-surface-border bg-surface-raised px-3 py-2 text-xs font-semibold text-gray-200 transition-colors hover:border-accent/60 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Trim dead air
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyClean(["false_start", "repeated_phrase", "restarted_sentence"])}
                    disabled={cleanBusy}
                    className="rounded-md border border-surface-border bg-surface-raised px-3 py-2 text-xs font-semibold text-gray-200 transition-colors hover:border-accent/60 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    False starts
                  </button>
                </div>
                {cleanPreview && (
                  <div className="grid grid-cols-2 gap-2">
                    <MiniMetric label="Fillers" value={String(cleanPreview.summary.filler_word_count)} />
                    <MiniMetric label="Dead air" value={String(cleanPreview.summary.dead_air_count)} />
                    <MiniMetric label="Bad takes" value={String(cleanPreview.summary.bad_take_count)} />
                    <MiniMetric label="Repetition" value={String(cleanPreview.summary.repetition_suggestion_count ?? 0)} />
                  </div>
                )}
                {cleanTask && <p role="status" className="text-xs text-gray-200">{cleanTask === "analyze" ? "Analyzing suggestions…" : "Saving cleaning decisions…"}</p>}
                {cleanMessage && <p role="status" className="text-xs leading-5 text-gray-400">{cleanMessage}</p>}
              </div>
            </WorkflowCard>
            <button
              type="button"
              disabled={cleanBusy}
              onClick={onAcceptAll}
              className="flex w-full items-center justify-center gap-2 rounded-md bg-green-600/20 px-3 py-2.5 text-sm font-semibold text-green-300 transition-colors hover:bg-green-600/30"
            >
              <CheckCircle2 className="h-4 w-4" />
              Accept All High-Confidence
            </button>
            <MetricGrid>
              <Metric label="Keep" value={String(actionCounts.keep)} tone="good" />
              <Metric label="Cut" value={String(actionCounts.cut)} tone="danger" />
              <Metric label="Shorten" value={String(actionCounts.shorten)} />
              <Metric label="Highlight" value={String(actionCounts.highlight)} tone="warn" />
            </MetricGrid>
            <WorkflowCard title="Cleaning Signals" icon={<MessageSquareOff className="h-4 w-4 text-orange-300" />}>
              <div className="space-y-2 text-xs text-gray-300">
                <IconStat icon={<MessageSquareOff className="h-3.5 w-3.5 text-orange-300" />} label="Filler words removed" value={String(plan?.filler_words_removed ?? 0)} />
                <IconStat icon={<Volume2 className="h-3.5 w-3.5 text-blue-300" />} label="Silence removed" value={`${(plan?.silence_removed_seconds ?? 0).toFixed(1)}s`} />
                <IconStat icon={<Circle className="h-3.5 w-3.5 text-yellow-300" />} label="Open warnings" value={String(warningCount)} />
              </div>
            </WorkflowCard>
            <div inert={cleanBusy} className="rounded-md border border-surface-border bg-surface-overlay">
              {selectedSegment ? (
                <SegmentDetail
                  key={`${selectedSegment.id}:${selectedSegment.teacher_note ?? ""}`}
                  segment={selectedSegment}
                  onUpdateAction={onUpdateAction}
                />
              ) : (
                <div className="p-4 text-center text-sm text-gray-500">
                  Select a transcript or timeline segment to inspect the AI decision.
                </div>
              )}
            </div>
          </PanelStack>
        )}

        {activeStep === "sections" && (
          <PanelStack>
            <div className="space-y-2 text-xs leading-5 text-gray-300">
              <h4 className="text-sm font-semibold text-white">Chapters for viewer navigation</h4>
              <p>Sections organize the lecture. Teaching blocks control slides and composition in Layout. Chapter times here use source seconds.</p>
              {chaptersLoading && <p role="status">Loading chapter markers...</p>}
              {chapterError && <p role="alert" className="text-amber-200">{chapterError}</p>}
              {!chaptersLoading && !chapterError && <p>{visibleChapters.length ? visibleChapters.length + " chapter markers" : "No chapters saved yet."}</p>}
              <fieldset disabled={chaptersLoading || locked} className="space-y-2">
                <div className="flex flex-wrap gap-3">
                  <button type="button" className="underline disabled:opacity-50" disabled={!!chapterDraft} onClick={() => void onRefreshChapters("read")}>{chapterError ? "Retry" : "Refresh"}</button>
                  <button type="button" className="underline disabled:opacity-50" disabled={!!chapterDraft} onClick={() => { if (window.confirm("Replace saved chapter markers with generated chapters?")) void onRefreshChapters("regenerate"); }}>Regenerate</button>
                  <button type="button" className="underline disabled:opacity-50" disabled={visibleChapters.some(c => Math.abs(c.timestamp-currentTime) < 0.01)} onClick={() => {
                    const seg = segments.find(s => s.start_time <= currentTime && s.end_time > currentTime);
                    setChapterDraft([...visibleChapters, {timestamp: currentTime, label: seg?.topic_label || "New chapter", segment_index: seg?.segment_index ?? 0, formatted: formatTime(currentTime)}].sort((a,b) => a.timestamp-b.timestamp));
                  }}>Split at playhead</button>
                </div>
                {visibleChapters.map((chapter,index) => (
                  <div key={index} className="space-y-2 rounded border border-surface-border bg-surface-overlay p-2">
                    <input maxLength={255} aria-label={`Chapter ${index+1} title`} className="w-full rounded bg-surface-raised p-2 text-sm text-white" value={chapter.label} onChange={e => setChapterDraft(visibleChapters.map((c,i) => i===index ? {...c,label:e.target.value} : c))} />
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" className="underline" onClick={() => onSeekToTime(chapter.timestamp)}>{formatTime(chapter.timestamp)}</button>
                      <input aria-label={`Chapter ${index+1} start in source seconds`} className="w-24 rounded bg-surface-raised p-1" type="number" min="0" step="0.1" value={chapter.timestamp} onChange={e => setChapterDraft(visibleChapters.map((c,i) => i===index ? {...c,timestamp:Number(e.target.value)} : c))} />
                      {index>0 && <button type="button" className="underline" onClick={() => setChapterDraft(visibleChapters.filter((_,i) => i!==index))}>Merge into previous</button>}
                    </div>
                    {chapter.boundary_reason && <p>{chapter.boundary_reason}</p>}
                  </div>
                ))}
              </fieldset>
            </div>
            {!!plan?.sections?.length && <details className="text-xs text-gray-200">
              <summary className="cursor-pointer py-2">{plan.sections.length} lecture sections</summary>
              {plan.sections.map((section,i) => <button type="button" key={String(section.id ?? i)} className="block w-full border-t border-surface-border py-2 text-left" onClick={() => onSeekToTime(Number(section.start_time ?? section.timestamp))}>
                {formatTime(Number(section.start_time ?? section.timestamp))} / {String(section.title || section.label || "Section " + (i+1))}
              </button>)}
            </details>}
            {editorialBlocks.length > 0 && (
              <WorkflowCard title="Teaching Blocks" icon={<ListChecks className="h-4 w-4 text-emerald-300" />}>
                <div className="space-y-2">
                  <p className="text-xs leading-5 text-gray-400">
                    The AI grouped complete sentences and related ideas into {editorialBlocks.length} reviewable content blocks.
                  </p>
                  <div className="space-y-1.5">
                    {editorialBlocks.map(block => (
                      <button
                        key={block.id}
                        type="button"
                        onClick={() => onSeekToTime(block.start_time)}
                        className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-left hover:border-accent/60"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-semibold text-gray-200">{block.title}</span>
                          <span className="shrink-0 font-mono text-[10px] text-gray-500">{formatTime(block.start_time)}-{formatTime(block.end_time)}</span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-gray-500">{block.summary}</p>
                      </button>
                    ))}
                  </div>
                </div>
              </WorkflowCard>
            )}
          </PanelStack>
        )}

        {activeStep === "layout" && (
          <PanelStack>
            <WorkflowCard title="AI Edit Plan" icon={<Wand2 className="h-4 w-4 text-purple-300" />}>
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <MiniMetric label="Teaching blocks" value={String(editorialBlocks.length)} />
                  <MiniMetric label="Needs review" value={String(editorialBlocks.filter(editorialBlockNeedsReview).length)} />
                  <MiniMetric label="Lecturer only" value={String(editorialBlocks.filter(block => block.layout === "full_camera_source").length)} />
                  <MiniMetric label="Slide related" value={String(editorialBlocks.filter(block => block.slide_index != null).length)} />
                </div>
                {(editorialPlanning.status === "degraded" || (editorialPlanning.warnings?.length ?? 0) > 0) && (
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100">
                    <div className="flex items-center gap-2 font-semibold">
                      <AlertTriangle className="h-4 w-4" />
                      AI plan needs review
                    </div>
                    <p className="mt-1 leading-5 text-amber-100/80">
                      {editorialPlanning.warnings?.[0] || "The semantic planner used a degraded fallback for one or more ranges."}
                    </p>
                  </div>
                )}
                <p className="text-xs leading-5 text-gray-400">
                  Regenerate slide and layout suggestions while keeping saved teacher corrections.
                </p>
                <button
                  type="button"
                  onClick={handleAutoGenerateLayoutCues}
                  disabled={locked || !plan || layoutDirty || layoutAutoGenerating || layoutSaving}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {layoutAutoGenerating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                  {layoutAutoGenerating ? "Regenerating layout..." : "Regenerate semantic edit plan"}
                </button>

              </div>
            </WorkflowCard>

            {editorialBlocks.length > 0 && (
              <WorkflowCard title="Content Layout Decisions" icon={<Layers className="h-4 w-4 text-emerald-300" />}>
                <div className="space-y-2">
                  <p className="text-xs leading-5 text-gray-400">
                    Review the AI by topic. Each correction updates slide choice and layout together for preview and export.
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {([
                      ["all", "All"],
                      ["needs_review", "Needs review"],
                      ["lecturer_only", "Lecturer only"],
                      ["slide_focus", "Uses slides"],
                      ["manual", "Manual"],
                      ["draft", "Drafts"],
                    ] as Array<[EditorialBlockFilter, string]>).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={editorialFilter === value}
                        onClick={() => setEditorialFilter(value)}
                        className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${editorialFilter === value ? "border-accent bg-accent/15 text-purple-200" : "border-surface-border text-gray-400 hover:text-gray-200"}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <input type="search" placeholder="Search topic, time or slide" aria-label="Find teaching blocks" value={search} onChange={e => setSearch(e.target.value)} className="w-full rounded border border-surface-border bg-surface-overlay p-2 text-sm" />
                  <details className="text-xs text-gray-200">
                    <summary className="cursor-pointer py-2">Select a range or multiple blocks ({selected.length})</summary>
                    <div className="flex flex-wrap items-center gap-2 py-2">
                      <input type="number" aria-label="First block" min={1} max={editorialBlocks.length} className="w-16 rounded bg-surface-overlay p-2" value={rangeFrom} onChange={e => setRangeFrom(Number(e.target.value))} />
                      to
                      <input type="number" aria-label="Last block" min={1} max={editorialBlocks.length} className="w-16 rounded bg-surface-overlay p-2" value={rangeTo} onChange={e => setRangeTo(Number(e.target.value))} />
                      <button type="button" className="underline" disabled={rangeFrom < 1 || rangeTo < rangeFrom || rangeTo > editorialBlocks.length} onClick={() => setSelected(editorialBlocks.slice(rangeFrom - 1, rangeTo).map(b => b.id))}>Select range</button>
                      <button type="button" className="underline" onClick={() => setSelected(filteredEditorialBlocks.map(b => b.id))}>Select filtered</button>
                      <button type="button" className="underline" onClick={() => setSelected([])}>Clear selection</button>
                    </div>
                  </details>
                  <fieldset disabled={locked || layoutSaving || layoutAutoGenerating} className="min-w-0 space-y-3">
                    {filteredEditorialBlocks.map(block => (
                      <div key={block.id} className={`rounded-md border bg-surface-overlay p-3 text-xs ${activeEditorialBlock?.id === block.id ? "border-accent" : "border-surface-border"}`}>
                        <div className="mb-2 flex items-center justify-between">
                          <label className="flex items-center gap-2"><input type="checkbox" checked={selected.includes(block.id)} onChange={e => setSelected(e.target.checked ? [...selected, block.id] : selected.filter(id => id !== block.id))} />Block {editorialBlocks.indexOf(block)+1}</label>
                          {drafts[block.id] && <span className="text-amber-200">Draft</span>}
                          <button type="button" className="underline" onClick={() => { if (layoutDirty && drafts[block.id]) editBlock(block, {}, drafts[block.id].index, drafts[block.id].restore); onSeekToTime(block.start_time); }}>Preview</button>
                        </div>
                        <div className="w-full text-left">
                          <div className="flex items-start justify-between gap-2">
                            <span className="font-semibold text-gray-100">{block.title}</span>
                            <span className="shrink-0 font-mono text-[10px] text-gray-500">{formatTime(block.start_time)}-{formatTime(block.end_time)}</span>
                          </div>
                          <details className="mt-1 leading-5 text-gray-300"><summary className="cursor-pointer">Summary and review notes</summary>{block.summary}<p>{block.reason}</p><p>{block.transcript_excerpt}</p></details>
                          <div className="mt-2 flex items-center gap-2 text-[10px] text-gray-500">
                            <span className={editorialBlockNeedsReview(block) ? "text-amber-300" : "text-emerald-300"}>
                              {editorialBlockStatus(block)}
                            </span>
                            <span>{block.slide_relevance.replace("_", " ")}</span>
                            <span title="Diagnostic score; it does not remove a related slide">score {Math.round(block.confidence * 100)}%</span>
                          </div>
                        </div>
                        <div className="mt-3 grid gap-2">
                          <select
                            aria-label={`Layout mode for ${block.title} (${formatTime(block.start_time)}-${formatTime(block.end_time)})`}
                            value={readDraft(block).settings.originalScreen ? "original" : readDraft(block).settings.layout === "picture_in_picture" && readDraft(block).settings.reverseInset ? "reverse" : readDraft(block).settings.layout}
                            onChange={event => {
                              if (event.target.value === "original") {
                                editBlock(block, {layout:"full_screen_source", originalScreen:true, reverseInset:false, screenAsset:null}, null);
                                return;
                              }
                              const layout = event.target.value === "reverse" ? "picture_in_picture" : event.target.value as LayoutMode;
                              editBlock(block, {layout, originalScreen:false, screenAsset:null, reverseInset:event.target.value === "reverse"}, layout === "full_camera_source" ? null : readDraft(block).index);
                            }}
                            className="rounded-md border border-surface-border bg-surface-raised px-2 py-1.5 text-xs text-gray-200"
                          >
                            <option value="full_camera_source">Lecturer only</option>
                            <option value="original">Original screen recording</option>
                            <option value="picture_in_picture">Slide + lecturer inset</option>
                            <option value="reverse">Lecturer + slide inset</option>
                            <option value="side_by_side">Slide and lecturer side by side</option>
                            <option value="full_screen_source">Slide only</option>
                          </select>
                          <select
                            aria-label={`Selected slide for ${block.title} (${formatTime(block.start_time)}-${formatTime(block.end_time)})`}
                            value={readDraft(block).index ?? "none"}
                            onChange={e => chooseSlide(block, e.target.value === "none" ? null : Number(e.target.value))}
                            className="rounded-md border border-surface-border bg-surface-raised px-2 py-1.5 text-xs text-gray-200 disabled:opacity-50"
                          >
                            <option value="none">No slide</option>
                            {slideOptions}
                          </select>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-3">
                          <button type="button" className="py-1 underline" onClick={() => editBlock(block,{})}>Edit styling and slides</button>
                          {block.teacher_modified && <button type="button" className="py-1 underline" onClick={() => editBlock(block, {}, block.slide_index, true)}>Reset to AI</button>}
                          {drafts[block.id]?.restore && <span className="text-amber-200">AI recommendation will be restored on Apply.</span>}
                        </div>
                        {activeEditorialBlock?.id === block.id && (
                          <div className="mt-3 space-y-3 border-t border-surface-border pt-3">
                            {sourceAssets.length > 0 && (["camera","screen"] as const).map(role => {
                              const available = sourceAssets.filter(a => ["primary",role].includes(a.role) && a.sync_role !== "structure_reference" && !["failed","archived"].includes(a.status));
                              if (!available.length || (role==="screen" ? !readDraft(block).settings.originalScreen : !cameraEnabled)) return null;
                              return <label key={role} className="block capitalize">{role} source
                                <select className="mt-1 w-full rounded bg-surface-raised p-2" value={(role==="screen" ? layoutSettings.screenAsset : layoutSettings.cameraAsset) ?? ""} onChange={e => updateLayoutSettings(role==="screen" ? {screenAsset:e.target.value || null} : {cameraAsset:e.target.value || null})}>
                                  <option value="">Default {role}</option>
                                  {available.map(a => <option key={a.id} value={a.id}>{a.original_filename || a.filename}</option>)}
                                </select>
                              </label>;
                            })}
                            <SlideGallery key={block.id} slides={slides} count={availableSlideCount} index={draftSlideIndex} choose={i => chooseSlide(block,i)} />
                            {previewThumbnail && draftSlideIndex != null && <img src={previewThumbnail} className="max-h-28 w-full rounded object-contain" alt={`Slide ${draftSlideIndex + 1} preview`} />}
                            <p className="text-xs text-gray-200">{layoutDirty ? "Draft" : "Current"} · {draftSlideIndex == null ? "Lecturer only" : `Slide ${draftSlideIndex + 1}`}</p>
                            {block.candidate_slide_index != null && block.candidate_slide_index !== draftSlideIndex && (
                              <button type="button" className="py-2 text-xs text-accent underline" disabled={layoutSaving} onClick={() => {
                                chooseSlide(block, block.candidate_slide_index ?? null);
                              }}>Preview suggested slide {block.candidate_slide_index + 1}</button>
                            )}

                            {block.reason && <p className="text-xs leading-5 text-gray-300">{block.reason}</p>}
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-gray-200">Visual styling</span>
                              <span className={`text-[10px] ${layoutDirty ? "text-amber-300" : "text-emerald-300"}`}>
                                {layoutDirty ? "Unsaved changes" : "Saved"}
                              </span>
                            </div>
                            <ChoiceGrid
                              value={layoutSettings.cameraCorner}
                              onChange={(value) => updateLayoutSettings({ cameraCorner: value as CameraCorner })}
                              disabled={!cameraEnabled}
                              options={[
                                { value: "top_left", label: "Top left", detail: "Upper-left inset" },
                                { value: "top_right", label: "Top right", detail: "Upper-right inset" },
                                { value: "bottom_left", label: "Bottom left", detail: "Lower-left inset" },
                                { value: "bottom_right", label: "Bottom right", detail: "Lower-right inset" },
                              ]}
                            />
                            <ChoiceGrid
                              value={layoutSettings.cameraShape}
                              onChange={(value) => updateLayoutSettings({ cameraShape: value as CameraShape })}
                              disabled={!cameraEnabled}
                              options={[
                                { value: "rectangle", label: "Rectangle", detail: "Maximum image area" },
                                { value: "rounded_rectangle", label: "Rounded", detail: "Soft inset" },
                                { value: "circle", label: "Circle", detail: "Headshot crop" },
                              ]}
                            />
                            <ChoiceGrid
                              value={layoutSettings.cameraSize}
                              onChange={(value) => updateLayoutSettings({ cameraSize: value as CameraSize })}
                              disabled={!cameraEnabled}
                              options={[
                                { value: "small", label: "Small", detail: "20% frame" },
                                { value: "medium", label: "Medium", detail: "26% frame" },
                                { value: "large", label: "Large", detail: "34% frame" },
                              ]}
                            />
                            <SliderControl
                              label="Inset margin"
                              value={layoutSettings.cameraMarginPercent}
                              min={2}
                              max={8}
                              step={1}
                              suffix="%"
                              disabled={!cameraEnabled}
                              onChange={(value) => updateLayoutSettings({ cameraMarginPercent: value })}
                            />
                            <ChoiceGrid
                              value={layoutSettings.transitionPreset}
                              onChange={(value) => updateLayoutSettings({ transitionPreset: value })}
                              options={[
                                { value: "crossfade", label: "Crossfade", detail: "Dissolve from previous block" },
                                { value: "fade", label: "Fade", detail: "Gentle scene change" },
                                { value: "wipe_left", label: "Wipe", detail: "Slide-led topic shift" },
                                { value: "cut", label: "Cut", detail: "Instant switch" },
                              ]}
                            />
                            <SliderControl
                              label="Transition duration"
                              value={layoutSettings.transitionDurationSeconds}
                              min={0}
                              max={1}
                              step={0.05}
                              suffix="s"
                              onChange={(value) => updateLayoutSettings({ transitionDurationSeconds: value })}
                            />
                          </div>
                        )}
                      </div>
                    ))}
                    {filteredEditorialBlocks.length === 0 && (
                      <p className="rounded-md border border-dashed border-surface-border px-3 py-4 text-center text-xs text-gray-500">
                        No teaching blocks match this filter.
                      </p>
                    )}
                  </fieldset>
                </div>
              </WorkflowCard>
            )}

          </PanelStack>
        )}

        {activeStep === "polish" && (
          <PanelStack>
            <ToggleRow
              label="Selective captions"
              detail="Control where captions appear and how they export."
              checked={captionPolicy.enabled}
              icon={<Captions className="h-4 w-4 text-sky-300" />}
              onChange={(checked) => updateCaptionPolicyDraft({
                enabled: checked,
                appearance: checked ? captionPolicy.appearance === "off" ? "always" : captionPolicy.appearance : "off",
                export_behavior: checked ? captionPolicy.export_behavior === "none" ? "sidecar" : captionPolicy.export_behavior : "none",
              })}
            />
            <WorkflowCard title="Caption Timing" icon={<TextSelect className="h-4 w-4 text-sky-300" />}>
              <ChoiceGrid
                value={captionPolicy.appearance}
                onChange={(value) => updateCaptionPolicyDraft({ appearance: value as CaptionAppearance, enabled: value !== "off" })}
                options={[
                  { value: "always", label: "Full edit", detail: "Caption every kept range" },
                  { value: "highlight_segments", label: "Highlights", detail: "Only highlighted segments" },
                  { value: "section_starts", label: "Section starts", detail: "First seconds per topic" },
                  { value: "off", label: "Off", detail: "No caption output" },
                ]}
              />
              {captionPolicy.appearance === "section_starts" && (
                <div className="mt-3">
                  <SliderControl
                    label="Section caption window"
                    value={captionPolicy.section_intro_seconds}
                    min={2}
                    max={12}
                    step={1}
                    suffix="s"
                    onChange={(value) => updateCaptionPolicyDraft({ section_intro_seconds: value })}
                  />
                </div>
              )}
            </WorkflowCard>
            <WorkflowCard title="Placement" icon={<Captions className="h-4 w-4 text-green-300" />}>
              <ChoiceGrid
                value={captionPolicy.placement}
                onChange={(value) => updateCaptionPolicyDraft({ placement: value as CaptionPlacement })}
                disabled={!captionPolicy.enabled}
                options={[
                  { value: "bottom_center", label: "Bottom", detail: "Standard subtitle position" },
                  { value: "top_center", label: "Top", detail: "Keeps slide footer clear" },
                  { value: "bottom_left", label: "Lower left", detail: "Avoids lower-right camera" },
                  { value: "bottom_right", label: "Lower right", detail: "Avoids lower-left camera" },
                ]}
              />
            </WorkflowCard>
            <WorkflowCard title="Export Behavior" icon={<Download className="h-4 w-4 text-yellow-300" />}>
              <ChoiceGrid
                value={captionPolicy.export_behavior}
                onChange={(value) => updateCaptionPolicyDraft({ export_behavior: value as CaptionExportBehavior, enabled: value !== "none" })}
                options={[
                  { value: "sidecar", label: "Sidecar", detail: "SRT and VTT files" },
                  { value: "burn_in", label: "Burn in", detail: "Captions in MP4" },
                  { value: "sidecar_and_burn_in", label: "Both", detail: "Files and hard captions" },
                  { value: "none", label: "None", detail: "No caption artifacts" },
                ]}
              />
              <p className="mt-2 text-xs leading-5 text-gray-300">
                Captions appear in preview while editing Polish. Sidecars are separate SRT and VTT files. Burned-in captions are permanently visible in the exported MP4.
              </p>
            </WorkflowCard>
            <WorkflowCard title="Caption Style" icon={<Palette className="h-4 w-4 text-pink-300" />}>
              <div className="space-y-3">
                <label className="flex items-center justify-between text-sm text-gray-200">Caption color
                  <input type="color" value={captionPolicy.style.primary_color} disabled={!captionPolicy.enabled} onChange={e => updateCaptionPolicyDraft({style:{primary_color:e.target.value}})} />
                </label>
                <SliderControl
                  label="Font size"
                  value={captionPolicy.style.font_size}
                  min={16}
                  max={40}
                  step={2}
                  suffix="px"
                  disabled={!captionPolicy.enabled}
                  onChange={(value) => updateCaptionPolicyDraft({ style: { font_size: value } })}
                />
                <ChoiceGrid
                  value={captionPolicy.style.background}
                  onChange={(value) => updateCaptionPolicyDraft({ style: { background: value as "transparent" | "box" } })}
                  disabled={!captionPolicy.enabled}
                  options={[
                    { value: "transparent", label: "Outline", detail: "Clean subtitle edge" },
                    { value: "box", label: "Box", detail: "Maximum readability" },
                  ]}
                />
              </div>
            </WorkflowCard>
            <button
              type="button"
              onClick={handleSaveCaptionPolicy}
              disabled={captionSaving}
              className="flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {captionSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
              Save Caption Policy
            </button>
            {captionMessage && <p className="text-xs leading-5 text-gray-400">{captionMessage}</p>}
            <WorkflowCard title="Annotations & Callouts" icon={<MessageSquare className="h-4 w-4 text-sky-300" />}>
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="text-xs text-gray-400">{annotations.length} timeline items</div>
                  <button
                    type="button"
                    onClick={handleAddAnnotation}
                    className="flex items-center gap-1.5 rounded-md bg-surface-raised px-2.5 py-1.5 text-xs font-semibold text-gray-200 transition-colors hover:bg-surface-border"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add
                  </button>
                </div>

                {annotations.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {annotations.map((annotation) => (
                      <button
                        key={annotation.id}
                        type="button"
                        onClick={() => {
                          onSelectedAnnotationChange(annotation.id);
                          onSelectedEducationalOverlayChange(null);
                        }}
                        className={`rounded px-2 py-1 text-[11px] font-semibold transition-colors ${
                          selectedAnnotation?.id === annotation.id
                            ? "bg-accent text-white"
                            : "bg-surface-raised text-gray-400 hover:text-gray-200"
                        }`}
                      >
                        {formatDuration(annotation.start_time)}
                      </button>
                    ))}
                  </div>
                )}

                {selectedAnnotation ? (
                  <div className="space-y-3 rounded-md border border-surface-border bg-surface-raised p-3">
                    <div className="flex items-center justify-between gap-3">
                      <OptionGroup
                        value={selectedAnnotation.annotation_type}
                        onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, {
                          annotation_type: value as AnnotationType,
                          pointer: { enabled: value === "callout" },
                        })}
                        options={[
                          { value: "callout", label: "Callout", icon: Crosshair },
                          { value: "label", label: "Label", icon: MessageSquare },
                        ]}
                      />
                      <button type="button" className="py-2 text-xs underline" onClick={() => onSeekToTime(selectedAnnotation.start_time)}>Preview annotation</button>
                      <button
                        type="button"
                        onClick={() => handleDeleteAnnotation(selectedAnnotation.id)}
                        className="rounded-md p-2 text-gray-500 transition-colors hover:bg-red-500/10 hover:text-red-300"
                        aria-label="Delete annotation"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>

                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-gray-400">Text</span>
                      <input
                        value={selectedAnnotation.text}
                        onChange={(event) => handleUpdateAnnotationDraft(selectedAnnotation.id, { text: event.target.value })}
                        className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-100 outline-none focus:border-accent"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label="Start"
                        value={selectedAnnotation.start_time}
                        min={0}
                        step={0.5}
                        suffix="s"
                        onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, {
                          start_time: value,
                          end_time: Math.max(value + 0.5, selectedAnnotation.end_time),
                        })}
                      />
                      <NumberField
                        label="End"
                        value={selectedAnnotation.end_time}
                        min={selectedAnnotation.start_time + 0.5}
                        step={0.5}
                        suffix="s"
                        onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, { end_time: value })}
                      />
                    </div>

                    <ChoiceGrid
                      value={selectedAnnotation.position}
                      onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, annotationPositionPatch(value as AnnotationPosition))}
                      options={[
                        { value: "top_left", label: "Top left", detail: "Upper slide note" },
                        { value: "top_right", label: "Top right", detail: "Default callout" },
                        { value: "middle_left", label: "Mid left", detail: "Side emphasis" },
                        { value: "middle_right", label: "Mid right", detail: "Side emphasis" },
                        { value: "bottom_left", label: "Low left", detail: "Lower note" },
                        { value: "bottom_right", label: "Low right", detail: "Lower note" },
                      ]}
                    />

                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label="X"
                        value={selectedAnnotation.x_percent}
                        min={2}
                        max={98}
                        step={1}
                        suffix="%"
                        onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, { x_percent: value })}
                      />
                      <NumberField
                        label="Y"
                        value={selectedAnnotation.y_percent}
                        min={2}
                        max={98}
                        step={1}
                        suffix="%"
                        onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, { y_percent: value })}
                      />
                    </div>

                    <ChoiceGrid
                      value={selectedAnnotation.pointer.direction}
                      onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, { pointer: { direction: value } })}
                      disabled={!selectedAnnotation.pointer.enabled}
                      options={[
                        { value: "left", label: "Left", detail: "Points left" },
                        { value: "right", label: "Right", detail: "Points right" },
                        { value: "up", label: "Up", detail: "Points up" },
                        { value: "down", label: "Down", detail: "Points down" },
                      ]}
                    />

                    <ChoiceGrid
                      value={selectedAnnotation.animation.preset}
                      onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, annotationAnimationPatch(value as AnimationPreset))}
                      options={[
                        { value: "pop", label: "Pop", detail: "Quick emphasis" },
                        { value: "fade", label: "Fade", detail: "Subtle reveal" },
                        { value: "slide_left", label: "Slide", detail: "Moves into view" },
                        { value: "none", label: "None", detail: "Static overlay" },
                      ]}
                    />
                    <SliderControl
                      label="Animation duration"
                      value={selectedAnnotation.animation.duration_seconds}
                      min={0}
                      max={1}
                      step={0.05}
                      suffix="s"
                      onChange={(value) => handleUpdateAnnotationDraft(selectedAnnotation.id, { animation: { duration_seconds: value } })}
                      disabled={selectedAnnotation.animation.preset === "none"}
                    />
                  </div>
                ) : (
                  <EmptyState title="No callouts yet" detail="Add one at the current playhead time." />
                )}

                <button
                  type="button"
                  onClick={handleSaveAnnotations}
                  disabled={annotationSaving}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {annotationSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  Save Callouts
                </button>
                {annotationMessage && <p className="text-xs leading-5 text-gray-400">{annotationMessage}</p>}
              </div>
            </WorkflowCard>
            <WorkflowCard title="Educational Labels & Cards" icon={<ListChecks className="h-4 w-4 text-amber-300" />}>
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={handleGenerateEducationalOverlays}
                    className="flex items-center justify-center gap-2 rounded-md bg-surface-raised px-3 py-2 text-xs font-semibold text-gray-200 transition-colors hover:bg-surface-border"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    From chapters
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddEducationalOverlay("intro_card")}
                    className="flex items-center justify-center gap-2 rounded-md bg-surface-raised px-3 py-2 text-xs font-semibold text-gray-200 transition-colors hover:bg-surface-border"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Intro card
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { value: "section_title_card", label: "Section" },
                    { value: "chapter_label", label: "Chapter" },
                    { value: "step_label", label: "Step" },
                  ].map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      onClick={() => handleAddEducationalOverlay(item.value as EducationalOverlayType)}
                      className="rounded-md bg-surface-raised px-2 py-2 text-xs font-semibold text-gray-300 transition-colors hover:bg-surface-border"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {educationalOverlays.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {educationalOverlays.map((overlay) => (
                      <button
                        key={overlay.id}
                        type="button"
                        onClick={() => {
                          onSelectedEducationalOverlayChange(overlay.id);
                          onSelectedAnnotationChange(null);
                        }}
                        className={`rounded px-2 py-1 text-[11px] font-semibold transition-colors ${
                          selectedEducationalOverlay?.id === overlay.id
                            ? "bg-amber-400 text-gray-950"
                            : "bg-surface-raised text-gray-400 hover:text-gray-200"
                        }`}
                      >
                        {formatDuration(overlay.start_time)}
                      </button>
                    ))}
                  </div>
                )}

                {selectedEducationalOverlay ? (
                  <div className="space-y-3 rounded-md border border-surface-border bg-surface-raised p-3">
                    <div className="flex items-center justify-between gap-3">
                      <ChoiceGrid
                        value={selectedEducationalOverlay.overlay_type}
                        onChange={(value) => handleUpdateEducationalOverlayDraft(
                          selectedEducationalOverlay.id,
                          educationalOverlayTypePatch(value as EducationalOverlayType),
                        )}
                        options={[
                          { value: "intro_card", label: "Intro", detail: "Opening title" },
                          { value: "section_title_card", label: "Section", detail: "Topic card" },
                          { value: "chapter_label", label: "Chapter", detail: "Corner marker" },
                          { value: "step_label", label: "Step", detail: "Procedure badge" },
                        ]}
                      />
                      <button type="button" className="py-2 text-xs underline" onClick={() => onSeekToTime(selectedEducationalOverlay.start_time)}>Preview overlay</button>
                      <button
                        type="button"
                        onClick={() => handleDeleteEducationalOverlay(selectedEducationalOverlay.id)}
                        className="rounded-md p-2 text-gray-500 transition-colors hover:bg-red-500/10 hover:text-red-300"
                        aria-label="Delete educational overlay"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>

                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-gray-400">Title</span>
                      <input
                        value={selectedEducationalOverlay.title}
                        onChange={(event) => handleUpdateEducationalOverlayDraft(selectedEducationalOverlay.id, { title: event.target.value })}
                        className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-100 outline-none focus:border-accent"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-gray-400">Subtitle</span>
                      <input
                        value={selectedEducationalOverlay.subtitle}
                        onChange={(event) => handleUpdateEducationalOverlayDraft(selectedEducationalOverlay.id, { subtitle: event.target.value })}
                        className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-100 outline-none focus:border-accent"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label="Start"
                        value={selectedEducationalOverlay.start_time}
                        min={0}
                        step={0.5}
                        suffix="s"
                        onChange={(value) => handleUpdateEducationalOverlayDraft(selectedEducationalOverlay.id, {
                          start_time: value,
                          end_time: Math.max(value + 0.5, selectedEducationalOverlay.end_time),
                        })}
                      />
                      <NumberField
                        label="End"
                        value={selectedEducationalOverlay.end_time}
                        min={selectedEducationalOverlay.start_time + 0.5}
                        step={0.5}
                        suffix="s"
                        onChange={(value) => handleUpdateEducationalOverlayDraft(selectedEducationalOverlay.id, { end_time: value })}
                      />
                    </div>

                    <ChoiceGrid
                      value={selectedEducationalOverlay.position}
                      onChange={(value) => handleUpdateEducationalOverlayDraft(
                        selectedEducationalOverlay.id,
                        educationalOverlayPositionPatch(value as EducationalOverlayPosition),
                      )}
                      options={[
                        { value: "center", label: "Center", detail: "Title card" },
                        { value: "top_left", label: "Top left", detail: "Badge" },
                        { value: "top_center", label: "Top", detail: "Header" },
                        { value: "top_right", label: "Top right", detail: "Badge" },
                        { value: "bottom_left", label: "Low left", detail: "Footer" },
                        { value: "bottom_right", label: "Low right", detail: "Footer" },
                      ]}
                    />

                    <div className="grid grid-cols-2 gap-2">
                      <NumberField
                        label="Step"
                        value={selectedEducationalOverlay.step_number ?? 1}
                        min={1}
                        step={1}
                        suffix=""
                        onChange={(value) => handleUpdateEducationalOverlayDraft(selectedEducationalOverlay.id, { step_number: Math.max(1, Math.round(value)) })}
                      />
                      <SliderControl
                        label="Text size"
                        value={selectedEducationalOverlay.style.font_size}
                        min={18}
                        max={56}
                        step={2}
                        suffix="px"
                        onChange={(value) => handleUpdateEducationalOverlayDraft(selectedEducationalOverlay.id, { style: { font_size: value } })}
                      />
                    </div>

                    <ChoiceGrid
                      value={selectedEducationalOverlay.animation.preset}
                      onChange={(value) => handleUpdateEducationalOverlayDraft(
                        selectedEducationalOverlay.id,
                        educationalOverlayAnimationPatch(value as AnimationPreset, selectedEducationalOverlay.overlay_type),
                      )}
                      options={[
                        { value: "fade", label: "Fade", detail: "Section start" },
                        { value: "slide_up", label: "Slide", detail: "Title motion" },
                        { value: "zoom", label: "Zoom", detail: "Card emphasis" },
                        { value: "none", label: "None", detail: "Static label" },
                      ]}
                    />
                    <SliderControl
                      label="Animation duration"
                      value={selectedEducationalOverlay.animation.duration_seconds}
                      min={0}
                      max={1.25}
                      step={0.05}
                      suffix="s"
                      onChange={(value) => handleUpdateEducationalOverlayDraft(selectedEducationalOverlay.id, { animation: { duration_seconds: value } })}
                      disabled={selectedEducationalOverlay.animation.preset === "none"}
                    />
                  </div>
                ) : (
                  <EmptyState title="No educational overlays yet" detail="Generate labels from chapters or add one at the current playhead." />
                )}

                <button
                  type="button"
                  onClick={handleSaveEducationalOverlays}
                  disabled={educationalOverlaySaving}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {educationalOverlaySaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  Save Educational Overlays
                </button>
                {educationalOverlayMessage && <p className="text-xs leading-5 text-gray-400">{educationalOverlayMessage}</p>}
              </div>
            </WorkflowCard>
            <WorkflowCard title="End Card / CTA" icon={<ExternalLink className="h-4 w-4 text-cyan-300" />}>
              <div className="space-y-3">
                <ChoiceGrid
                  value={selectedEndCard?.card_type ?? "lecture_summary"}
                  onChange={(value) => {
                    if (selectedEndCard) {
                      handleUpdateEndCardDraft(selectedEndCard.id, endCardTypePatch(value as EndCardType));
                    } else {
                      handleCreateEndCard(value as EndCardType);
                    }
                  }}
                  options={[
                    { value: "lecture_summary", label: "Summary", detail: "Key takeaways" },
                    { value: "next_topic", label: "Next topic", detail: "Preview lesson" },
                    { value: "course_link", label: "Course link", detail: "Resource CTA" },
                    { value: "custom_message", label: "Custom", detail: "Closing note" },
                  ]}
                />

                {!selectedEndCard ? (
                  <button
                    type="button"
                    onClick={() => handleCreateEndCard("lecture_summary")}
                    className="flex w-full items-center justify-center gap-2 rounded-md bg-surface-raised px-3 py-2 text-sm font-semibold text-gray-200 transition-colors hover:bg-surface-border"
                  >
                    <Plus className="h-4 w-4" />
                    Add End Card
                  </button>
                ) : (
                  <div className="space-y-3 rounded-md border border-surface-border bg-surface-raised p-3">
                    <div className="flex items-center justify-between gap-3">
                      <ToggleRow
                        label="Append to export"
                        detail="Adds a silent CTA card after the edited lecture."
                        checked={selectedEndCard.enabled}
                        icon={<ExternalLink className="h-4 w-4 text-cyan-300" />}
                        onChange={(checked) => handleUpdateEndCardDraft(selectedEndCard.id, { enabled: checked })}
                      />
                      <button type="button" className="py-2 text-xs underline" onClick={() => onSeekToTime(original)}>Preview end card</button>
                      <button
                        type="button"
                        onClick={() => handleDeleteEndCard(selectedEndCard.id)}
                        className="rounded-md p-2 text-gray-500 transition-colors hover:bg-red-500/10 hover:text-red-300"
                        aria-label="Delete end card"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>

                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-gray-400">Title</span>
                      <input
                        value={selectedEndCard.title}
                        onChange={(event) => handleUpdateEndCardDraft(selectedEndCard.id, { title: event.target.value })}
                        className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-100 outline-none focus:border-accent"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-gray-400">Message</span>
                      <textarea
                        value={selectedEndCard.message}
                        onChange={(event) => handleUpdateEndCardDraft(selectedEndCard.id, { message: event.target.value })}
                        rows={3}
                        className="w-full resize-none rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm leading-5 text-gray-100 outline-none focus:border-accent"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-gray-400">Summary points</span>
                      <textarea
                        value={selectedEndCard.summary_points.join("\n")}
                        onChange={(event) => handleUpdateEndCardDraft(selectedEndCard.id, {
                          summary_points: event.target.value.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 5),
                        })}
                        rows={3}
                        className="w-full resize-none rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm leading-5 text-gray-100 outline-none focus:border-accent"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block">
                        <span className="mb-1 block text-xs font-medium text-gray-400">Next topic</span>
                        <input
                          value={selectedEndCard.next_topic}
                          onChange={(event) => handleUpdateEndCardDraft(selectedEndCard.id, { next_topic: event.target.value })}
                          className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-100 outline-none focus:border-accent"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-xs font-medium text-gray-400">Button text</span>
                        <input
                          value={selectedEndCard.button_text}
                          onChange={(event) => handleUpdateEndCardDraft(selectedEndCard.id, { button_text: event.target.value })}
                          className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-100 outline-none focus:border-accent"
                        />
                      </label>
                    </div>
                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-gray-400">Course link</span>
                      <input
                        value={selectedEndCard.course_url}
                        onChange={(event) => handleUpdateEndCardDraft(selectedEndCard.id, { course_url: event.target.value })}
                        className="w-full rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-100 outline-none focus:border-accent"
                      />
                    </label>

                    <div className="grid grid-cols-2 gap-2">
                      <SliderControl
                        label="Duration"
                        value={selectedEndCard.duration_seconds}
                        min={2}
                        max={15}
                        step={0.5}
                        suffix="s"
                        onChange={(value) => handleUpdateEndCardDraft(selectedEndCard.id, { duration_seconds: value })}
                      />
                      <SliderControl
                        label="Title size"
                        value={selectedEndCard.style.font_size}
                        min={28}
                        max={60}
                        step={2}
                        suffix="px"
                        onChange={(value) => handleUpdateEndCardDraft(selectedEndCard.id, { style: { font_size: value } })}
                      />
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleSaveEndCards}
                  disabled={endCardSaving}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {endCardSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  Save End Card
                </button>
                {endCardMessage && <p className="text-xs leading-5 text-gray-400">{endCardMessage}</p>}
              </div>
            </WorkflowCard>
          </PanelStack>
        )}

        {activeStep === "export" && (
          <PanelStack>
            <OriginalTranscriptDownloads cache={downloadCache} key={`${videoId}:${transcriptId ?? ""}`} videoId={videoId} transcriptId={transcriptId} />
            <MetricGrid>
              <Metric label="Original" value={formatDuration(original)} />
              <Metric label="Estimated" value={formatDuration(estimated)} tone="good" />
              <Metric label="Saved" value={formatDuration(saved)} tone="warn" />
            </MetricGrid>
            <WorkflowCard title="Export Preset" icon={<Download className="h-4 w-4 text-green-300" />}>
              <div className="space-y-4">
                {exportPresetCatalog ? (
                  exportPresetCatalog.groups.map((group) => (
                    <div key={group.id} className="space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-gray-400">{group.label}</h4>
                        <span className="text-[11px] text-gray-500">{group.presets.length} presets</span>
                      </div>
                      <div className="grid gap-2">
                        {group.presets.map((preset) => (
                          <ExportPresetButton
                            key={preset.id}
                            preset={preset}
                            selected={preset.id === selectedExportPresetId}
                            onSelect={() => {
                              setSelectedExportPresetId(preset.id);
                              setExportPresetMessage(null);
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  ))
                ) : exportPresetMessage ? null : (
                  <div className="flex items-center gap-2 rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-sm text-gray-300">
                    <Loader2 className="h-4 w-4 animate-spin text-accent" />
                    Loading presets
                  </div>
                )}
                {selectedExportPreset && (
                  <div className="rounded-md border border-green-500/30 bg-green-500/10 px-3 py-2 text-xs leading-5 text-green-100">
                    Selected: {selectedExportPreset.label} - {exportPresetSummary(selectedExportPreset)}
                  </div>
                )}
                {exportPresetMessage && <p role="alert" className="text-xs leading-5 text-yellow-200">{exportPresetMessage} <button type="button" className="underline" onClick={() => {setExportPresetMessage(null);setPresetAttempt(value => value+1);}}>Retry presets</button></p>}
                {readinessLoading ? (
                  <div className="flex items-center gap-2 rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-xs text-gray-400" role="status">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                    Checking export prerequisites…
                  </div>
                ) : readiness && (readiness.blockers.length > 0 || readiness.warnings.length > 0) ? (
                  <div className={`rounded-md border px-3 py-2 text-xs leading-5 ${
                    readiness.blockers.length > 0
                      ? "border-red-500/30 bg-red-500/10 text-red-100"
                      : "border-yellow-500/30 bg-yellow-500/10 text-yellow-100"
                  }`} role="status" aria-live="polite">
                    <div className="flex items-center gap-2 font-semibold">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {readiness.blockers.length > 0 ? "Export is blocked until prerequisites are fixed" : "Export has review warnings"}
                    </div>
                    <ul className="mt-1 space-y-0.5 pl-5">
                      {[...readiness.blockers, ...readiness.warnings].slice(0, 3).map(issue => (
                        <li key={`${issue.code}-${issue.message}`}>
                          {issue.message}{issue.remediation ? ` ${issue.remediation}` : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </WorkflowCard>
            {(renderActive || renderFailed || renderCancelled) && (
              <RenderProgressCard
                status={renderStatus}
                onCancel={onCancelRender}
                cancelling={renderCancelling}
              />
            )}
            {!renderActive && selectedExportPreset && <div className="space-y-2 rounded-md border border-surface-border p-3 text-xs leading-5">
              <p role="status" className={space?.ready ? "text-gray-200" : "text-amber-200"}>
                {space ? (space.ready ? "Storage ready" : "Free more space before export") : spaceError || (invalidRange ? "Waiting for a valid range" : "Checking storage...")}
              </p>
              {space && <p>Free {gib(space.free_bytes)} / temporary {gib(space.temporary_bytes)} / output {gib(space.output_bytes)} / reserve {gib(space.reserve_bytes)}</p>}
              <button className="underline" type="button" onClick={() => setSpaceAttempt(v => v+1)}>Check storage again</button>
              {rangeSupported && <label className="flex items-center gap-2"><input type="checkbox" checked={sample} onChange={e => { setSample(e.target.checked); setEnd(String(Math.min(estimated, 30))); }} />Test a selected range (MP4)</label>}
              {range && <div>
                <p>Edited output timeline in seconds, up to {estimated.toFixed(2)}s</p>
                <div className="grid grid-cols-2 gap-2">
                  <label>Start<input type="number" className="w-full rounded bg-surface-overlay p-2" min="0" step="0.1" value={start} onChange={e => setStart(e.target.value)} /></label>
                  <label>End<input type="number" className="w-full rounded bg-surface-overlay p-2" min="0" step="0.1" value={end} onChange={e => setEnd(e.target.value)} /></label>
                </div>
                {invalidRange && <p role="alert" className="text-amber-200">Choose at least 0.1 seconds within the edited duration.</p>}
              </div>}
            </div>}
            {rangeComplete && <DownloadLink href={api.rangeDownloadUrl(videoId)} label="Download test range (MP4)" primary />}
            {!plan?.is_approved || rangeComplete ? (
              <button
                type="button"
                onClick={() => onApprove(selectedExportPreset?.id ?? selectedExportPresetId, range)}
                disabled={approving || !plan || exportBlocked}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-3 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                {approving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                {approving ? "Rendering..." : range ? "Render test range" : `Approve & Render ${selectedExportPreset?.label ?? "Video"}`}
              </button>
            ) : renderComplete ? (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => onApprove(selectedExportPreset?.id ?? selectedExportPresetId, range)}
                  disabled={approving || !plan || exportBlocked}
                  className="flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-3 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {approving ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                  {approving ? "Starting export..." : range ? "Render test range" : `Export Again ${selectedExportPreset?.label ?? "Video"}`}
                </button>
                <DownloadLink
                  href={api.getVideoDownloadUrl(videoId)}
                  label={(exportPresets.find(preset => preset.id === renderJob?.preset_id) ?? selectedExportPreset)?.audio_only ? "Lecture Audio (M4A)" : "Edited Video (MP4)"}
                  primary
                />
                <DownloadLink href={api.getSubtitleDownloadUrl(videoId)} label="Subtitles (SRT)" />
                <DownloadLink href={api.getSubtitleVttUrl(videoId)} label="Subtitles (VTT)" />
                <DownloadLink href={api.getChaptersDownloadUrl(videoId)} label="Chapter Markers" />
                <DownloadLink href={api.getPlanExportUrl(videoId)} label="Edit Plan (JSON)" />
                <DownloadLink href={api.getQualityReportExportUrl(videoId)} label="Quality Report (JSON)" />
                <DownloadLink href={api.getEditingEvidenceExportUrl(videoId)} label="Editing Evidence (JSON)" />
                <DownloadLink href={api.getEditingEvidenceSummaryUrl(videoId)} label="Evidence Summary (Markdown)" />
                <DownloadLink href={api.getBeforeAfterComparisonUrl(videoId)} label="Before/After Comparison" />
                <DownloadLink href={api.getTimelineDecisionsUrl(videoId)} label="Timeline Decisions (CSV)" />
                <DownloadLink href={api.getProviderModeTraceUrl(videoId)} label="Provider Mode Trace" />
                <DownloadLink href={api.getMetricsSummaryUrl(videoId)} label="Metrics Summary" />
                <DownloadLink href={api.getEditingEvidenceBundleUrl(videoId)} label="Evidence Bundle (ZIP)" />
                <button
                  type="button"
                  onClick={handleExportSectionClips}
                  disabled={sectionClipsExporting}
                  className="flex w-full items-center justify-between rounded-md border border-surface-border bg-surface-raised px-3 py-2 text-sm text-gray-200 transition-colors hover:border-accent hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="flex items-center gap-2">
                    {sectionClipsExporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Film className="h-4 w-4" />}
                    Export Subtopic Clips
                  </span>
                  <ArrowRight className="h-4 w-4" />
                </button>
                {sectionClipsMessage && <p className="text-xs leading-5 text-gray-400">{sectionClipsMessage}</p>}
                <DownloadLink href={api.getSectionClipsManifestUrl(videoId)} label="Subtopic Clip Manifest" />
              </div>
            ) : renderActive ? null : (
              <button
                type="button"
                onClick={() => onApprove(selectedExportPreset?.id ?? selectedExportPresetId, range)}
                disabled={approving || !plan || exportBlocked}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-accent px-3 py-3 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                {approving ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                {approving ? "Starting render..." : range ? "Render test range" : `Render ${selectedExportPreset?.label ?? "Video"}`}
              </button>
            )}
            {plan?.is_approved && !renderActive && !renderFailed && !renderCancelled && !renderComplete && (
              <div className="rounded-md border border-surface-border bg-surface-overlay px-3 py-2 text-xs leading-5 text-gray-300">
                Render status is unavailable. Start a new render when ready.
              </div>
            )}
          </PanelStack>
        )}
      </div>

      <div className="border-t border-surface-border p-3">
        {activeStep === "polish" && polishPending && <div className="mb-2 flex flex-wrap gap-2 text-xs text-amber-200">
          <span>{polishBusy ? "Saving..." : "Unsaved: " + Array.from(polishEdits).join(", ")}</span>
          <button type="button" className="underline" disabled={polishBusy} onClick={() => setPolishEdits(new Set())}>Discard drafts</button>
        </div>}
        {chapterDraft && <fieldset disabled={chaptersLoading} className="mb-2 text-xs">
          {chapterInvalid && <p className="text-amber-200">Enter titles and increasing times within the video.</p>}
          {chapterError && <p className="text-amber-200">{chapterError}</p>}
          <button type="button" disabled={chapterInvalid} className="mr-2 rounded bg-accent p-2 text-white disabled:opacity-50" onClick={async () => {
            const markers = chapterDraft.map((c,i) => ({...c, formatted:formatTime(c.timestamp),duration:(chapterDraft[i+1]?.timestamp ?? original)-c.timestamp,segment_index:segments.find(s=>s.start_time<=c.timestamp && s.end_time>c.timestamp)?.segment_index ?? c.segment_index}));
            if (await onRefreshChapters("save", markers)) setChapterDraft(null);
          }}>Save chapters</button>
          <button type="button" className="p-2 underline" onClick={() => setChapterDraft(null)}>Discard</button>
        </fieldset>}
        {activeStep === "layout" && <div className="mb-2 space-y-2 text-xs">
          {layoutMessage && <p role="status" className="text-amber-100">{layoutMessage}</p>}
          {layoutDirty && <p className="text-gray-200">Block {activeEditorialBlock && editorialBlocks.indexOf(activeEditorialBlock)+1} / {draftSlideIndex == null ? layoutSettings.originalScreen ? "Original screen" : "No slide" : "Slide " + (draftSlideIndex+1)} / Ctrl+S to apply</p>}
          {layoutDirty && <fieldset disabled={locked || layoutSaving} className="space-y-2">
            {selected.length > 0 && activeEditorialBlock && <button type="button" className="underline" onClick={() => {
              const source = readDraft(activeEditorialBlock);
              setDrafts(prev => ({ ...prev, ...Object.fromEntries(selected.map(id => [id,{ ...source, restore:false }])) }));
            }}>Copy block {editorialBlocks.indexOf(activeEditorialBlock)+1} layout and slide to {selected.length} selected</button>}
            <div className="flex items-center gap-2">
              <button type="button" className="flex-1 rounded bg-accent px-3 py-2 font-semibold text-white" aria-keyshortcuts="Control+S" title="Apply all drafts (Ctrl+S)" onClick={handleSaveLayoutOverride}>{layoutSaving ? "Saving..." : "Apply changes (" + Object.keys(drafts).length + ")"}</button>
              <button type="button" className="rounded bg-surface-overlay px-3 py-2" onClick={clearDrafts}>Discard all</button>
            </div>
          </fieldset>}
        </div>}
        {activeStep === "layout" && !layoutDirty && pendingBlocks > 0 && <p className="mb-2 text-xs text-amber-200">{pendingBlocks} blocks still need review. Choose a slide or confirm a lecturer-only layout to resolve each one.</p>}
        <div className="mb-3 grid grid-cols-6 gap-1">
          {GUIDED_WORKFLOW_STEPS.map((step) => (
            <button
              key={step.id}
              type="button"
              disabled={navigationLocked}
              onClick={() => onStepChange(step.id)}
              className={`h-1.5 rounded-full transition-colors ${
                activeStep === step.id || completedStepIds.has(step.id) ? "bg-accent" : "bg-surface-overlay"
              }`}
              aria-label={`Go to ${step.label}`}
            />
          ))}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onPreviousStep}
            disabled={isFirstStep || navigationLocked}
            className="flex h-9 w-9 items-center justify-center rounded-md bg-surface-overlay text-gray-300 transition-colors hover:bg-surface-border disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="Previous step"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            disabled={navigationLocked || completedStepIds.has(activeStep) || (activeStep === "export" && (!renderComplete || rangeComplete)) || (activeStep === "layout" && (pendingBlocks > 0 || !editorialBlocks.length)) || (activeStep === "sections" && (chaptersLoading || !chapters.length)) || !plan || (activeStep === "transcribe" && !segments.length)}
            onClick={() => onCompleteStep(activeStep)}
            className="flex-1 rounded-md bg-surface-overlay px-3 py-2 text-xs font-semibold text-gray-200 transition-colors hover:bg-surface-border"
          >
            {completedStepIds.has(activeStep) ? `${activeStepMeta.shortLabel} Complete` : `Mark ${activeStepMeta.shortLabel} Complete`}
          </button>
          <button
            type="button"
            onClick={onNextStep}
            disabled={isLastStep || navigationLocked}
            className="flex h-9 w-9 items-center justify-center rounded-md bg-accent text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="Next step"
          >
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}

function StepStatus({ complete }: { complete: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-semibold ${
      complete ? "bg-green-500/15 text-green-300" : "bg-surface-overlay text-gray-400"
    }`}>
      {complete ? <CheckCircle2 className="h-3 w-3" /> : <Circle className="h-3 w-3" />}
      {complete ? "Complete" : "In progress"}
    </span>
  );
}

function PanelStack({ children }: { children: ReactNode }) {
  return <div className="min-w-0 space-y-4">{children}</div>;
}

function WorkflowCard({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="workflow-card min-w-0 border-b border-surface-border pb-4">
      <h4 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
        {icon}
        {title}
      </h4>
      {children}
    </section>
  );
}

function MetricGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-[repeat(auto-fit,minmax(5rem,1fr))] gap-2">{children}</div>;
}

function Metric({ label, value, tone = "muted" }: { label: string; value: string; tone?: "muted" | "good" | "warn" | "danger" }) {
  const toneClass = {
    muted: "text-gray-100",
    good: "text-green-300",
    warn: "text-yellow-300",
    danger: "text-red-300",
  }[tone];

  return (
    <div className="min-w-0 rounded-md border border-surface-border bg-surface px-3 py-2">
      <div className={`break-words text-sm font-semibold tabular-nums ${toneClass}`}>{value}</div>
      <div className="mt-1 break-words text-xs leading-5 text-gray-400">{label}</div>
    </div>
  );
}

function MiniMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border border-surface-border bg-surface px-3 py-2">
      <div className="break-words text-sm font-semibold tabular-nums text-gray-100">{value}</div>
      <div className="mt-1 break-words text-xs leading-5 text-gray-400">{label}</div>
    </div>
  );
}

function IconStat({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-2 text-gray-400">{icon}{label}</span>
      <span className="font-semibold tabular-nums text-gray-100">{value}</span>
    </div>
  );
}

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="rounded-md border border-dashed border-surface-border bg-surface px-4 py-5 text-center">
      <p className="text-sm font-semibold text-gray-300">{title}</p>
      <p className="mt-1 text-xs leading-5 text-gray-400">{detail}</p>
    </div>
  );
}

type OptionGroupProps = {
  disabled?: boolean;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string; icon: LucideIcon }[];
};

function OptionGroup({ value, onChange, options, disabled }: OptionGroupProps) {
  return (
    <div className="grid grid-cols-2 gap-2">
      {options.map((option) => {
        const Icon = option.icon;
        const active = value === option.value;

        return (
          <button
            key={option.value}
            type="button"
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={`flex items-center gap-2 rounded-md border px-3 py-2 text-left text-xs font-semibold transition-colors ${
              active ? "border-accent bg-accent/15 text-white" : "border-surface-border bg-surface-overlay text-gray-400 hover:text-gray-200"
            }`}
          >
            <Icon className="h-4 w-4 shrink-0" />
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

type ChoiceGridProps = {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  options: { value: string; label: string; detail: string }[];
};

function ChoiceGrid({ value, disabled = false, onChange, options }: ChoiceGridProps) {
  return (
    <div className="grid grid-cols-2 gap-2">
      {options.map((option) => {
        const active = value === option.value;

        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            disabled={disabled}
            className={`min-h-[58px] rounded-md border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              active ? "border-accent bg-accent/15 text-white" : "border-surface-border bg-surface-overlay text-gray-400 hover:text-gray-200"
            }`}
          >
            <span className="block text-xs font-semibold">{option.label}</span>
            <span className="mt-1 block text-[11px] leading-4 text-gray-500">{option.detail}</span>
          </button>
        );
      })}
    </div>
  );
}

function SliderControl({
  label,
  value,
  min,
  max,
  step,
  suffix,
  disabled = false,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block rounded-md border border-surface-border bg-surface-raised px-3 py-2">
      <span className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-gray-300">
        <span>{label}</span>
        <span className="font-mono text-gray-400">{value}{suffix}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full accent-accent disabled:cursor-not-allowed disabled:opacity-45"
      />
    </label>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step,
  suffix,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max?: number;
  step: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block rounded-md border border-surface-border bg-surface-overlay px-3 py-2">
      <span className="mb-1 block text-xs font-medium text-gray-400">{label}</span>
      <div className="flex items-center gap-2">
        <input
          type="number"
          value={Number.isFinite(value) ? value : 0}
          min={min}
          max={max}
          step={step}
          onChange={(event) => onChange(Number(event.target.value))}
          className="min-w-0 flex-1 bg-transparent font-mono text-sm text-gray-100 outline-none"
        />
        <span className="text-xs text-gray-500">{suffix}</span>
      </div>
    </label>
  );
}

function ToggleRow({
  label,
  detail,
  checked,
  icon,
  onChange,
}: {
  label: string;
  detail: string;
  checked: boolean;
  icon: ReactNode;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-md border border-surface-border bg-surface-overlay p-3">
      <span className="mt-0.5">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-gray-100">{label}</span>
        <span className="mt-1 block text-xs leading-5 text-gray-500">{detail}</span>
      </span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-1 h-4 w-4 accent-accent"
      />
    </label>
  );
}

function ExportPresetButton({
  preset,
  selected,
  onSelect,
}: {
  preset: ExportPreset;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`flex min-w-0 items-start gap-3 rounded-md border px-3 py-2.5 text-left transition-colors ${
        selected
          ? "border-accent bg-accent/15 text-white"
          : "border-surface-border bg-surface-overlay text-gray-200 hover:border-gray-500"
      }`}
    >
      <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
        selected ? "border-accent bg-accent text-white" : "border-gray-600 text-transparent"
      }`}>
        <Circle className="h-2 w-2 fill-current" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="truncate text-sm font-semibold">{preset.label}</span>
          <span className="shrink-0 rounded bg-surface-raised px-1.5 py-0.5 text-[11px] uppercase text-gray-400">
            {preset.audio_only ? preset.container : preset.aspect_ratio}
          </span>
        </span>
        <span className="mt-1 block text-xs leading-5 text-gray-400">{preset.description}</span>
        <span className="mt-1 block text-[11px] text-gray-500">{exportPresetSummary(preset)}</span>
      </span>
    </button>
  );
}

function RenderProgressCard({
  status,
  onCancel,
  cancelling,
}: {
  status: ProcessingStatus | null;
  onCancel: () => void;
  cancelling: boolean;
}) {
  const job = status?.render_job ?? null;
  const progress = Math.round(job?.progress_percent ?? status?.progress_percent ?? 0);
  const active = Boolean(job && ["queued", "running", "cancel_requested"].includes(job.status));
  const failed = job?.status === "failed";
  const cancelled = job?.status === "cancelled";
  const title = job?.status === "queued" ? "Queued for export" : failed ? "Render Failed" : cancelled ? "Render Cancelled" : "Render Progress";
  const icon = failed || cancelled
    ? <AlertTriangle className="h-4 w-4 text-yellow-300" />
    : <Loader2 className="h-4 w-4 animate-spin text-accent" />;

  return (
    <WorkflowCard title={title} icon={icon}>
      <div className="space-y-3">
        <div>
          <div className="mb-1 flex items-center justify-between gap-3 text-xs">
            <span className="truncate font-semibold text-gray-200">{job?.phase_label ?? status?.current_step_label ?? "Rendering final video"}</span>
            <span className="font-semibold text-gray-300">{progress}%</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-surface-overlay">
            <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
          </div>
        </div>
        <p className="text-xs leading-5 text-gray-400">
          {job?.message ?? "Preparing render status"}
        </p>
        {job && <p className="text-xs text-gray-300">Elapsed {formatDuration(job.elapsed_seconds)}{job.details?.fallback_reason ? " / Fallback: " + String(job.details.fallback_reason) : ""}</p>}
        {(job?.error || status?.error_message) && (
          <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs leading-5 text-red-200">
            {job?.error ?? status?.error_message}
          </div>
        )}
        {active && (
          <button
            type="button"
            onClick={onCancel}
            disabled={cancelling || job?.status === "cancel_requested"}
            className="flex w-full items-center justify-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs font-semibold text-red-200 transition-colors hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {cancelling ? <Loader2 className="h-4 w-4 animate-spin" /> : <XCircle className="h-4 w-4" />}
            {job?.status === "cancel_requested" ? "Cancelling..." : "Cancel Render"}
          </button>
        )}
      </div>
    </WorkflowCard>
  );
}

const ORIGINAL_TRANSCRIPT_DOWNLOADS: { kind: string; format: TranscriptExportFormat; label: string }[] = [
  { kind: "original_transcript_txt", format: "txt", label: "Plain text (TXT)" },
  { kind: "original_transcript_timestamped_txt", format: "timestamped_txt", label: "Timestamped text (TXT)" },
  { kind: "original_transcript_json", format: "json", label: "Structured transcript (JSON)" },
  { kind: "original_transcript_segments_csv", format: "csv", label: "Transcript segments (CSV)" },
];

type TranscriptMetadata = { available: boolean; word_count?: number; language?: string; asr_provider?: string };

function OriginalTranscriptDownloads({ videoId, transcriptId, cache }: {
  videoId: string;
  transcriptId: string | null;
  cache: { current: { scope: string; catalog: TranscriptMetadata } | null };
}) {
  const [catalog, setCatalog] = useState<TranscriptMetadata | null>(() => cache.current?.scope === `${videoId}:${transcriptId ?? ""}` ? cache.current.catalog : null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<TranscriptExportFormat | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);
  const locked = useRef(false);
  const mounted = useRef(false);
  const scope = `${videoId}:${transcriptId ?? ""}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setError(null);
    setMessage(null);
    if (cache.current?.scope === scope && cache.current.catalog.available && retryVersion === 0) return;
    const refresh = async () => {
      for (let attempt = 0; active && attempt < 2; attempt++) {
        try {
          const result = await api.request<TranscriptMetadata>(`/videos/${videoId}/transcript/metadata`, {}, 15000);
          if (!active) return;
          if (result.available || cache.current?.scope !== scope) {
            cache.current = { scope, catalog: result };
            setCatalog(result);
          }
          if (!result.available) setError("No transcript reported. Refresh to check again.");
          return;
        } catch (error) {
          if (active && attempt) setError(api.friendlyErrorMessage(error));
        }
      }
    };
    void refresh();
    return () => { active = false; };
  }, [videoId, transcriptId, retryVersion, cache, scope]);

  const handleDownload = async (format: TranscriptExportFormat) => {
    if (locked.current) return;
    locked.current = true;
    const requestScope = scope;
    const native = Boolean(window.aiveDesktop);
    setDownloading(format);
    setError(null);
    setMessage(null);
    try {
      const saved = await api.downloadOriginalTranscript(videoId, format);
      if (mounted.current && currentScope.current === requestScope) {
        setMessage(!saved ? "Save cancelled." : native ? "Saved transcript." : "Transcript download started.");
      }
    } catch (error) {
      if (mounted.current && currentScope.current === requestScope) setError(format.toUpperCase() + " download failed. " + api.friendlyErrorMessage(error));
    } finally {
      locked.current = false;
      if (mounted.current && currentScope.current === requestScope) setDownloading(null);
    }
  };

  return (
    <WorkflowCard title="Original Transcript" icon={<FileText className="h-4 w-4 text-sky-300" />}>
      <p className="mb-3 text-xs leading-5 text-gray-400">
        Full transcript of the uploaded recording, including speech removed from the edit.
        Timestamps refer to the original recording. Available without rendering.
      </p>
      <div className="space-y-2" aria-busy={downloading !== null}>
        {ORIGINAL_TRANSCRIPT_DOWNLOADS.map(({ format, label }) => {

          return (
            <div key={format}>
              <button
                type="button"
                aria-label={label}
                aria-busy={downloading === format}
                onClick={() => void handleDownload(format)}
                disabled={(!catalog?.available && !transcriptId && !error) || downloading !== null}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-surface-overlay px-3 py-2 text-sm font-semibold text-gray-200 transition-colors hover:bg-surface-border disabled:cursor-not-allowed disabled:opacity-50"
              >
                {downloading === format ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Download aria-hidden="true" className="h-4 w-4" />}
                {label}
              </button>

            </div>
          );
        })}
        {catalog?.available && <p className="text-xs text-gray-300">{[catalog.asr_provider, catalog.language, catalog.word_count && catalog.word_count + " words"].filter(Boolean).join(" / ")}</p>}
        {!catalog && !error && <p role="status" aria-live="polite" className="text-xs text-gray-400">Checking transcript availability...</p>}
        {error && (
          <div role="alert" className="text-xs leading-5 text-yellow-200">
            <p>{error}</p>
            <button type="button" disabled={downloading !== null} className="mt-1 underline" onClick={() => setRetryVersion(value => value + 1)}>Refresh downloads</button>
          </div>
        )}
        {message && <p role="status" aria-live="polite" className="text-xs text-green-200">{message}</p>}
      </div>
    </WorkflowCard>
  );
}

function DownloadLink(props: { href: string; label: string; primary?: boolean }) {
  return <ResourceDownloadLink key={props.href} {...props} />;
}

function ResourceDownloadLink({ href, label, primary = false }: { href: string; label: string; primary?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const locked = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const native = Boolean(window.aiveDesktop);
  const managedDownload = native || href.startsWith("bridge:");
  const style = `flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-semibold transition-colors ${
    primary ? "bg-green-700 text-white hover:bg-green-800" : "bg-surface-overlay text-gray-200 hover:bg-surface-border"
  }`;
  const handleSave = async () => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const saved = await api.downloadEngineResource(href, href.includes("/storage/range/") ? "Aivora test range.mp4" : label);
      if (mounted.current) setMessage(!saved ? "Save cancelled." : native ? "Saved file." : "Download started.");
    } catch (error) {
      if (mounted.current) setError(api.friendlyErrorMessage(error));
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  if (!managedDownload) {
    return <a href={href} target="_blank" rel="noreferrer" className={style}><Download aria-hidden="true" className="h-4 w-4" />{label}</a>;
  }
  return (
    <div>
      <button type="button" onClick={() => void handleSave()} disabled={busy} aria-busy={busy} aria-label={label} className={`${style} w-full disabled:cursor-not-allowed disabled:opacity-50`}>
        <Download aria-hidden="true" className={`h-4 w-4 ${busy ? "animate-pulse" : ""}`} />
        {busy ? "Preparing download…" : label}
      </button>
      {message && <p role="status" aria-live="polite" className="mt-1 text-xs text-green-200">{message}</p>}
      {error && <p role="alert" className="mt-1 text-xs leading-5 text-yellow-200">{error}</p>}
    </div>
  );
}

function gib(bytes: number) { return (bytes / 1073741824).toFixed(2) + " GiB"; }

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const minutes = Math.floor(Math.round(seconds) / 60);
  const remainingSeconds = Math.round(seconds) % 60;
  return `${minutes}:${remainingSeconds.toString().padStart(2, "0")}`;
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// Agent 5 layout_mode → LayoutMode enum mapping for preview
function selectedExportPresetIdFromPlan(plan: EditPlan | null): string | null {
  const metadata = plan?.export_metadata;
  if (!metadata || typeof metadata !== "object") return null;
  const selected = metadata.selected_preset;
  if (selected && typeof selected === "object" && "id" in selected) {
    const id = String(selected.id || "").trim();
    if (id) return id;
  }
  const targetPresets = metadata.target_presets;
  if (Array.isArray(targetPresets) && targetPresets.length > 0) {
    const id = String(targetPresets[0] || "").trim();
    if (id) return id;
  }
  return null;
}

function exportPresetSummary(preset: ExportPreset): string {
  if (preset.audio_only) {
    return `${preset.container.toUpperCase()} ${preset.audio_codec.toUpperCase()} ${preset.audio_bitrate}`;
  }
  const size = preset.width && preset.height ? `${preset.width}x${preset.height}` : preset.aspect_ratio || "video";
  return `${size} ${preset.video_codec?.toUpperCase() ?? "VIDEO"} / ${preset.audio_codec.toUpperCase()}`;
}

function layoutUsesCamera(layout: LayoutMode): boolean {
  return layout === "picture_in_picture" || layout === "side_by_side" || layout === "full_camera_source";
}

export function layoutCueAtTime(cues: LayoutCue[], time: number): LayoutCue | null {
  return cues.find((cue) => {
    const start = Number.isFinite(cue.start_time) ? cue.start_time : 0;
    const end = cue.end_time ?? Number.POSITIVE_INFINITY;
    return time >= start && time < end;
  }) ?? null;
}

function createLayoutCueDraft(
  settings: LayoutPreviewSettings,
  currentTime: number,
  duration: number | null,
): LayoutCue {
  const start = Math.max(0, currentTime || 0);
  const end = duration && duration > start ? duration : null;
  return {
    id: `layout-manual-${Date.now()}`,
    kind: "layout_cue",
    schema_version: "phase7.layout.v1",
    status: "active",
    layout: settings.layout,
    start_time: start,
    end_time: end,
    timing: {
      start_time: start,
      end_time: end,
      duration_seconds: end == null ? null : Math.round((end - start) * 1000) / 1000,
      transition_in: settings.transitionPreset,
      transition_out: "cut",
      transition_duration_seconds: settings.transitionDurationSeconds,
    },
    sources: {
      screen: { role: "screen", asset_id: null, enabled: settings.layout !== "full_camera_source", track: "screen", sync_offset_seconds: 0 },
      camera: { role: "camera", asset_id: null, enabled: layoutUsesCamera(settings.layout), track: "camera", sync_offset_seconds: 0 },
      audio: { role: "audio", asset_id: null, enabled: true, track: "audio", sync_offset_seconds: 0 },
    },
    output: { aspect_ratio: settings.aspectRatio },
    camera: {
      enabled: layoutUsesCamera(settings.layout),
      shape: settings.cameraShape,
      corner: settings.cameraCorner,
      size: settings.cameraSize,
      margin_percent: settings.cameraMarginPercent,
    },
    source: "teacher_layout_override",
    reason: "Teacher-created layout cue from the guided workflow.",
  };
}

function mergeLayoutCueWithSettings(
  cue: LayoutCue,
  settings: LayoutPreviewSettings,
  currentTime: number,
  duration: number | null,
): LayoutCue {
  const start = Number.isFinite(cue.start_time) ? cue.start_time : Math.max(0, currentTime || 0);
  const end = cue.end_time ?? (duration && duration > start ? duration : null);
  return {
    ...cue,
    status: "active",
    layout: settings.layout,
    start_time: start,
    end_time: end,
    timing: {
      ...cue.timing,
      start_time: start,
      end_time: end,
      duration_seconds: end == null ? null : Math.round((end - start) * 1000) / 1000,
      transition_in: settings.transitionPreset,
      transition_out: "cut",
      transition_duration_seconds: settings.transitionDurationSeconds,
    },
    output: {
      ...cue.output,
      aspect_ratio: settings.aspectRatio,
    },
    camera: {
      ...cue.camera,
      inset_role: settings.reverseInset ? "screen" : "camera",
      enabled: layoutUsesCamera(settings.layout),
      shape: settings.cameraShape,
      corner: settings.cameraCorner,
      size: settings.cameraSize,
      margin_percent: settings.cameraMarginPercent,
    },
    sources: {
      ...cue.sources,
      screen: {
        ...cue.sources.screen,
        track: settings.originalScreen ? "screen" : "generated_slides",
        asset_id: settings.originalScreen ? settings.screenAsset ?? null : null,
        enabled: settings.layout !== "full_camera_source",
      },
      camera: {
        ...cue.sources.camera,
        asset_id: settings.cameraAsset ?? null,
        enabled: layoutUsesCamera(settings.layout),
      },
      audio: {
        ...cue.sources.audio,
        enabled: true,
      },
    },
    source: "teacher_layout_override",
    reason: "Teacher override saved from the guided workflow layout panel.",
  };
}

function layoutCueForSave(cue: LayoutCue): LayoutCueUpdate {
  return {
    ...cue,
    timing: { ...cue.timing },
    sources: {
      screen: { ...cue.sources.screen },
      camera: { ...cue.sources.camera },
      audio: { ...cue.sources.audio },
    },
    output: { ...cue.output },
    camera: { ...cue.camera },
  };
}

function captionPolicyFromPlan(plan: EditPlan | null): CaptionPolicy {
  const action = plan?.polish_actions.find((item) => {
    return typeof item === "object" && item != null && "kind" in item && item.kind === "caption_policy";
  });
  if (!action) return DEFAULT_CAPTION_POLICY;
  const policy = action as CaptionPolicy;
  return {
    ...DEFAULT_CAPTION_POLICY,
    ...policy,
    style: { ...DEFAULT_CAPTION_POLICY.style, ...(policy.style ?? {}) },
    ranges: Array.isArray(policy.ranges) ? policy.ranges : [],
  };
}

function annotationsFromPlan(plan: EditPlan | null): AnnotationAction[] {
  return (plan?.polish_actions ?? []).filter((item): item is AnnotationAction => {
    return typeof item === "object" && item != null && "kind" in item && item.kind === "annotation";
  }).map((annotation) => ({
    ...annotation,
    style: { ...DEFAULT_ANNOTATION_STYLE, ...(annotation.style ?? {}) },
    pointer: {
      enabled: annotation.pointer?.enabled ?? annotation.annotation_type === "callout",
      direction: annotation.pointer?.direction ?? "left",
    },
    animation: normalizeAnimationSettings(annotation.animation, annotation.annotation_type === "callout" ? DEFAULT_CALLOUT_ANIMATION : {
      ...DEFAULT_CALLOUT_ANIMATION,
      preset: "fade",
      direction: "none",
    }),
  }));
}

function educationalOverlaysFromPlan(plan: EditPlan | null): EducationalOverlayAction[] {
  return (plan?.polish_actions ?? []).filter((item): item is EducationalOverlayAction => {
    return typeof item === "object" && item != null && "kind" in item && item.kind === "educational_overlay";
  }).map((overlay) => ({
    ...overlay,
    subtitle: overlay.subtitle ?? "",
    style: { ...DEFAULT_EDUCATIONAL_OVERLAY_STYLE, ...(overlay.style ?? {}) },
    animation: normalizeAnimationSettings(overlay.animation, defaultEducationalOverlayAnimation(overlay.overlay_type)),
  }));
}

function endCardsFromPlan(plan: EditPlan | null): EndCardAction[] {
  return (plan?.polish_actions ?? []).filter((item): item is EndCardAction => {
    return typeof item === "object" && item != null && "kind" in item && item.kind === "end_card";
  }).map((card) => ({
    ...card,
    message: card.message ?? "",
    summary_points: Array.isArray(card.summary_points) ? card.summary_points : [],
    next_topic: card.next_topic ?? "",
    course_url: card.course_url ?? "",
    button_text: card.button_text ?? defaultEndCardButtonText(card.card_type),
    duration_seconds: normalizeEndCardDuration(card.duration_seconds),
    style: { ...DEFAULT_END_CARD_STYLE, ...(card.style ?? {}) },
    animation: normalizeAnimationSettings(card.animation, DEFAULT_TITLE_CARD_ANIMATION),
  }));
}

function createEndCardDraft(cardType: EndCardType, duration: number): EndCardAction {
  return {
    id: `end-card-${Date.now()}`,
    kind: "end_card",
    schema_version: "phase6.edit-plan.v2",
    status: "active",
    enabled: true,
    card_type: cardType,
    title: defaultEndCardTitle(cardType),
    message: defaultEndCardMessage(cardType),
    summary_points: defaultEndCardSummaryPoints(cardType),
    next_topic: cardType === "next_topic" ? "Next lesson topic" : "",
    course_url: cardType === "course_link" ? "https://example.edu/course" : "",
    button_text: defaultEndCardButtonText(cardType),
    duration_seconds: Math.min(8, Math.max(5, duration ? Math.round(duration * 0.04) : 6)),
    style: DEFAULT_END_CARD_STYLE,
    animation: DEFAULT_TITLE_CARD_ANIMATION,
    source: "teacher_polish",
    reason: "Teacher-added end card CTA.",
  };
}

function mergeEndCardDraft(card: EndCardAction, patch: EndCardActionUpdate): EndCardAction {
  const nextType = (patch.card_type ?? card.card_type) as EndCardType;
  const next = {
    ...card,
    ...patch,
    style: { ...card.style, ...(patch.style ?? {}) },
    animation: normalizeAnimationSettings({ ...card.animation, ...(patch.animation ?? {}) }, DEFAULT_TITLE_CARD_ANIMATION),
  };
  return {
    ...next,
    title: next.title || defaultEndCardTitle(nextType),
    message: next.message ?? "",
    summary_points: Array.isArray(next.summary_points) ? next.summary_points.slice(0, 5) : [],
    next_topic: next.next_topic ?? "",
    course_url: next.course_url ?? "",
    button_text: next.button_text || defaultEndCardButtonText(nextType),
    duration_seconds: normalizeEndCardDuration(next.duration_seconds),
  };
}

function endCardForSave(card: EndCardAction): EndCardActionUpdate {
  return {
    id: card.id,
    enabled: card.enabled,
    card_type: card.card_type,
    title: card.title,
    message: card.message,
    summary_points: card.summary_points,
    next_topic: card.next_topic,
    course_url: card.course_url,
    button_text: card.button_text,
    duration_seconds: card.duration_seconds,
    style: card.style,
    animation: card.animation,
    source: card.source,
    reason: card.reason,
  };
}

function endCardTypePatch(cardType: EndCardType): EndCardActionUpdate {
  return {
    card_type: cardType,
    title: defaultEndCardTitle(cardType),
    message: defaultEndCardMessage(cardType),
    button_text: defaultEndCardButtonText(cardType),
    summary_points: defaultEndCardSummaryPoints(cardType),
    next_topic: cardType === "next_topic" ? "Next lesson topic" : "",
    course_url: cardType === "course_link" ? "https://example.edu/course" : "",
  };
}

function defaultEndCardTitle(cardType: string): string {
  if (cardType === "next_topic") return "Next Topic";
  if (cardType === "course_link") return "Continue Learning";
  if (cardType === "custom_message") return "Thanks for Watching";
  return "Lecture Summary";
}

function defaultEndCardMessage(cardType: string): string {
  if (cardType === "next_topic") return "In the next lesson, we build on this concept.";
  if (cardType === "course_link") return "Open the course page for notes, exercises, and resources.";
  if (cardType === "custom_message") return "See you in the next lesson.";
  return "Review the key ideas before moving on.";
}

function defaultEndCardButtonText(cardType: string): string {
  if (cardType === "next_topic") return "Watch next";
  if (cardType === "course_link") return "Open course";
  if (cardType === "custom_message") return "Continue";
  return "Review notes";
}

function defaultEndCardSummaryPoints(cardType: string): string[] {
  return cardType === "lecture_summary" ? ["Key idea", "Worked example", "What to review"] : [];
}

function normalizeEndCardDuration(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(15, Math.max(2, Math.round(value * 2) / 2))
    : 6;
}

function createEducationalOverlayDraft(
  overlayType: EducationalOverlayType,
  currentTime: number,
  duration: number,
  ordinal: number,
): EducationalOverlayAction {
  const start = overlayType === "intro_card" ? 0 : Math.max(0, Math.round(currentTime * 2) / 2);
  const defaultDuration = overlayType === "intro_card" || overlayType === "section_title_card" ? 4.5 : 3;
  const end = Math.min(Math.max(duration, start + defaultDuration), start + defaultDuration);
  const isCard = overlayType === "intro_card" || overlayType === "section_title_card";
  return {
    id: `edu-overlay-${Date.now()}-${ordinal}`,
    kind: "educational_overlay",
    schema_version: "phase6.edit-plan.v2",
    status: "active",
    overlay_type: overlayType,
    title: defaultEducationalOverlayTitle(overlayType, ordinal),
    subtitle: overlayType === "intro_card" ? "Course lesson overview" : "",
    start_time: start,
    end_time: Math.max(start + 0.5, end),
    duration: Math.max(0.5, end - start),
    position: isCard ? "center" : "top_left",
    x_percent: isCard ? 50 : 9,
    y_percent: isCard ? 50 : 10,
    style: {
      ...DEFAULT_EDUCATIONAL_OVERLAY_STYLE,
      font_size: isCard ? 44 : 28,
      subtitle_font_size: isCard ? 24 : 18,
    },
    animation: defaultEducationalOverlayAnimation(overlayType),
    chapter_index: overlayType === "chapter_label" ? Math.max(0, ordinal - 1) : null,
    step_number: overlayType === "step_label" ? ordinal : null,
    source: "teacher_polish",
    reason: "Teacher-added educational polish overlay.",
  };
}

function createEducationalOverlaysFromChapters(chapters: Chapter[], duration: number): EducationalOverlayAction[] {
  if (!Number.isFinite(duration) || duration < 0.5) return [];
  const orderedChapters = chapters
    .map((chapter, index) => ({ chapter, index }))
    .filter(({ chapter }) => Number.isFinite(chapter.timestamp) && chapter.timestamp >= 0 && chapter.timestamp <= duration)
    .sort((left, right) => left.chapter.timestamp - right.chapter.timestamp);
  const lessonTitle = orderedChapters[0]?.chapter.label || "Lecture Overview";
  const overlays: EducationalOverlayAction[] = [];
  const boundedDraft = (type: EducationalOverlayType, start: number, boundary: number, ordinal: number) => {
    const maxDuration = type === "chapter_label" ? 3 : 4.5;
    const end = Math.min(duration, boundary, start + maxDuration);
    if (start < 0 || end - start < 0.5) return null;
    return {
      ...createEducationalOverlayDraft(type, start, duration, ordinal),
      start_time: start,
      end_time: end,
      duration: end - start,
    };
  };
  const introBoundary = orderedChapters.find(({ chapter }) => chapter.timestamp > 0)?.chapter.timestamp ?? duration;
  const intro = boundedDraft("intro_card", 0, introBoundary, 1);
  if (intro) {
    overlays.push({
      ...intro,
      id: "edu-intro-card",
      title: lessonTitle,
      subtitle: chapters.length > 1 ? `${chapters.length} chapters in this lesson` : "Key ideas and examples",
      source: "chapter_generation",
    });
  }

  orderedChapters.slice(0, 12).forEach(({ chapter, index }, sortedIndex) => {
    const start = chapter.timestamp;
    const boundary = orderedChapters[sortedIndex + 1]?.chapter.timestamp ?? duration;
    // The intro serves as the opening card for chapters beginning at zero.
    const section = start > 0 ? boundedDraft("section_title_card", start, boundary, index + 1) : null;
    if (section) {
      overlays.push({
        ...section,
        id: `edu-section-${index + 1}`,
        title: chapter.label,
        subtitle: chapter.keywords?.slice(0, 3).join(" / ") ?? "",
        chapter_index: index,
        source: "chapter_generation",
      });
    }
    const label = boundedDraft("chapter_label", start + 0.2, boundary, index + 1);
    if (label) {
      overlays.push({
        ...label,
        id: `edu-chapter-${index + 1}`,
        title: chapter.label,
        chapter_index: index,
        source: "chapter_generation",
      });
    }
  });

  return overlays;
}

function defaultEducationalOverlayTitle(overlayType: EducationalOverlayType, ordinal: number): string {
  if (overlayType === "intro_card") return "Lecture Overview";
  if (overlayType === "section_title_card") return `Section ${ordinal}`;
  if (overlayType === "step_label") return "Key step";
  return `Chapter ${ordinal}`;
}

function mergeEducationalOverlayDraft(
  overlay: EducationalOverlayAction,
  patch: EducationalOverlayActionUpdate,
): EducationalOverlayAction {
  const next = {
    ...overlay,
    ...patch,
    style: { ...overlay.style, ...(patch.style ?? {}) },
    animation: normalizeAnimationSettings(
      { ...overlay.animation, ...(patch.animation ?? {}) },
      defaultEducationalOverlayAnimation(String(patch.overlay_type ?? overlay.overlay_type)),
    ),
  };
  const start = Math.max(0, Number(next.start_time) || 0);
  const end = Math.max(start + 0.5, Number(next.end_time) || start + 4);
  return {
    ...next,
    start_time: start,
    end_time: end,
    duration: end - start,
  };
}

function educationalOverlayForSave(overlay: EducationalOverlayAction): EducationalOverlayActionUpdate {
  return {
    id: overlay.id,
    overlay_type: overlay.overlay_type,
    title: overlay.title,
    subtitle: overlay.subtitle,
    start_time: overlay.start_time,
    end_time: overlay.end_time,
    position: overlay.position,
    x_percent: overlay.x_percent,
    y_percent: overlay.y_percent,
    style: overlay.style,
    animation: overlay.animation,
    chapter_index: overlay.chapter_index,
    step_number: overlay.step_number,
    source: overlay.source,
    reason: overlay.reason,
  };
}

function educationalOverlayTypePatch(overlayType: EducationalOverlayType): EducationalOverlayActionUpdate {
  const isCard = overlayType === "intro_card" || overlayType === "section_title_card";
  const [x, y] = educationalOverlayPositionPercent(isCard ? "center" : "top_left");
  return {
    overlay_type: overlayType,
    position: isCard ? "center" : "top_left",
    x_percent: x,
    y_percent: y,
    style: {
      font_size: isCard ? 44 : 28,
      subtitle_font_size: isCard ? 24 : 18,
    },
    animation: defaultEducationalOverlayAnimation(overlayType),
  };
}

function educationalOverlayPositionPatch(position: EducationalOverlayPosition): EducationalOverlayActionUpdate {
  const [x, y] = educationalOverlayPositionPercent(position);
  return { position, x_percent: x, y_percent: y };
}

function educationalOverlayPositionPercent(position: string): [number, number] {
  return {
    center: [50, 50],
    top_left: [9, 10],
    top_center: [50, 10],
    top_right: [91, 10],
    bottom_left: [9, 87],
    bottom_center: [50, 87],
    bottom_right: [91, 87],
  }[position] as [number, number] ?? [50, 50];
}

function createAnnotationDraft(currentTime: number, duration: number): AnnotationAction {
  const start = Math.max(0, Math.round(currentTime * 2) / 2);
  const end = Math.min(Math.max(duration, start + 4), start + 4);
  return {
    id: `annotation-${Date.now()}`,
    kind: "annotation",
    schema_version: "phase6.edit-plan.v2",
    status: "active",
    annotation_type: "callout",
    text: "Key idea",
    start_time: start,
    end_time: Math.max(start + 0.5, end),
    duration: Math.max(0.5, end - start),
    position: "top_right",
    x_percent: 78,
    y_percent: 12,
    style: DEFAULT_ANNOTATION_STYLE,
    pointer: { enabled: true, direction: "left" },
    animation: DEFAULT_CALLOUT_ANIMATION,
    reason: "Teacher-added polish annotation.",
  };
}

function mergeAnnotationDraft(annotation: AnnotationAction, patch: AnnotationActionUpdate): AnnotationAction {
  const next = {
    ...annotation,
    ...patch,
    style: { ...annotation.style, ...(patch.style ?? {}) },
    pointer: { ...annotation.pointer, ...(patch.pointer ?? {}) },
    animation: normalizeAnimationSettings(
      { ...annotation.animation, ...(patch.animation ?? {}) },
      annotation.annotation_type === "callout" ? DEFAULT_CALLOUT_ANIMATION : {
        ...DEFAULT_CALLOUT_ANIMATION,
        preset: "fade",
        direction: "none",
      },
    ),
  };
  const start = Math.max(0, Number(next.start_time) || 0);
  const end = Math.max(start + 0.5, Number(next.end_time) || start + 4);
  return {
    ...next,
    start_time: start,
    end_time: end,
    duration: end - start,
  };
}

function annotationForSave(annotation: AnnotationAction): AnnotationActionUpdate {
  return {
    id: annotation.id,
    annotation_type: annotation.annotation_type,
    text: annotation.text,
    start_time: annotation.start_time,
    end_time: annotation.end_time,
    position: annotation.position,
    x_percent: annotation.x_percent,
    y_percent: annotation.y_percent,
    style: annotation.style,
    pointer: annotation.pointer,
    animation: annotation.animation,
    reason: annotation.reason,
  };
}

function annotationAnimationPatch(preset: AnimationPreset): AnnotationActionUpdate {
  return {
    animation: {
      preset,
      direction: animationDirectionForPreset(preset, "left"),
      duration_seconds: preset === "none" ? 0 : preset === "fade" ? 0.3 : 0.35,
      easing: "ease_out",
    },
  };
}

function educationalOverlayAnimationPatch(
  preset: AnimationPreset,
  overlayType: string,
): EducationalOverlayActionUpdate {
  const defaults = defaultEducationalOverlayAnimation(overlayType);
  return {
    animation: {
      preset,
      direction: animationDirectionForPreset(preset, defaults.direction),
      duration_seconds: preset === "none" ? 0 : defaults.duration_seconds,
      easing: "ease_out",
    },
  };
}

function defaultEducationalOverlayAnimation(overlayType: string): AnimationSettings {
  const isCard = overlayType === "intro_card" || overlayType === "section_title_card";
  return isCard ? DEFAULT_TITLE_CARD_ANIMATION : {
    preset: "slide_down",
    direction: "down",
    duration_seconds: 0.3,
    easing: "ease_out",
  };
}

function normalizeAnimationSettings(value: unknown, defaults: AnimationSettings): AnimationSettings {
  const source = typeof value === "object" && value != null ? value as Partial<AnimationSettings> : {};
  const preset = normalizeAnimationPreset(source.preset, defaults.preset);
  return {
    preset,
    direction: preset === "none" ? "none" : String(source.direction ?? defaults.direction),
    duration_seconds: normalizeAnimationDuration(source.duration_seconds, defaults.duration_seconds),
    easing: String(source.easing ?? defaults.easing),
  };
}

function normalizeAnimationPreset(value: unknown, fallback: AnimationSettings["preset"]): AnimationSettings["preset"] {
  if (
    value === "none" || value === "fade" || value === "pop" || value === "zoom" ||
    value === "slide_up" || value === "slide_down" || value === "slide_left" || value === "slide_right"
  ) {
    return value;
  }
  return fallback;
}

function animationDirectionForPreset(preset: AnimationPreset, fallback: string): string {
  if (preset === "slide_up") return "up";
  if (preset === "slide_down") return "down";
  if (preset === "slide_left") return "left";
  if (preset === "slide_right") return "right";
  if (preset === "none" || preset === "fade" || preset === "zoom") return "none";
  return fallback;
}

function normalizeAnimationDuration(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(2, Math.max(0, Math.round(value * 100) / 100));
}

function annotationPositionPatch(position: AnnotationPosition): AnnotationActionUpdate {
  const [x, y] = annotationPositionPercent(position);
  return { position, x_percent: x, y_percent: y };
}

function annotationPositionPercent(position: string): [number, number] {
  return {
    top_left: [10, 12],
    top_center: [50, 12],
    top_right: [78, 12],
    middle_left: [10, 50],
    middle_center: [50, 50],
    middle_right: [78, 50],
    bottom_left: [10, 82],
    bottom_center: [50, 82],
    bottom_right: [78, 82],
  }[position] as [number, number] ?? [78, 12];
}

function normalizeCameraSize(value: unknown): CameraSize {
  if (value === "small" || value === "medium" || value === "large") return value;
  return DEFAULT_LAYOUT_PREVIEW_SETTINGS.cameraSize;
}

function normalizeMarginPercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_LAYOUT_PREVIEW_SETTINGS.cameraMarginPercent;
  }
  return Math.min(8, Math.max(2, Math.round(value)));
}

function normalizeTransitionDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_LAYOUT_PREVIEW_SETTINGS.transitionDurationSeconds;
  }
  return Math.min(2, Math.max(0, Math.round(value * 100) / 100));
}
