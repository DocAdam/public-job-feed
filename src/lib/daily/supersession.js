'use strict';
// An explicit, single-day collection scope only. An ordinary run never gets one.
const assert = require('node:assert/strict');
const { file, json, present } = require('../fixture-trend-contract');
const { pinned } = require('./settings');

function replacement({ last, today, base, prior, ref, profileSha256, decline, now = Date.now() }) {
  assert(last?.done && last.day < today && base.id.slice(0, 8) < today.replaceAll('-', ''));
  assert(
    base.id === last.packageId && base.generation === last.generation && base.id > prior.receipt.packageId,
  );
  for (const name of ['prepared', 'attempt', 'completion']) {
    assert(!present(last.dir + '/' + name + '.json'), 'Reconcile publication state first');
  }
  const source = last.dir + '/candidate.json';
  const candidate = json(source),
    digest = file(source).sha256;
  assert.equal(json(last.dir + '/done.json').candidate, digest);
  assert.deepEqual(
    [candidate.packageId, candidate.generation, candidate.previousReceipt],
    [base.id, base.generation, prior.receiptSha256],
  );
  const plan = pinned(ref);
  assert.equal(plan.step, 'supersede');
  assert.equal(plan.approvedBy, 'owner');
  assert.equal(plan.state, 'approved');
  assert(typeof plan.reason === 'string' && plan.reason.trim());
  assert(Date.parse(plan.approvedAt) <= now && now < Date.parse(plan.expiresAt));
  assert.deepEqual(
    [
      plan.day,
      plan.packageId,
      plan.generation,
      plan.candidateSha256,
      plan.previousReceipt,
      plan.profileSha256,
    ],
    [today, base.id, base.generation, digest, prior.receiptSha256, profileSha256],
  );
  if (decline) {
    assert.equal(plan.declineSha256, decline.sha256, 'Replacement must identify the decline');
    const { chicago } = require('./workflow');
    assert(Date.parse(plan.approvedAt) > Date.parse(decline.recordedAt));
    assert(chicago(decline.recordedAt) < today && chicago(plan.approvedAt) === today,
      'Approve the replacement on a later Chicago day');
  } else assert(!('declineSha256' in plan), 'Missing decline');
  // Only the explicitly reviewed deferrals already accepted by baseline().
  assert(prior.incomplete.every((x) => x.state === 'upload-qualified-promotion-deferred'));
  assert.deepEqual(plan.deferred, prior.incomplete.map((x) => x.attemptId).sort());
  for (const name of ['operation', 'upload', 'promotion', 'attemptId', 'versionId']) assert(!(name in plan));
  return { priorDay: last.day, plan, sha256: ref.sha256 };
}
module.exports = { replacement };
