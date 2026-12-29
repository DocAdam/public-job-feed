'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { dirname } = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { digest, FORMAT } = require('../lib/history-backup-files');
const { compareBackup } = require('../lib/daily/backup-comparison');

const hash = b => createHash('sha256').update(b).digest('hex');
const time = '2024-03-04T12:00:00.000Z';
const earlier = '2024-03-04T11:50:00.000Z';
const later = '2024-03-04T12:20:00.000Z';

function example(id = '20240304-1000') {
  const generation = randomUUID(), source = randomUUID(), database = hash('database');
  const prior = { id: '20240303-0910', sha256: hash('prior view') };
  const continuity = { version: 1, unresolved: 0, mapped: 3, base_generation: randomUUID(), timeline_sha256: hash('timeline') };
  const audit = { format: 'v2', latest: { snapshot_id: id, good_postings: '3' }, continuity, errors: [], pending_snapshots: [] };
  const sources = { root: '/fixture', files: {}, ids: [id], allIds: [id], skipped: [] };
  const validation = { status: 'passed', generation, database_sha256: database, source_manifest_hash: digest(sources), ...audit };
  const journal = { id: generation, state: 'accepted', newHash: database, sources,
    companions: { validation: { newHash: digest(validation) } } };
  const current = { id, ids: [id], count: 3, generation, database, continuity,
    journal: digest(journal), validation: digest(validation) };
  const bundle = { snapshot: id, databaseHash: database, generation, status: 'PASS', verifiedAt: earlier,
    folder: '/Volumes/PJF-Backup/Public Job Feed Archives/daily-history-v1/daily-20240304T113000000Z-' + randomUUID(),
    metadata: { policy: null, count: 0, digest: digest([]) } };
  const historyBackup = { RunId: source, History: 'PASS', Backup: 'PASS', Imported: 1, Warnings: [],
    LatestSnapshot: id, GeneratedAt: time, LastVerified: bundle };
  const refreshRun = { RunId: source, Status: 'FEED_COMPLETE', ExitCode: 0 };
  const records = { refreshRun, historyBackup, journal, validation, packageRun: id,
    backupState: { version: 1, operations: [], lastVerified: structuredClone(bundle) } };
  return { simulation: true, prior, source, current, records };
}

test('saved success reports the exact operation and keeps offline checks unavailable', async () => {
  const input = example();
  const r = await compareBackup(input);
  assert.equal(r.state, 'DRIVE_UNAVAILABLE');
  assert.equal(r.saved, 'PASS');
  assert.equal(r.source, input.source);
  assert.equal(r.backupRun, input.source);
  assert.equal(r.verifiedAt, earlier);
  assert.equal(r.package, '20240304-1000');
  assert.equal(r.generation, input.current.generation);
  assert.equal(r.original.history, 'PASS');
  assert.equal(r.original.backup, 'PASS');
  assert.deepEqual([r.drive, r.archive, r.freshRestore], ['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE']);
  assert.deepEqual(r.prior, input.prior);
  assert.equal(r.simulation, true);
  assert.deepEqual(await compareBackup(input), r);
});

function supplement(input, outcome = 'FAILED') {
  const { records, current } = input;
  const d = records.historyBackup;
  records.supplement = { ...d, RunId: randomUUID(), Mode: 'BACKUP_ONLY', Imported: 0,
    Generation: current.generation, DatabaseHash: current.database, GeneratedAt: later,
    LastVerified: { ...d.LastVerified, verifiedAt: '2024-03-04T12:13:00.000Z' } };
  records.backupState.lastVerified = structuredClone(records.supplement.LastVerified);
  Object.assign(d, { Backup: outcome, LastVerified: null, Warnings: ['Original backup unavailable'] });
  return records.supplement;
}

test('only a distinct later backup can cover an import with failed or skipped backup', async () => {
  for (const failure of ['FAILED', 'SKIPPED']) {
    const input = example();
    const r = supplement(input, failure);
    const covered = await compareBackup(input);
    assert.equal(covered.saved, 'PASS');
    assert.equal(covered.backupRun, r.RunId);
    assert.equal(covered.original.backup, failure);
    r.GeneratedAt = time;
    r.LastVerified.verifiedAt = recordsTime(input, earlier);
    assert.equal((await compareBackup(input)).saved, 'UNVERIFIED');
    delete input.records.supplement;
    assert.equal((await compareBackup(input)).state, 'BACKUP_REQUIRED');
  }
});

