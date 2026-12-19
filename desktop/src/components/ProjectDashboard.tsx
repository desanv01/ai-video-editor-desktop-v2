import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CircleDashed,
  Edit3,
  FileVideo,
  FolderOpen,
  HardDrive,
  LayoutDashboard,
  Loader2,
  MonitorPlay,
  Plus,
  RefreshCcw,
  Search,
  SlidersHorizontal,
  Settings2,
  Sparkles,
  Trash2,
} from "lucide-react";
import { getProjectImport, reconcilePrimaryImport, useActivityRevision, useImportRevision, useProjectImport, useSharedLibraryImport } from "../lib/importManager";
import { DocumentActivity, ImportActivity, isUnfinished } from "./ImportActivity";
import * as api from "../lib/api";
import type { Project, ProjectCreateRequest, ProjectSourceMode, ProjectStatus, ProductReadiness, Video } from "../types/api";
import { filterAndSortProjects, type DashboardSort } from "../lib/dashboardModel";
import { legacyToWorkflowState, waitingForTranscription, workflowLabel, workflowNextAction, workflowProgress } from "../lib/workflow";

type ContinueTarget = {
  project: Project;
  video: Video | null;
  nextView: "upload" | "processing" | "review";
};

interface Props {
  onContinue: (target: ContinueTarget) => void;
  showContextHints?: boolean;
}

type ProjectTypeOption = {
  value: string;
  label: string;
  description: string;
};

const PROJECT_TYPES: ProjectTypeOption[] = [
  { value: "lecture", label: "Lecture", description: "Single class recording or seminar" },
  { value: "mooc", label: "MOOC", description: "Structured online course lesson" },
  { value: "tutorial", label: "Tutorial", description: "Screen-led walkthrough" },
  { value: "workshop", label: "Workshop", description: "Long-form practical session" },
];

const STATUS_META: Record<ProjectStatus, { label: string; className: string; icon: typeof CircleDashed }> = {
  draft: { label: "Draft", className: "border-gray-500/40 bg-gray-500/10 text-gray-300", icon: CircleDashed },
  importing: { label: "Importing", className: "border-sky-400/40 bg-sky-500/10 text-sky-200", icon: Loader2 },
  ready: { label: "Ready", className: "border-emerald-400/40 bg-emerald-500/10 text-emerald-200", icon: CheckCircle2 },
  processing: { label: "Processing", className: "border-sky-400/40 bg-sky-500/10 text-sky-200", icon: Loader2 },
  awaiting_review: { label: "Review needed", className: "border-amber-400/40 bg-amber-500/10 text-amber-200", icon: Sparkles },
  completed: { label: "Rendered", className: "border-emerald-400/40 bg-emerald-500/10 text-emerald-200", icon: CheckCircle2 },
  archived: { label: "Archived", className: "border-gray-500/40 bg-gray-500/10 text-gray-400", icon: FolderOpen },
  failed: { label: "Failed", className: "border-red-400/40 bg-red-500/10 text-red-200", icon: AlertCircle },
};

const BUSY_VIDEO_STATUSES = new Set(["processing", "transcribing", "analyzing", "planning", "rendering"]);

