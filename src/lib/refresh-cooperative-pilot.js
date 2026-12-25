'use strict';

// R1-A uses the existing fixture claim and direct-child delegation protocol.
// It stops after verified nested maintenance and cannot activate on production.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {fork,spawn}=require('node:child_process');
const {fromRoot,writeJsonFile}=require('./files');
const board=require('./board-cooperative-pilot');
const catalog=require('./catalog-cooperative-pilot');
const feedLock=require('./feed-refresh-lock');
const perf=require('./run-performance');
const foundation=require('../../prototypes/cooperative-operation-ownership/coordinator');

const stamp=()=>new Date().toISOString();
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
const read=file=>fs.readFileSync(file,'utf8');
function durable(file,value){const bytes=JSON.stringify(value)+'\n';foundation.durableNew(file,bytes);return bytes;}
function hashes(dir,prefix='') {
  const out={};
  for(const e of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
    if(e.name==='.cooperative-pilot.json')continue;
    const rel=path.join(prefix,e.name),file=path.join(dir,e.name);
    if(e.isDirectory())Object.assign(out,hashes(file,rel));
    else if(e.isFile())out[rel]=digest(fs.readFileSync(file));
    else throw new Error('Unsafe fixture evidence entry');
  }
  return out;
}
function equal(a,b){return require('node:util').isDeepStrictEqual(a,b);}
// Record other package-root entries without following links or changing them.
function protectedPackageInventory(root,stageName) {
  const out={};function walk(dir,prefix=''){for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){if(!prefix&&entry.name===stageName)continue;const name=path.join(prefix,entry.name),file=path.join(dir,entry.name),s=fs.lstatSync(file),identity={Device:s.dev,Inode:s.ino,Mode:s.mode,MtimeMs:s.mtimeMs,CtimeMs:s.ctimeMs};if(s.isDirectory()&&!s.isSymbolicLink()){out[name]={Type:'directory',...identity};walk(file,name);}else if(s.isFile()&&!s.isSymbolicLink())out[name]={Type:'file',...identity,SHA256:digest(fs.readFileSync(file))};else if(s.isSymbolicLink())out[name]={Type:'symlink',...identity,Target:fs.readlinkSync(file)};else throw Error('Unsupported protected package entry');}}walk(root);return out;
}
const {promotionInventory,promotionDirectory,promotionFile}=require('./fixture-package-inventory');
function optionalPromotionInventory(file,root) {
  try{return promotionInventory(file,root);}catch(error){if(error.code==='ENOENT'&&!fs.existsSync(file))return null;throw error;}
}
function promotionProtected(inventory,names) {
  return Object.fromEntries(Object.entries(inventory).filter(([name])=>!names.some(n=>name===n||name.startsWith(n+path.sep))));
}
async function runDeferredPromotion({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain,built,first,verifyFirst,checkFeed,verifyBeforeRelease,upstream,bindingPath,bindingHash,release,jobFinder}) {
  if(!first.LatestSHA256||!first.ThirdValidatorInvocationId||!first.UrlSHA256)throw Error('Promotion requires the verified latest and three validators');
  verifyFirst();
  const stage=first.Stage,base=path.dirname(stage),names=[built.PackageId,'latest'],invocation=crypto.randomUUID();
  const history=path.join(root,'data/jobs/history/jobs-history.duckdb'),historyLock=history+'.history-lock';
  if(first.HistoryLease?.Path!==historyLock)throw Error('Promotion history lease identity differs');
  const checkNoHistoryWriter=()=>{for(const file of [history,historyLock])try{fs.lstatSync(file);throw Error('Promotion history path is occupied: '+file);}catch(error){if(error.code!=='ENOENT')throw error;}};
  checkNoHistoryWriter();
  const previous=path.join(stage,'previous');
  try {fs.lstatSync(previous);throw Error('Existing recovery path requires review');} catch(error) {if(error.code!=='ENOENT')throw error;}
  const candidate=names.map(name=>({name,staged:path.join(stage,name),destination:path.join(base,name),inventory:promotionInventory(path.join(stage,name),root),prior:optionalPromotionInventory(path.join(base,name),root)}));
  const otherNames=fs.readdirSync(stage).filter(name=>!names.includes(name)).sort();
  const stageOther=Object.fromEntries(otherNames.map(name=>[name,promotionInventory(path.join(stage,name),root)]));
  const protectedOther=promotionProtected(first.ProtectedPackageInventory,names);
  const claimFile=path.join(root,'operation.lock'),lockFile=feedLock.fileFor(root),asPlanFile=file=>{const {device,inode,mode,sha256}=promotionFile(file);return {identity:{device,inode,mode},sha256};};
  const checkpointFiles=Object.fromEntries([bindingPath,first.StatusPath,first.StderrPath,first.LauncherPath].map(file=>[file,promotionFile(file)]));
  const expected={version:1,operation:runId,invocation,ownerPid:process.pid,stage,packageId:built.PackageId,rootIdentity:promotionDirectory(base),stageIdentity:promotionDirectory(stage),claim:asPlanFile(claimFile),lock:asPlanFile(lockFile),checkpointFiles,installed:candidate.map(({name,destination,inventory})=>({name,destination,inventory})),prior:candidate.map(({name,prior})=>({name,inventory:prior})),stageOther,protectedOther};
  const evidenceIdentity=promotionDirectory(evidence);
  const expectedPath=path.join(evidence,'promotion-expectation-'+invocation+'.json');
  checkFeed();const expectedBytes=durable(expectedPath,expected),expectedHash=digest(expectedBytes),expectedIdentity=promotionFile(expectedPath);
  function record(kind,value) {
    checkFeed();const name=kind+'-'+invocation+'.json',bytes=durable(path.join(evidence,name),value);first.Evidence[name]=digest(bytes);return bytes;
  }
  const delegation=record('delegation',{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:null,Scope:'package-promotion',WriterPID:process.pid,Stage:stage,PackageId:built.PackageId,ExpectedPath:expectedPath,ExpectedSHA256:expectedHash,BindingSHA256:bindingHash,StartedAt:stamp()});
  const started=record('start',{ParentRunId:runId,InvocationId:invocation,Scope:'package-promotion',WriterPID:process.pid,DelegationSHA256:digest(delegation),StartedAt:stamp()});
  const grantPath=path.join(evidence,'promotion-grant-'+invocation+'.json');
  checkFeed();const grant=durable(grantPath,{ParentRunId:runId,InvocationId:invocation,Scope:'package-promotion',WriterPID:process.pid,ExpectedSHA256:expectedHash,DelegationSHA256:digest(delegation),StartSHA256:digest(started),ClaimSHA256:digest(claim),Authority:'DEFERRED_INSTALL_ONLY'});
  const grantIdentity=promotionFile(grantPath),delegationIdentity=promotionFile(path.join(evidence,'delegation-'+invocation+'.json')),startIdentity=promotionFile(path.join(evidence,'start-'+invocation+'.json'));
  notify({type:'promotion-registered',runId,invocation,stage,packageId:built.PackageId,expectedPath,grantPath});
  function checkPre() {
    if(uncertain())throw Error('Promotion owner interrupted');
    verifyFirst();checkFeed();checkNoHistoryWriter();
    if(!equal(promotionDirectory(base),expected.rootIdentity)||!equal(promotionDirectory(stage),expected.stageIdentity)||Object.entries(checkpointFiles).some(([file,value])=>!equal(promotionFile(file),value)))throw Error('Promotion boundary identity changed');
    if(!equal(promotionFile(expectedPath),expectedIdentity)||!equal(promotionFile(grantPath),grantIdentity)||!equal(promotionFile(path.join(evidence,'delegation-'+invocation+'.json')),delegationIdentity)||!equal(promotionFile(path.join(evidence,'start-'+invocation+'.json')),startIdentity))throw Error('Promotion authority evidence changed');
    if(!equal(candidate.map(({name,staged})=>({name,inventory:promotionInventory(staged,root)})),candidate.map(({name,inventory})=>({name,inventory}))) ||
       !equal(candidate.map(({name,destination})=>({name,inventory:optionalPromotionInventory(destination,root)})),expected.prior))throw Error('Promotion input inventory changed');
    if(!equal(fs.readdirSync(stage).filter(name=>!names.includes(name)).sort(),otherNames)||otherNames.some(name=>!equal(promotionInventory(path.join(stage,name),root),stageOther[name])))throw Error('Promotion stage evidence changed');
    try {fs.lstatSync(previous);throw Error('Existing recovery path requires review');} catch(error) {if(error.code!=='ENOENT')throw error;}
  }
  checkPre();
  const tx=await require('./staged-publication').promoteStaged(base,stage,names,{deferred:{feedToken}});
  const planIdentity=promotionFile(tx.planPath),receiptIdentity=promotionFile(tx.receiptPath);
  notify({type:'promotion-installed',runId,invocation,transaction:tx.transaction,stage,packageId:built.PackageId,planPath:tx.planPath,receiptPath:tx.receiptPath,recovery:tx.recovery,expectedPath});
  // The tx object remains local to the owner. It is never sent to a child or
  // reconstructed from its durable records.
  function verifyPost(finalizedRecovery,feedReleased=false) {
    if(uncertain())throw Error('Promotion owner interrupted after installation');
    if(feedReleased) {
      board.assertRefreshOwnerWrite();
      requireAbsent(lockFile);
    } else checkFeed();
    verifyBeforeRelease();checkNoHistoryWriter();
    if(!equal(promotionDirectory(base),expected.rootIdentity)||!equal(promotionDirectory(stage),expected.stageIdentity)||Object.entries(checkpointFiles).some(([file,value])=>!equal(promotionFile(file),value)))throw Error('Promotion boundary identity changed');
    if(!equal(promotionFile(expectedPath),expectedIdentity)||!equal(promotionFile(grantPath),grantIdentity)||!equal(promotionFile(path.join(evidence,'delegation-'+invocation+'.json')),delegationIdentity)||!equal(promotionFile(path.join(evidence,'start-'+invocation+'.json')),startIdentity))throw Error('Promotion authority evidence changed');
    if(digest(fs.readFileSync(bindingPath))!==bindingHash||JSON.parse(read(bindingPath)).Authority!=='NONE')throw Error('Cleanup binding changed');
    for(const inventory of [...upstream,first.Evidence])for(const [name,hash] of Object.entries(inventory)) {const f=path.join(evidence,name),s=fs.lstatSync(f);if(!s.isFile()||s.isSymbolicLink()||digest(fs.readFileSync(f))!==hash)throw Error('Promotion upstream evidence changed: '+name);}
    const actualNames=fs.readdirSync(evidence).filter(name=>/^(?:delegation|start|complete)-/.test(name)).sort();
    if(!equal(actualNames,[...upstream,first.Evidence].flatMap(x=>Object.keys(x)).sort()))throw Error('Promotion evidence inventory changed');
    if(!equal(built.Inputs.public,hashes(path.join(root,'data/jobs/public')))||!equal(built.Inputs.index,hashes(path.join(root,'data/jobs/index')))||!equal(built.Inputs.batches,hashes(path.join(root,'data/jobs/batches')))||!equal(release.SHA256,board.stageHashes('release'))||!equal(jobFinder.SHA256,board.stageHashes('job-finder')))throw Error('Promotion upstream inputs changed');
    if(!equal(first.ThirdValidatorSHA256,board.releaseChildHashes('third-validator',path.join(root,'data/jobs/reports')))||digest(fs.readFileSync(first.StderrPath))!==first.StderrSHA256||digest(fs.readFileSync(first.StatusPath))!==first.StatusSHA256||digest(fs.readFileSync(first.LauncherPath))!==first.LauncherSHA256||digest(fs.readFileSync(first.UrlInputPath))!==first.UrlInputSHA256||Object.entries({...first.UrlSavedInputSHA256,...first.FirstValidatorReports,...first.SecondValidatorReports}).some(([f,h])=>digest(fs.readFileSync(f))!==h))throw Error('Promotion cleanup evidence changed');
    const stageStat=fs.lstatSync(stage),baseStat=fs.lstatSync(base);
    if(!stageStat.isDirectory()||stageStat.isSymbolicLink()||stageStat.dev!==first.StageDevice||stageStat.ino!==first.StageInode||!baseStat.isDirectory()||baseStat.isSymbolicLink()||baseStat.dev!==first.PackageRootDevice||baseStat.ino!==first.PackageRootInode)throw Error('Promotion root identity changed');
    if(!equal(fs.readdirSync(stage).sort(),finalizedRecovery ? otherNames : [...otherNames,'previous'].sort())||otherNames.some(name=>!equal(promotionInventory(path.join(stage,name),root),stageOther[name])))throw Error('Promotion retained stage changed');
    if(!equal(promotionProtected(protectedPackageInventory(base,path.basename(stage)),names),protectedOther))throw Error('Unrelated package recovery changed');
    const installed=candidate.map(({name,destination})=>({name,destination,inventory:promotionInventory(destination,root)}));
    if(!equal(installed,expected.installed))throw Error('Installed package inventory differs from owner expectation');
    // After cleanup, the original owner observation still binds the receipt.
    // The exact stage inventory above must now exclude the recovery directory.
    const recovery=finalizedRecovery || promotionInventory(previous,root);
    if(!finalizedRecovery) {
      const priorNames=candidate.filter(item=>item.prior).map(item=>item.name).sort();
      if(!equal(fs.readdirSync(previous).sort(),priorNames)||candidate.some(item=>item.prior&&!equal(promotionInventory(path.join(previous,item.name),root),item.prior)))throw Error('Retained prior package differs from owner expectation');
    }
    if(tx.operation!==runId||tx.recovery!==previous||tx.planPath!==path.join(evidence,'promotion-intent-'+tx.transaction+'.json')||tx.receiptPath!==path.join(evidence,'promotion-installed-'+tx.transaction+'.json'))throw Error('Promotion transaction identity differs');
    if(!equal(promotionFile(tx.planPath),planIdentity)||!equal(promotionFile(tx.receiptPath),receiptIdentity)||planIdentity.sha256!==tx.planSHA256||receiptIdentity.sha256!==tx.receiptSHA256)throw Error('Promotion transaction evidence changed');
    const plan=JSON.parse(read(tx.planPath)),receipt=JSON.parse(read(tx.receiptPath));
    if(plan.version!==1||plan.operation!==runId||plan.transaction!==tx.transaction||plan.root!==base||plan.stage!==stage||plan.recovery!==previous||!equal(plan.rootIdentity,expected.rootIdentity)||!equal(plan.stageIdentity,expected.stageIdentity)||!equal(plan.claim,expected.claim)||!equal(plan.lock,expected.lock)||!equal(plan.items.map(item=>({name:item.name,staged:item.staged,destination:item.target,saved:item.saved,inventory:item.candidate,prior:item.prior})),candidate.map(item=>({...item,saved:path.join(previous,item.name)})))||
       receipt.version!==1||receipt.operation!==runId||receipt.transaction!==tx.transaction||receipt.planSHA256!==tx.planSHA256||receipt.recovery!==previous||!equal(receipt.installed,expected.installed)||!equal(receipt.recoveryInventory,recovery))throw Error('Promotion transaction evidence differs from owner expectation');
    return {installed,recovery};
  }
  const observed=verifyPost();checkFeed();
  const verificationPath=path.join(evidence,'promotion-verified-'+tx.transaction+'.json');
  const verification={kind:'fixture-owner-installed-verification',outcome:'verified',ownerPid:process.pid,operation:runId,transaction:tx.transaction,planSHA256:tx.planSHA256,receiptSHA256:tx.receiptSHA256,installed:expected.installed};
  const verificationBytes=durable(verificationPath,verification),verificationIdentity=promotionFile(verificationPath);
  notify({type:'promotion-verification-written',runId,invocation,transaction:tx.transaction,verificationPath});
  verifyPost();if(!equal(promotionFile(verificationPath),verificationIdentity))throw Error('Owner verification evidence changed');
  record('complete',{ParentRunId:runId,InvocationId:invocation,Scope:'package-promotion',WriterPID:process.pid,Outcome:'INSTALLED_VERIFIED',Transaction:tx.transaction,ExpectedSHA256:expectedHash,VerificationSHA256:digest(verificationBytes),CompletedAt:stamp()});
  verifyPost();
  const checkpoint={InvocationId:invocation,WriterPID:process.pid,Transaction:tx.transaction,ExpectedPath:expectedPath,ExpectedSHA256:expectedHash,PlanPath:tx.planPath,PlanSHA256:tx.planSHA256,ReceiptPath:tx.receiptPath,ReceiptSHA256:tx.receiptSHA256,VerificationPath:verificationPath,VerificationSHA256:digest(verificationBytes),Installed:observed.installed,Recovery:previous,RecoveryInventory:observed.recovery,HandleOwnerPID:process.pid};
  function verifyProof() {
    if(!equal(promotionFile(verificationPath),verificationIdentity) || verificationIdentity.sha256!==checkpoint.VerificationSHA256)throw Error('Owner verification evidence changed');
  }
  function verify() { verifyPost(); verifyProof(); }
  function verifyBoundary(afterCleanup,feedReleased=false) {
    if(!equal(promotionDirectory(evidence),evidenceIdentity) || !equal(asPlanFile(claimFile),expected.claim) ||
        (!feedReleased && !equal(asPlanFile(lockFile),expected.lock)))throw Error('Operation or ownership identity changed');
    verifyPost(afterCleanup ? observed.recovery : undefined,feedReleased);
    verifyProof();
    verifyFinishedWriters(evidence,runId);
  }
  // Only this closure has the handle returned by promoteStaged in this process.
  return {checkpoint,verify,ownership:{claim:expected.claim,feedLock:expected.lock},finalize:()=>completePromotionFixture({
    tx,root,evidence,checkpoint,expected,verifyBoundary,notify
  })};
}

