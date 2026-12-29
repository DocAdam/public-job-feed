'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs'),
  os = require('node:os');
const { record } = require('../lib/fixture-trend-contract');
const fixture = require('./fixtures/daily-evidence');
const { resolve } = require('../lib/daily/evidence');
const { replacement } = require('../lib/daily/supersession');

test('direct, repair and Dec 16 correction remain distinct from deployment', () => {
  for (const kind of ['REFRESH', 'HISTORY_REPAIR', 'PACKAGE_CORRECTION']) {
    const x = fixture(kind),
      r = resolve(x);
    assert.equal(r.kind, kind);
    assert.equal(r.state, 'RECORDED');
    assert.equal(r.source, x.refreshRun.RunId);
    assert.equal(r.report, x.historyBackup);
    assert(!('published' in r));
    for (const alter of [
      (y) => (y.journal.id = randomUUID()),
      (y) => (y.journal.newHash = 'b'.repeat(64)),
      (y) => (y.refreshRun.RunId = randomUUID()),
      (y) => (y.historyBackup.Imported = 2),
      (y) => (y.validation.generation = randomUUID()),
      (y) => (y.validation.simulated = true),
      (y) => (y.validation.errors = ['error']),
      (y) => (y.validation.pending_snapshots = ['pending']),
      (y) => (y.historyBackup.Simulation = true),
      (y) => (y.historyBackup.GeneratedAt = [y.historyBackup.GeneratedAt]),
      (y) => (y.historyBackup.LastVerified.verifiedAt = y.backupState.lastVerified.verifiedAt = '1970'),
      (y) => (y.backupState.lastVerified.verifiedAt = '2021-01-01T00:00:00Z'),
      (y) => (y.historyBackup.LastVerified.snapshot = '20261216-0615'),
      (y) => (y.historyBackup.LastVerified.generation = randomUUID()),
      (y) => (y.historyBackup.GeneratedAt = '2099-01-01T00:00:00Z'),
      (y) => (y.historyBackup.RunType = 'UNKNOWN'),
      (y) => (y.historyBackup.LastVerified = null),
      (y) => (y.historyBackup.PackageRun = '20261215-1206'),
      (y) => (y.backupState = null),
    ]) {
      const y = structuredClone(x);
      alter(y);
      assert.equal(resolve(y).report, null);
    }
  }
});
function withSupplement(outcome) {
  const x = fixture('REFRESH', '20261214-0605'),
    d = x.historyBackup;
  x.supplement = {
    ...structuredClone(d),
    RunId: randomUUID(),
    Mode: 'BACKUP_ONLY',
    GeneratedAt: new Date(Date.parse(d.GeneratedAt) + 1).toISOString(),
    Imported: 0,
    Generation: x.journal.id,
    DatabaseHash: x.journal.newHash,
  };
  x.refreshRun.Status = 'RECOVERY_REQUIRED';
  x.refreshRun.ExitCode = 1;
  d.Backup = outcome;
  d.LastVerified = null;
  d.Warnings = ['inventory changed'];
  return x;
}

test('only a strictly later backup-only report can cover a failed or skipped backup', () => {
  for (const outcome of ['FAILED', 'SKIPPED']) {
    const x = withSupplement(outcome);
    const at = Date.parse(x.historyBackup.GeneratedAt);
    for (const timestamp of [
      new Date(at - 1).toISOString(),
      x.historyBackup.GeneratedAt,
      '2026-12-16T07:43:51.000-06:00', // Same instant as the original report.
      'invalid',
      '2099-01-01T00:00:00Z',
    ]) {
      const held = resolve({ ...x, supplement: { ...x.supplement, GeneratedAt: timestamp } });
      assert.equal(held.state, 'MISMATCH', outcome + ' at ' + timestamp);
      assert.equal(held.original, outcome);
      assert.equal(held.report, null);
      assert.equal(held.backupRun, undefined);
    }
    const later = resolve(x);
    assert.equal(later.state, 'RECOVERED');
    assert.equal(later.original, outcome);
    assert.equal(later.run, x.historyBackup.RunId);
    assert.equal(later.backupRun, x.supplement.RunId);
  }
});

