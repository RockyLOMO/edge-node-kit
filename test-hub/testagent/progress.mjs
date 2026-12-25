// Auxiliary Playwright reporter. No extra file watcher, auth material or test titles.
// 只回传匿名序号（caseIndex，分片内第几条 1..total）与耗时（caseElapsedMs、caseDurations），不上报用例标题。
import {basename} from 'node:path';
const marker='@@testhub-case@@';
const MAX_LINE=32768;
const MAX_DURATION_ITEMS=2048;

export function parseProgressPayload(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const {total,passed,failed,skipped,current}=value;
  if(!Number.isSafeInteger(total)||total<=0||total>1000000)return null;
  if(![passed,failed,skipped].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=1000000))return null;
  if(passed+failed+skipped>total)return null;
  if(typeof current!=='string'||!current.length)return null;
  const out={total,passed,failed,skipped,current};
  if(Object.hasOwn(value,'caseIndex')){
    const idx=value.caseIndex;
    if(!Number.isSafeInteger(idx)||idx<1||idx>total)return null;
    out.caseIndex=idx;
    if(Object.hasOwn(value,'caseElapsedMs')){
      const elapsed=value.caseElapsedMs;
      if(!Number.isSafeInteger(elapsed)||elapsed<0||elapsed>3600000)return null;
      out.caseElapsedMs=elapsed;
    }
  }
  if(Object.hasOwn(value,'caseDurations')){
    const list=value.caseDurations;
    if(!Array.isArray(list)||list.length>MAX_DURATION_ITEMS)return null;
    const clean=[];
    for(const item of list){
      if(!item||typeof item!=='object')return null;
      const {i,ms}=item;
      if(!Number.isSafeInteger(i)||i<1||i>total||!Number.isSafeInteger(ms)||ms<0||ms>3600000)return null;
      clean.push({i,ms});
    }
    out.caseDurations=clean;
  }
  return out;
}

export default class ProgressReporter {
  counts={total:0,passed:0,failed:0,skipped:0,current:''};
  previous=new Map();
  order=new Map();
  currentIndex=0;
  caseStartedAt=0;
  durations=[];
  last=0;
  printsToStdio(){return false;}
  onBegin(_config,suite){
    const all=suite.allTests();
    this.counts.total=all.length;
    all.forEach((t,i)=>this.order.set(t.id,i+1));
  }
  onTestBegin(test){
    const before=this.previous.get(test.id);
    if(before){this.counts[before]--;this.previous.delete(test.id);}
    this.counts.current=basename(test.location.file);
    this.currentIndex=this.order.get(test.id)??0;
    this.caseStartedAt=Date.now();
    this.publish();
  }
  onStepEnd(){if(Date.now()-this.last>=30000)this.publish();}
  onTestEnd(test,result){
    const kind=result.status==='skipped'?'skipped':result.status===test.expectedStatus?'passed':'failed';
    this.previous.set(test.id,kind);
    this.counts[kind]++;
    const idx=this.order.get(test.id);
    if(idx&&this.durations.length<MAX_DURATION_ITEMS){
      const rawMs=Number.isFinite(result?.duration)&&result.duration>0?result.duration:Math.max(1,Date.now()-this.caseStartedAt);
      this.durations.push({i:idx,ms:Math.min(3600000,Math.round(rawMs))});
    }
    this.publish();
  }
  payload(){
    const extra=this.currentIndex?{caseIndex:this.currentIndex,caseElapsedMs:Math.min(3600000,Math.max(0,Date.now()-this.caseStartedAt))}:{};
    return {...this.counts,...extra,...(this.durations.length?{caseDurations:this.durations}:{})};
  }
  publish(){
    this.last=Date.now();
    process.stdout.write('\n'+marker+JSON.stringify(this.payload())+'\n');
  }
}

// A split line can span two stdout reads. Trust only a file that this grant selected.
export function progressReader(files){
  const allowed=new Set(files.map(f=>basename(f)));
  let pending='';
  return (chunk)=>{
    const lines=(pending+chunk).split('\n');
    pending=lines.pop().slice(-MAX_LINE);
    let latest;
    for(const line of lines){
      if(!line.startsWith(marker)||line.length>MAX_LINE)continue;
      try{
        const parsed=parseProgressPayload(JSON.parse(line.slice(marker.length)));
        if(parsed&&allowed.has(parsed.current))latest=parsed;
      }catch{}
    }
    return latest;
  };
}
