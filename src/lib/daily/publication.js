'use strict';
const assert = require('node:assert/strict');
const { pinned } = require('./settings');

function verifyDecision(candidate, review) {
  const q = pinned(review.quality);
  assert.deepEqual(
    [q.recordType, q.decidedBy, q.decisionState, q.scope, q.packageId, q.handoffId, q.manifestSha256],
    [
      'publication-quality-decision',
      'owner',
      'accepted-exceptions',
      'exact-package-and-handoff-only',
      candidate.packageId,
      candidate.handoffId,
      candidate.manifestSha256,
    ],
  );
  assert(Array.isArray(q.exceptions) && q.exceptions.every((e) => e.name && e.disposition));
  assert.equal(review.comparison, candidate.comparison);
  assert.equal(review.previousReceipt, candidate.previousReceipt);
  assert.equal(candidate.state, 'QUALITY_REVIEW_REQUIRED');
  return q;
}
async function prepare(site, prior, candidate, review, store) {
  verifyDecision(candidate, review);
  const { prepare, compare } = await import(site + '/scripts/publication/publisher.mjs');
  const proof = pinned(review.production);
  for (const k of ['packageId', 'versionId', 'deploymentId', 'configSha256', 'hashes'])
    assert.deepEqual(proof[k], prior.receipt[k]);
  const m = await prepare({
    store,
    handoff: candidate.current.handoff,
    receipt: review.input.reference,
    receiptSha256: review.input.sha256,
  });
  assert.equal(m.manifestSha256, candidate.manifestSha256);
  assert.equal(m.handoffId, candidate.handoffId);
  assert.deepEqual(m.hashes, candidate.website.receipts[0].hashes);
  const options = {
    productionReceipt: review.production.reference,
    productionSha256: review.production.sha256,
  };
  const diff = await compare({ store, candidateId: m.candidateId, ...options });
  assert.equal(diff.qualificationProfile, 'data-only');
  assert.equal(diff.referenceDeploymentId, prior.receipt.deploymentId);
  assert.equal(diff.referenceVersionId, prior.receipt.versionId);
  return { candidateId: m.candidateId, options, hashes: m.hashes, config: m.configSha256 };
}
// These steps use B1's own append-only attempt. There is no retry on any
// external write. Promotion always requires a separate observation.
async function upload(attempts, id, hosted) {
  const uploaded = await attempts.upload(id);
  assert.equal(uploaded.state, 'uploaded-version-identified', 'Reconcile upload before continuing');
  const verified = await attempts.hosted(id, hosted);
  assert.equal(verified.state, 'hosted-version-verified');
  return verified;
}
async function promote(attempts, id, simulation) {
  const result = await attempts.promote(id);
  assert.equal(result.state, 'promotion-outcome-uncertain');
  return reconcile(attempts, id, simulation);
}
async function reconcile(attempts, id, simulation) {
  const result = await attempts.reconcilePromotion(id);
  assert.equal(result.state, 'deployment-observed', 'Reconcile promotion. Never repeat it.');
  const verified = await attempts.verifyProduction(id, simulation);
  assert.equal(
    verified.state,
    simulation ? 'simulated-production-deployment-verified' : 'production-deployment-verified',
  );
  const done = await attempts.complete(id);
  assert.equal(done.state, simulation ? 'simulated-publication-completed' : 'publication-completed');
  return done;
}
// Read the verified B1 chain first. This path has no mutation dispatch.
async function resume(attempts, id, simulation) {
  let event = (await attempts.read(id)).at(-1);
  if (['version-upload-intended', 'upload-outcome-uncertain'].includes(event.state)) {
    event = await attempts.reconcileUpload(id);
    assert.equal(event.state, 'uploaded-version-identified', 'Upload still requires reconciliation');
  }
  if (event.state === 'uploaded-version-identified') {
    event = await attempts.hosted(id, simulation?.hosted);
    assert.equal(event.state, 'hosted-version-verified');
  }
  if (event.state === 'hosted-version-verified') return event;
  if (['promotion-intended', 'promotion-outcome-uncertain'].includes(event.state))
    return reconcile(attempts, id, simulation?.production);
  const verified = simulation
    ? 'simulated-production-deployment-verified'
    : 'production-deployment-verified';
  const complete = simulation ? 'simulated-publication-completed' : 'publication-completed';
  if (event.state === 'deployment-observed') {
    event = await attempts.verifyProduction(id, simulation?.production);
    assert.equal(event.state, verified);
  }
  if (event.state === verified) event = await attempts.complete(id);
  assert.equal(event.state, complete, 'Preserve this attempt for supervised reconciliation');
  return event;
}
module.exports = { prepare, verifyDecision, upload, promote, reconcile, resume };