export function ProjectDashboard({ onContinue, showContextHints = !window.aiveDesktop }: Props) {
  const importRevision = useImportRevision();
  const activityRevision = useActivityRevision();
  const { mutation: library } = useSharedLibraryImport();
  const continuationSequence = useRef(0);
  const [projects, setProjects] = useState<Project[]>([]);
  const [videos, setVideos] = useState<Video[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [retryingProjectId, setRetryingProjectId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | ProjectStatus>("all");
  const [sort, setSort] = useState<DashboardSort>("updated");
  const [systemReadiness, setSystemReadiness] = useState<ProductReadiness | null>(null);
  const [videoProgress, setVideoProgress] = useState<Record<string, number | undefined>>({});
  const [newProject, setNewProject] = useState<ProjectCreateRequest>({
    title: "",
    description: "",
    source_mode: "single_video",
    project_type: "lecture",
    metadata: { dashboard_created: true },
  });

  const dashboardVersion = useRef(0);
  const reconciledProjects = useRef(new Set<string>());
  const [jobLabels, setJobLabels] = useState<Record<string, string>>({});
  const activeIds = videos.filter(v => BUSY_VIDEO_STATUSES.has(v.status)).map(v => v.id).sort().join(",");
  useEffect(() => {
    if (!activeIds) return;
    let disposed = false;
    let pending = false;
    let timer: number | undefined;
    const tick = async () => {
      if (disposed || pending || document.hidden) return;
      window.clearTimeout(timer);
      pending = true;
      const version = dashboardVersion.current;
      const current = () => !disposed && version === dashboardVersion.current;
      try {
        await Promise.all(activeIds.split(",").map(async id => {
          try {
            const s = await api.getProcessingStatus(id);
            if (!current() || s.video_id !== id) return;
            const render = s.render_job;
            const exporting = !!render && ["running", "queued", "cancel_requested"].includes(render.status);
            const cancelled = s.job?.state === "cancelled" || (render?.status === "cancelled" && s.status !== "processing" && s.status !== "transcribing");
            const label = exporting ? (render.status === "queued" ? "Queued for export" : render.status === "cancel_requested" ? "Cancelling export" : render.phase_label || "Rendering") : s.current_step_label;
            setJobLabels(old => ({ ...old, [id]: label }));
            const percent = exporting ? render.progress_percent : waitingForTranscription(s) ? undefined : s.progress_percent;
            setVideoProgress(old => ({ ...old, [id]: percent }));
            setVideos(old => old.map(v => v.id !== id ? v : {
              ...v, status: exporting ? "rendering" : s.status,
              workflow_state: cancelled ? "cancelled" : s.workflow_state,
              updated_at: (exporting && render.updated_at) || s.updated_at || v.updated_at,
            }));
          } catch {
            if (current()) setJobLabels(old => ({ ...old, [id]: "Waiting for an update" }));
          }
        }));
      } finally {
        pending = false;
        if (!disposed && !document.hidden) timer = window.setTimeout(tick, 1800);
      }
    };
    const resume = () => { if (!document.hidden) void tick(); };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    timer = window.setTimeout(tick, 1200);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
    };
  }, [activeIds]);
  const loadDashboard = useCallback(async () => {
    const version = ++dashboardVersion.current;
    const timer = window.setTimeout(() => {
      if (version !== dashboardVersion.current) return;
      ++dashboardVersion.current;
      setLoading(false);
      setError("Projects took too long to load. Refresh to try again.");
    }, 12000);
    setLoading(true);
    setError(null);
    try {
      // Auxiliary health and job checks must never hold the project list open.
      void api.getProductReadiness().then(readiness => {
        if (version === dashboardVersion.current) setSystemReadiness(readiness);
      }).catch(() => {
        if (version === dashboardVersion.current) setSystemReadiness(null);
      });
      const [projectList, videoList] = await Promise.all([api.listProjects(), api.listVideos()]);
      if (version !== dashboardVersion.current) return;
      window.clearTimeout(timer);
      setLoading(false);
      setProjects(projectList);
      setVideos(videoList);
      const jobs = videoList.filter(video => BUSY_VIDEO_STATUSES.has(video.status) || video.status === "failed");
      for (let index = 0; index < jobs.length && version === dashboardVersion.current; index += 3) {
        await Promise.all(jobs.slice(index, index + 3).map(async video => {
          try {
            const status = await api.getProcessingStatus(video.id);
            if (version !== dashboardVersion.current) return;
            if (status.job?.state === "cancelled") {
              setVideos(previous => previous.map(item => item.id === video.id ? { ...item, workflow_state: "cancelled" } : item));
            }
            setVideoProgress(previous => ({ ...previous, [video.id]: waitingForTranscription(status) ? undefined : status.progress_percent }));
          } catch {
            // The project remains usable if its background status cannot be refreshed.
          }
        }));
      }
    } catch (err) {
      if (version === dashboardVersion.current) setError(api.friendlyErrorMessage(err));
    } finally {
      window.clearTimeout(timer);
      if (version === dashboardVersion.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard();
    return () => { ++dashboardVersion.current; };
  }, [loadDashboard, importRevision]);

  useEffect(() => {
    // Cold starts may have a staged upload with no video record yet.
    let active = true;
    void (async () => {
      for (const project of projects) {
        if (!active) break;
        if (!reconciledProjects.current.has(project.id) && getProjectImport(project.id).primary.phase === "idle") {
          reconciledProjects.current.add(project.id);
          await reconcilePrimaryImport(project.id).catch(() => {});
        }
      }
    })();
    return () => { active = false; };
  }, [projects]);

  useEffect(() => () => {
    continuationSequence.current += 1;
  }, []);

  const projectsById = useMemo(() => new Map(projects.map(project => [project.id, project])), [projects]);
  const videosByProject = useMemo(() => {
    const grouped = new Map<string, Video[]>();
    videos.forEach((video) => {
      if (!video.project_id) return;
      const list = grouped.get(video.project_id) ?? [];
      list.push(video);
      grouped.set(video.project_id, list);
    });
    return grouped;
  }, [videos]);

  const { filteredProjects, activeProjectCount, reviewProjectCount } = useMemo(() => {
    const linked = new Map(videosByProject);
    const withActivity = projects.map(project => {
      const { primary, assetMutation } = getProjectImport(project.id);
      if ((!isUnfinished(primary) || primary.phase === "checking") && !assetMutation.pending) return project;
      linked.delete(project.id);
      return { ...project, status: "importing" as const };
    });
    const statuses = withActivity.map(p => effectiveProjectStatus(p, linked.get(p.id)?.[0] ?? null));
    return {
      filteredProjects: filterAndSortProjects(withActivity, linked, query, statusFilter, sort),
      activeProjectCount: statuses.filter(status => status !== "archived" && status !== "completed").length,
      reviewProjectCount: statuses.filter(status => status === "awaiting_review").length,
    };
  }, [projects, videosByProject, query, sort, statusFilter, activityRevision]);
  const multiSourceCount = projects.filter(project => project.source_mode === "multi_source").length;

  const handleCreateProject = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = newProject.title.trim();
    if (!title) return;

    setCreating(true);
    setError(null);
    try {
      const created = await api.createProject({
        ...newProject,
        title,
        description: newProject.description?.trim() || null,
      });
      setProjects(prev => [created, ...prev]);
      setNewProject(prev => ({ ...prev, title: "", description: "" }));
      onContinue({ project: created, video: null, nextView: "upload" });
    } catch (err) {
      setError(api.friendlyErrorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const continueProject = async (project: Project) => {
    const sequence = ++continuationSequence.current;
    let linkedVideo = videosByProject.get(project.id)?.[0] ?? null;
    const { primary, assetMutation } = getProjectImport(project.id);
    if ((isUnfinished(primary) && primary.phase !== "checking") || assetMutation.pending ||
        (!linkedVideo && (assetMutation.error || primary.error)) ||
        (primary.result && primary.result.id !== linkedVideo?.id)) {
      onContinue({ project, video: null, nextView: "upload" });
      return;
    }
    if (!linkedVideo) {
      onContinue({ project, video: null, nextView: "upload" });
      return;
    }

    if (linkedVideo.workflow_state === "cancelled") {
      onContinue({ project, video: linkedVideo, nextView: "processing" });
      return;
    }
    if (linkedVideo.status === "failed") {
      setError(null);
      try {
        linkedVideo = await api.getVideo(linkedVideo.id);
      } catch (err) {
        if (sequence === continuationSequence.current) setError(api.friendlyErrorMessage(err));
        return;
      }
      if (sequence !== continuationSequence.current) return;
      if (linkedVideo.status === "failed" && "edit_plan" in linkedVideo &&
          linkedVideo.edit_plan !== null && typeof linkedVideo.edit_plan === "object" &&
          !Array.isArray(linkedVideo.edit_plan)) {
        onContinue({ project, video: linkedVideo, nextView: "review" });
        return;
      }
    }

    if (linkedVideo.status === "awaiting_review" || linkedVideo.status === "completed") {
      onContinue({ project, video: linkedVideo, nextView: "review" });
      return;
    }

    if (linkedVideo.status === "rendering") {
      onContinue({ project, video: linkedVideo, nextView: "review" });
      return;
    }

    if (linkedVideo.status === "failed" || BUSY_VIDEO_STATUSES.has(linkedVideo.status)) {
      onContinue({ project, video: linkedVideo, nextView: "processing" });
      return;
    }

    onContinue({ project, video: linkedVideo, nextView: "upload" });
  };

  const renameDialog = useRef<HTMLDialogElement>(null);
  const [renameTarget, setRenameTarget] = useState<Project | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [renameError, setRenameError] = useState("");
  const savingRename = useRef(false);
  const renameProject = (project: Project) => {
    setRenameTarget(project);
    setNewTitle(project.title);
    setRenameError("");
    renameDialog.current?.showModal();
    requestAnimationFrame(() => renameDialog.current?.querySelector("input")?.select());
  };
  const saveName = async () => {
    if (!renameTarget || savingRename.current) return;
    const title = newTitle.trim();
    if (!title || /[\x00-\x1f\x7f]/.test(title)) {
      setRenameError("Enter a project name without control characters.");
      return;
    }
    if (title === renameTarget.title) { renameDialog.current?.close(); return; }
    savingRename.current = true;
    setRenamingProjectId(renameTarget.id);
    setRenameError("");
    try {
      const updated = await api.updateProject(renameTarget.id, { title });
      setProjects(prev => prev.map(item => item.id === updated.id ? updated : item));
      renameDialog.current?.close();
      void loadDashboard();
    } catch (err) {
      setRenameError(api.friendlyErrorMessage(err));
    } finally {
      savingRename.current = false;
      setRenamingProjectId(null);
    }
  };

  const deleteProject = async (project: Project) => {
    const { primary, assetMutation } = getProjectImport(project.id);
    if (isUnfinished(primary) || assetMutation.pending || project.status === "importing") return;
    const confirmed = window.confirm(`Delete "${project.title}" and its linked videos, sources, and generated artifacts?`);
    if (!confirmed) return;

    setDeletingProjectId(project.id);
    setError(null);
    try {
      await api.deleteProject(project.id);
      setProjects(prev => prev.filter(item => item.id !== project.id));
      void loadDashboard();
      setVideos(prev => prev.filter(video => video.project_id !== project.id));
    } catch (err) {
      setError(api.friendlyErrorMessage(err));
    } finally {
      setDeletingProjectId(null);
    }
  };

  const retryProject = async (project: Project) => {
    const linkedVideo = videosByProject.get(project.id)?.[0] ?? null;
    if (!linkedVideo) return;
    setRetryingProjectId(project.id);
    setError(null);
    try {
      await api.retryVideoProcessing(linkedVideo.id);
      await loadDashboard();
      onContinue({ project, video: linkedVideo, nextView: "processing" });
    } catch (err) {
      setError(api.friendlyErrorMessage(err));
    } finally {
      setRetryingProjectId(null);
    }
  };

  return (
    <div className="h-full min-w-0 overflow-auto bg-surface text-gray-100">
      <dialog ref={renameDialog} aria-labelledby="rename-heading" onClose={() => setRenameTarget(null)}
        onCancel={e => { if (savingRename.current) e.preventDefault(); }}
        className="m-auto w-[min(26rem,94vw)] rounded-xl border border-surface-border bg-surface-raised p-6 text-gray-100 shadow-2xl backdrop:bg-black/60">
        <form onSubmit={e => { e.preventDefault(); void saveName(); }}>
          <h2 id="rename-heading" className="text-lg font-semibold">Rename project</h2>
          <label htmlFor="new-title" className="mb-2 mt-4 block text-sm">Project name</label>
          <input id="new-title" value={newTitle} maxLength={160} required disabled={!!renamingProjectId}
            onChange={e => { setNewTitle(e.target.value); setRenameError(""); }}
            className="w-full rounded-md border border-surface-border bg-surface p-3 focus:outline-accent" />
          {renameError && <p role="alert" className="mt-2 text-sm text-red-300">{renameError}</p>}
          <div className="mt-5 flex justify-end gap-3">
            <button type="button" className="px-4 py-3" disabled={!!renamingProjectId} onClick={() => renameDialog.current?.close()}>Cancel</button>
            <button className="rounded-md bg-accent px-5 py-3 font-semibold text-white disabled:opacity-50" disabled={!!renamingProjectId || !newTitle.trim()}>{renamingProjectId ? "Saving…" : "Save"}</button>
          </div>
        </form>
      </dialog>
      <div className="dashboard-layout grid min-h-full min-w-0">
        <section className="dashboard-projects flex min-h-0 min-w-0 flex-col border-surface-border">
          <div className="border-b border-surface-border px-4 py-4 lg:px-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-gray-500">
                  <LayoutDashboard className="h-3.5 w-3.5" />
                  Project Dashboard
                </div>
                <h2 className="mt-2 text-2xl font-semibold tracking-normal text-white">Your editing workspaces</h2>
              </div>
              <button
                type="button"
                onClick={() => void loadDashboard()}
                disabled={loading}
                className="inline-flex min-h-11 items-center gap-2 rounded-md border border-surface-border px-3 py-2 text-sm text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
              >
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCcw className="h-4 w-4" />}
                Refresh
              </button>
            </div>

            <div className="mt-4 grid grid-cols-3 gap-2">
              <MetricTile label="Active" value={activeProjectCount} accent="text-sky-200" />
              <MetricTile label="Ready to review" value={reviewProjectCount} accent="text-amber-200" />
              <MetricTile label="Multi-source" value={multiSourceCount} accent="text-emerald-200" />
            </div>

            <DocumentActivity mutation={library} />
            <ReadinessSummary readiness={systemReadiness} />
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-surface-border px-4 py-3 lg:px-6">
            <div className="relative min-w-[10rem] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="Search projects"
                placeholder="Search projects"
                className="min-h-11 w-full rounded-md border border-surface-border bg-surface-raised pl-9 pr-3 text-sm text-gray-100 outline-none transition-colors placeholder:text-gray-600 focus:border-accent"
              />
            </div>
            <label className="inline-flex h-10 items-center gap-2 rounded-md border border-surface-border bg-surface-raised px-2 text-xs text-gray-400">
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span className="sr-only">Filter projects</span>
              <select value={statusFilter} onChange={event => setStatusFilter(event.target.value as "all" | ProjectStatus)} className="bg-transparent text-gray-300 outline-none">
                <option value="all">All statuses</option>
                <option value="draft">Needs source</option>
                <option value="importing">Importing</option>
                <option value="processing">Processing</option>
                <option value="awaiting_review">Review</option>
                <option value="failed">Needs attention</option>
                <option value="completed">Completed</option>
              </select>
            </label>
            <label className="inline-flex h-10 items-center gap-2 rounded-md border border-surface-border bg-surface-raised px-2 text-xs text-gray-400">
              <span className="sr-only">Sort projects</span>
              <select value={sort} onChange={event => setSort(event.target.value as DashboardSort)} className="bg-transparent text-gray-300 outline-none">
                <option value="updated">Recently updated</option>
                <option value="created">Recently created</option>
                <option value="title">Title A-Z</option>
              </select>
            </label>
          </div>

          {error ? (
            <div className="mx-6 mt-4 flex items-start gap-3 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-auto">
            {loading && !projects.length ? (
              <div className="flex h-full items-center justify-center text-sm text-gray-400">
                <Loader2 className="mr-2 h-4 w-4 animate-spin text-accent" />
                Loading projects
              </div>
            ) : error && projects.length === 0 ? (
              <button type="button" className="m-6 text-sm text-accent underline" onClick={() => void loadDashboard()}>Retry loading projects</button>
            ) : filteredProjects.length === 0 ? (
              <EmptyProjectState hasQuery={Boolean(query.trim())} />
            ) : (
              <div className="space-y-2 p-3 lg:p-4">
                {filteredProjects.map((item) => {
                  const project = projectsById.get(item.id) ?? item;
                  const linkedVideo = videosByProject.get(project.id)?.[0] ?? null;
                  return (
                    <ProjectRow
                      key={project.id}
                      project={project}
                      video={linkedVideo}
                      onContinue={() => continueProject(project)}
                      onRename={() => void renameProject(project)}
                      onDelete={() => void deleteProject(project)}
                      onRetry={() => void retryProject(project)}
                      liveLabel={linkedVideo ? jobLabels[linkedVideo.id] : undefined}
                      progress={linkedVideo ? videoProgress[linkedVideo.id] : undefined}
                      busy={deletingProjectId === project.id || renamingProjectId === project.id || retryingProjectId === project.id}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </section>

        <aside className="dashboard-create min-h-0 min-w-0 overflow-auto border-t border-surface-border bg-surface-raised" aria-label="Create a project">
          <form onSubmit={handleCreateProject} className="p-5">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-gray-100">Create Project</h3>
                {showContextHints && <p className="mt-1 text-xs text-gray-500">Set the workspace type before importing sources.</p>}
              </div>
              <Plus className="h-4 w-4 text-accent" />
            </div>

            <div className="space-y-3">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-400">Project title</span>
                <input
                  value={newProject.title}
                  onChange={(event) => setNewProject(prev => ({ ...prev, title: event.target.value }))}
                  placeholder="Week 4: Binary Trees"
                  className="min-h-11 w-full rounded-md border border-surface-border bg-surface px-3 text-sm text-gray-100 outline-none transition-colors placeholder:text-gray-600 focus:border-accent"
                />
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-400">Description</span>
                <textarea
                  value={newProject.description ?? ""}
                  onChange={(event) => setNewProject(prev => ({ ...prev, description: event.target.value }))}
                  placeholder="Optional editing notes"
                  rows={3}
                  className="w-full resize-none rounded-md border border-surface-border bg-surface px-3 py-2 text-sm text-gray-100 outline-none transition-colors placeholder:text-gray-600 focus:border-accent"
                />
              </label>

              <div>
                <span className="mb-2 block text-xs font-medium text-gray-400">Project type</span>
                <div className="grid grid-cols-2 gap-2">
                  {PROJECT_TYPES.map((type) => (
                    <button
                      key={type.value}
                      type="button"
                      onClick={() => setNewProject(prev => ({ ...prev, project_type: type.value }))}
                      aria-pressed={newProject.project_type === type.value}
                      className={`rounded-md border p-3 text-left transition-colors ${
                        newProject.project_type === type.value
                          ? "border-accent bg-accent/10 text-white"
                          : "border-surface-border bg-surface text-gray-300 hover:border-gray-500"
                      }`}
                    >
                      <span className="block text-sm font-medium">{type.label}</span>
                      <span className="mt-1 block text-xs leading-4 text-gray-500">{type.description}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <span className="mb-2 block text-xs font-medium text-gray-400">Source setup</span>
                <div className="grid grid-cols-2 gap-2">
                  <SourceModeButton
                    active={newProject.source_mode === "single_video"}
                    icon={FileVideo}
                    label="Single video"
                    onClick={() => setNewProject(prev => ({ ...prev, source_mode: "single_video" }))}
                  />
                  <SourceModeButton
                    active={newProject.source_mode === "multi_source"}
                    icon={MonitorPlay}
                    label="Multi-source"
                    onClick={() => setNewProject(prev => ({ ...prev, source_mode: "multi_source" }))}
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={!newProject.title.trim() || creating}
                className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md bg-accent px-3 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                Create and Open
              </button>
            </div>
          </form>

        </aside>
      </div>
    </div>
  );
}

function MetricTile({ label, value, accent }: { label: string; value: number; accent: string }) {
  return (
    <div className="min-w-0 border-l-2 border-surface-border bg-surface-raised px-3 py-2">
      <div className={`text-2xl font-semibold ${accent}`}>{value}</div>
      <div className="mt-1 text-xs text-gray-500">{label}</div>
    </div>
  );
}

function ReadinessSummary({ readiness }: { readiness: ProductReadiness | null }) {
  if (!readiness) {
    return <div className="mt-4 rounded-md border border-surface-border bg-surface-raised px-3 py-2 text-xs text-gray-500">Checking local readiness…</div>;
  }
  const usableCapabilities = Object.values(readiness.capabilities).filter(capability => capability.usable).length;
  const totalCapabilities = Object.values(readiness.capabilities).length;
  const hasBlockers = readiness.blockers.length > 0;
  const native = readiness.mode === "native";
  const mediaReady = readiness.capabilities.ffmpeg?.usable === true;
  const whisperReady = readiness.capabilities.local_transcription?.usable === true;
  const needsLocalTools = native && (!mediaReady || !whisperReady);
  const attention = hasBlockers || needsLocalTools;
  return (
    <div className={`mt-4 rounded-md border px-3 py-2.5 ${attention ? "border-amber-400/30 bg-amber-500/10" : "border-emerald-400/30 bg-emerald-500/10"}`} role="status" aria-live="polite">
      <div className="flex items-start gap-2">
        {attention ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-200" /> : <HardDrive className="mt-0.5 h-4 w-4 shrink-0 text-emerald-200" />}
        <div className="min-w-0">
          <p className={`text-xs font-semibold ${attention ? "text-amber-100" : "text-emerald-100"}`}>
            {hasBlockers ? "Action needed before import" : needsLocalTools ? "Local tools need attention" : "Workspace ready for local work"}
          </p>
          <p className="mt-1 text-xs leading-4 text-gray-300">
            {native ? `FFmpeg ${mediaReady ? "verified" : "unavailable"} · Whisper ${whisperReady ? "verified" : "unavailable"}` : `Browser/Docker · ${usableCapabilities}/${totalCapabilities} tools usable`} · {Math.round(readiness.storage.free_bytes / 1024 / 1024 / 1024)} GB free
          </p>
          {hasBlockers ? <p className="mt-1 text-xs leading-4 text-amber-100">{readiness.blockers[0].remediation}</p> : native ? (
            <p className="mt-1 text-xs leading-4 text-gray-300">{needsLocalTools ? "Check workspace diagnostics and Local Models." : "Check cloud connections separately in Settings → Providers."}</p>
          ) : readiness.warnings.length > 0 ? <p className="mt-1 text-xs leading-4 text-gray-300">AI warnings do not block manual transcript editing.</p> : null}
        </div>
      </div>
    </div>
  );
}

function ProjectRow({
  project,
  video,
  onContinue,
  onRename,
  onDelete,
  onRetry,
  progress,
  liveLabel,
  busy,
}: {
  project: Project;
  video: Video | null;
  onContinue: () => void;
  onRename: () => void;
  onDelete: () => void;
  onRetry: () => void;
  progress?: number;
  liveLabel?: string;
  busy: boolean;
}) {
  const { primary, assetMutation } = useProjectImport(project.id);
  const unfinished = isUnfinished(primary);
  const showImport = (unfinished && primary.phase !== "checking") || !!primary.error;
  const activity = (unfinished && primary.phase !== "checking") || assetMutation.pending || (!video && (showImport || !!assetMutation.error));
  const cancelled = video?.workflow_state === "cancelled";
  const actionLabel = activity && showImport ? "View import" : activity ? "View materials" : cancelled ? "View cancellation" : getContinueLabel(project, video);
  const filename = video?.original_filename.replace(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.[a-z0-9]+$/i, "Primary recording");
  const detail = video ? `${filename} / ${cancelled ? "Cancelled" : (BUSY_VIDEO_STATUSES.has(video.status) && liveLabel) || formatVideoStatus(video.status)}` : "Workspace setup";
  const displayStatus = (unfinished && primary.phase !== "checking") || assetMutation.pending ? "importing" : effectiveProjectStatus(project, video);
  const workflowState = cancelled ? "cancelled" : legacyToWorkflowState(project, video);
  const progressValue = workflowProgress(video, progress);

  return (
    <div className="project-row grid min-w-0 items-center gap-3 rounded-lg border border-surface-border bg-surface-raised p-4 transition-colors hover:border-accent/70">
      <button
        type="button"
        onClick={onContinue}
        className="min-w-0 rounded-md text-left focus:outline-none focus:ring-2 focus:ring-accent/70"
        aria-label={`Open project ${project.title}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-surface-raised text-gray-400">
            <FolderOpen className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h3 className="break-words text-sm font-semibold text-white">{project.title}</h3>
            {!activity && <p className="mt-1 break-words text-xs leading-5 text-gray-500">{project.description || detail}</p>}
            {!activity && <p className="mt-1 text-xs text-accent-foreground">Next: {workflowNextAction(workflowState)}</p>}
            {!activity && progressValue !== null && (workflowState === "analyzing" || workflowState === "exporting") ? (
              <div className="mt-2 flex items-center gap-2">
                <div
                  className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-overlay"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(progressValue)}
                  aria-label={`${workflowLabel(workflowState)} progress`}
                >
                  <div className="h-full rounded-full bg-accent" style={{ width: `${progressValue}%` }} />
                </div>
                <span className="text-xs text-gray-500">{Math.round(progressValue)}%</span>
              </div>
            ) : null}
          </div>
        </div>
      </button>

      <div>
        {activity && ["interrupted", "paused", "failed"].includes(primary.phase) ?
          <span className="text-xs capitalize text-amber-200">{primary.phase}</span> : !activity && cancelled ? <span className="rounded border border-surface-border px-2 py-1 text-xs text-gray-300">Cancelled</span> : <ProjectStatusPill status={displayStatus} rendering={video?.status === "rendering"} />}
      </div>

      <div className="min-w-0 text-xs">
        <div className="capitalize text-gray-300">{formatProjectType(project.project_type)}</div>
        <div className="mt-1 text-gray-500">{formatSourceMode(project.source_mode)}</div>
      </div>

      <div className="project-actions flex min-w-0 flex-wrap items-center gap-2">
        <div className="hidden text-right text-xs text-gray-500 xl:block">
          <div>Updated</div>
          <div className="mt-1 text-gray-400">{formatRelativeDate(video?.updated_at && utcDate(video.updated_at) > utcDate(project.updated_at) ? video.updated_at : project.updated_at)}</div>
        </div>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onRename();
          }}
          disabled={busy}
          className="inline-flex h-11 w-11 items-center justify-center rounded-md border border-surface-border text-gray-400 transition-colors hover:border-accent hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
          aria-label={`Rename ${project.title}`}
          title="Rename project"
        >
          <Edit3 className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
          disabled={busy || unfinished || assetMutation.pending || project.status === "importing"}
          className="inline-flex h-11 w-11 items-center justify-center rounded-md border border-surface-border text-gray-400 transition-colors hover:border-red-400/70 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-50"
          aria-label={`Delete ${project.title}`}
          title={unfinished || assetMutation.pending ? "Finish or discard the import before deleting this project" : "Delete project"}
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
        </button>
        {!activity && workflowState === "failed" && video ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onRetry();
            }}
            disabled={busy}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-amber-400/30 px-2.5 text-xs text-amber-200 transition-colors hover:border-amber-300 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCcw className="h-3.5 w-3.5" />}
            Retry
          </button>
        ) : null}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onContinue();
          }}
          className="inline-flex min-h-11 items-center gap-2 rounded-md border border-surface-border px-3 text-sm text-gray-200 transition-colors hover:border-accent hover:text-white"
        >
          {actionLabel}
          <ArrowRight className="h-4 w-4" />
        </button>
      </div>
      {showImport && <ImportActivity compact primary={primary} projectId={project.id} />}
      <DocumentActivity projectId={project.id} mutation={assetMutation} />
    </div>
  );
}

function ProjectStatusPill({ status, rendering }: { status: ProjectStatus; rendering?: boolean }) {
  const meta = STATUS_META[status];
  const Icon = meta.icon;
  const spin = rendering || status === "importing" || status === "processing";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-1 text-xs font-medium ${meta.className}`}>
      <Icon className={`h-3.5 w-3.5 ${spin ? "animate-spin" : ""}`} />
      {rendering ? "Rendering" : meta.label}
    </span>
  );
}

function SourceModeButton({
  active,
  icon: Icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: typeof FileVideo;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-md border px-2 text-sm transition-colors ${
        active
          ? "border-accent bg-accent/10 text-white"
          : "border-surface-border bg-surface text-gray-400 hover:border-gray-500 hover:text-gray-200"
      }`}
    >
      <Icon className="h-4 w-4" />
      {label}
    </button>
  );
}

function EmptyProjectState({ hasQuery }: { hasQuery: boolean }) {
  return (
    <div className="flex h-full items-center justify-center p-10">
      <div className="max-w-sm text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-md border border-surface-border bg-surface-raised text-gray-400">
          {hasQuery ? <Search className="h-5 w-5" /> : <Settings2 className="h-5 w-5" />}
        </div>
        <h3 className="mt-4 text-base font-semibold text-white">
          {hasQuery ? "No matching projects" : "No projects yet"}
        </h3>
        <p className="mt-2 text-sm leading-6 text-gray-500">
          {hasQuery
            ? "Adjust your search or status filter to find a workspace."
            : "Create a project using the project form, then add a video or multiple sources to begin."}
        </p>
      </div>
    </div>
  );
}

function getContinueLabel(project: Project, video: Video | null) {
  if (!video) return project.status === "draft" ? "Open Project" : "Continue";
  if (video.status === "awaiting_review" || video.status === "completed") return "Continue Editing";
  if (video.status === "rendering") return "Open Export";
  if (BUSY_VIDEO_STATUSES.has(video.status)) return "View Progress";
  if (video.status === "failed") return "Inspect";
  return "Open Project";
}

function effectiveProjectStatus(project: Project, video: Video | null): ProjectStatus {
  if (!video) return project.status;
  if (video.status === "awaiting_review") return "awaiting_review";
  if (video.status === "completed") return "completed";
  if (video.status === "failed") return "failed";
  if (video.status === "rendering") return "processing";
  if (BUSY_VIDEO_STATUSES.has(video.status)) return "processing";
  return project.status === "draft" ? "ready" : project.status;
}

function formatProjectType(projectType: string | null) {
  return (projectType || "project").replace(/_/g, " ");
}

function formatSourceMode(sourceMode: ProjectSourceMode) {
  return sourceMode === "multi_source" ? "Multi-source" : "Single video";
}

function formatVideoStatus(status: Video["status"]) {
  return status.replace(/_/g, " ");
}

function utcDate(value: string) {
  return new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value.replace(" ", "T") + "Z");
}

function formatRelativeDate(value: string) {
  const date = utcDate(value);
  if (Number.isNaN(date.getTime())) return "Unknown";

  const diffMs = Date.now() - date.getTime();
  const minute = 60_000;
  const hour = minute * 60;
  const day = hour * 24;

  if (diffMs < minute) return "Just now";
  if (diffMs < hour) return `${Math.floor(diffMs / minute)}m ago`;
  if (diffMs < day) return `${Math.floor(diffMs / hour)}h ago`;
  if (diffMs < day * 7) return `${Math.floor(diffMs / day)}d ago`;

  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  }).format(date);
}
