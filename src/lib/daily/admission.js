'use strict';
const assert = require('node:assert/strict'),
  path = require('node:path'),
  fs = require('node:fs');
const { directory, file, json, present, sha } = require('../fixture-trend-contract');
const { verify, uuid, releaseFiles } = require('../release-evidence');
const daily = require('../daily-history-backup');
const files = require('../history-backup-files');
const { policyFor } = require('./settings');
const { upload, review, summary, datedAudit } = require('./edition-paths');
function idle(root, owner) {
  if (owner) {
    assert(require('../cooperative-operation').isOperationOwner(owner, root));
    owner.verify();
  }
  const base = root + '/data/jobs/',
    db = base + 'history/jobs-history.duckdb';
  for (const p of [
    root + '/operation.release',
    ...(owner ? [] : [root + '/operation.lock']),
    db + '.wal',
    db + '.history-lock',
    db + '.history-recovery-lock',
    base + 'batches/.batch-maintenance.lock',
    base + 'state/feed-refresh.lock',
    base + 'state/maintenance.lock',
  ]) {
    if (present(p)) throw Object.assign(Error('Preserve owner or recovery marker ' + p), { code: 'OWNED' });
  }
}
function continuity(v, previous) {
  requireUnscoped(v);
  const c = v.continuity;
  assert.equal(v.format, 'v2');
  assert.equal(v.status, 'passed');
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.pending_snapshots, []);
  assert.equal(c.version, 1);
  assert.match(c.base_generation, uuid);
  assert.match(c.timeline_sha256, /^[a-f0-9]{64}$/);
  assert(Number.isSafeInteger(c.mapped) && c.mapped > 0);
  assert.equal(c.unresolved, 0);
  if (previous) {
    assert.equal(c.base_generation, previous.base_generation);
    assert.equal(c.timeline_sha256, previous.timeline_sha256);
    assert(c.mapped >= previous.mapped, 'Continuity count decreased');
  }
  return c;
}
async function discover(root, site, previous) {
  const shadow = await import(site + '/scripts/publication/shadow.mjs');
  const s = await shadow.discover(root);
  const j = json(s.journalPath),
    v = json(s.validationPath);
  assert.equal(j.state, 'accepted');
  assert.match(s.generation, uuid);
  checkListingCount(v.latest.good_postings, s.listingCount);
  assert(!s.unaccepted.some((x) => x.state !== 'excluded'), 'Unaccepted dated package');
  assert.equal(s.sourceHashes[upload], file(j.root + '/latest/' + upload).sha256);
  assert.equal(await require('../package-status').packageIdentity(j.root + '/latest'), s.packageId);
  const result = {
    id: s.packageId,
    generation: s.generation,
    database: s.databaseSha256,
    journal: s.journalSha256,
    validation: s.validationSha256,
    count: s.listingCount,
    continuity: continuity(v, previous?.continuity),
    ids: s.acceptedIds,
    upload: s.sourceHashes[upload],
  };
  if (previous) {
    assert.equal(j.kind, 'update');
    assert.equal(j.oldHash, previous.database);
    assert.deepEqual(result.ids, [...previous.ids, result.id]);
    assert(result.id > previous.id && result.generation !== previous.generation);
    assert.equal(j.sources.files[previous.id + '/' + upload], previous.upload);
  }
  return result;
}
const { link, releasedClosure, requireUnscoped, checkArchiveScope, checkListingCount } = require('./evidence');
const waiver = require('./waived-backup');
async function backup(root, current, run) {
  if (waiver.match(current)) {
    idle(root);
    const evidence = await waiver.archive(root, current, run);
    idle(root);
    return evidence;
  }
  const base = root + '/data/jobs',
    db = base + '/history/jobs-history.duckdb';
  const reports = base + '/reports/';
  const recovery = require('./reconciled-history');
  const recovered = recovery.match(current);
  const supplement = require('./backup-only');
  const reviewed = supplement.match(current);
  if (reviewed) supplement.check(root, current);
  const correction = recovered && recovery.check(root, current);
  const d = recovered ? correction.report : json(reports + 'daily-history-backup.json');
  // The reader follows the original feed run. The backup follows the correction.
  assert.equal(recovered ? recovery.source : d.RunId, run);
  assert.equal(d.Imported, 1);
  const r = ['PASS', 'UNCHANGED'].includes(d.Backup) ? d : json(reports + 'history-backup-only.json');
  // The reconciliation binds a maintenance status to its own operation.
  // The source check above separately binds the reader to the failed refresh.
  const b = link(current, d, r, d.RunId),
    folder = b.folder;
  assert.equal(path.dirname(folder), daily.DRIVE + '/Public Job Feed Archives/daily-history-v1');
  assert.match(path.basename(folder), /^daily-\d{8}T\d{9}Z-[a-f0-9-]{36}$/);
  const state = base + '/history/daily-backup-state.json';
  async function checkState() {
    assert(await daily.probeDrive(root));
    const saved = json(state);
    requireUnscoped(saved);
    assert.deepEqual(saved.lastVerified, b);
  }
  await checkState();
  // An ordinary success must match the original release, even before the
  // supervisor has saved its first backup.json. A later supplement has its own proof.
  let original;
  if (!reviewed && r === d) {
    const closed = recovered ? correction.proof :
      releasedClosure(root, current, run, json(reports + 'refresh-run.json'));
    assert.equal(closed.backup, d.Backup);
    original = closed.archive;
    assert(original, 'Missing backup evidence');
  }
  const v = await files.verifyBundle(folder),
    audit = v.proof.audit;
  const validation = base + '/history/validation.json';
  assert.equal(file(validation).sha256, current.validation);
  checkArchiveScope(v, json(validation));
  checkListingCount(audit.latest.good_postings, current.count);
  assert.deepEqual(
    [
      v.generation,
      v.databaseHash,
      v.latestSnapshot,
      v.proof.verifiedAt,
      audit.latest.snapshot_id,
    ],
    [b.generation, b.databaseHash, b.snapshot, b.verifiedAt, current.id],
  );
  assert.deepEqual(audit.errors, []);
  assert.deepEqual(audit.pending_snapshots, []);
  assert.deepEqual(audit.continuity, current.continuity);
  const inputs = await daily.inputs(root, db, base + '/gsheet-package');
  assert.equal(inputs.fingerprint, v.fingerprint);
  assert.equal(files.digest(v.files.map(({ stored, storedHash, ...x }) => x)), v.fingerprint);
  assert.deepEqual(inputs.sourceManifest, json(db + '.history-operation.json').sources);
  assert.deepEqual(b.metadata, {
    policy: v.metadataPolicy || null,
    count: v.metadataFiles.length,
    digest: files.digest(v.metadataFiles),
  });
  const members = new Map(v.files.map((x) => [x.path, x.sha256]));
  for (const [n, h] of Object.entries(inputs.sourceManifest.files))
    assert.equal(members.get('snapshots/' + n), h);
  assert.equal(members.get('metadata/accepted-operation.json'), current.journal);
  assert.equal(members.get('metadata/validation'), current.validation);
  await checkState();
  const archive = {
    folder,
    manifest: file(folder + '/manifest.json').sha256,
    proof: file(folder + '/VERIFIED.json').sha256,
    state: file(state).sha256,
    verifiedAt: b.verifiedAt,
    generation: b.generation,
    report: r.RunId,
  };
  if (original) {
    assert.deepEqual(
      [folder, archive.manifest, archive.proof, archive.state, v.files.length],
      [original.folder, original.manifestFileHash, original.verificationHash, original.stateHash, original.members],
      'Backup evidence differs from the released archive',
    );
  }
  if (reviewed) {
    const work = await daily.historyFiles({ database: db, stateFile: state });
    const proof = supplement.pending({ root }, current, path.dirname(folder), work);
    assert.deepEqual([archive.manifest, archive.proof, archive.state, v.files.length],
      [proof.manifestFileHash, proof.verificationHash, proof.stateHash, proof.members]);
    assert(await daily.probeDrive(root));
    idle(root);
  }
  return archive;
}
// Observe the producer's operation before admission can wait. Admission
// verifies the outputs. Keep those exact files and absences through selection.
function pinRelease(root, watch) {
  const reports = root + '/data/jobs/reports/';
  const report = reports + 'refresh-run.json';
  const refresh = present(report) ? json(report) : null;
  const op = refresh?.OwnershipRelease?.OperationId;
  if (!refresh?.OwnershipRelease) {
    // A rehearsal without a producer cannot stand in for an admitted operation.
    return accepted => assert.equal(accepted.op, undefined, 'Missing release operation');
  }
  assert.match(op, uuid);
  assert.match(refresh.RunId, uuid);
  const ledger = root + '/operation-' + op;
  directory(ledger);
  watch(ledger);
  for (const name of ['daily-plan', 'released', 'release-intent', 'selection-ready', 'release-failed', 'recovery'])
    watch(ledger + '/' + name + '.json');
  const { selection, terminal, health } = releaseFiles(root, op, refresh.RunId);
  for (const name of [...selection, ...terminal, health]) watch(name);

  return ({ current, run, op: acceptedOp }, request) => {
    assert.equal(acceptedOp, op, 'Release operation changed');
    assert.equal(run, refresh.RunId, 'Release run changed');
    const plan = json(ledger + '/daily-plan.json');
    assert.deepEqual([plan.request, plan.run], [request, run], 'Release plan changed');
    // Reviewed interruptions have separate successor evidence. They must never
    // acquire an ordinary release by ignoring the original recovery record.
    for (const recovery of [require('./backup-only'), waiver]) {
      if (recovery.match(current)) return recovery.check(root, current);
    }
    releasedClosure(root, current, run, refresh);
  };
}

