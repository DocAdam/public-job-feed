'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {syncDirectory} = require('../../prototypes/cooperative-operation-ownership/coordinator');
const {file,directory,sha,json,record,ownership,present} = require('./fixture-trend-contract');
const {temporaries} = require('./fixture-registered-report');
const {runReportProcess} = require('./fixture-report-process');
const {captureLogs} = require('./fixture-report-channel');

// Each caller holds the preceding live verifier. A completed invocation can
// admit only the pinned sibling ledgers created by subsequent live calls.
async function runVerifiedReport({root,evidence,stage,envKey,plan,formats,notify,check,verifyBefore,derive}) {
  const {invocation,scope:basename} = plan;
  const dir=path.dirname(plan.receipt), name=path.basename(dir), reports=path.dirname(plan.destinations[formats[0]]);
  let later;
  function boundary(...following) {
    verifyBefore(...[later,...following].filter(Boolean));
    check(directory(reports),plan.reportDirectory,'report directory');
  }
  function fresh() {
    boundary();
    for (const p of Object.values(plan.destinations)) check(present(p),false,'fresh report '+p);
  }
  fresh();
  fs.mkdirSync(dir,{mode:0o700});
  syncDirectory(evidence);
  later = {name,identity:directory(dir)};
  const saved = {};
  function save(key,value) {
    saved[key] = record(path.join(dir,key+'.json'),value);
    return saved[key];
  }
  function ledger() {
    ownership(root,plan.ownership);
    check(directory(dir),later.identity,'ledger directory');
    for (const [key,v] of Object.entries(saved)) check(file(path.join(dir,key+'.json')),v,'ledger '+key);
  }
  save('delegation',plan);
  const logs = captureLogs(dir,check), state = {phase:stage+'-register'};
  try {
    const {child,code,signal,closedAt,grant} = await runReportProcess({root,dir,stage,envKey,
      plan,saved,save,state,logs,ledger,boundary,fresh,check,notify,temporaryPaths:pid=>temporaries(reports,pid,invocation,basename,formats)});
    const captured = logs.seal();
    boundary(); ledger();
    const receipt = json(plan.receipt);
    check([receipt.pid,receipt.invocation,receipt.grant,receipt.input],[child.pid,invocation,saved.grant,plan.input],'receipt scope');
    check(Object.keys(receipt.written).sort(),[...formats].sort(),'receipt output set');
    const utc = receipt.generatedAt;
    check(new Date(utc).toISOString(),utc,'report UTC');
    if (utc<grant.grantedAt || utc>closedAt) throw Error('Report time outside invocation');
    const {content,stdout,details} = await derive(utc,receipt);
    function verify(...following) {
      boundary(...following); ledger();
      check(fs.readdirSync(dir).sort(),[...Object.keys(saved).map(k=>k+'.json'),'stderr.log','stdout.log'].sort(),'report ledger entries');
      for (const [stream,v] of Object.entries(captured)) check(file(plan.capturedPipes[stream]),v,'closed '+stream);
      for (const ext of formats) {
        const observed = file(plan.destinations[ext]);
        check(observed,receipt.written[ext],'receipt output '+ext);
        check(observed.sha256,sha(content[ext]),'derived output '+ext);
        check(observed.mode,0o666 & ~process.umask(),'output mode');
        check(present(grant.temporaries[ext]),false,'unused temporary');
      }
      check(fs.readFileSync(plan.capturedPipes.stdout,'utf8'),stdout,'completed stdout');
    }
    verify();
    const complete = save('complete',{invocation,ownerPid:process.pid,writerPid:child.pid,code,signal,closedAt,
      grant:saved.grant,receipt:saved['writer-receipt'],logs:captured,input:plan.input,outputs:receipt.written,...details});
    verify();
    return {checkpoint:{Path:path.join(dir,'complete.json'),SHA256:complete.sha256,InvocationId:invocation,WriterPID:child.pid},verify};
  } catch (error) {
    try {
      ownership(root,plan.ownership);
      check(directory(dir),later.identity,'failure ledger');
      save('failure',{invocation,...state,reason:error.message});
    } catch { /* An external observer must record lost ownership. */ }
    throw error;
  } finally { logs.close(); }
}
module.exports = {runVerifiedReport};
