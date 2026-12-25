'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {fork} = require('node:child_process');
const {parseCsvRecords} = require('./csv');
const {names,sha,present,json,match,record,ownership,paths,otherInputs,pair,treeInventory,file,directory,inventory} = require('./fixture-trend-contract');

function verifyReport(root,binding,locations,receipt) {
  match(receipt.selection,pair(binding),'writer selection');
  match(directory(locations.trends),receipt.trendsIdentity,'trend root after exit');
  const trees = locations.trees.map(tree => treeInventory(tree,root));
  match(receipt.written,Object.fromEntries(locations.trees.map((tree,i) => [tree,trees[i]])),'outputs after writer exit');
  for (const name of ['',...names]) {
    const [a,b] = trees.map(tree => tree[name]);
    match(a.mode,(name ? 0o666 : 0o777) & ~process.umask(),'mode '+name);
    match(a.mode,b.mode,'latest mode '+name);
    match(a.sha256,b.sha256,'latest content '+name);
    if (a.device === b.device && a.inode === b.inode) throw Error('Aliased trend output: '+name);
  }
  const manifest = json(path.join(locations.trees[0],'trend-manifest.json'));
  const {previous,current} = binding, ids = [previous.id,current.id];
  match(manifest.SnapshotIds,ids,'manifest snapshot IDs');
  match(manifest.TrendSnapshotsIncluded,ids,'weekly selection');
  const labels = [previous,current].map(s => s.recordedUTC.slice(0,16).replace('T',' ')+' UTC');
  match([manifest.PreviousSnapshotDisplay,manifest.CurrentSnapshotDisplay],labels,'manifest recorded times');
  match(manifest.TrendSnapshotsIncludedDisplay,labels,'weekly recorded times');
  match(manifest.TrendRangeEnd,current.recordedUTC,'weekly end UTC');
  match([manifest.PreviousSnapshot,manifest.CurrentSnapshot],ids,'manifest pair');
  match([manifest.SnapshotCount,manifest.TrendRangeMode,manifest.SkippedPackageDispositions],[2,'weekly',[]],'discovery');
  match([manifest.PreviousSnapshotPath,manifest.CurrentSnapshotPath],[previous.path,current.path],'manifest package paths');
  const jobs = '01_good_documentation_jobs.csv', coverage = '02_company_coverage.csv';
  match(manifest.Inputs,{CurrentGoodDocumentationJobsCsv:path.join(current.path,jobs),
    PreviousGoodDocumentationJobsCsv:path.join(previous.path,jobs),
    CurrentCompanyCoverageCsv:current.inventory[coverage] ? path.join(current.path,coverage) : ''},'manifest inputs');
  match(Object.values(manifest.Outputs).sort(),names,'manifest outputs');
  const rows = p => parseCsvRecords(fs.readFileSync(p,'utf8')).rows.length;
  match([manifest.Counts.PreviousJobs,manifest.Counts.CurrentJobs],
    [rows(path.join(previous.path,jobs)),rows(path.join(current.path,jobs))],'job counts');
  const csvCounts = {NewJobs:'new-jobs',RemovedJobs:'removed-jobs',ContinuingJobs:'continuing-jobs',
    WeeklyFirstSeenJobs:'weekly-new-jobs',WeeklyDroppedJobs:'weekly-dropped-jobs',WeeklyPersistentJobs:'weekly-persistent-jobs',
    WeeklyNewCompanies:'weekly-new-companies',WeeklyCompanyMovementRows:'weekly-company-movement',
    WeeklyTitleCategoryRows:'weekly-title-category-movement',MarketHistoryRows:'market-history',JobLifecycleRows:'job-lifecycle',
    Outliers:'outliers',NewCompanies:'new-companies',CompanyMovers:'company-movers',RepeatHiringCompanies:'repeat-hiring-companies'};
  for (const [key,name] of Object.entries(csvCounts)) match(manifest.Counts[key],rows(path.join(locations.trees[0],name+'.csv')),key);
  return manifest.Counts;
}