test('the import mode must be valid before evaluating any backup supplement', async () => {
  for (const original of ['PASS', 'SKIPPED', 'FAILED']) {
    const input = example();
    if (original !== 'PASS') supplement(input, original);
    const d = input.records.historyBackup;
    d.Mode = 'UPDATE_AND_BACKUP';
    assert.equal((await compareBackup(input)).saved, 'PASS');
    for (const mode of ['BACKUP_ONLY', 'other', '', null]) {
      d.Mode = mode;
      assert.equal((await compareBackup(input)).state, 'SAVED_REQUIRED', String(mode));
    }
  }
});

function recordsTime(input, at) {
  input.records.backupState.lastVerified.verifiedAt = at;
  return at;
}

async function expectSavedHold(input, fixture) {
  const r = await compareBackup(input, fixture);
  assert.equal(r.state, 'SAVED_REQUIRED');
  assert.equal(r.saved, 'UNVERIFIED');
  assert.equal(r.next, 'Compare history and backup records for this generation.');
  assert.deepEqual(r.prior, input.prior);
  assert.deepEqual([r.drive, r.archive, r.freshRestore], ['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE']);
  assert.equal(r.verifiedAt, undefined);
  assert.equal(r.backupRun, undefined);
}

for (const id of ['20261219-1020', '20240304-1000']) {
  for (const change of ['missing link', 'wrong hash']) {
    test('journal must bind the selected validation for ' + id + ' - ' + change, async () => {
      const input = example(id);
      const { journal, validation } = input.records;
      const link = journal.companions.validation;
      if (change === 'missing link') delete journal.companions.validation;
      else link.newHash = hash('another validation');
      // Both files still have their own correct hashes.
      input.current.journal = digest(journal);
      assert.equal(digest(validation), input.current.validation);
      const before = structuredClone(input);
      let probes = 0;
      const root = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/validation-link-');
      await expectSavedHold(input, { root, async probe() { probes++; return null; } });
      assert.equal(probes, 0);
      assert.deepEqual(input, before);
      journal.companions.validation = { newHash: input.current.validation };
      input.current.journal = digest(journal);
      const restored = await compareBackup(input);
      assert.deepEqual([restored.state, restored.saved, restored.drive], ['DRIVE_UNAVAILABLE', 'PASS', 'UNAVAILABLE']);
    });
  }
}

test('saved validation markers stop comparison before the drive check', async () => {
  for (const flag of ['scope', 'Simulation', 'simulation', 'simulated']) {
    const input = example();
    input.records.validation[flag] = flag === 'scope' ? 'fixture' : true;
    input.current.validation = input.records.journal.companions.validation.newHash = digest(input.records.validation);
    input.current.journal = digest(input.records.journal);
    await expectSavedHold(input);
  }
});

test('saved backup times require complete, valid timestamps on both reports and verification', async () => {
  for (const status of ['PASS', 'FAILED', 'SKIPPED']) {
    const input = example();
    if (status !== 'PASS') supplement(input, status);
    const { records } = input;
    const report = records.supplement || records.historyBackup;
    const proof = report.LastVerified;
    const state = records.backupState.lastVerified;
    for (const original of new Set([records.historyBackup, report])) {
      const at = original.GeneratedAt;
      for (const invalid of [[at], at.slice(0, 19), at.slice(0, 10), '1970', null]) {
        original.GeneratedAt = invalid;
        await expectSavedHold(input);
      }
      original.GeneratedAt = at;
    }
    const verified = proof.verifiedAt;
    for (const invalid of [[verified], '1970', 0, '2024-02-30T01:00:00Z', '2024-03-03T24:00:00Z']) {
      proof.verifiedAt = state.verifiedAt = invalid;
      await expectSavedHold(input);
    }
    for (const valid of ['2024-03-04T11:59:00Z', '2024-03-04T05:59:00.125-06:00', verified]) {
      proof.verifiedAt = state.verifiedAt = valid;
      assert.equal((await compareBackup(input)).saved, 'PASS');
    }
  }
});

function savedClosure(input) {
  const b = input.records.backupState.lastVerified;
  const archive = { folder: b.folder, manifestHash: hash('manifest'), manifestFileHash: hash('manifest file'),
    verificationHash: hash('receipt'), members: 12, databaseHash: b.databaseHash, fullRestore: true,
    reportMatches: true, stateHash: digest(input.records.backupState) };
  return { history: 'PASS', backup: b.status, archive, generation: { id: b.generation, databaseHash: b.databaseHash },
    before: { archives: [] }, after: { archives: [b.folder.split('/').at(-1)], journalHash: input.current.journal } };
}

