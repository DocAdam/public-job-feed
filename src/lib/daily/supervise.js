'use strict';
// The timer never dispatches this entry point. The owner supplies a new,
// hashed plan for each step. B1 independently checks trust and authority.
const fs = require('node:fs'),
  assert = require('node:assert/strict');
const { file, json, record, present } = require('../fixture-trend-contract');
const { pinned } = require('./settings');
const { days, version } = require('./workflow');
const { discover, idle, backup } = require('./admission');
const { reference, baseline, preview, checkCandidate } = require('./website');
const release = require('./publication');
const { checkedDelivery } = require('./edition-paths');
const { DRIVE } = require('../daily-history-backup');
async function archive(ref, stage, id, hashes, attempt) {
  const a = pinned(ref);
  assert.deepEqual([a.stage, a.candidateId, a.status, a.checks.status], [stage, id, 'PASS', 'PASS']);
  assert.deepEqual(a.checks.hashes, hashes);
  if (attempt) {
    const found = a.checks.chains.find((x) => x.attemptId === attempt.id);
    assert(
      found && found.candidateId === id && found.state === attempt.state && found.headSha256 === attempt.head,
    );
  }
  assert(
    a.archive.startsWith(DRIVE + '/Public Job Feed Archives/') && fs.realpathSync(a.archive) === a.archive,
  );
  assert.equal(fs.statSync(a.archive).size, a.bytes);
  assert.equal(await require('../job-history-bounded-storage').fileHash(a.archive), a.archiveSha256);
}
function scope(plan, step, candidate, hash, c, dir) {
  require('./decline').assertOpen(c, dir);
  assert.deepEqual(
    [
      plan.step,
      plan.approvedBy,
      plan.state,
      plan.candidateSha256,
      plan.packageId,
      plan.handoffId,
      plan.manifestSha256,
    ],
    [step, 'owner', 'approved', hash, candidate.packageId, candidate.handoffId, candidate.manifestSha256],
  );
  assert(Date.parse(plan.approvedAt) <= Date.now() && Date.now() < Date.parse(plan.expiresAt));
  const decision = release.verifyDecision(candidate, plan.review);
  const conflicts = candidate.audit.conflicts.length;
  const policy = c && (conflicts || step !== 'reconcile') && require('./settings').policyFor(c);
  const coverage = conflicts
    ? require('./exceptions').verifyExceptions(plan, candidate, hash, c, dir, decision, policy)
    : undefined;
  // Expiry stops a new release. It must not prevent observation of an
  // existing attempt with separate, current reconciliation authority.
  if (step !== 'reconcile') {
    if (policy?.version === 2) {
      const manager = require('./corrections');
      try {
        manager.validateAudit(
          policy,
          candidate.audit,
          manager.prior(c, 1),
          Date.now(),
          dir ? { dir, hash, coverage } : undefined,
        );
      } catch (error) {
        if (error.code === 'STALE_CORRECTIONS') error.coverage = coverage;
        throw error;
      }
    } else {
      assert(!candidate.audit.corrections);
      assert(
        candidate.audit.changes.every((x) => Date.now() < Date.parse(x.expiresAt)),
        'Expired corrections require a new review',
      );
    }
  }
  assert(Date.now() < Date.parse(plan.expiresAt), 'Stage approval expired during verification');
  return coverage;
}
async function supervise(c, step, ref) {
  assert(['prepare', 'start', 'upload', 'promote', 'reconcile'].includes(step));
  const { root, state, site } = c,
    lib = site + '/scripts/publication/';
  assert.equal(version(root), c.feedRevision);
  assert.equal(version(site), c.siteRevision);
  idle(root);
  const last = days(state).at(-1);
  assert(last?.done, 'No complete daily candidate');
  const dir = last.dir,
    source = dir + '/candidate.json',
    candidate = json(source);
  require('./decline').assertOpen(c, dir);
  if (step !== 'reconcile') {
    assert(!require('./waived-backup').match({ id: candidate.packageId }),
      'This ownership recovery permits review only. Use a separately approved replacement.');
  }
  const plan = pinned(ref);
  const hash = file(source).sha256;
  assert.equal(candidate.current.handoff, dir + '/delivery');
  const { deliveryPin } = candidate.current;
  const checkDelivery = () =>
    checkedDelivery(dir, deliveryPin, candidate.packageId, candidate.manifestSha256);
  checkDelivery();
  if (step !== 'reconcile') assert(!present(dir + '/completion.json'), 'Already completed');
  let coverage;
  try {
    coverage = scope(plan, step, candidate, hash, c, dir);
  } catch (e) {
    if (e.code !== 'STALE_CORRECTIONS' || !e.retry || step === 'reconcile') throw e;
    await require('./revalidation').revalidate(c, hash, e.coverage);
    assert.deepEqual(pinned(ref), plan);
    coverage = scope(plan, step, candidate, file(source).sha256, c, dir);
  }
  const { current, run, audit, auditPin } = json(dir + '/accepted.json');
  assert.deepEqual(await discover(root, site), current);
  assert.deepEqual(await backup(root, current, run), candidate.archive);
  assert.deepEqual(
    await reference(root, current, dir + '/delivery', deliveryPin, auditPin),
    candidate.current,
  );
  const config = pinned(c.baseline),
    previous = pinned({ reference: config.production.receipt, sha256: config.production.sha256 });
  const expectedTarget = { accountId: previous.accountId, worker: previous.worker };
  const cloud = config.cloudflare;
  assert.equal(cloud.configPath, site + '/wrangler.toml');
  const { createWranglerReader } = await import(lib + 'cloudflare.mjs');
  const reader = createWranglerReader({ ...cloud, ...expectedTarget });
  const store = config.b1Store,
    work = fs.mkdtempSync(dir + '/check-');
  const initial = dir + '/attempt.json',
    active = present(initial) ? json(initial) : null;
  if (step === 'reconcile') {
    assert(
      active && active.attemptId === plan.attemptId && active.candidateId === plan.candidateId,
      'Reconciliation requires the exact existing attempt',
    );
  }
  const prior =
    step === 'reconcile'
      ? {
          receipt: previous,
          receiptSha256: config.production.sha256,
          previous: pinned({ reference: config.quality.config, sha256: config.quality.sha256 }).current,
        }
      : await baseline({ ...c, active }, work, reader);
  assert.equal(prior.receiptSha256, candidate.previousReceipt);
  const fresh = await preview(work, site, prior, candidate.current);
  checkCandidate(dir, candidate, fresh, audit, json(dir + '/backup.json'));
  function check() {
    idle(root);
    if (step !== 'reconcile') assert(!present(dir + '/completion.json'), 'Already completed');
    assert.deepEqual(pinned(ref), plan);
    checkDelivery();
    assert.equal(
      file(root + '/data/jobs/history/jobs-history.duckdb.history-operation.json').sha256,
      current.journal,
    );
    assert.equal(file(root + '/data/jobs/history/daily-backup-state.json').sha256, candidate.archive.state);
    assert.equal(file(candidate.archive.folder + '/VERIFIED.json').sha256, candidate.archive.proof);
    assert.equal(file(candidate.archive.folder + '/manifest.json').sha256, candidate.archive.manifest);
    assert.equal(version(site), c.siteRevision);
    assert.equal(version(root), c.feedRevision);
    scope(plan, step, candidate, file(source).sha256, c, dir);
  }
  // Prior observation and preview can outlast an approval. Recheck before
  // creating a candidate and again before opening a new attempt.
  if (step !== 'reconcile') check();
  const qualified = await release.prepare(site, prior, candidate, plan.review, store);
  const { candidateId } = qualified;
  if (coverage) assert.equal(candidateId, coverage.candidateId);
  if (step === 'prepare') {
    assert(!active);
    check();
    if (!present(dir + '/prepared.json')) record(dir + '/prepared.json', qualified);
    assert.deepEqual(json(dir + '/prepared.json'), qualified);
    return { state: 'CANDIDATE_ARCHIVE_REQUIRED', dir, candidateId };
  }
  assert.deepEqual(json(dir + '/prepared.json'), qualified);
  assert.equal(plan.candidateId, candidateId);
  const { createSupervisedAttempts } = await import(lib + 'offline-attempt.mjs');
  const attempts = createSupervisedAttempts({
    store,
    candidateId,
    wranglerPath: cloud.wranglerPath,
    configPath: cloud.configPath,
    reader,
    expectedTarget,
    authorizeOperation: async (request) => {
      assert(['upload', 'promote'].includes(step), 'This plan cannot authorize a mutation');
      check();
      assert.equal(
        request.scope,
        step === 'upload' ? 'cloudflare-version-upload' : 'cloudflare-version-promotion',
      );
      assert.equal(request.versionId, plan.versionId ?? null);
      pinned(plan.operation);
      return plan.operation;
    },
  });
  check();
  function completion(event) {
    assert.equal(event.state, 'publication-completed');
    const name = dir + '/completion.json';
    if (!present(name)) record(name, event);
    assert.deepEqual(json(name), event);
    return { state: 'RECEIPT_AND_ARCHIVE_REQUIRED', dir, attemptId: active.attemptId };
  }
  if (step === 'reconcile') {
    assert(active && active.candidateId === candidateId && active.attemptId === plan.attemptId);
    const event = await release.resume(observations(attempts), active.attemptId);
    if (event.state === 'hosted-version-verified')
      return {
        state: 'PROMOTION_AUTHORITY_REQUIRED',
        dir,
        attemptId: active.attemptId,
        versionId: event.evidence.versionId,
      };
    return completion(event);
  }
  await archive(plan.rollback, 'completed', previous.candidateId, previous.hashes, {
    id: previous.attemptId,
    state: 'publication-completed',
    head: previous.attemptHeadSha256,
  });
  await archive(plan.candidateArchive, 'candidate', candidateId, qualified.hashes);
  const { observeLiveProduction, observeLiveHosted } = await import(lib + 'live-network.mjs');
  const { parseSecurityHeaders } = await import(lib + 'public-check.mjs');
  const expected = (m) => ({
    packageId: m.packageId,
    listingCount: m.listingCount,
    jobsSha256: m.hashes['jobs.json'],
    hashes: m.hashes,
    securityHeaders: parseSecurityHeaders(
      fs.readFileSync(store + '/candidates/' + m.candidateId + '/assets/_headers', 'utf8'),
    ),
  });
  const { readObservation, hostedOrigin } = require('./readiness');
  const sample = await readObservation(observeLiveProduction, { ...expectedTarget, ...expected(previous) });
  record(work + '/prior-check.json', sample);
  assert.equal(sample.state, 'public-website-verified');
  if (step === 'start') {
    assert(!active);
    check();
    const start = await attempts.start(qualified.options);
    record(initial, { ...start, candidateId });
    assert.equal(start.state, 'candidate-build-qualified');
    return { state: 'UPLOAD_AUTHORITY_REQUIRED', dir, candidateId, attemptId: start.attemptId };
  }
  assert(active && active.candidateId === candidateId && active.attemptId === plan.attemptId);
  const { loadAttempt } = await import(lib + 'attempt-read.mjs');
  const chain = await loadAttempt(store + '/attempts/' + active.attemptId, candidateId, 'supervised-live');
  const attempt = { id: active.attemptId, state: chain.last.state, head: chain.previous };
  if (step === 'upload') {
    assert.equal(attempt.state, 'candidate-build-qualified');
    await archive(plan.preupload, 'preupload', candidateId, qualified.hashes, attempt);
    pinned(plan.operation);
    const result = await release.upload(attempts, active.attemptId);
    return {
      state: 'PROMOTION_AUTHORITY_REQUIRED',
      dir,
      attemptId: active.attemptId,
      versionId: result.evidence.versionId,
    };
  }
  await archive(plan.hosted, 'hosted', candidateId, qualified.hashes, attempt);
  await archive(plan.prepromotion, 'prepromotion', candidateId, qualified.hashes, attempt);
  const events = await attempts.read(active.attemptId),
    lastEvent = events.at(-1);
  assert.equal(lastEvent.state, 'hosted-version-verified');
  assert.equal(lastEvent.evidence.versionId, plan.versionId);
  const origin = hostedOrigin(lastEvent.evidence.url, plan.versionId, previous.worker);
  const uploaded = events.filter((e) => e.state === 'uploaded-version-identified');
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].evidence.versionId, plan.versionId);
  assert.equal(hostedOrigin(uploaded[0].evidence.previewUrl, plan.versionId, previous.worker), origin);
  const hosted = await readObservation(observeLiveHosted, {
    versionId: plan.versionId,
    url: origin,
    worker: previous.worker,
    expected: expected({ ...candidate, candidateId, hashes: qualified.hashes }),
  });
  record(work + '/hosted-check.json', hosted);
  assert(hosted.passed && hosted.evidenceMode === 'live');
  assert.equal(hosted.url, origin + '/');
  assert.equal(hosted.versionId, plan.versionId);
  const result = await release.promote(attempts, active.attemptId);
  return completion(result);
}
function observations(attempts) {
  return Object.freeze(
    Object.fromEntries(
      ['read', 'reconcileUpload', 'hosted', 'reconcilePromotion', 'verifyProduction', 'complete'].map(
        (name) => [name, attempts[name].bind(attempts)],
      ),
    ),
  );
}
module.exports = { supervise, scope, archive, observations };
