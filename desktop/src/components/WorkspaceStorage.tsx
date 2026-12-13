import { useEffect, useState } from "react";
import { request } from "../lib/api";

type Preferences = {
  cleanup: "review" | "conservative" | "aggressive";
  simultaneous_exports: 1 | 2;
  cache_limit_gb: number;
};
type Storage = {
  free_bytes: number;
  cache_bytes: number;
  removable_bytes: number;
  cleared_bytes: number;
  busy: boolean;
  projects: { id: string; title: string; media_bytes: number; cache_bytes: number }[];
};
const size = (bytes: number) => bytes >= 1073741824 ? (bytes / 1073741824).toFixed(1) + " GB" : Math.ceil(bytes / 1048576) + " MB";
const field = "rounded-md border border-surface-border bg-surface-overlay p-2 text-xs text-gray-100";

export function ActivityPreference() {
  const [motion, setMotion] = useState(() => localStorage.getItem("aivora-motion") || "on");
  return <label className="flex items-center justify-between gap-4 text-sm text-gray-200">
    <span>Activity indicators<small className="block text-gray-400">Animate active jobs or follow Windows motion settings.</small></span>
    <select className={field} value={motion} onChange={e => {
      const next = e.target.value;
      setMotion(next);
      document.documentElement.dataset.motion = next;
      localStorage.setItem("aivora-motion", next);
    }}>
      <option value="system">Follow Windows</option>
      <option value="on">Animate while working</option>
      <option value="off">Reduce motion</option>
    </select>
  </label>;
}

export function WorkspaceStorage() {
  const [options, setOptions] = useState<Preferences>();
  const [storage, setStorage] = useState<Storage>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function load(clear = false) {
    setBusy(true);
    try {
      const data = await request<Storage>(clear ? "/storage/cache/cleanup" : "/storage/cache", clear ? { method:"POST", body:"{}" } : undefined);
      setStorage(data);
      setMessage(clear ? data.busy ? "Wait for active work to finish." : "Removed " + size(data.cleared_bytes) + " of generated files." : "");
    } catch { setMessage("Could not read storage. Try again after the engine is ready."); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (!window.aiveDesktop) return;
    void request<Preferences>("/storage/preferences").then(setOptions).catch(() => setMessage("Processing preferences unavailable."));
    void load();
  }, []);
  async function save(next: Preferences) {
    setBusy(true);
    try {
      setOptions(await request<Preferences>("/storage/preferences", {method:"PUT", body:JSON.stringify(next)}));
      setMessage("Saved for future jobs.");
    } catch { setMessage("Could not save preferences. Your previous choices are unchanged."); }
    finally { setBusy(false); }
  }
  if (!window.aiveDesktop) return null;
  return <section className="space-y-3 border-t border-surface-border pt-4 text-xs text-gray-300">
    <h3 className="text-sm font-semibold text-gray-100">Processing and storage</h3>
    {options && <fieldset disabled={busy} className="grid gap-3">
      <label className="flex items-center justify-between gap-2">Automatic cleanup
        <select className={field} value={options.cleanup} onChange={e=>void save({...options, cleanup:e.target.value as Preferences["cleanup"]})}>
          <option value="review">Review suggestions only</option><option value="conservative">Conservative</option><option value="aggressive">Aggressive</option>
        </select>
      </label>
      <label className="flex items-center justify-between gap-2">Concurrent exports
        <select className={field} value={options.simultaneous_exports} onChange={e=>void save({...options, simultaneous_exports:Number(e.target.value) as 1|2})}>
          <option value="1">One at a time</option><option value="2">Two, higher resource use</option>
        </select>
      </label>
      <label className="flex items-center justify-between gap-2">Render retry cache
        <select className={field} value={options.cache_limit_gb} onChange={e=>void save({...options, cache_limit_gb:Number(e.target.value)})}>
          {[1,2,4,8,16].map(n=><option key={n} value={n}>{n} GB</option>)}
        </select>
      </label>
    </fieldset>}
    {storage && <>
      <p>{size(storage.free_bytes)} free · {size(storage.cache_bytes)} in generated files</p>
      {storage.projects.map(p=><div className="flex justify-between gap-3" key={p.id}><span className="truncate">{p.title}</span>
        <span className="shrink-0">{size(p.media_bytes)} media · {size(p.cache_bytes)} cache</span></div>)}
      <p>{storage.busy ? "Cleanup is paused while work is active." : "Cleanup keeps source media, project edits and completed exports."}</p>
      <button type="button" className={field+" disabled:opacity-50"} disabled={busy || !storage.removable_bytes || storage.busy} onClick={()=>void load(true)}>Clear {size(storage.removable_bytes)} of temporary files</button>
    </>}
    <button type="button" className="ml-2 underline" onClick={()=>void load()} disabled={busy}>Refresh storage</button>
    <p role="status">{message}</p>
  </section>;
}