function unchanged(input) {
  const d = input.records.historyBackup;
  const original = savedClosure(input);
  input.previous = { bundle: structuredClone(d.LastVerified), archive: original.archive };
  d.Backup = d.LastVerified.status = input.records.backupState.lastVerified.status = 'UNCHANGED';
  input.closure = savedClosure(input);
  input.closure.before.archives = [...input.closure.after.archives];
}

for (const target of ['closure', 'archive']) {
  test('marked ' + target + ' cannot support a saved backup', async () => {
    for (const flag of ['scope', 'Simulation', 'simulated']) {
      for (const route of ['PASS', 'UNCHANGED', 'FAILED', 'SKIPPED', 'PACKAGE_CORRECTION']) {
        const input = example();
        if (route === 'UNCHANGED') unchanged(input);
        else if (route === 'PACKAGE_CORRECTION') correction(input);
        else {
          if (route !== 'PASS') supplement(input, route);
          input.closure = savedClosure(input);
        }
        const record = target === 'closure' ? input.closure : input.closure.archive;
        const label = route + ' ' + flag;
        assert.equal((await compareBackup(input)).saved, route === 'UNCHANGED' ? route : 'PASS', label);
        record[flag] = true;
        // Matching current and previous archives must not legitimize a simulation.
        if (input.previous && target === 'archive') input.previous.archive[flag] = true;
        const r = await compareBackup(input);
        assert.equal(r.saved, 'UNVERIFIED', label);
        assert.equal(r.state, 'SAVED_REQUIRED', label);
        assert.deepEqual(r.prior, input.prior);
        assert.equal(r.original.backup, input.records.historyBackup.Backup);
        assert.deepEqual([r.drive, r.archive, r.freshRestore], ['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE']);
      }
    }
  });
}

test('the original identity must match before recommending or accepting a later backup', async () => {
  for (const outcome of ['PASS', 'FAILED', 'SKIPPED']) {
    const input = example();
    const { current, records, prior } = input;
    const original = records.historyBackup;
    if (outcome !== 'PASS') supplement(input, outcome);
    Object.assign(original, { PackageRun: current.id, Generation: current.generation, DatabaseHash: current.database });
    assert.equal((await compareBackup(input)).saved, 'PASS');
    const conflicts = { Generation: randomUUID(), DatabaseHash: hash('old'), PackageRun: prior.id };
    for (const [field, other] of Object.entries(conflicts)) {
      const correct = original[field];
      for (const wrong of [null, '', other]) {
        original[field] = wrong;
        const r = await compareBackup(input);
        assert.equal(r.state, 'SAVED_REQUIRED', field);
        assert.equal(r.saved, 'UNVERIFIED');
        assert.equal(r.original.backup, outcome);
        assert.deepEqual(r.prior, prior);
        if (records.supplement) {
          const missing = structuredClone(input);
          delete missing.records.supplement;
          assert.equal((await compareBackup(missing)).state, 'SAVED_REQUIRED', field);
        }
      }
      original[field] = correct;
    }
  }
});

test('saved success requires an empty warning list on the effective report', async () => {
  for (const status of ['PASS', 'UNCHANGED']) {
    const input = example();
    if (status === 'UNCHANGED') unchanged(input);
    const report = input.records.historyBackup;
    assert.equal((await compareBackup(input)).saved, status);
    for (const warnings of [['Retention stopped'], null, '', undefined]) {
      if (warnings === undefined) delete report.Warnings;
      else report.Warnings = warnings;
      const r = await compareBackup(input);
      assert.equal(r.saved, 'UNVERIFIED');
      assert.equal(r.state, 'SAVED_REQUIRED');
      assert.equal(r.next, 'Compare history and backup records for this generation.');
      assert.equal(r.original.backup, status);
      assert.deepEqual(r.prior, input.prior);
    }
  }
});

test('unchanged requires the exact previously verified bundle', async () => {
  const input = example();
  unchanged(input);
  assert.equal((await compareBackup(input)).saved, 'UNCHANGED');
  input.previous.archive.verificationHash = hash('another receipt');
  assert.equal((await compareBackup(input)).saved, 'UNVERIFIED');
  delete input.previous;
  assert.equal((await compareBackup(input)).saved, 'UNVERIFIED');
});

