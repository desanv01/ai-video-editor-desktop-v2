import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import {
  BookOpen,
  CheckCircle2,
  Camera,
  FileText,
  FileVideo,
  Loader2,
  Mic,
  MonitorUp,
  Play,
  Presentation,
  ScreenShare,
  Square,
  Upload,
  X,
  AlertTriangle,
} from "lucide-react";
import * as api from "../lib/api";
import { SourceSyncPanel } from "./SourceSyncPanel";
import { validateVideoFile, type IngestValidation } from "../lib/ingest";
import type {
  NativeImportProgress,
  Project,
  ProjectAsset,
  ProjectAssetUploadType,
  ProjectReadiness,
  Video,
} from "../types/api";

interface Props {
  connectionChecks?: Record<string, boolean>;
  settingsOpen?: boolean;
  onUpload: (videoId: string, filename: string) => void;
  onProjectResolved?: (project: Project) => void;
  project?: Project | null;
  existingVideo?: Video | null;
}

type UploadedVideo = {
  id: string;
  filename: string;
  projectId: string | null;
};

type MaterialItem = {
  id: string;
  filename: string;
  chunk_count: number;
};

type StructureUploadOption = {
  type: ProjectAssetUploadType;
  label: string;
  accept: string;
  icon: "slides" | "notes";
};

type RecordingState = {
  type: ProjectAssetUploadType;
  label: string;
  recorder: MediaRecorder;
  stream: MediaStream;
  mimeType: string;
  sourceStreams?: MediaStream[];
  mode?: "asset" | "primary";
};

type StudioLayoutPreset = "picture_in_picture" | "side_by_side" | "screen_only" | "camera_full";

type StudioOverlaySettings = {
  xPercent: number;
  yPercent: number;
  sizePercent: number;
};

type StudioSettings = {
  layout: StudioLayoutPreset;
  overlay: StudioOverlaySettings;
};

const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
  layout: "picture_in_picture",
  overlay: {
    xPercent: 72,
    yPercent: 7,
    sizePercent: 24,
  },
};

const structureUploadOptions: StructureUploadOption[] = [
  { type: "slides", label: "Add deck", accept: ".ppt,.pptx,.pdf", icon: "slides" },
  { type: "notes", label: "Add PDF", accept: ".pdf", icon: "notes" },
  { type: "notes", label: "Add notes", accept: ".docx,.txt,.md", icon: "notes" },
];

const studioLayoutOptions: { value: StudioLayoutPreset; label: string; detail: string }[] = [
  { value: "picture_in_picture", label: "PiP overlay", detail: "Slides or screen behind lecturer" },
  { value: "side_by_side", label: "Side by side", detail: "Screen and lecturer equal priority" },
  { value: "screen_only", label: "Screen only", detail: "Hide lecturer camera in output" },
  { value: "camera_full", label: "Camera full", detail: "Lecturer face as main program" },
];

const sourceRoles = new Set(["primary", "screen", "camera", "audio"]);
const structureRoles = new Set(["slides", "notes", "supporting_material"]);

function structureAssetLabel(asset: ProjectAsset) {
  const role = asset.structure_reference_role || asset.source_type;
  return role.replace(/_/g, " ");
}

function sourceAssetLabel(asset: ProjectAsset) {
  if (asset.role === "primary") return "Primary timeline";
  return asset.source_type.replace(/_/g, " ");
}

