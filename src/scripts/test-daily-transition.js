'use strict';
// Exercise the real plan, evidence resolver and request log in an isolated tree.
// Stub deployment, external drive and collector, with no live credentials or network.
const { test } = require('node:test');
const assert = require('node:assert/strict'),
  fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { execFileSync } = require('node:child_process');
const { record, json, file } = require('../lib/fixture-trend-contract');
const fixture = require('./fixtures/daily-evidence');

test('a held edition survives missing drive, stale approval, a pre-launch crash and a duplicate request', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + '/gdj-transition-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = tmp + '/feed',
    site = tmp + '/site',
    state = tmp + '/private',
    day = '2020-01-02',
    dir = state + '/' + day;
  const save = (p, obj) => {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    return { reference: p, sha256: record(p, obj).sha256 };
  };
  const rev = (base) => {
    fs.mkdirSync(base);
    const command = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=test@example.invalid',
          ...args,
        ],
        { cwd: base, encoding: 'utf8' },
      ).trim();
    command('init', '-q');
    command('commit', '-qm', 'fixture', '--allow-empty');
    return command('rev-parse', 'HEAD');
  };
  const c = {
    root,
    site,
    state,
    feedRevision: rev(root),
    siteRevision: rev(site),
    policy: save(tmp + '/policy.json', { version: 1, records: [] }),
  };
  const pin = save(root + '/.gdj-daily.json', c);
  const x = fixture('REFRESH', '20200102-0600'),
    old = { handoff: 'fixture' };
  const base = {
    id: x.packageRun,
    generation: x.journal.id,
    database: x.journal.newHash,
    journal: 'journal',
  };
  const receipt = 'a'.repeat(64),
    prior = { receiptSha256: receipt, receipt: { packageId: '20200101-0600' }, incomplete: [] };
  const start = save(dir + '/request.json', { day });
  const cand = save(dir + '/candidate.json', {
    packageId: base.id,
    generation: base.generation,
    previousReceipt: receipt,
    current: old,
  });
  save(dir + '/done.json', { request: start.sha256, candidate: cand.sha256 });
  for (const p of [
    'catalogs/catalog-manifest.json',
    'catalogs/crawl/crawl-queue.json',
    'jobs/state/board-state.json',
    'jobs/index/batch-index.json',
    'jobs/index/board-latest-fetch.json',
    'jobs/batches/fixture',
  ])
    save(root + '/data/' + p, { fixture: true });
  for (const [p, r] of Object.entries({
    'history/jobs-history.duckdb.history-operation': x.journal,
    'history/validation': x.validation,
    'history/daily-backup-state': x.backupState,
    'reports/refresh-run': x.refreshRun,
    'reports/daily-history-backup': x.historyBackup,
  }))
    save(root + '/data/jobs/' + p + '.json', r);
  let drive = false,
    launches = 0,
    crash = true;
  t.mock.method(require('../lib/daily/admission'), 'discover', async () => base);
  t.mock.method(require('../lib/daily/website'), 'reference', async () => old);
  t.mock.method(require('../lib/daily/website'), 'baseline', async () => prior);
  t.mock.method(require('../lib/daily/readers'), 'head', () => ({ m: base }));
  t.mock.method(require('../lib/daily-history-backup'), 'probeDrive', async () => drive);
  let measurements = 0, failAt = 0;
  t.mock.method(require('../lib/daily/capacity'), 'measure', async () => ({
    issues: ++measurements === failAt ? ['external backup space'] : [],
  }));
  t.mock.method(require('../lib/ordinary-refresh'), 'runOrdinary', async (_, args, context) => {
    if (crash) throw Error('pre-launch interruption');
    const hold = await context.checkBase();
    if (hold) return hold;
    launches++;
    throw Error('post-launch interruption');
  });
  const { perform, chicago } = require('../lib/daily/workflow');
  const today = chicago(new Date().toISOString()),
    request = state + '/' + today + '/request.json';
  const approval = {
    step: 'supersede',
    approvedBy: 'owner',
    state: 'approved',
    day: today,
    reason: 'Synthetic case',
    generation: base.generation,
    packageId: base.id,
    previousReceipt: receipt,
    profileSha256: pin.sha256,
    candidateSha256: cand.sha256,
    deferred: [],
    approvedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  const decision = save(tmp + '/decision.json', approval);
  const status = await perform(c, 'status');
  assert.equal(status.state, 'QUALITY_REVIEW_REQUIRED');
  assert.deepEqual(
    [status.accepted, status.selected, status.published, status.sheet],
    [base.id, base.id, prior.receipt.packageId, null],
  );
  for (const command of ['run', 'recover'])
    assert.equal((await perform(c, command)).state, 'QUALITY_REVIEW_REQUIRED');
  await assert.rejects(
    perform(c, 'supersede', save(tmp + '/expired.json', { ...approval, expiresAt: approval.approvedAt })),
  );
  assert.equal((await perform(c, 'supersede', decision)).state, 'BACKUP_REQUIRED');
  assert(!fs.existsSync(request));
  drive = true;
  assert.equal(measurements, 0);
  failAt = 1;
  assert.equal((await perform(c, 'supersede', decision)).state, 'CAPACITY_REQUIRED');
  assert(!fs.existsSync(request));
  assert.equal(launches, 0);
  crash = false;
  failAt = 3;
  assert.equal((await perform(c, 'supersede', decision)).state, 'CAPACITY_REQUIRED');
  assert(fs.existsSync(request));
  assert(!fs.existsSync(path.dirname(request) + '/launch.json'));
  assert.equal(launches, 0);
  assert.equal((await perform(c, 'run')).state, 'RECOVERY_REQUIRED');
  assert.equal((await perform(c, 'recover')).state, 'UNLAUNCHED');
  assert.equal(measurements, 3);
  crash = true;
  await assert.rejects(perform(c, 'supersede', decision), /pre-launch/);
  assert.equal(json(request).supersession.sha256, decision.sha256);
  assert.equal((await perform(c, 'run')).state, 'RECOVERY_REQUIRED');
  assert.equal((await perform(c, 'recover')).state, 'UNLAUNCHED');
  assert.equal((await perform(c, 'run')).state, 'QUALITY_REVIEW_REQUIRED');
  crash = false;
  await assert.rejects(perform(c, 'supersede', decision), /post-launch/);
  assert.equal((await perform(c, 'run')).state, 'RECOVERY_REQUIRED');
  await assert.rejects(perform(c, 'supersede', decision));
  assert.equal(launches, 1);
  assert.equal(file(cand.reference).sha256, cand.sha256);
});
