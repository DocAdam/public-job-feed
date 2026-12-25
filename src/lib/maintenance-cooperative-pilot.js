'use strict';

// Synthetic catalog-only maintenance owner. The claim is never a production lock.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { fromRoot } = require('./files');
const catalog = require('./catalog-cooperative-pilot');
const boardPilot = require('./board-cooperative-pilot');
const parallelOwners = new WeakSet();

const stamp = () => new Date().toISOString();
const read = file => fs.readFileSync(file, 'utf8');
function writeNew(file, value, durableNew) {
  const bytes = JSON.stringify(value) + '\n';
  durableNew(file, bytes); return bytes;
}
function hashes(dir, prefix = '') {
  const out = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name === '.cooperative-pilot.json') continue;
    const rel = path.join(prefix, e.name), file = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, hashes(file, rel));
    else if (e.isFile()) out[rel] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    else throw new Error('Unexpected catalog entry');
  }
  return out;
}
function requested() {
  // A marked root must never fall through into unguarded maintenance.
  return !!process.env.PJF_MAINTENANCE_PILOT_ROOT || process.argv.includes('--pilot-catalog-only') || process.argv.includes('--pilot-collection-only') || process.argv.includes('--pilot-maintenance-complete') || process.argv.includes('--pilot-maintenance-parallel') || catalog.active() || boardPilot.active();
}
async function run(validate) {
  let claimed = false;
  try { return await runOwned(validate, () => { claimed = true; }); }
  catch (error) {
    if (!claimed || error.code === 'CATALOG_RECOVERY_REQUIRED') throw error;
    const recovery = new Error(`RECOVERY_REQUIRED: ${error.message}`, { cause: error });
    recovery.code = 'CATALOG_RECOVERY_REQUIRED'; throw recovery;
  }
}
async function runOwned(validate, markClaimed) {
  const configured = process.env.PJF_MAINTENANCE_PILOT_ROOT;
  if (!configured || !catalog.active()) throw new Error('Explicit maintenance fixture root and valid catalog pilot marker are required');
  const foundation = require('../../prototypes/cooperative-operation-ownership/coordinator');
  const { fixtureRoot, syncDirectory: syncDir, durableNew } = foundation;
  const root = fixtureRoot(configured), actual = fixtureRoot(fromRoot());
  if (root !== actual) throw new Error('Maintenance pilot root must be the isolated project fixture');
  const completeMaintenance = process.argv[2] === '--pilot-maintenance-complete';
  const collection = process.argv[2] === '--pilot-collection-only' || completeMaintenance;
  if (!['--pilot-catalog-only', '--pilot-collection-only', '--pilot-maintenance-complete'].includes(process.argv[2])) throw new Error('Maintenance pilot requires an explicit bounded pilot');
  const boardOptions = collection ? collectionArguments(process.argv.slice(3)) : null;
  if (!collection && process.argv.slice(2).length !== 1) throw new Error('Catalog-only pilot does not permit additional stages');
  if (collection && !boardPilot.active()) throw new Error('Collection fixture marker required');
  if (!collection && boardPilot.active()) throw new Error('Board marker requires the collection pilot');
  if (completeMaintenance && ['FEED_RUN_ID','FEED_REFRESH_TOKEN','FEED_PARENT_LAUNCHER','INDEX_PARENT_RUN_ID','INDEX_CYCLE_NUMBER'].some(name=>process.env[name])) throw new Error('Maintenance fixture cannot inherit a parent production operation');
  const notify = msg => { if (process.connected) process.send(msg); };
  const runId = crypto.randomUUID(), invocation = crypto.randomUUID(), token = crypto.randomUUID();
  const claimPath = path.join(root, 'operation.lock');
  const fd = fs.openSync(claimPath, 'wx', 0o600);
  markClaimed();
  // Any failure after exclusive creation leaves the claim for manual review.
  const claim = JSON.stringify({ pid: process.pid, token, startedAt: stamp(), operation: 'maintenance', runId }) + '\n';
  fs.writeFileSync(fd, claim); fs.fsyncSync(fd); syncDir(root);
  const stat = fs.fstatSync(fd), evidence = path.join(root, 'operation-' + runId);
  fs.mkdirSync(evidence, { mode: 0o700 }); syncDir(root);
  let maintenanceRecord;
  if (completeMaintenance) {
    boardPilot.bindOwner(fd, claim, runId);
    const records = require('../scripts/record-index-run');
    maintenanceRecord = await records.startIndexRun('INDEX_MAINTENANCE', fromRoot('src/scripts/refresh-job-index.js'), process.argv.slice(2), { id:runId, origin:'fixture_pilot' });
    Object.assign(maintenanceRecord,{DryRun:false,CatalogStatus:'',AddedBoardCount:0,Steps:[],ScopeResults:[]});
    try { maintenanceRecord.QueueBefore = await records.readQueue(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; maintenanceRecord.QueueBefore = null; }
    await records.saveIndexRun(maintenanceRecord);
  }
  const delegationPath = path.join(evidence, 'delegation-' + invocation + '.json');
  const delegation = writeNew(delegationPath, { ParentRunId: runId, InvocationId: invocation, ParentInvocationId: null, Scope: 'catalog', StartedAt: stamp() }, durableNew);
  const receiptPath = path.join(root, 'data/jobs/reports/index-runs', runId, `catalog-${invocation}.json`);
  const catalogStarted = process.hrtime.bigint();
  const child = fork(path.join(root, 'src/scripts/refresh-catalogs.js'), ['--force', 'true'], {
    cwd: root, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, PJF_CATALOG_PARENT: runId, PJF_CATALOG_INVOCATION: invocation, PJF_CATALOG_COOPERATIVE: '1' },
  });
  notify({ type: 'claimed', runId, invocation, token, childPid: child.pid, evidence, receiptPath });
  let registered = false, acknowledged = false, fault = null, startPath, start;
  let interrupted = null;
  const onSignal = signal => { interrupted = signal; fault ||= `Owner interrupted by ${signal}`; };
  const onInt = () => onSignal('SIGINT'), onTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
  try {
    const result = await new Promise(resolve => {
      child.on('message', message => {
        try {
          if (message?.type === 'catalog-register') {
            if (registered || message.pid !== child.pid || message.runId !== runId || message.invocation !== invocation || message.scope !== 'catalog') throw new Error('Unauthorized registration');
            startPath = path.join(evidence, 'start-' + invocation + '.json');
            start = writeNew(startPath, { ParentRunId: runId, InvocationId: invocation, WriterPID: child.pid, Scope: 'catalog', StartedAt: stamp() }, durableNew);
            registered = true;
            child.send({ type: 'catalog-grant', runId, invocation, pid: child.pid, ownerPid: process.pid });
            notify({ type: 'registered', childPid: child.pid });
          } else if (message?.type === 'catalog-complete') {
            if (!registered || acknowledged || message.pid !== child.pid) throw new Error('Invalid completion message');
            acknowledged = true;
          } else throw new Error('Unauthorized catalog delegation');
        } catch (error) { fault ||= error.message; }
      });
      child.on('error', error => { fault ||= error.message; });
      child.on('close', (code, signal) => resolve({ code, signal }));
    });
    if (fault || !registered || !acknowledged) throw new Error(fault || 'Catalog registration or completion is missing');
    const catalogStart = read(receiptPath + '.start'), catalogReceipt = read(receiptPath), receipt = JSON.parse(catalogReceipt);
    if (receipt.Outcome !== 'COMPLETED' || !validate(runId, invocation, { PID: child.pid, ExitCode: result.code, Signal: result.signal }, JSON.parse(catalogStart), receipt)) throw new Error('Catalog completion is uncertain');
    const outputHashes = JSON.stringify(hashes(path.join(root, 'data/catalogs')));
    const completionPath = path.join(evidence, 'complete-' + invocation + '.json');
    const completion = writeNew(completionPath, { ParentRunId: runId, InvocationId: invocation, WriterPID: child.pid, Scope: 'catalog', CompletedAt: stamp(), Outcome: 'COMPLETED', Error: null, ReceiptSHA256: crypto.createHash('sha256').update(catalogReceipt).digest('hex'), CatalogSHA256: JSON.parse(outputHashes) }, durableNew);
    notify({ type: 'completed', childPid: child.pid });
    if (maintenanceRecord) {
      maintenanceRecord.Catalog = {ParentRunId:runId,InvocationId:invocation,ReceiptPath:receiptPath,StartReceiptPath:receiptPath+'.start',WriterPID:child.pid,ExitCode:result.code,Signal:result.signal,StartedAt:receipt.StartedAt,CompletedAt:receipt.CompletedAt,Outcome:receipt.Outcome};
      maintenanceRecord.CatalogStatus = 'complete';
      maintenanceRecord.Steps.push({Script:'refresh-catalogs.js',PID:child.pid,ExitCode:result.code,Signal:result.signal,ElapsedSeconds:Math.round(Number(process.hrtime.bigint()-catalogStarted)/1e9)});
    }
    const boardEvidence = [];
    if (collection) {
      boardEvidence.push(await runBoardStage({ root, runId, evidence, claim, durableNew, notify, scope:'due', includePlan:completeMaintenance, boardArgs:boardOptions.due, fault: () => fault }));
      const diffPath = path.join(root,'data/catalogs/crawl/catalog-queue-diff.json');
      const diff = JSON.parse(read(diffPath));
      if (!Number.isSafeInteger(diff.AddedBoardCount) || diff.AddedBoardCount < 0 || !Array.isArray(diff.AddedBoards) || diff.AddedBoardCount !== diff.AddedBoards.length) throw new Error('Catalog delta is inconsistent');
      if (diff.AddedBoardCount > 0) boardEvidence.push(await runBoardStage({ root, runId, evidence, claim, durableNew, notify, scope:'catalog-delta', includePlan:completeMaintenance, boardArgs:[...boardOptions.delta,'--keys-file',diffPath], fault: () => fault }));
      notify({type:'board-completed'});
    }
    const laterEvidence = [];
    if (completeMaintenance) {
      const records = require('../scripts/record-index-run');
      for (const item of boardEvidence) {
        const resultFile = path.join(root,'data/jobs/reports/index-runs',runId,item.report.Scope+'.json');
        boardPilot.assertOwnerWrite();
        await require('./files').writeJsonFile(resultFile,item.report);
        item.scopeCopy = {file:resultFile,bytes:read(resultFile)};
        maintenanceRecord.ScopeResults.push({Scope:item.report.Scope,ResultPath:resultFile});
        maintenanceRecord.Cycles.push(item.report);
        maintenanceRecord.Steps.push({Script:'maintain-board-index.js',PID:item.pid,ExitCode:0,Signal:null,ElapsedSeconds:item.elapsedSeconds});
        if (item.report.AttemptedBoardCount < item.report.SelectedBoardCount) maintenanceRecord.Warnings.push(`${item.report.Scope}: some selected boards were not attempted.`);
      }
      maintenanceRecord.AddedBoardCount = JSON.parse(read(path.join(root,'data/catalogs/crawl/catalog-queue-diff.json'))).AddedBoardCount;
      await records.saveIndexRun(maintenanceRecord);
      for (const scope of ['index','freshness','anomaly']) {
        const stage = await runMaintenanceStage({root,runId,evidence,claim,durableNew,notify,scope,fault:()=>fault});
        laterEvidence.push(stage);
        maintenanceRecord.Steps.push({Script:stage.script,PID:stage.pid,ExitCode:stage.code,Signal:stage.signal,ElapsedSeconds:stage.elapsedSeconds});
        await records.saveIndexRun(maintenanceRecord);
      }
    }
    // Test harness can pause before release to challenge evidence. This channel
    // is not release authority: this same owner still verifies every condition.
    if (process.env.PJF_MAINTENANCE_PILOT_CONTROL === '1') {
      if (!process.connected) throw new Error('Fixture control channel required');
      await new Promise((resolve, reject) => {
        const message = value => { if (value?.type === 'finish') { cleanup(); resolve(); } };
        const disconnect = () => { cleanup(); reject(new Error('Fixture control disconnected')); };
        const signal = () => { cleanup(); reject(new Error('Owner interrupted')); };
        function cleanup() { process.off('message', message); process.off('disconnect', disconnect); process.off('SIGINT', signal); process.off('SIGTERM', signal); }
        process.on('message', message); process.on('disconnect', disconnect); process.on('SIGINT', signal); process.on('SIGTERM', signal);
      });
    }
    if (fault || interrupted) throw new Error(fault || 'Owner interrupted');
    for (let i = 0; i < boardEvidence.length; i++) {
      boardEvidence[i].verify(i === boardEvidence.length - 1);
      if (boardEvidence[i].scopeCopy && read(boardEvidence[i].scopeCopy.file)!==boardEvidence[i].scopeCopy.bytes) throw new Error('Maintenance scope record changed');
    }
    for (const stage of laterEvidence) stage.verify();
    if (read(delegationPath) !== delegation || read(startPath) !== start || read(completionPath) !== completion || read(receiptPath + '.start') !== catalogStart || read(receiptPath) !== catalogReceipt || JSON.stringify(hashes(path.join(root, 'data/catalogs'))) !== outputHashes) throw new Error('Catalog completion evidence changed');
    const current = fs.lstatSync(claimPath);
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || read(claimPath) !== claim) throw new Error('Operation claim changed');
    let finalStatus = null;
    if (completeMaintenance) {
      const records = require('../scripts/record-index-run');
      const status = require('./index-run-status');
      maintenanceRecord.Counts = status.sumAttempts(maintenanceRecord.Cycles.map(cycle=>cycle.Counts));
      maintenanceRecord.QueueAfter = await records.readQueue();
      let reason = status.fetchHealth(maintenanceRecord.Counts)==='ALL_FAILED' ? 'all_failed' :
        maintenanceRecord.QueueAfter.DueBoards===0 ? (maintenanceRecord.QueueAfter.RetryDelayedFailedBoards ? 'retry_deferred' : 'queue_exhausted') :
        !maintenanceRecord.Counts.Total ? 'no_progress' : 'pass_finished';
      const code = reason==='all_failed' ? 1 : 0;
      Object.assign(maintenanceRecord,status.terminalResult(maintenanceRecord,reason,code));
      maintenanceRecord.LockDisposition = 'NOT_OWNED';
      boardPilot.assertOwnerWrite();
      await require('../scripts/refresh-job-index').writeRunReport(maintenanceRecord);
      const uuidRecord = records.recordPath(runId), latestRecord = fromRoot('data/jobs/reports/job-index-maintenance-run.json');
      const savedRecord = read(uuidRecord);
      if (savedRecord!==read(latestRecord) || JSON.parse(savedRecord).Status!==maintenanceRecord.Status) throw new Error('Maintenance status records disagree');
      finalStatus = {uuidRecord,latestRecord,savedRecord,markdown:read(fromRoot('data/jobs/reports/job-index-maintenance-run.md'))};
      for (const stage of laterEvidence) stage.verify();
      if (read(finalStatus.uuidRecord)!==savedRecord || read(finalStatus.latestRecord)!==savedRecord || read(fromRoot('data/jobs/reports/job-index-maintenance-run.md'))!==finalStatus.markdown) throw new Error('Maintenance status changed');
    }
    if (fault || interrupted) throw new Error(fault || 'Owner interrupted during finalization');
    if (completeMaintenance) {
      boardPilot.assertOwnerWrite();
      for (let i=0;i<boardEvidence.length;i++) boardEvidence[i].verify(i===boardEvidence.length-1);
      if (read(delegationPath)!==delegation || read(startPath)!==start || read(completionPath)!==completion || read(receiptPath+'.start')!==catalogStart || read(receiptPath)!==catalogReceipt || JSON.stringify(hashes(path.join(root,'data/catalogs')))!==outputHashes) throw new Error('Catalog completion evidence changed during finalization');
    }
    writeNew(path.join(evidence, 'released.json'), { ParentRunId: runId, WriterPID: process.pid, Outcome: 'COMPLETED', Error: null, CompletedAt: stamp() }, durableNew);
    fs.unlinkSync(claimPath); syncDir(root); fs.closeSync(fd);
    notify({ type: 'released' });
    if (completeMaintenance) {
      console.log(`Maintenance pilot ${maintenanceRecord.Status}: ${maintenanceRecord.ExitReason}.`);
      if (maintenanceRecord.ExitCode) process.exitCode = maintenanceRecord.ExitCode;
      return maintenanceRecord;
    }
    console.log(collection ? 'Catalog and collection pilot completed; later maintenance stages were not run.' : 'Catalog-only maintenance pilot completed; later maintenance stages were not run.');
    return { Status: collection ? 'PILOT_COLLECTION_ONLY' : 'PILOT_CATALOG_ONLY', RunId: runId };
  } catch (error) {
    if (maintenanceRecord) {
      try {
        const status = require('./index-run-status');
        maintenanceRecord.Counts = status.sumAttempts(maintenanceRecord.Cycles.map(cycle=>cycle.Counts));
        try { maintenanceRecord.QueueAfter = await require('../scripts/record-index-run').readQueue(); } catch { maintenanceRecord.QueueAfter = null; }
        maintenanceRecord.Warnings.push(error.message);
        Object.assign(maintenanceRecord,status.terminalResult(maintenanceRecord,'recovery_required',1));
        // The retained fixture claim is separate from the production maintenance lock.
        maintenanceRecord.LockDisposition = 'NOT_OWNED';
        await require('../scripts/refresh-job-index').writeRunReport(maintenanceRecord);
      } catch (recordError) { console.error('Could not write maintenance recovery record:',recordError.message); }
    }
    notify({ type: 'recovery-required', reason: error.message });
    const recovery = new Error(`RECOVERY_REQUIRED: ${error.message}`, { cause: error }); recovery.code = 'CATALOG_RECOVERY_REQUIRED'; throw recovery;
  } finally { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); }
}
function collectionArguments(args) {
  const options = new Map([['--include-known-good','true']]);
  const allowed = new Set(['--include-known-good','--due-limit','--catalog-delta-limit','--budget-minutes','--stale-after-days',
    '--ashby-limit','--greenhouse-limit','--lever-limit','--bamboohr-limit','--workday-limit','--icims-limit']);
  const seen = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!allowed.has(key) || seen.has(key) || !value || value.startsWith('--')) throw new Error('Unsupported collection pilot option');
    seen.add(key); options.set(key, value);
  }
  const due = [...options].filter(([key]) => key !== '--catalog-delta-limit').flatMap(([key,value]) => [key === '--due-limit' ? '--limit-total' : key,value]);
  const delta = [...options].filter(([key]) => !['--due-limit','--stale-after-days','--catalog-delta-limit'].includes(key)).flatMap(([key,value]) => [key,value]);
  delta.push('--limit-total',options.get('--catalog-delta-limit') || '250');
  return {due,delta};
}
// The collection process owns its async provider workers. Every batch is
// delegated before its existing lock is acquired and completes on this channel.
async function runBoardStage({ root, runId, evidence, claim, durableNew, notify, scope, includePlan, boardArgs, fault, prepared, actualArgs }) {
  const invocation = prepared?.invocation || crypto.randomUUID(), expected = new Map(), batches = new Map();
  const record = (name, value) => {
    const file = path.join(evidence, name + '.json');
    const bytes = writeNew(file, value, durableNew); expected.set(file, bytes); return bytes;
  };
  const delegation = prepared ? prepared.bytes : record('delegation-' + invocation, { ParentRunId:runId, InvocationId:invocation, ParentInvocationId:null, Scope:'board', CollectionScope:scope, StartedAt:stamp() });
  if (prepared) {
    const file=path.join(evidence,'delegation-'+invocation+'.json');
    if (read(file)!==delegation) throw new Error('Board delegation changed');
    expected.set(file,delegation);
  }
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const resultPath = actualArgs ? actualArgs[actualArgs.indexOf('--result-path')+1] : path.join(evidence, 'board-result-' + invocation + '.json');
  if (!resultPath || (actualArgs && !actualArgs.includes('--result-path'))) throw new Error('Board result path is required');
  const batchesRoot = path.join(root, 'data/jobs/batches');
  const stageStarted = process.hrtime.bigint();
  const child = fork(path.join(root, 'src/scripts/maintain-board-index.js'), actualArgs || [
    '--dry-run','false','--scope',scope,'--run-id',runId,
    '--result-path',resultPath,...boardArgs,
  ], { cwd:root, stdio:['ignore','ignore','pipe','ipc'], env:{...process.env,
    PJF_BOARD_COOPERATIVE:'1', PJF_BOARD_PARENT:runId, PJF_BOARD_INVOCATION:invocation, PJF_BOARD_PLAN_REPORT:includePlan?'1':'', ...(actualArgs?{}:{PJF_TIMINGS_OFF:'1'}) } });
  notify({type:'board-claimed', runId, invocation, scope, childPid:child.pid, resultPath});
  let registered = false, complete = false, failure = null, current = null;
  let stderr = ''; child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const exit = await new Promise(resolve => {
    child.on('message', msg => {
      try {
        if (failure || fault()) throw new Error('Board operation requires recovery');
        if (msg?.type === 'board-register') {
          if (registered || msg.pid !== child.pid || msg.runId !== runId || msg.invocation !== invocation || msg.scope !== 'board') throw new Error('Unauthorized board registration');
          const started = record('start-' + invocation, { ParentRunId:runId, InvocationId:invocation, WriterPID:child.pid, Scope:'board', StartedAt:stamp() });
          registered = true;
          child.send({type:'board-grant',runId,invocation,pid:child.pid,ownerPid:process.pid,claimSHA256:digest(claim),delegationSHA256:digest(delegation),startSHA256:digest(started),...boardPilot.descendantProof()});
          notify({type:'board-registered',childPid:child.pid});
        } else if (msg?.type === 'batch-register') {
          const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
          const name = typeof msg.dir === 'string' ? path.basename(msg.dir) : '';
          const prefix = ['ashby','greenhouse','lever','bamboohr','workday','icims'].map(ats => `maintain-${scope}-${ats}-${runId}-`).find(value => name.startsWith(value));
          if (!registered || complete || current || msg.pid !== child.pid || msg.runId !== runId || msg.invocation !== invocation || !uuid.test(msg.id || '') || path.dirname(msg.dir || '') !== batchesRoot || !prefix || !uuid.test(name.slice(prefix.length)) || batches.has(msg.id) || [...batches.values()].some(item => item.dir === msg.dir)) throw new Error('Unauthorized batch delegation');
          current = { id:msg.id, dir:msg.dir, done:false };
          batches.set(msg.id,current);
          const batchDelegation = record('delegation-' + msg.id, {ParentRunId:runId,ParentInvocationId:invocation,InvocationId:msg.id,Scope:'batch',BatchDir:msg.dir,StartedAt:stamp()});
          const batchStart = record('start-' + msg.id, {ParentRunId:runId,InvocationId:msg.id,WriterPID:child.pid,Scope:'batch',StartedAt:stamp()});
          child.send({type:'batch-grant',id:msg.id,dir:msg.dir,pid:child.pid,delegationSHA256:digest(batchDelegation),startSHA256:digest(batchStart)});
          notify({type:'batch-registered',id:msg.id,dir:msg.dir,childPid:child.pid});
        } else if (msg?.type === 'batch-complete') {
          if (!current || msg.id !== current.id || msg.pid !== child.pid || msg.dir !== current.dir || current.done) throw new Error('Invalid batch completion');
          current.hashes = JSON.stringify(hashes(current.dir));
          validateBatch(current.dir);
          record('complete-' + current.id, {ParentRunId:runId,InvocationId:current.id,WriterPID:child.pid,Scope:'batch',Outcome:'COMPLETED',CompletedAt:stamp(),SHA256:JSON.parse(current.hashes)});
          current.done = true;
          child.send({type:'batch-ack',id:current.id});
          notify({type:'batch-completed',id:current.id,dir:current.dir});
          current = null;
        } else if (msg?.type === 'board-complete') {
          if (!registered || complete || current || msg.pid !== child.pid) throw new Error('Invalid board completion');
          complete = true;
        } else throw new Error('Unauthorized board delegation');
      } catch (error) {
        failure ||= error.message;
        if (child.connected) child.send({type:'board-deny'}, () => {});
      }
    });
    child.on('error', error => { failure ||= error.message; });
    child.on('close', (code, signal) => resolve({code,signal}));
  });
  if (failure || fault() || !registered || !complete || current || exit.code !== 0 || exit.signal) throw new Error(failure || fault() || `Board completion is uncertain: code=${exit.code} signal=${exit.signal} registered=${registered} complete=${complete} current=${!!current} stderr=${stderr}`);
  const report = JSON.parse(read(resultPath));
  const latestPath = path.join(root,'data/jobs/reports/board-maintenance-results.json');
  const statePath = path.join(root,'data/jobs/state/board-state.json');
  const state = JSON.parse(read(statePath));
  if (report.RunId !== runId || report.Scope !== scope || !['COMPLETE','COMPLETE_WITH_WARNINGS','FAILED'].includes(report.Status) || !Array.isArray(report.Batches) || !Array.isArray(state.Boards) || report.Batches.length !== batches.size || report.Batches.some(row => ![...batches.values()].some(batch => batch.done && path.basename(batch.dir) === row.BatchName))) throw new Error('Board result or state is inconsistent');
  const allLogs = [...batches.values()].flatMap(batch => validateBatch(batch.dir));
  const counts = require('./index-run-status').countAttempts(allLogs);
  if (JSON.stringify(counts) !== JSON.stringify(report.Counts) || report.AttemptedBoardCount !== allLogs.length || report.FetchHealth !== require('./index-run-status').fetchHealth(counts)) throw new Error('Board checkpoint counts differ from batches');
  for (const log of allLogs) {
    const rows = state.Boards.filter(row => String(row.ATS).toLowerCase() === String(log.ATS).toLowerCase() && row.CatalogSlug === log.CatalogSlug);
    if (rows.length !== 1 || rows[0].LastFetchStatus !== log.Status || rows[0].LastAttemptAt !== log.FetchedAt) throw new Error('Board state differs from completed batch');
  }
  const saved = new Map([[resultPath,read(resultPath)],[latestPath,read(latestPath)],[statePath,read(statePath)]]);
  if (saved.get(resultPath) !== saved.get(latestPath)) throw new Error('Collection checkpoints disagree');
  const planFiles = includePlan ? ['board-maintenance-plan.json','board-maintenance-plan.csv','board-maintenance-plan.md'] : [];
  const planHashes = {};
  for (const name of planFiles) { const file=path.join(root,'data/jobs/reports',name), bytes=fs.readFileSync(file); saved.set(file,bytes); planHashes[name]=digest(bytes); }
  if (includePlan) {
    const plan=JSON.parse(saved.get(path.join(root,'data/jobs/reports/board-maintenance-plan.json')));
    if (plan.Scope!==scope || plan.DryRun!==false || plan.SelectedBoardCount!==report.SelectedBoardCount) throw new Error('Board plan differs from collection result');
  }
  record('complete-' + invocation, {ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'board',CollectionScope:scope,Outcome:'COMPLETED',CompletedAt:stamp(),BatchCount:batches.size,StateSHA256:digest(saved.get(statePath)),CheckpointSHA256:digest(saved.get(resultPath)),...(includePlan?{SHA256:planHashes}:{})});
  notify({type:'board-scope-completed',scope,childPid:child.pid});
  return { report, pid:child.pid, elapsedSeconds:Math.round(Number(process.hrtime.bigint()-stageStarted)/1e9), verify(final) {
    for (const [file, bytes] of expected) if (read(file) !== bytes) throw new Error('Board completion evidence changed');
    if (read(resultPath) !== saved.get(resultPath)) throw new Error('Board checkpoint changed');
    if (final) {
      for (const file of [latestPath,statePath]) if (read(file) !== saved.get(file)) throw new Error('Board completion evidence changed');
      for (const name of planFiles) { const file=path.join(root,'data/jobs/reports',name); if (!fs.readFileSync(file).equals(saved.get(file))) throw new Error('Board plan evidence changed'); }
    }
    for (const item of batches.values()) if (!item.done || JSON.stringify(hashes(item.dir)) !== item.hashes) throw new Error('Batch completion evidence changed');
  } };
}
async function runMaintenanceStage({root,runId,evidence,claim,durableNew,notify,scope,fault,inheritTimings,onRegistered,parentInvocation}) {
  const scripts = {index:'index-batches.js',freshness:'report-board-freshness.js',anomaly:'report-ats-anomalies.js'};
  const script=scripts[scope]; if (!script) throw new Error('Unsupported maintenance stage');
  const invocation=crypto.randomUUID(), expected=new Map(), digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
  const record=(name,value)=>{const file=path.join(evidence,name+'.json'),bytes=writeNew(file,value,durableNew);expected.set(file,bytes);return bytes;};
  const delegation=record('delegation-'+invocation,{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:parentInvocation||null,Scope:scope,StartedAt:stamp()});
  const stageStarted=process.hrtime.bigint();
  const child=fork(path.join(root,'src/scripts',script),[],{cwd:root,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,PJF_STAGE_COOPERATIVE:'1',PJF_STAGE_PARENT:runId,PJF_STAGE_INVOCATION:invocation,PJF_STAGE_SCOPE:scope,...(inheritTimings?{}:{PJF_TIMINGS_OFF:'1'})}});
  notify({type:'stage-claimed',scope,runId,invocation,childPid:child.pid});
  let registered=false, completed=null, failure=null, stderr='', indexOutputDigest;
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
  const exit=await new Promise(resolve=>{
    child.on('message',msg=>{
      try {
        if (failure || fault()) throw new Error('Maintenance operation requires recovery');
        if (msg?.type==='stage-register') {
          if (registered || msg.pid!==child.pid || msg.runId!==runId || msg.invocation!==invocation || msg.scope!==scope) throw new Error('Unauthorized maintenance stage registration');
          const started=record('start-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:scope,StartedAt:stamp()});
          registered=true;
          child.send({type:'stage-grant',runId,invocation,scope,pid:child.pid,ownerPid:process.pid,claimSHA256:digest(claim),delegationSHA256:digest(delegation),startSHA256:digest(started),...boardPilot.descendantProof()});
          notify({type:'stage-registered',scope,invocation,childPid:child.pid});
          onRegistered?.();
        } else if (scope==='index' && process.env.PJF_R1A_NESTED==='1' && msg?.IndexOutputDigest) {
          if (!registered || indexOutputDigest || !/^[a-f0-9]{64}$/.test(msg.IndexOutputDigest)) throw new Error('Invalid maintenance index proof');
          indexOutputDigest=msg.IndexOutputDigest;
        } else if (msg?.type==='stage-complete') {
          if (!registered || completed || msg.pid!==child.pid || msg.runId!==runId || msg.invocation!==invocation || msg.scope!==scope || !msg.outputs || typeof msg.outputs!=='object' || Array.isArray(msg.outputs)) throw new Error('Invalid maintenance stage completion');
          completed=msg.outputs;
        } else throw new Error('Unauthorized maintenance stage delegation');
      } catch(error) { failure ||= error.message; if (child.connected) child.send({type:'board-deny'},()=>{}); }
    });
    child.on('error',error=>{failure ||= error.message;});
    child.on('close',(code,signal)=>resolve({code,signal}));
  });
  if (failure || fault() || !registered || !completed || exit.code!==0 || exit.signal) throw new Error(failure || fault() || `Maintenance ${scope} completion is uncertain: code=${exit.code} signal=${exit.signal} stderr=${stderr}`);
  const outputs=boardPilot.stageHashes(scope);
  if (!require('node:util').isDeepStrictEqual(outputs,completed)) throw new Error('Maintenance stage output hashes disagree: '+scope);
  if (scope==='index') await validateIndexOutputs(root);
  else {
    const file=path.join(root,'data/jobs/reports',scope==='freshness'?'board-freshness-report.json':'ats-anomaly-alert.json');
    const report=JSON.parse(read(file));
    if (!report || typeof report.GeneratedAt!=='string' || !Number.isFinite(Date.parse(report.GeneratedAt))) throw new Error('Invalid maintenance report: '+scope);
    if (scope==='freshness') {
      const state=JSON.parse(read(path.join(root,'data/jobs/state/board-state.json')));
      if (report.ConsistencyStatus!=='PASS' || !report.Overall || !Array.isArray(report.ByATS) || report.StateGeneratedAt!==(state.GeneratedAt||null) || require('../scripts/report-board-freshness').validateFreshnessSummary(report.Overall).length) throw new Error('Freshness report consistency is uncertain');
    }
    if (scope==='anomaly') {
      if (!['OK','WARN','HIGH'].includes(report.Status) || !Array.isArray(report.ByATS) || !Array.isArray(report.Alerts) || report.AlertCount!==report.Alerts.length) throw new Error('Invalid anomaly report');
      const expected=report.Alerts.some(row=>row.Severity==='HIGH')?'HIGH':report.Alerts.length?'WARN':'OK';
      const absolute=report.ByATS.some(row=>row.AbsoluteHealth?.Status==='HIGH')?'HIGH':report.ByATS.some(row=>row.AbsoluteHealth?.Status==='WARN')?'WARN':report.ByATS.some(row=>row.AbsoluteHealth?.Status==='INSUFFICIENT_DATA')?'INSUFFICIENT_DATA':'OK';
      if (report.Status!==expected || report.AbsoluteStatus!==absolute) throw new Error('Anomaly report status is inconsistent');
    }
  }
  record('complete-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:scope,CompletedAt:stamp(),Outcome:'COMPLETED',Error:null,ExitCode:exit.code,Signal:exit.signal,SHA256:outputs});
  notify({type:'stage-completed',scope,invocation,childPid:child.pid});
  return {script,pid:child.pid,code:exit.code,signal:exit.signal,elapsedSeconds:Math.round(Number(process.hrtime.bigint()-stageStarted)/1e9),...(indexOutputDigest?{IndexOutputDigest:indexOutputDigest}:{}),verify(){
    for (const [file,bytes] of expected) if (read(file)!==bytes) throw new Error('Maintenance stage receipt changed: '+scope);
    if (!require('node:util').isDeepStrictEqual(boardPilot.stageHashes(scope),outputs)) throw new Error('Maintenance stage outputs changed: '+scope);
  }};
}
async function validateIndexOutputs(root) {
  const util=require('node:util'), index=path.join(root,'data/jobs/index'), batchesRoot=path.join(root,'data/jobs/batches');
  const rows=JSON.parse(read(path.join(index,'batch-index.json')));
  if (!Array.isArray(rows)) throw new Error('Invalid batch index');
  const headers=require('../scripts/index-batches').indexHeaders;
  if (read(path.join(index,'batch-index.csv'))!==require('./csv').rowsToCsv(headers,rows)) throw new Error('Batch index CSV and JSON disagree');
  const dirs=fs.readdirSync(batchesRoot,{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>e.name).sort();
  if (rows.length!==dirs.length || new Set(rows.map(row=>row.BatchName)).size!==rows.length || rows.some(row=>!dirs.includes(row.BatchName) || row.BatchFolder!==path.join(batchesRoot,row.BatchName))) throw new Error('Batch index inventory differs');
  const history=require('./batch-history'), ledger=require('./batch-history-ledger'), latest=new Map(), incoming=new Map(); let accepted=0;
  for (const row of rows) {
    if (row.IndexStatus!=='OK') { if (row.IndexStatus!=='REVIEW' || !row.IndexIssue) throw new Error('Invalid batch index disposition'); continue; }
    accepted++;
    for (const name of ['jobs-batch-summary.json','jobs-batch-fetch-log.json','public-job-feed-batch.json']) {
      const bytes=fs.readFileSync(path.join(row.BatchFolder,name));
      if (crypto.createHash('sha256').update(bytes).digest('hex')!==row.SourceSHA256?.[name]) throw new Error('Batch source digest differs');
    }
    const logs=JSON.parse(read(path.join(row.BatchFolder,'jobs-batch-fetch-log.json')));
    if (!Array.isArray(logs)) throw new Error('Invalid indexed fetch log');
    history.updateLatestLiveFetchByBoard(latest,logs,row.BatchName);
    for (const log of logs) {
      const event=history.toHistoryEvent(log,row.BatchName); if (!event.BoardKey || !event.FetchedAt) continue;
      const month=history.getHistoryMonth(event.FetchedAt); if (!incoming.has(month)) incoming.set(month,new Map());
      ledger.mergeEvent(incoming.get(month),event);
    }
  }
  const dir=path.join(index,'history/fetch-events');
  const names=fs.existsSync(dir) ? fs.readdirSync(dir).filter(name=>name.endsWith('.jsonl.gz')) : [];
  // Even an empty index must not certify a damaged retained ledger.
  for (const name of names) {
    const month=name.slice(0,-9); await ledger.readMonth(path.join(dir,name),month,history.validateHistoryEvent);
  }
  if (!rows.length) {
    const latestFile=path.join(index,'board-latest-fetch.json');
    if (fs.existsSync(latestFile)) {
      const retained=JSON.parse(read(latestFile));
      if (retained.SchemaVersion!==1 || !Array.isArray(retained.Boards)) throw new Error('Invalid retained latest-fetch index');
    }
    return; // Existing empty-index behavior does not rebuild the ledger.
  }
  const state=JSON.parse(read(path.join(index,'board-latest-fetch.json')));
  const expected=Array.from(latest.values(),history.toBoardStateRow).sort((a,b)=>a.BoardKey.localeCompare(b.BoardKey));
  if (state.SchemaVersion!==1 || state.SourceBatchCount!==accepted || state.BoardCount!==expected.length || !util.isDeepStrictEqual(state.Boards,expected)) throw new Error('Latest-fetch index differs from batch evidence');
  for (const [month,events] of incoming) {
    if (!names.includes(month+'.jsonl.gz')) throw new Error('Monthly ledger is missing indexed events');
    const saved=await ledger.readMonth(path.join(dir,month+'.jsonl.gz'),month,history.validateHistoryEvent);
    for (const [id,event] of events) if (!util.isDeepStrictEqual(saved.get(id),event)) throw new Error('Monthly ledger event differs');
  }
}
function validateBatch(dir) {
  const names = fs.readdirSync(dir).filter(name => /^batch-run-.*\.json$/.test(name));
  if (names.length !== 1 || JSON.parse(read(path.join(dir,names[0]))).status !== 'complete') throw new Error('Batch marker is incomplete');
  const required = ['jobs-batch-fetch-log.csv','jobs-batch-fetch-log.json','public-job-feed-batch.json','ingestion-evidence-v1.json',
    'jobs-batch-summary.csv','jobs-batch-summary.json','jobs-batch-title-bucket-summary.csv','jobs-batch-title-bucket-summary.json',
    'jobs-batch-remote-summary.csv','jobs-batch-remote-summary.json','jobs-batch-salary-summary.csv','jobs-batch-salary-summary.json',
    'jobs-batch-quality-summary.csv','jobs-batch-quality-summary.json','jobs-batch-writer-fit-summary.csv','jobs-batch-writer-fit-summary.json',
    'jobs-batch-duplicate-summary.csv','jobs-batch-duplicate-summary.json','jobs-batch-duplicates.csv','jobs-batch-bad-rows.csv'];
  for (const name of required) {
    const file = path.join(dir,name), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Batch artifact is missing or unsafe');
    if (name.endsWith('.json')) JSON.parse(read(file));
  }
  const summary = JSON.parse(read(path.join(dir,'jobs-batch-summary.json')));
  const logs = JSON.parse(read(path.join(dir,'jobs-batch-fetch-log.json')));
  const feed = JSON.parse(read(path.join(dir,'public-job-feed-batch.json')));
  const ingestion = JSON.parse(read(path.join(dir,'ingestion-evidence-v1.json')));
  if (!Array.isArray(logs) || !Array.isArray(feed) || !Array.isArray(ingestion) || summary.BoardsAttempted !== logs.length || summary.JobsFetched !== feed.length || logs.some(row => !row || !['success','empty','failed','skipped'].includes(row.Status))) throw new Error('Batch outputs are inconsistent');
  return logs;
}
// M3 uses the ordinary maintenance control flow. Only its child launching and
// final ownership checks are delegated to this fixture-bound adapter.
async function runParallelFixture(main, validate, acquireLock) {
  await Promise.resolve(); // Let the entry module finish publishing its exports.
  const entry=require('../scripts/refresh-job-index');
  if (main!==entry.main || validate!==entry.validCatalogReceipt || acquireLock!==entry.acquireLock) throw new Error('The maintenance entry point is required');
  if (!process.argv.includes('--pilot-maintenance-parallel')) throw new Error('Explicit parallel maintenance fixture activation is required');
  const configured=process.env.PJF_MAINTENANCE_PILOT_ROOT;
  const foundation=require('../../prototypes/cooperative-operation-ownership/coordinator');
  if (!configured || !catalog.active() || !boardPilot.active()) throw new Error('Both fixture markers and an explicit root are required');
  const root=foundation.fixtureRoot(configured);
  if (root!==foundation.fixtureRoot(fromRoot())) throw new Error('Maintenance fixture root differs from source root');
  const nested=process.env.PJF_R1A_NESTED==='1';
  if (!nested && ['FEED_RUN_ID','FEED_REFRESH_TOKEN','FEED_PARENT_LAUNCHER','INDEX_PARENT_RUN_ID','INDEX_CYCLE_NUMBER'].some(name=>process.env[name])) throw new Error('Production operation identity is not allowed');
  const dryIndex=process.argv.indexOf('--dry-run');
  if (dryIndex<0 || String(process.argv[dryIndex+1]).toLowerCase()!=='false' || ['--run-id','--record-id'].some(name=>process.argv.includes(name))) throw new Error('The fixture requires --dry-run false and owns its run identity');
  process.env.PJF_M3_PARALLEL='1';
  const runId=nested?process.env.PJF_R1A_RUN_ID:crypto.randomUUID(),token=nested?null:crypto.randomUUID(),claimPath=path.join(root,'operation.lock');
  const nestedInvocation=nested?process.env.PJF_R1A_INVOCATION:null;
  let fd,claim,stat;
  const evidence=path.join(root,'operation-'+runId);
  if (nested) {
    if(!process.env.PJF_R1A_REFRESH_RUN_ID || process.env.FEED_RUN_ID!==process.env.PJF_R1A_REFRESH_RUN_ID || process.env.FEED_RUN_ID===runId || !process.env.FEED_REFRESH_TOKEN) throw new Error('Nested refresh identity is incomplete');
    const refreshMarker=path.join(root,'data/jobs/.cooperative-refresh-pilot.json');
    const markerStat=fs.lstatSync(refreshMarker);
    if(!markerStat.isFile() || markerStat.isSymbolicLink() || JSON.parse(read(refreshMarker)).version!==1 || foundation.fixtureRoot(process.env.PJF_R1A_ROOT)!==root) throw new Error('Nested refresh fixture marker is invalid');
    await boardPilot.enterNested(runId,nestedInvocation);
    await require('./feed-refresh-lock').check(root,process.env.FEED_REFRESH_TOKEN);
    claim=read(claimPath);
  } else {
    fd=fs.openSync(claimPath,'wx',0o600);
    claim=JSON.stringify({pid:process.pid,token,startedAt:stamp(),operation:'maintenance',runId})+'\n';
    fs.writeFileSync(fd,claim); fs.fsyncSync(fd); foundation.syncDirectory(root);
    stat=fs.fstatSync(fd);
    fs.mkdirSync(evidence,{mode:0o700}); foundation.syncDirectory(root);
    boardPilot.bindOwner(fd,claim,runId);
  }
  const notify=value=>{if(process.connected)process.send(value);};
  notify({type:nested?'maintenance-joined':'claimed',runId,evidence});
  const expected=new Map(), completed=[], pending=new Set();
  let fault=null, initial, maintenanceLock, finalMarkdown, expectedDelta=null, ownRecord=false;
  const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
  const record=(name,value)=>{const file=path.join(evidence,name+'.json'),bytes=writeNew(file,value,foundation.durableNew);expected.set(file,bytes);return bytes;};
  const prepare=(invocation,scope,extra={})=>{pending.add(invocation);return {invocation,bytes:record('delegation-'+invocation,{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:nestedInvocation,Scope:scope,...extra,StartedAt:stamp()})};};
  const fail=error=>{fault ||= error.message; error.code='CATALOG_RECOVERY_REQUIRED'; return error;};
  const adapter={
    runId,
    recordStarted() {
      boardPilot.assertOwnerWrite();
      const record=JSON.parse(read(path.join(root,'data/jobs/reports/index-runs',runId+'.json')));
      if (record.RunId!==runId || record.PID!==process.pid) throw fail(new Error('Maintenance record identity differs'));
      ownRecord=true;
    },
    prepareInitial(invocation) {
      if (initial) throw fail(new Error('Initial stages were already prepared'));
      initial={catalog:prepare(invocation,'catalog'),board:prepare(crypto.randomUUID(),'board',{CollectionScope:'due'})};
      notify({type:'initial-delegations',catalog:initial.catalog.invocation,board:initial.board.invocation});
    },
    async runCatalog(args,invocation) {
      if (!initial || initial.catalog.invocation!==invocation) throw fail(new Error('Catalog delegation was not prepared'));
      const delegation=initial.catalog, receiptPath=path.join(root,'data/jobs/reports/index-runs',runId,`catalog-${invocation}.json`);
      const startedAt=process.hrtime.bigint();
      const child=fork(path.join(root,'src/scripts/refresh-catalogs.js'),args,{cwd:root,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,PJF_CATALOG_PARENT:runId,PJF_CATALOG_INVOCATION:invocation,PJF_CATALOG_COOPERATIVE:'1'}});
      notify({type:'catalog-claimed',runId,invocation,childPid:child.pid});
      let registered=false,acknowledged=false,startBytes='',failure=null,stderr='';
      child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
      const exit=await new Promise(resolve=>{
        child.on('message',message=>{try {
          if (message?.type==='catalog-register') {
            if (registered || message.pid!==child.pid || message.runId!==runId || message.invocation!==invocation || message.scope!=='catalog') throw new Error('Unauthorized catalog registration');
            startBytes=record('start-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'catalog',StartedAt:stamp()});
            registered=true; child.send({type:'catalog-grant',runId,invocation,pid:child.pid,ownerPid:process.pid,claimSHA256:digest(claim),delegationSHA256:digest(delegation.bytes),startSHA256:digest(startBytes),...boardPilot.descendantProof()});
            notify({type:'catalog-registered',childPid:child.pid});
          } else if(message?.type==='catalog-complete') {
            if (!registered || acknowledged || message.pid!==child.pid) throw new Error('Invalid catalog completion');
            acknowledged=true;
          } else throw new Error('Unauthorized catalog message');
        } catch(error){failure ||= error.message;}});
        child.on('error',error=>{failure ||= error.message;}); child.on('close',(code,signal)=>resolve({code,signal}));
      });
      try {
        const saved=read(receiptPath), start=read(receiptPath+'.start'), receipt=JSON.parse(saved);
        const step={Script:'refresh-catalogs.js',PID:child.pid,ExitCode:exit.code,Signal:exit.signal,ElapsedSeconds:Math.round(Number(process.hrtime.bigint()-startedAt)/1e9)};
        if (failure || !registered || !acknowledged || !validate(runId,invocation,step,JSON.parse(start),receipt)) throw new Error(failure||`Catalog completion is uncertain: ${stderr}`);
        if (receipt.Outcome==='COMPLETED') {
          const diff=JSON.parse(read(path.join(root,'data/catalogs/crawl/catalog-queue-diff.json')));
          if (!Number.isSafeInteger(diff.AddedBoardCount) || diff.AddedBoardCount<0 || !Array.isArray(diff.AddedBoards) || diff.AddedBoardCount!==diff.AddedBoards.length) throw new Error('Catalog delta is inconsistent');
          expectedDelta=diff.AddedBoardCount;
        }
        const outputs=JSON.stringify(hashes(path.join(root,'data/catalogs')));
        record('complete-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'catalog',Outcome:receipt.Outcome,CompletedAt:stamp(),ReceiptSHA256:digest(saved),CatalogSHA256:JSON.parse(outputs)});
        pending.delete(invocation);
        completed.push({scope:'catalog',verify(){if(read(receiptPath)!==saved||read(receiptPath+'.start')!==start||JSON.stringify(hashes(path.join(root,'data/catalogs')))!==outputs)throw new Error('Catalog evidence changed');}});
        notify({type:'catalog-completed',childPid:child.pid});
        if(receipt.Outcome==='FAILED_CLEANLY'){const error=new Error(receipt.Error);error.result=step;error.catalogKnownFailure=true;throw error;}
        return step;
      } catch(error){if(error.catalogKnownFailure)throw error;throw fail(error);}
    },
    async runStage(script,args) {
      try {
        let result,scope,stageId;
        if (script==='maintain-board-index.js') {
          scope=args[args.indexOf('--scope')+1];
          if(scope!=='due' && pending.size) throw new Error('An earlier maintenance writer is still outstanding');
          const prepared=scope==='due' ? initial?.board : prepare(crypto.randomUUID(),'board',{CollectionScope:scope});
          if (!prepared) throw new Error('Due-board delegation was not prepared');
          stageId=prepared.invocation;
          result=await runBoardStage({root,runId,evidence,claim,durableNew:foundation.durableNew,notify,scope,includePlan:true,boardArgs:[],fault:()=>fault,prepared,actualArgs:args});
        } else {
          scope={'index-batches.js':'index','report-board-freshness.js':'freshness','report-ats-anomalies.js':'anomaly'}[script];
          if (!scope) throw new Error('Unsupported protected maintenance stage');
          if(pending.size) throw new Error('An earlier maintenance writer is still outstanding');
          stageId=scope+':'+crypto.randomUUID();pending.add(stageId);
          if(scope==='index' && process.env.PJF_M3_TEST_OUTSTANDING==='1') {
            // Isolated fault injection: a registered report remains active while
            // indexing fails. This branch can never authorize normal release.
            let ready; const registered=new Promise(resolve=>{ready=resolve;});
            const peerId='fixture-outstanding:'+crypto.randomUUID();pending.add(peerId);
            const peer=runMaintenanceStage({root,runId,evidence,claim,durableNew:foundation.durableNew,notify,scope:'freshness',fault:()=>fault,inheritTimings:true,onRegistered:ready}).then(value=>({value}),error=>({error}));
            await Promise.race([registered,peer.then(()=>{throw new Error('Fixture writer ended before registration');})]);
            const primary=runMaintenanceStage({root,runId,evidence,claim,durableNew:foundation.durableNew,notify,scope,fault:()=>fault,inheritTimings:true}).then(value=>({value}),error=>({error:fail(error)}));
            const [a,b]=await Promise.all([primary,peer]);
            throw a.error || b.error || new Error('Synthetic outstanding writer requires review');
          }
          result=await runMaintenanceStage({root,runId,evidence,claim,durableNew:foundation.durableNew,notify,scope,fault:()=>fault,inheritTimings:true,parentInvocation:nestedInvocation});
        }
        pending.delete(stageId); completed.push({scope,...result});
        return {Script:script,PID:result.pid,ExitCode:0,Signal:null,ElapsedSeconds:result.elapsedSeconds,...(result.IndexOutputDigest?{IndexOutputDigest:result.IndexOutputDigest}:{})};
      } catch(error){throw fail(error);}
    },
    rememberLock() {
      const file=path.join(root,'data/jobs/state/maintenance.lock'), s=fs.lstatSync(file), bytes=read(file), owner=JSON.parse(bytes);
      if (!s.isFile() || s.isSymbolicLink() || owner.PID!==process.pid) throw fail(new Error('Maintenance lock identity is inconsistent'));
      maintenanceLock={file,dev:s.dev,ino:s.ino,bytes};
    },
    assertLock() {
      boardPilot.assertOwnerWrite();
      if (!maintenanceLock) throw fail(new Error('Maintenance lock is not held'));
      const s=fs.lstatSync(maintenanceLock.file);
      if (!s.isFile() || s.isSymbolicLink() || s.dev!==maintenanceLock.dev || s.ino!==maintenanceLock.ino || read(maintenanceLock.file)!==maintenanceLock.bytes) throw fail(new Error('Maintenance lock changed'));
    },
    async finalizationBarrier() {
      if (process.env.PJF_M3_FINALIZE_PAUSE!=='1') return;
      if (!process.connected) throw fail(new Error('Fixture control channel required'));
      notify({type:'finalizing'});
      await new Promise((resolve,reject)=>{
        const onMessage=value=>{if(value?.type==='finish'){cleanup();resolve();}};
        const stop=()=>{cleanup();reject(new Error('Fixture finalization interrupted'));};
        function cleanup(){process.off('message',onMessage);process.off('disconnect',stop);process.off('SIGINT',stop);process.off('SIGTERM',stop);}
        process.on('message',onMessage);process.on('disconnect',stop);process.on('SIGINT',stop);process.on('SIGTERM',stop);
      });
    },
    async postLockBarrier() {
      if (process.env.PJF_M3_POST_LOCK_PAUSE!=='1') return;
      if (!process.connected) throw fail(new Error('Fixture control channel required'));
      notify({type:'post-lock-finalizing'});
      await new Promise((resolve,reject)=>{
        const onMessage=value=>{if(value?.type==='finish'){cleanup();resolve();}};
        const stop=()=>{cleanup();reject(new Error('Fixture finalization interrupted'));};
        function cleanup(){process.off('message',onMessage);process.off('disconnect',stop);process.off('SIGINT',stop);process.off('SIGTERM',stop);}
        process.on('message',onMessage);process.on('disconnect',stop);process.on('SIGINT',stop);process.on('SIGTERM',stop);
      });
    },
    captureStatus(report) {
      boardPilot.assertOwnerWrite();
      const dir=path.join(root,'data/jobs/reports'),recordFile=path.join(dir,'index-runs',runId+'.json');
      const saved=read(recordFile);
      if(saved!==read(path.join(dir,'job-index-maintenance-run.json')) || JSON.stringify(JSON.parse(saved))!==JSON.stringify(report)) throw fail(new Error('Maintenance status records disagree'));
      finalMarkdown=read(path.join(dir,'job-index-maintenance-run.md'));
    },
    verifyStatus(report) {
      const dir=path.join(root,'data/jobs/reports'),saved=read(path.join(dir,'index-runs',runId+'.json'));
      if(finalMarkdown===undefined || read(path.join(dir,'job-index-maintenance-run.md'))!==finalMarkdown || saved!==read(path.join(dir,'job-index-maintenance-run.json')) || JSON.stringify(JSON.parse(saved))!==JSON.stringify(report) || report.LockDisposition!=='RELEASED') throw fail(new Error('Final maintenance status is inconsistent'));
    },
    verify() {
      if (fault) throw new Error(fault);
      if (pending.size || !initial || !['catalog','due','index','freshness','anomaly'].every(scope=>completed.some(value=>value.scope===scope))) throw fail(new Error('Required maintenance stage is unresolved'));
      if (expectedDelta>0 && !completed.some(value=>value.scope==='catalog-delta')) throw fail(new Error('Catalog-delta collection is missing'));
      for (const [file,bytes] of expected) if(read(file)!==bytes)throw fail(new Error('Operation evidence changed'));
      const boards=completed.filter(value=>['due','catalog-delta'].includes(value.scope));
      for (const item of completed) item.verify?.(item===boards.at(-1));
      boardPilot.assertOwnerWrite();
    },
    hasFault(){return !!fault;},
    fail,
  };
  parallelOwners.add(adapter);
  try {
    let interrupted=null;
    const onInt=()=>{interrupted='SIGINT';}, onTerm=()=>{interrupted='SIGTERM';};
    process.on('SIGINT',onInt);process.on('SIGTERM',onTerm);
    try {
      const i=process.argv.indexOf('--budget-minutes'), budget=i<0 ? 45 : Number(process.argv[i+1]);
      await acquireLock((Number.isFinite(budget)&&budget>0?budget:45)+15,{checkInterrupted(){if(interrupted)throw new Error('Interrupted while waiting for maintenance lock');}});
      adapter.rememberLock();
      if (interrupted) throw new Error('Interrupted while acquiring maintenance lock');
    } finally {process.off('SIGINT',onInt);process.off('SIGTERM',onTerm);}
    const result=await main({parallelFixture:adapter});
    await adapter.postLockBarrier();
    adapter.verify();
    adapter.verifyStatus(result);
    if (maintenanceLock && fs.existsSync(maintenanceLock.file)) throw new Error('Maintenance lock remains held');
    if (nested) {
      boardPilot.assertOwnerWrite();
      const evidenceFiles=fs.readdirSync(evidence).filter(name=>/^(?:delegation|start|complete)-[a-f0-9-]+\.json$/.test(name)).sort();
      const evidenceHashes={};for(const name of evidenceFiles){const file=path.join(evidence,name),s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink())throw new Error('Unsafe nested evidence');evidenceHashes[name]=digest(fs.readFileSync(file));}
      const receipt={ParentRunId:runId,InvocationId:nestedInvocation,WriterPID:process.pid,Scope:'maintenance',Outcome:'COMPLETED',CompletedAt:stamp(),ExitCode:result.ExitCode,Status:result.Status,RunRecordSHA256:digest(read(path.join(root,'data/jobs/reports/index-runs',runId+'.json'))),Evidence:evidenceHashes};
      const receiptPath=path.join(evidence,'maintenance-result-'+nestedInvocation+'.json');
      writeNew(receiptPath,receipt,foundation.durableNew);
      await new Promise((resolve,reject)=>process.send({type:'maintenance-complete',runId,invocation:nestedInvocation,pid:process.pid,receiptSHA256:digest(read(receiptPath))},error=>error?reject(error):resolve()));
      if(process.connected)process.disconnect();
      return result;
    }
    const current=fs.lstatSync(claimPath);
    if (!current.isFile() || current.dev!==stat.dev || current.ino!==stat.ino || read(claimPath)!==claim) throw new Error('Operation claim changed');
    writeNew(path.join(evidence,'released.json'),{ParentRunId:runId,WriterPID:process.pid,Outcome:'COMPLETED',Error:null,CompletedAt:stamp()},foundation.durableNew);
    fs.unlinkSync(claimPath); foundation.syncDirectory(root); fs.closeSync(fd);
    notify({type:'released'}); return result;
  } catch(error) {
    // The ordinary maintenance lock may already have been released when a
    // final outer-claim check fails. Correct the run record when the live
    // fixture owner can still prove authority, and keep the outer claim.
    try {
      const record=path.join(root,'data/jobs/reports/index-runs',runId+'.json');
      if (ownRecord && fs.existsSync(record)) {
        boardPilot.assertOwnerWrite();
        let report=JSON.parse(read(record));
        report.Warnings.push(error.message);
        report=require('./index-run-status').terminalResult(report,'recovery_required',1);
        report.LockDisposition=maintenanceLock ? (fs.existsSync(maintenanceLock.file)?'RETAINED_RECOVERY_REQUIRED':'RELEASED') : 'NOT_OWNED';
        await require('../scripts/refresh-job-index').writeRunReport(report);
      }
    } catch (recordError) { console.error('Could not write maintenance recovery record:',recordError.message); }
    notify({type:'recovery-required',reason:error.message});
    if(nested && process.connected)process.disconnect();
    const recovery=new Error('RECOVERY_REQUIRED: '+error.message,{cause:error});recovery.code='CATALOG_RECOVERY_REQUIRED';throw recovery;
  } finally { parallelOwners.delete(adapter); }
}
function isParallelFixture(value) { return !!value && parallelOwners.has(value); }
module.exports = { requested, run, runParallelFixture, isParallelFixture };
