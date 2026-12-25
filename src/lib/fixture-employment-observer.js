'use strict';
// Loaded only by the offline employment integration control and its owned counterpart.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const {threadId} = require('node:worker_threads');

const {PJF_EMP_TRACE:trace,PJF_EMP_PROJECT:project,PJF_EMP_INVOCATION:invocation}=process.env;
let controlCleanup=false;
const traceFd=fs.openSync(trace,'a');
function event(type,fields) {
  if(controlCleanup && type==='fs')return;
  fs.writeSync(traceFd,JSON.stringify({type,invocation,pid:process.pid,ppid:process.ppid,threadId,...fields})+'\n');
}
const RealDate=Date;
global.Date=class extends RealDate {
  constructor(...args) { super(...(args.length?args:['2026-12-09T12:00:00.000Z'])); }
  static now() { return RealDate.parse('2026-12-09T12:00:00.000Z'); }
};
let seq=0;
crypto.randomUUID=()=>{
  const h=crypto.createHash('sha256').update(path.basename(process.argv[1]||'node')+':'+(++seq)).digest('hex');
  return h.slice(0,8)+'-'+h.slice(8,12)+'-4'+h.slice(13,16)+'-a'+h.slice(17,20)+'-'+h.slice(20,32);
};
event('start',{argv:process.argv,execArgv:process.execArgv,cwd:process.cwd()});
process.on('exit',code=>{
  if(path.basename(process.argv[1]||'')==='test-gsheet-package.js') {
    const i=process.argv.indexOf('--report-dir');
    const dir=i<0?path.join(process.cwd(),'data/jobs/reports'):process.argv[i+1];
    const reports={};
    for(const ext of ['json','md']) {
      const p=path.join(dir,'test-gsheet-package-results.'+ext),s=fs.lstatSync(p,{throwIfNoEntry:false});
      if(s) {
        if(!s.isFile())throw Error('Unexpected validator output '+p);
        const bytes=fs.readFileSync(p);
        reports[ext]={path:p,mode:s.mode&0o7777,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),body:bytes.toString('utf8')};
      }
    }
    event('validator',{code,reports});
  }
  event('exit',{code});
});
const threads=require('node:worker_threads');
const Worker=threads.Worker;
threads.Worker=class extends Worker {
  constructor(filename,...args) {
    super(filename,...args);
    const id=this.threadId;
    event('thread-created',{id,filename});
    this.once('exit',code=>event('thread-closed',{id,code}));
  }
};
const spawn=cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn=function(options) {
  const result=spawn.call(this,options);
  const child=this.pid;
  event('spawn',{child,args:options.args,file:options.file});
  const streams={};
  for(const n of ['stdout','stderr'])if(this[n]) {
    const hash=crypto.createHash('sha256');streams[n]={hash,bytes:0};
    this[n].on('data',b=>{hash.update(b);streams[n].bytes+=b.length;});
  }
  this.once('close',(code,signal)=>event('close',{child,code,signal,streams:Object.fromEntries(
    Object.entries(streams).map(([n,v])=>[n,{bytes:v.bytes,sha256:v.hash.digest('hex')}]))}));
  return result;
};
// spawnSync, execSync and execFileSync share this native entry point.
const sync=process.binding('spawn_sync'),syncSpawn=sync.spawn;
sync.spawn=function(options) {
  const r=syncSpawn.call(this,options);
  event('sync',{child:r.pid,args:options.args,file:options.file,code:r.status,signal:r.signal,error:r.error});
  return r;
};
for (const api of [fs,fs.promises]) {
  for (const name of ['mkdir','mkdtemp','writeFile','appendFile','open','rename','unlink','rm','rmdir','cp','copyFile','symlink','link','chmod','truncate','createWriteStream']) {
    for (const key of [name,name+'Sync']) {
      const original=api[key];
      if (typeof original!=='function') continue;
      api[key]=function(...args) {
        if(name!=='open'||(typeof args[1]==='string'?/[wa+]/.test(args[1]):Boolean(args[1]&3))) {
          const targets=args.slice(0,['rename','cp','copyFile','symlink','link'].includes(name)?2:1).map(String);
          event('fs',{method:key,paths:targets});
        }
        const result=original.apply(this,args);
        if(key==='mkdtemp' && api===fs.promises)return result.then(target=>{event('temporary',{prefix:String(args[0]),target});return target;});
        if(key==='mkdtempSync')event('temporary',{prefix:String(args[0]),target:result});
        return result;
      };
    }
  }
}
if (path.basename(process.argv[1]||'')===process.env.PJF_TEMP_SCRIPT) {
  let activeProject;
  const make=fs.promises.mkdtemp;
  fs.promises.mkdtemp=async(prefix,...args)=>{
    if (prefix===path.join(process.env.TMPDIR,process.env.PJF_TEMP_PREFIX)) {
      activeProject=process.env.PJF_EMP_CONTROL==='1' ? await make(prefix,...args) : project;
      const s=fs.lstatSync(activeProject);
      if(!s.isDirectory()||fs.realpathSync(activeProject)!==activeProject||fs.readdirSync(activeProject).length)throw Error('Invalid employment project');
      const identity={device:s.dev,inode:s.ino,mode:s.mode&0o7777};
      if(process.env.PJF_EMP_CONTROL!=='1')require('node:assert/strict').deepEqual(identity,JSON.parse(process.env.PJF_EMP_PROJECT_ID));
      event('project',{project:activeProject,identity});return activeProject;
    }
    return make(prefix,...args);
  };
  const remove=fs.promises.rm;
  fs.promises.rm=async(p,...args)=>{
    if(p===activeProject) {
      event('cleanup-request',{project:p});
      if(process.env.PJF_EMP_CONTROL==='1') {
        controlCleanup=true;
        try {
          fs.cpSync(p,process.env.PJF_EMP_COPY,{recursive:true,verbatimSymlinks:true});
          function directoryModes(source,destination) {
            const st=fs.lstatSync(source);
            if(!st.isDirectory())return;
            fs.chmodSync(destination,st.mode&0o7777);
            for(const n of fs.readdirSync(source))directoryModes(path.join(source,n),path.join(destination,n));
          }
          directoryModes(p,process.env.PJF_EMP_COPY);
          return await remove(p,...args);
        } finally {controlCleanup=false;}
      } else return;
    }
    return remove(p,...args);
  };
}
