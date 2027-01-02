import { SchedulerLedger, TERMINAL_UNIT_STATES, normalizeProgress, caseSummaryOf, detailMetaOf } from '../tools/testing/scheduler-ledger.mjs';
import { managedPhaseTimeoutMs } from '../tools/testing/estimate.mjs';
import { sha256Hex } from '../tools/testing/scheduler-policy.mjs';
import { medianOf } from './shard-balance.mjs';
import { recordCaseDurations } from './case-durations.mjs';
import { computeMachineSlots, normalizeCpuBudget } from './cpu-budget.mjs';
import { isFpsGpuUnit } from './gpu-perf.mjs';
import { isCameraUnit, normalizeCameraInfo } from './camera.mjs';
import { sanitizeSeedState, sanitizeSeedSyncResult } from './seed-sync.mjs';
import { sanitizeCliConfigState } from './cli-config-sync.mjs';
const end = new Set(TERMINAL_UNIT_STATES);
const stale = {ok:false,code:'STALE_LEASE'};
const isGameE2e = (unit) => (unit?.spec?.kind ?? unit?.kind) === 'game-e2e';
const normalizedRepoPath = (value) => String(value ?? '').replace(/\\/g,'/');
const isVisualUnit = (unit) => Boolean(unit?.spec?.visual ?? unit?.visual);
// 动态视觉逐帧采样 / MediaRecorder 录像（visual 分片）与 FPS 帧率性能测量对同机 CPU 争用敏感：
// 多实例机器若把 2–3 个此类分片压进同一 Job Object 共享 CPU 组，会互相抢占导致假超时、排班错过和帧率失真。
// 摄像头测试独占物理机，避免两台浏览器同时抢同一颗物理摄像头导致 NotReadableError/绿屏。
// 复用 scheduler-ledger / machineEligibility 既有 exclusive 契约（NO_CAPACITY 排队而非永久 blocked）：
// 独占单元只在完全空闲（running+reserved 均为 0）的物理机启动，且独占期间其它单元不得并入。
// 只写 ledger 单元顶层 exclusive 字段，不改 spec，TestAgent 收到的执行参数完全不变（无需升级 TestAgent）。
export const isExclusiveMeasurementUnit = (unit) => isVisualUnit(unit) || isFpsGpuUnit(unit) || isCameraUnit(unit);
// Multi-case visual shards can occupy all workers for tens of minutes. Preserve
// inter-batch fairness and the default critical-path order within each class.
const dispatchClass = unit => !isGameE2e(unit) ? 0 : isVisualUnit(unit) ? 2 : 1;
const hubUnitOrder = (a,b) => dispatchClass(a) - dispatchClass(b);
const etaSampleKeyOf = (unit) => {
  const spec=unit?.spec ?? {};
  return isVisualUnit(unit) ? `visual:${normalizedRepoPath(spec.file ?? unit?.files?.[0])}` : `kind:${spec.kind ?? unit?.kind ?? ''}`;
};
const isEtaSample = (unit) => {
  if(unit?.state!=='passed'||!unit.result)return false;
  const result=unit.result;
  if(!Number.isFinite(result.durationMs)||result.durationMs<0)return false;
  if(Number.isFinite(result.code)&&result.code!==0)return false;
  if(result.failureKind||(result.outcome&&result.outcome!=='passed'))return false;
  if(typeof result.error==='string'&&/interrupt/i.test(result.error))return false;
  return true;
};
const etaSecondsOf = (unit,medians) => {
  const spec=unit?.spec ?? {};
  const files=Math.max(1,(spec.files ?? unit?.files)?.length||1);
  const key=etaSampleKeyOf(unit);
  return medians.has(key)?Math.max(1,medians.get(key)*(isVisualUnit(unit)?1:files)):unit.standardSeconds;
};
const posMs=(v)=>(typeof v==='number'&&Number.isFinite(v)&&v>0?v:(typeof v==='string'&&v.trim()!==''&&Number.isFinite(Number(v))&&Number(v)>0?Number(v):null));
const isoMs=(v)=>{if(typeof v!=='string'||!v)return null;const t=Date.parse(v);return Number.isFinite(t)&&t>0?t:null;};
// 账本 completeUnit / unit-blocked 会把 u.grant 清空：这里从 result.finishedAt / result.at / history 推回单元的起止毫秒时间戳，
// 供 /v1/batches、/api/batches 与看板「已历时」（终态 = 完成时间 − 提交时间）统一读取，不再依赖恒为 null 的旧字段。
const unitTimeBounds=(u,result,request)=>{
  const hist=Array.isArray(u.history)?u.history:[];
  let histStart=null,histEnd=null;
  for(let i=hist.length-1;i>=0;i--){
    const h=hist[i];
    if(histEnd===null&&(h.event==='completed'||h.event==='blocked'))histEnd=posMs(h.at);
    if(histStart===null&&h.event==='accepted')histStart=posMs(h.at);
    if(histStart!==null&&histEnd!==null)break;
  }
  const cancelledAt=posMs(request?.cancelledAt);
  const finishedAt=posMs(result?.finishedAt)??isoMs(result?.at)??histEnd??cancelledAt;
  let startedAt=posMs(result?.startedAt)??posMs(u.grant?.startedAtMs??u.grant?.startedAt??u.grant?.grantedAtMs)??histStart;
  const dur=result&&Number.isFinite(result.durationMs)?Math.max(0,result.durationMs):null;
  if(startedAt===null&&finishedAt!==null&&dur!==null){
    const prep=result&&Number.isFinite(result.prepareMs)?result.prepareMs:0;
    startedAt=Math.max(posMs(request?.submittedAt)??0,finishedAt-dur+prep);
  }
  return {startedAt:startedAt??null,finishedAt:finishedAt??(end.has(u.state)?(posMs(request?.submittedAt)):null)};
};