function correction(input) {
  const d = input.records.historyBackup;
  Object.assign(d, { RunType: 'PACKAGE_CORRECTION', SourceRunId: input.source, RunId: randomUUID(),
    PackageRun: input.current.id, Generation: input.current.generation, DatabaseHash: input.current.database });
  input.closure = savedClosure(input);
}

for (const [name, change] of [
  ['matching identity', null],
  ['different generation', (d) => d.Generation = randomUUID()],
  ['different database', (d) => d.DatabaseHash = hash('other')],
  ['missing generation', (d) => delete d.Generation],
  ['missing database', (d) => delete d.DatabaseHash],
  ['different selected generation', (_, input) => input.current.generation = randomUUID()],
  ['different selected database', (_, input) => input.current.database = hash('other')],
]) {
  test('failed correction advice with ' + name, async () => {
    const input = example();
    correction(input);
    delete input.closure;
    const report = input.records.historyBackup;
    Object.assign(report, { History: 'FAILED', Backup: 'NOT_RUN' });
    if (change) change(report, input);
    const before = structuredClone(input);
    const result = await compareBackup(input);
    assert.equal(result.state, change ? 'SAVED_REQUIRED' : 'HISTORY_REQUIRED');
    assert.equal(result.next, change
      ? 'Compare history and backup records for this generation.'
      : 'Check the history failure before evaluating backup coverage.');
    assert.equal(result.saved, 'UNVERIFIED');
    assert.equal(result.backupRun, undefined);
    assert.deepEqual(result.original, { history: 'FAILED', backup: 'NOT_RUN' });
    assert.deepEqual(result.prior, before.prior);
    assert.deepEqual(input, before);
  });
}

test('an extra operation link cannot describe an original, correction or supplement', async () => {
  for (const kind of ['original', 'correction', 'supplement']) {
    const input = example();
    if (kind === 'correction') correction(input);
    const d = kind === 'supplement' ? supplement(input) : input.records.historyBackup;
    assert.equal((await compareBackup(input)).saved, 'PASS');
    for (const value of [randomUUID(), '', null]) {
      d.RepairOfRunId = value;
      assert.equal((await compareBackup(input)).state, 'SAVED_REQUIRED', kind);
    }
  }
});

test('an importing correction requires its own new archive and a saved full restore', async () => {
  for (const mutate of [
    x => delete x.closure,
    x => x.closure.archive.fullRestore = false,
    x => x.closure.before.archives = x.closure.after.archives,
    x => x.records.historyBackup.Imported = 2,
    x => unchanged(x),
  ]) {
    const input = example();
    correction(input);
    assert.equal((await compareBackup(input)).backupRun, input.records.historyBackup.RunId);
    mutate(input);
    assert.equal((await compareBackup(input)).saved, 'UNVERIFIED');
  }
});

function write(name, value) {
  fs.mkdirSync(dirname(name), { recursive: true });
  const data = Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value);
  fs.writeFileSync(name, data, { flag: 'wx', mode: 0o600 });
  return hash(data);
}

function drive() {
  const root = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/feed backup ');
  const mount = root + '/drive';
  fs.mkdirSync(mount);
  const identity = { VolumeUUID: require('../lib/daily-history-backup').DRIVE_UUID,
    MountPoint: mount, Internal: false, Writable: true, device: 9, localDevice: 2 };
  return { root, probe: async () => ({ ...identity }) };
}

test('check the external identity and distinguish an empty drive from a verified archive', async () => {
  const input = example();
  const fixture = drive();
  const result = await compareBackup(input, fixture);
  assert.equal(result.state, 'ARCHIVE_REQUIRED');
  assert.equal(result.drive, 'PASS');
  assert.equal(result.archive, 'UNVERIFIED');
  const wrong = { ...await fixture.probe(), VolumeUUID: randomUUID() };
  assert.equal((await compareBackup(input, { ...fixture, probe: async () => wrong })).state, 'DRIVE_CONFLICT');
  const absent = await compareBackup(input, { ...fixture, probe: async () => null });
  assert.equal(absent.state, 'DRIVE_UNAVAILABLE');
});

