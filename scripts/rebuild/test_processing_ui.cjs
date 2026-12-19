'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),Module=require('node:module');
const [repoArg,outArg,modulesArg,electronArg]=process.argv.slice(2),repo=path.resolve(repoArg),out=path.resolve(outArg),modules=path.resolve(modulesArg||path.join(repo,'desktop/node_modules'));
fs.mkdirSync(out,{recursive:false});const desktop=Module.createRequire(path.join(modules,'../package.json')),esbuild=desktop('esbuild'),{_electron}=desktop('playwright');
const component=path.join(repo,'desktop/src/components/ProcessingView.tsx').replaceAll('\\','/');
const apiStub=`
export const getProcessingStatus = async () => window.fixture;
export const friendlyErrorMessage = String;
export const retryVideoProcessing = async (id, restart) => {
  window.calls.push([id, restart]);
  window.fixture = window.running;
};
export const cancelVideoProcessing = async id => {
  window.calls.push([id, 'cancel']);
  window.fixture = {status:'failed',steps_completed:[],job:{state:'cancelled',retryable:true}};
};`;
const entry=`
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ProcessingView} from ${JSON.stringify(component)};
window.mountFixture = (initial, running) => {
  window.fixture = initial;
  window.running = running;
  window.calls = [];
  const root = createRoot(document.getElementById('root'));
  root.render(<ProcessingView videoId="video-a" onComplete={() => window.calls.push('open')} />);
};`;
let app;
async function main(){
 await esbuild.build({stdin:{contents:entry,resolveDir:repo,sourcefile:'processing-test.tsx',loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',nodePaths:[modules],outfile:path.join(out,'component.js'),plugins:[{name:'private-read-fixture',setup(build){build.onResolve({filter:/(^|\/)lib\/api$/},()=>({path:'api-fixture',namespace:'fixture'}));build.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:apiStub,loader:'js'}));}}]});
 fs.writeFileSync(path.join(out,'index.html'),'<!doctype html><html><body><div id="root"></div><script src="./component.js"></script></body></html>');
 fs.writeFileSync(path.join(out,'main.cjs'),"const{app,BrowserWindow}=require('electron');app.whenReady().then(()=>{const w=new BrowserWindow({width:1500,height:1000,show:false,webPreferences:{nodeIntegration:false,contextIsolation:true}});w.loadFile(require('path').join(__dirname,'index.html'));});app.on('window-all-closed',()=>app.quit());");
 const env={...process.env};for(const key of Object.keys(env))if(key.startsWith('AIVE_')||key.endsWith('_API_KEY')||key==='ELECTRON_RUN_AS_NODE')delete env[key];
 const executable=electronArg||path.join(modules,'electron/dist/electron.exe');assert.ok(fs.existsSync(executable),'Pinned Electron runtime absent: '+executable);console.log('Interaction runtime: '+executable);env.DEBUG='pw:browser';
 app=await _electron.launch({executablePath:executable,args:[path.join(out,'main.cjs'),'--user-data-dir='+path.join(out,'shell')],env,timeout:60000});const page=await app.firstWindow();await page.waitForFunction(()=>typeof window.mountFixture==='function');
 page.setDefaultTimeout(15000);
 const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor();
 const click=name=>page.getByRole('button',{name,exact:true}).click();
 const overall=page.getByRole('progressbar',{name:'Video processing'});
 const failed={status:'failed',steps_completed:[],job:{state:'interrupted',retryable:true}};
 const running={
   status:'transcribing',current_step:'transcribing',progress_percent:22,steps_completed:['extracting_audio'],
   step_progress:{transcribing:{fraction:0.5,processed_seconds:46,total_seconds:92,provider:'whisper-cpp'}},
   job:{state:'running',cancellable:true},total_elapsed_seconds:65,eta_seconds:70,
 };
 await page.evaluate(([a,b])=>window.mountFixture(a,b),[failed,running]);
 await heading('Processing was interrupted');
 await click('Resume processing');
 await heading('Processing video');
 assert.equal(await overall.getAttribute('aria-valuenow'),'22');
 assert.equal(await page.getByRole('progressbar',{name:'Transcribing speech'}).getAttribute('aria-valuenow'),'50');
 assert.equal(await page.getByRole('button',{name:'Open Editor'}).count(),0);
 await page.getByText(/^~/).first().waitFor();
 await click('Cancel processing');
 await heading('Processing cancelled');
 page.once('dialog',dialog=>dialog.accept());
 await click('Restart processing');
 await heading('Processing video');
 await page.evaluate(()=>{window.fixture={...window.running,updated_at:new Date(Date.now()-120000).toISOString()};});
 await heading('Waiting for activity');
 assert.equal(await page.getByText(/^~/).count(),0);
 await page.evaluate(()=>{window.fixture={...window.running,status:'analyzing',current_step:'analyzing_visual',
   active_steps:['analyzing_fluency','analyzing_visual'],progress_percent:72};});
 await page.getByText(/Analyzing delivery signals .* · Detecting slides/).waitFor();
 await page.evaluate(()=>{window.fixture={status:'awaiting_review',current_step:'awaiting_review',steps_completed:[],progress_percent:100};});
 await heading('Processing complete');
 assert.equal(await overall.getAttribute('aria-valuenow'),'100');
 await click('Open Editor');
 assert.deepEqual(await page.evaluate(()=>window.calls),[['video-a',false],['video-a','cancel'],['video-a',true],'open']);
 console.log('Processing interaction checks passed');
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{if(app)await app.close();});
