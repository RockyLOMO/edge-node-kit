import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createReadStream,createWriteStream} from 'node:fs';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';

const run=promisify(execFile);
const maxBytes=128*1024*1024;
const sha=s=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s);
function target(repo,branch){
  if(!/^[\w.-]{1,100}$/.test(repo??'')||!/^test\/[\w-]{1,160}$/.test(branch??''))throw Error('Invalid mirror target');
  return 'refs/heads/'+branch;
}
async function git(cwd,...args){
  const {stdout}=await run('git',args,{cwd,windowsHide:true,timeout:120000,
    env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never',GIT_NO_REPLACE_OBJECTS:'1'}});
  return stdout.trim();
}
async function current(root,ref){
  const lines=await git(root,'for-each-ref','--format=%(objectname) %(refname)',ref);
  return lines.split('\n').find(line=>line.slice(41)===ref)?.slice(0,40)??null;
}
async function freeBranch(root,ref){
  const trees=await git(root,'worktree','list','--porcelain');
  if(trees.split(/\r?\n/).includes('branch '+ref))throw Error('Checked out');
}
// The HTTP front end already authenticated an administrator. The hub never contacts origin.
export async function serveMirror(req,res,config){
  const reply=(code,value)=>res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));
  let dir;
  try{
    const params=new URL(req.url,'http://localhost').searchParams;
    const repo=params.get('repo'),ref=target(repo,params.get('branch'));
    const entry=Object.hasOwn(config.repos,repo)&&config.repos[repo];
    if(!entry?.path||entry.remote||(entry.refPrefix??'refs/heads/')!=='refs/heads/')return reply(403,{error:'Not a local mirror'});
    const root=entry.path;
    const old=await current(root,ref);
    if(req.method==='GET')return reply(200,{head:old});
    if(req.method!=='POST')return reply(405,{error:'Unsupported method'});
    const base=params.get('base'),head=params.get('head'),size=Number(req.headers['content-length']);
    if(!Number.isSafeInteger(size)||size<1||size>maxBytes)return reply(413,{error:'Invalid bundle size'});
    if(!sha(base)||!sha(head)||old&&old!==base)return reply(409,{error:'Invalid or stale base'});
    await freeBranch(root,ref);
    dir=await mkdtemp(join(config.dir,'upload-'));
    const file=join(dir,'delta.bundle');
    await pipeline(req,createWriteStream(file,{flags:'wx',mode:0o600}));
    if((await stat(file)).size!==size)throw Error('Short upload');
    await git(root,'bundle','verify',file);
    const list=await git(root,'bundle','list-heads',file);
    if(!new RegExp('^'+head+' refs/testhub/uploads/[0-9a-f-]{36}$').test(list))throw Error('Unexpected bundle ref');
    await git(root,'-c','fetch.fsckObjects=true','fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',file,list.slice(41));
    if(await git(root,'cat-file','-t',head)!=='commit')throw Error('Not a commit');
    await git(root,'merge-base','--is-ancestor',base,head);
    await freeBranch(root,ref);
    await git(root,'update-ref','--no-deref',ref,head,old??'0'.repeat(40));
    return reply(200,{head});
  }catch{
    if(!res.headersSent&&!res.destroyed)reply(400,{error:'Mirror update rejected'});
  }finally{if(dir)await rm(dir,{recursive:true,force:true});}
}

export async function syncMirror({config,repo,branch,root,base}){
  const ref=target(repo,branch);
  const url=new URL(config.base+'/v1/mirror');
  if(url.origin!==config.origin)throw Error('Invalid endpoint');
  url.search=new URLSearchParams({repo,branch});
  async function call(file,size){
    const headers={Authorization:'Bearer '+config.token};
    if(file)headers['content-length']=String(size);
    const res=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(180000),
      ...(file?{method:'POST',duplex:'half',body:createReadStream(file)}:{})});
    if(!res.ok)throw Error('Mirror HTTP '+res.status);
    const data=await res.json();
    if(data.head!==null&&!sha(data.head))throw Error('Invalid remote head');
    return data.head;
  }
  let dir,fetched;
  const tmpRef='refs/testhub/uploads/'+randomUUID();
  try{
    const remote=await git(root,'ls-remote','--heads','origin',ref);
    const head=remote.slice(0,40);
    if(!sha(head)||remote!==head+'\t'+ref)throw Error('Missing branch');
    const old=await call();
    if(head===old)return {head,changed:false};
    await git(root,'fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules','--refmap=','origin',ref+':'+tmpRef);
    fetched=await git(root,'rev-parse','--verify',tmpRef);
    if(head!==fetched)throw Error('Origin changed');
    base=old??base??await git(root,'rev-parse','--verify',head+'^');
    if(!sha(base))throw Error('Invalid baseline');
    await git(root,'merge-base','--is-ancestor',base,head);
    dir=await mkdtemp(join(tmpdir(),'testhub-upload-'));
    const file=join(dir,'delta.bundle');
    await git(root,'bundle','create',file,tmpRef,'^'+base);
    const size=(await stat(file)).size;
    if(size>maxBytes)throw Error('Bundle too large');
    url.searchParams.set('base',base);url.searchParams.set('head',head);
    if(await call(file,size)!==head)throw Error('Unexpected head');
    return {head,changed:true};
  }catch{throw Error('Mirror verification or transfer failed');}
  finally{
    try{if(sha(fetched))await git(root,'update-ref','-d',tmpRef,fetched);}
    finally{if(dir)await rm(dir,{recursive:true,force:true});}
  }
}
