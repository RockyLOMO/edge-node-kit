import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { HubEngine } from '../engine.mjs';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import { selectGlobalDispatch } from '../../tools/testing/scheduler-dispatch.mjs';
import { managedPhaseTimeoutMs } from '../../tools/testing/estimate.mjs';

const key = () => randomBytes(32).toString('hex');
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-test-'));
  t.after(async() => { await t.closeHub?.(); rmSync(dir, {recursive:true,force:true,maxRetries:3}); });
  return dir;
};
const spec = {branch:'main',sha:'a'.repeat(40),file:'unit.test.mjs',kind:'node',seconds:10};
const sample = (cpuPercent=4) => ({sessionId:randomUUID(), cpuPercent, cpus:4, busy:false});

test('a fast busy node cannot prevent an eligible idle peer from accepting work', () => {
  const machines = [{machineId:'fast',freeSlots:0,runningRemainingSeconds:[]}, {machineId:'idle',freeSlots:1}]
    .map(m => ({available:true, warmed:true, hasInputs:true, ...m}));
  const pick = selectGlobalDispatch({machines,units:[{unitId:'u',requestId:'r',state:'pending',standardSeconds:40}],
    estimateOf:(_,m)=>m.machineId==='fast'?1:100});
  assert.equal(pick.decisions[0]?.machineId,'idle');
});

test('CPU admission, explicit start, durable settlement, stale session and duplicate done',async t=>{
  const dir=temp(t), id=randomUUID();
  let now=Date.now();
  const hub=new HubEngine({dir,now:()=>now});
  const a=sample(98), b=sample(8);
  hub.submit({id,repo:'repo',items:[spec]});
  for(const [node,s] of [['a',a],['b',b]])await hub.handle(node,'health',s);
  assert.equal((await hub.handle('a','pull',{sessionId:a.sessionId})).offer,null);
  const {offer}=await hub.handle('b','pull',{sessionId:b.sessionId});
  assert.ok(offer?.token);
  const {token,epoch,attempt,ledgerUnitId}=offer;
  const args={token,epoch,attempt,ledgerUnitId,sessionId:b.sessionId};
  assert.equal((await hub.handle('b','accept',args)).ok,true);
  now+=2000;
  assert.equal((await hub.handle('b','renew',args)).ok,true);
  assert.equal(hub.summary(id).safeToWait,false);
  assert.equal((await hub.handle('b','started',{...args,pid:3421})).ok,true);
  assert.equal(hub.summary(id).safeToWait,true);
  const done={...args,result:{code:0,durationMs:1600,error:null,failureKind:null}};
  const invalid=await hub.handle('b','done',{...done,sessionId:randomUUID()}).catch(()=>({ok:false}));
  assert.equal(invalid.ok,false);
  for(let i=0;i<2;i++) assert.equal((await hub.handle('b','done',done)).ok,true);
  assert.equal(hub.summary(id).status,'passed');
  assert.equal(hub.summary(id).finishedAt,now,'终态批次摘要带 finishedAt');
  assert.equal(hub.summary(id).units[0].finishedAt,now,'终态单元带 result.finishedAt');
  assert.ok(Number.isFinite(hub.summary(id).units[0].startedAt) && hub.summary(id).units[0].startedAt<=now,'终态单元带有效 startedAt');
  assert.equal(hub.summary(id).units[0].machineId,'b');
  assert.ok(!JSON.stringify(hub.summary(id)).includes(token));
  hub.close();
  const restored=new HubEngine({dir});
  assert.equal(restored.summary(id).status,'passed');
  assert.equal(restored.summary(id).finishedAt,now,'重载后仍保留持久化 finishedAt');
  assert.equal(restored.summary(id).units[0].finishedAt,now);
  assert.equal(restored.summary(id).units[0].prepareMs,1600);
  assert.equal(restored.summary(id).units[0].executionMs,0);
  restored.close();
});