async function bundled(id, kind = 'ordinary', validationMarker = {}) {
  const input = example(id);
  const { records, current } = input;
  const fixture = drive();
  const project = fixture.root + '/feed';
  const jobs = project + '/data/jobs';
  const db = jobs + '/history/jobs-history.duckdb';
  const packages = jobs + '/gsheet-package';
  const directory = fixture.root + '/drive/Public Job Feed Archives/daily-history-v1';
  const b = records.historyBackup.LastVerified;
  const folder = directory + '/' + b.folder.split('/').at(-1);
  write(directory + '/OWNER.json', { format: FORMAT });
  for (const file of ['package.json', 'package-lock.json', 'src/tool.js', 'launchers/fixture',
    ...require('../lib/work-arrangement').referenceFiles]) write(project + '/' + file, '{}');
  write(db, 'database');
  for (const name of ['01_good_documentation_jobs.csv', '03_top_matches_full.csv']) {
    write(packages + '/' + id + '/' + name, 'Title\nAlpha\nBeta\nGamma\n');
  }
  const sources = await require('../lib/job-history-runtime').manifest(packages);
  const v = Object.assign(records.validation, validationMarker);
  if (kind === 'stale-database') v.database_sha256 = hash('different');
  v.source_manifest_hash = digest(sources);
  const { status, generation, database_sha256, source_manifest_hash, ...audit } = v;
  const encode = value => kind === 'writer-bytes' ? JSON.stringify(value, null, 2) + '\n' : value;
  const companions = { readme: write(jobs + '/history/README.md', 'History'),
    validation: write(jobs + '/history/validation.json', encode(v)),
    report: write(jobs + '/reports/jobs-history-report.md', 'Verified') };
  current.validation = companions.validation;
  Object.assign(records.journal, { database: db, sources,
    companions: Object.fromEntries(Object.entries(companions).map(([k, newHash]) => [k, { newHash }])) });
  current.journal = write(db + '.history-operation.json', records.journal);
  if (kind === 'correction') correction(input);
  if (kind === 'unchanged') unchanged(input);
  if (kind === 'supplement') supplement(input);
  const bundle = records.backupState.lastVerified;
  const state = jobs + '/history/daily-backup-state.json';
  const stateHash = write(state, encode(records.backupState));
  const inventory = await require('../lib/daily-history-backup').inputs(project, db, packages);
  const members = inventory.selected.map(({ from, ...item }, i) => {
    const stored = 'payload/' + String(i).padStart(6, '0') + '.gz';
    const storedHash = write(folder + '/' + stored, gzipSync(fs.readFileSync(from)));
    return { ...item, stored, storedHash };
  });
  const manifest = { format: FORMAT, createdAt: '2024-03-04T11:30:00.000Z', generation,
    databaseHash: current.database, fingerprint: inventory.fingerprint, latestSnapshot: id, files: members };
  const proof = { format: FORMAT, status: 'PASS', manifestHash: digest(manifest), databaseHash: current.database,
    fullRestore: true, reportMatches: true, verifiedAt: bundle.verifiedAt, audit };
  input.closure = savedClosure(input);
  Object.assign(input.closure.archive, { members: members.length, stateHash, manifestHash: digest(manifest),
    manifestFileHash: write(folder + '/manifest.json', manifest), verificationHash: write(folder + '/VERIFIED.json', proof) });
  if (kind === 'unchanged') {
    input.closure.before.archives = [...input.closure.after.archives];
    input.previous.archive = structuredClone(input.closure.archive);
  }
  return { fixture, input, folder, directory, state, db, project, packages, manifest, proof };
}

test('reject a conflicting database even with matching validation and archive hashes', async () => {
  const { input, fixture } = await bundled('20240304-1000', 'stale-database');
  const r = await compareBackup(input, fixture);
  assert.equal(r.state, 'SAVED_REQUIRED');
  assert.equal(r.saved, 'UNVERIFIED');
});

test('accept the validation and state bytes emitted by the writers and reject other bytes', async () => {
  const { input, fixture } = await bundled('20240304-1000', 'writer-bytes');
  assert.equal((await compareBackup(input, fixture)).archive, 'PASS');
  input.current.validation = hash(JSON.stringify(input.records.validation) + ' ');
  assert.equal((await compareBackup(input, fixture)).saved, 'UNVERIFIED');
});

test('archive inspection checks the physical bundle and distinguishes saved restore from fresh restore', async () => {
  const { input, fixture } = await bundled('20240304-1000');
  const r = await compareBackup(input, fixture);
  assert.equal(r.state, 'RESTORE_UNAVAILABLE', JSON.stringify(r));
  assert.equal(r.archive, 'PASS');
  assert.equal(r.drive, 'PASS');
  assert.equal(r.freshRestore, 'UNAVAILABLE');
  assert.equal(r.manifest, input.closure.archive.manifestFileHash);
  assert.ok(Number.isFinite(Date.parse(r.checkedAt)));
});

