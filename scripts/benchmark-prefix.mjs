// Disposable hosted job only. The receipt schedules work and cannot certify it.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
const {RUNNER_TEMP:root,GITHUB_SHA:revision,GITHUB_RUN_ID:run,GITHUB_RUN_ATTEMPT:attempt,EDITION_NAME:edition}=process.env;
const id={run,attempt,revision,edition};
assert(/^[0-9a-f]{40}$/.test(revision)&&/^[1-9][0-9]*$/.test(run)&&/^[1-9][0-9]*$/.test(attempt));
assert(['community','enterprise'].includes(edition));
const dir=join(root,'compiler-'+edition);
const path=name=>join(dir,name);
const read=name=>JSON.parse(readFileSync(path(name),'utf8'));
function save(name,data) {
  writeFileSync(path(name+'.tmp'),JSON.stringify({id,...data}),{flag:'wx'});
  renameSync(path(name+'.tmp'),path(name));
}
function check(name) {
  const value=read(name);
  assert.deepEqual(value.id,id);
  return value;
}
function running(pid) {
  try { process.kill(pid,0); return true; }
  catch(e) { if(e.code!=='ESRCH')throw e;return false; }
}
function status(pid) {
  const result=check('exit');
  assert.equal(result.pid,pid);
  assert.equal(result.signal,null);
  assert.equal(result.code,0);
  return result.end;
}
const op=process.argv[2];
if(op==='start'){
  mkdirSync(dir,{mode:0o700});
  const fd=openSync(path('build.log'),'wx',0o600);
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'compile'],{
    stdio:['ignore',fd,fd],detached:true
  });
  closeSync(fd);
  await new Promise((yes,no)=>{child.once('spawn',yes);child.once('error',no);});
  child.unref();
  save('started',{pid:child.pid,start:Date.now()});
} else if(op==='compile'){
  const child=spawn('scripts/build-production-server.sh',[edition],{stdio:['ignore',1,2]});
  const result=await new Promise((yes,no)=>{
    child.once('error',no);
    child.once('close',(code,signal)=>yes({code,signal}));
  });
  save('exit',{pid:process.pid,...result,end:Date.now()});
  if(result.code!==0)process.exitCode=1;
} else if(op==='prefix'){
  const {pid,start}=check('started');
  if(existsSync(path('exit')))status(pid);
  else assert(running(pid),'compiler unavailable');
  const metadata=read('metadata.json');
  const manifest=metadata['containerimage.digest'],config=metadata['containerimage.config.digest'];
  for(const x of [manifest,config])assert.match(x,/^sha256:[a-f0-9]{64}$/);
  save('prefix.json',{kind:'local-runtime-dependencies',start,finished:Date.now(),manifest,config});
} else if(op==='join'){
  const {pid,start}=check('started');
  assert(Number.isSafeInteger(pid)&&pid>1);
  while(!existsSync(path('exit'))){
    assert(Date.now()<start+45*60_000,'compiler deadline elapsed');
    if(!running(pid)){assert(existsSync(path('exit')),'compiler exited with no result');break;}
    await sleep(1000);
  }
  const end=status(pid);
  assert(end>=start&&end<=Date.now());
  save('complete.json',{start,end});
} else throw Error('unknown operation');
