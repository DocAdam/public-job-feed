'use strict';
// Only the supervised path can bind a listing decision to an accepted audit.
// This module reads evidence. It cannot grant B1 authority or mutate an audit.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sha, json } = require('../fixture-trend-contract');
const { parseCsvRecords } = require('../csv');
const { pinned } = require('./settings');
const { routes } = require('./policy');
const { digest } = require('./correction-evidence');

function matchFields(a, b, keys) {
  for (const k of keys) {
    assert(b[k] != null, 'Missing ' + k);
    assert.deepEqual(a[k], b[k], 'Mismatched ' + k);
  }
}
function checkFindings(candidate, q, approved, reviewRef) {
  assert.deepEqual(q.review, reviewRef);
  assert.deepEqual(q.source, approved.source);
  matchFields(q, candidate, ['comparison', 'previousReceipt']);
  matchFields(approved, candidate, ['packageId', 'handoffId', 'manifestSha256', 'listingCount']);
  assert.equal(approved.historyGeneration, candidate.generation);
  assert.equal(q.auditDigest, digest(candidate.audit));
  matchFields(q, approved, ['auditDigest', 'routeHash']);
  const { conflicts } = candidate.audit;
  assert(conflicts.length > 0);
  assert.equal(approved.exceptions.length, conflicts.length);
  assert.equal(q.exceptions.length, conflicts.length);
  for (const [i, entry] of approved.exceptions.entries()) {
    assert.equal(entry.number, i + 1);
    assert.deepEqual(conflicts[i], { url: entry.url, reason: entry.reason });
    assert.equal(typeof entry.routeInAcceptedPackage, 'boolean');
    assert(typeof entry.disposition === 'string' && entry.disposition.trim());
    assert.deepEqual(q.exceptions[i], { name: 'Finding ' + entry.number, ...entry });
  }
}
function bytes(ref, path) {
  assert.equal(ref.reference, path);
  const data = fs.readFileSync(path);
  assert.equal(sha(data), ref.sha256, 'Changed listing evidence ' + path);
  return data;
}
function checkSources(candidate, r, dir, hash) {
  const { upload, checkedDelivery } = require('./edition-paths');
  const { current, audit, generation, listingCount, manifestSha256 } = candidate;
  assert.deepEqual(r.source, { reference: dir + '/candidate.json', sha256: hash });
  assert.deepEqual(pinned(r.source), candidate);
  assert.equal(r.recordType, 'private-owner-exception-review');
  assert.equal(r.accepted.reference, dir + '/accepted.json');
  const accepted = pinned(r.accepted);
  assert.deepEqual(accepted.audit, audit);
  assert.equal(accepted.current.generation, generation);
  assert.equal(accepted.current.id, candidate.packageId);
  assert.equal(candidate.archive.generation, generation);
  assert.equal(current.handoff, dir + '/delivery');
  assert.equal(current.manifestSha256, manifestSha256);
  assert.equal(r.handoff.sha256, manifestSha256);
  // Historical decision replays predate delivery receipts. The supervisor
  // independently requires one before any current operation.
  const bound =
    current.deliveryPin && checkedDelivery(dir, current.deliveryPin, candidate.packageId, manifestSha256);
  assert.equal(r.handoff.reference, current.handoff + '/handoff.json');
  const handoff = bound ? bound.manifest : JSON.parse(bytes(r.handoff, r.handoff.reference));
  matchFields(handoff, candidate, ['handoffId', 'packageId', 'listingCount']);
  assert.equal(handoff.history.generation, generation);
  assert.equal(handoff.history.databaseSha256, candidate.database);
  const summaryKey = 'private/url-check-summary.json',
    csvKey = 'consumer/' + upload;
  for (const [ref, key] of [
    [r.urlSummary, summaryKey],
    [r.csv, csvKey],
  ]) {
    assert.equal(ref.reference, current.handoff + '/' + key);
    assert.equal(ref.sha256, handoff.artifacts[key].sha256);
  }
  if (bound) {
    assert.deepEqual(bound.auditPin, accepted.auditPin);
    assert.deepEqual(bound.audit, audit);
  } else assert.deepEqual(JSON.parse(bytes(r.urlSummary, r.urlSummary.reference)).DailyPolicy, audit);
  assert.equal(r.urlReview.sha256, current.reviewSha256);
  bytes(r.urlReview, current.reviewCsv);
  bytes(r.top, current.topCsv);
  assert.equal(r.qa.sha256, candidate.comparison);
  bytes(r.qa, candidate.work + '/qa.json');
  assert.equal(r.csv.sha256, accepted.current.upload);
  const { rows } = parseCsvRecords((bound ? bound.csvBytes : bytes(r.csv, r.csv.reference)).toString('utf8'));
  const links = rows.flatMap(routes);
  assert.equal(rows.length, listingCount);
  assert.equal(links.length, r.applicationRoutes);
  assert.equal(digest(links), r.routeHash);
  const available = new Set(links);
  for (const e of r.exceptions) assert.equal(available.has(e.url), e.routeInAcceptedPackage);
}

