const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),Module=require('node:module');
const root=path.resolve(__dirname,'../..'),out=fs.mkdtempSync(path.join(root,'.test-output/r8/interaction-'));
const desktop=Module.createRequire(path.join(root,'desktop/package.json')),esbuild=desktop('esbuild'),{_electron}=desktop('playwright');
const src=`
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ProjectDashboard } from './components/ProjectDashboard';
import { UploadPanel } from './components/UploadPanel';
import * as m from './lib/importManager';
window.m=m;
const project={id:'lecture',title:'Test classroom',created_at:new Date().toISOString(),updated_at:new Date().toISOString(),status:'draft',source_mode:'single_video',project_type:'lecture',assets:[]}
window.transfers=0;window.offsets=[];window.finals=0;
const sessions={};
window.fetch=async (input,opts={})=>{
 const u=new URL(input,location.href),p=u.pathname.replace('/api/v1',''),id=p.split('/')[2],ok=o=>new Response(JSON.stringify(o),{headers:{'Content-Type':'application/json'}});
 if(p.endsWith('/assets/upload')||p.endsWith('/materials/upload')){
   await new Promise((resolve,reject)=>{opts.signal.addEventListener('abort',()=>reject(opts.signal.reason));setTimeout(resolve,5000)});
   return ok({id:'pdf',filename:'lecture.pdf',project_id:id});
 }
 if(p==='/projects')return ok([project]);
 if(p==='/projects/lecture')return ok(project);
 if(p.includes('/imports/browser/primary')){
  if(p.endsWith('/active'))return ok(sessions[id]||null);
  if(p.endsWith('/init')){
   const b=JSON.parse(opts.body);window.transfers++;
   sessions[id]={token:'key',project_id:id,filename:b.original_filename,total_bytes:b.file_size_bytes,content_fingerprint:b.content_fingerprint,bytes_received:0,percent:0,phase:'accepted',status:'initialized',complete:false};return ok(sessions[id])
  }
  if(p.endsWith('/cancel')){delete sessions[id];return ok({cancelled:true})}
  if(p.endsWith('/chunk')){
   await new Promise(res=>setTimeout(res,700));opts.signal?.throwIfAborted();
   const s=sessions[id],offset=Number(u.searchParams.get('offset'));if(offset!==s.bytes_received)throw Error('incorrect offset');
   window.offsets.push(offset);s.bytes_received+=opts.body.size;s.next_offset=s.bytes_received;s.percent=100*s.bytes_received/s.total_bytes;s.complete=s.bytes_received===s.total_bytes;s.status=s.complete?'copied':'copying';s.phase=s.complete?'staged':'copying';return ok(s)
  }
  if(p.endsWith('/finalize')){window.finals++;delete sessions[id];return ok({id:'video',filename:'class.mov',project_id:id})}
  return ok(sessions[id]);
 }
 if(p.endsWith('/readiness'))return ok(null);
 if(p==='/videos'||p==='/materials'||p.endsWith('/assets'))return ok([]);return ok(null)
};
const el=createRoot(document.getElementById('root'));
window.go=home=>el.render(home?<ProjectDashboard onContinue={()=>window.go(false)}/>:<UploadPanel project={project} onUpload={()=>{}}/>)
window.start=(id='lecture')=>{window.transfer=m.startPrimaryImport(id,new File([new Uint8Array(36*1024*1024)],'class.mov',{type:'video/quicktime'})).catch(e=>window.failure=String(e))};
window.go(false);
`;
async function run(){
 await esbuild.build({stdin:{contents:src,resolveDir:path.join(root,'desktop/src'),loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',outfile:path.join(out,'app.js')});
 fs.writeFileSync(path.join(out,'index.html'),'<html><body><div id="root"></div><script src="app.js"></script></body></html>');
 fs.writeFileSync(path.join(out,'main.cjs'),"const{app,BrowserWindow}=require('electron');let w;app.whenReady().then(()=>{w=new BrowserWindow({width:1450,height:900,show:false,webPreferences:{backgroundThrottling:false}});app.on('window-all-closed',()=>app.quit());w.loadFile(require('path').join(__dirname,'index.html'));});");
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
 const app=await _electron.launch({executablePath:process.argv[2]||desktop('electron'),args:[path.join(out,'main.cjs'),'--user-data-dir='+path.join(out,'state')],env,timeout:90000});
 try{
 const page=await app.firstWindow();page.setDefaultTimeout(50000);page.on('pageerror',e=>console.log('renderer',e.stack));
 try{
 await page.waitForFunction(()=>window.go && document.body.innerText.includes('Drop the primary'));
 await page.evaluate(()=>window.start());
 await page.waitForFunction(()=>window.offsets.length>=1);
 await page.evaluate(()=>window.go(true));
 await page.getByText(/View import/i).first().waitFor();
 await page.evaluate(()=>window.go(false));
 await page.getByText('Pause import',{exact:true}).first().click();
 await page.getByText('Resume import',{exact:true}).first().click();
 await page.waitForFunction(()=>window.finals===1);
 const r=await page.evaluate(()=>[window.transfers,window.finals,window.offsets,window.m.getProjectImport('lecture').primary.phase]);
 assert.deepEqual(r,[1,1,[0,8388608,16777216,25165824,33554432],'completed']);console.log('PASS navigation, pause, resume and single completion',r);
 await page.evaluate(()=>{window.start('two');window.start('three')});
 await page.waitForFunction(()=>window.m.getProjectImport('two').primary.phase==='copying' && window.m.getProjectImport('three').primary.phase==='copying');
 await page.evaluate(()=>window.m.cancelPrimaryImport('two'));
 await page.waitForFunction(()=>window.m.getProjectImport('three').primary.phase==='completed');
 assert.equal(await page.evaluate(()=>window.m.getProjectImport('two').primary.phase),'cancelled');console.log('PASS parallel imports, independent cancellation');
 await page.evaluate(()=>{const file=new File(['document'],'lecture.pdf',{type:'application/pdf'});window.doc=window.m.uploadProjectAsset('lecture','notes',file,'Uploading PDF').catch(()=>null);window.go(true)});
 await page.getByText('Cancel project upload',{exact:true}).first().click();
 await page.waitForFunction(()=>!window.m.getProjectImport('lecture').assetMutation.pending);
 console.log('PASS cancel document from Home and settle manager state');
 }catch(e){console.log(await page.evaluate(()=>[window.failure,window.offsets,document.body.innerText.slice(0,760)]));throw e}
 }finally{await app.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1})
