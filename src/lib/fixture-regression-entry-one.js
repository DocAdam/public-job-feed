'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {file,directory,inventory,json,record,ownership,present} = require('./fixture-trend-contract');
const {options,groupAlive,processFiles} = require('./fixture-entry-one-process');
const {captureLogs} = require('./fixture-report-channel');
const {syncDirectory} = require('../../prototypes/cooperative-operation-ownership/coordinator');

const name = 'jobs:test-employment-type';
const command = 'node src/scripts/test-employment-type.js';
const stages = ['npm-start','shell-start','suite-start','suite-exit','shell-close','npm-exit'];
// Committed suite source and its ordinary npm banner and complete assertion output.
const suiteSHA256 = 'b3ac53b5292adc711110b9a1ff834941c3707bdf20638ce31955f27603fcf08b';
const stdoutSHA256 = '53af60baacf259fcf33b36e47a0bf631c884d9105b9ff1a5dbb205d6fc63781b';

function sealedInputs(root) {
  // Include imports, saved ATS inputs, configuration and the report tree, including B's validator pair.
  return Object.fromEntries(['src','data/config','data/jobs/reports'].map(n=>[n,inventory(path.join(root,n),root)]));
}

function authorize({root,dir,plan,runnerPid,startup,notify,verify}) {
  verify();
  assert.deepEqual(plan.roster[0],{name,script:command});
  const entry = path.join(dir,'entry-1');
  const suite = path.join(root,'src/scripts/test-employment-type.js');
  const observer = path.join(root,'src/lib/fixture-entry-one-process.js');
  const node = fs.realpathSync(process.execPath);
  const npm = fs.realpathSync(path.join(path.dirname(node),'npm'));
  const shell = '/bin/sh', work = path.join(entry,'work');
  const suiteFile=file(suite);
  assert.equal(suiteFile.sha256,suiteSHA256,'entry 1 source differs from the committed suite');
  assert.equal(present(path.join(root,'.npmrc')),false,'unexpected project npm configuration');
  fs.mkdirSync(entry,{mode:0o700}); syncDirectory(dir);
  fs.mkdirSync(work,{mode:0o700}); syncDirectory(entry);
  const grant = {invocation:randomUUID(),runnerInvocation:plan.invocation,position:1,name,command,args:['run',name],
    operation:plan.operation,refreshRunId:plan.refreshRunId,packageId:plan.packageId,runnerPid,root,ownership:plan.ownership,
    config:plan.config,startup,dir:entry,identity:directory(entry),work:directory(work),node,npm,shell,
    tools:{node:file(node),npm:file(npm),shell:file(fs.realpathSync(shell))},observer,observerFile:file(observer),suite,suiteFile,
    writes:{npm:processFiles(entry,'npm'),suite:processFiles(entry,'suite'),runner:['stdout.log','stderr.log','test-all-results.json','runner-receipt.json'].map(n=>path.join(entry,n))},
    summary:path.join(entry,'test-all-results.json'),receipt:path.join(entry,'runner-receipt.json')};
  const expected = sealedInputs(root);
  const inputs = record(path.join(entry,'inputs.json'),expected);
  const grantIdentity = record(path.join(entry,'grant.json'),{...grant,inputs});
  function boundary() {
    verify();
    assert.deepEqual(directory(entry),grant.identity);
    assert.deepEqual(file(path.join(entry,'grant.json')),grantIdentity);
    assert.deepEqual(file(path.join(entry,'inputs.json')),inputs);
    assert.deepEqual(sealedInputs(root),expected,'sealed entry inputs and reports');
    assert.deepEqual(directory(work),grant.work);
    assert.deepEqual(fs.readdirSync(work),[],'unexpected npm cache or temporary write');
  }
  notify({type:'entry-one-granted',dir:entry,runnerPid});
  boundary();
  function results() {
    boundary();
    const receipt=json(grant.receipt);
    if (receipt.code!==0 || receipt.signal) throw Error('Entry 1 npm exit '+receipt.code+', signal '+receipt.signal);
    const rows = {};
    for (const n of stages) {
      const p = path.join(entry,n+'.json'); file(p);
      const v = json(p);
      assert.deepEqual([v.invocation,v.grant,v.position],[grant.invocation,grantIdentity.sha256,1],n);
      rows[n] = v;
    }
    const npmStart=rows['npm-start'], shellStart=rows['shell-start'], suiteStart=rows['suite-start'];
    assert.deepEqual([npmStart.ppid,npmStart.argv],[runnerPid,[node,npm,...grant.args]]);
    assert.deepEqual([shellStart.pid,shellStart.shell,shellStart.args],[npmStart.pid,shell,['-c',command]]);
    assert.ok(suiteStart.pid===shellStart.childPid ? suiteStart.ppid===npmStart.pid : suiteStart.ppid===shellStart.childPid,'suite ancestry');
    assert.deepEqual(suiteStart.argv,[node,suite]);
    assert.deepEqual([rows['shell-close'].childPid,rows['shell-close'].pid,rows['shell-close'].code,rows['shell-close'].signal],
      [shellStart.childPid,npmStart.pid,0,null]);
    for (const [role,pid] of [['suite',suiteStart.pid],['npm',npmStart.pid]]) assert.deepEqual([rows[role+'-exit'].pid,rows[role+'-exit'].code],[pid,0]);
    for (const role of ['suite','npm']) assert.deepEqual(rows[role+'-exit'].deniedChildren,[],'undeclared child attempt');
    assert.deepEqual(receipt.processes,Object.fromEntries(stages.map(n=>[n,file(path.join(entry,n+'.json'))])),'bound process records');
    const summary = json(grant.summary);
    assert.deepEqual([receipt.invocation,receipt.grant,receipt.runnerPid,receipt.npmPid,receipt.code,receipt.signal,receipt.groupAlive],
      [grant.invocation,grantIdentity,runnerPid,npmStart.pid,0,null,false]);
    assert.equal(groupAlive(npmStart.pid),false,'surviving entry process group');
    const initial = json(plan.summary), test = summary.Tests[0];
    assert.ok(Number.isSafeInteger(test.DurationMs) && test.DurationMs>=0);
    assert.deepEqual(summary,{...initial,GeneratedAt:summary.GeneratedAt,SuitesStarted:1,SuitesCompleted:1,
      Tests:[{Name:name,ExitCode:0,Signal:null,DurationMs:test.DurationMs}]},'durable one-suite RUNNING summary');
    assert.equal(new Date(summary.GeneratedAt).toISOString(),summary.GeneratedAt);
    assert.ok(summary.GeneratedAt>=initial.GeneratedAt);
    assert.deepEqual(file(grant.summary),receipt.summary);
    for (const stream of ['stdout','stderr']) assert.deepEqual(file(path.join(entry,stream+'.log')),receipt.logs[stream]);
    assert.equal(receipt.logs.stdout.sha256,stdoutSHA256,'ordinary suite output');
    assert.equal(fs.readFileSync(path.join(entry,'stderr.log'),'utf8'),'');
    const names=['inputs.json','grant.json','test-all-results.json','runner-receipt.json','stdout.log','stderr.log','work',
      ...Object.keys(rows).map(n=>n+'.json')];
    assert.deepEqual(fs.readdirSync(entry).sort(),names.sort(),'unexpected entry write');
    return {position:1,name,invocation:grant.invocation,grant:grantIdentity,runnerPid,npmPid:npmStart.pid,shellPid:shellStart.childPid,
      suitePid:suiteStart.pid,groupAlive:false,receipt:file(grant.receipt),logs:receipt.logs,SummaryPath:grant.summary,summary:receipt.summary,
      runnerStatus:summary.Status,suitesStarted:1,suitesCompleted:1};
  }
  return {grant:grantIdentity,results};
}

