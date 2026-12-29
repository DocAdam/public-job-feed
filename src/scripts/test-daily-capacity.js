'use strict';
// Disposable paths only. Drive identity and reported free bytes are simulated.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { sha, json } = require('../lib/fixture-trend-contract');
const { estimate, check } = require('../lib/daily/capacity');
const history = require('../lib/daily-history-backup');
const files = require('../lib/history-backup-files');
const { idle } = require('../lib/daily/admission');
const GiB = 1024 ** 3;
const ample = {
  database: 1682452480, payload: 5999728193, exportsBytes: 8312462955,
  support: 8 * 1024 ** 2, local: 90 * GiB, working: 8 * GiB, external: 100 * GiB,
};

test('count both full exports again for the reader copy, without credit for storage reclamation', () => {
  const p = estimate(ample);
  assert.equal(p.peak, p.thresholds.readers);
  assert(p.target >= 52 * GiB && p.target >= p.peak + 3 * GiB);
  assert(p.peak >= 32 * GiB + 2 * ample.exportsBytes + ample.database);
  assert(p.externalTarget >= ample.payload + GiB);
  assert(p.historyTarget >= ample.database + 5 * GiB);
  const growing = estimate({ ...ample, payload: 15 * GiB });
  assert.equal(growing.peak, growing.thresholds.restore);
  assert(growing.target > p.target);
  assert(estimate({ ...ample, support: 10 * GiB }).issues.includes('history working limit'));
  const multiple = estimate({ ...ample, local: 0, external: 0, working: 0 });
  assert.equal(multiple.issues.length, 3);
});
for (const [key, threshold] of [['local', 'target'], ['working', 'historyTarget'], ['external', 'externalTarget']])
  test(key + ' accepts the boundary and stops one byte below', () => {
    const limit = estimate(ample)[threshold];
    assert.deepEqual(estimate({ ...ample, [key]: limit }).issues, []);
    assert.equal(estimate({ ...ample, [key]: limit - 1 }).issues.length, 1);
  });