// Keep the technical checks in admission, website, corrections and B1.
// Reject an unknown conflict class instead of treating it as editorial.
function checkHolds(audit, registry) {
  const { items, reviews } = audit.corrections;
  const remaining = [...audit.conflicts];
  function consume(matches) {
    const i = remaining.findIndex(matches);
    assert(i >= 0, 'Hold without a matching decision');
    remaining.splice(i, 1);
  }
  const { open, editorialHold, holdReason } = require('./corrections');
  const rules = open(registry);
  items.forEach((x, i) => {
    if (x.action !== 'HOLD') return;
    assert(editorialHold(x), 'Correction requires new evidence');
    consume((f) => f.url === rules[i].preferred && f.reason === holdReason(x));
  });
  reviews.forEach((x, i) => {
    if (x.action !== 'HOLD') return;
    const r = registry.reviewOnly[i];
    consume((f) => r.urls.includes(f.url) && (!x.route || sha(f.url) === x.route) && f.reason === r.reason);
  });
  for (const f of remaining)
    assert.equal(f.reason, require('./policy').locationFinding, 'Uncovered release risk');
}

// A serialized field in a plan or audit cannot substitute for this in-memory
// result. A targeted freshness check may carry it only for the same candidate.
const verified = new WeakSet();
function covers(binding, audit, now) {
  const proof = binding?.coverage;
  return (
    verified.has(proof) &&
    proof.hash === binding.hash &&
    now < proof.until &&
    proof.auditDigest === digest(audit)
  );
}
function checkComparison(evidence, current, baseline) {
  const refs = evidence.filter((ref) => path.basename(ref.reference) === 'quality-input.json');
  assert.equal(refs.length, 1, 'Require one original comparison input');
  const pair = pinned(refs[0]);
  const previous = pinned({ reference: baseline.quality.config, sha256: baseline.quality.sha256 }).current;
  const keys = ['handoff', 'manifestSha256', 'topCsv', 'reviewCsv', 'reviewSha256'];
  for (const [input, expected] of [
    [pair.previous, previous],
    [pair.current, current],
  ]) {
    matchFields(input, expected, keys);
    assert.deepEqual(input.boardEvidence, expected.boardEvidence, 'Mismatched board evidence');
    if (Object.hasOwn(input, 'deliveryPin')) assert.deepEqual(input.deliveryPin, expected.deliveryPin);
  }
}
function verifyExceptions(plan, candidate, hash, config, dir, q, registry) {
  assert(plan.bound && registry?.version === 2 && dir, 'Resolve policy conflicts before release');
  const op = pinned(plan.bound);
  const { step, review } = plan;
  assert.deepEqual(review.input, op.inputApproval);
  assert.deepEqual(review.quality, op.quality);
  assert.deepEqual(review.production, op.productionComparisonReference);
  assert.deepEqual(q.authority, op.authority);
  assert.deepEqual(q.proposal, op.approvalA);
  const auth = pinned(op.authority),
    input = pinned(op.inputApproval),
    proposal = pinned(q.proposal);
  const r = pinned(auth.originalAuthorization);
  checkFindings(candidate, q, r, auth.originalAuthorization);
  checkSources(candidate, r, dir, hash);
  checkHolds(candidate.audit, registry);
  assert.deepEqual(json(dir + '/policy.json'), {
    version: 2,
    registry: config.policy,
    parent: candidate.audit.corrections.parent,
  });
  assert.deepEqual(proposal.originalAuthorization, q.review);
  assert.deepEqual(proposal.exceptions, q.exceptions);
  assert.deepEqual(proposal.evidence, q.evidence);
  assert.deepEqual(input.evidence, [q.authority, op.quality, ...q.evidence]);
  assert.deepEqual(input.proposal, q.proposal);
  assert.deepEqual(auth.proposal, q.proposal);
  for (const ref of q.evidence) bytes(ref, ref.reference);
  assert(auth.actualReply?.trim() && auth.actualReply === r.ownerRequest);
  const keys = ['packageId', 'handoffId', 'manifestSha256'];
  matchFields(input, candidate, keys);
  assert.equal(input.historyGeneration, candidate.generation);
  assert.equal(input.approvedBy, 'owner');
  assert.equal(input.approvalState, 'approved');
  matchFields(op, r, [...keys, 'listingCount', 'applicationRoutes', 'routeHash', 'historyGeneration']);
  const baseline = pinned(config.baseline);
  assert.deepEqual(op.config, baseline.cloudflare);
  assert.equal(op.store, baseline.b1Store);
  assert.equal(op.handoff, candidate.current.handoff);
  assert.equal(op.wranglerConfigSha256, op.config.configSha256);
  assert.equal(r.previousReceipt.sha256, candidate.previousReceipt);
  assert.equal(baseline.production.sha256, candidate.previousReceipt);
  assert.equal(baseline.production.receipt, r.previousReceipt.reference);
  const prior = pinned(r.previousReceipt);
  matchFields(op.previousProduction, prior, ['packageId', 'versionId', 'deploymentId', 'trafficPercent']);
  matchFields(op, prior, ['accountId', 'worker']);
  assert.deepEqual(op.assetHashes, candidate.website.receipts[0].hashes);
  for (const record of [auth, proposal])
    matchFields(record, op, [
      ...keys,
      'historyGeneration',
      'routeHash',
      'applicationRoutes',
      'listingCount',
      'candidateId',
      'assetHashes',
      'accountId',
      'worker',
      'previousProduction',
      'wranglerConfigSha256',
      'productionComparisonReference',
    ]);
  if (step !== 'prepare') assert.equal(plan.candidateId, op.candidateId);
  assert(
    Date.parse(candidate.audit.asOf) <= Date.parse(q.decidedAt) && Date.parse(q.decidedAt) <= Date.now(),
  );
  if (step !== 'reconcile') {
    checkComparison(q.evidence, candidate.current, baseline);
    assert(Array.isArray(auth.operations) && auth.operations.includes(step));
    assert.equal(plan.approvedAt, auth.recordedAt);
    // The historical wrapper supplied a literal ceiling. Future decisions bind
    // that same deadline in the authority referenced by both B1 and quality.
    assert(
      Date.parse(plan.expiresAt) <= Date.parse(auth.expiresAt),
      'Missing or exceeded exception deadline',
    );
    for (const record of [q, input, r, proposal]) {
      if (Object.hasOwn(record, 'expiresAt'))
        assert(Date.parse(plan.expiresAt) <= Date.parse(record.expiresAt), 'Expired exception authority');
    }
  }
  if (step === 'upload' || step === 'promote') {
    const intent = pinned(plan.intent);
    assert.deepEqual(intent.authorization, plan.operation);
    assert.deepEqual(intent.ownerAuthority, op.authority);
    assert.equal(intent.type, step === 'upload' ? 'upload' : 'promotion');
    matchFields(intent, op, [...keys, 'candidateId']);
    assert.equal(json(dir + '/attempt.json').attemptId, plan.attemptId);
    assert.equal(intent.attemptId, plan.attemptId);
    assert.equal(intent.versionId, plan.versionId ?? null);
    assert.equal(pinned(plan.operation).versionId, intent.versionId);
    assert.match(plan.attemptId, require('../release-evidence').uuid);
    assert.equal(
      intent.sourceHeadSha256,
      json(op.store + '/attempts/' + plan.attemptId + '/head.json').eventSha256,
    );
  }
  const proof = Object.freeze({
    candidateId: op.candidateId,
    hash,
    auditDigest: q.auditDigest,
    until: Date.parse(plan.expiresAt),
  });
  if (step !== 'reconcile') verified.add(proof);
  return proof;
}
module.exports = { checkFindings, verifyExceptions, covers };
