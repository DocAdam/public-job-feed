'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { fixture, job, exported } = require('./test-job-history-lifecycle');
const { backup } = require('../lib/daily/admission');
const daily = require('../lib/daily-history-backup');
const files = require('../lib/history-backup-files');
const { file } = require('../lib/fixture-trend-contract');

function put(name, value) {
  fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  fs.writeFileSync(name, Buffer.isBuffer(value) ? value : JSON.stringify(value), { mode: 0o600 });
  return file(name);
}

async function edition(t, status, { target, flag } = {}) {
  // Apply the marker before sealing so all dependent hashes still agree.
  const marker = name => name === target ? { [flag]: true } : {};
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'backup-admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.property(daily, 'DRIVE', root + '/drive');
  t.mock.method(daily, 'probeDrive', async () => ({}));
  const base = root + '/data/jobs', source = base + '/gsheet-package';
  const db = base + '/history/jobs-history.duckdb';
  const id = '20240304-1000', generation = randomUUID(), run = randomUUID();
  const verifiedAt = '2024-03-04T12:00:00.000Z';
  await fixture(source, id, [job], [exported]);
  const sources = await require('../lib/job-history-runtime').manifest(source);
  const database = put(db, 'database').sha256;
  const journal = put(db + '.history-operation.json', { sources }).sha256;
  const validation = put(base + '/history/validation.json', marker('validation')).sha256;
  const current = { id, generation, database, journal, validation, count: 1, continuity: {} };
  put(base + '/history/README.md', 'history');
  put(base + '/reports/jobs-history-report.md', 'report');
  for (const name of ['src/app.js', 'launchers/start', 'package.json', 'package-lock.json',
    ...require('../lib/work-arrangement').referenceFiles]) put(root + '/' + name, {});
  const { selected, fingerprint } = await daily.inputs(root, db, source);
  const folder = daily.DRIVE + '/Public Job Feed Archives/daily-history-v1/daily-20240304T120000000Z-' + randomUUID();
  const members = selected.map(({ from, ...entry }, i) => {
    const stored = 'payload/' + String(i).padStart(6, '0') + '.gz';
    const storedHash = put(folder + '/' + stored, gzipSync(fs.readFileSync(from))).sha256;
    return { ...entry, stored, storedHash };
  });
  const manifest = { format: files.FORMAT, createdAt: verifiedAt, latestSnapshot: id, generation,
    databaseHash: database, fingerprint, files: members };
  const proof = { format: files.FORMAT, status: 'PASS', verifiedAt, fullRestore: true, reportMatches: true,
    databaseHash: database, manifestHash: files.digest(manifest),
    audit: { ...marker('audit'), latest: { snapshot_id: id, good_postings: 1 }, errors: [], pending_snapshots: [], continuity: {} } };
  const lastVerified = { ...marker('LastVerified'), status, snapshot: id, generation, databaseHash: database, folder, verifiedAt,
    metadata: { policy: null, count: 0, digest: files.digest([]) } };
  const state = base + '/history/daily-backup-state.json';
  put(state, { ...marker('state'), lastVerified });
  put(base + '/reports/daily-history-backup.json', { History: 'PASS', Backup: status, RunId: run, Imported: 1,
    GeneratedAt: verifiedAt, LatestSnapshot: id, LastVerified: lastVerified });
  const op = randomUUID(), ledger = root + '/operation-' + op;
  const receipt = ledger + '/released.json', closure = ledger + '/history-backup-closure.json';
  const report = base + '/reports/refresh-run.json';
  put(report, { ...marker('refresh'), RunId: run, OwnershipRelease: { OperationId: op,
    Barrier: root + '/operation.release', Receipt: receipt, RequiresAbsentBarrier: true } });
  const paths = { manifest: folder + '/manifest.json', proof: folder + '/VERIFIED.json', state };
  function seal({ priorDevice = false, omitArchive = false } = {}) {
    const save = (name, record) => {
      const saved = put(name, record);
      return priorDevice ? { ...saved, device: saved.device + 1 } : saved;
    };
    proof.manifestHash = files.digest(manifest);
    const archive = { ...marker('archive'), folder, members: members.length, manifestHash: proof.manifestHash, databaseHash: database,
      fullRestore: true, reportMatches: true, manifestFileHash: put(paths.manifest, manifest).sha256,
      verificationHash: put(paths.proof, proof).sha256, stateHash: file(state).sha256 };
    const outputs = { [closure]: save(closure, { ...marker('closure'), runId: run, history: 'PASS', backup: status,
      generation: { id: generation, databaseHash: database }, after: { journalHash: journal }, archive: omitArchive ? undefined : archive }) };
    const selection = save(ledger + '/selection-ready.json', { root, op, id, run, simulated: false, ...marker('selection'), outputs });
    const owner = { runId: op, kind: 'refresh', ownerPid: process.pid };
    const intent = save(ledger + '/release-intent.json', { ...owner, ...marker('intent'), selection });
    put(receipt, { ...owner, ...marker('receipt'), intent, requiresAbsentBarrier: true });
  }
  seal();
  return { admit: () => backup(root, current, run), paths, manifest, proof, seal, closure, report,
    payload: folder + '/' + members[0].stored };
}

