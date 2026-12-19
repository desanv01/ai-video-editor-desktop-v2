import { net } from 'electron';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Endpoint } from './supervisor';
import { confined } from './util';
export const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'";
const requestHeaders=new Set(['accept','accept-language','content-type','range','if-range','if-none-match','if-modified-since']);
const responseHeaders=new Set(['content-type','content-length','content-range','accept-ranges','content-disposition','etag','last-modified','cache-control']);
const mediaPaths = [
 /^\/api\/v1\/videos\/[^/]+\/(?:stream|download|render-plan\/slides\/[^/]+|section-clips\/[^/]+\/download|evidence\/bundle)$/,
 /^\/api\/v1\/projects\/[^/]+\/assets\/[^/]+\/download$/,
 /^\/api\/v1\/storage\/range\/[^/]+$/,
];
const mediaBufferBytes = 64 * 1024;
const types:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.woff2':'font/woff2','.ico':'image/x-icon'};
export function apiPath(value: unknown): value is string {
 if(typeof value!=='string'||value.length>4096||!value.startsWith('/api/v1/')||value.includes(String.fromCharCode(92))||value.includes('#')) return false;
 try {
  // URL construction removes dot segments, so inspect the unnormalized path first.
  const rawPath=value.split('?',1)[0];
  const decoded=decodeURIComponent(rawPath);
  if(/%2f|%5c|%00/i.test(rawPath)||/%2e|%2f|%5c|%00/i.test(decoded)||decoded.includes(String.fromCharCode(92))||decoded.includes('\0')||decoded.split('/').some(segment=>segment==='.'||segment==='..')) return false;
  const parsed=new URL(value,'aive://app');
  return parsed.protocol==='aive:' && parsed.hostname==='app' && !parsed.port && !parsed.username && !parsed.password && parsed.pathname.startsWith('/api/v1/');
 } catch { return false; }
}
function hasResponseBody(method: string, status: number): boolean {
 return method !== 'HEAD' && status !== 204 && status !== 205 && status !== 304;
}

function proxyResponse(body: ReadableStream<Uint8Array> | null, status: number, statusText: string, headers: Headers): Response {
 const output = new Headers();
 headers.forEach((value, key) => { if (responseHeaders.has(key)) output.set(key, value); });
 output.set('Content-Security-Policy', CSP);
 output.set('X-Content-Type-Options', 'nosniff');
 return new Response(body, { status, statusText, headers: output });
}

function proxyMedia(target: URL, method: string, headers: Headers, signal: AbortSignal): Promise<Response> {
 return new Promise((resolve, reject) => {
  // Each media request owns its socket. Playback and seeking cannot fill Chromium's control request pool.
  const request = http.request(target, {
   method, headers: Object.fromEntries(headers), signal, agent: false,
  }, upstream => {
   try {
    const status = upstream.statusCode ?? 502;
    if ([301, 302, 303, 307, 308].includes(status)) throw new Error('Engine redirects are forbidden');
    const headers = new Headers();
    for (const [key, value] of Object.entries(upstream.headers)) {
     if (responseHeaders.has(key) && typeof value === 'string') headers.set(key, value);
    }
    // The byte-based queue bounds buffering and stream cancellation destroys the incoming response.
    const body = hasResponseBody(method, status) ? Readable.toWeb(upstream, {
     strategy: { highWaterMark: mediaBufferBytes, size: (chunk: Uint8Array) => chunk.byteLength },
    }) as ReadableStream<Uint8Array> : null;
    if (!body) upstream.destroy();
    resolve(proxyResponse(body, status, upstream.statusMessage ?? '', headers));
   } catch (error) {
    upstream.destroy();
    reject(error);
   }
  });
  request.on('error', reject);
  request.end();
 });
}

export async function proxy(request: Request, endpoint: Endpoint): Promise<Response> {
 const url = new URL(request.url);
 const api = url.pathname + url.search;
 const { method } = request;
 if (url.protocol !== 'aive:' || url.hostname !== 'app' || url.username || url.password || url.port ||
     !apiPath(api) || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) {
  return new Response('Invalid request', { status: 400 });
 }
 const origin = new URL(endpoint.url);
 if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.username || origin.password ||
     origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Invalid local engine endpoint');
 const target = new URL(api, origin);
 const headers = new Headers();
 request.headers.forEach((value, key) => { if (requestHeaders.has(key)) headers.set(key, value); });
 headers.set('Accept-Encoding', 'identity');
 headers.set('Authorization', `Bearer ${endpoint.token}`);
 const signal = AbortSignal.any([request.signal, endpoint.signal]);
 const readOnly = method === 'GET' || method === 'HEAD';
 if (readOnly && mediaPaths.some(pattern => pattern.test(decodeURIComponent(url.pathname)))) {
  return proxyMedia(target, method, headers, signal);
 }
 const body = readOnly ? undefined : request.body;
 const upstream = await net.fetch(target.href, {
  method, headers, body, redirect: 'error', signal, ...(body ? { duplex: 'half' } : {}),
 } as RequestInit);
 if (!hasResponseBody(method, upstream.status)) {
  await upstream.body?.cancel();
  return proxyResponse(null, upstream.status, upstream.statusText, upstream.headers);
 }
 return proxyResponse(upstream.body, upstream.status, upstream.statusText, upstream.headers);
}
export async function handle(request: Request, root: string, endpoint: () => Endpoint): Promise<Response> {
 try { const url=new URL(request.url); if(url.protocol!=='aive:'||url.hostname!=='app'||url.username||url.password||url.port) return new Response('Unknown origin',{status:403});
  if(url.pathname.startsWith('/api/')) return await proxy(request,endpoint());
  if(!['GET','HEAD'].includes(request.method)) return new Response('Method not allowed',{status:405});
  const decoded=decodeURIComponent(url.pathname); const asset=decoded==='/'?'index.html':decoded.slice(1); const file=confined(root,asset); const stat=await fs.stat(file); if(!stat.isFile()) return new Response('Not found',{status:404});
  const response=await net.fetch(new URL('file:///'+file.replace(/\\/g,'/')).href,{method:request.method,signal:request.signal});
  const headers=new Headers(response.headers); headers.set('Content-Type',types[path.extname(file)]??'application/octet-stream'); headers.set('Content-Security-Policy',CSP); headers.set('X-Content-Type-Options','nosniff'); return new Response(response.body,{status:response.status,headers});
 } catch { return new Response(JSON.stringify({code:'DESKTOP_RESOURCE_UNAVAILABLE',message:'The resource or local engine is unavailable.'}),{status:503,headers:{'Content-Type':'application/json'}}); }
}