// Project the shared single-writer ledger onto the HTTP contract. No host owns a queue.
export class HubEngine {
  constructor({dir, now=Date.now, policyOf=()=>({enabled:true,delivery:"auto"}),paused=id=>false,cpuBudgetOf=null,extraLabelsOf=null} = {}) {
    this.dir = dir;
    this.policyOf=policyOf;
    this.paused=paused;
    this.now=now;
    this.cpuBudgetOf=typeof cpuBudgetOf==='function'?cpuBudgetOf:()=>normalizeCpuBudget(null);
    this.extraLabelsOf=typeof extraLabelsOf==='function'?extraLabelsOf:()=>[];
    this.agentLabels=new Map();
    this.latencySamples=new Map();
    this.lastExpandAt=new Map();
    this.idleSince=new Map();
    this.liveProgress=new Map();
    this.prepareBackoff=new Map();
    this.medians=new Map();
    this.ledger=new SchedulerLedger({dir,now,requestPaused:paused,unitOrder:hubUnitOrder,unitMachineFilter:(unit,mid)=>policyOf(mid).enabled&&this.isFpsAllowedMachine(unit,mid)&&
      (!unit.spec?.visual||this.ledger.getMachine(mid)?.snapshot?.visualShards===true),estimateOf:(unit,view)=>{
      // 用历史成功样本的中位数（按 visual:<file> 或 repo 内的 kind:<kind> 分组）作为执行时长估计；没有样本才回落 standardSeconds。
      // 旧代码永远用 unit.standardSeconds（厨房分片为 75s，实测 1100–2300s），导致 F 完成时间预测严重失真。
      const repo=this.repoOfUnit(unit);
      const key=this.medianKeyFor(unit,repo);
      const median=this.medians.get(key);
      const files=Math.max(1,(unit?.spec?.files ?? unit?.files)?.length||1);
      const base=median!==undefined?median*(isVisualUnit(unit)?1:files):(unit.standardSeconds ?? unit?.spec?.seconds);
      const {snapshot}=this.ledger.getMachine(view.machineId);
      const rawEstimate=base / (snapshot?.multiInstance===true?1:Math.max(.1,1-(snapshot?.machineCpuPercent ?? 100)/100));
      const rawWeight=Number(policyOf(view.machineId)?.weight);
      const weight=Number.isFinite(rawWeight)&&rawWeight>=1?rawWeight:5;
      const weightedEstimate=rawEstimate*(5/weight);
      // FPS/渲染性能 E2E：物理机内部优先有独显（discrete）的机器，其次集显；estimate 越大 predictFinishSeconds 的 F 越靠后
      if(isFpsGpuUnit(unit)){
        const gk=snapshot?.gpu?.kind;
        if(gk!=='discrete')return weightedEstimate*(gk==='integrated'?2.5:3);
      }
      // 摄像头 E2E：优先有物理摄像头且非 Session 0 隔离会话的机器，其次其它摄像头机器，无摄像头机器加惩罚但可兜底（绝不硬卡死）
      if(isCameraUnit(unit)){
        const tagged=this.labelsFor(view.machineId).includes('camera');
        if(snapshot?.camera?.kind==='physical'||tagged){
          if(snapshot?.camera?.kind!=='physical'||snapshot?.camera?.interactive!==false)return weightedEstimate;
          return weightedEstimate*2.5;
        }
        return weightedEstimate*4;
      }
      return weightedEstimate;
    }}).load({resumeGrants:true});
    for(const m of Object.values(this.ledger.state.machines)){
      if(m && Array.isArray(m.snapshot?.labels))this.agentLabels.set(m.machineId,[...m.snapshot.labels]);
    }
    this.refreshMedians();
  }
  // 物理机到 Hub 的心跳往返延迟：只保留最近 10 次采样求简单平均，供看板作粗略参考（不参与调度）
  recordLatency(machineId, rawSample, reset=false){
    if(reset)this.latencySamples.delete(machineId);
    const sample=rawSample;
    if(typeof rawSample==='number'&&Number.isFinite(rawSample)&&rawSample>=0&&rawSample<=30_000){
      const samples=this.latencySamples.get(machineId)??[];
      samples.push(Math.round(sample));
      if(samples.length>10)samples.shift();
      this.latencySamples.set(machineId,samples);
      return Math.round(samples.reduce((a,b)=>a+b,0)/samples.length);
    }
    return null;
  }
  labelsFor(machineId){
    const agent=this.agentLabels.get(machineId)??[];
    const extra=this.extraLabelsOf(machineId)??[];
    return [...new Set([...agent,...extra])];
  }
  isFpsAllowedMachine(unit,mid){
    if(!isFpsGpuUnit(unit))return true;
    // FPS/帧率性能测试只分配有物理显示适配器的物理节点（不派虚拟显卡环境；GA 池已在 Hub 统一调度层排除）
    if(mid==='ga-ci')return false;
    const m=this.ledger.getMachine(mid);
    if(!m)return false;
    if(m.snapshot?.gpu?.kind==='virtual')return false;
    return true;
  }
  syncMachineLabels(machineId){
    const m=this.ledger.getMachine(machineId);
    if(m&&m.snapshot)m.snapshot={...m.snapshot,labels:this.labelsFor(machineId)};
  }
  repoOfUnit(unit){
    const ledger=this.ledger;
    if(!ledger)return undefined;
    for(const rid of unit?.requests??[]){const repo=ledger.state.requests[rid]?.repo;if(repo)return repo;}
    return undefined;
  }
  medianKeyFor(unit,repo){
    const spec=unit?.spec??{};
    if(isVisualUnit(unit))return `${repo ?? ''}|visual:${normalizedRepoPath(spec.file ?? unit?.files?.[0])}`;
    return `${repo ?? ''}|kind:${spec.kind ?? unit?.kind ?? ''}`;
  }
  refreshMedians(){
    const samples=new Map();
    for(const u of Object.values(this.ledger.state.units)){
      if(!isEtaSample(u))continue;
      const key=this.medianKeyFor(u,this.repoOfUnit(u));
      const files=Math.max(1,(u.spec?.files ?? u.files)?.length||1);
      const executionMs=Math.max(0,u.result.durationMs-(u.result.prepareMs??0))/1000/(isVisualUnit(u)?1:files);
      if(!samples.has(key))samples.set(key,[]);
      samples.get(key).push(executionMs);
    }
    const next=new Map();
    for(const [key,times] of samples){const m=medianOf(times);if(m!==undefined)next.set(key,m);}
    this.medians=next;
  }
  tick(){this.refreshMedians();this.ledger.sweep()}
  coolingDown(id){
    const until=this.prepareBackoff.get(id);
    if(!until)return false;
    if(until>this.now())return true;
    this.prepareBackoff.delete(id);
    return false;
  }
  close(){this.ledger.snapshot()}
  nodes(){
    return this.ledger.getQueueSnapshot().machines.map(m=>{
      const s=this.ledger.getMachine(m.machineId).snapshot;
      const policy=this.policyOf(m.machineId);
      return {...m,...policy,weight:policy.weight??5,...(this.coolingDown(m.machineId)?{available:false,freeSlots:0,reason:'prepare-backoff'}:{}),...(!policy.enabled?{available:false,freeSlots:0,reason:'disabled'}:{}),elevated:s?.elevated===true,visualShards:s?.visualShards===true,labels:s?.labels??[],cpuPercent:s?.machineCpuPercent,
        freeMemMb:s?.freeMemMb??null,totalMemMb:s?.totalMemMb??null,diskFreeBytes:s?.diskFreeBytes??null,diskTotalBytes:s?.diskTotalBytes??null,diskDrive:s?.diskDrive??null,
        cpus:s?.cpus??null,cpuModel:s?.cpuModel??null,workDir:s?.workDir??null,gpu:s?.gpu??null,camera:s?.camera??null,agentVersion:s?.agentVersion??null,agentCleanup:s?.agentCleanup??null,seedState:s?.seedState??null,seedSyncResult:s?.seedSyncResult??null,cliConfigState:s?.cliConfigState??null,
        targetSlots:s?.targetSlots??null,multiInstance:s?.multiInstance===true,latencyMs:s?.latencyMs??null,online:m.snapshotAgeMs!==null && m.snapshotAgeMs<=this.ledger.policy.lease.dispatchStaleMs};
    });
  }
  list(){return Object.keys(this.ledger.state.requests).map(id=>this.summary(id))}
  submit({id,repo,items,afterJob}){
    if(afterJob && (afterJob===id||!this.ledger.state.requests[afterJob])) throw Error('Unknown predecessor');
    const units=items.map((spec,i)=>({unitId:sha256Hex(id+'-'+i),requestId:id,standardSeconds:spec.seconds,
      phaseId:spec.kind,kind:spec.kind,files:spec.files??[spec.file],spec,
      ...(isExclusiveMeasurementUnit({spec})?{exclusive:true}:{})}));
    this.ledger.submitRequest({request:{requestId:id,repo,runId:id,afterJob},units});
    return this.summary(id);
  }
  summary(id){
    const request=this.ledger.state.requests[id];
    if(!request)return null;
    const {byState:counts,total,done}=this.ledger.getRequestStatus(id);
    const paused=this.paused(id);
    const waitingFor=request.afterJob && !this.ledger.getRequestStatus(request.afterJob).done ? request.afterJob : null;
    const units=[],alerts=[],nodes=this.nodes(),now=this.now();
    let remaining=0,max=0,starting=false;
    const samples=new Map();
    const all=Object.values(this.ledger.state.units);
    const repo=request.repo;
    const sameRepo=(u)=>(u.requests??[]).some(rid=>rid===id||(repo!==undefined&&this.ledger.state.requests[rid]?.repo===repo));
    for(const u of all){
      if(!sameRepo(u)||!isEtaSample(u))continue;
      const key=etaSampleKeyOf(u);
      const files=Math.max(1,(u.spec?.files ?? u.files)?.length||1);
      const executionMs=Math.max(0,u.result.durationMs-(u.result.prepareMs??0));
      const history=samples.get(key)??[];
      history.push(executionMs/1000/(isVisualUnit(u)?1:files));
      samples.set(key,history);
    }
    const medians=new Map();
    for(const [key,times] of samples){
      times.sort((a,b)=>a-b);
      if(times.length)medians.set(key,times[Math.floor(times.length/2)]);
    }
    for(const u of all){
      if(!u.requests.includes(id))continue;
      const active=!end.has(u.state);
      const result=active?null:u.result;
      const started=!!u.grant?.pid;
      const machineId=u.owner??result?.machineId??null;
      if(active){
        const startedAt=u.grant?.startedAtMs??u.grant?.startedAt??u.grant?.grantedAtMs;
        const elapsed=started&&Number.isFinite(startedAt)?(now-startedAt)/1000:0;
        const expected=etaSecondsOf(u,medians);
        const seconds=elapsed>=expected?Math.max(15,elapsed*.25):expected-elapsed;
        remaining+=seconds;max=Math.max(max,seconds);
        if(u.owner && !nodes.some(n=>n.machineId===u.owner&&n.online))alerts.push({code:'OFFLINE',machineId});
        if(u.owner&&!started)starting=true;
        if(started && u.grant.silentMs>=120_000)alerts.push({code:'NO_OUTPUT',machineId});
        if(u.grant&&!started&&now-u.grant.grantedAtMs>=30000)alerts.push({code:'START_DELAY',machineId});
      }
      const startedAt=u.grant?.startedAtMs??u.grant?.startedAt??u.grant?.grantedAtMs;
      const prepareMs = result?.prepareMs ?? (started&&Number.isFinite(startedAt) ? Math.max(0,startedAt - u.grant.grantedAtMs) : null);
      const executionMs = prepareMs == null ? null : Math.max(0,(result?.durationMs ?? (active&&u.grant ? now - u.grant.grantedAtMs : 0)) - prepareMs);
      let progress=result?.progress??null;
      if(active){
        const live=this.liveProgress.get(u.unitId);
        if(live && live.epoch===u.epoch && live.attempt===u.attempt)progress=live.value;
        else if(live)this.liveProgress.delete(u.unitId);
      }else if(this.liveProgress.has(u.unitId))this.liveProgress.delete(u.unitId);
      const {visual,...spec}=u.spec;
      const timeBounds=unitTimeBounds(u,result,request);
      units.push({...spec,...(visual?{visual:{index:visual.index,count:visual.count}}:{}),prepareMs,executionMs,unitId:u.unitId,state:u.state,machineId,attempt:u.attempt,started:started||prepareMs!=null,
        ...(progress?{progress:{...progress}}:{}),
        error:result?.error??u.blockedReason??null,failureKind:u.spec.kind==='game-e2e'&&result?.code===130?'interrupted':result?.failureKind,durationMs:result?.durationMs,
        startedAt:timeBounds.startedAt,finishedAt:timeBounds.finishedAt,...(result?.caseSummary?{caseSummary:result.caseSummary}:{}),...(result?.detail?{detail:result.detail}:{})});
    }
    const online=nodes.filter(n=>n.online&&n.enabled);
    if(!paused&&!done&&!online.length&&now-request.submittedAt>10000)alerts.push({code:'NO_CLIENTS'});
    // Only time continuous idle capacity. A long successful unit is not a dispatch delay.
    if(!paused && !waitingFor && counts.pending && online.some(n=>n.freeSlots>0)){
      if(!this.idleSince.has(id))this.idleSince.set(id,now);
      if(now-Math.max(this.idleSince.get(id),request.lastServedAt??0)>60000)alerts.push({code:'DISPATCH_DELAY'});
    }else this.idleSince.delete(id);
    const status=done?(counts.blocked?'blocked':counts.failed?'failed':counts.cancelled?'cancelled':'passed'):
      (counts.running||counts.reserved?'running':'queued');
    const unitEnds=units.map(x=>x.finishedAt).filter(n=>Number.isFinite(n)&&n>0);
    const finishedAt=done?(unitEnds.length?Math.max(...unitEnds):Math.max(request.submittedAt??0,now)):null;
    return {id,repo:request.repo,...(paused?{paused:true}:{}),...(request.afterJob?{afterJob:request.afterJob,waitingFor}:{}),total,counts,units,status,alerts,submittedAt:request.submittedAt,finishedAt,
      safeToWait:!paused && !done && (!!counts.running||!!waitingFor)&&!starting&&!alerts.length,
      etaSeconds:done?0:paused||waitingFor||!online.length?null:Math.ceil(Math.max(max,remaining/online.length))};
  }
  async handle(machineId,op,body){
    const l=this.ledger, {sessionId,ledgerUnitId,epoch,attempt,token}=body;
    const args={machineId,sessionId,ledgerUnitId,epoch,attempt,token};
    let m=l.getMachine(machineId);
    if(op==='health'){
      const {cpuPercent,busy}=body;
      if(!Number.isFinite(cpuPercent)||cpuPercent<0||cpuPercent>100||typeof busy!=='boolean')return {ok:false};
      const newSession=!m?.ready||m.sessionId!==sessionId;
      if(newSession)m=l.machineReady({machineId,sessionId,hostInfo:{selfStop:true,retainGrantOnRestart:true}});
      const latencyAvg=this.recordLatency(machineId,body.latencyMs,newSession)
        ??(!newSession&&Number.isFinite(m?.snapshot?.latencyMs)?m.snapshot.latencyMs:null);
      if(Array.isArray(body.labels)){
        const filtered=body.labels.filter(l=>typeof l==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,39}$/.test(l)).slice(0,32);
        this.agentLabels.set(machineId,filtered);
      }
      const labels=this.labelsFor(machineId);
      const camInfo=normalizeCameraInfo(body.camera);
      const slots=computeMachineSlots({
        labels,budget:this.cpuBudgetOf(machineId),cpuPercent,
        freeMemMb:Number.isFinite(body.freeMemMb)?body.freeMemMb:null,
        activeCount:m.running.length+m.reserved.length,nowMs:this.now(),
        lastExpandAtMs:this.lastExpandAt.get(machineId)??null,
        coolingDown:this.coolingDown(machineId),policyEnabled:this.policyOf(machineId).enabled,
      });
      if(slots.shouldRecordExpand===true)this.lastExpandAt.set(machineId,this.now());
      const freeSlots=slots.multiInstance?slots.freeSlots:(!busy&&!this.coolingDown(machineId)&&cpuPercent<l.policy.cpu.targetPercent&&!m.running.length&&!m.reserved.length?1:0);
      const seedStateClean=sanitizeSeedState(body.seedState);
      const seedResultClean=sanitizeSeedSyncResult(body.seedSyncResult);
      const cliConfigClean=sanitizeCliConfigState(body.cliConfig);
      return l.machineSnapshot({machineId,sessionId,snapshot:{seq:(m.snapshotSeq??0)+1,machineCpuPercent:cpuPercent,elevated:body.elevated===true,visualShards:body.visualShards===true,
        labels,freeSlots,targetSlots:slots.multiInstance?slots.targetSlots:1,multiInstance:slots.multiInstance===true,
        ...(Number.isFinite(latencyAvg)?{latencyMs:latencyAvg}:{}),
        ...(Number.isFinite(body.freeMemMb)&&body.freeMemMb>=0?{freeMemMb:body.freeMemMb}:{}) ,
        ...(Number.isFinite(body.totalMemMb)&&body.totalMemMb>=0?{totalMemMb:body.totalMemMb}:{}) ,
        ...(Number.isFinite(body.diskFreeBytes)&&body.diskFreeBytes>=0?{diskFreeBytes:body.diskFreeBytes}:{}) ,
        ...(Number.isFinite(body.diskTotalBytes)&&body.diskTotalBytes>=0?{diskTotalBytes:body.diskTotalBytes}:{}) ,
        ...(typeof body.diskDrive==='string'&&(/^[A-Za-z]:[\\/]?$/.test(body.diskDrive)||body.diskDrive==='/')?{diskDrive:body.diskDrive}:{}) ,
        ...(Number.isInteger(body.cpus)&&body.cpus>=1&&body.cpus<=4096?{cpus:body.cpus}:{}) ,
        ...(typeof body.cpuModel==='string'&&body.cpuModel.trim().length>0?{cpuModel:body.cpuModel.split('').filter((ch)=>ch.charCodeAt(0)>=32&&ch.charCodeAt(0)!==127).join('').replace(/\s+/g,' ').trim().slice(0,160)}:{}) ,
        ...(typeof body.workDir==='string'&&/^([A-Za-z]:[\\/]|\/)/.test(body.workDir.trim())?{workDir:body.workDir.split('').filter((ch)=>ch.charCodeAt(0)>=32&&ch.charCodeAt(0)!==127).join('').trim().slice(0,260)}:{}) ,
        ...(body.gpu&&typeof body.gpu==='object'&&!Array.isArray(body.gpu)&&typeof body.gpu.model==='string'&&body.gpu.model.trim().length>0
          ?{gpu:{model:body.gpu.model.replace(/[\x00-\x1f\x7f]/g,'').replace(/\s+/g,' ').trim().slice(0,160),kind:['discrete','integrated','virtual','unknown'].includes(body.gpu.kind)?body.gpu.kind:'unknown'}}
          :{}),
        ...(camInfo?{camera:camInfo}:{}),
        ...(typeof body.agentVersion==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(body.agentVersion)?{agentVersion:body.agentVersion}:{}),
        ...(body.dataCleanup&&typeof body.dataCleanup==='object'&&!Array.isArray(body.dataCleanup)&&typeof body.dataCleanup.at==='string'?{agentCleanup:{at:body.dataCleanup.at.slice(0,40),removedCount:Number.isInteger(body.dataCleanup.removedCount)?Math.max(0,Math.min(1000000,body.dataCleanup.removedCount)):0,errors:Number.isInteger(body.dataCleanup.errors)?Math.max(0,Math.min(1000000,body.dataCleanup.errors)):0}}:m?.snapshot?.agentCleanup?{agentCleanup:m.snapshot.agentCleanup}:{}),
        ...(seedStateClean?{seedState:seedStateClean}:(m?.snapshot?.seedState?{seedState:m.snapshot.seedState}:{})),
        ...(seedResultClean?{seedSyncResult:seedResultClean}:(m?.snapshot?.seedSyncResult?{seedSyncResult:m.snapshot.seedSyncResult}:{})),
        ...(cliConfigClean?{cliConfigState:cliConfigClean}:(m?.snapshot?.cliConfigState?{cliConfigState:m.snapshot.cliConfigState}:{})),
      }});
    }
    if(!m?.ready||m.sessionId!==sessionId)return stale;
    if(op==='pull'){
      if(this.coolingDown(machineId)||!this.policyOf(machineId).enabled||!m.available)return {ok:true,offer:null};
      const multi=m.snapshot?.multiInstance===true;
      const free=multi?Math.max(0,(m.snapshot?.targetSlots??1)-(m.running.length+m.reserved.length)):(!m.running.length&&!m.reserved.length?(m.snapshot?.freeSlots??0):0);
      if(free<=0)return {ok:true,offer:null};
      m.snapshot={...m.snapshot,freeSlots:multi?free:m.snapshot.freeSlots};
      const maxOffers=multi?Math.min(free,8):1;
      const maxUnitSeconds=Number.isFinite(body.maxUnitSeconds)&&body.maxUnitSeconds>0?Math.floor(body.maxUnitSeconds):null;
      const rawOffers=l.offerUnits({machineId,sessionId,freeSlots:maxOffers,maxOffers,...(maxUnitSeconds?{maxUnitSeconds}:{})}).offers;
      const cpuHardCapPercent=multi?normalizeCpuBudget(this.cpuBudgetOf(machineId)).hardCapPercent:undefined;
      const list=rawOffers.map((o)=>{
        const unit=l.getUnit(o.ledgerUnitId);
        return {...unit.spec,delivery:this.policyOf(machineId).delivery,ledgerUnitId:o.ledgerUnitId,epoch:o.epoch,attempt:o.attempt,token:o.leaseToken,repo:l.state.requests[o.requestId].repo,
          ...(multi?{sharedLease:true,cpuHardCapPercent}:{})};
      });
      return multi?{ok:true,offers:list,offer:list[0]??null}:{ok:true,offer:list[0]??null};
    }
    if(typeof ledgerUnitId!=='string'||!/^[a-f0-9]{64}$/.test(ledgerUnitId))return stale;
    const u=l.getUnit(ledgerUnitId);
    if(op==='accept'&&!this.policyOf(machineId).enabled&&!u?.grant)return stale;
    if(!u||typeof token!=='string'||u.tokenDigest!==sha256Hex(token)||u.epoch!==epoch||u.attempt!==attempt)return stale;
    if(op==='done'&&u.lastCompleted?.machineId===machineId&&u.lastCompleted.epoch===epoch)return {ok:true,duplicate:true};
    if(u.owner!==machineId||u.grant&&(u.grant.sessionId!==sessionId||u.grant.expiresAtMs<=this.now()))return stale;
    if(op==='accept'){
      const timeoutMs=u.spec.kind==='game-e2e'?managedPhaseTimeoutMs({id:'game-e2e',kind:'e2e',files:u.spec.files??[u.spec.file]}):undefined;
      return l.acceptOffer({...args,timeoutMs});
    }
    if(op==='renew'){
      const ok=l.renewGrants({machineId,sessionId,grants:[args]}).renewed.length===1;
      if(!ok)return {ok};
      if(body.progress!==undefined){
        const progress=normalizeProgress(body.progress);
        if(progress)this.liveProgress.set(u.unitId,{epoch:u.epoch,attempt:u.attempt,value:progress});
      }
      if(!u.grant.pid)return {ok};
      const startedAt=u.grant.startedAtMs??u.grant.startedAt??u.grant.grantedAtMs;
      const elapsedMs=Math.max(0,this.now()-startedAt);
      u.grant.silentMs=Number.isFinite(body.silentMs)?Math.min(elapsedMs,Math.max(0,body.silentMs)):0;
      // Do not reassign until the client confirms process-tree termination or the lease expires.
      if(u.spec.kind==='game-e2e'){
        const budgetMs=Number.isFinite(u.budgetMs)&&u.budgetMs>0?u.budgetMs
          :managedPhaseTimeoutMs({id:'game-e2e',kind:'e2e',files:u.spec.files??[u.spec.file]});
        if(Number.isFinite(budgetMs)&&budgetMs>0&&elapsedMs>=budgetMs)return {ok,stop:'timeout'};
        return {ok};
      }
      if(u.grant.silentMs>=Math.max(300_000,3_000*u.standardSeconds))return {ok,stop:'timeout'};
      return {ok};
    }
    if(op==='started'&&Number.isInteger(body.pid)&&body.pid>0)return l.noteStarted({...args,pid:body.pid});
    if(op!=='done'||!u.grant)return stale;
    const r=body.result;
    if(!Number.isInteger(r?.code)||!Number.isFinite(r.durationMs)||r.durationMs<0||(!u.grant.pid&&r.failureKind!=='infra'&&r.failureKind!=='infrastructure'))return stale;
    const infra=(u.spec.kind==='game-e2e'&&r.code===130)||r.failureKind==='infra'||r.failureKind==='infrastructure';
    const product=r.failureKind==='product';
    const code=infra?2:r.code;
    const failureKind=infra?'infra':product?'product':code===0?null:code===2?'infra':'product';
    const progress=r.progress===undefined?null:normalizeProgress(r.progress);
    const startedAt=u.grant.startedAtMs??u.grant.startedAt??u.grant.grantedAtMs;
    const csMeta=caseSummaryOf(r.caseSummary),dtMeta=detailMetaOf(r.detail),unexp=Number.isSafeInteger(r.unexpectedSkips)&&r.unexpectedSkips>=0&&r.unexpectedSkips<=1000000?r.unexpectedSkips:null;
    const result={code,durationMs:r.durationMs,prepareMs:u.grant.pid?Math.min(r.durationMs,Math.max(0,startedAt-u.grant.grantedAtMs)):null,startedAt:Number.isFinite(startedAt)?startedAt:null,finishedAt:this.now(),error:typeof r.error==='string'?r.error.slice(0,4000):null,
      failureKind,...(progress?{progress}:{}) ,
      ...(csMeta?{caseSummary:csMeta}:{}) , ...(dtMeta?{detail:dtMeta}:{}) , ...(unexp!==null?{unexpectedSkips:unexp}:{}) ,
      ...(typeof r.outputTail==='string'&&r.outputTail?{outputTail:r.outputTail.slice(-12000)}:{})};
    const prepareFailed=infra&&!u.grant.pid;
    const out=await l.completeUnit({...args,result});
    // Let another machine take the lease before spending the single infrastructure retry.
    if(out.ok&&!out.ignored&&prepareFailed)this.prepareBackoff.set(machineId,this.now()+120_000);
    if(out.ok){
      this.liveProgress.delete(u.unitId);
      this.refreshMedians();
      // 动态视觉分片成功结束后，把本片的单用例耗时映射回 caseHash 落盘，供下一次分片按耗时均衡。
      if(out.unitState==='passed'&&u.spec.visual&&Array.isArray(progress?.caseDurations)){
        try{recordCaseDurations(this.dir,u.spec.file,u.spec.visual,progress.caseDurations);}catch{}
      }
    }
    return {ok:out.ok&&!out.ignored};
  }
}
