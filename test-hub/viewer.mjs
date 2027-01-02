// Local dashboard. Credentials stay in the host process; settings writes forward only caller-supplied Bearer admin tokens.
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {isMainModuleEntry} from './entry-point.mjs';
import {loadConfig} from './cli.mjs';
import {withLoopbackNoProxy} from '../tools/playwright/no-proxy.mjs';

export const assets=new Map([['/', ['dashboard.html','text/html']],['/dashboard.css',['dashboard.css','text/css']],['/dashboard.js',['dashboard.js','text/javascript']],['/client-error-core.mjs',['../shared/gm/client-error-core.mjs','text/javascript']]]);
const WRITE_PATH_RE=/^\/v1\/(?:nodes\/[A-Za-z0-9._:-]{1,128}\/(?:remark|policy|labels|cli-config)|ga-config)$/;

async function readBodyLimited(req,maxBytes=32768){
  const chunks=[];let size=0;
  for await (const chunk of req){
    size+=chunk.length;
    if(size>maxBytes)throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function viewer({base,token}) {
  let pending;
  const read=async path=>{
    const res=await fetch(base+'/v1/'+path,{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(8000)});
    if(!res.ok)throw new Error('upstream');
    return res.json();
  };
  const snapshot=async()=>{
    try {
      const data=await read('viewer-status');
      return JSON.stringify(data);
    } catch {
      const [nodes,jobs]=await Promise.all([read('nodes'),read('jobs')]);
      return JSON.stringify({updatedAt:new Date().toISOString(),nodes,jobs:jobs.sort((a,b)=>b.submittedAt-a.submittedAt)});
    }
  };
  const app=createServer(async(req,res)=>{
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    const host='127.0.0.1:'+app.address().port;
    if(req.headers.host!==host || (req.headers.origin && req.headers.origin!=='http://'+host) ||
        ['cross-site','same-site'].includes(req.headers['sec-fetch-site']))return res.writeHead(403).end();
    const url=new URL(req.url,'http://'+host);
    const path=url.pathname;
    try{
      if(req.method==='POST' && path==='/v1/error-logs'){
        // 看板页面错误日志上报：无需 admin token，透传到 Hub 公共限流遥测接口
        const body=await readBodyLimited(req,16384);
        const trace=req.headers['x-b3-traceid'];
        const upstream=await fetch(base+'/v1/error-logs',{
          method:'POST',headers:{'content-type':'application/json',...(typeof trace==='string'?{'x-b3-traceid':trace}:{})},body,redirect:'error',signal:AbortSignal.timeout(10000),
        });
        const text=await upstream.text();
        return res.writeHead(upstream.status,{'Content-Type':'application/json; charset=utf-8'}).end(text);
      }
      if(req.method==='POST' && WRITE_PATH_RE.test(path)){
        const auth=req.headers.authorization;
        if(typeof auth!=='string' || !/^Bearer [\x21-\x7e]{1,4096}$/.test(auth)){
          return res.writeHead(401,{'Content-Type':'application/json; charset=utf-8'}).end('{"ok":false,"code":"UNAUTHORIZED","error":"settings write requires Bearer admin token"}');
        }
        const body=await readBodyLimited(req);
        const trace=req.headers['x-b3-traceid'];
        const upstream=await fetch(base+path,{
          method:'POST',headers:{authorization:auth,'content-type':'application/json',...(typeof trace==='string'?{'x-b3-traceid':trace}:{})},body,redirect:'error',signal:AbortSignal.timeout(15000),
        });
        const text=await upstream.text();
        return res.writeHead(upstream.status,{'Content-Type':'application/json; charset=utf-8'}).end(text);
      }
      if(req.method!=='GET')return res.writeHead(405).end();
      if(path==='/api/runs'){
        const qs=url.searchParams.toString();
        const res2=await fetch(base+'/v1/runs'+(qs?'?'+qs:''),{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(10000)});
        const text=await res2.text();
        return res.writeHead(res2.status,{'Content-Type':'application/json; charset=utf-8'}).end(text);
      }
      if(path==='/api/batches'){
        const qs=url.searchParams.toString();
        const res2=await fetch(base+'/v1/batches'+(qs?'?'+qs:''),{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(10000)});
        const text=await res2.text();
        return res.writeHead(res2.status,{'Content-Type':'application/json; charset=utf-8'}).end(text);
      }
      if(path==='/api/status'){
        pending??=snapshot().finally(()=>{pending=null});
        const payload=await pending;
        return res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'}).end(payload);
      }
      if(path==='/healthz'){
        const res2=await fetch(base+'/healthz',{redirect:'error',signal:AbortSignal.timeout(5000)});
        const text=await res2.text();
        return res.writeHead(res2.status,{'Content-Type':'application/json; charset=utf-8'}).end(text);
      }
      if(!assets.has(path))return res.writeHead(404).end();
      const [file,mime]=assets.get(path);
      const bytes=readFileSync(new URL(file,import.meta.url));
      res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'}).end(bytes);
    }catch{res.writeHead(503).end()}
  });
  return app;
}
if(isMainModuleEntry(import.meta.url)){
  withLoopbackNoProxy(process.env);
  const cfg=await loadConfig({env:{...process.env,TESTHUB_CONFIG:process.argv[2]}});
  viewer(cfg).listen(17472,'127.0.0.1');
}
