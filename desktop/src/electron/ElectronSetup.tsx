import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Download, FolderOpen, RotateCcw, X } from 'lucide-react';
import type { DesktopState } from '../../../contracts/rebuild/desktop';
export function ElectronSetup({ children }: { children: React.ReactNode }) {
 const [state,setState]=useState<DesktopState|null>(null);const [localError,setLocalError]=useState<string|null>(null);
 useEffect(()=>{
  const bridge=window.aiveDesktop!;let alive=true;let receivedEvent=false;
  const unsubscribe=bridge.onState(value=>{if(alive){receivedEvent=true;setLocalError(null);setState(value);}});
  void bridge.getState().then(value=>{if(alive&&!receivedEvent)setState(value);}).catch(()=>{if(alive&&!receivedEvent)setLocalError('The desktop controller could not be reached.');});
  return()=>{alive=false;unsubscribe();};
 },[]);
 const run=(action:()=>Promise<unknown>)=>{setLocalError(null);void action().catch(()=>setLocalError('The operation could not complete. Open diagnostics for details.'));};
 const ready=state?.setupComplete&&state.engineState==='ready'&&state.capabilities.requiredComponents?.state==='ready';
 if(ready)return <>{children}</>;
 const progress=state?.progress;const percent=progress&&progress.totalWork>0?Math.min(100,Math.floor(progress.completedWork/progress.totalWork*100)):0;
 if(!state||((state.phase==='starting'||state.phase==='checking')&&!state.canCancel&&!progress?.totalWork))return (
  <main className="grid h-dvh place-items-center bg-surface px-4 text-gray-100">
   <div role={localError?'alert':'status'}>{localError??'Starting Aivora…'}</div>
  </main>
 );
 const button='inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-surface-border px-4 py-2 text-sm font-medium hover:bg-surface-overlay focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50';
 return <main className="flex h-dvh min-w-0 items-center justify-center overflow-auto bg-surface px-4 py-6 text-gray-100" style={{fontFamily:'Segoe UI, sans-serif'}}><section className="my-auto w-full max-w-2xl rounded-lg border border-surface-border bg-surface-raised p-5 sm:p-6" aria-labelledby="setup-title">
  <p className="mb-2 text-sm text-gray-400">Aivora · {state?.releaseVersion??'Preparing'}</p><h1 id="setup-title" className="text-2xl font-semibold">Prepare your editing workspace</h1><p className="mt-3 text-base leading-relaxed text-gray-300">First setup needs an internet connection to download the Microsoft Visual C++ runtime, media and document tools directly from their suppliers. Aivora verifies each download and reuses verified files on retry. Project data stays in your Windows user profile.</p><p className="mt-2 text-sm leading-relaxed text-gray-400">The Microsoft runtime is prepared privately for Aivora. <button type="button" className="underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" onClick={()=>run(()=>window.aiveDesktop!.openExternal('https://visualstudio.microsoft.com/license-terms/vs2026-ga-visualcpp-v14-redist-runtime/'))}>Microsoft runtime license terms</button> apply; preparation does not register a system-wide runtime.</p>
  <div className="mt-6 rounded-lg border border-surface-border p-4" aria-live="polite"><div className="flex items-center gap-2 text-base">{ready?<CheckCircle2 className="h-5 w-5 text-green-400" aria-hidden="true"/>:<Download className="h-5 w-5 text-gray-400" aria-hidden="true"/>}<span>{ready?'Workspace ready':state?state.phase.replace(/_/g,' '):'Checking desktop controller'}</span></div>
   {progress&&progress.totalWork>0&&<><progress className="mt-4 h-2 w-full accent-accent" value={percent} max={100} aria-label="Component preparation"/><p className="mt-2 text-sm text-gray-400">{percent}% prepared · {Math.round(progress.acquiredBytes/1024/1024)} / {Math.round(progress.totalBytes/1024/1024)} MB acquired</p></>}
   {state?.components.map(c=><div key={c.id} className="mt-3 flex flex-wrap justify-between gap-2 border-t border-surface-border pt-3 text-sm"><span>{c.id} · {c.version}</span><span className="text-gray-300">{c.installed?'Installed and verified':state?.phase==='awaiting_confirmation'&&c.phase==='checking'?'Preparation required':c.phase}</span></div>)}
  </div>
  {(state?.error||localError)&&<div role="alert" className="mt-4 flex gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm leading-relaxed text-amber-100"><AlertCircle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true"/><div>{localError??state?.error?.message}{state?.error&&<p className="mt-2 text-xs text-amber-200">Reference: {state.error.code}</p>}</div></div>}
  <div className="mt-6 flex flex-wrap gap-3">
   <button className={button} disabled={state.canCancel||state.phase==='starting'||(state.phase!=='awaiting_confirmation'&&!state.canRetry)} onClick={()=>run(()=>state.error?window.aiveDesktop!.retry():window.aiveDesktop!.prepare())}>
    <RotateCcw className="h-4 w-4" aria-hidden="true"/>{state.error?'Retry preparation':'Prepare automatically'}
   </button>
   {state.canCancel&&<button className={button} onClick={()=>run(()=>window.aiveDesktop!.cancel())}><X className="h-4 w-4" aria-hidden="true"/>Cancel</button>}
   <button className={button} onClick={()=>run(()=>window.aiveDesktop!.openDiagnostics())}><FolderOpen className="h-4 w-4" aria-hidden="true"/>Open diagnostics</button>
  </div>
 </section></main>;
}

