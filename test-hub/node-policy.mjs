import {loadConfig} from './cli.mjs';
const [id,action,arg,...extra]=process.argv.slice(2);
const validConc = action==='conc' && /^\d+$/.test(arg??'') && Number(arg)>=1 && Number(arg)<=8;
const validReset = action==='conc-reset';
if(extra.length || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id??'') || !['enable','drain','auto','hub','seed','conc','conc-reset'].includes(action) || (action==='conc' && !validConc)){
  console.error('node node-policy.mjs <machine> <enable|drain|auto|hub|seed|conc <1..8>|conc-reset>');
  process.exit(2);
}
const {base,token}=await loadConfig();
let policy;
if(action==='enable'||action==='drain') policy={enabled:action==='enable'};
else if(action==='conc') policy={runnerConcurrency:Number(arg)};
else if(validReset) policy={runnerConcurrency:null};
else policy={delivery:action};
const res=await fetch(base+'/v1/nodes/'+encodeURIComponent(id)+'/policy',{method:'POST',
  headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(policy),
  redirect:'error',signal:AbortSignal.timeout(15000)});
if(!res.ok)throw new Error('Policy update rejected, HTTP '+res.status);
console.log(JSON.stringify(await res.json()));