test('server authorizes by role, pins branch, rejects injection and wakes long waits on failed unit',async t=>{
  const dir=temp(t);
  const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-b','main');
  writeFileSync(join(dir,spec.file),'throw Error("fixture");');
  writeFileSync(join(dir,'extra.test.mjs'),'// independent');
  git('add','--',spec.file,'extra.test.mjs');
  git('-c','user.email=test@example.invalid','-c','user.name=fixture','commit','-m','fixture');
  const adminToken=key(), token=key(),id=randomUUID();
  const svc=await start({dir:join(dir,'service'),port:0,adminToken,agents:{client:token},repos:{repo:{path:dir,profile:'node'}}});
  t.closeHub=()=>svc.close();
  const base='http://127.0.0.1:'+svc.server.address().port+'/v1/';
  const req=(route,auth=adminToken,body)=>fetch(base+route,{headers:{authorization:'Bearer '+auth,'content-type':'application/json'},
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(10000)});
  const api=async (...argv)=>{const r=await req(...argv);const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data};
  git('branch','other');
  const submit={id,repo:'repo',branches:['main','other'],tests:[spec.file,spec.file]};
  assert.equal((await req('jobs',token,submit)).ok,false);
  assert.equal((await req('jobs',adminToken,{...submit,tests:['../escape.test.mjs']})).ok,false);
  const batch=await api('jobs',adminToken,submit);
  assert.equal(batch.units.length,1);
  assert.deepEqual(batch.branches,['main','other']);
  const oldSha=git('rev-parse','HEAD');
  assert.equal(batch.units[0].sha,oldSha);
  assert.equal((await api('jobs',adminToken,submit)).id,id);
  const follow={...submit,id:randomUUID(),afterJob:id};
  assert.equal((await req('jobs',adminToken,{...follow,afterJob:follow.id})).status,400);
  assert.equal((await req('jobs',adminToken,{...follow,afterJob:randomUUID()})).status,400);
  assert.equal((await api('jobs',adminToken,follow)).waitingFor,id);
  assert.equal((await req('jobs',adminToken,{...submit,id:follow.id})).status,409);
  const health=sample(), {sessionId}=health;
  const agentSock=createSocket({baseUrl:'http://127.0.0.1:'+svc.server.address().port,token});
  t.after(()=>agentSock.close());
  const agent=(route,body={})=>agentSock.call(route,{sessionId,...body},{timeoutMs:10000});
  // 旧的六个 HTTP 控制 POST 入口已下线：一律 404，控制只走 Socket.IO
  assert.equal((await req('agent/health',token,{sessionId,...sample()})).status,404);
  await agent('health',health);
  const policy='jobs/'+id+'/policy';
  assert.equal((await req(policy,token,{paused:true})).ok,false);
  assert.equal((await req(policy,adminToken,{paused:'true'})).status,400);
  await api(policy,adminToken,{paused:true});
  assert.equal((await api('jobs/'+id)).paused,true);
  assert.ok(!(await agent('pull')).offer);
  assert.equal((await api('jobs/'+id)).counts.pending,1);
  await api(policy,adminToken,{paused:false});
  const {offer}=await agent('pull');
  const grant={ledgerUnitId:offer.ledgerUnitId,token:offer.token,attempt:offer.attempt,epoch:offer.epoch};
  await agent('accept',grant);
  await agent('started',{...grant,pid:1234});
  await api(policy,adminToken,{paused:true});
  assert.equal((await api('jobs/'+id)).counts.running,1);
  await api(policy,adminToken,{paused:false});
  const state=await api('jobs/'+id);
  assert.equal(state.inputs.length,2);
  assert.equal(state.total,1);
  assert.ok(state.inputs.every(input=>input.sha===oldSha));
  const wait=api('jobs/'+id+'/wait?timeout=30&after='+encodeURIComponent(state.cursor));
  await agent('done',{...grant,result:{code:1,durationMs:38,error:'fixture error',failureKind:'product'}});
  const result=await wait;
  assert.equal(result.status,'failed');
  assert.match(result.units[0].error,/fixture error/);
  assert.equal((await api('jobs/'+follow.id)).waitingFor,null);
  writeFileSync(join(dir,spec.file),'// now changed');
  git('add','--',spec.file);
  git('-c','user.email=test@example.invalid','-c','user.name=fixture','commit','-m','changed');
  const collect=()=>api('jobs/'+id+'/result',adminToken,{});
  const [one,two]=await Promise.all([collect(),collect()]);
  const delta=one.increments.find(r=>r.branch==='main');
  assert.equal(delta.review,null);
  assert.ok(delta.jobId);
  assert.equal(two.increments[0].jobId,delta.jobId);
  assert.equal((await collect()).increments[0].jobId,delta.jobId);
  assert.equal(one.increments.find(r=>r.branch==='other').jobId,null);
  assert.equal(one.status,'failed');
  assert.equal(one.units[0].sha,oldSha);
  const next=await api('jobs/'+delta.jobId);
  assert.equal(next.parentId,id);
  assert.equal(next.units[0].sha,git('rev-parse','HEAD'));

  // A different head must not reuse the first child. A manual run with extra
  // selectors or a predecessor must not stand in for the requested increment.
  writeFileSync(join(dir,spec.file),'// changed again');
  git('add','--',spec.file);
  git('-c','user.email=test@example.invalid','-c','user.name=fixture','commit','-m','newer');
  const manual={...submit,id:randomUUID(),branches:['main'],tests:[spec.file]};
  await api('jobs',adminToken,manual);
  await api('jobs',adminToken,{...manual,id:randomUUID(),afterJob:manual.id});
  await api('jobs',adminToken,{...manual,id:randomUUID(),tests:[spec.file,'extra.test.mjs']});
  const reused=(await collect()).increments.find(r=>r.branch==='main');
  assert.equal(reused.jobId,manual.id);
  assert.equal(reused.reused,true);
  assert.equal((await api('jobs/'+manual.id)).parentId,undefined);
});

