// Exercise the production Electron protocol against an isolated local engine fixture.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname,'../..');
const desktop = createRequire(path.join(root,'desktop','package.json'));
const tempRoot = path.join(root,'.test-output');
fs.mkdirSync(tempRoot,{recursive:true});
const output = process.versions.electron
  ? process.argv.find(arg=>arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
  : fs.mkdtempSync(path.join(tempRoot,'aivora-transport-'));
if (!process.versions.electron) {
  const result = require('node:child_process').spawnSync(process.argv[2] || desktop('electron'),
    [__filename,'--user-data-dir='+output],{stdio:'inherit',timeout:60000,windowsHide:true});
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  const {app} = require('electron');
  const signal = new AbortController();
  const server = http.createServer((req,res)=>{
    assert.equal(req.headers.authorization,'Bearer test-only');
    if(req.url.endsWith('/stream')){
      res.writeHead(206,{'Content-Type':'video/mp4','Content-Length':'8388608',
        'Content-Range':'bytes 0-8388607/8388608', 'Accept-Ranges':'bytes'});
      res.write(Buffer.alloc(16384));
      return; // Simulate a large seek that is still in flight.
    }
    if(req.url.endsWith('/slides/3')){ res.setHeader('Content-Type','image/png');res.end('slide');return; }
    if(req.method==='PUT'){ req.resume();req.on('end',()=>res.writeHead(204).end());return; }
    res.end('ready');
  });
  async function verify(){
    const modulePath = path.join(output,'protocol.cjs');
    desktop('esbuild').buildSync({entryPoints:[path.join(root,'desktop/electron/protocol.ts')],
      outfile:modulePath,platform:'node',bundle:true,external:['electron']});
    const {proxy} = require(modulePath);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const endpoint={url:'http://127.0.0.1:'+server.address().port,token:'test-only',signal:signal.signal};
    const call=(suffix,options)=>proxy(new Request('aive://app/api/v1/videos/sample/'+suffix,options),endpoint);
    for(let round=0;round<3;round++){
      const readers = await Promise.all(Array.from({length:9},async()=>{
        const response=await call('stream',{headers:{Range:'bytes=0-8388607'}});
        assert.equal(response.status,206);
        assert.equal(response.headers.get('content-range'),'bytes 0-8388607/8388608');
        const reader=response.body.getReader();
        assert.ok((await reader.read()).value.byteLength);
        return reader;
      }));
      const responses=await Promise.all([call('plan'),call('render-plan/slides/3'),
        call('segments/123',{method:'PUT',body:'{}'})]);
      assert.equal(await responses[0].text(),'ready');
      assert.equal(await responses[1].text(),'slide');
      assert.equal(responses[2].status,204);
      await Promise.all(readers.map(reader=>reader.cancel()));
    }
    console.log('PASS 27 concurrent seek/cancel operations, slides, control requests and bodyless saves');
  }
  const watchdog=setTimeout(()=>app.exit(2),30000);
  app.whenReady().then(verify).then(()=>0,err=>{console.error(err);return 1;}).then(code=>{
    clearTimeout(watchdog);signal.abort();server.closeAllConnections();server.close();app.exit(code);
  });
}
