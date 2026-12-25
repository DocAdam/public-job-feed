'use strict';
// All jobs, databases, historical markers and the drive are test fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fixture, job, exported } = require('./test-job-history-lifecycle');
const runtime = require('../lib/job-history-runtime');
const { fileHash } = require('../lib/job-history-bounded-storage');
const F = require('../lib/history-backup-files');
const B = require('../lib/daily-history-backup');
const { recoverBackup } = require('../lib/history-recovery-backup');
const { randomUUID: uuid } = require('node:crypto');
const retention = require('../lib/history-backup-retention');

async function main() {
  const scratch = await fs.realpath(os.tmpdir());
  const temp = await fs.mkdtemp(path.join(scratch, 'backup-continuation-'));
  const source = path.join(temp, 'snapshots'), mount = path.join(temp, 'volume');
  const database = path.join(temp, 'history/jobs-history.duckdb');
  const stateFile = path.join(temp, 'history/daily-backup-state.json');
  const project = path.resolve(__dirname, '../..');
  const options = { project, database, stateFile, source, mount, runId: uuid() };
  const drive = async () => ({ FreeSpace: 2 ** 40 });
  const first = '20260101-1200', snapshot = '20260102-1200';
  const directory = path.join(mount, 'Public Job Feed Archives/daily-history-v1');
  const oldRun = runtime.runHistory;
  const oldRetain = retention.retain;
  const cases = [];
  try {
    await fs.mkdir(path.dirname(directory), { recursive: true });
    await fixture(source, first, [job], [exported]);
    await runtime.runHistory('build', { root: source, database, format: 'v2' });
    const regular = await B.dailyHistory(options, { probeDrive: drive });
    assert.equal(regular.Backup, 'PASS', regular.Warnings.join(' '));
    cases.push('ordinary backup');
    const previous = await F.inventory(regular.LastVerified.folder);
    const pending = ['.pending-daily-old-a', '.pending-daily-old-b'];
    for (const name of pending) {
      await fs.mkdir(path.join(directory, name));
      await fs.writeFile(path.join(directory, name, 'preserve'), name);
    }
    await fixture(source, snapshot, [job], [exported]);
    const ref = path.join(temp, 'reference/jobs-history.duckdb');
    await runtime.runHistory('build', { root: source, database: ref, format: 'v2' });
    const audit = (await runtime.inspect(ref, source)).result;
    const { root, ...stable } = await runtime.manifest(source);
    const before = await B.historyFiles(options);
    const plan = { snapshot, generation: regular.LastVerified.generation, before, database: await fileHash(database),
      manifest: await fileHash(path.join(database+'.operations', regular.LastVerified.generation,'manifest.json')),
      journal: before.journalHash, sources: F.digest(stable), audit: F.digest(audit), state: await fileHash(stateFile),
      upload: stable.files[snapshot + '/01_good_documentation_jobs.csv'], payloadBytes: 64 * 1024 ** 2 };
    assert.deepEqual(before.backup, pending);
    let prunes = 0, imports = 0;
    retention.retain = async () => { prunes++; throw Error('Unexpected retention'); };
    const journal = database + '.history-operation.json';
    let interrupted;
    try {
      await B.recoverOne(options, plan, { probeDrive: async () => {
        const j = JSON.parse(await fs.readFile(journal, 'utf8'));
        return j.state === 'accepted' && j.id !== plan.generation ? null : drive();
      } });
    } catch (error) {
      assert.equal(error.code, 'RECOVERY_REQUIRED');
      interrupted = error.status;
    }
    assert.deepEqual([interrupted.History, interrupted.Imported, interrupted.Backup],
      ['PASS', 1, 'SKIPPED'], interrupted.Warnings.join(' '));
    cases.push('accepted import followed by drive loss');
    runtime.runHistory = async () => { imports++; throw Error('Unexpected import'); };
    const j = JSON.parse(await fs.readFile(journal, 'utf8'));
    const manifest = path.join(database + '.operations', j.id, 'manifest.json');
    const expected = { plan, runId: options.runId, status: interrupted, generation: j.id,
      database: j.newHash, journal: await fileHash(journal), state: await fileHash(stateFile),
      manifest: await fileHash(manifest) };
    const retry = { ...options, runId: uuid() };
    const accepted = await B.historyFiles(options);
    const assertUnchanged = async () => {
      assert.deepEqual(await B.historyFiles(options), accepted);
      assert.equal(await fileHash(database), expected.database);
      assert.equal(await fileHash(stateFile), expected.state);
      assert.deepEqual([prunes, imports], [0, 0]);
    };
    const reject = async (name, changes = {}, probeDrive = drive, caller = retry) => {
      await assert.rejects(recoverBackup(caller, { ...expected, ...changes }, { probeDrive }));
      await assertUnchanged();
      cases.push('hold ' + name);
    };
    await reject('disconnected', {}, async () => null);
    await reject('low capacity', {}, async () => ({ FreeSpace: 1 }));
    await reject('owner reused', {}, drive, options);
    await reject('changed owner', { runId: uuid() });
    await reject('unregistered production invocation', {}, drive, { ...retry, mount: B.DRIVE });
    await reject('other generation', { generation: uuid() });
    await reject('old generation', { generation: plan.generation });
    for (const key of ['state', 'journal', 'manifest', 'database']) await reject('changed ' + key, { [key]: '0'.repeat(64) });
    for (const key of ['state', 'manifest', 'sources', 'upload', 'audit']) {
      await reject('changed prior ' + key, { plan: { ...plan, [key]: '0'.repeat(64) } });
    }
    for (const [key, value] of [['Imported', 2], ['Backup', 'PASS'], ['History', 'FAILED'], ['Simulation', true],
      ['LatestSnapshot', first], ['GeneratedAt', '2999-01-01'], ['Warnings', []], ['Generation', uuid()]]) {
      await reject('bad ' + key, { status: { ...interrupted, [key]: value } });
    }
    for (const [kind, name] of [['pending', '.pending-daily-partial'], ['competing archive', 'daily-20260102T000000000Z-' + uuid()]]) {
      const target = path.join(directory, name);
      await fs.mkdir(target);
      await assert.rejects(recoverBackup(retry, expected, { probeDrive: drive }), /Unresolved history or archive/);
      await fs.rmdir(target);
      await assertUnchanged();
      cases.push('hold new ' + kind);
    }
    const modified = {
      companion: require('../lib/job-history-migration').companions(database).validation,
      before: path.join(path.dirname(manifest), 'before-readme'),
      source: path.join(source, snapshot, '01_good_documentation_jobs.csv')
    };
    for (const [kind, file] of Object.entries(modified)) {
      const bytes = await fs.readFile(file);
      await fs.appendFile(file, ' ');
      try { await reject('changed ' + kind + ' file'); } finally { await fs.writeFile(file, bytes); }
    }
    let lost = 0;
    await reject('backup failure with second drive loss', {
      status: { ...interrupted, Backup: 'FAILED', Warnings: ['PJF-Backup disconnected'] }
    }, () => ++lost === 4 ? null : drive());
    assert.equal(lost, 4);
    let probes = 0;
    const { status, proof } = await recoverBackup(retry, expected, { probeDrive: () => { probes++; return drive(); } });
    assert.equal(probes, 10);
    assert.deepEqual([status.History, status.Imported, status.Backup, status.Warnings], ['PASS', 0, 'PASS', []]);
    assert.deepEqual([proof.archive.fullRestore, proof.archive.reportMatches], [true, true]);
    assert.deepEqual(proof.before, accepted);
    assert.deepEqual(proof.after, { ...accepted, archives: [...accepted.archives, path.basename(proof.archive.folder)].sort() });
    assert.equal((await retention.loadState(stateFile)).lastVerified.generation, j.id);
    assert.equal(await fileHash(database), expected.database);
    assert.deepEqual(await F.inventory(regular.LastVerified.folder), previous);
    for (const name of pending) assert.equal(await fs.readFile(path.join(directory, name, 'preserve'), 'utf8'), name);
    cases.push('new archive, exact generation, full restore and report, prior evidence preserved');
    await assert.rejects(recoverBackup({ ...retry, runId: uuid() }, expected, { probeDrive: drive }));
    assert.deepEqual(await B.historyFiles(options), proof.after);
    cases.push('already backed up');
    assert.deepEqual([prunes, imports], [0, 0]);
    console.log(JSON.stringify({ scope: 'synthetic', cases, probes, prunes, continuationImports: imports }, null, 2));
  } finally {
    runtime.runHistory = oldRun;
    retention.retain = oldRetain;
    await fs.rm(temp, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