export function UploadPanel({ connectionChecks, settingsOpen, onUpload, onProjectResolved, project, existingVideo }: Props) {
  const [uploadingLabel, setUploadingLabel] = useState<string | null>(null);
  const [isNativeDesktopApp, setIsNativeDesktopApp] = useState(false);
  const [nativeImportProgress, setNativeImportProgress] = useState<NativeImportProgress | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [materials, setMaterials] = useState<MaterialItem[]>([]);
  const [materialUploading, setMaterialUploading] = useState(false);
  const [materialRefreshing, setMaterialRefreshing] = useState(false);
  const [materialFeedback, setMaterialFeedback] = useState<string | null>(null);
  const [materialRefreshGeneration, setMaterialRefreshGeneration] = useState(0);
  const [materialPausedSet, setMaterialPausedSet] = useState<string | null>(null);
  const materialScopeRef = useRef<object | null>(null);
  const materialMutationVersion = useRef(0);
  const materialPollingPausedRef = useRef(false);
  const materialReadQueue = useRef<Promise<void>>(Promise.resolve());
  const [projectAssets, setProjectAssets] = useState<ProjectAsset[]>([]);
  const [readiness, setReadiness] = useState<ProjectReadiness | null>(null);
  const [ingestValidation, setIngestValidation] = useState<IngestValidation | null>(null);
  const [starting, setStarting] = useState(false);
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [studioSettings, setStudioSettings] = useState<StudioSettings>(DEFAULT_STUDIO_SETTINGS);
  const [pageMode, setPageMode] = useState<PageMode>("auto");
  const [structurePageStart, setStructurePageStart] = useState("");
  const [structurePageEnd, setStructurePageEnd] = useState("");
  const [activeProject, setActiveProject] = useState<Project | null>(project ?? null);
  const [uploadedVideo, setUploadedVideo] = useState<UploadedVideo | null>(() => videoToUploaded(existingVideo));
  const recordingChunks = useRef<Blob[]>([]);
  const studioSettingsRef = useRef<StudioSettings>(DEFAULT_STUDIO_SETTINGS);
  const browserPrimaryUploadControllerRef = useRef<AbortController | null>(null);

  const projectId = activeProject?.id ?? uploadedVideo?.projectId ?? null;
  const sourceSyncScopeRef = useRef<{ projectId: string | null; active: boolean; revision: number } | null>(null);
  useLayoutEffect(() => {
    const scope = { projectId, active: true, revision: 0 };
    sourceSyncScopeRef.current = scope;
    setReadiness(null);
    setIngestValidation(null);
    setNativeImportProgress(null);
    setPageMode("auto");
    setStructurePageStart("");
    setStructurePageEnd("");
    return () => { scope.active = false; };
  }, [projectId]);
  const [checkingSource, setCheckingSource] = useState(false);
  const [checkError, setCheckError] = useState("");
  const recheckSource = async () => {
    const scope = sourceSyncScopeRef.current;
    if (!scope?.active || !projectId || checkingSource) return;
    const revision = ++scope.revision;
    setCheckingSource(true);
    setCheckError("");
    try {
      const result = await api.getProjectReadiness(projectId);
      if (scope.active && scope === sourceSyncScopeRef.current && revision === scope.revision) {
        setReadiness(result);
        if (result.source.valid) setIngestValidation(null);
      }
    } catch (e) {
      if (scope.active && scope === sourceSyncScopeRef.current && revision === scope.revision)
        setCheckError(api.friendlyErrorMessage(e));
    } finally { setCheckingSource(false); }
  };
  const handleSourceSyncSaved = async (assets: ProjectAsset[]) => {
    const scope = sourceSyncScopeRef.current;
    if (!scope || !scope.active || scope.projectId !== projectId || !projectId) return;
    if (assets.some(asset => asset.project_id !== projectId)) throw new Error("Source refresh belongs to another project.");
    const revision = ++scope.revision;
    const savedById = new Map(assets.map(asset => [asset.id, asset]));
    setProjectAssets(previous => previous.map(asset => savedById.get(asset.id) ?? asset));
    const nextReadiness = await api.getProjectReadiness(projectId);
    if (scope.active && sourceSyncScopeRef.current === scope && revision === scope.revision) setReadiness(nextReadiness);
  };
  const uploading = Boolean(uploadingLabel);
  const importingPrimary = uploadingLabel === "Checking and importing primary video";
  const isMultiSource = activeProject?.source_mode === "multi_source";
  const sourceAssets = useMemo(
    () => projectAssets.filter(asset => sourceRoles.has(asset.role)),
    [projectAssets],
  );
  const structureAssets = useMemo(
    () => projectAssets.filter(asset => structureRoles.has(asset.role)),
    [projectAssets],
  );
  const embeddedMaterials = materials.filter(m => m.chunk_count > 0).length;
  const nativeImportActive = nativeImportProgress && ["copying", "finalizing"].includes(nativeImportProgress.status);

  const pendingMaterialSet = materials.filter(material => material.chunk_count <= 0).map(material => material.id).sort().join("|");
  const materialIndexingUnconfirmed = Boolean(pendingMaterialSet && materialPausedSet === pendingMaterialSet);

  const refreshMaterials = useCallback((shouldRead?: () => boolean): Promise<"updated" | "stale" | "failed"> => {
    const scope = materialScopeRef.current;
    const read = materialReadQueue.current.then(async (): Promise<"updated" | "stale" | "failed"> => {
      if (!scope || materialScopeRef.current !== scope || (shouldRead && !shouldRead())) return "stale";
      const version = materialMutationVersion.current;
      setMaterialRefreshing(true);
      try {
        const nextMaterials = await api.listMaterials();
        if (materialScopeRef.current !== scope || materialMutationVersion.current !== version) return "stale";
        setMaterials(current => materialScopeRef.current === scope && materialMutationVersion.current === version ? nextMaterials : current);
        setMaterialFeedback(null);
        return "updated";
      } catch (error) {
        if (materialScopeRef.current !== scope || materialMutationVersion.current !== version) return "stale";
        materialPollingPausedRef.current = true;
        setMaterialFeedback(`Material indexing is not yet confirmed. ${api.friendlyErrorMessage(error)} Use Refresh materials to check again.`);
        return "failed";
      } finally {
        if (materialScopeRef.current === scope) setMaterialRefreshing(false);
      }
    });
    materialReadQueue.current = read.then(() => {});
    return read;
  }, []);

  useEffect(() => {
    const scope = {};
    materialScopeRef.current = scope;
    void refreshMaterials();
    return () => {
      if (materialScopeRef.current === scope) materialScopeRef.current = null;
    };
  }, [refreshMaterials]);

  useEffect(() => {
    if (!pendingMaterialSet) {
      setMaterialPausedSet(null);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + 120_000;
    materialPollingPausedRef.current = false;
    setMaterialPausedSet(null);
    const pause = () => {
      if (!active) return;
      materialPollingPausedRef.current = true;
      setMaterialPausedSet(pendingMaterialSet);
      setMaterialFeedback("Material indexing is not yet confirmed. Use Refresh materials to check again.");
    };
    const poll = async () => {
      if (!active) return;
      if (materialPollingPausedRef.current) {
        setMaterialPausedSet(pendingMaterialSet);
        return;
      }
      if (Date.now() >= deadline) {
        pause();
        return;
      }
      const outcome = await refreshMaterials(() => active && !materialPollingPausedRef.current && Date.now() < deadline);
      if (!active) return;
      if (outcome === "failed") {
        setMaterialPausedSet(pendingMaterialSet);
        return;
      }
      if (Date.now() >= deadline) {
        pause();
        return;
      }
      timer = setTimeout(() => void poll(), Math.min(2000, deadline - Date.now()));
    };
    timer = setTimeout(() => void poll(), 2000);
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [pendingMaterialSet, materialRefreshGeneration, refreshMaterials]);

  const handleRefreshMaterials = useCallback(() => {
    materialPollingPausedRef.current = false;
    setMaterialFeedback(null);
    setMaterialRefreshGeneration(generation => generation + 1);
    void refreshMaterials().then(outcome => {
      if (outcome === "failed") setMaterialPausedSet(pendingMaterialSet);
    });
  }, [pendingMaterialSet, refreshMaterials]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    void (async () => {
      const nativeDesktop = await api.isNativeDesktop().catch(() => false);
      if (!active) return;
      setIsNativeDesktopApp(nativeDesktop);
      if (!nativeDesktop) return;

      unlisten = await api.listenToNativeImportProgress(payload => {
        if (!active || payload.projectId !== sourceSyncScopeRef.current?.projectId) return;
        setNativeImportProgress(previous => payload.status === "completed" && !payload.bytesPerSecond && previous?.token === payload.token
          ? { ...payload, bytesPerSecond: previous.bytesPerSecond }
          : payload);
      });
    })();

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const refreshProjectAssets = useCallback(async (projectIdOverride?: string | null) => {
    const id = projectIdOverride ?? activeProject?.id;
    if (!id) {
      setProjectAssets([]);
      return;
    }
    const scope = sourceSyncScopeRef.current;
    const revision = scope ? ++scope.revision : undefined;
    const stillOwned = () => Boolean(
      scope && scope.active && scope.projectId === id
      && sourceSyncScopeRef.current === scope && scope.revision === revision
    );
    try {
      const assets = await api.listProjectAssets(id);
      if (!stillOwned()) return;
      setProjectAssets(assets);
      try {
        const nextReadiness = await api.getProjectReadiness(id);
        if (stillOwned()) setReadiness(nextReadiness);
      } catch {
        if (stillOwned()) setReadiness(null);
      }
    } catch {
      if (!stillOwned()) return;
      setProjectAssets([]);
      setReadiness(null);
    }
  }, [activeProject?.id]);

  const commitActiveProject = useCallback((nextProject: Project) => {
    setActiveProject(nextProject);
    onProjectResolved?.(nextProject);
  }, [onProjectResolved]);

  const ensureProjectForUpload = useCallback(async () => {
    if (!activeProject) return null;
    try {
      const latest = await api.getProject(activeProject.id);
      commitActiveProject(latest);
      return latest;
    } catch (err) {
      if (!isProjectNotFoundError(err)) throw err;
      const recovered = await api.createProject({
        title: activeProject.title || "Recovered editing project",
        description: activeProject.description,
        source_mode: activeProject.source_mode || "multi_source",
        project_type: activeProject.project_type || "lecture",
        metadata: {
          ...(activeProject.metadata_json || {}),
          recovered_from_missing_project_id: activeProject.id,
          recovery_reason: "upload_project_not_found",
        },
      });
      commitActiveProject(recovered);
      alert("The previously selected project no longer exists in the backend, so a replacement project was created and your upload will continue.");
      return recovered;
    }
  }, [activeProject, commitActiveProject]);

  useEffect(() => {
    setUploadedVideo(videoToUploaded(existingVideo));
  }, [existingVideo]);

  useEffect(() => {
    setActiveProject(project ?? null);
  }, [project]);

  useEffect(() => {
    if (!settingsOpen) void refreshProjectAssets();
  }, [refreshProjectAssets, settingsOpen]);

  useEffect(() => {
    if (!activeProject?.id || uploadedVideo?.projectId === activeProject.id) return;
    let cancelled = false;
    api.listVideos()
      .then(videos => {
        if (cancelled) return;
        const projectVideo = videos.find(video => video.project_id === activeProject.id);
        if (projectVideo) setUploadedVideo(videoToUploaded(projectVideo));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeProject?.id, uploadedVideo?.projectId]);

  useEffect(() => {
    studioSettingsRef.current = studioSettings;
  }, [studioSettings]);

  const handlePrimaryVideo = useCallback(async (file: File) => {
    if (uploading || starting) return;
    setNativeImportProgress(null);
    const validation = validateVideoFile(file, projectAssets);
    setIngestValidation(validation);
    if (!validation.valid) {
      return;
    }

    if (sourceSyncScopeRef.current) ++sourceSyncScopeRef.current.revision;
    setReadiness(null);
    setUploadingLabel("Checking and importing primary video");
    try {
      const uploadProject = await ensureProjectForUpload();
      const controller = new AbortController();
      browserPrimaryUploadControllerRef.current = controller;
      const result = uploadProject
        ? await api.uploadProjectPrimaryVideo(uploadProject.id, file, {
            signal: controller.signal,
            onProgress: payload => setNativeImportProgress(payload),
          })
        : await api.uploadVideo(file);
      setUploadedVideo({ id: result.id, filename: file.name, projectId: result.project_id });
      await refreshProjectAssets(result.project_id);
    } catch (e) {
      const message = String(e);
      if (!message.toLowerCase().includes("cancel")) {
        setNativeImportProgress(null);
        setIngestValidation({ ...validation, valid: false, errors: [api.friendlyErrorMessage(e)], warnings: [] });
      }
    } finally {
      browserPrimaryUploadControllerRef.current = null;
      setUploadingLabel(null);
    }
  }, [ensureProjectForUpload, projectAssets, refreshProjectAssets, starting, uploading]);

  const handleNativePrimaryVideoImport = useCallback(async (sourcePath: string) => {
    if (uploading || starting) return;

    const uploadProject = await ensureProjectForUpload();
    if (!uploadProject) {
      alert("Open or create a project before using the native desktop import.");
      return;
    }

    setNativeImportProgress(null);
    setIngestValidation(null);
    if (sourceSyncScopeRef.current) ++sourceSyncScopeRef.current.revision;
    setReadiness(null);
    setUploadingLabel("Checking and importing primary video");
    try {
      const result = await api.startNativePrimaryImport(uploadProject.id, sourcePath);
      setUploadedVideo({ id: result.videoId, filename: result.filename, projectId: result.projectId });
      await refreshProjectAssets(result.projectId);
    } catch (error) {
      const message = String(error);
      if (!message.toLowerCase().includes("cancelled")) {
        setNativeImportProgress(null);
        setIngestValidation({ valid: false, errors: [api.friendlyErrorMessage(error)], warnings: [], duplicate: false, extension: "" });
      }
    } finally {
      setUploadingLabel(null);
    }
  }, [ensureProjectForUpload, refreshProjectAssets, starting, uploading]);

  const pickPrimaryVideo = useCallback(async () => {
    if (uploading || starting) return;

    if (isNativeDesktopApp && activeProject?.id) {
      try {
        const sourcePath = await api.pickNativePrimaryVideoPath();
        if (sourcePath) {
          await handleNativePrimaryVideoImport(sourcePath);
          return;
        }
      } catch (error) {
        console.warn("Native desktop primary picker failed, falling back to the in-app file picker.", error);
        alert(
          "The native desktop file picker did not open correctly, so the app will fall back to the in-app picker for this upload.",
        );
      }
    }

    pickFile("video/*", file => void handlePrimaryVideo(file));
  }, [activeProject?.id, handleNativePrimaryVideoImport, handlePrimaryVideo, isNativeDesktopApp, starting, uploading]);

  const handleCancelNativeImport = useCallback(async () => {
    if (browserPrimaryUploadControllerRef.current) {
      browserPrimaryUploadControllerRef.current.abort();
      return;
    }
    if (!nativeImportProgress?.token) return;
    try {
      await api.cancelNativeImport(nativeImportProgress.token);
    } catch (error) {
      alert(`Could not cancel native import: ${api.friendlyErrorMessage(error)}`);
    }
  }, [nativeImportProgress?.token]);

  const uploadProjectAsset = async (
    assetType: ProjectAssetUploadType,
    file: File,
    label: string,
    metadata?: Record<string, unknown>,
  ) => {
    const uploadProject = await ensureProjectForUpload();
    const uploadProjectId = uploadProject?.id ?? projectId;
    if (!uploadProjectId) {
      alert("Create or open a project before adding sources.");
      return;
    }

    setUploadingLabel(label);
    try {
      const asset = await api.uploadProjectAsset(uploadProjectId, assetType, file, false, metadata);
      setProjectAssets(prev => [asset, ...prev.filter(item => item.id !== asset.id)]);
    } catch (err) {
      alert(`${label} failed: ${api.friendlyErrorMessage(err)}`);
    } finally {
      setUploadingLabel(null);
    }
  };

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (isNativeDesktopApp) {
      alert("Use Import video in the desktop app so the file is copied natively with progress and cancellation support.");
      return;
    }
    if (e.dataTransfer.files.length > 1) {
      alert("Import one primary video at a time. Add additional screen, camera, or audio sources from the source cards.");
    }
    const file = e.dataTransfer.files[0];
    if (file) void handlePrimaryVideo(file);
  }, [handlePrimaryVideo, isNativeDesktopApp]);

  const pickFile = (
    accept: string,
    onFile: (file: File) => void,
  ) => {
    if (uploading || starting) return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = (event) => {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (file) onFile(file);
    };
    input.click();
  };

  const startRecording = async (type: ProjectAssetUploadType, label: string) => {
    if (!navigator.mediaDevices) {
      alert("Recording is not available in this desktop runtime right now. Use the Import button for this source instead.");
      return;
    }
    if (recording || uploading || starting) return;

    try {
      const stream = type === "screen"
        ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
        : await navigator.mediaDevices.getUserMedia({
            video: type !== "audio",
            audio: true,
          });
      const mimeType = preferredMimeType(type);
      recordingChunks.current = [];
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordingChunks.current.push(event.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(recordingChunks.current, {
          type: recorder.mimeType || (type === "audio" ? "audio/ogg" : "video/webm"),
        });
        stream.getTracks().forEach(track => track.stop());
        setRecording(null);
        if (blob.size === 0) return;
        const extension = type === "audio" && blob.type.includes("ogg") ? "ogg" : "webm";
        const file = new File([blob], `${type}-${new Date().toISOString().replace(/[:.]/g, "-")}.${extension}`, {
          type: blob.type,
        });
        void uploadProjectAsset(type, file, `Saving ${label}`, {
          recorded_in_app: true,
          recording_kind: type,
          recording_started_at: new Date().toISOString(),
        });
      };
      setRecording({ type, label, recorder, stream, mimeType: recorder.mimeType, mode: "asset" });
      recorder.start();
    } catch (err) {
      alert(`Recording could not start: ${api.friendlyErrorMessage(err)}`);
    }
  };

  const startStudioRecording = async () => {
    if (!navigator.mediaDevices?.getDisplayMedia || !navigator.mediaDevices?.getUserMedia) {
      alert(
        "Screen + camera studio recording is not available in this desktop runtime right now. Use Import mix, or import screen and webcam sources separately below.",
      );
      return;
    }
    if (recording || uploading || starting) return;

    let screenStream: MediaStream | null = null;
    let cameraStream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let animationFrame = 0;

    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
        },
      });

      const screenVideo = document.createElement("video");
      screenVideo.srcObject = screenStream;
      screenVideo.muted = true;
      screenVideo.playsInline = true;
      await screenVideo.play();

      const cameraVideo = document.createElement("video");
      cameraVideo.srcObject = cameraStream;
      cameraVideo.muted = true;
      cameraVideo.playsInline = true;
      await cameraVideo.play();

      const canvas = document.createElement("canvas");
      const screenSettings = screenStream.getVideoTracks()[0]?.getSettings();
      canvas.width = Math.max(1280, Number(screenSettings?.width ?? 1280));
      canvas.height = Math.max(720, Number(screenSettings?.height ?? 720));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas capture is not available.");

      const drawFrame = () => {
        drawStudioFrame(ctx, screenVideo, cameraVideo, canvas.width, canvas.height, studioSettingsRef.current);
        animationFrame = window.requestAnimationFrame(drawFrame);
      };
      drawFrame();

      const canvasStream = canvas.captureStream(30);
      audioContext = new AudioContext();
      void audioContext.resume();
      const destination = audioContext.createMediaStreamDestination();
      if (screenStream.getAudioTracks().length > 0) {
        audioContext.createMediaStreamSource(screenStream).connect(destination);
      }
      if (cameraStream.getAudioTracks().length > 0) {
        audioContext.createMediaStreamSource(cameraStream).connect(destination);
      }
      const mixedStream = new MediaStream([
        ...canvasStream.getVideoTracks(),
        ...destination.stream.getAudioTracks(),
      ]);
      const mimeType = preferredMimeType("video");
      recordingChunks.current = [];
      const recorder = new MediaRecorder(mixedStream, mimeType ? { mimeType } : undefined);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordingChunks.current.push(event.data);
      };
      recorder.onstop = () => {
        window.cancelAnimationFrame(animationFrame);
        const blob = new Blob(recordingChunks.current, {
          type: recorder.mimeType || "video/webm",
        });
        mixedStream.getTracks().forEach(track => track.stop());
        screenStream?.getTracks().forEach(track => track.stop());
        cameraStream?.getTracks().forEach(track => track.stop());
        void audioContext?.close();
        setRecording(null);
        if (blob.size === 0) return;
        const file = new File([blob], `studio-${new Date().toISOString().replace(/[:.]/g, "-")}.webm`, {
          type: blob.type,
        });
        void handlePrimaryVideo(file);
      };

      setRecording({
        type: "video",
        label: "screen + camera studio",
        recorder,
        stream: mixedStream,
        mimeType: recorder.mimeType,
        sourceStreams: [screenStream, cameraStream],
        mode: "primary",
      });
      recorder.start();
    } catch (err) {
      window.cancelAnimationFrame(animationFrame);
      screenStream?.getTracks().forEach(track => track.stop());
      cameraStream?.getTracks().forEach(track => track.stop());
      void audioContext?.close();
      alert(`Studio recording could not start: ${api.friendlyErrorMessage(err)}`);
    }
  };

  const stopRecording = () => {
    if (!recording) return;
    if (recording.recorder.state !== "inactive") recording.recorder.stop();
  };

  const handleMaterialUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (materialUploading) return;

    const file = e.target.files?.[0];
    if (!file) return;

    const scope = materialScopeRef.current;
    setMaterialUploading(true);
    try {
      const result = await api.uploadMaterial(file);
      if (!scope || materialScopeRef.current !== scope) return;
      materialMutationVersion.current += 1;
      setMaterials(prev => [...prev.filter(material => material.id !== result.id), { id: result.id, filename: file.name, chunk_count: result.chunk_count }]);
      setMaterialFeedback(null);
    } catch (err) {
      if (scope && materialScopeRef.current === scope) {
        setMaterialFeedback(`Material upload failed: ${api.friendlyErrorMessage(err)}`);
      }
    } finally {
      if (scope && materialScopeRef.current === scope) setMaterialUploading(false);
      e.target.value = "";
    }
  };

  const handleStructureAssetUpload = async (
    option: StructureUploadOption,
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;

    await uploadProjectAsset(
      option.type,
      file,
      `Uploading ${option.label}`,
      {
        intended_use: "lecture_structure_inference",
        upload_surface: isMultiSource ? "multi_source_intake" : "single_video_upload_panel",
        slide_page_mode: pageMode,
        ...(pageMode === "range" && structurePageStart && structurePageEnd
          ? { slide_page_start: Number(structurePageStart), slide_page_end: Number(structurePageEnd) }
          : {}),
      },
    );
    e.target.value = "";
  };

  const handleStructureScopeUpdate = async (asset: ProjectAsset, mode: PageMode, pageStart: number | null, pageEnd: number | null) => {
    if (!projectId) return;
    const updated = await api.updateProjectAssetMetadata(projectId, asset.id, {
      slide_page_mode: mode,
      slide_page_start: pageStart,
      slide_page_end: pageEnd,
    });
    setProjectAssets(prev => prev.map(item => item.id === updated.id ? updated : item));
  };

  const handleDeleteProjectAsset = async (asset: ProjectAsset) => {
    if (!projectId) return;
    await api.deleteProjectAsset(projectId, asset.id);
    setProjectAssets(prev => prev.filter(item => item.id !== asset.id));
  };

  const handleDeleteMaterial = async (id: string) => {
    const scope = materialScopeRef.current;
    try {
      await api.deleteMaterial(id);
      if (!scope || materialScopeRef.current !== scope) return;
      materialMutationVersion.current += 1;
      setMaterials(prev => prev.filter(m => m.id !== id));
      setMaterialFeedback(null);
    } catch (error) {
      if (scope && materialScopeRef.current === scope) {
        setMaterialFeedback(`Could not remove material. ${api.friendlyErrorMessage(error)} Try removing it again.`);
      }
    }
  };

  const handleStartProcessing = async () => {
    if (!uploadedVideo) return;

    setStarting(true);
    try {
      if (projectId) {
        const latestReadiness = await api.getProjectReadiness(projectId);
        setReadiness(latestReadiness);
        if (latestReadiness.blockers.length > 0) return;
        if (latestReadiness.video_id && latestReadiness.video_id !== uploadedVideo.id) {
          throw new Error("The primary video changed. Reopen this project to check the current source.");
        }
      }
      await api.startVideoProcessing(uploadedVideo.id);
      onUpload(uploadedVideo.id, uploadedVideo.filename);
    } catch (e) {
      alert(`Processing failed to start: ${api.friendlyErrorMessage(e)}`);
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="intake-workspace h-full min-w-0 overflow-auto bg-surface p-4 text-gray-100 lg:p-6">
      <div className="mx-auto min-w-0 max-w-5xl space-y-4">
        {isMultiSource ? (
          <MultiSourceIntake
            uploadingLabel={uploadingLabel}
            recording={recording}
            uploadedVideo={uploadedVideo}
            sourceAssets={sourceAssets}
            onPickPrimary={() => void pickPrimaryVideo()}
            onPickAsset={(type, accept, label) => pickFile(accept, file => void uploadProjectAsset(type, file, label, { upload_surface: "multi_source_intake" }))}
            onRecord={startRecording}
            onRecordStudio={startStudioRecording}
            onStopRecording={stopRecording}
            studioSettings={studioSettings}
            onStudioSettingsChange={setStudioSettings}
            onDeleteAsset={handleDeleteProjectAsset}
            busy={uploading || starting}
          />
        ) : (
          <SingleVideoIntake
            dragOver={dragOver}
            uploadingLabel={uploadingLabel}
            uploadedVideo={uploadedVideo}
            onDrop={handleDrop}
            onDragOver={() => setDragOver(true)}
            onDragLeave={() => setDragOver(false)}
            onPick={() => void pickPrimaryVideo()}
            isNativeDesktopApp={isNativeDesktopApp}
          />
        )}

        {uploadingLabel === "Checking and importing primary video" && (
          <p role="status" className="text-sm text-gray-300">Checking the source format, file size and media information…</p>
        )}
        {ingestValidation && (ingestValidation.errors.length > 0 || ingestValidation.warnings.length > 0)
          ? <IngestFeedback validation={ingestValidation} /> : null}
        {nativeImportProgress ? (
          <NativeImportStatusCard
            progress={nativeImportProgress}
            onCancel={handleCancelNativeImport}
            cancellable={Boolean(nativeImportActive)}
          />
        ) : null}

        {projectId && isMultiSource && sourceAssets.length >= 2 && (
          <SourceSyncPanel
            projectId={projectId}
            disabled={uploading || starting || Boolean(recording) || Boolean(nativeImportActive)}
            onSaved={handleSourceSyncSaved}
          />
        )}

        <StructureAssetsPanel
          structureAssets={structureAssets}
          uploadingLabel={uploadingLabel}
          busy={uploading || starting}
          projectReady={Boolean(projectId)}
          onUpload={handleStructureAssetUpload}
          onDelete={handleDeleteProjectAsset}
          mode={pageMode}
          onModeChange={setPageMode}
          pageStart={structurePageStart}
          pageEnd={structurePageEnd}
          onPageStartChange={setStructurePageStart}
          onPageEndChange={setStructurePageEnd}
          onScopeUpdate={handleStructureScopeUpdate}
        />

        <CourseMaterialsPanel
          materials={materials}
          materialUploading={materialUploading}
          materialRefreshing={materialRefreshing}
          feedback={materialFeedback}
          indexingUnconfirmed={materialIndexingUnconfirmed}
          onRefresh={handleRefreshMaterials}
          onUpload={handleMaterialUpload}
          onDelete={handleDeleteMaterial}
        />

        {!importingPrimary && !nativeImportActive && uploadedVideo && <div className="flex flex-wrap items-center gap-3 text-sm">
          <button className="rounded-md border border-surface-border px-4 py-3" type="button" onClick={() => void recheckSource()} disabled={checkingSource}>{checkingSource ? "Inspecting source…" : "Recheck source"}</button>
          <span role="status">{checkError || (checkingSource ? "Checking the current file and media tools" : "Project slides guide Layout. The shared reference library is optional.")}</span>
        </div>}
        {readiness && !importingPrimary && !nativeImportActive && uploadedVideo && <ProjectPreflight readiness={readiness} connectionChecks={connectionChecks} />}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-surface-border pt-4">
          <p className="text-xs text-gray-500">
            {materials.length > 0
              ? `${embeddedMaterials}/${materials.length} material${materials.length === 1 ? "" : "s"} indexed in the shared library.`
              : "Shared library empty. Project slides still guide layout. Add shared notes only for additional reference context."}
            {isMultiSource && !importingPrimary && !nativeImportActive && !uploadedVideo ? " Add a primary timeline or mixed fallback video before processing." : ""}
          </p>
          <button
            onClick={handleStartProcessing}
            disabled={!uploadedVideo || uploading || materialUploading || recording !== null || starting || Boolean(nativeImportActive)}
            className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            Start Processing
          </button>
        </div>
      </div>
    </div>
  );
}