test('hot join can claim remaining work, disconnection never duplicates completed work', async t=>{
  const dir=temp(t), id=randomUUID();
  let now=Date.now();
  const hub=new HubEngine({dir,now:()=>now});
  t.closeHub=()=>hub.close();
  hub.submit({id,repo:'repo',items:[spec,{...spec,file:'more.test.mjs'}]});
  const a=sample(), b=sample();
  const act=(node,op,body={})=>hub.handle(node,op,{sessionId:(node==='a'?a:b).sessionId,...body});
  await act('a','health',a);
  const grant=async node=>{
    const {offer}=await act(node,'pull');
    assert.ok(offer);
    const {ledgerUnitId,epoch,attempt,token}=offer;
    const g={ledgerUnitId,epoch,attempt,token};
    assert.ok((await act(node,'accept',g)).ok);
    assert.ok((await act(node,'started',{...g,pid:14})).ok);
    return g;
  };
  const lost=await grant('a');
  await act('a','health',{...a,busy:true});
  await act('b','health',b);
  const completed=await grant('b');
  assert.notEqual(lost.ledgerUnitId,completed.ledgerUnitId);
  const result={code:0,durationMs:1000,error:null,failureKind:null};
  await act('b','done',{...completed,result});
  for(let n=0;n<35;n++){now+=2000;await act('b','health',b);hub.tick()}
  const takeover=await grant('b');
  assert.equal(takeover.ledgerUnitId,lost.ledgerUnitId);
  assert.ok(takeover.epoch>lost.epoch);
  await act('a','done',{...lost,result}).catch(()=>{});
  assert.notEqual(hub.summary(id).status,'passed');
  await act('b','done',{...takeover,result});
  assert.equal(hub.summary(id).status,'passed');
});

test('silent process alerts before bounded takeover, no early duplicate',async t=>{
  let now=Date.now();
  const hub=new HubEngine({dir:temp(t),now:()=>now}), id=randomUUID(), h=sample();
  hub.submit({id,repo:'repo',items:[spec]});
  await hub.handle('n','health',h);
  const {offer}=await hub.handle('n','pull',h);
  const args={...offer,sessionId:h.sessionId};
  await hub.handle('n','accept',args);
  await hub.handle('n','started',{...args,pid:1234});
  for(let i=1;i<=10;i++){
    now+=30_000;
    await hub.handle('n','health',{...h,busy:true});
    const r=await hub.handle('n','renew',{...args,silentMs:i*30_000});
    assert.equal(r.stop,i===10?'timeout':undefined);
    assert.equal(hub.summary(id).alerts.some(a=>a.code==='NO_OUTPUT'),i>=4);
    assert.equal(hub.summary(id).counts.running,1);
  }
  await hub.handle('n','done',{...args,result:{code:1,durationMs:300000,error:'server-timeout',failureKind:'infra'}});
  assert.equal(hub.summary(id).counts.pending,1);
  hub.close();
});

test('restart preserves a valid grant, drain forbids new leases, hub mode reaches another worker',async t=>{
  const dir=temp(t),id=randomUUID(),a=sample(),b=sample();
  let now=Date.now(),enabled=true;
  const config={dir,now:()=>now,policyOf:m=>({enabled:m!=='a'||enabled,delivery:m==='b'?'hub':'auto'})};
  let hub=new HubEngine(config);
  hub.submit({id,repo:'repo',items:[spec,{...spec,file:'two.test.mjs'}]});
  await hub.handle('a','health',a);
  const {offer}=await hub.handle('a','pull',a);
  const grant={...offer,sessionId:a.sessionId};
  await hub.handle('a','accept',grant);
  await hub.handle('a','started',{...grant,pid:211});
  now+=10000;
  await hub.handle('a','renew',grant);
  hub.close();
  enabled=false;
  hub=new HubEngine(config);
  assert.equal((await hub.handle('a','renew',grant)).ok,true);
  assert.equal((await hub.handle('a','done',{...grant,result:{code:0,durationMs:10000}})).ok,true);
  await hub.handle('a','health',a);
  assert.equal((await hub.handle('a','pull',a)).offer,null);
  assert.equal(hub.summary(id).etaSeconds,null);
  await hub.handle('b','health',b);
  const next=await hub.handle('b','pull',b);
  assert.equal(next.offer.delivery,'hub');
  assert.notEqual(next.offer.ledgerUnitId,offer.ledgerUnitId);
  assert.equal(hub.summary(id).counts.passed,1);
  hub.close();
});