test('pending inventory needs exact prior manifest identities and no unexplained entries', async () => {
  const { input, fixture, directory } = await bundled('20240304-1000');
  const name = '.pending-daily-20240303T113000000Z-' + randomUUID();
  const snapshot = '20240303-0910', generation = randomUUID();
  const manifest = write(directory + '/' + name + '/manifest.json', { latestSnapshot: snapshot, generation });
  assert.equal((await compareBackup(input, fixture)).state, 'ARCHIVE_REQUIRED');
  input.pending = [{ name, snapshot, generation, manifest }];
  assert.equal((await compareBackup(input, fixture)).archive, 'PASS');
  input.pending[0].generation = input.current.generation;
  assert.equal((await compareBackup(input, fixture)).state, 'ARCHIVE_REQUIRED');
  input.pending[0].generation = generation;
  fs.mkdirSync(directory + '/.retired-daily-unknown');
  assert.equal((await compareBackup(input, fixture)).state, 'ARCHIVE_REQUIRED');
});

test('replace or disconnect the drive on the second observation, or change saved state', async () => {
  for (const event of ['device', 'mount', 'missing', 'state', 'payload']) {
    const { fixture, input, state, folder } = await bundled('20240304-1000');
    const info = await fixture.probe();
    let reads = 0;
    fixture.probe = async () => {
      if (++reads === 2) {
        if (event === 'device') info.device++;
        if (event === 'mount') info.MountPoint += '-other';
        if (event === 'missing') return null;
        if (event === 'state') fs.appendFileSync(state, ' ');
        if (event === 'payload') fs.appendFileSync(folder + '/payload/000000.gz', 'bad');
      }
      return info;
    };
    const r = await compareBackup(input, fixture);
    assert.equal(reads, 2);
    assert.equal(r.state, ['state', 'payload'].includes(event) ? 'ARCHIVE_REQUIRED' : 'DRIVE_CONFLICT', event);
    assert.deepEqual(r.prior, input.prior);
  }
});

function rewriteBundle(s) {
  const a = s.input.closure.archive;
  s.proof.manifestHash = a.manifestHash = digest(s.manifest);
  a.manifestFileHash = digest(s.manifest);
  a.verificationHash = digest(s.proof);
  fs.writeFileSync(s.folder + '/manifest.json', JSON.stringify(s.manifest));
  fs.writeFileSync(s.folder + '/VERIFIED.json', JSON.stringify(s.proof));
}

for (const target of ['manifest', 'proof', 'audit']) {
  test('a marked ' + target + ' cannot verify an archive even with matching hashes', async () => {
    for (const kind of ['ordinary', 'unchanged']) {
      for (const flag of ['scope', 'Simulation', 'simulated', 'simulation']) {
        // Bind the same marker into the stored validation and nested audit before hashing.
        if (target === 'audit') {
          const paired = await bundled('20240304-1000', kind, { [flag]: true });
          assert.equal(paired.proof.audit[flag], true);
          await expectSavedHold(paired.input, paired.fixture);
        }
        // A marker only in the archive must still stop the later archive check.
        const sample = await bundled('20240304-1000', kind);
        const { input, fixture } = sample;
        const record = target === 'audit' ? sample.proof.audit : sample[target];
        record[flag] = true;
        rewriteBundle(sample);
        if (input.previous) input.previous.archive = structuredClone(input.closure.archive);
        const r = await compareBackup(input, fixture);
        assert.equal(r.state, 'ARCHIVE_REQUIRED', kind + ' ' + flag);
        assert.equal(r.next, 'Check the archive membership, source inventory and saved restore audit.');
        assert.equal(r.saved, input.records.historyBackup.Backup);
        assert.deepEqual(r.prior, input.prior);
        assert.deepEqual([r.drive, r.archive, r.freshRestore], ['PASS', 'UNVERIFIED', 'UNAVAILABLE']);
      }
    }
  });
}

test('a self-consistent stored checksum cannot replace the source bytes', async () => {
  const s = await bundled('20240304-1000');
  const item = s.manifest.files.find(x => x.path === 'history/jobs-history.duckdb');
  const altered = gzipSync('dAtabase');
  fs.writeFileSync(s.folder + '/' + item.stored, altered);
  item.storedHash = hash(altered);
  rewriteBundle(s);
  assert.equal((await compareBackup(s.input, s.fixture)).state, 'ARCHIVE_REQUIRED');
});