async function accepted(c, request, requestHash) {
  const root = c.root;
  idle(root);
  const current = await discover(root, c.site, request.base);
  const supplement = require('./backup-only');
  const r = waiver.match(current)
    ? await waiver.admission(root, current, request, requestHash)
    : supplement.match(current)
    ? await supplement.admission(root, current, request, requestHash)
    : await verify(root, 'persistent', current.id);
  assert(!r.simulated);
  assert.match(r.op, uuid, 'Missing release operation');
  const ledger = root + '/operation-' + r.op,
    plan = json(ledger + '/daily-plan.json');
  assert.deepEqual([plan.request, plan.run, r.upload], [requestHash, r.run, current.upload]);
  const report = json(root + '/data/jobs/reports/refresh-run.json');
  assert.equal(report.LauncherPath, root + '/launchers/Refresh Job Feed.command');
  assert.equal(report.LauncherSHA256, file(report.LauncherPath).sha256);
  assert.deepEqual(report.Arguments, []);
  assert.equal(report.GitRevision, request.revision);
  if (r.waiver) {
    assert(waiver.match(current));
    assert.deepEqual(r.waiver, waiver.check(root, current).decision);
  } else {
    const closure = r.closure ?? json(ledger + '/history-backup-closure.json');
    assert.equal(closure.generation.id, current.generation);
    assert.equal(closure.generation.databaseHash, current.database);
    assert.equal(closure.after.journalHash, current.journal);
  }
  const { audit, pin: auditPin } = datedAudit(root, current);
  assert(audit, 'Missing dated daily policy audit');
  const policy = policyFor(c);
  assert.equal(audit.policySha256, sha(JSON.stringify(policy)));
  if (policy.version === 2) {
    const manager = require('./corrections');
    manager.validateAudit(policy, audit, manager.prior(c));
  } else assert(!audit.corrections);
  idle(root);
  return { current, run: r.run, op: r.op, audit, auditPin, ...(r.waiver && { waiver: r.waiver }) };
}
// Require independent, restricted Site advice before advancing the interrupted
// request. A successful check cannot select a reader or approve publication.
async function verifyRecoveryPair(c, current) {
  if (!waiver.match(current)) return;
  idle(c.root);
  const saved = waiver.check(c.root, current);
  const { input, decision } = saved;
  const script = c.site + '/scripts/compare-shadow-backup.mjs';
  const expected = '4e0824e07cd2b147e6b18c334fd1c0f1ae65abc603651f007295cd452667ccc5';
  assert.equal(fs.realpathSync(script), script);
  assert.equal(file(script).sha256, expected, 'Unreviewed Site recovery reader');
  const { compare } = await import(script);
  const advice = compare(input);
  assert.equal(file(script).sha256, expected);
  assert.deepEqual([advice.advisoryOnly, advice.state, advice.saved, advice.additionalBackup,
    advice.ownership, advice.source, advice.package, advice.generation, advice.database, advice.count, advice.publication],
    [true, 'REVIEW_REPLACEMENT', 'FAILED', 'WAIVED', decision.ownership, decision.source,
      current.id, current.generation, current.database, current.count, false], 'Site could not verify the waiver');
  const { m, ref } = require('./readers').head(c);
  assert.deepEqual(ref, saved.done.readers);
  assert.deepEqual([advice.selection, advice.selectedPackage, advice.selected, advice.handoff],
    ['PASS', current.id, ref.sha256, saved.handoff]);
  for (const [key, time] of Object.entries(saved.times)) assert.equal(advice[key], time);
  assert.deepEqual([m.id, m.generation, m.journal, m.run], [current.id, current.generation, current.journal, decision.source]);
  assert.deepEqual(waiver.check(c.root, current), saved);
  idle(c.root);
  return advice;
}
module.exports = { pinRelease, verifyRecoveryPair, discover, accepted, idle, backup, link, continuity, upload, review, summary };