test('server applies per-node settings live and reports disabled capacity',async t=>{
  const dir=temp(t),adminToken=key(),token=key();
  const svc=await start({dir,port:0,adminToken,agents:{peer:token},repos:{repo:{path:dir,profile:'node'}}});
  t.closeHub=()=>svc.close();
  const auth={authorization:'Bearer '+adminToken};
  const nodes=async()=>fetch('http://127.0.0.1:'+svc.server.address().port+'/v1/nodes',{headers:auth}).then(r=>r.json());
  const sock=createSocket({baseUrl:'http://127.0.0.1:'+svc.server.address().port,token});
  t.after(()=>sock.close());
  assert.equal((await sock.call('health',sample())).ok,true);
  assert.equal((await fetch('http://127.0.0.1:'+svc.server.address().port+'/v1/agent/health',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(sample())})).status,404);
  assert.ok(Array.isArray(await nodes()));
  writeFileSync(join(dir,'node-policy.json'),JSON.stringify({peer:{enabled:false,delivery:'hub'}}));
  await new Promise(resolve=>setTimeout(resolve,2300));
  assert.equal((await nodes())[0].enabled,false);
  assert.equal((await nodes())[0].delivery,'hub');
});

test('unified admin basic login can read status and administer nodes; anonymous, wrong basic, and agent token stay rejected',async t=>{
  const dir=temp(t),adminToken=key(),token=key();
  const {createHash}=await import('node:crypto');
  const viewer='Basic '+Buffer.from('viewer:'+key()).toString('base64');
  writeFileSync(join(dir,'viewer.sha256'),createHash('sha256').update(viewer).digest('hex'));
  const svc=await start({dir,port:0,adminToken,agents:{peer:token},repos:{repo:{path:dir,profile:'node'}}});
  t.closeHub=()=>svc.close();
  const url='http://127.0.0.1:'+svc.server.address().port;
  const request=(path,authorization,body)=>fetch(url+path,{headers:{authorization,'content-type':'application/json'},
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
  const unauth=await request('/','');
  assert.equal(unauth.status,401);
  assert.ok(unauth.headers.get('www-authenticate').startsWith('Basic'));
  const view=await request('/api/status',viewer);
  assert.equal(view.status,200);
  const raw=await view.text();
  assert.ok(!raw.includes(token)&&!raw.includes(adminToken));
  const parsedStatus=JSON.parse(raw);
  assert.ok(Array.isArray(parsedStatus.nodes)&&Array.isArray(parsedStatus.jobs));
  assert.ok(parsedStatus.github && parsedStatus.github.weight===100 && !('githubRuns' in parsedStatus) && !('slots' in parsedStatus.github));
  assert.ok(parsedStatus.anzhiServer && parsedStatus.anzhiServer.displayOnly === true && !parsedStatus.nodes.some(n => n.displayOnly === true));
  const route='/v1/nodes/peer/policy', admin='Bearer '+adminToken;
  for(const bad of ['','Basic wrong','Bearer '+token])assert.equal((await request(route,bad,{enabled:false})).status,401);
  assert.equal((await request(route,viewer,{enabled:false,delivery:'hub',weight:8})).status,200);
  assert.equal((await request(route,admin,{delivery:'ssh'})).status,400);
  assert.equal((await request(route,admin,{weight:0})).status,400);
  assert.equal((await request(route,admin,{enabled:true})).status,200);
  assert.equal((await request('/','Basic wrong')).status,401);
  assert.equal((await request('/',viewer)).status,200);
  assert.equal((await request('/dashboard.js',viewer)).status,200);
  const {readFileSync}=await import('node:fs');
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'node-policy.json'),'utf8')).peer,{enabled:true,delivery:'hub',weight:8});
});

test('failure summary does not hide test assertions behind Vite warnings',async()=>{
  const {failureDetail}=await import('../testagent/agent.mjs');
  const text=failureDetail({stdout:'Error: not visible\nExpected: visible\ntown.spec.ts:24:1\n4 failed',stderr:'chunk size warning '.repeat(600)});
  assert.match(text,/not visible/);assert.match(text,/town.spec.ts/);assert.doesNotMatch(text,/chunk size/);
});