test('failed history cannot be repaired by a backup and stale records cannot support a claim', async () => {
  const failed = example();
  supplement(failed);
  failed.records.historyBackup.History = 'FAILED';
  const r = await compareBackup(failed);
  assert.equal(r.state, 'HISTORY_REQUIRED');
  assert.equal(r.original.history, 'FAILED');
  assert.equal(r.saved, 'UNVERIFIED');
  for (const alter of [
    s => s.RunId = 'unknown',
    s => s.Mode = 'UPDATE_AND_BACKUP',
    s => s.Warnings = ['warning'],
    s => s.Imported = 1,
    s => s.Generation = randomUUID(),
    s => s.DatabaseHash = hash('stale'),
    s => s.Simulation = true,
    (s, x) => x.current.journal = hash('changed'),
    (s, x) => x.current.validation = hash('changed'),
    (s, x) => x.records.validation.latest.good_postings = '4',
    (s, x) => x.records.validation.pending_snapshots = ['20240103-1100'],
    (s, x) => x.records.validation.errors = ['failure'],
    (s, x) => x.records.backupState.lastVerified.generation = randomUUID(),
    (s, x) => x.records.historyBackup.RunId = s.RunId,
    (s, x) => x.records.historyBackup.Imported = 0,
    (s, x) => x.records.refreshRun.RunId = randomUUID(),
  ]) {
    const input = example();
    const supp = supplement(input);
    alter(supp, input);
    const result = await compareBackup(input);
    assert.equal(result.saved, 'UNVERIFIED', String(alter));
    assert.deepEqual(result.prior, input.prior);
  }
});

for (const id of ['20261219-1020', '20240304-1000']) {
  test('simulated report and archive comparisons for ' + id, async t => {
    for (const kind of ['ordinary', 'unchanged', 'supplement', 'correction']) {
      const { input, fixture } = await bundled(id, kind);
      const r = await compareBackup(input, fixture);
      assert.equal(r.saved, kind === 'unchanged' ? 'UNCHANGED' : 'PASS', kind);
      assert.equal(r.archive, 'PASS', kind);
      assert.equal(r.package, id);
      assert.equal(r.simulation, true);
      assert.equal(r.freshRestore, 'UNAVAILABLE');
      t.diagnostic([kind, r.saved, r.archive, r.freshRestore].join(' '));
    }
    const skipped = example(id);
    skipped.records.historyBackup.Backup = 'SKIPPED';
    assert.equal((await compareBackup(skipped)).state, 'BACKUP_REQUIRED');
    skipped.records.historyBackup.History = 'FAILED';
    assert.equal((await compareBackup(skipped)).state, 'HISTORY_REQUIRED');
    const fake = await compareBackup({ ...skipped, simulation: false });
    assert.equal(fake.state, 'UNREVIEWED');
  });
}

test('missing restore or altered metadata, source or audit invalidates only the archive claim', async () => {
  const cases = {
    'missing restore': s => fs.renameSync(s.folder + '/VERIFIED.json', s.folder + '/held'),
    'extra member': s => write(s.folder + '/unexpected', 'test'),
    'extra directory': s => fs.mkdirSync(s.folder + '/unexpected'),
    'invalid metadata': s => write(s.folder + '/._VERIFIED.json', Buffer.alloc(4096)),
    'changed source': s => fs.appendFileSync(s.project + '/src/tool.js', 'extra'),
    'changed inventory': s => write(s.project + '/src/extra.js', 'extra'),
    'changed database': s => fs.appendFileSync(s.db, 'changed'),
    'missing payload': s => fs.renameSync(s.folder + '/payload/000000.gz', s.folder + '/held'),
    'archive generation': s => { s.manifest.generation = randomUUID(); rewriteBundle(s); },
    'restore audit': s => { s.proof.audit = { ...s.proof.audit, errors: ['bad'] }; rewriteBundle(s); },
    'stale verification': s => { s.proof.verifiedAt = time; rewriteBundle(s); },
    'restore mismatch': s => { s.proof.fullRestore = false; rewriteBundle(s); },
    'pending snapshots': s => { s.proof.audit = { ...s.proof.audit, pending_snapshots: ['extra'] }; rewriteBundle(s); },
    'escaped path': s => fs.symlinkSync(os.tmpdir(), s.folder + '/escape'),
  };
  for (const [label, alter] of Object.entries(cases)) {
    const s = await bundled('20240304-1000');
    alter(s);
    const r = await compareBackup(s.input, s.fixture);
    assert.equal(r.saved, 'PASS', label);
    assert.equal(r.state, 'ARCHIVE_REQUIRED', label);
    assert.deepEqual(r.prior, s.input.prior);
  }
});

