'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawn,spawnSync}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {file,directory,json,record,present}=require('./fixture-trend-contract');
const {captureLogs}=require('./fixture-report-channel');
const {groupAlive}=require('./fixture-entry-one-process');
const {inventory}=require('./fixture-employment-snapshot');
const {syncDirectory}=require('../../prototypes/cooperative-operation-ownership/coordinator');

const name='jobs:test-employment-integration',script='node src/scripts/test-employment-integration.js';
const backup = require('./fixture-backup-parity');
function spec(position) {
  assert.ok(position===2 || position===3);
  return position===2 ? {position,name,script,label:'entry-two',controlKey:'employmentControl',prefix:'pjf-employment-integration-',suiteHash:'48bb83e1c21bbc282b434c2fc1cf6a70df74568241bae963f0c8b6ceb705143f'} :
    {position,name:'jobs:test-history-backup',script:'node src/scripts/test-history-backup.js',label:'entry-three',controlKey:'backupControl',prefix:'daily-history-backup-test-',suiteHash:'a576af30cc846227a040b1c3ca93cf750d032664240641368e2cd786a84888fc'};
}
function paths(root,position=2) {
  const input=path.join(root,'employment-input'),control=path.join(root,'employment-control'),work=path.join(root,'employment-work');
  return {root,input,control:position===3?path.join(root,'backup-control'):control,work:position===3?path.join(root,'backup-work'):work,project:null,...spec(position)};
}
function observeTree(input,project) {
  const profile='(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (literal "/dev/null"))';
  const r=spawnSync('/usr/bin/sandbox-exec',['-p',profile,process.execPath,path.join(input,'src/lib/fixture-employment-snapshot.js'),project],{
    env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',NODE_DISABLE_COMPILE_CACHE:'1'},maxBuffer:64*1024*1024});
  assert.equal(r.status,0,String(r.stderr));
  return JSON.parse(r.stdout);
}
function events(p) {return fs.readFileSync(p,'utf8').trimEnd().split('\n').filter(Boolean).map(JSON.parse);}
async function execute(g,dir,control=false) {
  const trace=path.join(dir,'events.jsonl'),copy=path.join(dir,'pre-cleanup');
  const fd=fs.openSync(trace,'wx',0o600);fs.closeSync(fd);
  assert.equal(fs.realpathSync(g.work),g.work);
  const policy=['(version 1)','(allow default)','(deny network*)','(deny file-write*)',
    '(allow file-write* (subpath '+JSON.stringify(g.work)+') (literal '+JSON.stringify(trace)+') (literal "/dev/null"))'];
  if(control)policy.push('(allow file-write* (subpath '+JSON.stringify(copy)+'))');
  const env={PATH:path.dirname(process.execPath)+':/usr/bin:/bin:/usr/sbin',HOME:g.work,TMPDIR:g.work,TZ:'America/Chicago',
    PJF_TIMINGS_OFF:'1',NODE_DISABLE_COMPILE_CACHE:'1',npm_config_offline:'true',npm_config_update_notifier:'false',
    npm_config_logs_max:'0',npm_config_cache:path.join(g.work,'cache'),npm_config_userconfig:'/dev/null',
    PJF_TEMP_PREFIX:g.prefix,PJF_TEMP_SCRIPT:path.basename(g.script),PJF_EMP_TRACE:trace,PJF_EMP_INVOCATION:g.invocation,PJF_EMP_PROJECT:g.project||'',PJF_EMP_PROJECT_ID:JSON.stringify(g.projectIdentity||null),
    NODE_OPTIONS:'--require='+JSON.stringify(path.join(g.input,'src/lib/fixture-employment-observer.js')),
    ...(control?{PJF_EMP_CONTROL:'1',PJF_EMP_COPY:copy}:{})};
  const npm=fs.realpathSync(path.join(path.dirname(process.execPath),'npm'));
  const argv=['-p',policy.join('\n'),process.execPath,npm,'run',g.name];
  const logs=captureLogs(dir);
  try {
    const child=spawn('/usr/bin/sandbox-exec',argv,{cwd:g.input,env,detached:true,stdio:['ignore','pipe','pipe']});
    let logError;
    logs.attach(child,error=>{logError=error;child.kill('SIGKILL');});
    const [code,signal]=await new Promise((ok,no)=>{child.once('error',no);child.once('close',(...v)=>ok(v));});
    if(logError)throw logError;
    const traceFd=fs.openSync(trace,'r');try{fs.fsyncSync(traceFd);}finally{fs.closeSync(traceFd);}
    return {invocation:g.invocation,runnerPid:process.pid,pid:child.pid,code,signal,argv,
      groupAlive:groupAlive(child.pid),trace:file(trace),logs:logs.seal()};
  } finally {logs.close();}
}
function processInventory(rows,receipt) {
  const starts=rows.filter(r=>r.type==='start'&&!r.threadId);
  const spawned=rows.filter(r=>r.type==='spawn'||r.type==='sync');
  const roles=new Map(starts.map(r=>[r.pid,path.basename(r.argv[1]||'node')]));
  const signatures=[];
  let rejectedValidator=0;
  assert.equal(starts[0].pid,receipt.pid);
  assert.deepEqual(starts[0].argv.slice(2),['run',name]);
  assert.equal(starts[0].ppid,receipt.runnerPid);
  for(const r of starts) {
    assert.equal(r.invocation,receipt.invocation);
    const exit=rows.filter(x=>x.type==='exit'&&x.pid===r.pid&&!x.threadId);
    assert.equal(exit.length,1,'Node exit '+r.pid);
    if(r.pid!==receipt.pid)assert.ok(spawned.some(x=>x.child===r.pid&&x.pid===r.ppid),'unregistered descendant '+r.pid);
  }
  for(const r of spawned) {
    const close=r.type==='sync'?r:rows.find(x=>x.type==='close'&&x.child===r.child&&x.pid===r.pid);
    assert.ok(close&&Number.isInteger(close.code)&&!close.signal,'unclosed descendant '+JSON.stringify(r));
    if(close.code!==0) {
      if(r.file==='git')assert.deepEqual([r.args,close.code],[['git','rev-parse','HEAD'],128]);
      else if(r.file==='lsof')assert.deepEqual([r.args.slice(0,3),close.code],[['lsof','-t','--'],1]);
      else {
        assert.ok(r.args[1]?.endsWith('/test-gsheet-package.js')&&close.code===1,'unexpected failed child');
        rejectedValidator++;
      }
    }
    const nodeStart=starts.find(x=>x.pid===r.child);
    if(nodeStart)assert.equal(rows.find(x=>x.type==='exit'&&x.pid===r.child&&!x.threadId).code,close.code);
    signatures.push(JSON.stringify([roles.get(r.pid),r.file,r.args,close.code]));
  }
  assert.equal(rejectedValidator,1,'deliberate invalid-header test');
  assert.equal(rows.filter(r=>r.type==='cleanup-request').length,1);
  for(const r of rows.filter(r=>r.type==='thread-created')) {
    const closed=rows.filter(x=>x.type==='thread-closed'&&x.pid===r.pid&&x.id===r.id);
    assert.equal(closed.length,1);
    signatures.push(JSON.stringify(['worker',roles.get(r.pid),r.filename,closed[0].code]));
  }
  return signatures;
}
function normalized(rows,result) {
  const aliases=new Map(),counts=new Map();
  const project=rows.find(x=>x.type==='project').project;
  for(const r of rows.filter(r=>r.type==='temporary'&&r.target!==project)) {
    assert.equal(r.target.slice(0,-6),r.prefix);
    assert.match(r.target.slice(-6),/^[a-zA-Z0-9]{6}$/);
    const i=(counts.get(r.prefix)||0)+1;counts.set(r.prefix,i);
    aliases.set(r.target,r.prefix+'<temp'+i+'>');
  }
  const pids=new Set(rows.map(r=>r.pid));
  const stream=rows.find(r=>r.type==='start'&&r.argv[1]?.endsWith('/export-public-slices-streaming-dry-run.js'));
  assert.ok(stream);
  function normalize(s) {
    for(const [a,b] of [...aliases].sort((a,b)=>b[0].length-a[0].length))s=s.replaceAll(a,b);
    return s.replaceAll('export-slices-2026-12-09T12-00-00-000Z-'+stream.pid,'export-slices-2026-12-09T12-00-00-000Z-<pid>')
      .replace(/\.(\d+)\.(\d{13})\.tmp/g,(all,p,t)=>pids.has(Number(p))?'.<pid>.'+t+'.tmp':all);
  }
  const roles=new Map(rows.filter(r=>r.type==='start'&&!r.threadId).map(r=>[r.pid,path.basename(r.argv[1]||'node')]));
  const validators=rows.filter(r=>r.type==='validator').map(r=>({code:r.code,reports:r.reports}));
  assert.ok(validators.some(r=>r.code===1)&&validators.some(r=>r.code===0));
  return {validators,streamPid:stream.pid,processes:processInventory(rows,result).map(normalize).sort(),writes:rows.filter(r=>r.type==='fs'&&!(r.method==='mkdtemp'&&r.paths[0]===project.slice(0,-6)))
    .map(r=>normalize(JSON.stringify([roles.get(r.pid),r.threadId,r.method,r.paths]))).sort()};
}
function shape(t,streamPid) {
  const pairs=Object.entries(t).map(([k,v])=>[k.replace('streaming/export-slices-2026-12-09T12-00-00-000Z-'+streamPid,
    'streaming/export-slices-2026-12-09T12-00-00-000Z-<pid>'),{type:v.type,mode:v.mode,target:v.target}]);
  assert.equal(new Set(pairs.map(([k])=>k)).size,pairs.length);
  return Object.fromEntries(pairs);
}
function compareTree(actual,expected) {
  assert.deepEqual(actual.databases,expected.databases,'logical DuckDB tables');
  for(const [n,v] of Object.entries(actual.files)) {
    if(v.type==='file'&&(/^(reports|old-reports|pruned-reports)\//.test(n)||n.startsWith('project/data/jobs/gsheet-package/')||
      n.includes('/reports/test-gsheet-package-results.')||n.startsWith('project/src/')||n.startsWith('project/test/'))) {
      assert.equal(v.sha256,expected.files[n].sha256,'control bytes '+n);
    }
  }
}
async function ordinary(root,position=2) {
  const g={...paths(root,position),invocation:randomBytes(24).toString('hex')};
  fs.mkdirSync(g.control,{mode:0o700});fs.mkdirSync(g.work,{mode:0o700});
  const r=await execute(g,g.control,true);
  record(path.join(g.control,'execution.json'),r);
  assert.equal(r.code,0,fs.readFileSync(path.join(g.control,'stderr.log'),'utf8'));assert.equal(r.groupAlive,false);
  const rows=events(path.join(g.control,'events.jsonl'));
  const project=rows.find(x=>x.type==='project').project;
  assert.equal(present(project),false,'ordinary suite cleanup');
  const snapshot=observeTree(g.input,path.join(g.control,'pre-cleanup'));
  const expected=position===3?backup.execution(rows,r,project):normalized(rows,r);
  record(path.join(g.control,'expected.json'),{project,snapshot,expected,workspace:inventory(g.work),inputs:inventory(g.input),logs:r.logs});
  fs.rmSync(g.work,{recursive:true});syncDirectory(root);
}
function authorize(root,ledger,plan,pid,previous,verify,checkEntries,position=2) {
  const fixture=paths(root,position),dir=path.join(ledger,'entry-'+position);
  const {name,script,label}=fixture;
  const expectedPath=path.join(fixture.control,'expected.json'),expected=json(expectedPath);
  verify();
  assert.deepEqual(file(expectedPath),plan[fixture.controlKey]);
  fixture.project=expected.project;
  assert.equal(path.dirname(fixture.project),fixture.work);
  assert.equal(path.basename(fixture.project).slice(0,-6),fixture.prefix);
  assert.match(fixture.project.slice(-6),/^[A-Za-z0-9]{6}$/);
  assert.deepEqual(plan.roster[position-1],{name,script});
  assert.equal(file(path.join(fixture.input,'package.json')).sha256,plan.config.sha256);
  assert.equal(file(path.join(fixture.input,script.slice(5))).sha256,fixture.suiteHash);
  assert.deepEqual(inventory(fixture.input),expected.inputs);
  for(const p of [fixture.control,fixture.input])directory(p);
  fs.mkdirSync(dir,{mode:0o700});fs.mkdirSync(fixture.work,{mode:0o700});fs.mkdirSync(fixture.project,{mode:0o700});
  const g={...fixture,position,name,script,ownerPid:process.pid,runnerPid:pid,runnerInvocation:plan.invocation,
    invocation:randomBytes(24).toString('hex'),previous,
    tools:{node:file(process.execPath),npm:file(fs.realpathSync(path.join(path.dirname(process.execPath),'npm'))),sandbox:file('/usr/bin/sandbox-exec')},
    expected:file(expectedPath),workIdentity:directory(fixture.work),projectIdentity:directory(fixture.project)};
  const grant=record(path.join(dir,'grant.json'),g);
  let receipt,approved,accepted,observed,created,saved,writes,cleanup;
  function boundary() {
    verify();
    assert.deepEqual(file(expectedPath),g.expected);
    assert.deepEqual(inventory(g.input),expected.inputs);
    assert.deepEqual(file(path.join(dir,'grant.json')),grant);
  }
  function evidence() {
    assert.deepEqual(fs.readdirSync(dir).sort(),['events.jsonl','grant.json','runner-receipt.json','stderr.log','stdout.log','test-all-results.json'].sort());
    const r=json(path.join(dir,'runner-receipt.json'));
    assert.deepEqual([r.invocation,r.runnerPid,r.code,r.signal,r.groupAlive,r.grant],[g.invocation,pid,0,null,false,grant]);
    assert.equal(groupAlive(r.pid),false);
    assert.deepEqual(r.trace,file(path.join(dir,'events.jsonl')));
    for(const n of ['stdout','stderr']) {
      assert.deepEqual(r.logs[n],file(path.join(dir,n+'.log')));
      assert.equal(r.logs[n].sha256,expected.logs[n].sha256,n+' parity');
    }
    const summary=json(path.join(dir,'test-all-results.json'));
    assert.deepEqual(r.summary,file(path.join(dir,'test-all-results.json')));
    const one=json(path.join(ledger,'entry-'+(position-1),'test-all-results.json'));
    const test=summary.Tests[position-1];
    assert.ok(Number.isSafeInteger(test.DurationMs)&&test.DurationMs>=0);
    assert.deepEqual(summary,{...one,GeneratedAt:summary.GeneratedAt,SuitesStarted:position,SuitesCompleted:position,
      Tests:[...one.Tests,{Name:name,ExitCode:0,Signal:null,DurationMs:test.DurationMs}]});
    return r;
  }
  function finish(id) {
    boundary();
    receipt=file(path.join(dir,'runner-receipt.json'));
    assert.deepEqual(id,receipt);
    assert.deepEqual(directory(g.work),g.workIdentity);
    const r=json(path.join(dir,'runner-receipt.json'));
    observed=inventory(g.work);
    writes=record(path.join(ledger,label+'-writes.json'),observed);
    evidence();
    const rows=events(path.join(dir,'events.jsonl'));
    created=rows.find(x=>x.type==='project');
    assert.deepEqual(created.identity,g.projectIdentity);assert.deepEqual(directory(g.project),g.projectIdentity,'suite project identity');
    const snapshot=observeTree(g.input,g.project);
    if(position===3) {
      assert.deepEqual(backup.execution(rows,r,g.project),expected.expected,'backup trace parity');
      backup.compare(snapshot,expected.snapshot,g.project,path.join(g.control,'pre-cleanup'));
    } else {
      const state=normalized(rows,r);
      assert.deepEqual(state.validators,expected.expected.validators,'validator report generations');
      assert.deepEqual(state.processes,expected.expected.processes,'descendant commands and exits');
      assert.deepEqual(state.writes,expected.expected.writes,'observed write destinations');
      assert.deepEqual(shape(inventory(g.project),state.streamPid),shape(expected.snapshot.files,expected.expected.streamPid),'pre-cleanup paths, modes, types and links');
      compareTree(snapshot,expected.snapshot);
    }
    const blobs=path.join(ledger,label+'-blobs');
    fs.mkdirSync(blobs,{mode:0o700});
    for(const [n,v] of Object.entries(snapshot.files)) {
      if(v.type!=='file')continue;
      const dest=path.join(blobs,v.sha256);
      if(!present(dest)) {
        fs.copyFileSync(path.join(g.project,n),dest,fs.constants.COPYFILE_EXCL);
        const fd=fs.openSync(dest,'r');try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
        assert.equal(file(dest).sha256,v.sha256);
      }
    }
    syncDirectory(blobs);
    saved=record(path.join(ledger,label+'-snapshot.json'),snapshot);
    const other=Object.fromEntries(Object.entries(observed).filter(([n])=>n!==path.basename(g.project)&&!n.startsWith(path.basename(g.project)+'/')));
    assert.deepEqual(other,expected.workspace,'workspace siblings');
    return saved;
  }
  function verifySnapshot() {
    assert.deepEqual(file(path.join(ledger,label+'-snapshot.json')),saved);
    assert.deepEqual(file(path.join(ledger,label+'-writes.json')),writes);
    assert.deepEqual(file(path.join(dir,'runner-receipt.json')),receipt);
    const blobs=path.join(ledger,label+'-blobs');
    const hashes=[...new Set(Object.values(json(path.join(ledger,label+'-snapshot.json')).files)
      .filter(v=>v.type==='file').map(v=>v.sha256))].sort();
    assert.deepEqual(fs.readdirSync(blobs).sort(),hashes);
    for(const h of hashes)assert.equal(file(path.join(blobs,h)).sha256,h);
  }
  function clean(id,notify) {
    assert.deepEqual(id,saved);
    notify({type:position===2?'employment-before-cleanup':'backup-before-cleanup',dir,work:g.work,project:g.project,runnerPid:pid});
    boundary();
    const preCleanup=['entry-'+position,label+'-blobs',label+'-writes.json',label+'-snapshot.json'];
    checkEntries(preCleanup);
    verifySnapshot();
    const r=evidence();
    assert.deepEqual(directory(g.project),created.identity);
    assert.deepEqual(directory(g.work),g.workIdentity);
    assert.deepEqual(inventory(g.work),observed,'pre-cleanup tree changed');
    cleanup=record(path.join(ledger,label+'-cleanup-grant.json'),{grant,receipt,snapshot:saved,work:g.work,identity:g.workIdentity});
    try {fs.rmSync(g.work,{recursive:true});syncDirectory(root);}
    catch(error) {
      boundary();
      record(path.join(ledger,label+'-cleanup-failure.json'),{cleanup,reason:error.message,remaining:present(g.work)?inventory(g.work):null});
      throw error;
    }
    assert.equal(present(g.work),false);
    boundary();
    approved=record(path.join(ledger,label+'-cleaned.json'),{cleanup,grant,removed:g.work});
    verifySnapshot();
    checkEntries([...preCleanup,label+'-cleanup-grant.json',label+'-cleaned.json']);
    assert.deepEqual(file(path.join(ledger,label+'-cleanup-grant.json')),cleanup);
    assert.deepEqual(file(path.join(ledger,label+'-cleaned.json')),approved);
    assert.deepEqual(evidence(),r);
    assert.equal(present(g.work),false);
    boundary();
    accepted=record(path.join(ledger,label+'-accepted.json'),{ownerPid:process.pid,runnerPid:pid,invocation:g.invocation,
      verifiedCount:position,previous,grant,receipt,snapshot:saved,cleanup:approved,summary:r.summary});
    return accepted;
  }
  function check() {
    boundary();
    assert.deepEqual(file(path.join(ledger,label+'-accepted.json')),accepted);
    assert.deepEqual(file(path.join(ledger,label+'-cleaned.json')),approved);
    assert.deepEqual(file(path.join(ledger,label+'-cleanup-grant.json')),cleanup);
    verifySnapshot();
    assert.equal(present(g.work),false);evidence();
    return {acceptance:accepted,summary:json(path.join(dir,'runner-receipt.json')).summary};
  }
  return {grant,finish,clean,check,get acceptance(){return accepted;}};
}
function runner(channel,id,position=2) {
  const dir=path.join(channel.dir,'entry-'+position),p=path.join(dir,'grant.json'),g=json(p);
  const {name,script,label}=spec(position);
  function verify() {
    channel.verify();assert.deepEqual(file(p),id);
    assert.deepEqual([g.position,g.name,g.script,g.runnerInvocation,g.runnerPid,g.ownerPid],[position,name,script,channel.plan.invocation,process.pid,process.ppid]);
    const allowed=paths(channel.root,position);
    assert.deepEqual([g.input,g.control,g.work,g.root,g.prefix,g.label],
      [allowed.input,allowed.control,allowed.work,allowed.root,allowed.prefix,allowed.label]);
    assert.equal(path.dirname(g.project),g.work);
    assert.equal(path.basename(g.project).slice(0,-6),allowed.prefix);
    assert.deepEqual(file(path.join(channel.dir,position===2?'entry-accepted.json':'entry-two-accepted.json')),g.previous);
    assert.deepEqual(g.tools,{node:file(process.execPath),npm:file(fs.realpathSync(path.join(path.dirname(process.execPath),'npm'))),sandbox:file('/usr/bin/sandbox-exec')});
  }
  let outcome,summary,next;
  return {
    async run(n,args) {
      verify();assert.equal(n,name);assert.deepEqual(args,['run',name]);assert.equal(outcome,undefined);
      assert.deepEqual(directory(g.work),g.workIdentity);
      assert.deepEqual(directory(g.project),g.projectIdentity);
      assert.deepEqual(fs.readdirSync(g.project),[]);
      outcome=await execute(g,dir);return {ExitCode:outcome.code,Signal:outcome.signal};
    },
    save(value){verify();summary=record(path.join(dir,'test-all-results.json'),{...value,SuitesStarted:position,SuitesCompleted:position});},
    async report(){
      verify();const receipt=record(path.join(dir,'runner-receipt.json'),{...outcome,grant:id,summary});
      const ack=await channel.request(position===2?'regression-startup-second-receipt':'regression-startup-third-receipt',{receipt});
      verify();
      assert.deepEqual(file(path.join(channel.dir,label+'-snapshot.json')),ack.snapshot);
      const cleaned=await channel.request(position===2?'regression-startup-second-cleanup':'regression-startup-third-cleanup',{snapshot:ack.snapshot});
      assert.deepEqual(file(path.join(channel.dir,label+'-accepted.json')),cleaned.acceptance);next=cleaned.entryGrant;
    },
    stopBeforeNext(){verify();return next||true;}
  };
}
module.exports={ordinary,authorize,runner,paths};
