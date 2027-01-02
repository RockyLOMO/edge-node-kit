import {test} from 'node:test';
import assert from 'node:assert/strict';
import {start} from '../server.mjs';
import {createSocket} from '../socket.mjs';
import {randomUUID, randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('only a new failure or batch completion wakes the owner',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-wake-'));
  let svc;
  t.after(async()=>{await svc?.close();rmSync(dir,{recursive:true,force:true,maxRetries:30,retryDelay:150});});
  const git=(...args)=>execFileSync('git',args,{cwd:dir,stdio:'ignore'});
  git('init','-b','main');
  const tests=['a.test.mjs','b.test.mjs'];
  for(const f of tests)writeFileSync(join(dir,f),'');
  git('add','--',...tests);
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture');
  const key=()=>randomBytes(32).toString('hex');
  const adminToken=key(),client=key(),sessionId=randomUUID();
  svc=await start({dir:join(dir,'data'),port:0,adminToken,agents:{client},repos:{demo:{path:dir,profile:'node'}}});
  const api=async(path,body,token=adminToken)=>{
    const res=await fetch('http://127.0.0.1:'+svc.server.address().port+'/v1/'+path,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    assert.equal(res.status,200);return res.json();
  };
  const sock=createSocket({baseUrl:'http://127.0.0.1:'+svc.server.address().port,token:client});
  t.after(()=>sock.close());
  const agent=(op,data={})=>sock.call(op,{...data,sessionId},{timeoutMs:10000});
  const batch=await api('jobs',{repo:'demo',branches:['main'],tests});
  const path='jobs/'+batch.id;
  const status=()=>api(path);
  let cursor=batch.cursor;
  for(const code of [1,0]){
    for(const cpuPercent of [99,5]){
      await agent('health',{cpuPercent,busy:false});
      assert.equal((await status()).cursor,cursor);
    }
    const {offer}=await agent('pull');
    const {ledgerUnitId,token,attempt,epoch}=offer;
    const grant={ledgerUnitId,token,attempt,epoch};
    await agent('accept',grant);
    await agent('started',{...grant,pid:123});
    assert.equal((await status()).cursor,cursor);
    const hold=api(path+'/wait?after='+cursor+'&timeout=5');
    await agent('done',{...grant,result:{code,durationMs:200,failureKind:code?'product':null}});
    const event=await hold;
    assert.notEqual(event.cursor,cursor);
    assert.equal(event.counts.failed,1);
    assert.equal(event.status,code?'queued':'failed');
    cursor=event.cursor;
  }
  const report=await api(path+'/report');
  assert.equal(report.final,true);
  assert.equal(report.inputs[0].branch,'main');
  assert.equal(report.breakdown[0].selectors,2);
  assert.equal(report.issues.length,1);
  assert.equal(report.issues[0].state,'failed');
});

test('watch ignores offline, admission and retry changes and resumes a disconnected subscription',async t=>{
  const {runCli}=await import('../cli.mjs');
  const dir=mkdtempSync(join(tmpdir(),'hub-watch-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const file=join(dir,'conf.json');
  writeFileSync(file,JSON.stringify({url:'http://127.0.0.1:1',adminToken:randomBytes(32).toString('hex')}));
  const id=randomUUID();
  let calls=0,out='',err='';
  const code=await runCli(['watch',id,'--after','a'],{env:{TESTHUB_CONFIG:file},stdout:s=>out+=s,stderr:s=>err+=s,
    sleep:async()=>{},fetch:async url=>{
      if(++calls===1)throw Error('connection reset');
      if(calls>3)return new Response('{}',{status:403});
      const s={id,status:'running',cursor:'a',safeToWait:false,alerts:[{code:'OFFLINE'}],units:[{started:true,state:'running'}]};
      if(calls===3){s.cursor='b';s.units[0].state='failed';s.units[0].error='probe failure';}
      return Response.json(s);
    }});
  assert.equal(err,'');
  assert.equal(code,0);
  assert.equal(calls,3);
  assert.equal(JSON.parse(out).cursor,'b');
  assert.equal(JSON.parse(out).failures.length,1);
});

test('wait 子命令对 HTTP 524 做瞬时退避并按原游标续等；非瞬时 400 立即报错不重试',async t=>{
  const {runCli,EXIT_OK,EXIT_CLI_ERROR}=await import('../cli.mjs');
  const dir=mkdtempSync(join(tmpdir(),'hub-wait-524-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:25,retryDelay:250}));
  const file=join(dir,'conf.json');
  writeFileSync(file,JSON.stringify({url:'http://127.0.0.1:1',adminToken:randomBytes(32).toString('hex')}));
  const id=randomUUID();

  let calls=0,out='',err='';
  const afters=[],timeouts=[];
  const code=await runCli(['wait',id,'--after','w0','--timeout','60'],{
    env:{TESTHUB_CONFIG:file},stdout:s=>out+=s,stderr:s=>err+=s,sleep:async()=>{},
    fetch:async url=>{
      calls++;
      const u=new URL(String(url));
      afters.push(u.searchParams.get('after'));
      timeouts.push(Number(u.searchParams.get('timeout')));
      if(calls<=2)return new Response('error code: 524',{status:524});
      return Response.json({id,status:'passed',cursor:'w1',safeToWait:true,alerts:[],units:[{started:true,state:'passed',file:'a'}]});
    },
  });
  assert.equal(err,'');
  assert.equal(code,EXIT_OK);
  assert.equal(calls,3,'两次 524 应自动退避重试至第 3 次拿到终态');
  assert.deepEqual(afters,['w0','w0','w0'],'524 重试保持原游标不变');
  assert.ok(timeouts.every(s=>s>=1&&s<=30),`单次 /wait 超时参数须封顶 30s：${JSON.stringify(timeouts)}`);
  assert.equal(JSON.parse(out).status,'passed');

  let badCalls=0,badErr='';
  const badCode=await runCli(['wait',id,'--after','w0','--timeout','60'],{
    env:{TESTHUB_CONFIG:file},stdout:()=>{},stderr:s=>badErr+=s,sleep:async()=>{},
    fetch:async()=>{badCalls++;return Response.json({ok:false,code:'BAD_REQUEST',error:'bad cursor'},{status:400});},
  });
  assert.equal(badCode,EXIT_CLI_ERROR);
  assert.equal(badCalls,1,'非瞬时 400 必须立即失败，绝不重试');
  assert.ok(badErr.includes('HTTP 400'));
});