async function runTrend({root,evidence,comparison,notify}) {
  comparison.verify();
  const {binding} = comparison;
  const invocation = crypto.randomBytes(24).toString('hex'), dir = path.join(evidence,'trend-'+invocation);
  const locations = paths(root,binding);
  // Keep C registration outside the sealed B delegation ledger. Pin every B
  // evidence entry, including logs in subdirectories, across the new writer.
  function sealedEvidence(next = []) {
    // Each later live writer supplies its own pinned sibling directory.
    for (const ledger of next) match(directory(path.join(evidence,ledger.name)),ledger.identity,'continuation ledger');
    return Object.fromEntries(fs.readdirSync(evidence).filter(n => n !== path.basename(dir) && !next.some(ledger => ledger.name === n)).sort()
      .map(n => [n,inventory(path.join(evidence,n),root)]));
  }
  const sealed = sealedEvidence();
  const plan = {scope:'trend-report',operation:binding.operation,transaction:binding.transaction,invocation,
    ownerPid:process.pid,script:path.join(root,'src/scripts/report-job-trends.js'),binding:comparison.record,
    writerReceipt:path.join(dir,'writer-receipt.json'),locations,names,inputs:otherInputs(root,binding),jobsIdentity:directory(locations.jobs),
    trendsIdentity:present(locations.trends) ? directory(locations.trends) : null,sealedSHA256:sha(JSON.stringify(sealed))};
  function verifyInputs(next) {
    comparison.verify();
    match(sealedEvidence(next),sealed,'sealed B and comparison evidence');
    match(otherInputs(root,binding),plan.inputs,'report inputs');
    match(directory(locations.jobs),plan.jobsIdentity,'output parent');
  }
  function fresh() {
    verifyInputs();
    match(present(locations.trends) ? directory(locations.trends) : null,plan.trendsIdentity,'initial trends directory');
    for (const tree of locations.trees) if (present(tree)) throw Error('Trend destination already exists: '+tree);
  }
  fresh();
  fs.mkdirSync(dir,{mode:0o700});
  const origin = directory(dir);
  const saved = {};
  function save(name,value) { saved[name] = record(path.join(dir,name+'.json'),value); return saved[name]; }
  function verifyLedger() {
    ownership(root,binding);
    match(directory(dir),origin,'invocation directory');
    for (const [name,expected] of Object.entries(saved)) match(file(path.join(dir,name+'.json')),expected,name);
  }
  save('delegation',plan);
  const logs = require('./fixture-report-channel').captureLogs(dir);
  let child, phase = 'trend-register', fault, code, signal;
  function abort(error) { fault ||= error; child?.kill('SIGKILL'); }
  try {
    fresh();
    child = fork(plan.script,[],{cwd:root,env:{...process.env,PJF_TIMINGS_OFF:'1',PJF_TREND_INVOCATION:invocation},
      stdio:['ignore','pipe','pipe','ipc']});
    logs.attach(child,abort);
    child.on('error',abort);
    child.on('message',msg => {
      try {
        if (fault) return;
        match([msg.type,msg.invocation,msg.pid],[phase,invocation,child.pid],'writer message');
        verifyLedger();
        let ack = {};
        if (phase === 'trend-register') {
          fresh();
          const registration = save('registered',{invocation,pid:child.pid,script:plan.script,delegation:saved.delegation});
          const grant = save('grant',{plan,invocation,pid:child.pid,ownerPid:process.pid,registration,delegation:saved.delegation});
          notify({type:'trend-granted',dir,invocation,pid:child.pid});
          verifyLedger(); fresh();
          ack = {grant};
          phase = 'trend-lease-held';
        } else if (phase === 'trend-lease-held') {
          match(file(locations.lease),msg.held,'actual history lease');
          match(json(locations.lease).pid,child.pid,'actual lease PID');
          save('lease-held',{invocation,pid:child.pid,path:locations.lease,identity:msg.held});
          notify({type:'trend-lease-active',dir,pid:child.pid});
          phase = 'trend-lease-released';
        } else if (phase === 'trend-lease-released') {
          match(present(locations.lease),false,'lease absence');
          fresh();
          match(msg.selection,pair(binding),'selected comparison');
          save('lease-released',{invocation,pid:child.pid,held:saved['lease-held'],selection:msg.selection});
          phase = 'trend-receipt';
        } else if (phase === 'trend-receipt') {
          match(file(path.join(dir,'writer-receipt.json')),msg.receipt,'writer receipt');
          saved['writer-receipt'] = msg.receipt;
          phase = 'exit';
        } else throw Error('Unexpected trend message after receipt');
        child.send({type:msg.type+'-ack',invocation,...ack},error => { if (error) abort(error); });
      } catch (error) { abort(error); }
    });
    [code,signal] = await new Promise(resolve => child.once('close',(...args) => resolve(args)));
    notify({type:'trend-writer-closed',dir,invocation,pid:child.pid,code,signal});
    if (fault) throw fault;
    match([phase,code,signal],['exit',0,null],'writer exit and receipt');
    verifyInputs(); verifyLedger();
    const receipt = json(path.join(dir,'writer-receipt.json'));
    match([receipt.invocation,receipt.pid,receipt.grant],[invocation,child.pid,saved.grant],'receipt scope');
    const completedLogs = logs.seal();
    function verifyCompletionBoundary(next) {
      verifyInputs(next); verifyLedger();
      match(fs.readdirSync(dir).sort(),[...Object.keys(saved).map(n => n+'.json'),'stdout.log','stderr.log'].sort(),'trend ledger file set');
      for (const [name,expected] of Object.entries(completedLogs)) match(file(path.join(dir,name+'.log')),expected,name);
      return verifyReport(root,binding,locations,receipt);
    }
    const counts = verifyCompletionBoundary();
    const lines = fs.readFileSync(path.join(dir,'stdout.log'),'utf8').trimEnd().split('\n');
    for (const line of ['Job trend report complete.','Current snapshot: '+binding.current.id,
      'Previous snapshot: '+binding.previous.id,'Current jobs: '+counts.CurrentJobs,'Latest trend folder: '+locations.trees[1]]) {
      if (!lines.includes(line)) throw Error('Incomplete trend stdout: '+line);
    }
    const complete = save('complete',{invocation,writerPid:child.pid,exitCode:code,signal,logs:completedLogs,counts,
      comparison:comparison.record,grant:saved.grant,writerReceipt:saved['writer-receipt'],releasedLease:saved['lease-released']});
    verifyCompletionBoundary();
    return {checkpoint:{Path:path.join(dir,'complete.json'),SHA256:complete.sha256,InvocationId:invocation,WriterPID:child.pid}, verify:verifyCompletionBoundary};
  } catch (error) {
    // An interrupted discovery can leave the writer's history lock. Observe it
    // in place. An exited child or a durable grant cannot authorize removal.
    try {
      ownership(root,binding); match(directory(dir),origin,'failure evidence directory');
      save('failure',{invocation,pid:child?.pid,phase,code,signal,reason:error.message,
        lease:present(locations.lease) ? file(locations.lease) : null});
    } catch { /* Ownership or evidence may already have changed. */ }
    throw error;
  } finally { logs.close(); }
}
module.exports = {runTrend};
