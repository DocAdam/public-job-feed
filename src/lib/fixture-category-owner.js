'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {runReportProcess} = require('./fixture-report-process');
const {parseCsvRecords} = require('./csv');
const {analyze} = require('../scripts/report-unknown-title-categories');
const {file,directory,json,present,sha,record,ownership} = require('./fixture-trend-contract');
const {check,extensions,destinations,temporaries} = require('./fixture-category-writer');
const {captureLogs} = require('./fixture-report-channel');

function verifyOutputs(plan,receipt,grant) {
  const bytes = fs.readFileSync(plan.input.path);
  check(sha(bytes),plan.input.identity.sha256,'verified CSV bytes');
  check(new Date(receipt.generatedAt).toISOString(),receipt.generatedAt,'report UTC');
  const rows = parseCsvRecords(bytes.toString('utf8')).rows;
  const {report,csv,markdown} = analyze(rows,receipt.generatedAt);
  const expected = {json:JSON.stringify(report,null,2)+'\n',csv,md:markdown};
  check(Object.keys(receipt.written).sort(),[...extensions].sort(),'receipt outputs');
  for (const ext of extensions) {
    const target = plan.destinations[ext], observed = file(target);
    check(observed,receipt.written[ext],'installed '+ext);
    check(observed.sha256,sha(expected[ext]),'classified '+ext+' from verified input');
    check(observed.mode,0o666 & ~process.umask(),'mode '+ext);
    check(present(grant.temporaries[ext]),false,'remaining temporary '+ext);
  }
  return report;
}

async function runCategory({root,evidence,comparison,trend,latest,cleanupStatus,notify}) {
  trend.verify();
  const invocation = crypto.randomBytes(24).toString('hex'), name = 'category-'+invocation;
  const dir = path.join(evidence,name), reports = path.join(root,'data/jobs/reports');
  const jobs = '01_good_documentation_jobs.csv';
  check(latest.destination,path.join(root,'data/jobs/gsheet-package/latest'),'B latest destination');
  const {type,...identity} = latest.inventory[jobs];
  check(type,'file','B latest CSV type');
  const {type:latestType,...latestDirectory} = latest.inventory[''];
  check(latestType,'directory','B latest package type');
  const plan = {scope:'unknown-title-category',invocation,operation:comparison.binding.operation,ownerPid:process.pid,
    script:path.join(root,'src/scripts/report-unknown-title-categories.js'),trend:trend.checkpoint,
    comparison:comparison.record,bCompletionSHA256:comparison.binding.completionSHA256,cleanupStatus,
    ownership:{claim:comparison.binding.claim,feedLock:comparison.binding.feedLock},
    latestDirectory,input:{path:path.join(latest.destination,jobs),identity},
    reportDirectory:directory(reports),destinations:destinations(reports),receipt:path.join(dir,'writer-receipt.json'),
    capturedPipes:{stdout:path.join(dir,'stdout.log'),stderr:path.join(dir,'stderr.log')}};
  let next;
  function boundary(...later) {
    trend.verify([next,...later].filter(Boolean));
    check(directory(reports),plan.reportDirectory,'reports parent');
    check(directory(latest.destination),plan.latestDirectory,'latest parent');
    check(file(plan.input.path),identity,'B installed input');
    check(file(cleanupStatus.path).sha256,cleanupStatus.sha256,'B cleanup status');
  }
  function fresh() {
    boundary();
    for (const target of Object.values(plan.destinations)) if (present(target)) throw Error('Category destination already exists: '+target);
  }
  fresh();
  fs.mkdirSync(dir,{mode:0o700});
  next = {name,identity:directory(dir)};
  const saved = {};
  function save(name,value) { return saved[name] = record(path.join(dir,name+'.json'),value); }
  function ledger() {
    ownership(root,plan.ownership);
    check(directory(dir),next.identity,'C ledger directory');
    for (const [name,id] of Object.entries(saved)) check(file(path.join(dir,name+'.json')),id,'C ledger '+name);
  }
  save('delegation',plan);
  const logs = captureLogs(dir,check);
  const state = {phase:'category-register'};
  try {
    const {child,code,signal,closedAt,grant} = await runReportProcess({root,dir,stage:'category',
      envKey:'PJF_CATEGORY_INVOCATION',plan,saved,save,state,logs,ledger,boundary,fresh,check,notify,
      temporaryPaths:pid=>temporaries(reports,pid,invocation)});
    const captured = logs.seal();
    const receipt = json(plan.receipt);
    check([receipt.invocation,receipt.pid,receipt.grant,receipt.input],[invocation,child.pid,saved.grant,plan.input],'receipt scope');
    if (receipt.generatedAt < grant.grantedAt || receipt.generatedAt > closedAt) throw Error('Category report time outside invocation');
    function verify(...later) {
      boundary(...later); ledger();
      const entries = [...Object.keys(saved).map(n=>n+'.json'),'stdout.log','stderr.log'].sort();
      check(fs.readdirSync(dir).sort(),entries,'C ledger entry set');
      for (const [stream,id] of Object.entries(captured)) check(file(plan.capturedPipes[stream]),id,stream);
      return verifyOutputs(plan,receipt,grant);
    }
    const report = verify();
    const line = `Unknown title-category analysis: ${report.UnknownRows}/${report.InputRows} (${report.UnknownPercent}%).`;
    check(fs.readFileSync(plan.capturedPipes.stdout,'utf8').trimEnd(),line,'completed stdout');
    const completedAt = new Date().toISOString();
    const status=save('cleanup-status',{invocation,completedAt,line:'Completed: '+completedAt.slice(0,16).replace('T',' ')+' UTC',
      sealedCleanup:cleanupStatus,trend:trend.checkpoint,categoryReceipt:saved['writer-receipt']});
    verify();
    const complete=save('complete',{invocation,ownerPid:process.pid,writerPid:child.pid,code,signal,closedAt,trend:trend.checkpoint,
      grant:saved.grant,receipt:saved['writer-receipt'],logs:captured,status,input:plan.input,inputRows:report.InputRows,
      unknownRows:report.UnknownRows,reviewBuckets:report.ReviewBuckets,outputs:receipt.written});
    verify();
    return {checkpoint:{Path:path.join(dir,'complete.json'),SHA256:complete.sha256,InvocationId:invocation,WriterPID:child.pid},verify};
  } catch (error) {
    try {
      ownership(root,plan.ownership); check(directory(dir),next.identity,'failure ledger');
      save('failure',{invocation,...state,reason:error.message});
    } catch { /* A replaced claim or ledger leaves the external observation as evidence. */ }
    throw error;
  } finally { logs.close(); }
}
module.exports = {runCategory};