// This checkpoint observes the two physical dated packages. It creates only
// an evidence record. The separately prepared seed stays outside the B tree.
async function bindComparisonInputs({root, runId, evidence, promotion, completion, ownership, seedHash}) {
  const seedRoot = path.join(root, 'comparison-packages');
  const seedPath = path.join(root, 'comparison-seed.json');
  const seedFile = promotionFile(seedPath);
  const seedBytes = fs.readFileSync(seedPath);
  if (seedFile.sha256 !== seedHash || digest(seedBytes) !== seedHash || (seedFile.mode & 0o222)) {
    throw Error('Comparison seed record differs');
  }
  const seed = JSON.parse(seedBytes);
  const current = promotion.Installed.find(item => item.name !== 'latest');
  if (seed.version !== 1 || !/^\d{8}-\d{4}$/.test(seed.packageId) ||
      seed.currentId !== current.name || seed.packageId >= current.name) {
    throw Error('Comparison seed package IDs differ');
  }
  const previous = path.join(seedRoot, seed.packageId);

  function verifyInputs() {
    completion.verify();
    if (!equal(promotionFile(seedPath), seedFile) || !equal(promotionDirectory(seedRoot), seed.rootIdentity) ||
        (seed.rootIdentity.mode & 0o222) || !equal(fs.readdirSync(seedRoot), [seed.packageId])) {
      throw Error('Comparison seed root or record changed');
    }
    const inventory = promotionInventory(previous, root);
    if (inventory[''].type !== 'directory' || !equal(inventory, seed.inventory) ||
        Object.values(inventory).some(entry => entry.type === 'symlink' || (entry.mode & 0o222))) {
      throw Error('Comparison package inventory differs');
    }
  }

  verifyInputs();
  const {loadSnapshots} = require('../scripts/report-job-trends');
  const {withLease} = require('./job-history-access');
  const database = path.join(root, 'data/jobs/history/jobs-history.duckdb');
  // The selector scans one directory per call. With exactly one eligible ID
  // in each root and a strict time difference, its date/ID order is unique.
  const [previousSet, currentSet] = await withLease(database, async lease => {
    const options = {database, lease};
    const earlier = await loadSnapshots(seedRoot, options);
    const installed = await loadSnapshots(path.dirname(current.destination), options);
    return [earlier, installed];
  });
  verifyInputs();
  const [prior] = previousSet.snapshots;
  const [installed] = currentSet.snapshots;
  if (previousSet.skippedPackages.length || currentSet.skippedPackages.length ||
      previousSet.snapshots.length !== 1 || currentSet.snapshots.length !== 1 ||
      prior.id !== seed.packageId || installed.id !== current.name ||
      prior.packageDir !== previous || installed.packageDir !== current.destination ||
      prior.date.toISOString() !== seed.recordedUTC || prior.date >= installed.date) {
    throw Error('Trend selector did not find the expected earlier and current packages');
  }

  const binding = {
    kind: 'r1-b1-c-comparison-input', authority: 'NONE', operation: runId, ownerPid: process.pid,
    transaction: promotion.Transaction, completionSHA256: completion.sha256, verificationSHA256: promotion.VerificationSHA256,
    ...ownership, seedPath, seedSHA256: seedHash, seedRootIdentity: seed.rootIdentity,
    previous: {id: prior.id, recordedUTC: seed.recordedUTC, path: previous, inventory: seed.inventory},
    current: {id: installed.id, recordedUTC: installed.date.toISOString(), path: current.destination, inventory: current.inventory}
  };
  const file = path.join(evidence, 'comparison-input-' + promotion.Transaction + '.json');
  const hash = digest(durable(file, binding));
  verifyInputs();
  const identity = promotionFile(file);
  function verify() {
    verifyInputs();
    if (identity.sha256 !== hash || !equal(promotionFile(file), identity)) throw Error('Comparison input binding changed');
  }
  verify();
  return {record:{Path:file, SHA256:hash}, binding, verify};
}

// Each stage has already observed its child exit or its in-process completion.
// Check the registered starts against that verified ledger at the final boundary.
function verifyFinishedWriters(evidence,runId) {
  for(const name of fs.readdirSync(evidence).filter(name=>name.startsWith('start-'))) {
    const start=JSON.parse(read(path.join(evidence,name)));
    const prefix=start.Scope==='maintenance' ? 'maintenance-result-' : 'complete-';
    const end=JSON.parse(read(path.join(evidence,prefix+start.InvocationId+'.json')));
    if(name!=='start-'+start.InvocationId+'.json' || start.ParentRunId!==runId ||
        end.ParentRunId!==runId || end.InvocationId!==start.InvocationId || end.Scope!==start.Scope ||
        end.WriterPID!==start.WriterPID || !['COMPLETED','PRE_PROMOTION','INSTALLED_VERIFIED'].includes(end.Outcome)) {
      throw Error('Unfinished registered writer: '+name);
    }
  }
}

function requireAbsent(file) {
  if(fs.lstatSync(file,{throwIfNoEntry:false}))throw Error('Expected absent path: '+file);
}

async function completePromotionFixture({tx,root,evidence,checkpoint,expected,verifyBoundary,notify}) {
  const {operation,transaction,recovery,planSHA256}=tx;
  const verificationSHA256=checkpoint.VerificationSHA256;
  const intentPath=path.join(evidence,'promotion-finalization-intent-'+transaction+'.json');
  const finalizedPath=path.join(evidence,'promotion-finalized-'+transaction+'.json');
  const completionPath=path.join(evidence,'fixture-complete-'+transaction+'.json');
  const failedPath=path.join(evidence,'promotion-finalization-failed-'+transaction+'.json');
  const releasedPath=path.join(evidence,'released.json');
  const binding={operation,transaction,planSHA256,verificationSHA256};
  const removed=[recovery];
  for(const file of [intentPath,finalizedPath,failedPath,completionPath,releasedPath])requireAbsent(file);
  verifyBoundary(false);
  try {
    const beforeRemove=()=>{
      verifyBoundary(false);
      for(const file of [finalizedPath,failedPath,completionPath,releasedPath])requireAbsent(file);
      if(!equal(JSON.parse(read(intentPath)),{...binding,recovery}))throw Error('Finalization intent differs');
    };
    const result=await require('./staged-publication').finalizeDeferred(tx,checkpoint.VerificationPath,{beforeRemove});
    const intent=promotionFile(intentPath),finalized=promotionFile(finalizedPath);
    if(result.path!==finalizedPath || result.sha256!==finalized.sha256 || !equal(result.removed,removed) ||
        !equal(JSON.parse(read(intentPath)),{...binding,recovery}) ||
        !equal(JSON.parse(read(finalizedPath)),{...binding,removed}))throw Error('Finalization evidence differs');
    function verifyFinalized(feedReleased=false) {
      verifyBoundary(true,feedReleased);
      requireAbsent(failedPath);
      requireAbsent(releasedPath);
      if(!equal(promotionFile(intentPath),intent) || !equal(promotionFile(finalizedPath),finalized))throw Error('Finalization evidence changed');
    }
    verifyFinalized();
    notify({type:'promotion-finalized',runId:operation,transaction,finalizedPath});
    verifyFinalized();
    const completion={kind:'r1-b1-b-fixture-completion',outcome:'completed',ownerPid:process.pid,
      ...binding,receiptSHA256:tx.receiptSHA256,expectationSHA256:checkpoint.ExpectedSHA256,
      intentSHA256:intent.sha256,finalizedSHA256:finalized.sha256,removed,completedAt:stamp()};
    const bytes=durable(completionPath,completion);
    const identity=promotionFile(completionPath);
    function verifyCompletionFile() {
      if(identity.sha256!==digest(bytes) || !equal(promotionFile(completionPath),identity))throw Error('Fixture completion evidence changed');
    }
    verifyCompletionFile();
    notify({type:'fixture-completion-written',runId:operation,transaction,completionPath});
    const verify=()=>{ verifyFinalized(); verifyCompletionFile(); };
    verify();
    const verifyForClaimRelease=()=>{ verifyFinalized(true); verifyCompletionFile(); };
    return {path:completionPath,sha256:identity.sha256,verify,verifyForClaimRelease,verifyCompletionFile};
  } catch(error) {
    // An absent entry is an observation. A failed call can remove some or all
    // of the saved tree. Preserve the original inventory for comparison.
    try {
      const stage=path.dirname(recovery);
      if(!equal(promotionDirectory(stage),expected.stageIdentity) ||
          !equal(promotionDirectory(path.dirname(stage)),expected.rootIdentity))throw Error('Package directory identity changed');
      const remaining=optionalPromotionInventory(recovery,root);
      error.fixtureCleanup={recovery,remaining,absentEntries:Object.keys(checkpoint.RecoveryInventory)
        .filter(name=>!Object.hasOwn(remaining||{},name)).map(name=>path.join(recovery,name))};
    } catch(observationError) { error.fixtureCleanup={recovery,observationError:observationError.message}; }
    throw error;
  }
}

function validMarker(root) {
  const file=path.join(root,'data/jobs/.cooperative-refresh-pilot.json'),stat=fs.lstatSync(file);
  return stat.isFile() && !stat.isSymbolicLink() && JSON.parse(read(file)).version===1;
}
function argumentsForMaintenance(args) {
  const allowed=new Set(['--due-limit','--catalog-delta-limit','--budget-minutes','--catalog-max-age-hours','--include-known-good','--force-catalog','--ashby-limit','--greenhouse-limit','--lever-limit','--bamboohr-limit','--workday-limit','--icims-limit']);
  const values=new Map([['--budget-minutes','45'],['--catalog-max-age-hours','24'],['--due-limit','300'],['--catalog-delta-limit','250'],['--include-known-good','true']]);
  const used=new Set();
  for(let i=0;i<args.length;i+=2){const key=args[i],value=args[i+1];if(!allowed.has(key)||used.has(key)||!value||value.startsWith('--'))throw new Error('Unsupported R1-A fixture argument');used.add(key);values.set(key,value);}
  return ['--pilot-maintenance-parallel','--dry-run','false',...[...values].flatMap(([key,value])=>[key,value])];
}

function verifyNested(root,runId,refreshRunId,invocation,childPid,receipt,claim,rootStart,rootDelegation) {
  const evidence=path.join(root,'operation-'+runId), map=receipt.Evidence;
  if(!map || typeof map!=='object' || Array.isArray(map))throw new Error('Nested stage evidence is missing');
  const names=fs.readdirSync(evidence).filter(name=>/^(?:delegation|start|complete)-[a-f0-9-]+\.json$/.test(name)).sort();
  if(!equal(Object.keys(map).sort(),names))throw new Error('Nested evidence inventory differs');
  for(const name of names){const file=path.join(evidence,name),s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||digest(fs.readFileSync(file))!==map[name])throw new Error('Nested evidence changed: '+name);}
  if(read(path.join(evidence,'delegation-'+invocation+'.json'))!==rootDelegation || read(path.join(evidence,'start-'+invocation+'.json'))!==rootStart)throw new Error('Maintenance delegation changed');
  const reportPath=path.join(root,'data/jobs/reports/index-runs',runId+'.json'), bytes=read(reportPath), report=JSON.parse(bytes);
  if(digest(bytes)!==receipt.RunRecordSHA256 || bytes!==read(path.join(root,'data/jobs/reports/job-index-maintenance-run.json')) || report.RunId!==runId || report.ParentRunId!==refreshRunId || report.PID!==childPid || report.Status!==receipt.Status || report.ExitCode!==receipt.ExitCode || report.LockDisposition!=='RELEASED')throw new Error('Nested maintenance run record differs');
  const completed=names.filter(name=>name.startsWith('complete-')).map(name=>JSON.parse(read(path.join(evidence,name))));
  const required=['catalog','board','index','freshness','anomaly'];
  if(!required.every(scope=>completed.some(row=>row.Scope===scope)))throw new Error('Required nested completion is missing');
  const stages=completed.filter(row=>['index','freshness','anomaly'].includes(row.Scope));
  for(const scope of ['index','freshness','anomaly']) {
    const rows=stages.filter(row=>row.Scope===scope);
    if(rows.length!==1 || rows[0].Outcome!=='COMPLETED' || rows[0].ExitCode!==0 || rows[0].Signal!==null || !equal(rows[0].SHA256,board.stageHashes(scope)))throw new Error('Nested '+scope+' evidence differs');
  }
  const catalogs=completed.filter(row=>row.Scope==='catalog');
  if(catalogs.length!==1 || !equal(catalogs[0].CatalogSHA256,hashes(path.join(root,'data/catalogs'))))throw new Error('Nested catalog outputs differ');
  const cat=report.Catalog;
  if(!cat || cat.ParentRunId!==runId || cat.InvocationId!==catalogs[0].InvocationId)throw new Error('Nested catalog identity differs');
  const catalogStart=JSON.parse(read(cat.StartReceiptPath)),catalogEnd=JSON.parse(read(cat.ReceiptPath));
  if(!require('../scripts/refresh-job-index').validCatalogReceipt(runId,cat.InvocationId,{PID:cat.WriterPID,ExitCode:cat.ExitCode,Signal:cat.Signal},catalogStart,catalogEnd) || digest(read(cat.ReceiptPath))!==catalogs[0].ReceiptSHA256)throw new Error('Nested catalog receipt differs');
  const boards=completed.filter(row=>row.Scope==='board');
  const scopes=Array.isArray(report.ScopeResults)?report.ScopeResults:[];
  if(!boards.some(row=>row.CollectionScope==='due') || boards.length!==scopes.length)throw new Error('Nested board scopes differ');
  for(const scope of scopes){const row=boards.find(value=>value.CollectionScope===scope.Scope),data=read(scope.ResultPath);if(!row || digest(data)!==row.CheckpointSHA256 || JSON.parse(data).RunId!==runId)throw new Error('Nested board checkpoint differs');}
  const last=boards.find(row=>row.CollectionScope===scopes.at(-1).Scope);
  if(digest(read(path.join(root,'data/jobs/state/board-state.json')))!==last.StateSHA256 || read(scopes.at(-1).ResultPath)!==read(path.join(root,'data/jobs/reports/board-maintenance-results.json')))throw new Error('Nested board state differs');
  for(const row of completed.filter(value=>value.Scope==='batch')) {
    const file=path.join(evidence,'delegation-'+row.InvocationId+'.json'),delegation=JSON.parse(read(file)),dir=delegation.BatchDir;
    if(typeof dir!=='string'||path.dirname(dir)!==path.join(root,'data/jobs/batches')||!equal(row.SHA256,hashes(dir)))throw new Error('Nested batch evidence differs');
  }
  for(const row of completed) {
    const start=JSON.parse(read(path.join(evidence,'start-'+row.InvocationId+'.json'))),delegation=JSON.parse(read(path.join(evidence,'delegation-'+row.InvocationId+'.json')));
    if(row.ParentRunId!==runId || start.ParentRunId!==runId || delegation.ParentRunId!==runId || start.WriterPID!==row.WriterPID || start.Scope!==row.Scope || delegation.Scope!==row.Scope)throw new Error('Nested stage identity differs');
    if(row.Scope!=='batch' && delegation.ParentInvocationId!==invocation)throw new Error('Nested stage ancestry differs');
  }
  if(read(path.join(root,'operation.lock'))!==claim)throw new Error('Refresh operation claim changed');
  return report;
}