test('Dec 14 failed backup and zero-import supplement keep independent provenance', () => {
  const x = withSupplement('FAILED'), d = x.historyBackup;
  const r = resolve(x);
  assert.equal(r.original, 'FAILED');
  assert.equal(r.state, 'RECOVERED');
  assert.equal(r.report, x.supplement);
  // Status omits the full report. Retain the result and time on the summary.
  assert.equal(r.originalStatus, 'RECOVERY_REQUIRED');
  assert.equal(r.effectiveBackup, 'PASS');
  assert.equal(r.verifiedAt, '2026-12-16T13:42:52.000Z');
  for (const patch of [
    { Mode: 'UPDATE_AND_BACKUP' },
    { Imported: 1 },
    { RunId: d.RunId },
    { Simulation: true },
    { GeneratedAt: '2000-01-01' },
    { Generation: randomUUID() },
    { DatabaseHash: 'b'.repeat(64) },
    { Warnings: ['error'] },
  ]) {
    assert.equal(resolve({ ...x, supplement: { ...x.supplement, ...patch } }).report, null);
  }
  assert.equal(resolve({ ...x, supplement: null }).state, 'BACKUP_REQUIRED');
});
test('one later-day supersession needs the exact candidate, time, owner scope and no prepared or open attempt', (t) => {
  const dir = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/supersede-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const generation = randomUUID(),
    packageId = '20261216-0716',
    previousReceipt = 'a'.repeat(64);
  const candidate = { packageId, generation, previousReceipt };
  const digest = record(dir + '/candidate.json', candidate).sha256;
  record(dir + '/done.json', { candidate: digest });
  const args = {
    last: { dir, done: true, day: '2026-12-16', generation, packageId },
    base: { id: packageId, generation },
    today: '2026-12-17',
    prior: { receipt: { packageId: '20261215-1206' }, receiptSha256: previousReceipt, incomplete: [] },
    profileSha256: 'b'.repeat(64),
    now: Date.parse('2026-12-17T14:00:00Z'),
  };
  const plan = {
    state: 'approved',
    approvedBy: 'owner',
    step: 'supersede',
    reason: 'Synthetic fixture',
    day: args.today,
    generation,
    packageId,
    previousReceipt,
    candidateSha256: digest,
    profileSha256: args.profileSha256,
    approvedAt: '2026-12-17T13:00:00Z',
    expiresAt: '2026-12-17T15:00:00Z',
    deferred: [],
  };
  const pin = (obj) => {
    const reference = dir + '/' + randomUUID();
    return { reference, sha256: record(reference, obj).sha256 };
  };
  args.ref = pin(plan);
  assert.deepEqual(replacement(args).plan, plan);
  for (const patch of [
    { approvedBy: 'job' },
    { reason: ' ' },
    { step: 'upload' },
    { candidateSha256: 'c'.repeat(64) },
    { previousReceipt: 'd'.repeat(64) },
    { generation: randomUUID() },
    { day: '2026-12-18' },
    { expiresAt: '2026-12-17T14:00:00Z' },
    { profileSha256: 'd'.repeat(64) },
    { operation: {} },
  ])
    assert.throws(() => replacement({ ...args, ref: pin({ ...plan, ...patch }) }));
  const decline = { sha256: 'e'.repeat(64), recordedAt: '2026-12-16T20:00:00Z' };
  const exact = pin({ ...plan, declineSha256: decline.sha256 });
  assert.throws(() => replacement({ ...args, decline }));
  assert.throws(() => replacement({ ...args, ref: exact }));
  assert.throws(() => replacement({ ...args, ref: exact, decline: { ...decline, sha256: 'f'.repeat(64) } }));
  assert.throws(() => replacement({ ...args, ref: exact, decline: { ...decline, recordedAt: plan.approvedAt } }));
  assert.equal(replacement({ ...args, ref: exact, decline }).plan.declineSha256, decline.sha256);
  assert.throws(() => replacement({ ...args, today: args.last.day }));
  assert.throws(() =>
    replacement({
      ...args,
      prior: { ...args.prior, incomplete: [{ state: 'promotion-outcome-uncertain' }] },
    }),
  );
  for (const name of ['prepared', 'attempt', 'completion']) {
    const file = dir + '/' + name + '.json';
    record(file, {});
    assert.throws(() => replacement(args));
    fs.unlinkSync(file);
  }
  fs.appendFileSync(dir + '/candidate.json', ' ');
  assert.throws(() => replacement(args));
});

test('a failed report cannot grant its own waiver or reuse it for a different edition', t => {
  const root = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/waiver-review-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = root + '/.scratch/gdj-stabilization-implementation/waiver-20261225';
  fs.mkdirSync(dir, { recursive: true });
  record(dir + '/review.json', { root, review: { waiver: true, snapshot: '20261223-0752' } });
  const { edition } = require('../lib/daily/evidence');
  assert.throws(() => edition(root, { id: '20261223-0752' }), /Unreviewed backup waiver/);
  const reports = root + '/data/jobs/reports';
  fs.mkdirSync(reports, { recursive: true });
  const RunId = randomUUID(), id = '20261225-0900';
  record(reports + '/refresh-run.json', { RunId, Status: 'RECOVERY_REQUIRED', ExitCode: 1 });
  record(reports + '/daily-history-backup.json', {
    RunId, LatestSnapshot: id, History: 'PASS', Backup: 'FAILED', additionalBackup: 'WAIVED',
  });
  const later = edition(root, { id });
  assert.equal(later.state, 'MISSING');
  assert.equal(later.original, 'FAILED');
  assert.equal(later.backupRun, undefined);
  assert.equal(later.additionalBackup, undefined);
});