test('failure summary extracts Windows spec stack locations without absolute checkout paths',async()=>{
  const {failureDetail}=await import('../testagent/agent.mjs');
  const longPath=['D:','.runtime','testhub','work','checkouts','xiaowang','a'.repeat(40),
    'game','tests','e2e','supermarket','supermarket.doc65-motion.spec.ts:135:39'].join('\\');
  const text=failureDetail({
    stdout:[
      '1) [ipad] supermarket.doc65-motion.spec.ts:80:1 › entry',
      'Error: expect(locator).toBeVisible() failed',
      'Locator: locator("button.save")',
      'Expected: visible',
      'Received: hidden',
      'Timeout: 5000ms',
      'Call log:',
      '  - waiting for locator("button.save")',
      `    at expectVisible (${longPath})`,
    ].join('\n'),
    stderr:'chunk size warning '.repeat(50),
  });
  assert.match(text,/expectVisible \(supermarket\.doc65-motion\.spec\.ts:135:39\)/);
  assert.match(text,/Error: expect\(locator\)\.toBeVisible\(\) failed/);
  assert.match(text,/Expected: visible/);
  assert.match(text,/Received: hidden/);
  assert.match(text,/waiting for locator\("button\.save"\)/);
  assert.doesNotMatch(text,/D:\\|checkouts|\.runtime|chunk size/);
});

test('failure summary keeps Unix spec locations as filename and line column',async()=>{
  const {failureDetail}=await import('../testagent/agent.mjs');
  const text=failureDetail({
    stdout:'',
    stderr:[
      'Error: boom',
      '    at helperAction (/home/runner/work/repo/game-client/tests/e2e/shop/checkout.spec.ts:42:7)',
    ].join('\n'),
  });
  assert.match(text,/helperAction \(checkout\.spec\.ts:42:7\)/);
  assert.match(text,/Error: boom/);
  assert.doesNotMatch(text,/\/home\/|runner|game-client\/tests/);
});

test('failure summary falls back to sanitized raw output without a stack location',async()=>{
  const {failureDetail}=await import('../testagent/agent.mjs');
  const raw='worker exited before writing a stack trace';
  assert.equal(failureDetail({stdout:raw,stderr:''}),raw);
  const redacted=failureDetail({stdout:'plain failure token=supersecret',stderr:''});
  assert.match(redacted,/plain failure token=\[redacted\]/);
  assert.doesNotMatch(redacted,/supersecret/);
});

test('a queued batch survives restart and only starts after an unsuccessful predecessor settles',async t=>{
  const dir=temp(t),id=randomUUID(),next=randomUUID(),s=sample();
  let hub=new HubEngine({dir});
  hub.submit({id,repo:'repo',items:[spec]});
  hub.submit({id:next,repo:'repo',items:[{...spec,file:'second.test.mjs'}],afterJob:id});
  hub.close();
  hub=new HubEngine({dir});
  assert.equal(hub.summary(next).waitingFor,id);
  await hub.handle('a','health',s);
  const pull=async()=> (await hub.handle('a','pull',s)).offer;
  const first=await pull();
  assert.equal(first.file,spec.file);
  const args={...first,sessionId:s.sessionId};
  await hub.handle('a','accept',args);
  await hub.handle('a','started',{...args,pid:1234});
  const peer=sample();
  await hub.handle('b','health',peer);
  assert.equal((await hub.handle('b','pull',peer)).offer,null);
  await hub.handle('a','done',{...args,result:{code:1,durationMs:42,error:'assertion'}});
  assert.equal(hub.summary(id).status,'failed');
  assert.equal(hub.summary(next).waitingFor,null);
  const second=(await hub.handle('b','pull',peer)).offer??await pull();
  assert.equal(second?.file,'second.test.mjs');
  hub.close();
});