function runnerEntry(channel, grantIdentity) {
  const {dir,plan} = channel;
  const entry = path.join(dir,'entry-1'), p = path.join(entry,'grant.json');
  const grant = json(p);
  function verify() {
    channel.verify();
    assert.deepEqual(file(p),grantIdentity);
    assert.deepEqual(directory(entry),grant.identity);
    assert.deepEqual([grant.runnerPid,grant.runnerInvocation,grant.position,grant.name,grant.command,grant.packageId,grant.refreshRunId],
      [process.pid,plan.invocation,1,name,command,plan.packageId,plan.refreshRunId]);
    ownership(grant.root,plan.ownership);
    assert.deepEqual(file(path.join(grant.root,'package.json')),plan.config);
    assert.deepEqual(file(plan.summary),grant.startup.summary);
    assert.deepEqual(file(plan.receipt),grant.startup.receipt);
    assert.deepEqual(file(grant.suite),grant.suiteFile);
    for (const tool of ['node','npm','shell']) assert.deepEqual(file(fs.realpathSync(grant[tool])),grant.tools[tool]);
  }
  let outcome,summary,acceptance,receipt;
  return {
    async run(suiteName,args) {
      verify();
      assert.deepEqual([suiteName,args,outcome],[name,grant.args,undefined]);
      const work = path.join(entry,'work');
      const env = {PATH:[path.dirname(grant.node),'/usr/bin','/bin'].join(path.delimiter),HOME:work,TMPDIR:work,
        npm_config_cache:work,npm_config_userconfig:path.join(work,'user.npmrc'),npm_config_globalconfig:path.join(work,'global.npmrc'),
        npm_config_offline:'true',npm_config_update_notifier:'false',npm_config_logs_max:'0',npm_config_script_shell:grant.shell,
        NODE_OPTIONS:options(entry,'npm',grant.observer),NODE_NO_WARNINGS:'1',NODE_DISABLE_COMPILE_CACHE:'1',PJF_TIMINGS_OFF:'1',
        PJF_ENTRY_DIR:entry,PJF_ENTRY_GRANT:grantIdentity.sha256};
      const logs = captureLogs(entry,assert.deepEqual);
      try {
        const child = spawn(grant.node,[grant.npm,...args],{cwd:grant.root,env,detached:true,stdio:['ignore','pipe','pipe']});
        let error;
        logs.attach(child,err=>{error=err;child.kill('SIGKILL');});
        const [code,signal] = await new Promise((resolve,reject)=>{
          child.once('error',reject);child.once('close',(...exit)=>resolve(exit));
        });
        const processes={};
        for (const stage of stages) {
          const p=path.join(entry,stage+'.json');
          if (!present(p)) continue;
          const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
          try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          processes[stage]=file(p);
        }
        syncDirectory(entry);
        outcome={npmPid:child.pid,code,signal,groupAlive:groupAlive(child.pid),processes,logs:logs.seal()};
        if (error) throw error;
        return {ExitCode:code,Signal:signal};
      } finally { logs.close(); }
    },
    save(value) {
      verify();
      assert.ok(outcome);
      summary=record(grant.summary,{...value,SuitesStarted:1,SuitesCompleted:1});
    },
    async report() {
      verify();
      assert.deepEqual(file(grant.summary),summary);
      receipt=record(grant.receipt,{invocation:grant.invocation,grant:grantIdentity,runnerPid:process.pid,...outcome,summary});
      ({acceptance}=await channel.request('regression-startup-entry-receipt',{receipt}));
    },
    async stopBeforeNext() {
      verify();
      const p=path.join(dir,'entry-accepted.json');
      assert.deepEqual(file(p),acceptance,'owner acceptance for this runner');
      const accepted=json(p);
      assert.deepEqual([accepted.ownerPid,accepted.runnerPid,accepted.invocation,accepted.verifiedCount,
        accepted.suite.invocation,accepted.suite.grant,accepted.suite.receipt,accepted.suite.summary],
        [process.ppid,process.pid,plan.invocation,1,grant.invocation,grantIdentity,receipt,summary]);
      const ack=await channel.request('regression-startup-next-dispatch',{acceptance});
      if (plan.secondSuite) {
        assert.ok(ack.entryGrant,'live entry 2 grant');
        return ack.entryGrant;
      }
      assert.equal(ack.stopBefore,2,'fixture must stop before entry 2');
    }
  };
}
module.exports = {authorize,runnerEntry};