for (const status of ['PASS', 'UNCHANGED']) {
  for (const target of ['LastVerified', 'state', 'refresh', 'receipt', 'intent', 'selection', 'closure', 'archive', 'audit', 'validation']) {
    for (const flag of ['scope', 'Simulation', 'simulated', 'simulation']) {
      test(status + ' rejects ' + flag + ' on ' + target + ' with matching hashes', async t => {
        const { admit } = await edition(t, status, { target, flag });
        await assert.rejects(admit(), /Scoped backup evidence/);
      });
    }
  }

  test(status + ' listing count in a sealed restore audit requires an integer or its exact text', async t => {
    const { admit, proof, seal } = await edition(t, status);
    for (const value of [1, '1', '01', '1e0', '1.0', ' 1', true, [1], ['1'], null, 2]) {
      proof.audit.latest.good_postings = value;
      seal();
      if (value === 1 || value === '1') await admit();
      else await assert.rejects(admit(), /Listing count/);
    }
  });

  test(status + ' requires the three original files and the linked closure', async t => {
    const { admit, paths, closure } = await edition(t, status);
    const archive = await admit();
    for (const [key, name] of Object.entries(paths)) {
      assert.equal(archive[key], file(name).sha256);
      await t.test('changed ' + key, async () => {
        const saved = fs.readFileSync(name);
        try {
          fs.appendFileSync(name, ' ');
          await assert.rejects(admit(), /Backup evidence differs/);
        } finally {
          fs.writeFileSync(name, saved);
        }
      });
    }
    fs.appendFileSync(closure, ' ');
    await assert.rejects(admit());
  });
}

for (const key of ['scope', 'Simulation', 'simulated']) {
  for (const record of ['manifest', 'proof']) {
    test('reject ' + key + ' in a correctly hashed ' + record, async t => {
      const e = await edition(t, 'PASS');
      e[record][key] = true;
      e.seal();
      await assert.rejects(e.admit(), /Scoped backup evidence/);
    });
  }
}

test('a valid checksum cannot replace the job count check', async t => {
  const { admit, proof, seal } = await edition(t, 'PASS');
  proof.audit.latest.good_postings++;
  seal();
  await assert.rejects(admit());
});

test('reject damaged compressed bytes', async t => {
  const { admit, payload } = await edition(t, 'PASS');
  fs.appendFileSync(payload, ' ');
  await assert.rejects(admit(), /Backup checksum mismatch/);
});

test('reject a refresh report from a different run', async t => {
  const { admit, report } = await edition(t, 'PASS');
  put(report, { ...JSON.parse(fs.readFileSync(report)), RunId: randomUUID() });
  await assert.rejects(admit(), /Refresh run differs/);
});

test('a reconciled backup retains the maintenance run and the original reader source', async t => {
  const { admit, report, closure } = await edition(t, 'PASS');
  const recovery = require('../lib/daily/reconciled-history');
  const original = path.join(path.dirname(report), 'daily-history-backup.json');
  const d = JSON.parse(fs.readFileSync(original));
  const correction = { report: { ...d, RunId: randomUUID() }, proof: JSON.parse(fs.readFileSync(closure)) };
  // The reconciliation already binds the two runs. A maintenance status omits RunType.
  t.mock.method(recovery, 'match', () => true);
  t.mock.method(recovery, 'check', () => correction);
  t.mock.property(recovery, 'source', d.RunId);
  assert.equal((await admit()).report, correction.report.RunId);
  correction.report.RepairOfRunId = d.RunId;
  await assert.rejects(admit(), /backup operation/);
  delete correction.report.RepairOfRunId;
  recovery.source = randomUUID();
  await assert.rejects(admit());
});

test('admission refuses an importing original with conflicting backup operation fields', async t => {
  const { admit, report } = await edition(t, 'PASS');
  const original = path.join(path.dirname(report), 'daily-history-backup.json');
  const d = JSON.parse(fs.readFileSync(original));
  await admit();
  for (const change of [
    { Mode: 'BACKUP_ONLY' }, { RepairOfRunId: randomUUID() }, { SourceRunId: randomUUID() },
    { RunType: 'HISTORY_REPAIR', PackageRun: d.LatestSnapshot, RepairOfRunId: randomUUID() },
  ]) {
    put(original, { ...d, ...change });
    await assert.rejects(admit(), /backup operation/);
  }
});

test('a historical device comparison cannot admit a live backup', async t => {
  const { admit, seal } = await edition(t, 'PASS');
  seal({ priorDevice: true });
  await assert.rejects(admit());
});

test('missing original archive evidence cannot establish a new baseline', async t => {
  const { admit, seal } = await edition(t, 'UNCHANGED');
  seal({ omitArchive: true });
  await assert.rejects(admit(), /Missing backup evidence/);
});
