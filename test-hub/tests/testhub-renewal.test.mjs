import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {start} from '../server.mjs';

test('WebSocket agent renews a silent test twice on its first attempt before any progress', async t => {
  const entry=fileURLToPath(new URL('../testagent/agent.mjs',import.meta.url));
  let child,service;
  const dir=mkdtempSync(join(tmpdir(),'hub-smoke-'));
  t.after(async()=>{
    if(child?.exitCode===null && child.signalCode===null){
      const stopped=once(child,'exit');
      child.kill();
      await stopped;
    }
    await service?.close();
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const token=randomBytes(32).toString('hex'), adminToken=randomBytes(32).toString('hex');
  const source=join(dir,'source'),peer=join(dir,'peer');
  mkdirSync(source);
  git(source,'init','-b','main');
  writeFileSync(join(source,'ok.test.mjs'),'import test from "node:test"; test("no progress",()=>new Promise(resolve=>setTimeout(resolve,11000)));');
  git(source,'add','ok.test.mjs');
  const commit=()=>git(source,'-c','user.name=test','-c','user.email=test@example.invalid','commit','-m','fixture');
  commit();
  git(dir,'clone',source,peer);
  writeFileSync(join(source,'fail.test.mjs'),'throw Error("probe_failure");');
  git(source,'add','fail.test.mjs');commit();
  const config={port:0,dir:join(dir,'server'),agents:{demo:token},adminToken,repos:{demo:{path:source,profile:'node'}}};
  service=await start(config);
  const url='http://127.0.0.1:'+service.server.address().port;
  const api=async (route,body)=>{
    const r=await fetch(url+'/v1/'+route,{method:body?'POST':'GET',body:JSON.stringify(body),headers:{'content-type':'application/json',authorization:'Bearer '+adminToken},signal:AbortSignal.timeout(30000)});
    const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data;
  };
  writeFileSync(join(dir,'client.json'),JSON.stringify({url,token,machineId:'demo',dir:join(dir,'work'),repos:{demo:{path:peer,profile:'node'}}}));
  const env={...process.env};
  for(const key of Object.keys(env))if(key.startsWith('NODE_TEST'))delete env[key];
  child=spawn(process.execPath,[entry,join(dir,'client.json')],{env,stdio:'inherit',windowsHide:true});
  const job=await api('jobs',{repo:'demo',branches:['main'],tests:['ok.test.mjs','fail.test.mjs']});
  let s=job;
  const end=Date.now()+90000;
  while(Date.now()<end && ['queued','running'].includes(s.status)){
    s=await api('jobs/'+job.id+'/wait?timeout=10&after='+encodeURIComponent(s.cursor));
  }
  assert.equal(s.status,'failed');assert.ok(s.units.find(u=>u.file==='ok.test.mjs' && u.state==='passed' && u.attempt===1));
  assert.ok(s.units.find(u=>u.file==='fail.test.mjs' && u.state==='failed'));
});