function IngestFeedback({ validation }: { validation: IngestValidation }) {
  return (
    <section className={`rounded-lg border p-4 ${validation.valid ? "border-amber-400/30 bg-amber-500/10" : "border-red-400/30 bg-red-500/10"}`} role="status" aria-live="polite">
      <div className="flex items-start gap-3">
        <AlertTriangle className={`mt-0.5 h-4 w-4 shrink-0 ${validation.valid ? "text-amber-200" : "text-red-200"}`} />
        <div className="min-w-0 text-sm">
          <p className="font-semibold text-gray-100">{validation.valid ? "Source advisory · You can continue" : "Import failed · Check the file or select another video"}</p>
          {validation.errors.map(error => <p key={error} className="mt-1 text-xs leading-5 text-red-100">{error}</p>)}
          {validation.warnings.map(warning => <p key={warning} className="mt-1 text-xs leading-5 text-amber-100">{warning}</p>)}
        </div>
      </div>
    </section>
  );
}

function ProjectPreflight({ readiness, connectionChecks = {} }: { readiness: ProjectReadiness; connectionChecks?: Record<string, boolean> }) {
  const { source, storage, media, capabilities, transcription } = readiness;
  const sourceStatus = source.validation_state && ({
    importing: "Importing", waiting_for_source: "Waiting for source", revalidation_required: "Source changed · Recheck source",
    blocked: "Blocked · See details below", advisory: "Verified with advisory", verified: "Video verified",
  })[source.validation_state];
  const storageOk = storage.writable && storage.enough_free_space;
  const videoInfo = [
    media?.resolution,
    media?.fps ? `${Number(media.fps.toFixed(2))} FPS average` : null,
    media?.duration_seconds ? formatDuration(media.duration_seconds) : null,
    source.file_size_bytes ? formatBytes(source.file_size_bytes) : null,
  ].filter(Boolean).join(" · ");
  const routeName = (key: string) => {
    if (!transcription) return "";
    if (key === "local") {
      const available = capabilities.local_runtime?.usable && capabilities.local_transcription?.usable;
      return `Local Whisper ${transcription.local_model || ""}${available ? "" : " (unavailable)"}`;
    }
    const apiName = transcription.api_provider === "voxtral" ? "Mistral Voxtral"
      : transcription.api_provider === "whisper" ? "OpenAI Whisper" : transcription.api_provider;
    return `${apiName} API${capabilities.transcription_api?.configured ? "" : " (unconfigured)"}`;
  };
  return (
    <section className="space-y-3 rounded-lg border border-surface-border bg-surface-raised p-4" aria-labelledby="project-preflight-title">
      <h3 id="project-preflight-title" className="text-sm font-semibold text-gray-100">Processing readiness</h3>
      <div className="grid gap-2 sm:grid-cols-2">
        <PreflightItem label="Primary source" ready={source.valid} state={sourceStatus || (source.valid ? "Video verified" : source.filename ? "Needs verification · Recheck source" : "Waiting for source")} detail={videoInfo || source.filename} />
        <PreflightItem label="Storage" ready={storageOk} state={storageOk ? "Available" : "Needs attention"} detail={[
          `${formatBytes(storage.free_bytes)} free`,
          storage.estimated_work_bytes != null && `${formatBytes(storage.estimated_work_bytes)} estimated work space`,
          `${formatBytes(storage.required_free_bytes)} minimum free`,
        ].filter(Boolean).join(" · ")} />
        {Object.entries(capabilities).map(([key, capability]) => {
          const cloud = key.endsWith("_api");
          const provider = key === "transcription_api" ? transcription?.api_provider : capability.provider;
          const vendor = provider === "voxtral" ? "mistral" : provider === "whisper" ? "openai" : provider?.toLowerCase().split("-")[0];
          const testResult = cloud && vendor && capability.configured ? connectionChecks[vendor] : undefined;
          const tested = capability.status === "verified" || capability.status === "tested";
          const ready = cloud ? tested && capability.usable : capability.usable;
          const state = testResult !== undefined ? (testResult ? "Connection tested" : "Connection test failed")
            : ready ? (cloud ? "Connection verified" : "Available")
            : capability.configured ? (cloud ? "Configured" : "Configured · check required") : "Unavailable";
          const detail = [provider === "deepseek-chat" ? "DeepSeek" : provider, capability.model === "deepseek-v4-flash" ? "deepseek-flash" : capability.model, testResult !== undefined ? "Provider test this session" : cloud && capability.configured && !tested && "Connection not checked here"].filter(Boolean).join(" · ");
          return <PreflightItem key={key} label={capability.label} state={state} detail={detail} ready={ready} />;
        })}
      </div>
      {readiness.blockers.map(issue => <p role="alert" key={issue.code} className="text-sm text-red-300">{issue.message} {issue.remediation}</p>)}
      {!!readiness.materials?.length && <div className="text-xs text-gray-300">
        <p className="mb-1 font-semibold">Project material extraction</p>
        {readiness.materials.map(item => <p className="break-words" key={item.asset_id}>{item.filename} · {item.text_extraction_status.replace(/_/g, " ")}</p>)}
      </div>}
      {readiness.warnings.map(issue => <p key={issue.code} className="text-xs leading-5 text-gray-300">{issue.message} {issue.remediation}</p>)}
      {transcription && transcription.order.length > 0 && (
        <div className="space-y-1 border-t border-surface-border pt-3 text-sm leading-6 text-gray-200">
          <p><strong>Transcription</strong> · {routeName(transcription.order[0])} first
            {transcription.fallback_enabled && transcription.order[1] ? ` · Fallback to ${routeName(transcription.order[1])}` : " · Fallback off"}
          </p>
          <p className="text-xs text-gray-300">Change transcription priority or test provider connections in Settings.</p>
        </div>
      )}
    </section>
  );
}