async function runReleaseStage({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain}) {
  const invocation=crypto.randomUUID();
  const expected={};
  const record=(name,value)=>{const filename=name+'.json',bytes=durable(path.join(evidence,filename),value);expected[filename]=digest(bytes);return bytes;};
  const delegation=record('delegation-'+invocation,{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:null,Scope:'release',StartedAt:stamp()});
  const child=fork(path.join(root,'src/scripts/build-public-release.js'),['--profile','daily'],{
    cwd:root,stdio:['ignore','ignore','pipe','ipc'],execArgv:['--max-old-space-size=16384'],
    env:{...process.env,PJF_STAGE_COOPERATIVE:'1',PJF_STAGE_PARENT:runId,PJF_STAGE_INVOCATION:invocation,PJF_STAGE_SCOPE:'release',FEED_RUN_ID:refreshRunId,FEED_REFRESH_TOKEN:feedToken},
  });
  notify({type:'release-claimed',runId,invocation,childPid:child.pid});
  let registered=false,completed=null,batch=null,failure=null,stderr='',startedBytes;
  const children=new Map();
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
  const exit=await new Promise(resolve=>{
    child.on('message',message=>{try {
      if (uncertain()) throw new Error('Refresh owner is interrupted');
      if (message?.type==='stage-register') {
        if (registered || message.runId!==runId || message.invocation!==invocation || message.scope!=='release' || message.pid!==child.pid) throw new Error('Unauthorized release stage registration');
        const started=record('start-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'release',StartedAt:stamp()}); startedBytes=started;
        registered=true;
        child.send({type:'stage-grant',runId,invocation,scope:'release',pid:child.pid,ownerPid:process.pid,rootOperation:'refresh',claimSHA256:digest(claim),delegationSHA256:digest(delegation),startSHA256:digest(started)});
        notify({type:'release-registered',runId,invocation,childPid:child.pid});
      } else if (message?.type==='release-batch-register') {
        if (!registered || batch || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || message.dir!==path.join(root,'data/jobs/batches')) throw new Error('Unauthorized release batch registration');
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,Scope:'release-batch',BatchDir:message.dir,StartedAt:stamp()});
        const s=record('start-'+message.id,{ParentRunId:runId,InvocationId:message.id,WriterPID:child.pid,Scope:'release-batch',StartedAt:stamp()});
        batch={id:message.id,dir:message.dir,done:false};
        child.send({type:'release-batch-grant',id:batch.id,pid:child.pid,dir:batch.dir,delegationSHA256:digest(d),startSHA256:digest(s)});
        notify({type:'release-batch-registered',runId,invocation,id:batch.id,childPid:child.pid});
      } else if (message?.type==='release-batch-complete') {
        if (!batch || batch.done || message.runId!==runId || message.invocation!==invocation || message.id!==batch.id || message.pid!==child.pid || message.dir!==batch.dir || fs.existsSync(path.join(batch.dir,'.batch-maintenance.lock'))) throw new Error('Invalid release batch completion');
        record('complete-'+batch.id,{ParentRunId:runId,InvocationId:batch.id,WriterPID:child.pid,Scope:'release-batch',Outcome:'COMPLETED',CompletedAt:stamp()});
        batch.done=true;child.send({type:'release-batch-ack',id:batch.id});notify({type:'release-batch-completed',runId,invocation,id:batch.id,childPid:child.pid});
      } else if (message?.type==='release-child-plan') {
        if (!registered || completed || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || children.has(message.id) ||
            !['slices','ats-health','crawl-coverage'].includes(message.scope) || [...children.values()].some(row=>row.scope===message.scope)) throw new Error('Invalid release child plan');
        const destination=path.resolve(message.destination),jobs=path.join(root,'data/jobs');
        if(message.scope==='slices') {
          const stage=path.dirname(destination),stat=fs.lstatSync(stage);
          if(path.basename(destination)!=='public' || path.dirname(stage)!==jobs || !path.basename(stage).startsWith('.release-') || !stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(stage)!==stage || !batch || batch.done) throw new Error('Invalid release child staging path');
        } else if(destination!==path.join(jobs,'reports') || !batch?.done) throw new Error('Invalid release child report path');
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,Scope:'release-child',ChildScope:message.scope,Destination:destination,StartedAt:stamp()});
        children.set(message.id,{id:message.id,scope:message.scope,destination,delegation:d,pid:null,completion:null,done:false});
        child.send({type:'release-child-planned',id:message.id});notify({type:'release-child-planned',scope:message.scope,id:message.id});
      } else if (message?.type==='release-child-register') {
        const item=children.get(message.id);
        if(!item || item.pid || message.runId!==runId || message.invocation!==invocation || message.scope!==item.scope || !Number.isSafeInteger(message.pid) || message.pid<=0) throw new Error('Invalid release child registration');
        const s=record('start-'+item.id,{ParentRunId:runId,InvocationId:item.id,WriterPID:message.pid,Scope:'release-child',StartedAt:stamp()});
        item.pid=message.pid;
        child.send({type:'release-child-grant',id:item.id,runId,scope:item.scope,pid:item.pid,ownerPid:child.pid,rootOwnerPid:process.pid,parentInvocation:invocation,destination:item.destination,claimSHA256:digest(claim),parentDelegationSHA256:digest(delegation),parentStartSHA256:digest(startedBytes),delegationSHA256:digest(item.delegation),startSHA256:digest(s)});
        notify({type:'release-child-registered',scope:item.scope,id:item.id,childPid:item.pid});
      } else if (message?.type==='release-child-complete') {
        const item=children.get(message.id);
        if(!item || item.completion || item.done || message.runId!==runId || message.invocation!==invocation || message.pid!==item.pid || message.scope!==item.scope ||
            !['COMPLETED','FAILED'].includes(message.outcome) || (message.outcome==='COMPLETED'?message.error!==null:typeof message.error!=='string') || !message.outputs || typeof message.outputs!=='object' || Array.isArray(message.outputs)) throw new Error('Invalid release child completion');
        item.completion=message;child.send({type:'release-child-complete-ack',id:item.id});
      } else if (message?.type==='release-child-exit') {
        const item=children.get(message.id);
        if(!item || item.done || !item.completion || message.runId!==runId || message.invocation!==invocation || message.pid!==item.pid || message.signal!==null ||
            (item.completion.outcome==='COMPLETED'?message.code!==0:message.code!==1) || !equal(item.completion.outputs,board.releaseChildHashes(item.scope,item.destination))) throw new Error('Release child exit or outputs are uncertain');
        const needsReports=item.scope==='ats-health' || (item.scope==='crawl-coverage' && fs.existsSync(path.join(root,'data/catalogs/crawl/crawl-queue.json')) && fs.existsSync(path.join(root,'data/jobs/index/batch-index.json')));
        if(item.completion.outcome==='COMPLETED' && needsReports && Object.keys(item.completion.outputs).length!==11)throw new Error('Required release report output is missing: '+item.scope);
        record('complete-'+item.id,{ParentRunId:runId,InvocationId:item.id,WriterPID:item.pid,Scope:'release-child',ChildScope:item.scope,Outcome:item.completion.outcome,Error:item.completion.error,ExitCode:message.code,Signal:message.signal,SHA256:item.completion.outputs,CompletedAt:stamp()});
        item.done=true;child.send({type:'release-child-exit-ack',id:item.id});notify({type:'release-child-completed',scope:item.scope,id:item.id,childPid:item.pid,outcome:item.completion.outcome});
      } else if (message?.type==='stage-complete') {
        if (!registered || completed || !batch?.done || children.size!==3 || [...children.values()].some(item=>!item.done) ||
            message.runId!==runId || message.invocation!==invocation || message.scope!=='release' || message.pid!==child.pid || !message.outputs || typeof message.outputs!=='object') throw new Error('Invalid release completion');
        completed=message.outputs;
      } else throw new Error('Unauthorized release stage message');
    } catch(error) { failure ||= error.message; if(child.connected)child.send({type:'board-deny'},()=>{}); }});
    child.on('error',error=>{failure ||= error.message;});
    child.on('close',(code,signal)=>resolve({code,signal}));
  });
  if(failure || uncertain() || !registered || !batch?.done || !completed || exit.code!==0 || exit.signal) throw new Error(failure || `Release completion is uncertain: code=${exit.code} signal=${exit.signal} stderr=${stderr}`);
  if (!equal(completed,board.stageHashes('release'))) throw new Error('Release output hashes differ');
  const receipt=await require('./feed-release-evidence').verifyRelease(path.join(root,'data/jobs'),refreshRunId);
  if(receipt.State!=='VALIDATED' || receipt.Profile!=='daily')throw new Error('Release receipt differs');
  record('complete-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'release',Outcome:'COMPLETED',ExitCode:exit.code,Signal:exit.signal,SHA256:completed,CompletedAt:stamp()});
  return {InvocationId:invocation,WriterPID:child.pid,ReceiptSHA256:digest(fs.readFileSync(path.join(root,'data/jobs/reports/release-run-summary.json'))),SHA256:completed,Evidence:expected,Children:[...children.values()].map(item=>({InvocationId:item.id,Scope:item.scope,WriterPID:item.pid,Outcome:item.completion.outcome,Destination:item.destination,SHA256:item.completion.outputs}))};
}

async function runJobFinderStage({root,runId,evidence,claim,notify,uncertain}) {
  const invocation=crypto.randomUUID(),expected={};
  const record=(name,value)=>{const filename=name+'.json',bytes=durable(path.join(evidence,filename),value);expected[filename]=digest(bytes);return bytes;};
  const input=path.join(root,'data/jobs/public/public-job-feed-latest.json'),output=path.join(root,'data/jobs/consumers/job-finder/latest.json');
  const titles=process.env.JOB_FINDER_TITLES_PATH && path.resolve(process.env.JOB_FINDER_TITLES_PATH);
  if(!titles || !fs.realpathSync(titles).startsWith(fs.realpathSync(root)+path.sep))throw new Error('Job Finder title policy must be inside the fixture');
  const inputHash=digest(fs.readFileSync(input)),titleHash=digest(fs.readFileSync(titles));
  const delegation=record('delegation-'+invocation,{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:null,Scope:'job-finder',Arguments:[],InputPath:input,InputSHA256:inputHash,TitlePolicyPath:titles,TitlePolicySHA256:titleHash,OutputPath:output,StartedAt:stamp()});
  const child=fork(path.join(root,'src/scripts/export-job-finder-consumer.js'),[],{cwd:root,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,PJF_STAGE_COOPERATIVE:'1',PJF_STAGE_PARENT:runId,PJF_STAGE_INVOCATION:invocation,PJF_STAGE_SCOPE:'job-finder'}});
  notify({type:'job-finder-claimed',runId,invocation,childPid:child.pid});
  let registered=false,completed=null,failure=null,stderr='';
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
  const exit=await new Promise(resolve=>{
    child.on('message',message=>{try {
      if(uncertain())throw new Error('Refresh owner is interrupted');
      if(message?.type==='stage-register') {
        if(registered || message.runId!==runId || message.invocation!==invocation || message.scope!=='job-finder' || message.pid!==child.pid)throw new Error('Unauthorized Job Finder registration');
        const started=record('start-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'job-finder',StartedAt:stamp()});
        registered=true;child.send({type:'stage-grant',runId,invocation,scope:'job-finder',pid:child.pid,ownerPid:process.pid,rootOperation:'refresh',claimSHA256:digest(claim),delegationSHA256:digest(delegation),startSHA256:digest(started)});
        notify({type:'job-finder-registered',runId,invocation,childPid:child.pid});
      } else if(message?.type==='stage-complete') {
        if(!registered || completed || message.runId!==runId || message.invocation!==invocation || message.scope!=='job-finder' || message.pid!==child.pid || !message.outputs || typeof message.outputs!=='object')throw new Error('Invalid Job Finder completion');
        completed=message.outputs;
      } else throw new Error('Unauthorized Job Finder stage message');
    } catch(error){failure ||= error.message;if(child.connected)child.send({type:'board-deny'},()=>{});}});
    child.on('error',error=>{failure ||= error.message;});child.on('close',(code,signal)=>resolve({code,signal}));
  });
  if(failure || uncertain() || !registered || !completed || exit.code!==0 || exit.signal || !equal(completed,board.stageHashes('job-finder')))throw new Error(failure || `Job Finder completion is uncertain: code=${exit.code} signal=${exit.signal} stderr=${stderr}`);
  const payload=JSON.parse(read(output));
  if(digest(fs.readFileSync(input))!==inputHash || digest(fs.readFileSync(titles))!==titleHash || payload.schemaVersion!==1 || payload.source?.name!=='public-job-feed' || payload.source.inputPath!==input || payload.source.titlePolicyPath!==titles || payload.source.titlePolicySha256!==titleHash || !Array.isArray(payload.jobs))throw new Error('Job Finder inputs or output identity differ');
  record('complete-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'job-finder',Outcome:'COMPLETED',ExitCode:0,Signal:null,SHA256:completed,CompletedAt:stamp()});
  notify({type:'job-finder-completed',runId,invocation,childPid:child.pid});
  return {InvocationId:invocation,WriterPID:child.pid,SHA256:completed,Evidence:expected};
}

async function runPackageBuild({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain,coverage}) {
  board.assertRefreshOwnerWrite();
  const claimStat=fs.lstatSync(path.join(root,'operation.lock'));
  const invocation=crypto.randomUUID(),expected={};
  const record=(name,value)=>{const filename=name+'.json',bytes=durable(path.join(evidence,filename),value);expected[filename]=digest(bytes);return bytes;};
  const jobs=path.join(root,'data/jobs'),reports=path.join(jobs,'reports'),stage=path.join(jobs,'gsheet-package','.candidate-'+refreshRunId);
  const reportHash=names=>Object.fromEntries(names.map(name=>{const f=path.join(reports,name);if(!fs.existsSync(f))return [name,null];const s=fs.lstatSync(f);if(!s.isFile()||s.isSymbolicLink())throw new Error('Unsafe package input: '+name);return [name,digest(fs.readFileSync(f))];}));
  const fixedReports=['ats-health-summary.csv','ats-scale-recommendations.csv','project-status-dashboard.md'];
  const coverageReports=['company-coverage.json','crawl-coverage-summary.json'];
  const coverageCatalog=path.join(root,'data/catalogs/crawl');
  const inputs={public:hashes(path.join(jobs,'public')),index:hashes(path.join(jobs,'index')),batches:hashes(path.join(jobs,'batches')),
    coverageCatalog:coverage==='enabled' && fs.existsSync(coverageCatalog)?hashes(coverageCatalog):null,
    release:digest(fs.readFileSync(path.join(reports,'release-run-summary.json'))),reports:reportHash(fixedReports),coverageInputs:coverage==='disabled'?reportHash(coverageReports):null};
  const delegation=record('delegation-'+invocation,{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:null,Scope:'package',Arguments:['--profile','daily','--stage-for-refresh'],RefreshRunId:refreshRunId,Stage:stage,Coverage:coverage,Inputs:inputs,StartedAt:stamp()});
  const child=fork(path.join(root,'src/scripts/build-gsheet-package.js'),['--profile','daily','--stage-for-refresh'],{
    cwd:root,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,PJF_STAGE_COOPERATIVE:'1',PJF_STAGE_PARENT:runId,PJF_STAGE_INVOCATION:invocation,PJF_STAGE_SCOPE:'package',PJF_R1BB_BUILD:'1',PJF_R1BB_COVERAGE:coverage,FEED_RUN_ID:refreshRunId,FEED_REFRESH_TOKEN:feedToken},
  });
  notify({type:'package-claimed',runId,invocation,childPid:child.pid});
  let registered=false,completed=null,failure=null,startedBytes,stderr='',item=null,coverageInputs=inputs.coverageInputs;
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
  const exit=await new Promise(resolve=>{
    child.on('message',message=>{try {
      if(uncertain())throw new Error('Refresh owner is interrupted');
      board.assertRefreshOwnerWrite();
      if(message?.type==='stage-register') {
        if(registered || message.runId!==runId || message.invocation!==invocation || message.scope!=='package' || message.pid!==child.pid)throw new Error('Unauthorized package stage registration');
        startedBytes=record('start-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'package',StartedAt:stamp()});registered=true;
        child.send({type:'stage-grant',runId,invocation,scope:'package',pid:child.pid,ownerPid:process.pid,rootOperation:'refresh',claimDev:claimStat.dev,claimIno:claimStat.ino,claimSHA256:digest(claim),delegationSHA256:digest(delegation),startSHA256:digest(startedBytes)});
        notify({type:'package-registered',runId,invocation,childPid:child.pid});
      } else if(message?.type==='release-child-plan') {
        if(!registered || completed || item || coverage!=='enabled' || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.scope!=='crawl-coverage' || message.destination!==reports || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||''))throw new Error('Unauthorized package child plan');
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,Scope:'package-child',ChildScope:message.scope,Destination:reports,StartedAt:stamp()});
        item={id:message.id,delegation:d,pid:null,completion:null,done:false};child.send({type:'release-child-planned',id:item.id});
        notify({type:'package-child-planned',scope:message.scope,id:item.id});
      } else if(message?.type==='release-child-register') {
        if(!item || item.pid || message.runId!==runId || message.invocation!==invocation || message.id!==item.id || message.scope!=='crawl-coverage' || !Number.isSafeInteger(message.pid) || message.pid<=0)throw new Error('Unauthorized package child registration');
        const s=record('start-'+item.id,{ParentRunId:runId,InvocationId:item.id,WriterPID:message.pid,Scope:'package-child',StartedAt:stamp()});item.pid=message.pid;
        child.send({type:'release-child-grant',id:item.id,runId,scope:'crawl-coverage',pid:item.pid,ownerPid:child.pid,rootOwnerPid:process.pid,parentInvocation:invocation,destination:reports,claimDev:claimStat.dev,claimIno:claimStat.ino,claimSHA256:digest(claim),parentDelegationSHA256:digest(delegation),parentStartSHA256:digest(startedBytes),delegationSHA256:digest(item.delegation),startSHA256:digest(s)});
        notify({type:'package-child-registered',scope:'crawl-coverage',id:item.id,childPid:item.pid});
      } else if(message?.type==='release-child-complete') {
        if(!item || item.completion || item.done || message.runId!==runId || message.invocation!==invocation || message.id!==item.id || message.pid!==item.pid || message.scope!=='crawl-coverage' || message.outcome!=='COMPLETED' || message.error!==null || !message.outputs || typeof message.outputs!=='object' || Array.isArray(message.outputs))throw new Error('Invalid package child completion');
        item.completion=message;child.send({type:'release-child-complete-ack',id:item.id});
      } else if(message?.type==='release-child-exit') {
        if(!item || item.done || !item.completion || message.runId!==runId || message.invocation!==invocation || message.id!==item.id || message.pid!==item.pid || message.code!==0 || message.signal!==null || !equal(item.completion.outputs,board.releaseChildHashes('crawl-coverage',reports)))throw new Error('Package child exit or outputs are uncertain');
        if(fs.existsSync(path.join(root,'data/catalogs/crawl/crawl-queue.json')) && fs.existsSync(path.join(jobs,'index/batch-index.json')) && Object.keys(item.completion.outputs).length!==11)throw new Error('Package coverage outputs are missing');
        coverageInputs=reportHash(coverageReports);
        record('complete-'+item.id,{ParentRunId:runId,InvocationId:item.id,ParentInvocationId:invocation,WriterPID:item.pid,Scope:'package-child',ChildScope:'crawl-coverage',Outcome:'COMPLETED',ExitCode:0,Signal:null,SHA256:item.completion.outputs,CompletedAt:stamp()});item.done=true;
        child.send({type:'release-child-exit-ack',id:item.id});notify({type:'package-child-completed',scope:'crawl-coverage',id:item.id,childPid:item.pid});
      } else if(message?.type==='stage-complete') {
        if(!registered || completed || (coverage==='enabled'?!item?.done:item!==null) || message.runId!==runId || message.invocation!==invocation || message.scope!=='package' || message.pid!==child.pid || !message.outputs || typeof message.outputs!=='object' || Array.isArray(message.outputs))throw new Error('Invalid package stage completion');
        completed=message.outputs;
      } else throw new Error('Unauthorized package stage message');
    }catch(error){failure ||= error.message;if(child.connected)child.send({type:'board-deny'},()=>{});}});
    child.on('error',error=>{failure ||= error.message;});child.on('close',(code,signal)=>resolve({code,signal}));
  });
  if(failure || uncertain() || !registered || !completed || (coverage==='enabled'?!item?.done:item!==null) || exit.code!==0 || exit.signal!==null)throw new Error(failure||`Package construction completion is uncertain: code=${exit.code} signal=${exit.signal} stderr=${stderr}`);
  board.assertRefreshOwnerWrite();
  if(!equal(inputs.public,hashes(path.join(jobs,'public'))) || !equal(inputs.index,hashes(path.join(jobs,'index'))) || !equal(inputs.batches,hashes(path.join(jobs,'batches'))) ||
      (coverage==='enabled' && !equal(inputs.coverageCatalog,fs.existsSync(coverageCatalog)?hashes(coverageCatalog):null)) ||
      inputs.release!==digest(fs.readFileSync(path.join(reports,'release-run-summary.json'))) || !equal(inputs.reports,reportHash(fixedReports)) || !equal(coverageInputs,reportHash(coverageReports)) || !equal(completed,board.packageHashes(refreshRunId)))throw new Error('Package inputs or output hashes differ');
  const plan=JSON.parse(read(path.join(stage,'candidate.json'))),names=fs.readdirSync(stage).sort();
  if(!equal(Object.keys(plan).sort(),['feedSHA256','firehose','id','owner','releaseRunId'].sort()) || !equal(plan.firehose,{mode:'link'}) ||
      !/^\d{8}-\d{4}$/.test(plan.id||'') || !equal(names,[plan.id,'candidate.json'].sort()) || plan.releaseRunId!==refreshRunId || plan.owner!==digest(feedToken) || plan.feedSHA256!==JSON.parse(read(path.join(reports,'release-run-summary.json'))).Outputs['public-job-feed-latest.json'] || await require('./package-status').packageIdentity(path.join(stage,plan.id),{packageRoot:path.dirname(stage)})!==plan.id)throw new Error('Package candidate identity differs');
  if(item && !equal(item.completion.outputs,board.releaseChildHashes('crawl-coverage',reports)))throw new Error('Package child outputs changed');
  for(const [name,hash] of Object.entries(expected))if(digest(fs.readFileSync(path.join(evidence,name)))!==hash)throw new Error('Package evidence changed: '+name);
  record('complete-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'package',Outcome:'COMPLETED',ExitCode:0,Signal:null,SHA256:completed,CompletedAt:stamp()});
  return {InvocationId:invocation,WriterPID:child.pid,Stage:stage,PackageId:plan.id,Coverage:coverage,Inputs:{...inputs,coverageInputs},SHA256:completed,Evidence:expected,Children:item?[{InvocationId:item.id,Scope:'crawl-coverage',WriterPID:item.pid,SHA256:item.completion.outputs}]:[]};
}

