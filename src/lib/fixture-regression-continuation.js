'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {file,directory,json,record,present}=require('./fixture-trend-contract');
const {syncDirectory}=require('../../prototypes/cooperative-operation-ownership/coordinator');
const {inventory}=require('./fixture-employment-snapshot');
const {suitePolicy,verifyCaptures,verifyFiles,reportOutputs}=require('./fixture-suite-policy');
const {execute,command,verifyTrace}=require('./fixture-suite-process');
const {groupAlive}=require('./fixture-entry-one-process');

const sandbox='/usr/bin/sandbox-exec';
const npm=()=>fs.realpathSync(path.join(path.dirname(process.execPath),'npm'));
const baselineJobs=['gsheet-package','public','reports','trends','consumers','state','index'];

function outsideWrites(directoryPath) {
  return ['(version 1)','(allow default)','(deny network*)','(deny file-write*)',
    '(allow file-write* (literal "/dev/null")'+(directoryPath?' (subpath '+JSON.stringify(directoryPath)+')':'')+')'].join('\n');
}

function readOnlyInputs(root, ledger) {
  const input=path.join(ledger,'suite-input');
  fs.cpSync(path.join(root,'employment-input'),input,{recursive:true,verbatimSymlinks:true});
  const feedPath=path.join(root,'data/jobs/public/public-job-feed-latest.csv');
  for(const n of ['data/catalogs/crawl/board-catalog.json','data/catalogs/catalog-manifest.json',...baselineJobs.map(name=>'data/jobs/'+name)]) {
    if(!present(path.join(root,n)))continue;
    fs.cpSync(path.join(root,n),path.join(input,n),{recursive:true,dereference:true,filter:p=>{
      if(/(\.lock|\/\.unrelated-recovery|\/\.cooperative[^/]*\.json)(\/|$)/.test(p))return false;
      if(fs.lstatSync(p).isSymbolicLink()) {
        assert.equal(p,path.join(root,'data/jobs/gsheet-package/latest/06_full_firehose.csv'));
        assert.equal(fs.realpathSync(p),feedPath);
      }
      return true;
    }});
  }
  const reportDir=path.join(input,'data/jobs/reports');
  const dashboard=spawnSync(sandbox,['-p',outsideWrites(reportDir),process.execPath,
    path.join(input,'src/scripts/build-status-dashboard.js')],{
    cwd:input,env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',TZ:'America/Chicago',PJF_TIMINGS_OFF:'1'}});
  assert.equal(dashboard.status,0,String(dashboard.stderr));
  for(const name of ['project-status-dashboard.json','project-status-dashboard.md'])file(path.join(reportDir,name));
  return input;
}

function traceRows(p) {
  return fs.readFileSync(p,'utf8').trimEnd().split('\n').map(JSON.parse);
}
function readNative(source,capture) {
  const run=spawnSync(sandbox,['-p',outsideWrites()+'\n(deny process-fork)',process.execPath,source,capture],{
    env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',NODE_DISABLE_COMPILE_CACHE:'1'},maxBuffer:16*1024*1024,timeout:60000});
  assert.equal(run.status,0,String(run.stderr)||run.error?.message);
  return run.stdout;
}

function owner({root,ledger,plan,runnerPid,prior,verifyPrior,verify,notify}) {
  verify();
  const input=readOnlyInputs(root,ledger);
  const inputs=inventory(input),inputSeal=record(path.join(ledger,'suite-input.json'),inputs);
  const rounds=[];
  let previous=prior, verifiedCount=3, current, packageReport;
  const protectedInput=()=>{
    verify();
    assert.deepEqual(file(path.join(ledger,'suite-input.json')),inputSeal);
    assert.deepEqual(inventory(input),inputs);
  };
  function next() {
    protectedInput();
    if(current) verifyRound(current);
    else {
      if(plan.config) {
        assert.equal(file(path.join(input,'package.json')).sha256,plan.config.sha256);
        verifyPrior();
      }
      assert.deepEqual(file(path.join(ledger,'entry-three-accepted.json')),prior);
    }
    const position=verifiedCount+1;
    assert.ok(position<=plan.suiteLimit);
    const suite=plan.roster[position-1],policy=suitePolicy(position,suite.name);
    const dir=path.join(ledger,'entry-'+position);
    const work=path.join(dir,'work'),tmp=path.join(work,'tmp'),retired=path.join(work,'retired'),capture=path.join(dir,'captured'),reports=path.join(dir,'reports');
    for(const p of [dir,work,tmp,retired,capture,path.join(work,'cache')])fs.mkdirSync(p,{mode:0o700});
    const args=[];
    const writeRoots=[path.join(work,'cache')];
    let previousReport;
    if(policy.kind==='temporary')writeRoots.push(tmp,retired,capture);
    if(policy.kind==='reports') {
      fs.mkdirSync(reports,{mode:0o700});
      args.push('--','--report-dir',reports);
      writeRoots.push(reports);
      if(suite.name==='jobs:compare-last-release') {
        assert.deepEqual(file(packageReport.path),packageReport.identity);
        previousReport=packageReport.identity;
        fs.copyFileSync(packageReport.path,path.join(reports,'test-gsheet-package-results.json'),fs.constants.COPYFILE_EXCL);
      }
    }
    const node=process.execPath, observer=path.join(input,'src/lib/fixture-suite-observer.js');
    const recordValue={position,...suite,policy,args,input,work,tmp,retired,capture,reports,writeRoots,observer,
      trace:path.join(dir,'events.jsonl'),node,npm:npm(),sandbox,workIdentity:directory(work),
      runnerPid,ownerPid:process.pid,runnerInvocation:plan.invocation,invocation:randomBytes(24).toString('hex'),
      previous,inputSeal,previousReport};
    const grant=record(path.join(dir,'grant.json'),recordValue);
    current={dir,grant,recordValue};
    rounds.push(current);
    notify({type:'regression-suite-granted',position,dir,runnerPid});
    return grant;
  }

  function accept(position, identity) {
    protectedInput();
    const {dir,grant,recordValue:g}=current;
    assert.equal(position,g.position);
    assert.deepEqual(file(path.join(dir,'grant.json')),grant);
    const receiptPath=path.join(dir,'runner-receipt.json'),receipt=json(receiptPath);
    assert.deepEqual(identity,file(receiptPath));
    assert.deepEqual([receipt.invocation,receipt.runnerPid,receipt.grant,receipt.argv],[g.invocation,runnerPid,grant,command(g)]);
    assert.deepEqual(receipt.trace,file(g.trace));
    for(const stream of ['stdout','stderr'])assert.deepEqual(receipt.logs[stream],file(path.join(dir,stream+'.log')));
    const summaryPath=path.join(dir,'test-all-results.json');
    assert.deepEqual(receipt.summary,file(summaryPath));
    assert.ok(!receipt.error && !receipt.incomplete, 'Uncertain suite closure');
    assert.equal(receipt.code,0,'Suite '+position+' failed');
    assert.equal(receipt.signal,null);
    assert.equal(receipt.groupAlive,false);
    assert.equal(groupAlive(receipt.pid),false,'Live suite process group');
    const summary=json(summaryPath),priorSummary=json(path.join(ledger,'entry-'+(position-1),'test-all-results.json'));
    const test=summary.Tests.at(-1);
    assert.ok(Number.isSafeInteger(test.DurationMs)&&test.DurationMs>=0);
    assert.deepEqual(summary,{...priorSummary,GeneratedAt:summary.GeneratedAt,SuitesStarted:position,SuitesCompleted:position,
      Tests:[...priorSummary.Tests,{Name:g.name,ExitCode:0,Signal:null,DurationMs:test.DurationMs}]});
    const rows=traceRows(g.trace);
    const processEvidence=verifyTrace(g,receipt,rows);
    const artifacts=verifyCaptures(g,rows,readNative);
    if(g.policy.kind==='reports')artifactReports(g,artifacts);
    assert.deepEqual(directory(g.work),g.workIdentity);
    const cleanup=record(path.join(dir,'cleanup-grant.json'),{grant,receipt:identity,work:g.work,identity:g.workIdentity,artifacts});
    current.evidence={
      [path.join(dir,'grant.json')]:grant,
      [receiptPath]:identity,
      [summaryPath]:receipt.summary,
      [path.join(dir,'cleanup-grant.json')]:cleanup,
      [g.trace]:receipt.trace,
      [path.join(dir,'stdout.log')]:receipt.logs.stdout,
      [path.join(dir,'stderr.log')]:receipt.logs.stderr,
      ...artifacts.projects
    };
    current.reportInventory=artifacts.reports;
    current.nativeInventory=inventory(g.capture);
    current.summary=receipt.summary;
    protectedInput();
    verifyEvidence(current);
    verifyCaptures(g,rows,null,artifacts);
    verify();
    fs.rmSync(g.work,{recursive:true});
    syncDirectory(dir);
    protectedInput();
    verifyEvidence(current);
    assert.equal(present(g.work),false);
    verify();
    current.accepted=record(path.join(dir,'accepted.json'),{previous,grant,receipt:identity,cleanup,verifiedCount:position,
      workRemoved:g.work,runnerPid,summary:receipt.summary,processEvidence});
    previous=current.accepted;
    verifiedCount=position;
    return {acceptance:previous};
  }
  function artifactReports(g,artifacts) {
    artifacts.reports=reportOutputs(g,plan.packageId);
    if(g.name==='jobs:test-gsheet-package') {
      const report=path.join(g.reports,g.policy.basename+'.json');
      packageReport={path:report,identity:file(report)};
    }
  }
  function finish(position, acceptance) {
    protectedInput();
    assert.equal(position,verifiedCount);
    assert.deepEqual(acceptance,previous);
    if(position===plan.suiteLimit) checkpoint();
    return position<plan.suiteLimit?{entryGrant:next()}:{stopBefore:position+1,terminal:position===plan.roster.length};
  }
  function verifyEvidence(round) {
    verifyFiles(round.evidence);
    if(round.reportInventory)assert.deepEqual(inventory(round.recordValue.reports),round.reportInventory);
    assert.deepEqual(inventory(round.recordValue.capture),round.nativeInventory);
  }
  function verifyRound(round) {
    assert.deepEqual(file(path.join(round.dir,'accepted.json')),round.accepted);
    verifyEvidence(round);
    assert.equal(present(round.recordValue.work),false);
  }
  function checkpoint() {
    protectedInput();
    assert.equal(rounds.length,verifiedCount-3);
    for(const round of rounds)verifyRound(round);
    return {verifiedCount,acceptance:previous,summary:current.summary,suitesStarted:verifiedCount,suitesCompleted:verifiedCount};
  }
  function ledgerEntries() {
    return ['suite-input','suite-input.json',...rounds.map(round=>path.basename(round.dir))];
  }
  return {next,accept,finish,checkpoint,ledgerEntries,input,get verifiedCount(){return verifiedCount;},get acceptance(){return previous;}};
}

function runner(channel,id,position) {
  const {dir:ledger,plan}=channel;
  const dir=path.join(ledger,'entry-'+position),grantPath=path.join(dir,'grant.json'),g=json(grantPath);
  function verify() {
    channel.verify();
    assert.deepEqual(file(grantPath),id);
    assert.deepEqual([g.position,g.name,g.script,g.runnerInvocation,g.runnerPid,g.ownerPid],
      [position,plan.roster[position-1].name,plan.roster[position-1].script,plan.invocation,process.pid,process.ppid]);
    assert.deepEqual(g.previous,file(position===4?path.join(ledger,'entry-three-accepted.json'):path.join(ledger,'entry-'+(position-1),'accepted.json')));
    assert.deepEqual([g.input,g.work,g.tmp,g.retired,g.trace,g.capture,g.reports,g.node,g.npm,g.sandbox],
      [path.join(ledger,'suite-input'),path.join(dir,'work'),path.join(dir,'work/tmp'),path.join(dir,'work/retired'),path.join(dir,'events.jsonl'),
        path.join(dir,'captured'),path.join(dir,'reports'),process.execPath,npm(),sandbox]);
    const policy=suitePolicy(position,g.name);
    const writeRoots=[path.join(g.work,'cache')];
    if(policy.kind==='temporary')writeRoots.push(g.tmp,g.retired,g.capture);
    if(policy.kind==='reports')writeRoots.push(g.reports);
    assert.deepEqual([g.policy,g.args,g.writeRoots,g.observer],[policy,policy.kind==='reports'?['--','--report-dir',g.reports]:[],
      writeRoots,path.join(g.input,'src/lib/fixture-suite-observer.js')]);
  }
  let outcome,summary,acceptance;
  return {
    async run(name,args) {
      verify();
      assert.deepEqual([name,args,outcome],[g.name,['run',g.name],undefined]);
      assert.deepEqual(directory(g.work),g.workIdentity);
      outcome=await execute(g,dir);
      return {ExitCode:outcome.code,Signal:outcome.signal};
    },
    save(value) {
      verify();
      summary=record(path.join(dir,'test-all-results.json'),{...value,SuitesStarted:position,SuitesCompleted:position});
    },
    async report() {
      verify();
      const receipt=record(path.join(dir,'runner-receipt.json'),{...outcome,summary,grant:id});
      ({acceptance}=await channel.request('regression-startup-suite-receipt',{position,receipt},120000));
    },
    async stopBeforeNext() {
      verify();
      assert.deepEqual(file(path.join(dir,'accepted.json')),acceptance);
      const ack=await channel.request('regression-startup-suite-next',{position,acceptance});
      if(ack.entryGrant)return ack.entryGrant;
      return !ack.terminal;
    }
  };
}

module.exports={owner,runner};