function PreflightItem({ label, ready, state, detail }: { label: string; ready: boolean; state: string; detail?: string | null }) {
  return (
    <div className="min-w-0 break-words rounded-md border border-surface-border bg-surface px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-gray-200">{label}</span>
        <span className={ready ? "flex items-center gap-1 text-emerald-300" : "text-gray-300"}>
          {ready && <CheckCircle2 aria-hidden className="h-3.5 w-3.5" />}{state}
        </span>
      </div>
      {detail && <p className="mt-1 leading-5 text-gray-400">{detail}</p>}
    </div>
  );
}

function SingleVideoIntake({
  dragOver,
  uploadingLabel,
  uploadedVideo,
  onDrop,
  onDragOver,
  onDragLeave,
  onPick,
  isNativeDesktopApp,
}: {
  dragOver: boolean;
  uploadingLabel: string | null;
  uploadedVideo: UploadedVideo | null;
  onDrop: (event: React.DragEvent) => void;
  onDragOver: () => void;
  onDragLeave: () => void;
  onPick: () => void;
  isNativeDesktopApp: boolean;
}) {
  return (
    <button
      type="button"
      aria-label="Choose or replace the primary video"
      className={`w-full cursor-pointer rounded-lg border-2 border-dashed bg-surface-raised p-6 text-center transition-colors sm:p-8 ${
        dragOver ? "border-accent bg-accent/10" : "border-surface-border hover:border-gray-500"
      }`}
      onDragOver={(event) => {
        event.preventDefault();
        onDragOver();
      }}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onClick={onPick}
    >
      {uploadingLabel ? (
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="h-12 w-12 animate-spin text-accent" />
          <p className="text-lg">{uploadingLabel}</p>
        </div>
      ) : uploadedVideo ? (
        <div className="flex flex-col items-center gap-3">
          <FileVideo className="h-12 w-12 text-accent" />
          <p className="break-words text-lg font-medium">{uploadedVideo.filename}</p>
          <p className="text-sm text-gray-400">Video uploaded. Add notes below, or click here to replace it.</p>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3">
          <FileVideo className="h-12 w-12 text-gray-400" />
          <p className="text-lg font-medium">Drop the primary project video here</p>
          <p className="text-sm text-gray-400">
            {isNativeDesktopApp
              ? "Click to import natively from disk with progress, speed, ETA, and cancel support (max 10GB)"
              : "or click to browse - resumable chunked upload for MP4, MOV, AVI, WebM (max 10GB)"}
          </p>
        </div>
      )}
    </button>
  );
}

