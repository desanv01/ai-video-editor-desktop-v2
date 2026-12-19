import { ElectronSetup } from "./electron/ElectronSetup";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { UploadPanel } from "./components/UploadPanel";
import { ProcessingView } from "./components/ProcessingView";
import { ReviewEditor } from "./components/ReviewEditor";
import { MainSettingsPanel } from "./components/MainSettingsPanel";
import { TranscriptionSettingsPanel } from "./components/TranscriptionSettingsPanel";
import { ProjectDashboard } from "./components/ProjectDashboard";
import { DesktopV2ErrorBoundary, DesktopV2Shell } from "./components/DesktopV2Shell";
import { DesktopComponentManagementDialog } from "./components/DesktopComponentManagementDialog";
import { resolveAppRoute } from "./desktopV2";
import { FolderOpen, Settings } from "lucide-react";
import type { AppSettings, Project, Video } from "./types/api";
import * as api from "./lib/api";
import { defaultAppSettings, readDismissedTours, readWorkspacePreferences, storeDismissedTours } from "./workspacePreferences";

type View = "dashboard" | "upload" | "processing" | "review";

type DashboardContinueTarget = {
  project: Project;
  video: Video | null;
  nextView: "upload" | "processing" | "review";
};

type AppRoute = {
  view: View;
  projectId: string | null;
  videoId: string | null;
};

export default function App() {
  useLayoutEffect(() => {
    document.documentElement.dataset.motion = localStorage.getItem("aivora-motion") || "on";
  }, []);
  return window.aiveDesktop ? <ElectronSetup><BrowserEditorApp /></ElectronSetup> : <LegacyApp />; }
