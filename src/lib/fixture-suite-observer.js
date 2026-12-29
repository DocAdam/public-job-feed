'use strict';

// The operating system restricts all descendants. This preload records Node
// process edges and saves the contents of temporary projects before removal.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const cp=require('node:child_process');
const {isMainThread}=require('node:worker_threads');

if(isMainThread) {
  const grant=JSON.parse(fs.readFileSync(process.env.PJF_SUITE_GRANT));
  const trace=fs.openSync(grant.trace,'a');
  function event(type, fields) {
    fs.writeSync(trace,JSON.stringify({type,invocation:grant.invocation,pid:process.pid,ppid:process.ppid,...fields})+'\n');
  }
  const pgid=grant.policy.shell ? Number(cp.execFileSync('/usr/bin/perl',['-e','print getpgrp()'],{encoding:'utf8'}).trim()) : null;
  event('start',{argv:process.argv,execArgv:process.execArgv,pgid});
  process.on('exit',code=>event('exit',{code}));
  const spawn=cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn=function(options) {
    const result=spawn.call(this,options),child=this.pid;
    event('spawn',{child,file:options.file,args:options.args});
    this.once('close',(code,signal)=>event('close',{child,code,signal}));
    return result;
  };
  if(grant.position===4) {
    const fork=cp.fork;
    cp.fork=function(module,args,...options) {
      const child=fork.call(this,module,args,...options);
      if(!args[0]?.endsWith('-overlap'))return child;
      child.on('message',row=>{
        const lease=row.type==='boundary'?JSON.parse(fs.readFileSync(args[2]+'.history-lock','utf8')):undefined;
        event('overlap',{child:child.pid,message:row.type,phase:row.phase,lease});
      });
      const send=child.send;
      child.send=function(message,...rest) {
        event('overlap',{child:child.pid,message:message.type});
        return send.call(this,message,...rest);
      };
      return child;
    };
  }
  const sync=process.binding('spawn_sync');
  const syncSpawn=sync.spawn;
  sync.spawn=function(options) {
    const result=syncSpawn.call(this,options);
    event('sync',{child:result.pid,file:options.file,args:options.args,code:result.status,signal:result.signal,error:result.error});
    return result;
  };

  const allocations=new Map();
  function allocated(dir) {
    if(path.dirname(dir)===grant.tmp) {
      const stat=fs.lstatSync(dir);
      const identity={dev:stat.dev,ino:stat.ino};
      allocations.set(dir,identity);
      event('temporary',{target:dir,identity});
    }
    return dir;
  }
  const mkdtemp=fs.promises.mkdtemp,mkdtempSync=fs.mkdtempSync;
  fs.promises.mkdtemp=async(...args)=>allocated(await mkdtemp(...args));
  fs.mkdtempSync=(...args)=>allocated(mkdtempSync(...args));

  // These large synthetic capacity inputs have an explicit sparse-file
  // contract. Hash small files and preserve each real native database.
  function capture(dir) {
    const stat=fs.lstatSync(dir),identity=allocations.get(dir);
    if(!stat.isDirectory()||stat.dev!==identity.dev||stat.ino!==identity.ino)throw Error('Temporary allocation changed '+dir);
    const rows={};
    function visit(p,n) {
      const s=fs.lstatSync(p),mode=s.mode&0o7777;
      if(s.isSymbolicLink()) rows[n]={mode,link:fs.readlinkSync(p)};
      else if(s.isDirectory()) {
        rows[n]={mode,directory:true};
        for(const child of fs.readdirSync(p).sort())visit(path.join(p,child),path.join(n,child));
      } else {
        if(!s.isFile())throw Error('Unsupported temporary project item '+p);
        if(s.size>64*1024*1024) {
          if(grant.position!==49 || !['capacity/history.duckdb.operations/usage.bin','capacity/candidate.duckdb','capacity/scratch/spill.tmp'].includes(n) ||
              s.blocks>4096)throw Error('Unclassified large fixture file '+p);
          const fd=fs.openSync(p,'r');
          try {
            const bytes=Buffer.alloc(4096);
            for(const offset of [0,Math.floor(s.size/2),s.size-bytes.length]) {
              fs.readSync(fd,bytes,0,bytes.length,offset);
              if(bytes.some(Boolean))throw Error('Nonzero sampled capacity payload '+p);
            }
          } finally {fs.closeSync(fd);}
          rows[n]={mode,size:s.size,blocks:s.blocks,sampledZero:true};
          return;
        }
        const body=fs.readFileSync(p);
        const sha256=crypto.createHash('sha256').update(body).digest('hex');
        rows[n]={mode,size:s.size,sha256};
        const duck=body.subarray(8,12).toString()==='DUCK'&&n.endsWith('.duckdb');
        const sqlite=body.subarray(0,16).toString()==='SQLite format 3\0';
        if(duck||sqlite) {
          const wal=fs.lstatSync(p+(duck?'.wal':'-wal'),{throwIfNoEntry:false});
          if(wal?.size)throw Error('Native artifact has uncheckpointed writes '+p);
          const blob=path.join(grant.capture,sha256+(duck?'.duckdb':'.sqlite'));
          try {fs.writeFileSync(blob,body,{flag:'wx',mode:0o600});}
          catch(error) {if(error.code!=='EEXIST')throw error;}
          rows[n].native=path.basename(blob);
        }
      }
    }
    visit(dir,'');
    const manifest=path.join(grant.capture,path.basename(dir)+'.json');
    const fd=fs.openSync(manifest,'wx',0o600);
    try {fs.writeFileSync(fd,JSON.stringify(rows)+'\n');fs.fsyncSync(fd);}
    finally {fs.closeSync(fd);}
    event('capture',{target:dir,manifest,identity});
  }

  // Keep the original directory identity and data available until the owner
  // accepts the outcome. The suite still sees its temporary path disappear.
  function retire(target) {
    capture(target);
    const saved=path.join(grant.retired,path.basename(target));
    fs.renameSync(target,saved);
    event('retired',{target,saved,identity:allocations.get(target)});
    allocations.delete(target);
  }
  const rm=fs.promises.rm,rmSync=fs.rmSync;
  fs.promises.rm=async(target,...args)=>{
    if(allocations.has(target))return retire(target);
    return rm(target,...args);
  };
  fs.rmSync=(target,...args)=>{
    if(allocations.has(target))return retire(target);
    return rmSync(target,...args);
  };
}
