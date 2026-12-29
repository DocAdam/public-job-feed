'use strict';
const assert = require('node:assert/strict'),
  fs = require('node:fs');
const { chicago, plan } = require('../../lib/daily/workflow');
const { resume } = require('../../lib/daily/publication');
const { withOperation } = require('../../lib/cooperative-operation');
const { link, resolve } = require('../../lib/daily/evidence');
const { json, file } = require('../../lib/fixture-trend-contract');
const { pinned } = require('../../lib/daily/settings');
const { archive } = require('../replay/fixtures');
const folders = [
  'correction-20261212-elgkemim',
  'approved-correction-20261213-oUJWZd',
  'approved-correction-20261215-y5XybP',
  'approved-correction-20261216-SnMEEq',
];
const prior = (folder) =>
  (folder.startsWith('approved') ? 'before-local-install/' : 'before/reports/') + 'daily-history-backup.json';
function references(home) {
  const root = home + '/Library/Application Support/Public Job Feed/operational-evidence/';
  const paths = [
    'before/daily-history-backup',
    'before/refresh-run',
    'before/jobs-history.duckdb.history-operation',
    'before/validation',
    'daily-backup-state',
    'history-backup-only',
  ].map((n) => 'recovery-20261214-7thb5g2I/' + n + '.json');
  for (const f of folders) paths.push(f + '/' + prior(f), f + '/daily-history-backup.json');
  return Object.fromEntries(
    paths.map((k) => {
      assert.equal(fs.realpathSync(root + k), root + k);
      return [k, file(root + k).sha256];
    }),
  );
}
async function incidents({ work, home, time }) {
  const outcomes = {};
  // A synthetic review inbox receives a draft. A response can only defer it.
  const createdAt = Date.parse(time);
  const baseline = pinned(archive(home).baselineRef);
  const { digest } = require('./contract');
  const sample = {
    packageId: '20261216-0716',
    handoffId: 'exercise',
    manifestSha256: digest({ simulation: true, time }),
    comparison: digest([]),
    previousReceipt: baseline.production.sha256,
  };
  const draft = require('../../lib/daily/readiness').proposal(sample, digest(sample), {});
  assert(!draft.authority && draft.next === 'REVIEW_DRAFT');
  const deliveredAt = createdAt + 1500,
    respondedAt = deliveredAt + 90000;
  const inbox = {
    simulated: true,
    authority: false,
    action: 'defer',
    approvalCreatedAt: time,
    approvalDeliveredAt: new Date(deliveredAt).toISOString(),
    operatorResponseMs: respondedAt - deliveredAt,
    externalWaitMs: deliveredAt - createdAt,
    verifiedPublicationMs: null,
  };
  const previous = { id: '20261216-0716', generation: 'previous' },
    day = { day: '2026-12-16', done: true, packageId: previous.id, generation: previous.generation };
  const complete = { days: [day], base: previous, published: previous.id, action: 'run', today: day.day };
  const expect = (name, input, want) => {
    const got = plan({ ...complete, ...input });
    assert.equal(got, want);
    outcomes[name] = got;
  };
  expect('duplicate', {}, 'DUPLICATE');
  expect('restart', { days: [{ ...day, done: false }], action: 'recover' }, 'RESUME');
  expect('midnight', { published: '20261215-1206', today: '2026-12-17' }, 'QUALITY_REVIEW_REQUIRED');
  expect('unlinked', { days: [], published: '20261215-1206' }, 'RECOVERY_REQUIRED');
  const clocks = [
    ['2026-03-08T07:59:59Z', '2026-03-08T08:00:00Z', '2026-03-08'],
    ['2026-11-01T06:15:00Z', '2026-11-01T07:15:00Z', '2026-11-01'],
  ];
  for (const [first, next, date] of clocks) {
    assert.equal(chicago(first), date);
    assert.equal(chicago(next), date);
    const id = date.replaceAll('-', '') + '-0115';
    expect(
      date,
      {
        today: chicago(next),
        days: [{ ...day, day: chicago(first), packageId: id }],
        base: { ...previous, id },
        published: id,
      },
      'DUPLICATE',
    );
  }
  const lock = work + '/contention';
  fs.mkdirSync(lock);
  for (const other of ['refresh', 'maintenance']) {
    await withOperation(lock, 'refresh', async (owner) => {
      const marker = file(lock + '/operation.lock');
      await assert.rejects(
        withOperation(lock, other, async () => assert.fail('Competing work started')),
        { code: 'EEXIST' },
      );
      owner.verify();
      assert.deepEqual(file(lock + '/operation.lock'), marker);
      outcomes[other] = 'blocked';
    });
    assert(!fs.existsSync(lock + '/operation.lock') && !fs.existsSync(lock + '/operation.release'));
  }
  const events = [];
  for (const state of ['upload-outcome-uncertain', 'promotion-outcome-uncertain']) {
    const receiver = {
      read: async () => [{ state }],
      reconcileUpload: async () => ({ state: 'uploaded-version-identified' }),
      hosted: async () => ({ state: 'hosted-version-verified' }),
      reconcilePromotion: async () => ({ state: 'deployment-observed' }),
      verifyProduction: async () => ({ state: 'simulated-production-deployment-verified' }),
      complete: async () => ({ state: 'simulated-publication-completed' }),
      upload: () => assert.fail('duplicate upload'),
      promote: () => assert.fail('duplicate promotion'),
    };
    const done = await resume(receiver, 'fixture', { hosted: {}, production: {} });
    assert.equal(
      done.state,
      state.startsWith('upload') ? 'hosted-version-verified' : 'simulated-publication-completed',
    );
    events.push([state, done.state]);
    receiver.reconcileUpload = receiver.reconcilePromotion = async () => ({ state });
    await assert.rejects(resume(receiver, 'fixture', {}), /Reconcile|reconciliation/);
  }
  const E = home + '/Library/Application Support/Public Job Feed/operational-evidence/';
  const archived = E + 'recovery-20261214-7thb5g2I/';
  const get = (n) => json(archived + n + '.json');
  const evidence = {
    packageRun: '20261214-0605',
    historyBackup: get('before/daily-history-backup'),
    refreshRun: get('before/refresh-run'),
    journal: get('before/jobs-history.duckdb.history-operation'),
    validation: get('before/validation'),
    backupState: get('daily-backup-state'),
    supplement: get('history-backup-only'),
  };
  assert.equal(resolve(evidence).state, 'RECOVERED');
  assert.equal(resolve({ ...evidence, supplement: null }).state, 'BACKUP_REQUIRED');
  assert.equal(resolve({ ...evidence, backupState: null }).state, 'MISSING');
  const receipts = [baseline.production, ...baseline.production.historicalReceipts].map((x) =>
    pinned({ reference: x.receipt, sha256: x.sha256 }),
  );
  const replacements = [];
  for (const folder of folders) {
    const r = E + folder + '/',
      old = json(r + prior(folder)),
      d = json(r + 'daily-history-backup.json');
    assert.equal(d.RunType, 'PACKAGE_CORRECTION');
    assert.equal(d.SourceRunId, old.RunId);
    assert.notEqual(d.RunId, old.RunId);
    const receipt = receipts.find((x) => x.packageId === d.PackageRun);
    assert(receipt && !receipts.some((x) => x.packageId === old.LatestSnapshot));
    const ref =
      home +
      '/Library/Application Support/Public Job Feed/publication-handoffs/v1/handoffs/' +
      d.PackageRun +
      '-supervised/handoff.json';
    assert.equal(file(ref).sha256, receipt.manifestSha256);
    const h = json(ref).history;
    link({ id: d.PackageRun, generation: h.generation, database: h.databaseSha256 }, d);
    replacements.push({
      collection: old.RunId,
      original: old.LatestSnapshot,
      correction: d.RunId,
      replacement: d.PackageRun,
      count: receipt.listingCount,
    });
  }
  return {
    records: replacements.length,
    inbox,
    outcomes,
    simulatedReconciliation: events,
    dispatches: 0,
    replacements,
    recovery: 'zero-import supplement required',
  };
}
module.exports = { incidents, references };
