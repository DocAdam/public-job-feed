'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {file, directory, present, json, record, ownership} = require('./fixture-trend-contract');
const {syncDirectory} = require('../../prototypes/cooperative-operation-ownership/coordinator');
const {captureLogs} = require('./fixture-report-channel');
const {runReportProcess} = require('./fixture-report-process');
const {registerInvocation} = require('./fixture-registered-report');
const reference = require('./fixture-regression-roster.json');

const stage = 'regression-startup';
const envKey = 'PJF_REGRESSION_STARTUP_INVOCATION';
const scope = 'run-test-suite-startup';
const script = 'src/scripts/run-test-suite.js';

function check(actual, expected, label) {
  if (!isDeepStrictEqual(actual, expected)) throw Error('Regression startup mismatch: ' + label);
}

const {verifiedRoster} = require('./fixture-suite-policy');

function summaryContext(plan, roster) {
  return {OperationId:plan.operation, InvocationId:plan.invocation, Roster:roster, SuitesStarted:0, SuitesCompleted:0};
}
function verifySummary(value, plan) {
  check(new Date(value.GeneratedAt).toISOString(),value.GeneratedAt,'summary UTC');
  check(value,{...summaryContext(plan,plan.roster),RunId:plan.refreshRunId,PackageRun:plan.packageId,
    GeneratedAt:value.GeneratedAt,Status:'RUNNING',Tests:[]},'initial RUNNING summary');
}

function verifyInputs(root, plan) {
  ownership(root,plan.ownership);
  check(file(path.join(root,'package.json')),plan.config,'package.json identity');
  check(file(path.join(root,script)),plan.writer,'runner source');
  check(file(plan.manifest.path),plan.manifest.identity,'installed manifest');
  check(file(plan.predecessor.Path).sha256,plan.predecessor.SHA256,'C2 completion');
}

async function registerStartup(config) {
  const channel = await registerInvocation({stage,scope,check,selected:process.env.PJF_R1BC_RUNNER_STARTUP==='1',
    invocation:process.env[envKey]});
  const {root,dir,plan,request} = channel;
  const roster = verifiedRoster(config);
  check(roster,plan.roster,'loaded npm roster');
  check([process.env.FEED_RUN_ID,process.env.PJF_TIMINGS_OFF],[plan.refreshRunId,'1'],'runner environment');
  check(plan.summary,path.join(dir,'test-all-results.json'),'startup destination');
  check(channel.grant.temporaries,{},'temporary destinations');
  function verify() {
    channel.verify();
    verifyInputs(root,plan);
  }
  verify();
  let written, entry,position=1;
  async function sendStartupReceipt() {
    verify();
    check(file(plan.summary),written,'written summary');
    const receipt = record(plan.receipt,{invocation:plan.invocation,pid:process.pid,grant:channel.grantIdentity,
      runId:plan.refreshRunId,packageId:plan.packageId,summary:written});
    return request(stage+'-receipt',{receipt});
  }
  return {
    context:summaryContext(plan,roster),
    firstSuite:plan.firstSuite===true,
    run(name,args) { return entry.run(name,args); },
    async save(value) {
      verify();
      if (value.Status==='PASS' && plan.suiteLimit===roster.length) {
        const summary=record(path.join(dir,'terminal-summary.json'),{...value,SuitesStarted:position,SuitesCompleted:position});
        await request(stage+'-terminal',{summary});
        return;
      }
      if (entry) {
        entry.save(value);
        await entry.report();
        return;
      }
      verifySummary(value,plan);
      written = record(plan.summary,value);
      if (plan.firstSuite) {
        const ack = await sendStartupReceipt();
        entry = require('./fixture-regression-entry-one').runnerEntry(channel,ack.entryGrant);
      }
    },
    async stopBeforeNext() {
      const next=await entry.stopBeforeNext();
      if (plan.secondSuite && next && typeof next==='object') {
        position++;
        const engine=position<=3?'./fixture-regression-entry-two':'./fixture-regression-continuation';
        entry=require(engine).runner(channel,next,position);
        return false;
      }
      return next!==false;
    },
    async finish() {
      if (!entry) await sendStartupReceipt();
    }
  };
}