async function runFirstValidatorStage({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain,built,bindingPath,bindingHash,checkFeed,verifyBinding,upstream}) {
  await verifyBinding();checkFeed();
  const urlMode=process.env.PJF_R1BB_URL_VALIDATOR==='1';
  const latestMode=process.env.PJF_R1BB_LATEST_VALIDATOR==='1';
  if(latestMode&&!urlMode)throw Error('Latest fixture requires URL ownership');
  const invocation=crypto.randomUUID(),claimStat=fs.lstatSync(path.join(root,'operation.lock')),expected={};
  const record=(name,value)=>{const filename=name+'.json',bytes=durable(path.join(evidence,filename),value);expected[filename]=digest(bytes);return bytes;};
  const reports=path.join(root,'data/jobs/reports'),status=path.join(reports,'clean-broken-links-status.md'),candidate=path.join(built.Stage,built.PackageId);
  const packageRoot=path.dirname(built.Stage),packageRootStat=fs.lstatSync(packageRoot),stageStat=fs.lstatSync(built.Stage),candidateStat=fs.lstatSync(candidate);
  if([packageRootStat,stageStat,candidateStat].some(s=>!s.isDirectory()||s.isSymbolicLink()) || (!latestMode && !equal(fs.readdirSync(packageRoot).sort(),[path.basename(built.Stage)])))throw new Error('Fixture package root is not isolated');
  const protectedPackage=protectedPackageInventory(packageRoot,path.basename(built.Stage));
  const history=path.join(root,'data/jobs/history/jobs-history.duckdb'),historyLock=history+'.history-lock';
  const stderrPath=path.join(evidence,'cleanup-first-stderr-'+invocation+'.log');
  const historyDir=fs.lstatSync(path.dirname(history));
  if(!historyDir.isDirectory() || historyDir.isSymbolicLink() || fs.realpathSync(path.dirname(history))!==path.dirname(history))throw new Error('Unsafe fixture history directory');
  if(fs.existsSync(history) || fs.existsSync(historyLock))throw new Error('Fixture first validator requires an unoccupied history path');
  const validatorFiles=['test-gsheet-package-results.json','test-gsheet-package-results.md'];
  const mutableReports=new Set(['clean-broken-links-status.md',...validatorFiles]);
  const fixedReports=()=>Object.fromEntries(Object.entries(hashes(reports)).filter(([name])=>!mutableReports.has(name)));
  const expectedFixedReports=fixedReports();
  for(const file of [status,...validatorFiles.map(name=>path.join(reports,name))])if(fs.existsSync(file))throw new Error('Existing cleanup preparation output requires review: '+file);
  for(const name of fs.readdirSync(reports))if(validatorFiles.some(file=>name.startsWith('.'+file+'.') && name.endsWith('.tmp')))throw new Error('Existing validator temporary file requires review: '+name);
  const launcher=path.join(root,'launchers/Clean Broken Links.command'),launcherStat=fs.lstatSync(launcher),launcherBody=read(launcher);
  const assignment=/^PROJECT_DIR="([^"\n]+)"$/m.exec(launcherBody),launcherRoot=assignment?.[1];
  if(!launcherStat.isFile() || launcherStat.isSymbolicLink() || fs.realpathSync(launcher)!==launcher || !launcherRoot || !/^[A-Za-z0-9/._-]+$/.test(launcherRoot) || fs.realpathSync(launcherRoot)!==root)throw new Error('Unsafe fixture cleanup launcher');
  const launcherPrefix=['#!/bin/bash','set -e','',
    'export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"','',
    'PROJECT_DIR="'+launcherRoot+'"','LATEST_DIR="$PROJECT_DIR/data/jobs/gsheet-package/latest"',
    'REPORTS_DIR="$PROJECT_DIR/data/jobs/reports"','STATUS_FILE="$REPORTS_DIR/clean-broken-links-status.md"','',
    'cd "$PROJECT_DIR"','',
    '# Until the fixture cleanup launcher has an owner grant, it must not create a',
    '# status report or start package and report writers in the marked fixture.',
    'if [ "${PJF_R1BB_FIRST_VALIDATOR:-}" = "1" ]; then',
    '  if { [ -e "$PROJECT_DIR/data/jobs/.cooperative-board-pilot.json" ] || [ -L "$PROJECT_DIR/data/jobs/.cooperative-board-pilot.json" ]; } && [ "${1:-}" = "--stage-for-refresh" ] && [ "$#" -eq 1 ]; then',
    '    exec node src/scripts/build-gsheet-package.js --clean-and-promote --stage-for-refresh','  fi',
    '  echo "RECOVERY_REQUIRED: fixture cleanup marker or arguments differ" >&2','  exit 1','fi',''].join('\n');
  if(!launcherBody.startsWith(launcherPrefix))throw new Error('Fixture cleanup launcher preamble differs');
  const launcherHash=digest(launcherBody);
  const delegation=record('delegation-'+invocation,{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:null,Scope:'cleanup-first',Stage:built.Stage,Candidate:candidate,BindingPath:bindingPath,BindingSHA256:bindingHash,
    LauncherPath:launcher,LauncherSHA256:launcherHash,LauncherDevice:launcherStat.dev,LauncherInode:launcherStat.ino,ProtectedPackageInventory:protectedPackage,StatusPath:status,MarkerPath:path.join(built.Stage,'cleanup-started'),HistoryLeasePath:historyLock,ValidatorReportPaths:validatorFiles.map(name=>path.join(reports,name)),StderrPath:stderrPath,FixedReportsSHA256:expectedFixedReports,StartedAt:stamp()});
  const bindingStat=fs.lstatSync(bindingPath);
  if(!bindingStat.isFile() || bindingStat.isSymbolicLink())throw new Error('Unsafe cleanup input binding');
  // Create evidence while the claim is valid. If the claim is replaced, keep
  // the already captured bytes and stop appending instead of losing the log.
  checkFeed();foundation.durableNew(stderrPath,Buffer.alloc(0));
  const stderrFd=fs.openSync(stderrPath,'a');
  const child=spawn('/bin/bash',[launcher,'--stage-for-refresh'],{cwd:root,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,
    PJF_R1BB_FIRST_VALIDATOR:'1',PJF_STAGE_COOPERATIVE:'1',PJF_STAGE_PARENT:runId,PJF_STAGE_INVOCATION:invocation,PJF_STAGE_SCOPE:'cleanup-first',
    PJF_CLEANUP_BINDING_SHA256:bindingHash,PJF_TIMINGS_OFF:'1',FEED_RUN_ID:refreshRunId,FEED_REFRESH_TOKEN:feedToken}});
  notify({type:'cleanup-first-claimed',runId,invocation,childPid:child.pid});
  let registered=false,startedBytes,builder=null,validator=null,second=null,third=null,url=null,latest=null,completed=null,failure=null,statusHash=null,statusIdentity=null,leaseSnapshot=null;const stderr=[];
  const validStatus=()=>{const s=fs.lstatSync(status);return Boolean(statusIdentity && s.isFile() && !s.isSymbolicLink() && s.dev===statusIdentity.dev && s.ino===statusIdentity.ino && digest(read(status))===statusHash);};
  const checkHistoryLease=()=>{const s=fs.lstatSync(historyLock);if(!leaseSnapshot || !s.isFile() || s.isSymbolicLink() || s.dev!==leaseSnapshot.Device || s.ino!==leaseSnapshot.Inode || digest(fs.readFileSync(historyLock))!==leaseSnapshot.SHA256)throw new Error('Cleanup history lease changed');};
  const candidateModes=inventory=>Object.fromEntries(Object.keys(inventory).filter(name=>name.startsWith(built.PackageId+'/')).map(name=>[name,fs.lstatSync(path.join(built.Stage,name)).mode&0o7777]));
  child.stderr.on('data',chunk=>{
    const bytes=Buffer.from(chunk);stderr.push(bytes);
    try {checkFeed();let offset=0;while(offset<bytes.length)offset+=fs.writeSync(stderrFd,bytes,offset,bytes.length-offset);fs.fsyncSync(stderrFd);}
    catch(error){failure ||= error.message;}
  });
  const checkBase=()=>{
    if(uncertain())throw new Error('Refresh owner interrupted during cleanup startup');
    checkFeed();
    for(const [file,initial] of [[packageRoot,packageRootStat],[built.Stage,stageStat],[candidate,candidateStat]]){const current=fs.lstatSync(file);if(!current.isDirectory() || current.isSymbolicLink() || current.dev!==initial.dev || current.ino!==initial.ino)throw new Error('Cleanup candidate identity changed');}
    if(!equal(protectedPackageInventory(packageRoot,path.basename(built.Stage)),protectedPackage))throw new Error('Protected package entries changed');
    const currentLauncher=fs.lstatSync(launcher);
    if(!currentLauncher.isFile() || currentLauncher.isSymbolicLink() || currentLauncher.dev!==launcherStat.dev || currentLauncher.ino!==launcherStat.ino || digest(read(launcher))!==launcherHash)throw new Error('Cleanup launcher changed during startup');
    const currentBinding=fs.lstatSync(bindingPath);
    if(!currentBinding.isFile() || currentBinding.isSymbolicLink() || currentBinding.dev!==bindingStat.dev || currentBinding.ino!==bindingStat.ino || digest(fs.readFileSync(bindingPath))!==bindingHash)throw new Error('Cleanup input binding changed during startup');
    for(const inventory of upstream)for(const [name,hash] of Object.entries(inventory)){
      const file=path.join(evidence,name),s=fs.lstatSync(file);
      if(!s.isFile() || s.isSymbolicLink() || digest(fs.readFileSync(file))!==hash)throw new Error('Upstream evidence changed: '+name);
    }
    for(const [name,hash] of Object.entries(expected))if(digest(fs.readFileSync(path.join(evidence,name)))!==hash)throw new Error('Cleanup evidence changed: '+name);
    if(latestMode){const names=fs.readdirSync(evidence).filter(name=>/^(?:delegation|start|complete)-[a-f0-9-]+\.json$/.test(name)).sort(),allowed=[...upstream.flatMap(inventory=>Object.keys(inventory)),...Object.keys(expected)].sort();if(!equal(names,allowed))throw Error('Cleanup evidence inventory changed');}
    if(url && (digest(fs.readFileSync(url.inputPath))!==digest(url.input) || Object.entries({...url.firstReports,...url.saved}).some(([file,hash])=>digest(fs.readFileSync(file))!==hash)))throw new Error('Saved URL input evidence changed');
    if(latestMode&&url?.done&&!equal(candidateModes(url.outputs),url.candidateModes))throw Error('Cleaned candidate modes changed');
    if(latest && Object.entries(latest.secondReports).some(([file,hash])=>digest(fs.readFileSync(file))!==hash))throw new Error('Saved second-validator reports changed');
    if(latest?.done)for(const [name,mode] of Object.entries(latest.mapping.LatestModes))if((fs.lstatSync(path.join(built.Stage,name)).mode&0o7777)!==mode)throw Error('Staged latest mode changed: '+name);
    if(!equal(built.Inputs.public,hashes(path.join(root,'data/jobs/public'))) || !equal(built.Inputs.index,hashes(path.join(root,'data/jobs/index'))) || !equal(built.Inputs.batches,hashes(path.join(root,'data/jobs/batches'))) || !equal(expectedFixedReports,fixedReports()))throw new Error('Cleanup input sources or unrelated reports changed');
  };
  const prepared={...built.SHA256,'cleanup-started':digest(built.PackageId)};
  const exit=await new Promise(resolve=>{
    child.on('message',message=>{try {
      checkBase();
      if(message?.type==='stage-register') {
        if(registered || message.runId!==runId || message.invocation!==invocation || message.scope!=='cleanup-first' || message.pid!==child.pid || !equal(board.packageHashes(refreshRunId),built.SHA256))throw new Error('Unauthorized cleanup launcher registration');
        startedBytes=record('start-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'cleanup-first',StartedAt:stamp()});registered=true;
        child.send({type:'stage-grant',runId,invocation,scope:'cleanup-first',pid:child.pid,ownerPid:process.pid,rootOperation:'refresh',claimDev:claimStat.dev,claimIno:claimStat.ino,claimSHA256:digest(claim),delegationSHA256:digest(delegation),startSHA256:digest(startedBytes)});
        notify({type:'cleanup-first-registered',runId,invocation,childPid:child.pid});
      } else if(message?.type==='cleanup-builder-register') {
        if(!registered || builder || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.stage!==built.Stage || message.bindingSHA256!==bindingHash || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || !equal(board.packageHashes(refreshRunId),built.SHA256))throw new Error('Unauthorized cleanup builder registration');
        const s=fs.lstatSync(status),body=read(status);
        const lines=body.split('\n'),match=/^Started: (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC$/.exec(lines[2]||'');
        const observed=match?Date.parse(match[1].replace(' ','T')+':00Z'):NaN,started=Date.parse(JSON.parse(startedBytes).StartedAt);
        if(!s.isFile()||s.isSymbolicLink()||lines.length!==6 || lines[0]!=='# Clean Broken Links Status' || lines[1]!=='' || !match || lines[3]!=='' ||
            lines[4]!=='- Latest package destination: '+path.join(root,'data/jobs/gsheet-package/latest') || lines[5]!=='' || !Number.isFinite(observed) || observed>started+60000 || observed<started-60000)throw new Error('Cleanup status output differs');
        statusHash=digest(body);statusIdentity={dev:s.dev,ino:s.ino};
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,Scope:'cleanup-first-builder',Stage:built.Stage,BindingSHA256:bindingHash,StatusSHA256:statusHash,StartedAt:stamp()});
        const start=record('start-'+message.id,{ParentRunId:runId,InvocationId:message.id,WriterPID:child.pid,Scope:'cleanup-first-builder',StartedAt:stamp()});
        builder={id:message.id,delegation:d,start,complete:false};child.send({type:'cleanup-builder-grant',id:builder.id,pid:child.pid,stage:built.Stage,bindingSHA256:bindingHash,delegationSHA256:digest(d),startSHA256:digest(start)});
        notify({type:'cleanup-builder-registered',runId,invocation,id:builder.id,childPid:child.pid});
      } else if(message?.type==='cleanup-url-register') {
        if(!urlMode || url || !validator?.done || !builder || builder.complete || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.candidate!==candidate || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || !equal(board.packageHashes(refreshRunId),prepared) || !validStatus() || !equal(validator.completion.outputs,board.releaseChildHashes('first-validator',reports)))throw new Error('Unauthorized URL cleanup registration');
        const firstPath=path.join(evidence,'complete-'+validator.id+'.json'),firstBytes=fs.readFileSync(firstPath),firstHash=digest(firstBytes);
        if(firstHash!==expected[path.basename(firstPath)])throw new Error('First validator receipt changed');
        const ls=fs.lstatSync(historyLock);
        if(!leaseSnapshot || !ls.isFile() || ls.isSymbolicLink() || ls.dev!==leaseSnapshot.Device || ls.ino!==leaseSnapshot.Inode || digest(fs.readFileSync(historyLock))!==leaseSnapshot.SHA256)throw new Error('Cleanup history lease changed');
        const upload=fs.readFileSync(path.join(candidate,'01_good_documentation_jobs.csv'));
        const inputPath=path.join(evidence,'cleanup-url-input-'+message.id+'.csv');foundation.durableNew(inputPath,upload);
        const savedDir=path.join(evidence,'cleanup-url-before-'+message.id);fs.mkdirSync(savedDir,{mode:0o700});
        const before={},saved={};for(const [name,hash] of Object.entries(prepared))if(name.startsWith(built.PackageId+'/') && name!==built.PackageId+'/') {
          const leaf=name.slice(built.PackageId.length+1);if(!leaf || leaf.includes('/') || leaf.includes('\\'))throw new Error('Unsupported URL input path');
          const bytes=fs.readFileSync(path.join(candidate,leaf));if(digest(bytes)!==hash)throw new Error('URL input changed');
          foundation.durableNew(path.join(savedDir,leaf),bytes);before[leaf]=bytes;saved[path.join(savedDir,leaf)]=hash;
        }
        const firstReports={};for(const name of validatorFiles){const source=path.join(reports,name),bytes=fs.readFileSync(source),target=path.join(evidence,'first-validator-'+message.id+'-'+name);if(digest(bytes)!==validator.completion.outputs[path.relative(root,source)])throw new Error('First validator report changed');foundation.durableNew(target,bytes);firstReports[target]=digest(bytes);}
        const mutable=['01_good_documentation_jobs.csv','00_start_here.csv','public-schema.json','employment-type-coverage.json','EMPLOYMENT_TYPE_IMPORT.md','gsheet-package-manifest.json','gsheet-package-manifest.csv'];
        const created=['01_good_documentation_jobs-before-url-prune.csv','01_good_documentation_jobs-url-review.csv','01_good_documentation_jobs-url-failures.csv','01_good_documentation_jobs-url-check-summary.json','01_good_documentation_jobs-url-check-summary.md'];
        for(const name of created)if(fs.existsSync(path.join(candidate,name)))throw new Error('Existing URL output requires review: '+name);
        if(!equal(board.packageHashes(refreshRunId),prepared))throw new Error('URL cleanup input changed during authorization');
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,Scope:'cleanup-url',WriterPID:child.pid,Candidate:candidate,CandidateDevice:candidateStat.dev,CandidateInode:candidateStat.ino,BindingSHA256:bindingHash,FirstValidatorInvocationId:validator.id,FirstValidatorSHA256:firstHash,FirstValidatorReports:firstReports,InputSHA256:prepared,InputCopy:inputPath,InputCopySHA256:digest(upload),SavedInputSHA256:saved,HistoryLease:leaseSnapshot,MutablePaths:mutable.map(name=>path.join(candidate,name)),CreatedPaths:created.map(name=>path.join(candidate,name)),TemporaryDirectoryPattern:path.join(candidate,'.prune-<random>'),TemporaryDirectoryMembers:mutable,TemporaryFilePatterns:created.filter(name=>name!=='01_good_documentation_jobs-before-url-prune.csv').map(name=>path.join(candidate,'.'+name+'.'+child.pid+'.<epoch>.tmp')),StartedAt:stamp()});
        const s=record('start-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,Scope:'cleanup-url',WriterPID:child.pid,StartedAt:stamp()});
        url={id:message.id,delegation:d,start:s,input:upload,inputPath,before,saved,firstReports,done:false,outputs:null};
        child.send({type:'cleanup-url-grant',id:url.id,pid:child.pid,runId,invocation,builderId:builder.id,candidate,first:validator.id,firstSHA256:firstHash,delegationSHA256:digest(d),startSHA256:digest(s)});notify({type:'cleanup-url-registered',runId,id:url.id,childPid:child.pid,candidate});
      } else if(message?.type==='cleanup-url-complete') {
        if(!urlMode || !url || url.done || message.runId!==runId || message.invocation!==invocation || message.id!==url.id || message.pid!==child.pid || message.candidate!==candidate)throw new Error('Invalid URL cleanup completion');
        checkHistoryLease();
        if(digest(fs.readFileSync(url.inputPath))!==digest(url.input) || Object.entries({...url.firstReports,...url.saved}).some(([file,hash])=>digest(fs.readFileSync(file))!==hash))throw new Error('URL input or first-validator evidence changed');
        const after=board.packageHashes(refreshRunId),prefix=built.PackageId+'/',beforeFiles={},afterFiles={};
        for(const [name,hash] of Object.entries(prepared))if(name.startsWith(prefix)&&name!==prefix)beforeFiles[name.slice(prefix.length)]=hash;
        for(const [name,hash] of Object.entries(after))if(name.startsWith(prefix)&&name!==prefix)afterFiles[name.slice(prefix.length)]=hash;
        if(after['candidate.json']!==prepared['candidate.json'] || after['cleanup-started']!==prepared['cleanup-started'] || after[prefix]!=='directory' || Object.keys(after).some(name=>name!=='candidate.json'&&name!=='cleanup-started'&&!name.startsWith(prefix)))throw new Error('URL cleanup changed stage identity');
        const helper=require('../../prototypes/cooperative-operation-ownership/cleanup-transition-evidence');
        const transition=helper.verifyUrlTransition(beforeFiles,afterFiles),stem='01_good_documentation_jobs';
        const bytes=name=>fs.readFileSync(path.join(candidate,name));
        const rows=helper.verifyUrlRows(url.input,bytes(stem+'-before-url-prune.csv'),bytes(stem+'.csv'),bytes(stem+'-url-review.csv'),bytes(stem+'-url-failures.csv'),bytes(stem+'-url-check-summary.json'));
        const afterBytes=Object.fromEntries(Object.keys(afterFiles).map(name=>[name,bytes(name)]));
        const metadata=helper.verifyUrlMetadata(url.before,afterBytes);
        const summary=JSON.parse(bytes(stem+'-url-check-summary.json'));
        for(const [key,suffix] of Object.entries({InputPath:'.csv',ReviewCsv:'-url-review.csv',FailuresCsv:'-url-failures.csv',SummaryMarkdown:'-url-check-summary.md',BackupCsv:'-before-url-prune.csv'}))if(summary[key]!==path.join(root,'data/jobs/gsheet-package',built.PackageId,stem+suffix))throw new Error('Rebased URL summary path differs');
        if(!bytes(stem+'-url-check-summary.md').equals(Buffer.from(require('../scripts/check-gsheet-url-health').buildSummaryMarkdown(summary))))throw new Error('URL summary markdown differs');
        url.outputs=after;url.transition=transition;url.rows=rows;url.metadata=metadata;if(latestMode)url.candidateModes=candidateModes(after);
        record('complete-'+url.id,{ParentRunId:runId,InvocationId:url.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,Scope:'cleanup-url',WriterPID:child.pid,Outcome:'COMPLETED',InputSHA256:prepared,SHA256:after,Transition:transition,Rows:rows,Metadata:metadata,...(latestMode?{CandidateModes:url.candidateModes}:{}),CompletedAt:stamp()});
        url.done=true;child.send({type:'cleanup-url-ack',id:url.id});notify({type:'cleanup-url-completed',runId,id:url.id,childPid:child.pid});
      } else if(message?.type==='cleanup-latest-register') {
        const destination=path.join(built.Stage,'latest');
        if(!latestMode || latest || !url?.done || !second?.done || !builder || builder.complete || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.destination!==destination || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || !equal(board.packageHashes(refreshRunId),url.outputs) || !validStatus() || !equal(second.completion.outputs,board.releaseChildHashes('second-validator',reports)))throw Error('Unauthorized latest preparation registration');
        try{fs.lstatSync(destination);throw Error('Existing staged latest requires review');}catch(error){if(error.code!=='ENOENT')throw error;}
        checkHistoryLease();
        const secondBytes=fs.readFileSync(path.join(evidence,'complete-'+second.id+'.json')),secondHash=digest(secondBytes);
        if(secondHash!==expected['complete-'+second.id+'.json'])throw Error('Second validator receipt changed');
        const secondReports={};for(const name of validatorFiles){const source=path.join(reports,name),bytes=fs.readFileSync(source),target=path.join(evidence,'second-validator-'+message.id+'-'+name);if(digest(bytes)!==second.completion.outputs[path.relative(root,source)])throw Error('Second validator report changed');foundation.durableNew(target,bytes);secondReports[target]=digest(bytes);}
        const mapping=require('../../prototypes/cooperative-operation-ownership/latest-preparation-evidence').expectedLatest(built.Stage,built.PackageId,url.outputs,built.Inputs.public['public-job-feed-latest.csv']);
        if(mapping.Destination!==destination || !equal(mapping.CandidateModes,url.candidateModes) || !equal(board.packageHashes(refreshRunId),url.outputs))throw Error('Latest preparation input changed during authorization');
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,Scope:'cleanup-latest',WriterPID:child.pid,Destination:destination,Candidate:candidate,CandidateDevice:candidateStat.dev,CandidateInode:candidateStat.ino,SecondValidatorInvocationId:second.id,SecondValidatorSHA256:secondHash,SecondValidatorReports:secondReports,UrlInvocationId:url.id,UrlReceiptSHA256:expected['complete-'+url.id+'.json'],InputSHA256:url.outputs,CandidateModes:url.candidateModes,ExpectedSHA256:mapping.StageSHA256,ExpectedModes:mapping.LatestModes,PermittedPaths:Object.keys(mapping.StageSHA256).filter(name=>name.startsWith('latest/')&&name!=='latest/').map(name=>path.join(built.Stage,name)),FirehosePath:mapping.FirehosePath,FirehoseSHA256:mapping.FirehoseSHA256,Excluded:mapping.Excluded,HistoryLease:leaseSnapshot,TemporaryFilePatterns:['README_GSHEET_PACKAGE.md','gsheet-package-manifest.csv','gsheet-package-manifest.json'].map(name=>path.join(destination,'.'+name+'.'+child.pid+'.<epoch>.tmp')),StartedAt:stamp()});
        const s=record('start-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,Scope:'cleanup-latest',WriterPID:child.pid,StartedAt:stamp()});
        latest={id:message.id,delegation:d,start:s,destination,mapping,secondReports,done:false,outputs:null};
        child.send({type:'cleanup-latest-grant',id:latest.id,pid:child.pid,scope:'cleanup-latest',runId,invocation,builderId:builder.id,destination,second:second.id,secondSHA256:secondHash,delegationSHA256:digest(d),startSHA256:digest(s)});notify({type:'cleanup-latest-registered',runId,id:latest.id,childPid:child.pid,destination});
      } else if(message?.type==='cleanup-latest-complete') {
        if(!latestMode || !latest || latest.done || message.runId!==runId || message.invocation!==invocation || message.id!==latest.id || message.pid!==child.pid || message.destination!==latest.destination)throw Error('Invalid latest preparation completion');
        checkHistoryLease();const ls=fs.lstatSync(latest.destination);if(!ls.isDirectory()||ls.isSymbolicLink()||fs.realpathSync(latest.destination)!==latest.destination)throw Error('Unsafe staged latest directory');
        const current=board.packageHashes(refreshRunId),mapping=require('../../prototypes/cooperative-operation-ownership/latest-preparation-evidence').expectedLatest(built.Stage,built.PackageId,url.outputs,built.Inputs.public['public-job-feed-latest.csv']);
        if(!equal(mapping,latest.mapping)||!equal(current,mapping.StageSHA256))throw Error('Staged latest differs from expected candidate mapping');
        for(const [name,mode] of Object.entries(mapping.LatestModes))if((fs.lstatSync(path.join(built.Stage,name)).mode&0o7777)!==mode)throw Error('Staged latest mode differs: '+name);
        latest.outputs=current;latest.identity={dev:ls.dev,ino:ls.ino};
        record('complete-'+latest.id,{ParentRunId:runId,InvocationId:latest.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,Scope:'cleanup-latest',WriterPID:child.pid,Outcome:'COMPLETED',Destination:latest.destination,DestinationDevice:ls.dev,DestinationInode:ls.ino,InputSHA256:url.outputs,SHA256:current,Modes:mapping.LatestModes,SecondValidatorInvocationId:second.id,SecondValidatorSHA256:expected['complete-'+second.id+'.json'],CompletedAt:stamp()});
        latest.done=true;child.send({type:'cleanup-latest-ack',id:latest.id});notify({type:'cleanup-latest-completed',runId,id:latest.id,childPid:child.pid,destination:latest.destination});
      } else if(message?.type==='release-child-plan' && message.scope==='third-validator') {
        if(!latestMode || !latest?.done || third || !builder || builder.complete || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.destination!==reports || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || !equal(board.packageHashes(refreshRunId),latest.outputs) || !validStatus())throw Error('Unauthorized third validator plan');
        checkHistoryLease();const ls=fs.lstatSync(latest.destination);if(ls.dev!==latest.identity.dev||ls.ino!==latest.identity.ino||!ls.isDirectory()||ls.isSymbolicLink())throw Error('Staged latest identity changed');
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,Scope:'cleanup-first-child',ChildScope:'third-validator',Destination:reports,Candidate:latest.destination,InputSHA256:latest.outputs,LatestInvocationId:latest.id,LatestReceiptSHA256:expected['complete-'+latest.id+'.json'],HistoryLease:leaseSnapshot,StartedAt:stamp()});
        third={id:message.id,delegation:d,pid:null,completion:null,done:false};child.send({type:'release-child-planned',id:third.id});notify({type:'third-validator-planned',runId,id:third.id});
      } else if(message?.type==='release-child-register' && message.scope==='third-validator') {
        if(!third || third.pid || message.runId!==runId || message.invocation!==invocation || message.id!==third.id || !Number.isSafeInteger(message.pid) || message.pid<=0 || !equal(board.packageHashes(refreshRunId),latest.outputs))throw Error('Unauthorized third validator registration');
        const ls=fs.lstatSync(latest.destination);if(!ls.isDirectory()||ls.isSymbolicLink()||ls.dev!==latest.identity.dev||ls.ino!==latest.identity.ino)throw Error('Staged latest identity changed');
        const s=record('start-'+third.id,{ParentRunId:runId,InvocationId:third.id,WriterPID:message.pid,Scope:'cleanup-first-child',TemporaryPathPatterns:validatorFiles.map(name=>path.join(reports,'.'+name+'.'+message.pid+'.<epoch>.tmp')),StartedAt:stamp()});third.pid=message.pid;
        child.send({type:'release-child-grant',id:third.id,runId,scope:'third-validator',pid:third.pid,ownerPid:child.pid,rootOwnerPid:process.pid,parentInvocation:invocation,destination:reports,candidate:latest.destination,claimDev:claimStat.dev,claimIno:claimStat.ino,claimSHA256:digest(claim),parentDelegationSHA256:digest(delegation),parentStartSHA256:digest(startedBytes),delegationSHA256:digest(third.delegation),startSHA256:digest(s),builderInvocation:builder.id,builderDelegationSHA256:digest(builder.delegation),builderStartSHA256:digest(builder.start)});
        notify({type:'third-validator-registered',runId,id:third.id,childPid:third.pid});
      } else if(message?.type==='release-child-complete' && message.scope==='third-validator') {
        if(!third || third.completion || third.done || message.runId!==runId || message.invocation!==invocation || message.id!==third.id || message.pid!==third.pid || message.outcome!=='COMPLETED' || message.error!==null || !message.outputs || typeof message.outputs!=='object' || Array.isArray(message.outputs))throw Error('Invalid third validator completion');
        third.completion=message;child.send({type:'release-child-complete-ack',id:third.id});
      } else if(message?.type==='release-child-exit' && third && message.id===third.id) {
        if(third.done || !third.completion || message.runId!==runId || message.invocation!==invocation || message.pid!==third.pid || message.code!==0 || message.signal!==null || !equal(third.completion.outputs,board.releaseChildHashes('third-validator',reports)) || Object.keys(third.completion.outputs).length!==2 || !equal(board.packageHashes(refreshRunId),latest.outputs))throw Error('Third validator exit or outputs differ');
        checkHistoryLease();const ls=fs.lstatSync(latest.destination);if(!ls.isDirectory()||ls.isSymbolicLink()||ls.dev!==latest.identity.dev||ls.ino!==latest.identity.ino)throw Error('Staged latest identity changed');
        const validation=JSON.parse(read(path.join(reports,'test-gsheet-package-results.json')));
        if(!['PASS','WARN'].includes(validation.Status)||validation.PackageDir!==latest.destination||validation.PackageRun!==built.PackageId||validation.CopyConsistency!=='PASS'||!Array.isArray(validation.Failures)||validation.Failures.length||validation.GoodDocumentationJobsRows!==url.rows.KeptRows)throw Error('Third validator result identity differs');
        record('complete-'+third.id,{ParentRunId:runId,InvocationId:third.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,WriterPID:third.pid,Scope:'cleanup-first-child',ChildScope:'third-validator',Outcome:'COMPLETED',ExitCode:0,Signal:null,InputSHA256:latest.outputs,SHA256:third.completion.outputs,LatestInvocationId:latest.id,LatestReceiptSHA256:expected['complete-'+latest.id+'.json'],CompletedAt:stamp()});third.done=true;
        child.send({type:'release-child-exit-ack',id:third.id});notify({type:'third-validator-completed',runId,id:third.id,childPid:third.pid});
      } else if(message?.type==='release-child-plan' && message.scope==='second-validator') {
        if(!urlMode || !url?.done || second || !builder || builder.complete || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.destination!==reports || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || !equal(board.packageHashes(refreshRunId),url.outputs) || !validStatus())throw new Error('Unauthorized second validator plan');
        checkHistoryLease();
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,Scope:'cleanup-first-child',ChildScope:'second-validator',Destination:reports,Candidate:candidate,InputSHA256:url.outputs,UrlInvocationId:url.id,UrlReceiptSHA256:expected['complete-'+url.id+'.json'],HistoryLease:leaseSnapshot,StartedAt:stamp()});
        second={id:message.id,delegation:d,pid:null,completion:null,done:false};child.send({type:'release-child-planned',id:second.id});notify({type:'second-validator-planned',runId,id:second.id});
      } else if(message?.type==='release-child-register' && message.scope==='second-validator') {
        if(!second || second.pid || message.runId!==runId || message.invocation!==invocation || message.id!==second.id || !Number.isSafeInteger(message.pid) || message.pid<=0 || !equal(board.packageHashes(refreshRunId),url.outputs))throw new Error('Unauthorized second validator registration');
        const s=record('start-'+second.id,{ParentRunId:runId,InvocationId:second.id,WriterPID:message.pid,Scope:'cleanup-first-child',TemporaryPathPatterns:validatorFiles.map(name=>path.join(reports,'.'+name+'.'+message.pid+'.<epoch>.tmp')),StartedAt:stamp()});second.pid=message.pid;
        child.send({type:'release-child-grant',id:second.id,runId,scope:'second-validator',pid:second.pid,ownerPid:child.pid,rootOwnerPid:process.pid,parentInvocation:invocation,destination:reports,candidate,claimDev:claimStat.dev,claimIno:claimStat.ino,claimSHA256:digest(claim),parentDelegationSHA256:digest(delegation),parentStartSHA256:digest(startedBytes),delegationSHA256:digest(second.delegation),startSHA256:digest(s),builderInvocation:builder.id,builderDelegationSHA256:digest(builder.delegation),builderStartSHA256:digest(builder.start)});
        notify({type:'second-validator-registered',runId,id:second.id,childPid:second.pid});
      } else if(message?.type==='release-child-complete' && message.scope==='second-validator') {
        if(!second || second.completion || second.done || message.runId!==runId || message.invocation!==invocation || message.id!==second.id || message.pid!==second.pid || message.outcome!=='COMPLETED' || message.error!==null || !message.outputs || typeof message.outputs!=='object' || Array.isArray(message.outputs))throw new Error('Invalid second validator completion');
        second.completion=message;child.send({type:'release-child-complete-ack',id:second.id});
      } else if(message?.type==='release-child-exit' && second && message.id===second.id) {
        if(second.done || !second.completion || message.runId!==runId || message.invocation!==invocation || message.pid!==second.pid || message.code!==0 || message.signal!==null || !equal(second.completion.outputs,board.releaseChildHashes('second-validator',reports)) || Object.keys(second.completion.outputs).length!==2 || !equal(board.packageHashes(refreshRunId),url.outputs))throw new Error('Second validator exit or outputs differ');
        const ls=fs.lstatSync(historyLock);if(!ls.isFile() || ls.isSymbolicLink() || ls.dev!==leaseSnapshot.Device || ls.ino!==leaseSnapshot.Inode || digest(fs.readFileSync(historyLock))!==leaseSnapshot.SHA256)throw new Error('Cleanup history lease changed');
        const validation=JSON.parse(read(path.join(reports,'test-gsheet-package-results.json')));
        if(!['PASS','WARN'].includes(validation.Status) || validation.PackageDir!==candidate || validation.PackageRun!==built.PackageId || !Array.isArray(validation.Failures) || validation.Failures.length || validation.GoodDocumentationJobsRows!==url.rows.KeptRows)throw new Error('Second validator result identity differs');
        record('complete-'+second.id,{ParentRunId:runId,InvocationId:second.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,WriterPID:second.pid,Scope:'cleanup-first-child',ChildScope:'second-validator',Outcome:'COMPLETED',ExitCode:0,Signal:null,InputSHA256:url.outputs,SHA256:second.completion.outputs,UrlInvocationId:url.id,UrlReceiptSHA256:expected['complete-'+url.id+'.json'],...(latestMode?{CandidateModes:url.candidateModes}:{}),CompletedAt:stamp()});second.done=true;
        child.send({type:'release-child-exit-ack',id:second.id});notify({type:'second-validator-completed',runId,id:second.id,childPid:second.pid});
      } else if(message?.type==='release-child-plan') {
        if(!builder || builder.complete || validator || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.scope!=='first-validator' || message.destination!==reports || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.id||'') || !equal(board.packageHashes(refreshRunId),prepared) || !validStatus())throw new Error('Unauthorized first validator plan');
        const leaseStat=fs.lstatSync(historyLock),leaseBytes=fs.readFileSync(historyLock),lease=JSON.parse(leaseBytes);
        if(!leaseStat.isFile() || leaseStat.isSymbolicLink() || lease.pid!==child.pid || typeof lease.nonce!=='string' || !lease.nonce)throw new Error('Cleanup history lease differs');
        leaseSnapshot={Path:historyLock,SHA256:digest(leaseBytes),Device:leaseStat.dev,Inode:leaseStat.ino};
        const d=record('delegation-'+message.id,{ParentRunId:runId,InvocationId:message.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,Scope:'cleanup-first-child',ChildScope:'first-validator',Destination:reports,Candidate:candidate,InputSHA256:prepared,HistoryLease:leaseSnapshot,StartedAt:stamp()});
        validator={id:message.id,delegation:d,pid:null,completion:null,done:false};child.send({type:'release-child-planned',id:validator.id});notify({type:'first-validator-planned',runId,id:validator.id});
      } else if(message?.type==='release-child-register') {
        if(!validator || validator.pid || message.runId!==runId || message.invocation!==invocation || message.id!==validator.id || message.scope!=='first-validator' || !Number.isSafeInteger(message.pid) || message.pid<=0 || !equal(board.packageHashes(refreshRunId),prepared))throw new Error('Unauthorized first validator registration');
        const tempPatterns=validatorFiles.map(name=>path.join(reports,'.'+name+'.'+message.pid+'.<epoch>.tmp'));
        const s=record('start-'+validator.id,{ParentRunId:runId,InvocationId:validator.id,WriterPID:message.pid,Scope:'cleanup-first-child',TemporaryPathPatterns:tempPatterns,StartedAt:stamp()});validator.pid=message.pid;
        child.send({type:'release-child-grant',id:validator.id,runId,scope:'first-validator',pid:validator.pid,ownerPid:child.pid,rootOwnerPid:process.pid,parentInvocation:invocation,destination:reports,candidate,
          claimDev:claimStat.dev,claimIno:claimStat.ino,claimSHA256:digest(claim),parentDelegationSHA256:digest(delegation),parentStartSHA256:digest(startedBytes),delegationSHA256:digest(validator.delegation),startSHA256:digest(s),
          builderInvocation:builder.id,builderDelegationSHA256:digest(builder.delegation),builderStartSHA256:digest(builder.start)});
        notify({type:'first-validator-registered',runId,id:validator.id,childPid:validator.pid});
      } else if(message?.type==='release-child-complete') {
        if(!validator || validator.completion || validator.done || message.runId!==runId || message.invocation!==invocation || message.id!==validator.id || message.pid!==validator.pid || message.scope!=='first-validator' || message.outcome!=='COMPLETED' || message.error!==null || !message.outputs || typeof message.outputs!=='object' || Array.isArray(message.outputs))throw new Error('Invalid first validator completion');
        validator.completion=message;child.send({type:'release-child-complete-ack',id:validator.id});
      } else if(message?.type==='release-child-exit') {
        if(!validator || validator.done || !validator.completion || message.runId!==runId || message.invocation!==invocation || message.id!==validator.id || message.pid!==validator.pid || message.code!==0 || message.signal!==null || !equal(validator.completion.outputs,board.releaseChildHashes('first-validator',reports)) || Object.keys(validator.completion.outputs).length!==2 || !equal(board.packageHashes(refreshRunId),prepared))throw new Error('First validator exit or outputs differ');
        const ls=fs.lstatSync(historyLock);
        if(!leaseSnapshot || !ls.isFile() || ls.isSymbolicLink() || ls.dev!==leaseSnapshot.Device || ls.ino!==leaseSnapshot.Inode || digest(fs.readFileSync(historyLock))!==leaseSnapshot.SHA256)throw new Error('Cleanup history lease changed');
        const validation=JSON.parse(read(path.join(reports,'test-gsheet-package-results.json')));
        if(!['PASS','WARN'].includes(validation.Status) || validation.PackageDir!==candidate || validation.PackageRun!==built.PackageId || !Array.isArray(validation.Failures) || validation.Failures.length || validation.GoodDocumentationJobsRows<25)throw new Error('First validator result identity differs');
        record('complete-'+validator.id,{ParentRunId:runId,InvocationId:validator.id,ParentInvocationId:invocation,ParentBuilderInvocationId:builder.id,WriterPID:validator.pid,Scope:'cleanup-first-child',Outcome:'COMPLETED',ExitCode:0,Signal:null,InputSHA256:prepared,SHA256:validator.completion.outputs,CompletedAt:stamp()});validator.done=true;
        child.send({type:'release-child-exit-ack',id:validator.id});notify({type:'first-validator-completed',runId,id:validator.id,childPid:validator.pid});
      } else if(message?.type==='cleanup-builder-complete') {
        if(!builder || builder.complete || !validator?.done || (urlMode && (!url?.done || !second?.done)) || (latestMode&&(!latest?.done||!third?.done)) || message.runId!==runId || message.invocation!==invocation || message.id!==builder.id || message.pid!==child.pid || message.stage!==built.Stage || !equal(board.packageHashes(refreshRunId),latestMode?latest.outputs:urlMode?url.outputs:prepared))throw new Error('Invalid cleanup builder completion');
        builder.complete=true;child.send({type:'cleanup-builder-ack',id:builder.id});
      } else if(message?.type==='stage-complete') {
        if(!registered || !builder?.complete || !validator?.done || (urlMode && (!url?.done || !second?.done)) || (latestMode&&(!latest?.done||!third?.done)) || completed || message.runId!==runId || message.invocation!==invocation || message.scope!=='cleanup-first' || message.pid!==child.pid || !equal(message.outputs,latestMode?latest.outputs:urlMode?url.outputs:prepared))throw new Error('Invalid cleanup launcher completion');
        completed=message.outputs;
      } else throw new Error('Unauthorized cleanup startup message');
    }catch(error){failure ||= error.message;if(child.connected)child.send({type:'board-deny'},()=>{});}});
    child.on('error',error=>{failure ||= error.message;});child.on('close',(code,signal)=>resolve({code,signal}));
  });
  const stderrBytes=Buffer.concat(stderr);
  fs.fsyncSync(stderrFd);fs.closeSync(stderrFd);checkFeed();
  const stderrStat=fs.lstatSync(stderrPath);
  if(!stderrStat.isFile() || stderrStat.isSymbolicLink() || digest(fs.readFileSync(stderrPath))!==digest(stderrBytes))throw new Error('Cleanup stderr evidence differs');
  if(failure || uncertain() || !registered || !builder?.complete || !validator?.done || (urlMode && (!url?.done || !second?.done)) || (latestMode&&(!latest?.done||!third?.done)) || !completed || exit.code!==0 || exit.signal!==null)throw new Error(failure||`Cleanup validator completion is uncertain: code=${exit.code} signal=${exit.signal}`);
  checkBase();
  if(fs.existsSync(history) || fs.existsSync(historyLock) || !equal(board.packageHashes(refreshRunId),latestMode?latest.outputs:urlMode?url.outputs:prepared) || !validStatus() || !equal(latestMode?third.completion.outputs:urlMode?second.completion.outputs:validator.completion.outputs,board.releaseChildHashes(latestMode?'third-validator':urlMode?'second-validator':'first-validator',reports)))throw new Error('Cleanup startup outputs or history lease changed');
  for(const [name,hash] of Object.entries(expected))if(digest(fs.readFileSync(path.join(evidence,name)))!==hash)throw new Error('Cleanup startup evidence changed: '+name);
  record('complete-'+builder.id,{ParentRunId:runId,InvocationId:builder.id,ParentInvocationId:invocation,WriterPID:child.pid,Scope:'cleanup-first-builder',Outcome:latestMode?'PRE_PROMOTION':urlMode?'PRE_THIRD_VALIDATOR':'PRE_URL_ONLY',ExitCode:0,Signal:null,SHA256:latestMode?latest.outputs:urlMode?url.outputs:prepared,CompletedAt:stamp()});
  record('complete-'+invocation,{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'cleanup-first',Outcome:latestMode?'PRE_PROMOTION':urlMode?'PRE_THIRD_VALIDATOR':'PRE_URL_ONLY',ExitCode:0,Signal:null,SHA256:latestMode?latest.outputs:urlMode?url.outputs:prepared,CompletedAt:stamp()});
  return {InvocationId:invocation,LauncherPID:child.pid,BuilderInvocationId:builder.id,BuilderPID:child.pid,ValidatorInvocationId:validator.id,ValidatorPID:validator.pid,
    LauncherPath:launcher,LauncherSHA256:launcherHash,LauncherDevice:launcherStat.dev,LauncherInode:launcherStat.ino,Stage:built.Stage,PackageRootDevice:packageRootStat.dev,PackageRootInode:packageRootStat.ino,ProtectedPackageInventory:protectedPackage,StageDevice:stageStat.dev,StageInode:stageStat.ino,CandidateDevice:candidateStat.dev,CandidateInode:candidateStat.ino,PreparationSHA256:prepared,StatusPath:status,StatusSHA256:statusHash,StatusDevice:statusIdentity.dev,StatusInode:statusIdentity.ino,ValidatorSHA256:validator.completion.outputs,HistoryLease:leaseSnapshot,BindingDevice:bindingStat.dev,BindingInode:bindingStat.ino,StderrPath:stderrPath,StderrSHA256:digest(stderrBytes),StderrDevice:stderrStat.dev,StderrInode:stderrStat.ino,Evidence:expected,
    ...(urlMode?{UrlInvocationId:url.id,UrlInputPath:url.inputPath,UrlInputSHA256:digest(url.input),UrlSavedInputSHA256:url.saved,FirstValidatorReports:url.firstReports,UrlSHA256:url.outputs,UrlTransition:url.transition,UrlRows:url.rows,UrlMetadata:url.metadata,SecondValidatorInvocationId:second.id,SecondValidatorPID:second.pid,SecondValidatorSHA256:second.completion.outputs}:{}),
    ...(latestMode?{LatestInvocationId:latest.id,LatestPath:latest.destination,LatestDevice:latest.identity.dev,LatestInode:latest.identity.ino,LatestSHA256:latest.outputs,LatestMapping:latest.mapping,SecondValidatorReports:latest.secondReports,ThirdValidatorInvocationId:third.id,ThirdValidatorPID:third.pid,ThirdValidatorSHA256:third.completion.outputs}:{})};
}

