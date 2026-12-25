'use strict';
// Advisory only. A notice cannot serve as a release plan, decision or receipt.
const assert = require('node:assert/strict');
const { file, json, present } = require('../fixture-trend-contract');
const { pinned, policyFor } = require('./settings');
const { uuid } = require('../release-evidence');
const { prior, validateAudit } = require('./corrections');
const hex = /^[0-9a-f]{64}$/;
function proposal(candidate, hash, { prepared, active, last, completed }, ref) {
  const { packageId, handoffId, manifestSha256, comparison, previousReceipt } = candidate;
  assert.match(hash, hex);
  assert.match(manifestSha256, hex);
  assert.match(previousReceipt, hex);
  assert.match(comparison, hex);
  assert(!active || (prepared && prepared.candidateId === active.candidateId));
  assert(!completed || (active && last?.state === 'publication-completed'));
  let step = 'prepare';
  if (prepared) {
    assert.match(prepared.candidateId, hex);
    assert.deepEqual(prepared.hashes, candidate.website.receipts[0].hashes);
    step = 'start';
  }
  if (active) {
    assert.match(active.attemptId, uuid);
    assert.equal(last.candidateId, active.candidateId);
    step = 'reconcile';
    if (last.state === 'candidate-build-qualified') step = 'upload';
    if (last.state === 'hosted-version-verified') {
      assert.match(last.evidence.versionId, uuid);
      assert(last.evidence.passed && last.evidence.evidenceMode === 'live');
      step = 'promote';
    }
  }
  if (completed) {
    assert.deepEqual(completed, last);
    return { next: 'RECEIPT_AND_ARCHIVE_REQUIRED' };
  }
  const draft = {
    step,
    candidateSha256: hash,
    packageId,
    handoffId,
    manifestSha256,
    review: { comparison, previousReceipt },
    ...(prepared ? { candidateId: prepared.candidateId } : {}),
    ...(active ? { attemptId: active.attemptId } : {}),
    ...(step === 'promote' ? { versionId: last.evidence.versionId } : {}),
  };
  const missing = ['input', 'quality', 'production'];
  if (candidate.audit?.conflicts.length) {
    missing.push('bound');
    if (['upload', 'promote'].includes(step)) missing.push('intent');
  }
  if (['start', 'upload', 'promote'].includes(step)) missing.push('rollback', 'candidateArchive');
  if (step === 'upload') missing.push('preupload', 'operation');
  if (step === 'promote') missing.push('hosted', 'prepromotion', 'operation');
  // A supplied scope binds the exact draft. It never grants publisher access.
  if (ref) {
    const scope = pinned(ref);
    assert.equal(scope.recordType, 'supervised-stage-scope');
    assert.deepEqual(scope.target, draft);
    assert.equal(scope.approvedBy, 'owner');
    assert.equal(scope.state, 'approved');
    assert(Date.parse(scope.approvedAt) <= Date.now() && Date.now() < Date.parse(scope.expiresAt));
    for (const key of Object.keys(scope.references)) {
      assert(missing.includes(key));
      const evidence = scope.references[key];
      pinned(evidence);
      if (['input', 'quality', 'production'].includes(key)) draft.review[key] = evidence;
      else draft[key] = evidence;
    }
    if (draft.review.quality) require('./publication').verifyDecision(candidate, draft.review);
  }
  return {
    next: 'REVIEW_DRAFT',
    draft,
    missing: missing.filter((k) => !draft[k] && !draft.review[k]),
    ...(ref ? { scopeSha256: ref.sha256 } : {}),
    authority: false,
  };
}
async function readiness(c, day, ref) {
  const dir = day.dir,
    source = dir + '/candidate.json';
  const candidate = json(source),
    hash = file(source).sha256;
  assert.equal(hash, json(dir + '/done.json').candidate);
  if (!candidate.audit || !candidate.website) return { next: 'REVIEW_INCOMPLETE_EVIDENCE' };
  const { audit, work, archive, ...snapshot } = candidate;
  const { website } = snapshot;
  const changed = website.assets.filter((a) => a.changed).map((a) => a.name);
  const result = {
    changed,
    reusedAssets: website.assets.length - changed.length,
    conflicts: audit.conflicts.length,
    candidateSha256: hash,
    quality: candidate.quality.counts,
  };
  assert.equal(website.assets.length, 8);
  assert.equal(website.receipts.length, 2);
  assert.deepEqual(...website.receipts);
  const accepted = json(dir + '/accepted.json');
  require('./website').checkCandidate(dir, candidate, snapshot, accepted.audit, json(dir + '/backup.json'));
  assert.equal(accepted.current.generation, candidate.generation);
  assert.equal(accepted.current.id, candidate.packageId);
  const get = (name) => (present(dir + '/' + name + '.json') ? json(dir + '/' + name + '.json') : null);
  const prepared = get('prepared'),
    active = get('attempt'),
    completed = get('completion');
  let last = null;
  if (active) {
    assert.match(active.attemptId, uuid);
    const { loadAttempt } = await import(c.site + '/scripts/publication/attempt-read.mjs');
    const store = pinned(c.baseline).b1Store;
    last = (await loadAttempt(store + '/attempts/' + active.attemptId, active.candidateId, 'supervised-live'))
      .last;
    result.attemptState = last.state;
  }
  if (require('./waived-backup').match({ id: candidate.packageId })) {
    assert(!prepared && !active && !completed, 'Reconcile unexpected publication evidence');
    assert(!ref, 'This edition has no publication stage to approve');
    return { ...result, next: 'REVIEW_REPLACEMENT', publication: false,
      action: 'Review the findings and obtain approval for a replacement. Preserve the failed backup.' };
  }
  const proposalData = proposal(candidate, hash, { prepared, active, last, completed }, ref);
  if (audit.conflicts.length && proposalData.draft) {
    const { draft, missing } = proposalData;
    if (missing.some((k) => ['quality', 'input', 'production', 'bound', 'intent', 'operation'].includes(k)))
      return {
        ...result,
        ...proposalData,
        next: draft.step === 'reconcile' ? 'RECONCILE_ATTEMPT' : 'RESOLVE_EXCEPTIONS',
      };
    // Check the supplied stage scope without making the advisory draft executable.
    const { approvedAt, expiresAt, state, approvedBy } = pinned(ref);
    try {
      require('./supervise').scope(
        { ...draft, approvedAt, expiresAt, state, approvedBy },
        draft.step,
        candidate,
        hash,
        c,
        dir,
      );
      return { ...result, ...proposalData, reviewedFindings: result.conflicts };
    } catch (error) {
      if (error.code !== 'STALE_CORRECTIONS') throw error;
      return {
        ...result,
        next: 'REVALIDATE_CORRECTIONS',
        staleRoutes: error.routes.length,
        automaticOnApprovedStep: error.retry,
      };
    }
  }
  if (proposalData.draft && proposalData.draft.step !== 'reconcile') {
    const registry = policyFor(c);
    try {
      if (registry.version === 2) validateAudit(registry, audit, prior(c, 1), Date.now(), { dir, hash });
      else assert(!audit.corrections && audit.changes.every((x) => Date.parse(x.expiresAt) > Date.now()));
    } catch (error) {
      if (error.code === 'STALE_CORRECTIONS')
        return {
          ...result,
          next: 'REVALIDATE_CORRECTIONS',
          staleRoutes: error.routes.length,
          automaticOnApprovedStep: error.retry,
        };
      return { ...result, next: 'CHECK_CORRECTION_EVIDENCE' };
    }
  }
  return { ...result, ...proposalData };
}
// Exactly one additional read for a temporary transport failure. A mismatch,
// stale bytes, a policy rejection or an unknown error stops immediately.
async function readObservation(observe, options, pause = (ms) => new Promise((r) => setTimeout(r, ms))) {
  try {
    return await observe(options);
  } catch (e) {
    if (!['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(e.code)) throw e;
    await pause(500);
    return observe(options);
  }
}
// This is the input to a sampler that expects an origin. Never rewrite upload records.
function hostedOrigin(value, version, worker) {
  assert.match(version, uuid);
  assert.match(worker, /^[a-z0-9-]+$/);
  const u = new URL(value);
  assert(value === u.origin || value === u.origin + '/');
  assert.equal(u.protocol, 'https:');
  assert(!u.port && !u.username && !u.password);
  const parts = u.hostname.split('.');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], version.slice(0, 8) + '-' + worker);
  assert.match(parts[1], /^[a-z0-9-]+$/);
  assert.equal(parts.slice(2).join('.'), 'workers.dev');
  return u.origin;
}
module.exports = { proposal, readiness, readObservation, hostedOrigin };