for (const key of Object.keys(ample))
  test('refuse malformed or missing ' + key, () => {
    for (const value of [-1, '100', 0.5, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => estimate({ ...ample, [key]: value }));
  });

function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + '/capacity tests '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('check a saved edition, including a recovered backup, before allocating a request', async (t) => {
  const root = scratch(t);
  const c = { root, state: root + '/state' };
  const jobs = root + '/data/jobs', db = jobs + '/history/jobs-history.duckdb';
  const drive = root + '/external';
  const archive = drive + '/Public Job Feed Archives/daily-history-v1';
  const folder = archive + '/daily-20261216T130000000Z-' + randomUUID();
  const info = { MountPoint: drive, VolumeUUID: history.DRIVE_UUID, Writable: true, Internal: false, FreeSpace: ample.external };
  const raw = require('./fixtures/daily-evidence')();
  const write = (name, data) => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const proof = { ...raw.backupState.lastVerified, folder, databaseHash: sha('database') };
  raw.journal.newHash = proof.databaseHash;
  const base = { id: raw.packageRun, generation: proof.generation, database: proof.databaseHash,
    journal: files.digest(raw.journal), validation: files.digest(raw.validation) };
  const daily = { ...raw.historyBackup, LastVerified: proof };
  const report = jobs + '/reports/daily-history-backup.json';
  const consumer = jobs + '/consumers/job-finder/latest.json';
  const now = '2026-12-16T13:42:52.000Z';
  const slice = { source: { inputPath: jobs + '/public/public-job-feed-latest.json', feedGeneratedAt: now },
    summary: { scannedRows: 10 } };
  const Outputs = { 'public-job-feed-latest.json': sha('[]'), 'public-job-feed-latest.csv': sha('CSV') };
  Object.assign(base, { run: daily.RunId, slot: 1, fire: Outputs['public-job-feed-latest.csv'],
    feed: Outputs['public-job-feed-latest.json'], files: { 'data/jobs/consumers/job-finder/latest.json': files.digest(slice) } });
  const original = { [c.state + '/reader-cache-1/public-job-feed-latest.csv']: 'CSV',
    [c.state + '/reader-cache-1/public-job-feed-latest.json']: '[]', [db]: 'database', [db + '.history-operation.json']: raw.journal,
    [jobs + '/history/validation.json']: raw.validation,
    [jobs + '/history/daily-backup-state.json']: { version: 1, operations: [], lastVerified: proof },
    [jobs + '/reports/refresh-run.json']: raw.refreshRun, [report]: daily,
    [jobs + '/reports/jobs-history-report.md']: 'report', [consumer]: slice,
    [jobs + '/reports/release-run-summary.json']: { State: 'VALIDATED', Outputs, RunId: daily.RunId, RowCount: 10, FeedGeneratedAt: now },
    [slice.source.inputPath]: '[]', [jobs + '/public/public-job-feed-latest.csv']: 'CSV',
    [archive + '/OWNER.json']: { format: files.FORMAT } };
  fs.mkdirSync(c.state);
  const table = Object.entries({ 'history/jobs-history.duckdb': base.database,
    'metadata/accepted-operation.json': base.journal, 'metadata/validation': base.validation, 'metadata/report': sha('report') })
    .map(([p, hash]) => ({ path: p, sha256: hash, bytes: 8 }));
  const members = table.map((entry, i) => ({ ...entry, stored: 'payload/00000' + i + '.gz', storedHash: sha('fixture') }));
  const m = { format: files.FORMAT, generation: base.generation, latestSnapshot: base.id,
    databaseHash: base.database, files: members, fingerprint: files.digest(table) };
  const verified = { format: files.FORMAT, verifiedAt: now, status: 'PASS', reportMatches: true, fullRestore: true,
    audit: raw.validation, manifestHash: files.digest(m), databaseHash: base.database };
  original[folder + '/manifest.json'] = m;
  original[folder + '/VERIFIED.json'] = verified;
  for (const entry of members) original[folder + '/' + entry.stored] = 'fixture';
  for (const [name, data] of Object.entries(original)) write(name, data);
  const launchers = ['daily.py', 'Refresh Job Feed.command'].map(name => root + '/launchers/' + name);
  for (const launcher of launchers) {
    write(launcher, 'fixture');
    fs.chmodSync(launcher, 0o700);
  }
  const realStat = fs.statSync;
  let wrong = null, low = null, view = base;
  t.mock.property(history, 'DRIVE', drive);
  t.mock.method(history, 'probeDrive', async () => info);
  t.mock.method(require('../lib/daily/readers'), 'head', () => ({ m: view }));
  t.mock.method(fs, 'statSync', (p, ...args) => {
    const s = realStat(p, ...args);
    if (p === wrong || String(p).startsWith(drive)) s.dev++;
    return s;
  });
  t.mock.method(fs, 'statfsSync', p => ({ bavail: p === low ? 1 : ample.local, bsize: 1 }));
  // diskGuard reads the history volume asynchronously, independently of the other paths.
  let historyFree = ample.local;
  t.mock.method(fs.promises, 'statfs', async p => {
    assert.equal(p, path.dirname(db));
    return { bavail: historyFree, bsize: 1 };
  });
  const run = () => check(c, base);
  const ok = async () => assert.deepEqual(await run(), null);
  const held = async (state = 'PREFLIGHT_REQUIRED') => assert.equal((await run()).state, state);
  await ok();
  await t.test('low asynchronous history space blocks even when synchronous paths have room', async () => {
    historyFree = 40 * GiB;
    const result = await run();
    assert.equal(result.state, 'CAPACITY_REQUIRED');
    assert.equal(result.capacity.local, historyFree);
    historyFree = 1;
    await held('PREFLIGHT_REQUIRED');
    historyFree = ample.local;
    await ok();
  });
  await t.test('the refresh owner covers both drive discovery and the archive capacity check', async () => {
    const { withOperation } = require('../lib/cooperative-operation');
    const { hasHistoryOwner } = require('../lib/cooperative-history-exec');
    const observations = [];
    const driveStat = fs.statSync;
    const observed = t.mock.method(fs, 'statSync', (p, ...args) => {
      if (p === drive) observations.push(hasHistoryOwner());
      return driveStat(p, ...args);
    });
    try {
      const result = await withOperation(root, 'refresh', owner => check(c, base, owner));
      assert.equal(result, null);
      assert(observations.length > 0 && observations.every(Boolean), 'unowned archive check');
      assert.equal(hasHistoryOwner(), false);
      idle(root);
    } finally {
      observed.mock.restore();
    }
  });
  for (const launcher of launchers) {
    await t.test('hold before collection if ' + path.basename(launcher) + ' cannot run', async () => {
      fs.chmodSync(launcher, 0o600);
      try { await held(); } finally { fs.chmodSync(launcher, 0o700); }
    });
  }
  await t.test('check the physical restore volume through an alias', async () => {
    const alias = root + '/temporary';
    fs.symlinkSync(root, alias);
    const temp = t.mock.method(os, 'tmpdir', () => alias);
    try {
      await ok();
      low = root;
      await held('CAPACITY_REQUIRED');
      low = null;
      fs.unlinkSync(alias);
      fs.writeFileSync(alias, 'not a directory');
      await held();
    } finally {
      low = null;
      temp.mock.restore();
    }
  });
  const scratchPath = fs.realpathSync(os.tmpdir());
  for (const p of [scratchPath, c.state, path.dirname(db), jobs + '/public', folder])
    await t.test('insufficient space on ' + (p === scratchPath ? 'temp' : path.relative(root, p).split('/').slice(0, 3).join('/')), async () => {
      low = p;
      await held('CAPACITY_REQUIRED');
      low = null;
      await ok();
    });
  for (const p of [scratchPath, c.state]) {
    wrong = p;
    await held();
    wrong = null;
  }
  const secondLink = db + '.second';
  fs.linkSync(db, secondLink);
  await held();
  fs.unlinkSync(secondLink);
  info.FreeSpace = 1;
  await held('CAPACITY_REQUIRED');
  info.FreeSpace = ample.external;
  info.VolumeUUID = randomUUID();
  await held();
  info.VolumeUUID = history.DRIVE_UUID;
  view = { ...base, journal: 'other' };
  await held();
  view = base;
  await ok();
  for (const [name, p, value] of [
    ['missing backup member', folder + '/' + members[0].stored, null],
    ['missing manifest', folder + '/manifest.json', null],
    ['backup belongs to another edition', report, { ...daily, LatestSnapshot: '20261215-1200' }],
    ['failed backup', report, { ...daily, Backup: 'FAILED' }],
    ['failed report', folder + '/VERIFIED.json', { ...verified, reportMatches: false }],
    ['changed report', jobs + '/reports/jobs-history-report.md', 'different'],
    ['failed restore', folder + '/VERIFIED.json', { ...verified, fullRestore: false }],
    ['changed manifest', folder + '/manifest.json', { ...m, generation: randomUUID() }],
    ['stale consumer', consumer, { ...slice, summary: { scannedRows: 9 } }],
    ['truncated export', slice.source.inputPath, '['],
    ['truncated cache', c.state + '/reader-cache-1/public-job-feed-latest.csv', 'C'],
    ['changed consumer bytes', consumer, { ...slice, altered: true }],
    ['empty export', slice.source.inputPath, ''],
  ]) await t.test(name, async () => {
    if (value === null) fs.unlinkSync(p);
    else write(p, value);
    await held();
    write(p, original[p]);
    await ok();
  });
  for (const record of ['manifest', 'proof', 'audit']) {
    for (const marker of ['scope', 'Simulation', 'simulation', 'simulated']) {
      await t.test('reject ' + marker + ' on the backup ' + record, async () => {
        const flag = { [marker]: marker === 'scope' ? 'fixture' : true };
        const manifest = record === 'manifest' ? { ...m, ...flag } : m;
        // Keep the proof bound to the manifest so a digest mismatch cannot mask a missed marker.
        const restore = { ...verified, manifestHash: files.digest(manifest) };
        if (record === 'proof') Object.assign(restore, flag);
        if (record === 'audit') restore.audit = { ...verified.audit, ...flag };
        write(folder + '/manifest.json', manifest);
        write(folder + '/VERIFIED.json', restore);
        try {
          const result = await run();
          assert.equal(result?.state, 'PREFLIGHT_REQUIRED');
          assert.match(result.detail, /Scoped backup evidence/);
        } finally {
          write(folder + '/manifest.json', m);
          write(folder + '/VERIFIED.json', verified);
        }
        await ok();
      });
    }
  }
  await t.test('preserve only old pending bundles bound to the last completed operation', async () => {
    const prior = '.pending-daily-20261214T120000000Z-' + randomUUID();
    const op = randomUUID();
    const ledger = root + '/operation-' + op;
    const pending = archive + '/' + prior;
    const old = { format: files.FORMAT, generation: randomUUID(), latestSnapshot: '20261214-0605' };
    write(pending + '/manifest.json', old);
    await held();
    const save = (name, record) => {
      const p = ledger + '/' + name + '.json';
      write(p, record);
      const saved = require('../lib/fixture-trend-contract').file(p);
      return { ...saved, device: saved.device + 1 }; // receipt from the prior mount
    };
    const closure = {
      runId: daily.RunId, history: 'PASS', generation: { id: base.generation, databaseHash: base.database },
      before: { backup: [prior] }, after: { backup: [prior], journalHash: base.journal },
    };
    const outputs = { [ledger + '/history-backup-closure.json']: save('history-backup-closure', closure) };
    const selection = save('selection-ready', { root, op, id: base.id, run: daily.RunId, simulated: false, outputs });
    const intent = save('release-intent', { runId: op, kind: 'refresh', ownerPid: 123, selection });
    save('released', { runId: op, kind: 'refresh', ownerPid: 123, intent, requiresAbsentBarrier: true });
    write(jobs + '/reports/refresh-run.json', { ...raw.refreshRun, OwnershipRelease: {
      OperationId: op, Barrier: root + '/operation.release', Receipt: ledger + '/released.json', RequiresAbsentBarrier: true } });
    await ok();
    fs.renameSync(pending, root + '/missing');
    await held();
    fs.renameSync(root + '/missing', pending);
    fs.renameSync(ledger + '/released.json', ledger + '/real.json');
    fs.symlinkSync('real.json', ledger + '/released.json');
    await held();
    fs.unlinkSync(ledger + '/released.json');
    fs.renameSync(ledger + '/real.json', ledger + '/released.json');
    await ok();
    write(pending + '/manifest.json', { ...old, generation: undefined });
    await held();
    write(pending + '/manifest.json', { ...old, latestSnapshot: base.id });
    await held();
    write(pending + '/manifest.json', old);
    const other = archive + '/.retired-daily-20261214T120000000Z-' + randomUUID();
    fs.mkdirSync(other);
    await held();
    fs.rmdirSync(other);
    await ok();
    save('history-backup-closure', { ...closure, changed: true });
    await held();
    assert.deepEqual(json(pending + '/manifest.json'), old);
    fs.renameSync(pending, root + '/preserved-fixture');
    write(jobs + '/reports/refresh-run.json', raw.refreshRun);
    await ok();
  });
  const backupOnly = { ...daily, Mode: 'BACKUP_ONLY', Imported: 0, RunId: randomUUID(),
    DatabaseHash: base.database, Generation: base.generation };
  write(report, { ...daily, Backup: 'FAILED' });
  const supplement = jobs + '/reports/history-backup-only.json';
  write(supplement, backupOnly);
  await held();
  assert.deepEqual(fs.readdirSync(c.state), ['reader-cache-1']);
  write(supplement, { ...backupOnly, GeneratedAt: new Date(Date.parse(daily.GeneratedAt) + 1).toISOString() });
  await ok();
  assert.deepEqual(fs.readdirSync(c.state), ['reader-cache-1']);
});

test('existing claims and incomplete operation markers block admission', (t) => {
  for (const name of ['operation.lock', 'operation.release', 'data/jobs/state/maintenance.lock',
    'data/jobs/state/feed-refresh.lock', 'data/jobs/batches/.batch-maintenance.lock',
    ...['.wal', '.history-lock', '.history-recovery-lock'].map(x => 'data/jobs/history/jobs-history.duckdb' + x)]) {
    const root = scratch(t);
    fs.mkdirSync(path.dirname(root + '/' + name), { recursive: true });
    fs.writeFileSync(root + '/' + name, 'preserve');
    assert.throws(() => idle(root), { code: 'OWNED' });
    assert.throws(() => idle(root, {}));
    assert.equal(fs.readFileSync(root + '/' + name, 'utf8'), 'preserve');
  }
});

test('a late refusal releases only its own operation and never starts a stage', async (t) => {
  const root = scratch(t);
  const launcher = root + '/launchers/Refresh Job Feed.command';
  const profile = root + '/.gdj-daily.json';
  fs.mkdirSync(path.dirname(launcher));
  fs.writeFileSync(launcher, 'fixture');
  fs.writeFileSync(profile, '{}');
  t.mock.method(require('../lib/files'), 'fromRoot', () => root);
  t.mock.method(require('../lib/daily/settings'), 'settings', () => ({}));
  let starts = 0;
  t.mock.method(require('../lib/verified-releases'), 'startPrivateRun', () => {
    starts++;
    assert.fail('Attempted to enter a stage');
  });
  const { runOrdinary } = require('../lib/ordinary-refresh');
  const blocked = () => ({ state: 'CAPACITY_REQUIRED' });
  const owners = [];
  const run = fn => runOrdinary(launcher, [], {
    profile: require('../lib/fixture-trend-contract').file(profile),
    async checkBase(owner) {
      assert.equal(owner.root, root);
      idle(root, owner);
      owners.push(owner.runId);
      return fn(owner);
    },
  });
  assert.deepEqual(await run(blocked), blocked());
  await assert.rejects(run(() => { throw Error('changed prior evidence'); }), /changed prior evidence/);
  assert.equal(owners.length, 2);
  assert(!fs.existsSync(root + '/operation.lock'));
  assert(!fs.existsSync(root + '/operation.release'));
  for (const id of owners) assert.equal(json(root + '/operation-' + id + '/released.json').runId, id);
  await assert.rejects(run(owner => {
    owner.fail(Error('lost ownership'));
    return blocked();
  }), { code: 'RECOVERY_REQUIRED' });
  assert.equal(json(root + '/operation.lock').runId, owners[2]);
  assert(!fs.existsSync(root + '/operation-' + owners[2] + '/released.json'));
  assert.equal(starts, 0);
  assert(!fs.existsSync(root + '/data/jobs/state/feed-refresh.lock'));
});