test('removing a node registration preserves historical ledger but rejects its old token and excludes it from the pool',async t=>{
  const dir=temp(t), adminToken=key(), retired=key(), peer=key();
  const config={dir,port:0,adminToken,repos:{repo:{path:dir,profile:'node'}}};
  let svc=await start({...config,agents:{retired,peer}});
  t.closeHub=()=>svc.close();
  let url='http://127.0.0.1:'+svc.server.address().port;
  const request=(path,token,body)=>fetch(url+'/v1/'+path,{
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
  const s1=createSocket({baseUrl:url,token:retired});
  assert.ok((await s1.call('health',sample())).ok);
  assert.equal((await (await request('nodes',adminToken)).json()).length,1);
  await svc.close();
  svc=await start({...config,agents:{peer}});
  url='http://127.0.0.1:'+svc.server.address().port;
  s1.close();
  const s2=createSocket({baseUrl:url,token:retired});
  const err=await s2.call('health',sample(),{timeoutMs:2000}).then(()=>null,e=>e);
  s2.close();
  assert.equal(err?.status,401,'revoked token rejected by Socket.IO handshake');
  assert.deepEqual(await (await request('nodes',adminToken)).json(),[]);
  assert.equal((await request('nodes/retired/policy',adminToken,{enabled:true})).status,404);
});

const setupRunning = async (t, items, nowRef) => {
  const dir=temp(t), id=randomUUID(), h=sample(8);
  const hub=new HubEngine({dir,now:()=>nowRef.now});
  t.closeHub=()=>hub.close();
  hub.submit({id,repo:'repo',items});
  await hub.handle('n','health',h);
  const {offer}=await hub.handle('n','pull',h);
  assert.ok(offer);
  const args={...offer,sessionId:h.sessionId};
  assert.equal((await hub.handle('n','accept',args)).ok,true);
  assert.equal((await hub.handle('n','started',{...args,pid:4101})).ok,true);
  return {dir,id,hub,h,args};
};

test('quiet game-e2e keeps the alert but stops only at managed budget, then waits for termination receipt', async t => {
  const nowRef={now:1_800_000_000_000};
  const e2e={...spec,kind:'game-e2e',file:'game-client/tests/e2e/long.spec.ts'};
  const {id,hub,h,args}=await setupRunning(t,[e2e],nowRef);
  const startedAt=nowRef.now;
  const budgetMs=managedPhaseTimeoutMs({id:'game-e2e',kind:'e2e',files:[e2e.file]});
  let sawAlert=false;
  for(let elapsed=50_000; elapsed<budgetMs; elapsed+=50_000){
    nowRef.now=startedAt+elapsed;
    await hub.handle('n','health',h);
    const r=await hub.handle('n','renew',{...args,silentMs:elapsed});
    assert.equal(r.ok,true);
    assert.equal(r.stop,undefined,'quiet e2e must not be stopped by silence');
    if(elapsed===300_000){
      const s=hub.summary(id);
      assert.equal(s.alerts.some(a=>a.code==='NO_OUTPUT'),true);
      assert.equal(s.counts.running,1);
      sawAlert=true;
    }
  }
  assert.equal(sawAlert,true);
  nowRef.now=startedAt+budgetMs;
  await hub.handle('n','health',h);
  const stop=await hub.handle('n','renew',{...args,silentMs:budgetMs});
  assert.deepEqual(stop,{ok:true,stop:'timeout'});
  assert.equal(hub.summary(id).counts.running,1,'stop waits for the client termination receipt');
  const done=await hub.handle('n','done',{...args,result:{code:1,durationMs:budgetMs,error:'terminated: server-timeout',failureKind:'infra'}});
  assert.equal(done.ok,true);
  const s=hub.summary(id);
  assert.equal(s.counts.pending,1);
  assert.equal(s.units[0].error,null);
  assert.equal(s.units[0].failureKind,undefined);
  assert.equal(s.units[0].durationMs,undefined);
  assert.ok(!JSON.stringify(s).includes('server-timeout'));
});

test('quiet game-e2e grant is taken over only after budget stop and lease expiry', async t => {
  const nowRef={now:1_800_000_000_000};
  const e2e={...spec,kind:'game-e2e',file:'game-client/tests/e2e/long.spec.ts'};
  const {id,hub,h,args}=await setupRunning(t,[e2e],nowRef);
  const startedAt=nowRef.now;
  const budgetMs=managedPhaseTimeoutMs({id:'game-e2e',kind:'e2e',files:[e2e.file]});
  for(let elapsed=50_000; elapsed<budgetMs; elapsed+=50_000){
    nowRef.now=startedAt+elapsed;
    const r=await hub.handle('n','renew',{...args,silentMs:elapsed});
    assert.equal(r.ok,true);
    assert.equal(r.stop,undefined);
  }
  nowRef.now=startedAt+budgetMs;
  await hub.handle('n','health',h);
  assert.deepEqual(await hub.handle('n','renew',{...args,silentMs:budgetMs}),{ok:true,stop:'timeout'});
  assert.equal(hub.summary(id).counts.running,1);
  nowRef.now += hub.ledger.policy.lease.grantTtlMs + 1;
  hub.tick();
  const s=hub.summary(id);
  assert.equal(s.counts.running??0,0);
  assert.equal(s.counts.pending,1);
  assert.equal(s.units[0].error,null);
});

test('started keeps the first pid and first start time for a grant and rejects overwrites', async t => {
  const nowRef={now:1_800_000_000_000};
  const {id,hub,args}=await setupRunning(t,[{...spec,file:'start.test.mjs'}],nowRef);
  const unit=hub.ledger.getUnit(args.ledgerUnitId);
  const first={pid:unit.grant.pid,startedAt:unit.grant.startedAt,startedAtMs:unit.grant.startedAtMs};
  assert.equal(first.pid,4101);
  nowRef.now+=5_000;
  assert.equal((await hub.handle('n','started',{...args,pid:4101})).ok,true);
  assert.deepEqual({pid:unit.grant.pid,startedAt:unit.grant.startedAt,startedAtMs:unit.grant.startedAtMs},first);
  nowRef.now+=5_000;
  assert.equal((await hub.handle('n','started',{...args,pid:4102})).ok,false);
  assert.deepEqual({pid:unit.grant.pid,startedAt:unit.grant.startedAt,startedAtMs:unit.grant.startedAtMs},first);
  assert.equal(hub.summary(id).units[0].prepareMs,0);
});

test('renew progress is validated, memory-only until done progress persists across restart', async t => {
  const nowRef={now:1_800_000_000_000};
  const {dir,id,hub:firstHub,h,args}=await setupRunning(t,[{...spec,file:'progress.test.mjs'}],nowRef);
  let hub=firstHub;
  const valid={total:5,passed:1,failed:0,skipped:1,current:'game-client/tests/e2e/progress.spec.ts'};
  assert.equal((await hub.handle('n','renew',{...args,silentMs:0,progress:valid})).ok,true);
  assert.deepEqual(hub.summary(id).units[0].progress,valid);
  for(const bad of [
    {...valid,extra:'secret'},
    {...valid,current:'../secret.spec.ts'},
    {...valid,current:'/abs/secret.spec.ts'},
    {...valid,current:'C:/secret.spec.ts'},
    {...valid,current:'game-client\\tests\\secret.spec.ts'},
    {...valid,current:''},
    {...valid,total:0},
    {...valid,passed:3,failed:2,skipped:1},
    {...valid,passed:-1},
    {...valid,total:1.5},
    {total:2,passed:0,failed:0,skipped:0,current:7},
    {total:2,passed:'1',failed:0,skipped:0},
    {total:2,passed:0,failed:0,skipped:0,secret:'x'},
    {total:Number.MAX_SAFE_INTEGER,passed:0,failed:0,skipped:0},
  ]){
    nowRef.now+=1_000;
    const r=await hub.handle('n','renew',{...args,silentMs:0,progress:bad});
    assert.equal(r.ok,true);
  }
  const live=hub.summary(id);
  assert.deepEqual(live.units[0].progress,valid);
  assert.ok(!JSON.stringify(live).includes('secret'));
  hub.close();
  hub=new HubEngine({dir,now:()=>nowRef.now});
  t.closeHub=()=>hub.close();
  assert.equal(hub.summary(id).units[0].progress,undefined,'renew progress is not persisted');
  nowRef.now+=1_000;
  const final={total:5,passed:4,failed:0,skipped:1,current:'game-client/tests/e2e/final.spec.ts'};
  assert.equal((await hub.handle('n','renew',{...args,silentMs:0,progress:final})).ok,true);
  assert.deepEqual(hub.summary(id).units[0].progress,final);
  assert.equal((await hub.handle('n','done',{...args,result:{code:0,durationMs:1000,failureKind:null,progress:final}})).ok,true);
  assert.deepEqual(hub.summary(id).units[0].progress,final);
  hub.close();
  hub=new HubEngine({dir,now:()=>nowRef.now});
  t.closeHub=()=>hub.close();
  const restored=hub.summary(id);
  assert.equal(restored.status,'passed');
  assert.deepEqual(restored.units[0].progress,final);
  assert.ok(!JSON.stringify(restored).includes('secret'));
});

test('done drops malformed progress and never persists untrusted fields', async t => {
  const nowRef={now:1_800_000_000_000};
  const {dir,id,hub,args}=await setupRunning(t,[{...spec,file:'bad-progress.test.mjs'}],nowRef);
  const result={code:0,durationMs:25,failureKind:null,secret:'top-secret',progress:{total:2,passed:1,failed:0,skipped:0,current:'../secret.spec.ts',extra:'secret'}};
  assert.equal((await hub.handle('n','done',{...args,result})).ok,true);
  const s=hub.summary(id);
  assert.equal(s.status,'passed');
  assert.equal(s.units[0].progress,undefined);
  assert.ok(!JSON.stringify(s).includes('secret'));
  const stored=readFileSync(join(dir,'results',`${args.ledgerUnitId}.json`),'utf8');
  assert.ok(!stored.includes('secret'));
  hub.close();
  const restored=new HubEngine({dir,now:()=>nowRef.now});
  t.closeHub=()=>restored.close();
  assert.equal(restored.summary(id).units[0].progress,undefined);
  assert.ok(!JSON.stringify(restored.summary(id)).includes('secret'));
});

test('explicit product failure with code 2 stays failed and is not requeued as infrastructure', async t => {
  const nowRef={now:1_800_000_000_000};
  const {id,hub,args}=await setupRunning(t,[{...spec,file:'product-code2.test.mjs'}],nowRef);
  const done={...args,result:{code:2,durationMs:40,error:'assertion failed',failureKind:'product'}};
  assert.equal((await hub.handle('n','done',done)).ok,true);
  const unit=hub.ledger.getUnit(args.ledgerUnitId);
  assert.equal(unit.state,'failed');
  assert.equal(unit.counts.infraTakeovers,0);
  const s=hub.summary(id);
  assert.equal(s.status,'failed');
  assert.equal(s.units[0].state,'failed');
  assert.equal(s.units[0].failureKind,'product');
  assert.equal(s.units[0].error,'assertion failed');
});

test('retrying an infra-failed unit hides the previous result fields until the retry settles', async t => {
  const nowRef={now:1_800_000_000_000};
  const {id,hub,h,args}=await setupRunning(t,[{...spec,file:'retry.test.mjs'}],nowRef);
  const first=await hub.handle('n','done',{...args,result:{code:1,durationMs:100,error:'first infra error',failureKind:'infra'}});
  assert.equal(first.ok,true);
  let s=hub.summary(id);
  assert.equal(s.counts.pending,1);
  assert.equal(s.units[0].error,null);
  assert.equal(s.units[0].failureKind,undefined);
  assert.equal(s.units[0].durationMs,undefined);
  assert.equal(s.units[0].prepareMs,null);
  assert.ok(!JSON.stringify(s).includes('first infra error'));
  await hub.handle('n','health',h);
  const retry=await hub.handle('n','pull',h);
  assert.ok(retry.offer);
  assert.equal(retry.offer.attempt,2);
  const next={...retry.offer,sessionId:h.sessionId};
  assert.equal((await hub.handle('n','accept',next)).ok,true);
  nowRef.now+=1_000;
  assert.equal((await hub.handle('n','started',{...next,pid:4202})).ok,true);
  s=hub.summary(id);
  assert.equal(s.units[0].state,'running');
  assert.equal(s.units[0].error,null);
  assert.equal(s.units[0].failureKind,undefined);
  assert.ok(!JSON.stringify(s).includes('first infra error'));
  assert.equal((await hub.handle('n','done',{...next,result:{code:1,durationMs:25,error:'second failure',failureKind:'product'}})).ok,true);
  s=hub.summary(id);
  assert.equal(s.status,'failed');
  assert.equal(s.units[0].error,'second failure');
  assert.equal(s.units[0].failureKind,'product');
});

test('interrupted managed E2E is reassigned without turning it into a product failure',async t=>{
  const {id,hub,args}=await setupRunning(t,[{...spec,kind:'game-e2e',file:'game-client/tests/e2e/interrupt.spec.ts'}],{now:1_800_000_000_000});
  const result={code:130,durationMs:3600100,error:'exit 130',failureKind:'product'};
  assert.equal((await hub.handle('n','done',{...args,result})).ok,true);
  const unit=hub.ledger.getUnit(args.ledgerUnitId);
  assert.equal(unit.counts.infraTakeovers,1);
  assert.equal(hub.summary(id).units[0].state,'pending');
});

test('preparation failure leaves the retry for a peer and automatically restores capacity',async t=>{
  let now=Date.now();
  const hub=new HubEngine({dir:temp(t),now:()=>now});
  t.closeHub=()=>hub.close();
  const id=randomUUID(),a=sample(),b=sample();
  hub.submit({id,repo:'repo',items:[spec]});
  await hub.handle('a','health',a);
  const {offer}=await hub.handle('a','pull',a);
  const grant={...offer,sessionId:a.sessionId};
  assert.ok((await hub.handle('a','accept',grant)).ok);
  assert.ok((await hub.handle('a','done',{...grant,result:{code:2,durationMs:500,failureKind:'infra',error:'prepare failed'}})).ok);
  await hub.handle('a','health',a);
  assert.equal(hub.nodes().find(n=>n.machineId==='a').reason,'prepare-backoff');
  assert.equal((await hub.handle('a','pull',a)).offer,null);
  await hub.handle('b','health',b);
  const retry=(await hub.handle('b','pull',b)).offer;
  assert.equal(retry.ledgerUnitId,offer.ledgerUnitId);
  assert.equal(retry.attempt,2);
  now+=120_001;
  await hub.handle('a','health',a);
  assert.equal(hub.nodes().find(n=>n.machineId==='a').freeSlots,1);
});