function NativeImportStatusCard({
  progress,
  onCancel,
  cancellable,
}: {
  progress: NativeImportProgress;
  onCancel: () => void;
  cancellable: boolean;
}) {
  return (
    <div className="rounded-lg border border-accent/40 bg-accent/10 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="text-sm font-semibold text-white">{progress.message}</p>
          <p className="mt-1 text-xs text-gray-300">{progress.filename}</p>
          <p className="mt-1 text-xs text-gray-400">
            {formatBytes(progress.bytesCopied)} / {formatBytes(progress.totalBytes)}
            {progress.bytesPerSecond > 0 && ` · ${formatBytes(progress.bytesPerSecond)}/s`}
            {progress.status === "copying" && (progress.etaSeconds != null ? ` · ${formatDuration(progress.etaSeconds)} remaining` : " · Estimating…")}
          </p>
        </div>
        {cancellable ? (
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex items-center gap-2 self-start rounded-md border border-surface-border px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:border-accent hover:text-white"
          >
            <Square className="h-3.5 w-3.5" />
            Cancel import
          </button>
        ) : null}
      </div>
      <div role="progressbar" aria-label="Video transfer" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.max(0, Math.min(100, progress.percent))} className="mt-4 h-2 overflow-hidden rounded-full bg-surface-overlay">
        <div
          className="h-full rounded-full bg-accent"
          style={{ width: `${Math.max(0, Math.min(100, progress.percent))}%` }}
        />
      </div>
      <p className="mt-2 text-right text-xs text-gray-400">{progress.percent.toFixed(1)}%</p>
    </div>
  );
}

