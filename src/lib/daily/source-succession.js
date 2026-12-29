'use strict';
// Isolated review candidate. The site production() verifier must run first.
// This code cannot issue approval, select a version or make an external request.
const assert = require('node:assert/strict');
const { pinned } = require('./settings');
const previousDigest = '3dbe0e3ea2aa7187b8e8fb0ecb50aac4339bffb1f8931af22877e45900329374';
const expectedCandidate = 'f0557d2da515f08655d66dbafa411570bba2968b0a36e02e377a4990f8ebec03';
const expectedModule = '050ede07d15ea6693332f068c563f6c5004be4c7da062aeecc4e0abb3bc3c2e9';
const archive = '01fe9ed931a5a0eee1433c75f03ad06bbe9336ae5777dd2c876c79bca752b8d2';
const validDigest = /^[a-f0-9]{64}$/;
function verifyTransition(previous, current, history, build, approval, reference, archived) {
  assert.equal(current.packageId, '20261217-1052');
  assert.equal(current.candidateId, expectedCandidate);
  assert.equal(previous.candidateId, '7c2319a442199ed5ead3c7e927f7e788583a3bb4281513c99686122a6e66280e');
  for (const key of ['packageId','handoffId','manifestSha256','routeHash','applicationRoutes',
    'configSha256','listingCount','accountId','worker','trafficPercent','recordType','state']) {
    assert.equal(current[key],previous[key],key);
  }
  for (const key of ['receiptId','candidateId','versionId','attemptId','deploymentId','attemptHeadSha256']) {
    assert(current[key] && current[key] !== previous[key],key);
  }
  assert(Date.parse(current.recordedAt) > Date.parse(previous.recordedAt));
  assert.notEqual(previous.hashes['data.mjs'],expectedModule);
  assert.deepEqual(current.hashes,{...previous.hashes,'data.mjs':expectedModule});
  const link = current.previousRelease;
  assert.equal(link.recoveryArchiveSha256,archive);
  assert.equal(link.receipt.sha256,previousDigest);
  for (const key of ['packageId','versionId','deploymentId','trafficPercent']) assert.equal(link[key],previous[key]);
  assert.deepEqual(history.map(x=>x.receiptSha256).sort(),[...archived,previousDigest].sort());
  assert.equal(history.filter(x=>x.packageId===current.packageId).length,1);
  for (const item of history) {
    assert.match(item.receiptSha256,validDigest);
    if (item.receiptSha256===previousDigest) {
      assert.equal(item.receipt,link.receipt.reference);
      for (const key of ['packageId','attemptId','candidateId','versionId','deploymentId']) assert.equal(item[key],previous[key]);
    } else assert(item.packageId<current.packageId);
  }
  assert.match(current.attemptHeadSha256,validDigest);
  assert.equal(build.worker,current.worker);
  assert.equal(build.accountId,current.accountId);
  assert.equal(build.qualificationProfile,'full-source-change');
  assert.equal(build.preflight.passed,true);
  assert.equal(build.preflight.productionBindings,0);
  assert.equal(build.preflight.referenceVersionId,previous.versionId);
  assert.equal(build.previousDeployment.id,previous.deploymentId);
  assert.deepEqual(build.previousDeployment.versions,[{version_id:previous.versionId,percentage:100}]);
  assert.equal(build.previousJobsSha256,previous.hashes['jobs.json']);
  assert.deepEqual(build.hashes,current.hashes);
  assert.equal(reference.productionVerified,true);
  assert.deepEqual(reference.observedProductionReceipt,link.receipt);
  for (const k of ['versionId','deploymentId','packageId','configSha256','hashes','attemptId','attemptHeadSha256','listingCount']) assert.deepEqual(reference[k],previous[k]);
  assert.equal(build.mixedVersionEvidence.passed,true);
  assert.equal(build.mixedVersionEvidence.candidateId,current.candidateId);
  assert.equal(approval.schemaVersion,1);
  assert.equal(approval.candidateId,current.candidateId);
  assert.equal(approval.candidateConfigSha256,current.configSha256);
  assert.equal(approval.referenceVersionId,previous.versionId);
  assert.equal(approval.qualification,'mixed-version-compatibility');
  assert.equal(approval.approvedBy,'owner');
  assert.equal(approval.state,'qualified');
  assert(Date.parse(previous.recordedAt)<Date.parse(approval.approvedAt));
  assert(Date.parse(approval.approvedAt)<=Date.parse(current.recordedAt));
  for(const k of ['functional','browser','accessibility','build','configuration','mixedVersion','bindings'])
    assert.equal(approval.checks[k],'passed',k);
}
async function verifyHistory(c, config, observed, current) {
  // The normal strictly older rule remains the default. Reject stale transition instructions.
  if (!c.sourceSuccession) {
    assert(observed.historical.every(x=>x.packageId<current.packageId && x.receiptSha256),'Stale or incomplete publication history');
    return;
  }
  const spec=pinned(c.sourceSuccession);
  assert.equal(spec.version,1);
  assert.equal(spec.siteRevision,c.siteRevision);
  assert.equal(spec.siteRevision,'54ccea3afb63b29d3fa76a33bd9db2ae0055eeac');
  assert.equal(spec.successorReceipt,config.production.sha256);
  assert.equal(spec.successorReceipt,observed.receiptSha256);
  assert.equal(spec.previousBaseline.sha256,'d32ac840b6e89600d0e55a5c9e93dffaaaf9e5169a2f992477e1a8b248b51e10');
  const prior=pinned(spec.previousBaseline);
  assert.equal(prior.b1Store,config.b1Store);
  assert.deepEqual(prior.cloudflare,config.cloudflare);
  const ref=current.previousRelease.receipt;
  assert.equal(prior.production.receipt,ref.reference);
  assert.equal(prior.production.sha256,ref.sha256);
  const previous=pinned(ref);
  const {loadAttempt}=await import(c.site+'/scripts/publication/attempt-read.mjs');
  const chain=await loadAttempt(config.b1Store+'/attempts/'+current.attemptId,current.candidateId,'supervised-live');
  assert.equal(chain.previous,current.attemptHeadSha256);
  assert.equal(chain.last.state,'publication-completed');
  const builds=chain.events.filter(e=>e.state==='candidate-build-qualified');
  assert.equal(builds.length,1);
  const build=builds[0].evidence;
  const approval=pinned(build.mixedVersionEvidence);
  assert(Date.parse(approval.approvedAt)<=Date.parse(builds[0].recordedAt));
  assert(Date.parse(builds[0].recordedAt)<=Date.parse(current.recordedAt));
  const archived=prior.production.historicalReceipts.map(x=>x.sha256);
  verifyTransition(previous,current,observed.historical,build,approval,
    pinned(build.productionReference),archived);
}
module.exports = { verifyHistory, verifyTransition };