async function run(launcher,args) {
  const configured=process.env.PJF_R1A_ROOT,root=foundation.fixtureRoot(configured);
  if(root!==foundation.fixtureRoot(fromRoot()) || !validMarker(root) || !board.active() || !catalog.active())throw new Error('R1-A requires all isolated fixture markers');
  const comparisonSelected=process.env.PJF_R1BC_COMPARISON_INPUT==='1';
  const trendSelected=process.env.PJF_R1BC_TREND==='1';
  const categorySelected=process.env.PJF_R1BC_CATEGORY==='1';
  const reviewSelected=process.env.PJF_R1BC_PACKAGE_REVIEW==='1';
  const regionalSelected=process.env.PJF_R1BC_REGIONAL==='1';
  const combinedSelected=process.env.PJF_R1BC_COMBINED==='1';
  const runnerStartupSelected=process.env.PJF_R1BC_RUNNER_STARTUP==='1';
  const legacyRegressionFlags=['FIRST','SECOND','THIRD'].map(name=>process.env['PJF_R1BC_'+name+'_SUITE']==='1');
  const configuredLimit=process.env.PJF_R1BC_SUITE_LIMIT;
  const suiteLimit=configuredLimit===undefined?undefined:Number(configuredLimit);
  if(configuredLimit!==undefined && (!/^\d+$/.test(configuredLimit)||suiteLimit<4||suiteLimit>50||legacyRegressionFlags.some(Boolean)))
    throw Error('A regression suite limit from 4 through 50 requires exclusive selection');
  const [firstSuite,secondSuite,thirdSuite]=suiteLimit?[true,true,true]:legacyRegressionFlags;
  if(thirdSuite && !secondSuite)throw Error('Entry 3 requires entry 2');
  if(secondSuite && !firstSuite)throw Error('Entry 2 requires entry 1');
  if(firstSuite && !runnerStartupSelected)throw Error('Entry 1 requires regression startup');
  if(runnerStartupSelected && !combinedSelected)throw Error('Regression startup requires the retained C2 reports');
  const baselineSeedHash=process.env.PJF_R1BC_BASELINE_SHA256;
  if(combinedSelected && !regionalSelected)throw Error('Combined report requires the retained regional reports');
  if(regionalSelected && !reviewSelected)throw Error('Regional reports require the retained package review');
  if(reviewSelected && !categorySelected)throw Error('Package evidence review requires the retained C1 path');
  if(categorySelected && !trendSelected)throw Error('Category writer requires the retained trend path');
  if(trendSelected && !comparisonSelected)throw Error('Trend writer requires the comparison-input checkpoint');
  const seedHash=process.env.PJF_R1BC_SEED_SHA256;
  if(comparisonSelected && ['PACKAGE','BUILD','CLEANUP_GATE','FIRST_VALIDATOR','URL_VALIDATOR','LATEST_VALIDATOR',
      'POST_INSTALL','FINALIZE'].some(flag=>process.env['PJF_R1BB_'+flag]!=='1'))throw Error('Comparison input requires the complete B fixture path');
  const expectedLauncher=path.join(root,'launchers/Refresh Job Feed.command');
  if(fs.realpathSync(launcher)!==fs.realpathSync(expectedLauncher))throw new Error('The fixture refresh launcher is required');
  const maintenanceArgs=argumentsForMaintenance(args);
  if(['FEED_RUN_ID','FEED_REFRESH_TOKEN','INDEX_PARENT_RUN_ID','INDEX_CYCLE_NUMBER'].some(name=>process.env[name]))throw new Error('An inherited operation identity is not allowed');
  process.env.PJF_R1A_REFRESH='1';
  const runId=crypto.randomUUID(),token=crypto.randomUUID(),refreshRunId=crypto.randomUUID(),claimPath=path.join(root,'operation.lock');
  const fd=fs.openSync(claimPath,'wx',0o600),claim=JSON.stringify({pid:process.pid,token,startedAt:stamp(),operation:'refresh',runId})+'\n';
  fs.writeFileSync(fd,claim);fs.fsyncSync(fd);foundation.syncDirectory(root);
  const stat=fs.fstatSync(fd),evidence=path.join(root,'operation-'+runId);
  fs.mkdirSync(evidence,{mode:0o700});foundation.syncDirectory(root);board.bindOwner(fd,claim,runId);
  const notify=value=>{if(process.connected)process.send(value);};
  notify({type:'refresh-claimed',runId,evidence});
  let feedToken,feedSnapshot,report,interrupted=null,fault=null;
  const onInt=()=>{interrupted='SIGINT';},onTerm=()=>{interrupted='SIGTERM';};process.on('SIGINT',onInt);process.on('SIGTERM',onTerm);
  const writeReport=async()=>{board.assertRefreshOwnerWrite();await writeJsonFile(path.join(root,'data/jobs/reports/refresh-runs',refreshRunId+'.json'),report);board.assertRefreshOwnerWrite();await writeJsonFile(path.join(root,'data/jobs/reports/refresh-run.json'),report);};
  const checkFeed=()=>{board.assertRefreshOwnerWrite();const file=feedLock.fileFor(root),s=fs.lstatSync(file);if(!feedSnapshot || !s.isFile()||s.isSymbolicLink()||s.dev!==feedSnapshot.dev||s.ino!==feedSnapshot.ino||read(file)!==feedSnapshot.bytes)throw new Error('Refresh feed lock changed');};
  try {
    feedToken=await feedLock.acquire(root,process.pid);
    const lockFile=feedLock.fileFor(root), lockStat=fs.lstatSync(lockFile);feedSnapshot={dev:lockStat.dev,ino:lockStat.ino,bytes:read(lockFile)};
    notify({type:'feed-locked',runId});
    const base=await require('../scripts/record-refresh-run').startRun(launcher,['--pilot-r1a',...args],root);
    report={...base,RunId:refreshRunId,OperationId:runId,Status:'RUNNING',Pilot:'R1A_MAINTENANCE_ONLY',LastStep:'nested-maintenance',ExitCode:null};
    report.PerformanceStartMs=perf.initialize('refresh',refreshRunId);await writeReport();
    const invocation=crypto.randomUUID(),delegation=durable(path.join(evidence,'delegation-'+invocation+'.json'),{ParentRunId:runId,InvocationId:invocation,ParentInvocationId:null,Scope:'maintenance',StartedAt:stamp()});
    const child=fork(path.join(root,'src/scripts/refresh-job-index.js'),maintenanceArgs,{cwd:root,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,PJF_MAINTENANCE_PILOT_ROOT:root,PJF_R1A_ROOT:root,PJF_R1A_NESTED:'1',PJF_R1A_RUN_ID:runId,PJF_R1A_REFRESH_RUN_ID:refreshRunId,PJF_R1A_INVOCATION:invocation,FEED_RUN_ID:refreshRunId,FEED_REFRESH_TOKEN:feedToken}});
    notify({type:'maintenance-claimed',runId,invocation,childPid:child.pid});
    let registered=false,completion=null,startBytes='',stderr='';child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
    const passthrough=new Set(['maintenance-joined','initial-delegations','catalog-claimed','catalog-registered','catalog-completed','board-claimed','board-registered','batch-registered','batch-completed','board-scope-completed','stage-claimed','stage-registered','stage-completed','finalizing','post-lock-finalizing']);
    const exit=await new Promise(resolve=>{
      child.on('message',message=>{try {
        if(message?.type==='maintenance-register') {
          if(registered || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || message.scope!=='maintenance')throw new Error('Unauthorized maintenance registration');
          startBytes=durable(path.join(evidence,'start-'+invocation+'.json'),{ParentRunId:runId,InvocationId:invocation,WriterPID:child.pid,Scope:'maintenance',StartedAt:stamp()});
          registered=true;child.send({type:'maintenance-grant',runId,nestedInvocation:invocation,pid:child.pid,rootOwnerPid:process.pid,rootOperation:'refresh',claimSHA256:digest(claim),nestedDelegationSHA256:digest(delegation),nestedStartSHA256:digest(startBytes)});
          notify({type:'maintenance-registered',runId,invocation,childPid:child.pid});
        } else if(message?.type==='maintenance-complete') {
          if(!registered || completion || message.runId!==runId || message.invocation!==invocation || message.pid!==child.pid || !/^[a-f0-9]{64}$/.test(message.receiptSHA256||''))throw new Error('Invalid maintenance completion');
          completion=message;
        } else if(message?.type==='recovery-required')fault ||= message.reason||'Nested maintenance requires recovery';
        else if(passthrough.has(message?.type))notify({type:'nested-event',event:message});
        else throw new Error('Unauthorized maintenance message');
      } catch(error){fault ||= error.message;}});
      child.on('error',error=>{fault ||= error.message;});child.on('close',(code,signal)=>resolve({code,signal}));
    });
    if(fault || interrupted || !registered || !completion || exit.signal)throw new Error(fault||`Nested maintenance is uncertain: signal=${exit.signal||interrupted} stderr=${stderr}`);
    const receiptPath=path.join(evidence,'maintenance-result-'+invocation+'.json'),receiptBytes=read(receiptPath),receipt=JSON.parse(receiptBytes);
    if(digest(receiptBytes)!==completion.receiptSHA256 || receipt.ParentRunId!==runId || receipt.InvocationId!==invocation || receipt.WriterPID!==child.pid || receipt.Scope!=='maintenance' || receipt.Outcome!=='COMPLETED' || receipt.ExitCode!==exit.code)throw new Error('Nested maintenance completion differs');
    const maintenance=verifyNested(root,runId,refreshRunId,invocation,child.pid,receipt,claim,startBytes,delegation);
    if(!['COMPLETE','COMPLETE_WITH_WARNINGS','FAILED'].includes(maintenance.Status) || (exit.code!==0 && maintenance.ExitReason!=='all_failed'))throw new Error('Unexpected maintenance terminal status');
    let release,fixtureCompletion;
    const verifyBeforeRelease=()=>{
      for(const [name,hash] of Object.entries(receipt.Evidence))if(digest(fs.readFileSync(path.join(evidence,name)))!==hash)throw new Error('Maintenance evidence changed: '+name);
      if(digest(read(receiptPath))!==completion.receiptSHA256 || digest(read(path.join(root,'data/jobs/reports/index-runs',runId+'.json')))!==receipt.RunRecordSHA256)throw new Error('Maintenance receipt changed');
    };
    if(process.env.PJF_R1BA_RELEASE==='1' || process.env.PJF_R1BB_PACKAGE==='1') {
      if(exit.code!==0)throw new Error('Maintenance did not qualify for release');
      checkFeed();
      release=await runReleaseStage({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain:()=>interrupted||fault});
    }
    if(process.env.PJF_R1BB_PACKAGE==='1') {
      checkFeed();
      report={...report,LastStep:'job-finder-export'};await writeReport();
      const jobFinder=await runJobFinderStage({root,runId,evidence,claim,notify,uncertain:()=>interrupted||fault});
      report={...report,LastStep:'package-construction',JobFinder:jobFinder};await writeReport();
      if(process.env.PJF_R1BB_BUILD==='1') {
        const coverage=process.env.PJF_R1BB_COVERAGE||'enabled';
        if(!['enabled','disabled'].includes(coverage))throw new Error('Invalid fixture coverage selection');
        checkFeed();
        const built=await runPackageBuild({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain:()=>interrupted||fault,coverage});
        const verifyCheckpoint=()=>{
          if(interrupted || fault)throw new Error('Refresh owner interrupted before package checkpoint');
          checkFeed();verifyBeforeRelease();
          const inventories=[receipt.Evidence,release.Evidence,jobFinder.Evidence,built.Evidence];
          for(const inventory of inventories)for(const [name,hash] of Object.entries(inventory))if(digest(fs.readFileSync(path.join(evidence,name)))!==hash)throw new Error('Operation evidence changed: '+name);
          const names=fs.readdirSync(evidence).filter(name=>/^(?:delegation|start|complete)-[a-f0-9-]+\.json$/.test(name)).sort();
          if(!equal(names,inventories.flatMap(inventory=>Object.keys(inventory)).sort()))throw new Error('Operation evidence inventory changed');
          if(!equal(release.SHA256,board.stageHashes('release')) || release.ReceiptSHA256!==digest(fs.readFileSync(path.join(root,'data/jobs/reports/release-run-summary.json'))) ||
              !equal(jobFinder.SHA256,board.stageHashes('job-finder')) || !equal(built.SHA256,board.packageHashes(refreshRunId)))throw new Error('Operation output changed before package checkpoint');
          const exportDelegation=JSON.parse(read(path.join(evidence,'delegation-'+jobFinder.InvocationId+'.json')));
          if(digest(fs.readFileSync(exportDelegation.TitlePolicyPath))!==exportDelegation.TitlePolicySHA256 || digest(fs.readFileSync(exportDelegation.InputPath))!==exportDelegation.InputSHA256)throw new Error('Job Finder input changed before package checkpoint');
          if(!equal(built.Inputs.public,hashes(path.join(root,'data/jobs/public'))) || !equal(built.Inputs.index,hashes(path.join(root,'data/jobs/index'))) || !equal(built.Inputs.batches,hashes(path.join(root,'data/jobs/batches'))))throw new Error('Package input changed before checkpoint');
          for(const item of built.Children)if(!equal(item.SHA256,board.releaseChildHashes('crawl-coverage',path.join(root,'data/jobs/reports'))))throw new Error('Package child output changed before checkpoint');
          for(const item of release.Children)if(item.Scope==='ats-health' && !equal(item.SHA256,board.releaseChildHashes(item.Scope,item.Destination)))throw new Error('Release report changed before package checkpoint');
        };
        verifyCheckpoint();
        report={...report,LastStep:'package-construction-verified',Package:built};await writeReport();
        verifyCheckpoint();
        notify({type:'package-checkpoint',runId,invocation:built.InvocationId,stage:built.Stage,packageId:built.PackageId,coverage});
        if(process.env.PJF_R1BB_CLEANUP_GATE==='1') {
          // This checkpoint records evidence only. It creates no delegation,
          // starts no cleanup process, and cannot authorize a later writer.
          const bindingPath=path.join(evidence,'cleanup-input-'+built.InvocationId+'.json');
          const receiptName='complete-'+built.InvocationId+'.json',delegationName='delegation-'+built.InvocationId+'.json',startName='start-'+built.InvocationId+'.json';
          const expectedReceiptHash=built.Evidence[receiptName];
          const evidenceFile=name=>{
            const file=path.join(evidence,name),s=fs.lstatSync(file);
            if(!s.isFile() || s.isSymbolicLink() || !built.Evidence[name])throw new Error('Cleanup binding builder evidence is missing: '+name);
            const bytes=fs.readFileSync(file);
            if(digest(bytes)!==built.Evidence[name])throw new Error('Cleanup binding builder evidence changed: '+name);
            return bytes;
          };
          const verifyInput=async()=>{
            verifyCheckpoint();
            const receiptBytes=evidenceFile(receiptName),builderReceipt=JSON.parse(receiptBytes);
            const delegationBytes=evidenceFile(delegationName),builderDelegation=JSON.parse(delegationBytes);
            const startBytes=evidenceFile(startName),builderStart=JSON.parse(startBytes);
            if(digest(receiptBytes)!==expectedReceiptHash || builderReceipt.ParentRunId!==runId || builderReceipt.InvocationId!==built.InvocationId ||
                builderReceipt.Scope!=='package' || builderReceipt.WriterPID!==built.WriterPID || builderReceipt.Outcome!=='COMPLETED' || builderReceipt.ExitCode!==0 || builderReceipt.Signal!==null ||
                !equal(builderReceipt.SHA256,built.SHA256) || builderDelegation.ParentRunId!==runId || builderDelegation.InvocationId!==built.InvocationId ||
                builderDelegation.ParentInvocationId!==null || builderDelegation.Scope!=='package' || builderDelegation.RefreshRunId!==refreshRunId ||
                builderDelegation.Stage!==built.Stage || builderStart.ParentRunId!==runId || builderStart.InvocationId!==built.InvocationId || builderStart.Scope!=='package' || builderStart.WriterPID!==built.WriterPID)throw new Error('Cleanup binding builder identity differs');
            const expectedStage=path.join(root,'data/jobs/gsheet-package','.candidate-'+refreshRunId);
            if(built.Stage!==expectedStage || !/^\d{8}-\d{4}$/.test(built.PackageId||''))throw new Error('Cleanup binding candidate path differs');
            const helper=require('../../prototypes/cooperative-operation-ownership/cleanup-transition-evidence');
            const proof=helper.verifyCleanupInput(builderReceipt.SHA256,board.packageHashes(refreshRunId),built.PackageId);
            const candidate=JSON.parse(read(path.join(expectedStage,'candidate.json')));
            if(candidate.id!==built.PackageId || candidate.releaseRunId!==refreshRunId || candidate.owner!==digest(feedToken) ||
                candidate.feedSHA256!==JSON.parse(read(path.join(root,'data/jobs/reports/release-run-summary.json'))).Outputs['public-job-feed-latest.json'] ||
                await require('./package-status').packageIdentity(path.join(expectedStage,built.PackageId),{packageRoot:path.dirname(expectedStage)})!==built.PackageId)throw new Error('Cleanup binding candidate identity differs');
            checkFeed();
            return {builderReceipt,proof};
          };
          const verified=await verifyInput();
          const binding={Version:1,Scope:'cleanup-input-check',Authority:'NONE',ParentRunId:runId,RefreshRunId:refreshRunId,OwnerPID:process.pid,
            ClaimSHA256:digest(claim),ClaimDevice:stat.dev,ClaimInode:stat.ino,FeedLockSHA256:digest(feedSnapshot.bytes),FeedLockDevice:feedSnapshot.dev,FeedLockInode:feedSnapshot.ino,
            BuilderInvocationId:built.InvocationId,BuilderPID:built.WriterPID,BuilderReceiptPath:path.join(evidence,receiptName),BuilderReceiptSHA256:expectedReceiptHash,
            BuilderDelegationSHA256:built.Evidence[delegationName],BuilderStartSHA256:built.Evidence[startName],Stage:built.Stage,PackageId:built.PackageId,
            ExpectedOutputSHA256:verified.builderReceipt.SHA256,ExpectedStageInventorySHA256:verified.proof.StageSHA256,ExpectedCandidateInventorySHA256:verified.proof.CandidateSHA256,
            CandidateFiles:verified.proof.CandidateFiles,Outcome:'VERIFIED',VerifiedAt:stamp()};
          checkFeed();const bindingBytes=durable(bindingPath,binding),bindingHash=digest(bindingBytes);
          notify({type:'cleanup-binding-written',runId,invocation:built.InvocationId,bindingPath});
          const verifyBinding=async()=>{
            const after=await verifyInput(),s=fs.lstatSync(bindingPath);
            if(!s.isFile() || s.isSymbolicLink() || read(bindingPath)!==bindingBytes || digest(read(bindingPath))!==bindingHash ||
                !equal(after.builderReceipt.SHA256,binding.ExpectedOutputSHA256) || !equal(after.proof,verified.proof))throw new Error('Cleanup input binding changed');
            checkFeed();
          };
          await verifyBinding();
          report={...report,LastStep:'cleanup-input-verified',CleanupInputBinding:{Path:bindingPath,SHA256:bindingHash,Authority:'NONE',BuilderInvocationId:built.InvocationId}};
          await writeReport();await verifyBinding();
          notify({type:'cleanup-entry-gate',runId,invocation:built.InvocationId,bindingPath,bindingSHA256:bindingHash,stage:built.Stage,packageId:built.PackageId,coverage});
          if(process.env.PJF_R1BB_FIRST_VALIDATOR==='1') {
            await verifyBinding();
            const first=await runFirstValidatorStage({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain:()=>interrupted||fault,built,bindingPath,bindingHash,checkFeed,verifyBinding,
              upstream:[receipt.Evidence,release.Evidence,jobFinder.Evidence,built.Evidence]});
            const verifyFirst=()=>{
              if(interrupted||fault)throw new Error('Refresh owner interrupted before first-validator checkpoint');
              checkFeed();
              const bindingIdentity=fs.lstatSync(bindingPath),statusIdentity=fs.lstatSync(first.StatusPath),stderrIdentity=fs.lstatSync(first.StderrPath),launcherIdentity=fs.lstatSync(first.LauncherPath);
              for(const [file,dev,ino] of [[path.dirname(first.Stage),first.PackageRootDevice,first.PackageRootInode],[first.Stage,first.StageDevice,first.StageInode],[path.join(first.Stage,built.PackageId),first.CandidateDevice,first.CandidateInode]]){const s=fs.lstatSync(file);if(!s.isDirectory()||s.isSymbolicLink()||s.dev!==dev||s.ino!==ino)throw new Error('Cleanup candidate identity changed');}
              if(!equal(protectedPackageInventory(path.dirname(first.Stage),path.basename(first.Stage)),first.ProtectedPackageInventory))throw new Error('Protected package entries changed');
              if(first.LatestPath){const s=fs.lstatSync(first.LatestPath);if(!s.isDirectory()||s.isSymbolicLink()||s.dev!==first.LatestDevice||s.ino!==first.LatestInode)throw Error('Staged latest identity changed');}
              if(!bindingIdentity.isFile() || bindingIdentity.isSymbolicLink() || bindingIdentity.dev!==first.BindingDevice || bindingIdentity.ino!==first.BindingInode || digest(fs.readFileSync(bindingPath))!==bindingHash || !equal(board.packageHashes(refreshRunId),first.LatestSHA256||first.UrlSHA256||first.PreparationSHA256) ||
                  !launcherIdentity.isFile() || launcherIdentity.isSymbolicLink() || launcherIdentity.dev!==first.LauncherDevice || launcherIdentity.ino!==first.LauncherInode || digest(read(first.LauncherPath))!==first.LauncherSHA256 ||
                  !statusIdentity.isFile() || statusIdentity.isSymbolicLink() || statusIdentity.dev!==first.StatusDevice || statusIdentity.ino!==first.StatusInode || digest(read(first.StatusPath))!==first.StatusSHA256 ||
                  !stderrIdentity.isFile() || stderrIdentity.isSymbolicLink() || stderrIdentity.dev!==first.StderrDevice || stderrIdentity.ino!==first.StderrInode || digest(fs.readFileSync(first.StderrPath))!==first.StderrSHA256 ||
                  !equal(first.ThirdValidatorSHA256||first.SecondValidatorSHA256||first.ValidatorSHA256,board.releaseChildHashes(first.ThirdValidatorSHA256?'third-validator':first.SecondValidatorSHA256?'second-validator':'first-validator',path.join(root,'data/jobs/reports'))))throw new Error('Validator checkpoint outputs differ');
              if(first.UrlSHA256 && (digest(fs.readFileSync(first.UrlInputPath))!==first.UrlInputSHA256 || Object.entries({...first.FirstValidatorReports,...first.UrlSavedInputSHA256}).some(([file,hash])=>digest(fs.readFileSync(file))!==hash)))throw new Error('URL input or first validator report evidence changed');
              if(first.LatestSHA256 && (!equal(require('../../prototypes/cooperative-operation-ownership/latest-preparation-evidence').expectedLatest(first.Stage,built.PackageId,first.UrlSHA256,built.Inputs.public['public-job-feed-latest.csv']),first.LatestMapping)||Object.entries(first.SecondValidatorReports).some(([file,hash])=>digest(fs.readFileSync(file))!==hash)||Object.entries(first.LatestMapping.LatestModes).some(([name,mode])=>(fs.lstatSync(path.join(first.Stage,name)).mode&0o7777)!==mode)))throw Error('Latest mapping or second validator evidence changed');
              const inventories=[receipt.Evidence,release.Evidence,jobFinder.Evidence,built.Evidence,first.Evidence];
              for(const inventory of inventories)for(const [name,hash] of Object.entries(inventory)){
                const file=path.join(evidence,name),s=fs.lstatSync(file);
                if(!s.isFile() || s.isSymbolicLink() || digest(fs.readFileSync(file))!==hash)throw new Error('First-validator evidence changed: '+name);
              }
              const names=fs.readdirSync(evidence).filter(name=>/^(?:delegation|start|complete)-[a-f0-9-]+\.json$/.test(name)).sort();
              if(!equal(names,inventories.flatMap(inventory=>Object.keys(inventory)).sort()))throw new Error('First-validator evidence inventory changed');
            };
            verifyFirst();
            report={...report,LastStep:first.LatestSHA256?'cleanup-pre-promotion-verified':first.UrlSHA256?'cleanup-second-validator-verified':'cleanup-first-validator-verified',CleanupFirst:first};await writeReport();verifyFirst();
            notify({type:first.LatestSHA256?'cleanup-pre-promotion-checkpoint':first.UrlSHA256?'cleanup-second-checkpoint':'cleanup-first-checkpoint',runId,invocation:first.InvocationId,validatorInvocation:first.ThirdValidatorInvocationId||first.SecondValidatorInvocationId||first.ValidatorInvocationId,stage:built.Stage,packageId:built.PackageId,coverage});
            if(process.env.PJF_R1BB_POST_INSTALL==='1') {
              const activePromotion=await runDeferredPromotion({root,runId,refreshRunId,evidence,claim,feedToken,notify,uncertain:()=>interrupted||fault,built,first,verifyFirst,checkFeed,verifyBeforeRelease,upstream:[receipt.Evidence,release.Evidence,jobFinder.Evidence,built.Evidence],bindingPath,bindingHash,release,jobFinder});
              const promotion=activePromotion.checkpoint;
              report={...report,LastStep:'cleanup-post-install-verified',Promotion:promotion};await writeReport();activePromotion.verify();checkFeed();
              notify({type:'cleanup-post-install-checkpoint',runId,invocation:promotion.InvocationId,transaction:promotion.Transaction,stage:built.Stage,packageId:built.PackageId,coverage,expectedPath:promotion.ExpectedPath,verificationPath:promotion.VerificationPath});
              if(process.env.PJF_R1BB_FINALIZE==='1') {
                fixtureCompletion=await activePromotion.finalize();
                report={...report,Pilot:'R1B1B_FIXTURE',LastStep:'fixture-completion-verified',
                  FixtureCompletion:{Path:fixtureCompletion.path,SHA256:fixtureCompletion.sha256}};
                if(comparisonSelected) {
                  await writeReport();
                  notify({type:'comparison-input-starting',runId,transaction:promotion.Transaction});
                  const comparison=await bindComparisonInputs({root,evidence,runId,promotion,completion:fixtureCompletion,
                    ownership:activePromotion.ownership,seedHash});
                  const binding=comparison.record;
                  report={...report,Pilot:'R1B1C_COMPARISON_FIXTURE',LastStep:'comparison-input-verified',
                    ComparisonInput:binding};
                  notify({type:'comparison-input-checkpoint',runId,transaction:promotion.Transaction,path:binding.Path,sha256:binding.SHA256});
                  if(trendSelected) {
                    await writeReport();
                    const trend=await require('./fixture-trend-owner').runTrend({root,evidence,comparison,notify});
                    report={...report,LastStep:'trend-output-verified',Trend:trend.checkpoint};
                    notify({type:'trend-checkpoint',runId,...trend.checkpoint});
                    if(categorySelected) {
                      await writeReport();
                      const latest=promotion.Installed.find(item=>item.name==='latest');
                      const category=await require('./fixture-category-owner').runCategory({root,evidence,comparison,trend,latest,
                        cleanupStatus:{path:first.StatusPath,sha256:first.StatusSHA256},notify});
                      report={...report,LastStep:'c1-reports-verified',Category:category.checkpoint};
                      notify({type:'c1-checkpoint',runId,...category.checkpoint});
                      if(reviewSelected) {
                        await writeReport();
                        const review=await require('./fixture-package-review-owner').runReview({root,evidence,category,comparison,installed:promotion.Installed,notify});
                        report={...report,LastStep:'package-evidence-review-verified',PackageReview:review.checkpoint};
                        notify({type:'package-review-checkpoint',runId,...review.checkpoint});
                        if(regionalSelected) {
                          await writeReport();
                          const {runRegionalReport}=require('./fixture-regional-report-owner');
                          const us=await runRegionalReport('us',{root,evidence,comparison,previousStage:review,notify});
                          report={...report,LastStep:'us-remote-report-verified',USRemote:us.checkpoint};
                          await writeReport();
                          notify({type:'us-remote-checkpoint',runId,...us.checkpoint});
                          const international=await runRegionalReport('international',{root,evidence,comparison,previousStage:us,notify});
                          report={...report,LastStep:'regional-remote-reports-verified',InternationalRemote:international.checkpoint};
                          notify({type:'regional-reports-checkpoint',runId,...international.checkpoint});
                          if(combinedSelected) {
                            await writeReport();
                            const combined=await require('./fixture-combined-report').runCombined({root,evidence,comparison,
                              regional:international,seedHash:baselineSeedHash,notify});
                            report={...report,LastStep:'c2-reports-verified',CombinedRemote:combined.checkpoint};
                            notify({type:'c2-checkpoint',runId,...combined.checkpoint});
                            if(runnerStartupSelected) {
                              await writeReport();
                              const startup=await require('./fixture-regression-startup').runStartup({root,evidence,comparison,combined,
                                installed:promotion.Installed,refreshRunId,notify,firstSuite,secondSuite,thirdSuite,suiteLimit,
                                assertActive() {if(interrupted || fault)throw Error('Refresh owner interrupted during regression');}});
                              if(suiteLimit) {
                                if(startup.checkpoint) {
                                  const final=await require('./fixture-final-refresh-validation').validateFinal({
                                    root,input:startup.input,ledger:path.join(root,'final-refresh-validation'),packageId:comparison.binding.current.id,
                                    runId:refreshRunId,verify:startup.verify,prefix:startup.checkpoint});
                                  await final.verify();
                                  report={...report,LastStep:'fixture-refresh-output-verified',Regression:startup.checkpoint,FinalValidation:final.checkpoint};
                                  notify({type:'fixture-refresh-output-verified',runId,...final.checkpoint});
                                  throw Error('Fixture stopped after verified refresh output with ownership retained');
                                }
                                report={...report,LastStep:'regression-prefix-verified',Regression:startup};
                                notify({type:'regression-prefix-verified',runId,...startup});
                                throw Error('Fixture stopped after '+suiteLimit+' verified regression entries with ownership retained');
                              }
                              if(thirdSuite) {
                                report={...report,LastStep:'regression-entry-three-verified',RegressionThirdSuite:startup};
                                notify({type:'regression-entry-three-checkpoint',runId,...startup});
                                throw Error('Fixture stopped after regression entry 3 with ownership retained');
                              }
                              if(secondSuite) {
                                report={...report,LastStep:'regression-entry-two-verified',RegressionSecondSuite:startup};
                                notify({type:'regression-entry-two-checkpoint',runId,...startup});
                                throw Error('Fixture stopped after regression entry 2 with ownership retained');
                              }
                              if(firstSuite) {
                                report={...report,LastStep:'regression-entry-one-verified',RegressionFirstSuite:startup};
                                notify({type:'regression-entry-one-checkpoint',runId,...startup});
                                throw Error('Fixture stopped after regression entry 1 with ownership retained');
                              }
                              report={...report,LastStep:'regression-startup-verified',RegressionStartup:startup};
                              notify({type:'regression-startup-checkpoint',runId,...startup});
                              throw Error('Fixture stopped before the first regression suite with ownership retained');
                            }
                            throw Error('Fixture stopped after verified C2 reports with ownership retained');
                          }
                          throw Error('Fixture stopped after verified regional remote reports with ownership retained');
                        }
                        throw Error('Fixture stopped after verified package evidence review with ownership retained');
                      }
                      throw Error('Fixture stopped after verified C1 reports with ownership retained');
                    }
                    throw Error('Fixture stopped after verified trend output with ownership retained');
                  }
                  throw Error('Fixture stopped at verified comparison inputs with ownership retained');
                }
              }
            }
          }
        }
      }
      if(!fixtureCompletion)throw new Error('R1-B1-B package ownership is not yet implemented');
    }
    if(process.env.PJF_R1A_CONTROL==='1') {
      if(!process.connected)throw new Error('Fixture control channel required');notify({type:'refresh-finalizing'});
      await new Promise((resolve,reject)=>{const message=value=>{if(value?.type==='finish'){clean();resolve();}};const stop=()=>{clean();reject(new Error('Refresh owner interrupted'));};function clean(){process.off('message',message);process.off('disconnect',stop);process.off('SIGINT',stop);process.off('SIGTERM',stop);}process.on('message',message);process.on('disconnect',stop);process.on('SIGINT',stop);process.on('SIGTERM',stop);});
    }
    if(interrupted || fault)throw new Error('Refresh owner interrupted');
    checkFeed();
    if(fixtureCompletion)fixtureCompletion.verify();
    else if(release)verifyBeforeRelease();
    else verifyNested(root,runId,refreshRunId,invocation,child.pid,receipt,claim,startBytes,delegation);
    const status=fixtureCompletion?'R1B1B_FIXTURE_COMPLETE':release?'PILOT_R1B1A_COMPLETE':exit.code===0?'PILOT_R1A_COMPLETE':'PILOT_R1A_FAILED';
    report={...report,Status:status,Pilot:release&&!fixtureCompletion?'R1B1A_RELEASE_ONLY':report.Pilot,ExitCode:exit.code,CompletedAt:stamp(),Maintenance:{RunId:runId,InvocationId:invocation,WriterPID:child.pid,Status:maintenance.Status,ExitReason:maintenance.ExitReason,ReceiptSHA256:digest(receiptBytes)},...(release?{Release:release}:{})};
    await writeReport();
    const finalBytes=read(path.join(root,'data/jobs/reports/refresh-runs',refreshRunId+'.json'));
    if(finalBytes!==read(path.join(root,'data/jobs/reports/refresh-run.json')) || JSON.parse(finalBytes).Status!==report.Status)throw new Error('Refresh pilot status differs');
    checkFeed();
    if(fixtureCompletion)fixtureCompletion.verify();
    else if(release){verifyBeforeRelease();for(const [name,hash] of Object.entries(release.Evidence))if(digest(fs.readFileSync(path.join(evidence,name)))!==hash)throw new Error('Release evidence changed: '+name);const names=fs.readdirSync(evidence).filter(name=>/^(?:delegation|start|complete)-[a-f0-9-]+\.json$/.test(name)).sort();if(!equal(names,[...Object.keys(receipt.Evidence),...Object.keys(release.Evidence)].sort()))throw new Error('Operation evidence inventory changed');if(!equal(release.SHA256,board.stageHashes('release')) || release.ReceiptSHA256!==digest(fs.readFileSync(path.join(root,'data/jobs/reports/release-run-summary.json'))))throw new Error('Release output changed');for(const item of release.Children)if(item.Scope!=='slices'&&!equal(item.SHA256,board.releaseChildHashes(item.Scope,item.Destination)))throw new Error('Release report output changed: '+item.Scope);}else verifyNested(root,runId,refreshRunId,invocation,child.pid,receipt,claim,startBytes,delegation);
    if(interrupted || fault)throw new Error('Refresh owner interrupted before feed-lock release');
    await feedLock.release(root,feedToken);foundation.syncDirectory(path.dirname(lockFile));
    if(interrupted || fault)throw new Error('Refresh owner interrupted before claim release');
    if(fixtureCompletion)fixtureCompletion.verifyForClaimRelease();
    board.assertRefreshOwnerWrite();
    const current=fs.lstatSync(claimPath);if(!current.isFile()||current.ino!==stat.ino||current.dev!==stat.dev||read(claimPath)!==claim)throw new Error('Refresh claim changed');
    const releasedPath=path.join(evidence,'released.json');
    const releasedBytes=durable(releasedPath,{ParentRunId:runId,WriterPID:process.pid,Scope:'refresh',Outcome:'COMPLETED',
      ...(fixtureCompletion?{FixtureCompletionSHA256:fixtureCompletion.sha256}:{}),CompletedAt:stamp()});
    if(fixtureCompletion) {
      if(promotionFile(releasedPath).sha256!==digest(releasedBytes))throw Error('Fixture release receipt differs');
      fixtureCompletion.verifyCompletionFile();
      board.assertRefreshOwnerWrite();
    }
    fs.unlinkSync(claimPath);foundation.syncDirectory(root);fs.closeSync(fd);
    if(fixtureCompletion) {
      requireAbsent(claimPath);
      requireAbsent(lockFile);
      if(promotionFile(releasedPath).sha256!==digest(releasedBytes))throw Error('Fixture release receipt changed');
    }
    notify({type:'refresh-released',runId,status:report.Status});
    if(exit.code)process.exitCode=exit.code;
    console.log('Refresh fixture '+report.Status+'; downstream refresh stages were not run.');return report;
  } catch(error) {
    try {if(report){board.assertRefreshOwnerWrite();report={...report,Status:'RECOVERY_REQUIRED',ExitCode:1,CompletedAt:stamp(),Error:error.message,...(error.fixtureCleanup?{FixtureCleanup:error.fixtureCleanup}:{})};await writeReport();}}catch(e){console.error('Could not write refresh recovery record:',e.message);}
    notify({type:'recovery-required',reason:error.message});
    const wrapped=new Error('RECOVERY_REQUIRED: '+error.message,{cause:error});wrapped.code='RECOVERY_REQUIRED';throw wrapped;
  } finally {process.off('SIGINT',onInt);process.off('SIGTERM',onTerm);}
}
module.exports={run};