function MultiSourceIntake({
  uploadingLabel,
  recording,
  uploadedVideo,
  sourceAssets,
  onPickPrimary,
  onPickAsset,
  onRecord,
  onRecordStudio,
  onStopRecording,
  studioSettings,
  onStudioSettingsChange,
  onDeleteAsset,
  busy,
}: {
  uploadingLabel: string | null;
  recording: RecordingState | null;
  uploadedVideo: UploadedVideo | null;
  sourceAssets: ProjectAsset[];
  onPickPrimary: () => void;
  onPickAsset: (type: ProjectAssetUploadType, accept: string, label: string) => void;
  onRecord: (type: ProjectAssetUploadType, label: string) => void;
  onRecordStudio: () => void;
  onStopRecording: () => void;
  studioSettings: StudioSettings;
  onStudioSettingsChange: (settings: StudioSettings) => void;
  onDeleteAsset: (asset: ProjectAsset) => void;
  busy: boolean;
}) {
  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold text-white">Multi-source intake</h2>
        <p className="mt-1 text-sm text-gray-500">Add or record the teaching sources that make up this project.</p>
      </div>

      <div className="rounded-lg border border-surface-border bg-surface-raised p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h3 className="text-sm font-semibold text-white">Studio composition</h3>
            <p className="mt-1 text-xs leading-5 text-gray-500">
              Choose how screen, webcam, and microphone are composed before or during a studio recording.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:min-w-0">
            {studioLayoutOptions.map(option => (
              <button
                key={option.value}
                type="button"
                onClick={() => onStudioSettingsChange({ ...studioSettings, layout: option.value })}
                disabled={busy && recording === null}
                className={`rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                  studioSettings.layout === option.value
                    ? "border-accent bg-accent/15 text-white"
                    : "border-surface-border bg-surface-overlay text-gray-300 hover:border-accent"
                }`}
              >
                <span className="block font-semibold">{option.label}</span>
                <span className="mt-1 block leading-4 text-gray-500">{option.detail}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <SourceCard
          icon={MonitorUp}
          title="Primary timeline"
          detail={uploadedVideo ? uploadedVideo.filename : "Mixed fallback or main screen video for processing"}
          primary
          onUpload={onPickPrimary}
          uploadLabel={uploadedVideo ? "Replace" : "Import video"}
          disabled={busy || recording !== null}
        />
        <SourceCard
          icon={Presentation}
          title="Screen + camera studio"
          detail="Record the shared screen with a live camera inset as the primary timeline"
          primary
          onUpload={onPickPrimary}
          uploadLabel="Import mix"
          onRecord={onRecordStudio}
          recordLabel="Record mix"
          disabled={busy || recording !== null}
        />
        <SourceCard
          icon={ScreenShare}
          title="Screen recording"
          detail="Record or import the shared screen as its own source"
          onUpload={() => onPickAsset("screen", "video/*", "Uploading screen source")}
          onRecord={() => onRecord("screen", "screen recording")}
          disabled={busy || recording !== null}
        />
        <SourceCard
          icon={Camera}
          title="Webcam / camera"
          detail="Record or import the presenter camera source"
          onUpload={() => onPickAsset("webcam", "video/*", "Uploading camera source")}
          onRecord={() => onRecord("webcam", "webcam recording")}
          disabled={busy || recording !== null}
        />
        <SourceCard
          icon={Mic}
          title="Separate audio"
          detail="Record microphone audio or import a WAV/MP3/M4A track"
          onUpload={() => onPickAsset("audio", "audio/*", "Uploading audio source")}
          onRecord={() => onRecord("audio", "microphone audio")}
          disabled={busy || recording !== null}
        />
      </div>

      {recording ? (
        <RecordingPreview
          recording={recording}
          studioSettings={studioSettings}
          onStudioSettingsChange={onStudioSettingsChange}
          onStop={onStopRecording}
        />
      ) : uploadingLabel ? (
        <div className="flex items-center gap-2 rounded-md border border-surface-border bg-surface-raised px-4 py-3 text-sm text-gray-300">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          {uploadingLabel}
        </div>
      ) : null}

      {sourceAssets.length > 0 ? (
        <div className="rounded-lg border border-surface-border bg-surface-raised p-4">
          <h3 className="text-sm font-semibold text-white">Project sources</h3>
          <div className="mt-3 grid gap-2">
            {sourceAssets.map((asset, index) => (
              <div key={asset.id} className="flex items-start gap-3">
                <span className="mt-2 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/15 text-xs font-semibold text-accent" aria-label={`Source ${index + 1}`}>
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1"><AssetRow asset={asset} onDelete={onDeleteAsset} /></div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function SourceCard({
  icon: Icon,
  title,
  detail,
  primary = false,
  uploadLabel = "Import",
  recordLabel = "Record",
  onUpload,
  onRecord,
  disabled,
}: {
  icon: typeof FileVideo;
  title: string;
  detail: string;
  primary?: boolean;
  uploadLabel?: string;
  recordLabel?: string;
  onUpload: () => void;
  onRecord?: () => void;
  disabled: boolean;
}) {
  return (
    <div className={`rounded-lg border p-4 ${primary ? "border-accent/50 bg-accent/10" : "border-surface-border bg-surface-raised"}`}>
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-surface-overlay text-accent">
          <Icon className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-white">{title}</h3>
          <p className="mt-1 text-xs leading-5 text-gray-500">{detail}</p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onUpload}
          disabled={disabled}
          className="inline-flex items-center gap-2 rounded-md border border-surface-border px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:border-accent hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Upload className="h-3.5 w-3.5" />
          {uploadLabel}
        </button>
        {onRecord ? (
          <button
            type="button"
            onClick={onRecord}
            disabled={disabled}
            className="inline-flex items-center gap-2 rounded-md border border-surface-border px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:border-accent hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            {recordLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function RecordingPreview({
  recording,
  studioSettings,
  onStudioSettingsChange,
  onStop,
}: {
  recording: RecordingState;
  studioSettings: StudioSettings;
  onStudioSettingsChange: (settings: StudioSettings) => void;
  onStop: () => void;
}) {
  const hasVideo = recording.stream.getVideoTracks().length > 0;
  const audioTracks = recording.stream.getAudioTracks().length;
  const audioLevel = useAudioLevel(recording.stream);
  const isStudio = recording.mode === "primary";
  const screenStream = recording.sourceStreams?.[0] ?? null;
  const cameraStream = recording.sourceStreams?.[1] ?? null;
  const dragRef = useRef<{ startX: number; startY: number; initial: StudioOverlaySettings } | null>(null);

  const updateOverlay = (patch: Partial<StudioOverlaySettings>) => {
    onStudioSettingsChange({
      ...studioSettings,
      overlay: {
        ...studioSettings.overlay,
        ...patch,
      },
    });
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isStudio || studioSettings.layout !== "picture_in_picture") return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      initial: studioSettings.overlay,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const dx = ((event.clientX - dragRef.current.startX) / bounds.width) * 100;
    const dy = ((event.clientY - dragRef.current.startY) / bounds.height) * 100;
    updateOverlay({
      xPercent: clampPercent(dragRef.current.initial.xPercent + dx, 0, 100 - studioSettings.overlay.sizePercent),
      yPercent: clampPercent(dragRef.current.initial.yPercent + dy, 0, 100 - (studioSettings.overlay.sizePercent * 9 / 16)),
    });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    dragRef.current = null;
  };

  return (
    <div className="grid gap-4 rounded-lg border border-red-400/40 bg-red-500/10 p-4 lg:grid-cols-[minmax(0,1fr)_260px]">
      <div className="min-w-0">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-red-100">Recording {recording.label}</p>
            <p className="mt-1 text-xs text-red-100/70">
              {hasVideo ? "Live monitor" : "Audio-only capture"} / {audioTracks} audio track{audioTracks === 1 ? "" : "s"}
            </p>
          </div>
          <button
            type="button"
            onClick={onStop}
            className="inline-flex items-center gap-2 rounded-md bg-red-500/20 px-3 py-1.5 text-sm font-medium text-red-100 hover:bg-red-500/30"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
            Stop
          </button>
        </div>
        <div className="grid gap-3">
          {hasVideo ? (
            <div
              className="relative aspect-video overflow-hidden rounded-md border border-red-200/20 bg-black"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
            >
              <PreviewVideo stream={recording.stream} label="Program output" />
              {isStudio && studioSettings.layout === "picture_in_picture" ? (
                <div
                  className="pointer-events-none absolute rounded-md border-2 border-accent bg-accent/10"
                  style={overlayPreviewStyle(studioSettings.overlay)}
                />
              ) : null}
            </div>
          ) : (
            <div className="flex aspect-video items-center justify-center rounded-md border border-red-200/20 bg-black">
              <Mic className="h-10 w-10 text-red-200" />
            </div>
          )}
          {isStudio ? (
            <div className="grid gap-3 md:grid-cols-2">
              <div className="aspect-video overflow-hidden rounded-md border border-surface-border bg-black">
                {screenStream ? <PreviewVideo stream={screenStream} label="Screen source" /> : null}
              </div>
              <div className="aspect-video overflow-hidden rounded-md border border-surface-border bg-black">
                {cameraStream ? <PreviewVideo stream={cameraStream} label="Camera source" /> : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>
      <div className="grid content-start gap-2 text-xs">
        <div className="rounded-md border border-surface-border bg-surface-overlay px-3 py-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-gray-100">Mic level</span>
            <span className="text-gray-500">{Math.round(audioLevel * 100)}%</span>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-raised">
            <div className="h-full rounded-full bg-green-400 transition-all" style={{ width: `${Math.round(audioLevel * 100)}%` }} />
          </div>
        </div>
        {isStudio ? (
          <div className="rounded-md border border-surface-border bg-surface-overlay px-3 py-2">
            <span className="font-semibold text-gray-100">Studio controls</span>
            <div className="mt-2 grid grid-cols-2 gap-1">
              {studioLayoutOptions.map(option => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => onStudioSettingsChange({ ...studioSettings, layout: option.value })}
                  className={`rounded px-2 py-1 text-left ${studioSettings.layout === option.value ? "bg-accent text-white" : "bg-surface-raised text-gray-300"}`}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <label className="mt-3 block text-gray-400">
              Camera size
              <input
                type="range"
                min={16}
                max={36}
                value={studioSettings.overlay.sizePercent}
                onChange={(event) => updateOverlay({ sizePercent: Number(event.target.value) })}
                disabled={studioSettings.layout !== "picture_in_picture"}
                className="mt-1 w-full accent-purple-500"
              />
            </label>
          </div>
        ) : null}
        <StudioRole label="Screen" active={recording.type === "screen" || recording.mode === "primary"} detail="Slides, demos, or shared desktop" />
        <StudioRole label="Camera" active={recording.type === "webcam" || recording.type === "camera" || recording.mode === "primary"} detail="Lecturer face overlay source" />
        <StudioRole label="Audio" active={audioTracks > 0} detail="Voice track for transcript and sync" />
        <StudioRole label="Slides/notes" active={false} detail="Upload below for structure and layout cues" />
      </div>
    </div>
  );
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size >= 100 || unitIndex === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unitIndex]}`;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  seconds = Math.round(seconds);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(Math.round(seconds) / 60);
  const remainingSeconds = Math.round(seconds) % 60;
  if (minutes < 60) return `${minutes}m ${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

function PreviewVideo({ stream, label }: { stream: MediaStream; label: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!videoRef.current) return;
    videoRef.current.srcObject = stream;
    return () => {
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [stream]);

  return (
    <div className="relative h-full w-full">
      <video ref={videoRef} muted playsInline autoPlay className="h-full w-full object-contain" />
      <div className="absolute left-2 top-2 rounded bg-black/65 px-2 py-1 text-xs font-semibold uppercase tracking-wide text-gray-200">
        {label}
      </div>
    </div>
  );
}

function useAudioLevel(stream: MediaStream): number {
  const [level, setLevel] = useState(0);

  useEffect(() => {
    if (stream.getAudioTracks().length === 0) {
      setLevel(0);
      return;
    }
    const context = new AudioContext();
    void context.resume();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    let frame = 0;

    const tick = () => {
      analyser.getByteFrequencyData(data);
      const average = data.reduce((sum, value) => sum + value, 0) / Math.max(1, data.length);
      setLevel(Math.min(1, average / 96));
      frame = window.requestAnimationFrame(tick);
    };
    tick();

    return () => {
      window.cancelAnimationFrame(frame);
      source.disconnect();
      void context.close();
    };
  }, [stream]);

  return level;
}

function StudioRole({ label, active, detail }: { label: string; active: boolean; detail: string }) {
  return (
    <div className={`rounded-md border px-3 py-2 ${active ? "border-green-400/30 bg-green-500/10" : "border-surface-border bg-surface-overlay"}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-gray-100">{label}</span>
        <span className={`rounded px-1.5 py-0.5 text-xs font-semibold uppercase ${active ? "bg-green-500/20 text-green-300" : "bg-surface-raised text-gray-500"}`}>
          {active ? "live" : "idle"}
        </span>
      </div>
      <p className="mt-1 leading-4 text-gray-500">{detail}</p>
    </div>
  );
}

type PageMode = "auto" | "entire" | "range";

function validPages(mode: PageMode, start: string, end: string) {
  if (mode !== "range") return true;
  const first = Number(start);
  const last = Number(end);
  return Number.isInteger(first) && Number.isInteger(last) && first >= 1 && first <= last && last <= 10000;
}

function PageScope({ mode, onModeChange, start, end, onStart, onEnd }: {
  mode: PageMode;
  onModeChange: (mode: PageMode) => void;
  start: string;
  end: string;
  onStart: (value: string) => void;
  onEnd: (value: string) => void;
}) {
  const field = "mt-1 block rounded-md border border-surface-border bg-surface px-2 py-2 text-sm text-gray-100";
  const invalid = !validPages(mode, start, end);
  return (
    <div className="flex flex-wrap items-end gap-3 text-xs text-gray-300">
      <label>Pages covered by this video
        <select className={field} value={mode} onChange={event => onModeChange(event.target.value as PageMode)}>
          <option value="auto">Detect automatically</option>
          <option value="entire">Use entire document</option>
          <option value="range">Specify page range</option>
        </select>
      </label>
      {mode === "range" && <>
        <label>Start page<input className={`${field} w-24`} type="number" min={1} max={10000} value={start} aria-invalid={invalid} onChange={event => onStart(event.target.value)} /></label>
        <label>End page<input className={`${field} w-24`} type="number" min={1} max={10000} value={end} aria-invalid={invalid} onChange={event => onEnd(event.target.value)} /></label>
      </>}
      {invalid && <p role="status" className="basis-full text-amber-200">Enter whole pages from 1 to 10,000. The end must be at least the start page.</p>}
    </div>
  );
}

function StructureAssetsPanel({
  mode,
  onModeChange,
  structureAssets,
  uploadingLabel,
  busy,
  projectReady,
  onUpload,
  onDelete,
  pageStart,
  pageEnd,
  onPageStartChange,
  onPageEndChange,
  onScopeUpdate,
}: {
  mode: PageMode;
  onModeChange: (mode: PageMode) => void;
  structureAssets: ProjectAsset[];
  uploadingLabel: string | null;
  busy: boolean;
  projectReady: boolean;
  onUpload: (option: StructureUploadOption, event: React.ChangeEvent<HTMLInputElement>) => void;
  onDelete: (asset: ProjectAsset) => void;
  pageStart: string;
  pageEnd: string;
  onPageStartChange: (value: string) => void;
  onPageEndChange: (value: string) => void;
  onScopeUpdate: (asset: ProjectAsset, mode: PageMode, pageStart: number | null, pageEnd: number | null) => Promise<void>;
}) {
  return (
    <div className="rounded-lg border border-surface-border bg-surface-raised p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Presentation className="h-4 w-4 text-accent" />
          <h2 className="text-sm font-semibold">Lecture Structure Assets · This project</h2>
        </div>
        <div className="flex flex-wrap gap-2">
          {structureUploadOptions.map((option) => {
            const disabled = !projectReady || busy || !validPages(mode, pageStart, pageEnd);
            const Icon = option.icon === "slides" ? Presentation : FileText;
            return (
              <label
                key={`${option.label}-${option.accept}`}
                className={`inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs transition-colors ${
                  disabled
                    ? "cursor-not-allowed border-surface-border text-gray-600"
                    : "cursor-pointer border-surface-border text-gray-300 hover:border-accent hover:text-accent"
                }`}
              >
                {uploadingLabel === `Uploading ${option.label}` ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Icon className="h-3 w-3" />
                )}
                {option.label}
                <input
                  type="file"
                  className="hidden"
                  accept={option.accept}
                  disabled={disabled}
                  onChange={(event) => onUpload(option, event)}
                />
              </label>
            );
          })}
        </div>
      </div>

      <div className="mt-4 space-y-2 border-t border-surface-border pt-4">
        <PageScope mode={mode} onModeChange={onModeChange} start={pageStart} end={pageEnd} onStart={onPageStartChange} onEnd={onPageEndChange} />
        <p className="text-xs text-gray-400">Applies to the next upload. An optional range improves slide matching when several recordings share one deck.</p>
      </div>

      {structureAssets.length === 0 ? (
        <p className="mt-4 text-xs text-gray-500">
          Add slide decks, exported slide PDFs, or lecture notes to preserve project structure for section inference.
        </p>
      ) : (
        <div className="mt-4 space-y-2">
          {structureAssets.map(asset => (
            <StructureAssetRow key={asset.id} asset={asset} onDelete={onDelete} onScopeUpdate={onScopeUpdate} />
          ))}
        </div>
      )}
    </div>
  );
}

function StructureAssetRow({
  asset,
  onDelete,
  onScopeUpdate,
}: {
  asset: ProjectAsset;
  onDelete: (asset: ProjectAsset) => void;
  onScopeUpdate: (asset: ProjectAsset, mode: PageMode, pageStart: number | null, pageEnd: number | null) => Promise<void>;
}) {
  const userMetadata = (asset.metadata_json.user_metadata || {}) as Record<string, unknown>;
  const [mode, setMode] = useState<PageMode>(userMetadata.slide_page_mode === "entire" ? "entire" : userMetadata.slide_page_start ? "range" : "auto");
  const [feedback, setFeedback] = useState("");
  const [start, setStart] = useState(String(userMetadata.slide_page_start || ""));
  const [end, setEnd] = useState(String(userMetadata.slide_page_end || ""));
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!validPages(mode, start, end)) return;
    setSaving(true);
    setFeedback("");
    try {
      await onScopeUpdate(asset, mode, mode === "range" ? Number(start) : null, mode === "range" ? Number(end) : null);
      setFeedback("Saved");
    } catch (error) {
      setFeedback(api.friendlyErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="rounded-md bg-surface-overlay px-3 py-2 text-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-gray-200">{asset.original_filename}</p>
          <p className="text-xs capitalize text-gray-500">
            {structureAssetLabel(asset)}{asset.document_format ? ` / ${asset.document_format}` : ""}
          </p>
        </div>
        <button onClick={() => onDelete(asset)} className="text-gray-500 hover:text-red-400" aria-label={`Remove ${asset.original_filename}`}>
          <X className="h-4 w-4" />
        </button>
      </div>
      <fieldset disabled={saving} className="mt-2 flex flex-wrap items-end gap-3" onChange={() => setFeedback("")}>
        <legend className="sr-only">{asset.original_filename}</legend>
        <PageScope mode={mode} onModeChange={setMode} start={start} end={end} onStart={setStart} onEnd={setEnd} />
        <button type="button" onClick={() => void save()} disabled={saving || !validPages(mode, start, end)} className="rounded border border-surface-border px-3 py-2 text-sm text-gray-200 hover:border-accent disabled:opacity-50">
          {saving ? "Saving…" : "Save pages"}
        </button>
        <span role="status" className="text-xs text-gray-300">{feedback}</span>
      </fieldset>
    </div>
  );
}

function CourseMaterialsPanel({
  materials,
  materialUploading,
  materialRefreshing,
  feedback,
  indexingUnconfirmed,
  onRefresh,
  onUpload,
  onDelete,
}: {
  materials: MaterialItem[];
  materialUploading: boolean;
  materialRefreshing: boolean;
  feedback: string | null;
  indexingUnconfirmed: boolean;
  onRefresh: () => void;
  onUpload: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div className="rounded-lg border border-surface-border bg-surface-raised p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <BookOpen className="h-4 w-4 shrink-0 text-accent" />
          <h2 className="text-sm font-semibold">Course Materials (RAG Knowledge Base) · Shared library</h2>
        </div>
        <label className="cursor-pointer text-xs text-accent transition-colors hover:text-accent-hover">
          {materialUploading ? (
            <span className="flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> Uploading...</span>
          ) : (
            <span className="flex items-center gap-1"><Upload className="h-3 w-3" /> Add PDF / PPTX / DOCX</span>
          )}
          <input type="file" aria-label="Add course material" className="hidden" accept=".pdf,.pptx,.docx,.txt,.md" onChange={onUpload} disabled={materialUploading} />
        </label>
      </div>

      <p className="mb-2 text-xs leading-5 text-gray-300">These references are shared across projects. Removing one affects the whole library. Add slides under Lecture Structure Assets to use them for this project’s layout.</p>
      <div role="status" aria-live="polite" className="mb-3 text-xs text-gray-400">
        {feedback || (materials.some(material => material.chunk_count <= 0) ? "Awaiting material embedding; indexed chunks will appear when confirmed." : materials.length > 0 ? "Material indexing confirmed." : "")}
      </div>
      {feedback || indexingUnconfirmed ? (
        <button type="button" onClick={onRefresh} disabled={materialRefreshing} className="mb-3 rounded-md border border-surface-border px-3 py-1.5 text-xs text-accent hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50">
          {materialRefreshing ? "Refreshing materials..." : "Refresh materials"}
        </button>
      ) : null}

      {materials.length === 0 ? (
        <p className="text-xs text-gray-500">
          No materials uploaded. Upload lecture notes, slides, or textbook chapters to help the AI understand what content is important.
        </p>
      ) : (
        <div className="space-y-2">
          {materials.map(material => (
            <div key={material.id} className="flex min-w-0 items-center justify-between gap-3 rounded-md bg-surface-overlay px-3 py-2 text-sm">
              <div className="min-w-0 flex-1">
                <span className="break-words text-gray-200 [overflow-wrap:anywhere]">{material.filename}</span>
                <span className="ml-2 text-gray-500">{material.chunk_count > 0 ? `(${material.chunk_count} chunks)` : indexingUnconfirmed ? "(Indexing not yet confirmed)" : "(Awaiting embedding)"}</span>
              </div>
              <button type="button" onClick={() => onDelete(material.id)} aria-label={`Remove ${material.filename}`} className="shrink-0 rounded text-gray-500 hover:text-red-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                <X className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AssetRow({ asset, onDelete }: { asset: ProjectAsset; onDelete: (asset: ProjectAsset) => void }) {
  return (
    <div className="flex items-center justify-between rounded-md bg-surface-overlay px-3 py-2 text-sm">
      <div className="min-w-0">
        <p className="truncate text-gray-200">{asset.original_filename}</p>
        <p className="text-xs capitalize text-gray-500">
          {sourceRoles.has(asset.role) ? sourceAssetLabel(asset) : structureAssetLabel(asset)}
          {asset.document_format ? ` / ${asset.document_format}` : ""}
        </p>
      </div>
      {!asset.is_primary ? (
        <button onClick={() => onDelete(asset)} className="text-gray-500 hover:text-red-400" aria-label={`Remove ${asset.original_filename}`}>
          <X className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  );
}

function videoToUploaded(video?: Video | null): UploadedVideo | null {
  if (!video) return null;
  return {
    id: video.id,
    filename: video.original_filename,
    projectId: video.project_id,
  };
}

function isProjectNotFoundError(error: unknown) {
  const message = String(error instanceof Error ? error.message : error || "");
  return message.includes("404") && message.toLowerCase().includes("project not found");
}

function drawStudioFrame(
  ctx: CanvasRenderingContext2D,
  screenVideo: HTMLVideoElement,
  cameraVideo: HTMLVideoElement,
  width: number,
  height: number,
  settings: StudioSettings,
) {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width, height);

  if (settings.layout === "camera_full") {
    drawVideoCover(ctx, cameraVideo, 0, 0, width, height);
    return;
  }

  if (settings.layout === "side_by_side") {
    const screenWidth = Math.round(width * 0.64);
    drawVideoContain(ctx, screenVideo, 0, 0, screenWidth, height);
    drawVideoCover(ctx, cameraVideo, screenWidth, 0, width - screenWidth, height);
    return;
  }

  drawVideoContain(ctx, screenVideo, 0, 0, width, height);
  if (settings.layout === "screen_only") return;

  const overlay = overlayCanvasRect(settings.overlay, width, height);
  ctx.fillStyle = "rgba(0,0,0,0.68)";
  ctx.fillRect(overlay.x - 8, overlay.y - 8, overlay.width + 16, overlay.height + 16);
  drawVideoCover(ctx, cameraVideo, overlay.x, overlay.y, overlay.width, overlay.height);
}

function drawVideoContain(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  if (video.readyState < 2) return;
  const sourceWidth = video.videoWidth || width;
  const sourceHeight = video.videoHeight || height;
  const scale = Math.min(width / sourceWidth, height / sourceHeight);
  const drawWidth = sourceWidth * scale;
  const drawHeight = sourceHeight * scale;
  const drawX = x + (width - drawWidth) / 2;
  const drawY = y + (height - drawHeight) / 2;
  ctx.drawImage(video, drawX, drawY, drawWidth, drawHeight);
}

function drawVideoCover(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  if (video.readyState < 2) return;
  const sourceWidth = video.videoWidth || width;
  const sourceHeight = video.videoHeight || height;
  const scale = Math.max(width / sourceWidth, height / sourceHeight);
  const cropWidth = width / scale;
  const cropHeight = height / scale;
  const sx = Math.max(0, (sourceWidth - cropWidth) / 2);
  const sy = Math.max(0, (sourceHeight - cropHeight) / 2);
  ctx.drawImage(video, sx, sy, cropWidth, cropHeight, x, y, width, height);
}

function overlayCanvasRect(overlay: StudioOverlaySettings, canvasWidth: number, canvasHeight: number) {
  const width = Math.round(canvasWidth * overlay.sizePercent / 100);
  const height = Math.round(width * 9 / 16);
  const maxX = canvasWidth - width;
  const maxY = canvasHeight - height;
  return {
    x: Math.round(Math.min(maxX, Math.max(0, canvasWidth * overlay.xPercent / 100))),
    y: Math.round(Math.min(maxY, Math.max(0, canvasHeight * overlay.yPercent / 100))),
    width,
    height,
  };
}

function overlayPreviewStyle(overlay: StudioOverlaySettings): CSSProperties {
  return {
    left: `${overlay.xPercent}%`,
    top: `${overlay.yPercent}%`,
    width: `${overlay.sizePercent}%`,
    aspectRatio: "16 / 9",
  };
}

function clampPercent(value: number, min: number, max: number): number {
  return Math.round(Math.min(max, Math.max(min, value)) * 10) / 10;
}

function preferredMimeType(assetType: ProjectAssetUploadType): string {
  const candidates = assetType === "audio"
    ? ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/webm"]
    : ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  return candidates.find(candidate => MediaRecorder.isTypeSupported(candidate)) ?? "";
}