function LegacyApp() {
  const [isTauriRuntime, setIsTauriRuntime] = useState<boolean | null>(null);
  const [nativeEngineReady, setNativeEngineReady] = useState(false);
  const handleEngineReady = useCallback(() => setNativeEngineReady(true), []);

  useEffect(() => {
    let cancelled = false;
    void api.isTauriDesktopRuntime().then(isTauri => {
      if (!cancelled) setIsTauriRuntime(isTauri);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (isTauriRuntime === null) return <RuntimeDetectionScreen />;
  return resolveAppRoute(isTauriRuntime) === "desktop-v2-shell"
    ? <DesktopV2ErrorBoundary>
      {nativeEngineReady
        ? <BrowserEditorApp nativeMode />
        : <DesktopV2Shell onEngineReady={handleEngineReady} />}
    </DesktopV2ErrorBoundary>
    : <BrowserEditorApp />;
}
function RuntimeDetectionScreen() {
  return (
    <div className="flex h-dvh items-center justify-center bg-surface text-gray-300">
      <div className="rounded-xl border border-surface-border bg-surface-raised px-5 py-4 text-sm">Preparing Aivora…</div>
    </div>
  );
}
export function BrowserEditorApp({ nativeMode = false }: { nativeMode?: boolean }) {
  const [preferences, setPreferences] = useState(() => window.aiveDesktop ? readWorkspacePreferences() : defaultAppSettings());
  const [dismissedTours, setDismissedTours] = useState(() => window.aiveDesktop ? readDismissedTours() : []);
  const [view, setView] = useState<View>("dashboard");
  const [videoId, setVideoId] = useState<string | null>(null);
  const [videoFilename, setVideoFilename] = useState<string>("");
  const [selectedVideo, setSelectedVideo] = useState<Video | null>(null);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [connectionChecks, setConnectionChecks] = useState<Record<string, boolean>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nativeModelsOpen, setNativeModelsOpen] = useState(false);
  const [restoreNativeModelsFocus, setRestoreNativeModelsFocus] = useState(false);
  const [desktopManagementOpen, setDesktopManagementOpen] = useState(false);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const settingsReturnFocusRef = useRef<HTMLElement | null>(null);
  const ordinarySettingsCloseRef = useRef(false);
  const onPreferencesSaved = (settings: AppSettings, resetTours: boolean) => {
    if (!window.aiveDesktop) return;
    setPreferences(settings);
    if (resetTours) {
      storeDismissedTours([]);
      setDismissedTours([]);
    }
  };
  useLayoutEffect(() => {
    if (!window.aiveDesktop) return;
    const root = document.documentElement;
    const systemTheme = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const light = preferences.appearance_theme === "light" || (preferences.appearance_theme === "system" && systemTheme.matches);
      root.dataset.workspaceTheme = light ? "light" : "dark";
      root.dataset.workspaceDensity = preferences.interface_density === "compact" ? "compact" : "comfortable";
    };
    apply();
    systemTheme.addEventListener("change", apply);
    return () => systemTheme.removeEventListener("change", apply);
  }, [preferences.appearance_theme, preferences.interface_density]);
  const showTour = Boolean(window.aiveDesktop && preferences.guided_tours_enabled && !dismissedTours.includes(view) && (view === "dashboard" || view === "review"));
  const dismissTour = () => {
    const next = [...dismissedTours, view];
    storeDismissedTours(next);
    setDismissedTours(next);
  };
  const openSettings = () => {
    if (!settingsOpen && !nativeModelsOpen) {
      settingsReturnFocusRef.current = document.activeElement instanceof HTMLElement
        && document.activeElement !== document.body ? document.activeElement : settingsTriggerRef.current;
    }
    ordinarySettingsCloseRef.current = false;
    setRestoreNativeModelsFocus(false);
    setSettingsOpen(true);
  };
  const closeSettings = () => {
    ordinarySettingsCloseRef.current = true;
    setRestoreNativeModelsFocus(false);
    setSettingsOpen(false);
  };
  useLayoutEffect(() => {
    if (settingsOpen || nativeModelsOpen || !ordinarySettingsCloseRef.current) return;
    ordinarySettingsCloseRef.current = false;
    const trigger = settingsReturnFocusRef.current;
    settingsReturnFocusRef.current = null;
    if (trigger?.isConnected && !trigger.matches(":disabled")
      && !trigger.closest('[hidden], [inert], [aria-hidden="true"]')
      && trigger.getClientRects().length > 0) trigger.focus();
  }, [settingsOpen, nativeModelsOpen]);
  useEffect(() => {
    setRestoreNativeModelsFocus(false);
    settingsReturnFocusRef.current = null;
    ordinarySettingsCloseRef.current = false;
  }, [view]);
  useEffect(() => {
    (async () => {
      try {
        api.setNativeBridgeEnabled(nativeMode);
        if (!nativeMode && !window.aiveDesktop) {
          const { invoke } = await import("@tauri-apps/api/core");
          const settings = await invoke<{ backend_url?: string }>("load_settings");
          if (settings?.backend_url) api.setBaseUrl(settings.backend_url);
        }
      } catch {
        // Browser dev mode uses the default localhost backend.
      }

      await restoreRouteFromHash();
    })();
  }, [nativeMode]);

  const restoreRouteFromHash = async () => {
    const route = parseRouteHash();
    if (!route || route.view === "dashboard") return;

    try {
      const video = route.videoId ? await api.getVideo(route.videoId) : null;
      const projectId = route.projectId ?? video?.project_id ?? null;
      const project = projectId ? await api.getProject(projectId) : null;

      if (route.view !== "upload" && !video) return;
      if (route.view === "upload" && !project) return;

      setSelectedProject(project);
      setSelectedVideo(video);
      setVideoId(video?.id ?? null);
      setVideoFilename(video?.original_filename ?? project?.title ?? "");
      setView(route.view);
    } catch {
      replaceRouteHash("dashboard", null, null);
    }
  };

  const handleUpload = (id: string, filename: string) => {
    setVideoId(id);
    setVideoFilename(filename);
    setSelectedVideo(null);
    setView("processing");
    replaceRouteHash("processing", selectedProject?.id ?? null, id);
  };

  const handleProcessingComplete = () => {
    setView("review");
    replaceRouteHash("review", selectedProject?.id ?? selectedVideo?.project_id ?? null, videoId);
  };

  const handleBackToDashboard = () => {
    if (view === "review" && !window.dispatchEvent(new Event("aivora:before-leave-editor", { cancelable: true }))) return;
    setVideoId(null);
    setVideoFilename("");
    setSelectedVideo(null);
    setSelectedProject(null);
    setView("dashboard");
    replaceRouteHash("dashboard", null, null);
  };

  const handleDashboardContinue = ({ project, video, nextView }: DashboardContinueTarget) => {
    setSelectedProject(project);
    setSelectedVideo(video);
    setVideoId(video?.id ?? null);
    setVideoFilename(video?.original_filename ?? project.title);
    setView(nextView);
    replaceRouteHash(nextView, project.id, video?.id ?? null);
  };

  const handleProjectResolved = (project: Project) => {
    setSelectedProject(project);
    replaceRouteHash(view, project.id, videoId);
  };

  return (
    <div className="h-dvh min-w-0 flex flex-col bg-surface overflow-hidden text-gray-100">
      <header className="workspace-header flex flex-wrap items-center gap-3 px-4 py-2 bg-surface-raised border-b border-surface-border shrink-0">
        <button
          type="button"
          onClick={handleBackToDashboard}
          className="group inline-flex min-h-11 shrink-0 items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-surface-overlay focus:outline-none focus:ring-1 focus:ring-accent"
          aria-label="Go to project dashboard"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-accent/15 text-accent ring-1 ring-accent/30 transition-colors group-hover:bg-accent/20">
            <img src="/aivora-mark.svg" alt="" aria-hidden="true" className="h-6 w-6" />
          </span>
          <span className="text-sm font-semibold text-gray-100">Aivora</span>
        </button>
        <div className="min-w-0 flex-1">
          {selectedProject && (
            <span className="inline-flex max-w-full items-center gap-2 rounded border border-surface-border bg-surface px-2 py-1 text-xs text-gray-300">
              <FolderOpen className="h-3.5 w-3.5" />
              <span className="truncate" title={selectedProject.title}>{selectedProject.title}</span>
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-gray-400">
          {videoFilename && (
            <span className="workspace-filename max-w-48 truncate rounded bg-surface px-2 py-1" title={videoFilename}>{videoFilename}</span>
          )}
          <button
            type="button"
            ref={settingsTriggerRef}
            onClick={openSettings}
            className="inline-flex min-h-11 items-center gap-2 rounded-md border border-surface-border px-3 py-2 transition-colors hover:bg-surface-overlay hover:text-gray-200"
          >
            <Settings className="w-3.5 h-3.5" />
            Settings
          </button>
          {nativeMode && (
            <button
              type="button"
              onClick={() => setDesktopManagementOpen(true)}
              className="inline-flex min-h-11 items-center gap-2 rounded-md border border-surface-border px-3 py-2 text-gray-400 transition-colors hover:bg-surface-overlay hover:text-gray-200 focus:outline-none focus:ring-1 focus:ring-accent"
            >
              Desktop components
            </button>
          )}
          {view !== "dashboard" && (
            <button
              onClick={handleBackToDashboard}
              className="inline-flex min-h-11 items-center gap-2 rounded-md border border-surface-border px-3 py-2 hover:bg-surface-overlay hover:text-gray-200 transition-colors"
            >
              Projects
            </button>
          )}
        </div>
      </header>

      {showTour && (
        <aside aria-label="Workspace tour" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-surface-border bg-surface-raised px-4 py-2 text-sm text-gray-200">
          {view === "dashboard"
            ? "Projects keep your main video, supporting materials, and edits together."
            : "Use the stage bar to move from transcription and cleanup to layout and export."}
          <button type="button" onClick={dismissTour} className="min-h-11 rounded-md border border-surface-border px-3 text-accent">Dismiss tour</button>
        </aside>
      )}
      <main id="workspace-content" className="min-h-0 min-w-0 flex-1 overflow-hidden">
        {view === "dashboard" && (
          <ProjectDashboard onContinue={handleDashboardContinue} showContextHints={Boolean(window.aiveDesktop && preferences.guided_hints_enabled)} />
        )}
        {view === "upload" && (
          <UploadPanel
            onOpenSettings={openSettings}
            connectionChecks={connectionChecks}
            settingsOpen={settingsOpen || nativeModelsOpen}
            project={selectedProject}
            existingVideo={selectedVideo}
            onUpload={handleUpload}
            onProjectResolved={handleProjectResolved}
          />
        )}
        {view === "processing" && videoId && (
          <ProcessingView
            key={videoId}
            onOpenSettings={openSettings}
            onBack={handleBackToDashboard}
            videoId={videoId}
            onComplete={handleProcessingComplete}
          />
        )}
        {view === "review" && videoId && (
          <ReviewEditor
            projectName={selectedProject?.title}
            videoId={videoId}
            videoFilename={videoFilename}
            onOpenSettings={openSettings}
          />
        )}
      </main>

      <MainSettingsPanel
        isOpen={settingsOpen && !nativeModelsOpen}
        onClose={closeSettings}
        onPreferencesSaved={onPreferencesSaved}
        onConnectionCheck={(provider, passed) => setConnectionChecks(previous => {
          const updated = { ...previous };
          if (passed === null) delete updated[provider];
          else updated[provider] = passed;
          return updated;
        })}
        restoreNativeModelsFocus={restoreNativeModelsFocus}
        onNativeModelsFocusRestored={() => setRestoreNativeModelsFocus(false)}
        onManageNativeModels={window.aiveDesktop ? () => {
          ordinarySettingsCloseRef.current = false;
          setRestoreNativeModelsFocus(false);
          setSettingsOpen(false);
          setNativeModelsOpen(true);
        } : undefined}
      />
      {window.aiveDesktop && (
        <TranscriptionSettingsPanel
          isOpen={nativeModelsOpen}
          onClose={() => {
            setNativeModelsOpen(false);
            setRestoreNativeModelsFocus(true);
            setSettingsOpen(true);
          }}
        />
      )}
      {nativeMode && desktopManagementOpen && (
        <DesktopComponentManagementDialog onClose={() => setDesktopManagementOpen(false)} />
      )}
    </div>
  );
}

function parseRouteHash(): AppRoute | null {
  const hash = window.location.hash.replace(/^#\/?/, "");
  if (!hash) return null;

  const [path, query = ""] = hash.split("?");
  const parts = path.split("/").filter(Boolean);
  const params = new URLSearchParams(query);
  const view = parts[0] as View | undefined;

  if (view === "dashboard") {
    return { view, projectId: null, videoId: null };
  }

  if (view === "upload" || view === "processing" || view === "review") {
    return {
      view,
      projectId: params.get("projectId"),
      videoId: params.get("videoId"),
    };
  }

  return null;
}

function replaceRouteHash(view: View, projectId: string | null, videoId: string | null) {
  if (view === "dashboard") {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    return;
  }

  const params = new URLSearchParams();
  if (projectId) params.set("projectId", projectId);
  if (videoId) params.set("videoId", videoId);
  const query = params.toString();
  window.history.replaceState(null, "", `#/${view}${query ? `?${query}` : ""}`);
}

