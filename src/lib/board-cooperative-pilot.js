'use strict';

// Fixture-only participation in the M1 operation claim. The in-memory grants
// are tied to this owner's direct IPC channel, not to a copied token.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fromRoot } = require('./files');
const marker = fromRoot('data/jobs/.cooperative-board-pilot.json');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
let grant, batch, stageGrant, ownerGrant, nestedGrant, releaseBatch, releaseStage, releaseChild, cleanupBuilder, cleanupUrl, cleanupLatest;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function active() {
  try {
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe board pilot marker');
    const value = JSON.parse(fs.readFileSync(marker, 'utf8'));
    const root = fs.realpathSync(fromRoot());
    if (value.version !== 1 || path.dirname(root) !== fs.realpathSync(os.tmpdir()) || !path.basename(root).startsWith('pjf-coop-prototype-')) throw new Error('Board pilot requires an isolated fixture');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' && !process.env.PJF_BOARD_COOPERATIVE && !process.env.PJF_STAGE_COOPERATIVE && !process.env.PJF_M3_PARALLEL && !process.env.PJF_R1A_NESTED) return false;
    throw new Error('Board pilot marker is missing or invalid', { cause: error });
  }
}
function assertBoardWrite() {
  if (!active()) return;
  if (!grant || grant.pid !== process.pid || !process.connected || process.ppid !== grant.ownerPid) throw new Error('Board cooperative registration required');
  const claimBytes = fs.readFileSync(fromRoot('operation.lock'));
  const dir = fromRoot('operation-' + grant.runId);
  const delegationBytes = fs.readFileSync(path.join(dir, 'delegation-' + grant.invocation + '.json'));
  const startBytes = fs.readFileSync(path.join(dir, 'start-' + grant.invocation + '.json'));
  const claim = JSON.parse(claimBytes), delegation = JSON.parse(delegationBytes), start = JSON.parse(startBytes);
  if (digest(claimBytes) !== grant.claimSHA256 || digest(delegationBytes) !== grant.delegationSHA256 || digest(startBytes) !== grant.startSHA256 || claim.runId !== grant.runId || claim.pid !== (grant.rootOwnerPid || grant.ownerPid) || claim.operation !== (grant.rootOperation || 'maintenance') ||
      delegation.ParentRunId !== grant.runId || delegation.InvocationId !== grant.invocation || delegation.Scope !== 'board' ||
      start.ParentRunId !== grant.runId || start.InvocationId !== grant.invocation || start.WriterPID !== process.pid || start.Scope !== 'board') throw new Error('Board cooperative registration is inconsistent');
  if (claim.operation === 'refresh') assertNestedEvidence(grant, grant.ownerPid);
}
function assertBatchWrite(batchDir) {
  if (!active()) return;
  assertBoardWrite();
  if (!batch || (batchDir && path.resolve(batchDir) !== batch.dir)) throw new Error('Batch cooperative registration required');
  const dir = fromRoot('operation-' + grant.runId);
  const delegationBytes = fs.readFileSync(path.join(dir, 'delegation-' + batch.id + '.json'));
  const startBytes = fs.readFileSync(path.join(dir, 'start-' + batch.id + '.json'));
  const delegation = JSON.parse(delegationBytes), start = JSON.parse(startBytes);
  if (digest(delegationBytes) !== batch.delegationSHA256 || digest(startBytes) !== batch.startSHA256 || delegation.ParentRunId !== grant.runId || delegation.ParentInvocationId !== grant.invocation || delegation.InvocationId !== batch.id || delegation.Scope !== 'batch' || delegation.BatchDir !== batch.dir || start.WriterPID !== process.pid || start.InvocationId !== batch.id || start.Scope !== 'batch') throw new Error('Batch cooperative registration is inconsistent');
}
function request(message, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Board registration timed out')); }, 5000);
    const onDisconnect = () => { cleanup(); reject(new Error('Board owner disconnected')); };
    const onMessage = value => {
      if (value?.type === 'board-deny') { cleanup(); reject(new Error('Board owner denied delegation')); }
      else if (value?.type === type && (!message.id || value.id === message.id)) { cleanup(); resolve(value); }
    };
    function cleanup() { clearTimeout(timer); process.off('disconnect', onDisconnect); process.off('message', onMessage); }
    process.on('disconnect', onDisconnect); process.on('message', onMessage);
    process.send(message, error => { if (error) { cleanup(); reject(error); } });
  });
}
async function enter() {
  if (!active()) return false;
  const runId = process.env.PJF_BOARD_PARENT, invocation = process.env.PJF_BOARD_INVOCATION;
  if (process.env.PJF_BOARD_COOPERATIVE !== '1' || !process.connected || !uuid.test(runId || '') || !uuid.test(invocation || '')) throw new Error('Board cooperative registration required');
  const value = await request({ type:'board-register', runId, invocation, pid:process.pid, scope:'board' }, 'board-grant');
  if (value.runId !== runId || value.invocation !== invocation || value.pid !== process.pid || value.ownerPid !== process.ppid) throw new Error('Board delegation does not match this process');
  grant = value; assertBoardWrite(); return true;
}
async function enterBatch(dir) {
  if (!active()) return false;
  assertBoardWrite();
  if (batch) throw new Error('A board batch is already active');
  const resolved = path.resolve(dir), id = require('node:crypto').randomUUID();
  const value = await request({ type:'batch-register', runId:grant.runId, invocation:grant.invocation, id, pid:process.pid, dir:resolved }, 'batch-grant');
  if (value.id !== id || value.dir !== resolved || value.pid !== process.pid) throw new Error('Batch grant does not match this writer');
  batch = { id, dir:resolved, delegationSHA256:value.delegationSHA256, startSHA256:value.startSHA256 }; assertBatchWrite(resolved); return true;
}
async function finishBatch(dir) {
  if (!active()) return;
  assertBatchWrite(dir);
  const value = await request({ type:'batch-complete', id:batch.id, pid:process.pid, dir:batch.dir }, 'batch-ack');
  if (value.id !== batch.id) throw new Error('Batch completion acknowledgement is inconsistent');
  batch = undefined;
}
// Index and report writers use the same direct-child claim and IPC contract.
function assertStageWrite(scope) {
  if (!active()) return;
  if (!stageGrant || stageGrant.scope !== scope || stageGrant.pid !== process.pid || !process.connected || process.ppid !== stageGrant.ownerPid) throw new Error('Maintenance stage registration required: ' + scope);
  const dir = fromRoot('operation-' + stageGrant.runId);
  const claim = fs.readFileSync(fromRoot('operation.lock'));
  const delegation = fs.readFileSync(path.join(dir,'delegation-' + stageGrant.invocation + '.json'));
  const start = fs.readFileSync(path.join(dir,'start-' + stageGrant.invocation + '.json'));
  const c=JSON.parse(claim), d=JSON.parse(delegation), s=JSON.parse(start);
  if (digest(claim)!==stageGrant.claimSHA256 || digest(delegation)!==stageGrant.delegationSHA256 || digest(start)!==stageGrant.startSHA256 ||
      c.runId!==stageGrant.runId || c.pid!==(stageGrant.rootOwnerPid || stageGrant.ownerPid) || c.operation!==(stageGrant.rootOperation || 'maintenance') ||
      d.ParentRunId!==stageGrant.runId || d.InvocationId!==stageGrant.invocation || d.Scope!==scope ||
      s.ParentRunId!==stageGrant.runId || s.InvocationId!==stageGrant.invocation || s.WriterPID!==process.pid || s.Scope!==scope) throw new Error('Maintenance stage registration is inconsistent');
  if(scope==='package' || scope==='cleanup-first') {
    const stat=fs.lstatSync(fromRoot('operation.lock'));
    if(!stat.isFile() || stat.isSymbolicLink() || stat.dev!==stageGrant.claimDev || stat.ino!==stageGrant.claimIno)throw new Error('Package owner incarnation changed');
  }
  if (scope==='release' || scope==='job-finder' || scope==='package' || scope==='cleanup-first') {
    if (c.operation!=='refresh' || c.pid!==stageGrant.ownerPid || d.ParentInvocationId!==null) throw new Error('Release stage ancestry is inconsistent');
  } else if (c.operation==='refresh') assertNestedEvidence(stageGrant,stageGrant.ownerPid);
}
async function enterStage(scope) {
  if (!active()) return false;
  const runId=process.env.PJF_STAGE_PARENT, invocation=process.env.PJF_STAGE_INVOCATION;
  if (!['index','freshness','anomaly','release','job-finder','package','cleanup-first'].includes(scope) || process.env.PJF_STAGE_COOPERATIVE!=='1' || process.env.PJF_STAGE_SCOPE!==scope || !process.connected || !uuid.test(runId||'') || !uuid.test(invocation||'')) throw new Error('Maintenance stage registration required: '+scope);
  const received=await request({type:'stage-register',runId,invocation,scope,pid:process.pid},'stage-grant');
  if (received.runId!==runId || received.invocation!==invocation || received.scope!==scope || received.pid!==process.pid || received.ownerPid!==process.ppid) throw new Error('Maintenance stage delegation does not match this process');
  stageGrant=received; assertStageWrite(scope); return true;
}
function assertReleaseBatchWrite(dir) {
  assertStageWrite('release');
  if (!releaseBatch || path.resolve(dir)!==releaseBatch.dir) throw new Error('Release batch registration required');
  const evidence=fromRoot('operation-'+stageGrant.runId);
  const delegation=fs.readFileSync(path.join(evidence,'delegation-'+releaseBatch.id+'.json'));
  const start=fs.readFileSync(path.join(evidence,'start-'+releaseBatch.id+'.json'));
  const d=JSON.parse(delegation),s=JSON.parse(start);
  if (digest(delegation)!==releaseBatch.delegationSHA256 || digest(start)!==releaseBatch.startSHA256 ||
      d.ParentRunId!==stageGrant.runId || d.ParentInvocationId!==stageGrant.invocation || d.InvocationId!==releaseBatch.id ||
      d.Scope!=='release-batch' || d.BatchDir!==releaseBatch.dir || s.ParentRunId!==stageGrant.runId ||
      s.InvocationId!==releaseBatch.id || s.Scope!=='release-batch' || s.WriterPID!==process.pid) throw new Error('Release batch evidence is inconsistent');
}
async function enterReleaseBatch(dir) {
  assertStageWrite('release');
  const resolved=path.resolve(dir),id=crypto.randomUUID();
  if (releaseBatch || resolved!==fromRoot('data/jobs/batches')) throw new Error('Invalid release batch scope');
  const value=await request({type:'release-batch-register',runId:stageGrant.runId,invocation:stageGrant.invocation,id,pid:process.pid,dir:resolved},'release-batch-grant');
  if (value.id!==id || value.dir!==resolved || value.pid!==process.pid) throw new Error('Release batch grant differs');
  releaseBatch={id,dir:resolved,delegationSHA256:value.delegationSHA256,startSHA256:value.startSHA256};
  assertReleaseBatchWrite(resolved);
}
async function finishReleaseBatch(dir) {
  assertReleaseBatchWrite(dir);
  const result=await request({type:'release-batch-complete',runId:stageGrant.runId,invocation:stageGrant.invocation,id:releaseBatch.id,pid:process.pid,dir:releaseBatch.dir},'release-batch-ack');
  if (result.id!==releaseBatch.id) throw new Error('Release batch acknowledgement differs');
  releaseBatch=undefined;
}
function bindReleaseStage(dir) {
  assertReleaseBatchWrite(fromRoot('data/jobs/batches'));
  const absolute=path.resolve(dir),stat=fs.lstatSync(absolute);
  if (releaseStage || path.dirname(absolute)!==fromRoot('data/jobs') || !path.basename(absolute).startsWith('.release-') ||
      !stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(absolute)!==absolute) throw new Error('Invalid release staging directory');
  releaseStage={dir:absolute,dev:stat.dev,ino:stat.ino};
}
function assertReleaseIndexWrite(file) {
  assertReleaseBatchWrite(fromRoot('data/jobs/batches'));
  if (!releaseStage) throw new Error('Release staging directory is not bound');
  const stat=fs.lstatSync(releaseStage.dir),root=path.join(releaseStage.dir,'index'),absolute=path.resolve(file);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev!==releaseStage.dev || stat.ino!==releaseStage.ino ||
      (absolute!==root && !absolute.startsWith(root+path.sep))) throw new Error('Release index destination differs');
  let current=releaseStage.dir;
  for (const component of path.relative(releaseStage.dir,absolute).split(path.sep)) {
    current=path.join(current,component);
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Release index path contains a symlink'); }
    catch (error) { if (error.code==='ENOENT') break; throw error; }
  }
}
function assertIndexWrite(file) {
  if (process.env.PJF_STAGE_SCOPE==='release') return assertReleaseIndexWrite(file);
  return assertStageWrite('index');
}
function assertIndependentReleaseDestination(destination) {
  if (!active()) return;
  let cursor=path.resolve(destination),suffix=[];
  while(!fs.existsSync(cursor)){const parent=path.dirname(cursor);if(parent===cursor)throw new Error('Cannot resolve release destination');suffix.unshift(path.basename(cursor));cursor=parent;}
  const resolved=path.join(fs.realpathSync(cursor),...suffix),jobs=fs.realpathSync(fromRoot('data/jobs'));
  for(const candidate of [path.resolve(destination),resolved]) {
    const relative=path.relative(jobs,candidate).split(path.sep);
    if(relative[0]==='public' || relative[0].startsWith('.release-'))throw new Error('Independent release output is prohibited in the guarded fixture');
  }
}
function assertCleanupBuilderWrite() {
  assertStageWrite('cleanup-first');
  if(!cleanupBuilder || cleanupBuilder.pid!==process.pid)throw new Error('Cleanup builder registration required');
  const evidence=fromRoot('operation-'+stageGrant.runId);
  const delegation=fs.readFileSync(path.join(evidence,'delegation-'+cleanupBuilder.id+'.json'));
  const start=fs.readFileSync(path.join(evidence,'start-'+cleanupBuilder.id+'.json'));
  const d=JSON.parse(delegation),s=JSON.parse(start);
  if(digest(delegation)!==cleanupBuilder.delegationSHA256 || digest(start)!==cleanupBuilder.startSHA256 ||
      d.ParentRunId!==stageGrant.runId || d.ParentInvocationId!==stageGrant.invocation || d.InvocationId!==cleanupBuilder.id ||
      d.Scope!=='cleanup-first-builder' || d.Stage!==cleanupBuilder.stage || d.BindingSHA256!==cleanupBuilder.bindingSHA256 ||
      s.ParentRunId!==stageGrant.runId || s.InvocationId!==cleanupBuilder.id || s.Scope!=='cleanup-first-builder' || s.WriterPID!==process.pid)throw new Error('Cleanup builder evidence differs');
}
async function enterCleanupBuilder(stage,bindingSHA256) {
  assertStageWrite('cleanup-first');
  if(cleanupBuilder)throw new Error('Cleanup builder already registered');
  const id=crypto.randomUUID(),resolved=path.resolve(stage);
  const value=await request({type:'cleanup-builder-register',runId:stageGrant.runId,invocation:stageGrant.invocation,id,pid:process.pid,stage:resolved,bindingSHA256},'cleanup-builder-grant');
  if(value.id!==id || value.pid!==process.pid || value.stage!==resolved || value.bindingSHA256!==bindingSHA256)throw new Error('Cleanup builder grant differs');
  cleanupBuilder={id,pid:process.pid,stage:resolved,bindingSHA256,delegationSHA256:value.delegationSHA256,startSHA256:value.startSHA256};
  assertCleanupBuilderWrite();return id;
}
async function finishCleanupBuilder() {
  assertCleanupBuilderWrite();
  const value=await request({type:'cleanup-builder-complete',runId:stageGrant.runId,invocation:stageGrant.invocation,id:cleanupBuilder.id,pid:process.pid,stage:cleanupBuilder.stage},'cleanup-builder-ack');
  if(value.id!==cleanupBuilder.id)throw new Error('Cleanup builder acknowledgement differs');
}
// A URL grant is a distinct in-process stage of the registered builder. It is
// not a child process and is not implied by the cleanup input binding.
function assertCleanupUrlWrite(directory,{checkInput=false}={}) {
  assertCleanupBuilderWrite();
  if(!cleanupUrl || cleanupUrl.pid!==process.pid || path.resolve(directory)!==cleanupUrl.candidate)throw new Error('URL cleanup registration required');
  const evidence=fromRoot('operation-'+stageGrant.runId);
  const dBytes=fs.readFileSync(path.join(evidence,'delegation-'+cleanupUrl.id+'.json'));
  const sBytes=fs.readFileSync(path.join(evidence,'start-'+cleanupUrl.id+'.json'));
  const first=fs.readFileSync(path.join(evidence,'complete-'+cleanupUrl.first+'.json'));
  const d=JSON.parse(dBytes),s=JSON.parse(sBytes),f=JSON.parse(first);
  const candidateStat=fs.lstatSync(cleanupUrl.candidate);
  if(digest(dBytes)!==cleanupUrl.delegationSHA256 || digest(sBytes)!==cleanupUrl.startSHA256 || digest(first)!==cleanupUrl.firstSHA256 ||
      d.Scope!=='cleanup-url' || d.InvocationId!==cleanupUrl.id || d.ParentRunId!==stageGrant.runId || d.ParentInvocationId!==stageGrant.invocation || d.BindingSHA256!==cleanupBuilder.bindingSHA256 || d.WriterPID!==process.pid ||
      d.ParentBuilderInvocationId!==cleanupBuilder.id || d.Candidate!==cleanupUrl.candidate || d.FirstValidatorInvocationId!==cleanupUrl.first ||
      d.FirstValidatorSHA256!==cleanupUrl.firstSHA256 || s.Scope!=='cleanup-url' || s.InvocationId!==cleanupUrl.id || s.WriterPID!==process.pid ||
      f.Scope!=='cleanup-first-child' || f.Outcome!=='COMPLETED' || f.ExitCode!==0 || f.InvocationId!==cleanupUrl.first || f.ParentRunId!==stageGrant.runId || f.ParentInvocationId!==stageGrant.invocation || f.ParentBuilderInvocationId!==cleanupBuilder.id || !require('node:util').isDeepStrictEqual(f.InputSHA256,d.InputSHA256))throw new Error('URL cleanup evidence differs');
  if(!candidateStat.isDirectory() || candidateStat.isSymbolicLink() || candidateStat.dev!==d.CandidateDevice || candidateStat.ino!==d.CandidateInode)throw new Error('URL cleanup candidate identity changed');
  if(checkInput && !require('node:util').isDeepStrictEqual(packageHashes(process.env.FEED_RUN_ID),d.InputSHA256))throw new Error('URL cleanup input changed');
}
async function enterCleanupUrl(directory) {
  assertCleanupBuilderWrite();
  if(cleanupUrl)throw new Error('URL cleanup already registered');
  const id=crypto.randomUUID(),candidate=path.resolve(directory);
  const value=await request({type:'cleanup-url-register',runId:stageGrant.runId,invocation:stageGrant.invocation,id,pid:process.pid,candidate},'cleanup-url-grant');
  if(value.id!==id || value.pid!==process.pid || value.candidate!==candidate || value.runId!==stageGrant.runId || value.invocation!==stageGrant.invocation || value.builderId!==cleanupBuilder.id)throw new Error('URL cleanup grant differs');
  cleanupUrl={...value};assertCleanupUrlWrite(candidate,{checkInput:true});
}
async function finishCleanupUrl(directory) {
  assertCleanupUrlWrite(directory);
  const value=await request({type:'cleanup-url-complete',runId:stageGrant.runId,invocation:stageGrant.invocation,id:cleanupUrl.id,pid:process.pid,candidate:cleanupUrl.candidate},'cleanup-url-ack');
  if(value.id!==cleanupUrl.id)throw new Error('URL cleanup acknowledgement differs');
  cleanupUrl=undefined;
}
function assertCleanupLatestWrite(destination,{checkInput=false}={}) {
  assertCleanupBuilderWrite();
  if(!cleanupLatest || cleanupLatest.pid!==process.pid || path.resolve(destination)!==cleanupLatest.destination)throw new Error('Latest preparation registration required');
  const evidence=fromRoot('operation-'+stageGrant.runId),dBytes=fs.readFileSync(path.join(evidence,'delegation-'+cleanupLatest.id+'.json')),sBytes=fs.readFileSync(path.join(evidence,'start-'+cleanupLatest.id+'.json')),vBytes=fs.readFileSync(path.join(evidence,'complete-'+cleanupLatest.second+'.json'));
  const d=JSON.parse(dBytes),s=JSON.parse(sBytes),v=JSON.parse(vBytes);
  if(digest(dBytes)!==cleanupLatest.delegationSHA256||digest(sBytes)!==cleanupLatest.startSHA256||digest(vBytes)!==cleanupLatest.secondSHA256||d.Scope!=='cleanup-latest'||d.WriterPID!==process.pid||d.ParentRunId!==stageGrant.runId||d.ParentInvocationId!==stageGrant.invocation||d.ParentBuilderInvocationId!==cleanupBuilder.id||d.InvocationId!==cleanupLatest.id||d.Destination!==cleanupLatest.destination||d.SecondValidatorInvocationId!==cleanupLatest.second||d.SecondValidatorSHA256!==cleanupLatest.secondSHA256||s.Scope!=='cleanup-latest'||s.ParentRunId!==stageGrant.runId||s.InvocationId!==cleanupLatest.id||s.WriterPID!==process.pid||v.ChildScope!=='second-validator'||v.InvocationId!==cleanupLatest.second||v.ParentRunId!==stageGrant.runId||v.ParentInvocationId!==stageGrant.invocation||v.Outcome!=='COMPLETED'||v.ExitCode!==0||v.ParentBuilderInvocationId!==cleanupBuilder.id||!require('node:util').isDeepStrictEqual(v.InputSHA256,d.InputSHA256)||!require('node:util').isDeepStrictEqual(v.CandidateModes,d.CandidateModes))throw new Error('Latest preparation evidence differs');
  const candidate=fs.lstatSync(d.Candidate),source=fs.lstatSync(d.FirehosePath);
  if(path.dirname(d.Candidate)!==cleanupBuilder.stage||destination!==path.join(cleanupBuilder.stage,'latest')||!candidate.isDirectory()||candidate.isSymbolicLink()||candidate.dev!==d.CandidateDevice||candidate.ino!==d.CandidateInode||d.FirehosePath!==fromRoot('data/jobs/public/public-job-feed-latest.csv')||!source.isFile()||source.isSymbolicLink()||digest(fs.readFileSync(d.FirehosePath))!==d.FirehoseSHA256)throw Error('Latest preparation source identity changed');
  if(!d.CandidateModes||typeof d.CandidateModes!=='object'||Array.isArray(d.CandidateModes))throw Error('Latest candidate modes missing');
  const candidatePrefix=path.basename(d.Candidate)+'/';for(const [name,mode] of Object.entries(d.CandidateModes)){if(!name.startsWith(candidatePrefix)||name.slice(candidatePrefix.length).includes('/')||(fs.lstatSync(path.join(cleanupBuilder.stage,name)).mode&0o7777)!==mode)throw Error('Latest candidate mode changed');}
  if(checkInput && (!require('node:util').isDeepStrictEqual(packageHashes(process.env.FEED_RUN_ID),d.InputSHA256)||fs.existsSync(destination)))throw new Error('Latest preparation input or destination changed');
}
async function enterCleanupLatest(destination) {
  assertCleanupBuilderWrite();if(cleanupLatest)throw Error('Latest preparation already registered');
  const id=crypto.randomUUID(),target=path.resolve(destination),v=await request({type:'cleanup-latest-register',runId:stageGrant.runId,invocation:stageGrant.invocation,id,pid:process.pid,destination:target},'cleanup-latest-grant');
  if(v.id!==id||v.pid!==process.pid||v.scope!=='cleanup-latest'||v.runId!==stageGrant.runId||v.invocation!==stageGrant.invocation||v.builderId!==cleanupBuilder.id||v.destination!==target)throw Error('Latest preparation grant differs');
  cleanupLatest={...v};assertCleanupLatestWrite(target,{checkInput:true});
}
async function finishCleanupLatest(destination) {
  assertCleanupLatestWrite(destination);const v=await request({type:'cleanup-latest-complete',runId:stageGrant.runId,invocation:stageGrant.invocation,id:cleanupLatest.id,pid:process.pid,destination:cleanupLatest.destination},'cleanup-latest-ack');
  if(v.id!==cleanupLatest.id)throw Error('Latest preparation acknowledgement differs');cleanupLatest=undefined;
}
async function planReleaseChild(scope, destination) {
  const parentScope=stageGrant?.scope;
  if (!['release','package','cleanup-first'].includes(parentScope)) throw new Error('Release or package stage registration required');
  assertStageWrite(parentScope);
  if(parentScope==='cleanup-first')assertCleanupBuilderWrite();
  if (!['slices','ats-health','crawl-coverage','first-validator','second-validator','third-validator'].includes(scope) || (parentScope==='package' && scope!=='crawl-coverage') || (parentScope==='cleanup-first' && !['first-validator','second-validator','third-validator'].includes(scope)) || (parentScope==='release' && ['first-validator','second-validator','third-validator'].includes(scope))) throw new Error('Unknown release child scope');
  if (scope==='slices') {
    if (!releaseStage || path.resolve(destination)!==path.join(releaseStage.dir,'public')) throw new Error('Invalid release slice destination');
  } else if (path.resolve(destination)!==fromRoot('data/jobs/reports')) throw new Error('Invalid release report destination');
  const id=crypto.randomUUID();
  const value=await request({type:'release-child-plan',runId:stageGrant.runId,invocation:stageGrant.invocation,id,pid:process.pid,scope,destination:path.resolve(destination)},'release-child-planned');
  if(value.id!==id)throw new Error('Release child plan differs');
  return id;
}
async function registerReleaseChild(id,scope,pid) {
  assertStageWrite(stageGrant?.scope);
  return request({type:'release-child-register',runId:stageGrant.runId,invocation:stageGrant.invocation,id,pid,scope},'release-child-grant');
}
async function completeReleaseChild(message) {
  assertStageWrite(stageGrant?.scope);
  return request({...message,type:'release-child-complete',runId:stageGrant.runId,invocation:stageGrant.invocation},'release-child-complete-ack');
}
async function exitReleaseChild(id,pid,code,signal) {
  assertStageWrite(stageGrant?.scope);
  return request({type:'release-child-exit',runId:stageGrant.runId,invocation:stageGrant.invocation,id,pid,code,signal},'release-child-exit-ack');
}
function assertReleaseChildWrite(scope, destination) {
  if (!active()) return;
  if (!releaseChild || releaseChild.pid!==process.pid || releaseChild.ownerPid!==process.ppid || !process.connected) throw new Error('Release child registration required');
  if ((scope && releaseChild.scope!==scope) || (destination && path.resolve(destination)!==releaseChild.destination)) throw new Error('Release child scope differs');
  const evidence=fromRoot('operation-'+releaseChild.runId),claim=fs.readFileSync(fromRoot('operation.lock'));
  const parentDelegation=fs.readFileSync(path.join(evidence,'delegation-'+releaseChild.parentInvocation+'.json'));
  const parentStart=fs.readFileSync(path.join(evidence,'start-'+releaseChild.parentInvocation+'.json'));
  const delegation=fs.readFileSync(path.join(evidence,'delegation-'+releaseChild.id+'.json'));
  const start=fs.readFileSync(path.join(evidence,'start-'+releaseChild.id+'.json'));
  const c=JSON.parse(claim),pd=JSON.parse(parentDelegation),ps=JSON.parse(parentStart),d=JSON.parse(delegation),s=JSON.parse(start);
  if (digest(claim)!==releaseChild.claimSHA256 || c.runId!==releaseChild.runId || c.operation!=='refresh' || c.pid!==releaseChild.rootOwnerPid ||
      digest(parentDelegation)!==releaseChild.parentDelegationSHA256 || digest(parentStart)!==releaseChild.parentStartSHA256 ||
      !['release','package','cleanup-first'].includes(pd.Scope) || (pd.Scope==='package' && releaseChild.scope!=='crawl-coverage') || (pd.Scope==='cleanup-first' && !['first-validator','second-validator','third-validator'].includes(releaseChild.scope)) || pd.InvocationId!==releaseChild.parentInvocation || ps.WriterPID!==releaseChild.ownerPid ||
      digest(delegation)!==releaseChild.delegationSHA256 || digest(start)!==releaseChild.startSHA256 ||
      d.ParentRunId!==releaseChild.runId || d.ParentInvocationId!==releaseChild.parentInvocation || d.InvocationId!==releaseChild.id ||
      d.Scope!==(pd.Scope==='package'?'package-child':pd.Scope==='cleanup-first'?'cleanup-first-child':'release-child') || d.ChildScope!==releaseChild.scope || d.Destination!==releaseChild.destination ||
      s.ParentRunId!==releaseChild.runId || s.InvocationId!==releaseChild.id || s.WriterPID!==process.pid || s.Scope!==d.Scope) throw new Error('Release child evidence differs');
  if(pd.Scope==='package' || pd.Scope==='cleanup-first') {
    const stat=fs.lstatSync(fromRoot('operation.lock'));
    if(!stat.isFile() || stat.isSymbolicLink() || stat.dev!==releaseChild.claimDev || stat.ino!==releaseChild.claimIno)throw new Error('Package owner incarnation changed');
  }
  if(pd.Scope==='cleanup-first') {
    if(!uuid.test(releaseChild.builderInvocation||''))throw new Error('Cleanup validator builder identity missing');
    const bd=fs.readFileSync(path.join(evidence,'delegation-'+releaseChild.builderInvocation+'.json'));
    const bs=fs.readFileSync(path.join(evidence,'start-'+releaseChild.builderInvocation+'.json'));
    const builder=JSON.parse(bd),started=JSON.parse(bs);
    if(digest(bd)!==releaseChild.builderDelegationSHA256 || digest(bs)!==releaseChild.builderStartSHA256 ||
        builder.Scope!=='cleanup-first-builder' || builder.ParentRunId!==releaseChild.runId || builder.ParentInvocationId!==releaseChild.parentInvocation ||
        builder.InvocationId!==releaseChild.builderInvocation || builder.Stage!==path.dirname(releaseChild.candidate||'') || builder.BindingSHA256!==pd.BindingSHA256 ||
        started.ParentRunId!==releaseChild.runId || started.Scope!=='cleanup-first-builder' || started.WriterPID!==releaseChild.ownerPid ||
        started.InvocationId!==releaseChild.builderInvocation || d.ParentBuilderInvocationId!==releaseChild.builderInvocation)throw new Error('Cleanup validator builder evidence differs');
    if(releaseChild.scope==='second-validator') {
      if(!uuid.test(d.UrlInvocationId||''))throw new Error('Second validator URL identity missing');
      const bytes=fs.readFileSync(path.join(evidence,'complete-'+d.UrlInvocationId+'.json')),url=JSON.parse(bytes);
      if(digest(bytes)!==d.UrlReceiptSHA256 || url.Scope!=='cleanup-url' || url.Outcome!=='COMPLETED' || url.InvocationId!==d.UrlInvocationId || url.ParentRunId!==releaseChild.runId || url.ParentBuilderInvocationId!==releaseChild.builderInvocation || url.WriterPID!==releaseChild.ownerPid || JSON.stringify(url.SHA256)!==JSON.stringify(d.InputSHA256))throw new Error('Second validator URL evidence differs');
    }
    if(releaseChild.scope==='third-validator') {
      if(!uuid.test(d.LatestInvocationId||''))throw new Error('Third validator latest identity missing');
      const bytes=fs.readFileSync(path.join(evidence,'complete-'+d.LatestInvocationId+'.json')),latest=JSON.parse(bytes);
      if(digest(bytes)!==d.LatestReceiptSHA256||latest.Scope!=='cleanup-latest'||latest.Outcome!=='COMPLETED'||latest.InvocationId!==d.LatestInvocationId||latest.ParentRunId!==releaseChild.runId||latest.ParentBuilderInvocationId!==releaseChild.builderInvocation||latest.WriterPID!==releaseChild.ownerPid||latest.Destination!==releaseChild.candidate||!require('node:util').isDeepStrictEqual(latest.SHA256,d.InputSHA256))throw new Error('Third validator latest evidence differs');
      const stat=fs.lstatSync(releaseChild.candidate);if(!stat.isDirectory()||stat.isSymbolicLink()||stat.dev!==latest.DestinationDevice||stat.ino!==latest.DestinationInode)throw Error('Third validator latest identity changed');
      if(!latest.Modes||typeof latest.Modes!=='object'||Array.isArray(latest.Modes))throw Error('Third validator latest modes missing');
      for(const [name,mode] of Object.entries(latest.Modes)){if(!/^latest\/(?:[^/]+)?$/.test(name)||(fs.lstatSync(path.join(builder.Stage,name)).mode&0o7777)!==mode)throw Error('Third validator latest mode changed');}
    }
  }
}
async function enterReleaseChild() {
  if (!active()) return false;
  const id=process.env.PJF_RELEASE_CHILD_ID,runId=process.env.PJF_STAGE_PARENT,scope=process.env.PJF_RELEASE_CHILD_SCOPE;
  if (!uuid.test(id||'') || !uuid.test(runId||'') || !['slices','ats-health','crawl-coverage','first-validator','second-validator','third-validator'].includes(scope) || !process.connected) throw new Error('Release child registration required');
  const value=await request({type:'release-child-register',id,runId,pid:process.pid,scope},'release-child-grant');
  if(value.id!==id || value.runId!==runId || value.scope!==scope || value.pid!==process.pid || value.ownerPid!==process.ppid) throw new Error('Release child grant differs');
  releaseChild=value; assertReleaseChildWrite(); return true;
}
function assertFirstValidatorInput(directory) {
  if(!['first-validator','second-validator','third-validator'].includes(releaseChild?.scope))throw new Error('Release child registration required');
  assertReleaseChildWrite(releaseChild.scope,fromRoot('data/jobs/reports'));
  const delegation=JSON.parse(fs.readFileSync(fromRoot('operation-'+releaseChild.runId,'delegation-'+releaseChild.id+'.json'),'utf8'));
  if(!releaseChild.candidate || path.resolve(directory)!==releaseChild.candidate || delegation.Candidate!==releaseChild.candidate)throw new Error('Cleanup validator candidate differs');
  if(!require('node:util').isDeepStrictEqual(packageHashes(process.env.FEED_RUN_ID),delegation.InputSHA256))throw new Error('Cleanup validator input changed');
}
function releaseChildHashes(scope,destination) {
  const result={};
  const add=file=>{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Unsafe release child output');result[path.relative(fromRoot(),file)]=digest(fs.readFileSync(file));};
  const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {const file=path.join(dir,entry.name);if(entry.isDirectory())walk(file);else add(file);}};
  if(scope==='slices') { if(fs.existsSync(destination)) walk(destination); }
  else {
    const names=scope==='ats-health'?['ats-health-summary.csv','ats-health-summary.json','ats-fetch-health.csv','ats-fetch-health.json','ats-public-feed-health.csv','ats-public-feed-health.json','ats-catalog-health.csv','ats-catalog-health.json','ats-scale-recommendations.csv','ats-scale-recommendations.json','ats-health-report.md']:
      scope==='crawl-coverage'?['crawl-coverage-summary.csv','crawl-coverage-summary.json','crawl-coverage-by-ats.csv','crawl-coverage-by-ats.json','company-coverage.csv','company-coverage.json','crawl-remaining.csv','crawl-remaining.json','crawl-attempted.csv','crawl-attempted.json','crawl-coverage-report.md']:
      ['first-validator','second-validator','third-validator'].includes(scope)?['test-gsheet-package-results.json','test-gsheet-package-results.md']:null;
    if(!names)throw new Error('Unknown release child scope');
    for(const name of names){const file=path.join(destination,name);if(fs.existsSync(file))add(file);}
  }
  return result;
}
async function finishReleaseChild(outcome,error) {
  assertReleaseChildWrite();
  const outputs=releaseChildHashes(releaseChild.scope,releaseChild.destination);
  await new Promise((resolve,reject)=>process.send({type:'release-child-complete',id:releaseChild.id,pid:process.pid,scope:releaseChild.scope,outcome,error,outputs},e=>e?reject(e):resolve()));
}
function stageHashes(scope) {
  const index=fromRoot('data/jobs/index'), reports=fromRoot('data/jobs/reports'), result={};
  function add(file, rel) {
    const stat=fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe maintenance stage output: '+rel);
    result[rel]=digest(fs.readFileSync(file));
  }
  function walk(dir, rel='') {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const name=path.join(rel,entry.name), file=path.join(dir,entry.name);
      if (entry.name.startsWith('.fetch-history')) throw new Error('Pending history lock or staging evidence');
      if (entry.isDirectory()) walk(file,name); else add(file,name);
    }
  }
  if (scope==='release') {
    add(path.join(reports,'release-run-summary.json'),'reports/release-run-summary.json');
    const stagedIndex=result;
    walk(index,'index');
    walk(fromRoot('data/jobs/public'),'public');
    return stagedIndex;
  }
  if (scope==='package' || scope==='cleanup-first') return packageHashes(process.env.FEED_RUN_ID);
  if (scope==='job-finder') add(fromRoot('data/jobs/consumers/job-finder/latest.json'),'consumers/job-finder/latest.json');
  else if (scope==='index') walk(index);
  else {
    const names=scope==='freshness' ? ['board-freshness-report.json','board-freshness-by-ats.csv','board-freshness-report.md'] :
      scope==='anomaly' ? ['ats-anomaly-alert.json','ats-anomaly-alert.md'] : null;
    if (!names) throw new Error('Unsupported maintenance stage');
    for (const name of names) add(path.join(reports,name),name);
  }
  return result;
}
function packageHashes(refreshId) {
  if (!uuid.test(refreshId||'')) throw new Error('Invalid package refresh identity');
  const base=fromRoot('data/jobs/gsheet-package'),stage=path.join(base,'.candidate-'+refreshId),result={};
  for (const dir of [base,stage]) {const stat=fs.lstatSync(dir);if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(dir)!==dir)throw new Error('Unsafe package stage directory');}
  function walk(dir,rel='') {
    for(const e of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const name=path.join(rel,e.name),file=path.join(dir,e.name);
      if(e.isDirectory()) {result[name+'/']='directory';walk(file,name);}
      else if(e.isFile()){const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink())throw new Error('Unsafe package output');result[name]=digest(fs.readFileSync(file));}
      else if(e.isSymbolicLink() && process.env.PJF_R1BB_LATEST_VALIDATOR==='1' && name==='latest/06_full_firehose.csv') {
        const target=fromRoot('data/jobs/public/public-job-feed-latest.csv'),link=fs.readlinkSync(file),s=fs.lstatSync(target);
        if(link!==target || !s.isFile() || s.isSymbolicLink() || fs.realpathSync(target)!==target)throw new Error('Unsafe staged firehose link');
        result[name]='symlink:'+link+':sha256:'+digest(fs.readFileSync(target));
      } else throw new Error('Unsafe package output');
    }
  }
  walk(stage);return result;
}
async function finishStage(scope) {
  if (!active()) return;
  assertStageWrite(scope);
  const outputs=stageHashes(scope);
  await new Promise((resolve,reject)=>process.send({type:'stage-complete',runId:stageGrant.runId,invocation:stageGrant.invocation,scope,pid:process.pid,outputs},error=>error?reject(error):resolve()));
}
function bindOwner(fd, claim, runId) {
  if (!active()) throw new Error('Maintenance fixture marker required');
  ownerGrant={fd,claim,runId,stat:fs.fstatSync(fd)}; assertOwnerWrite();
}
function assertNestedEvidence(value, writerPid) {
  if (!value.nestedInvocation || !uuid.test(value.nestedInvocation)) throw new Error('Nested maintenance delegation is missing');
  const dir=fromRoot('operation-'+value.runId);
  const delegationBytes=fs.readFileSync(path.join(dir,'delegation-'+value.nestedInvocation+'.json'));
  const startBytes=fs.readFileSync(path.join(dir,'start-'+value.nestedInvocation+'.json'));
  const delegation=JSON.parse(delegationBytes), start=JSON.parse(startBytes);
  if(digest(delegationBytes)!==value.nestedDelegationSHA256 || digest(startBytes)!==value.nestedStartSHA256 ||
    delegation.ParentRunId!==value.runId || delegation.InvocationId!==value.nestedInvocation || delegation.Scope!=='maintenance' ||
    start.ParentRunId!==value.runId || start.InvocationId!==value.nestedInvocation || start.Scope!=='maintenance' || start.WriterPID!==writerPid) throw new Error('Nested maintenance evidence is inconsistent');
}
async function enterNested(runId, invocation) {
  if (!active() || process.env.PJF_R1A_NESTED!=='1' || !process.connected || !uuid.test(runId||'') || !uuid.test(invocation||'')) throw new Error('Nested maintenance registration is required');
  const value=await request({type:'maintenance-register',runId,invocation,pid:process.pid,scope:'maintenance'},'maintenance-grant');
  if(value.runId!==runId || value.nestedInvocation!==invocation || value.pid!==process.pid || value.rootOwnerPid!==process.ppid || value.rootOperation!=='refresh') throw new Error('Nested maintenance grant does not match this process');
  nestedGrant=value; assertOwnerWrite(); return value;
}
function descendantProof() {
  if (!nestedGrant) return {};
  assertOwnerWrite();
  const {rootOwnerPid,rootOperation,nestedInvocation,nestedDelegationSHA256,nestedStartSHA256}=nestedGrant;
  return {rootOwnerPid,rootOperation,nestedInvocation,nestedDelegationSHA256,nestedStartSHA256};
}
function assertOwnerWrite() {
  if (!active()) return;
  if (nestedGrant) {
    if(!process.connected || process.ppid!==nestedGrant.rootOwnerPid || nestedGrant.pid!==process.pid) throw new Error('Nested maintenance owner disconnected');
    const bytes=fs.readFileSync(fromRoot('operation.lock')), claim=JSON.parse(bytes);
    if(digest(bytes)!==nestedGrant.claimSHA256 || claim.pid!==nestedGrant.rootOwnerPid || claim.operation!=='refresh' || claim.runId!==nestedGrant.runId) throw new Error('Nested operation claim is inconsistent');
    assertNestedEvidence(nestedGrant,process.pid); return;
  }
  if (!ownerGrant || JSON.parse(ownerGrant.claim).pid!==process.pid || JSON.parse(ownerGrant.claim).runId!==ownerGrant.runId) throw new Error('Maintenance owner registration required');
  const stat=fs.lstatSync(fromRoot('operation.lock'));
  if (!stat.isFile() || stat.isSymbolicLink() || stat.dev!==ownerGrant.stat.dev || stat.ino!==ownerGrant.stat.ino || fs.readFileSync(fromRoot('operation.lock'),'utf8')!==ownerGrant.claim || fs.fstatSync(ownerGrant.fd).ino!==stat.ino) throw new Error('Maintenance owner claim is inconsistent');
}
function assertRefreshOwnerWrite() {
  if (!active()) throw new Error('Refresh fixture marker is required');
  if (!ownerGrant || nestedGrant || JSON.parse(ownerGrant.claim).operation!=='refresh') throw new Error('Refresh owner registration is required');
  assertOwnerWrite();
}
function assertTimingWrite() {
  if (!active()) return;
  if (process.env.PJF_RELEASE_CHILD_ID) return assertReleaseChildWrite();
  if (process.env.PJF_CATALOG_COOPERATIVE === '1') return require('./catalog-cooperative-pilot').assertCatalogWrite();
  if (process.env.PJF_BOARD_COOPERATIVE === '1') return assertBoardWrite();
  if (process.env.PJF_STAGE_COOPERATIVE === '1') return assertStageWrite(process.env.PJF_STAGE_SCOPE);
  return assertOwnerWrite();
}
module.exports = { active, enter, assertBoardWrite, assertBatchWrite, enterBatch, finishBatch, enterStage, assertStageWrite, finishStage, enterCleanupBuilder, assertCleanupBuilderWrite, finishCleanupBuilder, enterCleanupUrl, assertCleanupUrlWrite, finishCleanupUrl, enterCleanupLatest, assertCleanupLatestWrite, finishCleanupLatest, assertReleaseBatchWrite, enterReleaseBatch, finishReleaseBatch, bindReleaseStage, assertIndexWrite, assertIndependentReleaseDestination, planReleaseChild, registerReleaseChild, completeReleaseChild, exitReleaseChild, enterReleaseChild, assertReleaseChildWrite, assertFirstValidatorInput, finishReleaseChild, releaseChildHashes, stageHashes, packageHashes, bindOwner, enterNested, descendantProof, assertNestedEvidence, assertOwnerWrite, assertRefreshOwnerWrite, assertTimingWrite };