async function runStartup({root,evidence,comparison,combined,installed,refreshRunId,notify,firstSuite=false,secondSuite=false,thirdSuite=false,suiteLimit,assertActive=()=>{}}) {
  combined.verify();
  const configPath = path.join(root,'package.json');
  const config = file(configPath), roster = verifiedRoster(json(configPath));
  const {binding} = comparison, latest = installed.find(item => item.name==='latest');
  const manifestName = 'gsheet-package-manifest.json';
  const manifestPath = path.join(latest.destination,manifestName), manifest = file(manifestPath);
  check({type:'file',...manifest},latest.inventory[manifestName],'verified B latest manifest');
  const invocation = randomBytes(24).toString('hex');
  const name = stage+'-'+invocation, dir = path.join(evidence,name);
  const plan = {...(suiteLimit ? {suiteLimit} : {}),...(thirdSuite ? {thirdSuite:true,backupControl:file(path.join(root,'backup-control/expected.json'))} : {}),...(secondSuite ? {secondSuite:true,employmentControl:file(path.join(root,'employment-control/expected.json'))} : {}),...(firstSuite ? {firstSuite:true} : {}),scope,operation:binding.operation,invocation,ownerPid:process.pid,refreshRunId,packageId:binding.current.id,
    ownership:{claim:binding.claim,feedLock:binding.feedLock},predecessor:combined.checkpoint,
    manifest:{path:manifestPath,identity:manifest},config,reference:reference.revision,roster,
    script:path.join(root,script),writer:file(path.join(root,script)),argv:[],runnerCommand:reference.runner,timings:'disabled',
    summary:path.join(dir,'test-all-results.json'),receipt:path.join(dir,'writer-receipt.json'),
    capturedPipes:{stdout:path.join(dir,'stdout.log'),stderr:path.join(dir,'stderr.log')}};
  verifyInputs(root,plan);
  fs.mkdirSync(dir,{mode:0o700});
  syncDirectory(evidence);
  const identity = directory(dir), saved = {};
  const save = (key,value) => (saved[key] = record(path.join(dir,key+'.json'),value));
  function boundary() {
    assertActive();
    combined.verify({name,identity});
    verifyInputs(root,plan);
  }
  function ledger() {
    check(directory(dir),identity,'ledger directory');
    for (const [key,v] of Object.entries(saved)) check(file(path.join(dir,key+'.json')),v,'ledger '+key);
  }
  function fresh() {
    boundary();
    for (const p of [plan.summary,plan.receipt]) check(present(p),false,'fresh '+p);
  }
  const state = {phase:stage+'-register'};
  save('delegation',plan);
  const logs = captureLogs(dir,check);
  let entry, acceptedSuite, second, third, later, terminalSummary;
  function checkLedgerEntries(secondFiles) {
    const entries=[...Object.keys(saved).map(k=>k+'.json'),'stdout.log','stderr.log','test-all-results.json'];
    if (firstSuite) entries.push('entry-1');
    if (second && (!secondFiles || third)) entries.push('entry-2','entry-two-blobs','entry-two-writes.json','entry-two-snapshot.json','entry-two-cleanup-grant.json','entry-two-cleaned.json','entry-two-accepted.json');
    if (secondFiles) entries.push(...secondFiles);
    else if(third) entries.push('entry-3','entry-three-blobs','entry-three-writes.json','entry-three-snapshot.json','entry-three-cleanup-grant.json','entry-three-cleaned.json','entry-three-accepted.json');
    if(later)entries.push(...later.ledgerEntries());
    if(terminalSummary)entries.push('terminal-summary.json');
    check(fs.readdirSync(dir).sort(),entries.sort(),'ledger entries');
  }
  function initial(pid,grant,closedAt) {
    const summary=file(plan.summary), value=json(plan.summary);
    check(summary.mode,0o600,'private summary mode');
    verifySummary(value,plan);
    if (value.GeneratedAt<grant.grantedAt || value.GeneratedAt>closedAt) throw Error('Startup summary time outside invocation');
    check(json(plan.receipt),{invocation,pid,grant:saved.grant,runId:refreshRunId,packageId:plan.packageId,summary},'writer receipt');
    return summary;
  }
  const continuation = firstSuite && {
    authorize(pid,grant) {
      const startup={summary:initial(pid,grant,new Date().toISOString()),receipt:saved['writer-receipt'],grant:saved.grant};
      save('startup-verified',{ownerPid:process.pid,verifiedCount:0,runnerPid:pid,invocation,refreshRunId,packageId:plan.packageId,...startup});
      notify({type:'regression-startup-live-verified',dir,runnerPid:pid});
      function verify() {
        verifiedRoster(json(configPath));
        boundary(); ledger();
        check(file(plan.summary),startup.summary,'sealed initial RUNNING summary');
      }
      entry=require('./fixture-regression-entry-one').authorize({root,dir,plan,runnerPid:pid,startup,notify,verify});
      return entry.grant;
    },
    accept(identity) {
      check(file(path.join(dir,'entry-1/runner-receipt.json')),identity,'entry receipt identity');
      checkLedgerEntries();
      const suite=entry.results();
      check(suite.receipt,identity,'live runner receipt');
      const acceptance=save('entry-accepted',{ownerPid:process.pid,runnerPid:suite.runnerPid,
        invocation,operation:plan.operation,ownership:plan.ownership,previous:saved['startup-verified'],
        verifiedCount:1,suite});
      acceptedSuite=suite;
      return acceptance;
    },
    stopBeforeNext(acceptance) {
      check(acceptance,saved['entry-accepted'],'live owner acceptance');
      checkLedgerEntries();
      check(entry.results(),acceptedSuite,'accepted suite evidence at next dispatch');
      if (!secondSuite) return {stopBefore:2};
      function verifyFirst() {
        boundary();ledger();
        check(entry.results(),acceptedSuite,'accepted first suite');
      }
      second=require('./fixture-regression-entry-two').authorize(root,dir,plan,acceptedSuite.runnerPid,acceptance,verifyFirst,checkLedgerEntries);
      return {entryGrant:second.grant};
    },
    verifySecond(receipt) { return second.finish(receipt); },
    cleanSecond(snapshot) {
      const acceptance=second.clean(snapshot,notify);
      if(!thirdSuite)return {acceptance};
      function verifySecond() {
        boundary();ledger();check(entry.results(),acceptedSuite,'first entry');
        check(second.check().acceptance,acceptance,'second entry');
      }
      third=require('./fixture-regression-entry-two').authorize(root,dir,plan,acceptedSuite.runnerPid,acceptance,verifySecond,checkLedgerEntries,3);
      return {acceptance,entryGrant:third.grant};
    },
    verifyThird(receipt){return third.finish(receipt);},
    cleanThird(snapshot) {
      const acceptance=third.clean(snapshot,notify);
      if(!suiteLimit)return {acceptance};
      const verifyPrior=()=>check(third.check().acceptance,acceptance,'third entry before continuation');
      const previous=Object.fromEntries(['entry-two-accepted.json','entry-three-accepted.json'].map(n=>[n,file(path.join(dir,n))]));
      const verify=()=>{
        boundary();ledger();
        for(const [n,sealed] of Object.entries(previous))check(file(path.join(dir,n)),sealed,'sealed accepted '+n);
      };
      later=require('./fixture-regression-continuation').owner({root,ledger:dir,plan,runnerPid:acceptedSuite.runnerPid,prior:acceptance,verifyPrior,verify,notify});
      return {acceptance,entryGrant:later.next()};
    },
    acceptSuite(position,receipt) {
      return later.accept(position,receipt);
    },
    nextSuite(position,acceptance) {
      return later.finish(position,acceptance);
    },
    terminal(summary) {
      third.check();
      const checkpoint=later.checkpoint();
      check(checkpoint.verifiedCount,roster.length,'complete roster before terminal summary');
      const target=path.join(dir,'terminal-summary.json'), value=json(target);
      const previous=json(path.join(dir,'entry-'+roster.length,'test-all-results.json'));
      check(file(target),summary,'terminal summary receipt');
      check(value,{...previous,Status:'PASS',CompletedAt:value.CompletedAt},'terminal summary');
      check(new Date(value.CompletedAt).toISOString(),value.CompletedAt,'terminal completion UTC');
      terminalSummary=summary;
    }
  };
  try {
    const {child,code,signal,closedAt,grant} = await runReportProcess({root,dir,stage,envKey,plan,saved,save,state,
      logs,ledger,boundary,fresh,check,notify,temporaryPaths:()=>({}),refreshRunId,continuation});
    const captured = logs.seal();
    const summary = file(plan.summary);
    function verify() {
      boundary(); ledger();
      checkLedgerEntries();
      for (const [stream,v] of Object.entries(captured)) check(file(plan.capturedPipes[stream]),v,'closed '+stream);
      check(fs.readFileSync(plan.capturedPipes.stdout,'utf8'),'','startup stdout');
      check(file(plan.summary),summary,'startup summary identity');
      initial(child.pid,grant,closedAt);
      if (entry) check(entry.results(),acceptedSuite,'accepted suite after runner close');
      if (second) second.check();
      if(third)third.check();
      if(terminalSummary)check(file(path.join(dir,'terminal-summary.json')),terminalSummary,'sealed terminal summary');
    }
    verify();
    if(suiteLimit===roster.length)check(Boolean(terminalSummary),true,'missing terminal summary');
    const progress=acceptedSuite
      ? {verifiedCount:1,acceptance:saved['entry-accepted'],firstSuite:acceptedSuite,initialSummary:summary,summary:acceptedSuite.summary,suitesStarted:1,suitesCompleted:1}
      : {summary,suitesStarted:0,suitesCompleted:0};
    if (second) Object.assign(progress,second.check(),{verifiedCount:2,suitesStarted:2,suitesCompleted:2,firstAcceptance:saved['entry-accepted']});
    if(third)Object.assign(progress,third.check(),{verifiedCount:3,suitesStarted:3,suitesCompleted:3,secondAcceptance:second.acceptance});
    if(later)Object.assign(progress,later.checkpoint());
    const complete = save('complete',{invocation,ownerPid:process.pid,writerPid:child.pid,code,signal,closedAt,
      predecessor:plan.predecessor,refreshRunId,packageId:plan.packageId,roster,runnerStatus:terminalSummary?'PASS':'RUNNING',...progress,
      ...(terminalSummary?{terminalSummary}:{}),
      grant:saved.grant,receipt:saved['writer-receipt'],logs:captured});
    verify();
    const checkpoint={Path:path.join(dir,'complete.json'),SHA256:complete.sha256,WriterPID:child.pid,InvocationId:invocation};
    if(!terminalSummary)return checkpoint;
    return {checkpoint,input:later.input,verify() {
      verify();
      later.checkpoint();
      check(file(checkpoint.Path),complete,'sealed complete roster');
    }};
  } catch (error) {
    try {
      ownership(root,plan.ownership);
      check(directory(dir),identity,'failure directory');
      save('failure',{invocation,...state,...(firstSuite ? {verifiedCount:later?.verifiedCount ?? (third?.acceptance ? 3 : second?.acceptance ? 2 : acceptedSuite ? 1 : 0),acceptance:later?.acceptance ?? third?.acceptance ?? second?.acceptance ?? saved['entry-accepted'] ?? null} : {}),reason:error.message});
    } catch { /* Preserve available evidence when an ownership identity is lost. */ }
    throw error;
  } finally { logs.close(); }
}
module.exports = {registerStartup,runStartup};