test('the approved fixture root and expected reader do not move with the probe', async () => {
  const s = await bundled('20240304-1000');
  const replacement = drive();
  const original = s.fixture.root;
  const info = await s.fixture.probe();
  s.fixture.probe = async () => {
    s.fixture.root = replacement.root;
    return info;
  };
  const r = await compareBackup(s.input, s.fixture);
  assert.equal(r.state, 'DRIVE_CONFLICT');
  const bad = await compareBackup(s.input, { root: dirname(original), probe: async () => info });
  assert.equal(bad.state, 'DRIVE_CONFLICT');
  const alias = original + '/alias';
  fs.symlinkSync(replacement.root, alias);
  assert.equal((await compareBackup(s.input, { root: alias, probe: async () => info })).state, 'DRIVE_CONFLICT');
});

test('an importing correction cannot defer its required new backup', async () => {
  const x = example();
  x.records.historyBackup.Backup = 'SKIPPED';
  x.records.historyBackup.RunType = 'PACKAGE_CORRECTION';
  x.records.historyBackup.RunId = randomUUID();
  Object.assign(x.records.historyBackup, { SourceRunId: x.source, PackageRun: x.current.id,
    Generation: x.current.generation, DatabaseHash: x.current.database });
  const r = await compareBackup(x);
  assert.equal(r.saved, 'UNVERIFIED');
  assert.equal(r.state, 'SAVED_REQUIRED');
});

test('only an explicit failed or skipped backup permits a supplement check', async () => {
  for (const status of [undefined, null, '', 'NOT_RUN', 'UNKNOWN', false, 'FAILED', 'SKIPPED']) {
    const input = example();
    const d = input.records.historyBackup;
    if (status === undefined) delete d.Backup;
    else d.Backup = status;
    const allowsSupplement = ['FAILED', 'SKIPPED'].includes(status);
    const result = await compareBackup(input);
    assert.equal(result.state, allowsSupplement ? 'BACKUP_REQUIRED' : 'SAVED_REQUIRED', String(status));
    assert.equal(result.saved, 'UNVERIFIED');
    assert.deepEqual(result.prior, input.prior);
    if (!allowsSupplement) continue;
    for (const state of [undefined, null, {}, { operations: [{ state: 'prepared' }] }, { operations: [], simulated: true }]) {
      input.records.backupState = state;
      assert.equal((await compareBackup(input)).state, 'SAVED_REQUIRED');
    }
  }
});

test('a saved archive folder must match the original path exactly', async () => {
  const missing = example();
  delete missing.records.historyBackup.LastVerified.folder;
  delete missing.records.backupState.lastVerified.folder;
  assert.equal(require('../lib/daily/evidence').resolve(missing.records, missing.current).state, 'MISMATCH');
  assert.equal((await compareBackup(missing)).state, 'SAVED_REQUIRED');
  for (const suffix of ['/', '//', '/.', '/nested/..']) {
    const input = example();
    const report = input.records.historyBackup;
    report.LastVerified.folder += suffix;
    input.records.backupState.lastVerified.folder = report.LastVerified.folder;
    const result = await compareBackup(input);
    assert.equal(result.state, 'SAVED_REQUIRED', suffix);
    assert.equal(result.saved, 'UNVERIFIED');
  }
});

test('saved listing totals must be integers or their exact decimal text', async () => {
  for (const value of [3, '3', '03', '3e0', ' 3', 2, null, [3], undefined]) {
    const input = example();
    input.records.validation.latest.good_postings = value;
    input.current.validation = input.records.journal.companions.validation.newHash = digest(input.records.validation);
    input.current.journal = digest(input.records.journal);
    const result = await compareBackup(input);
    const valid = value === 3 || value === '3';
    assert.equal(result.state, valid ? 'DRIVE_UNAVAILABLE' : 'SAVED_REQUIRED', JSON.stringify(value));
    assert.equal(result.saved, valid ? 'PASS' : 'UNVERIFIED');
  }
});
