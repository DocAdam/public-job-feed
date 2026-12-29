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
const checks = require('../lib/history-recovery-checks');
const retention = require('../lib/history-backup-retention');

async function main() {
  const scratch = await fs.realpath(os.tmpdir());
  const temp = await fs.mkdtemp(path.join(scratch, 'one-history-'));
  const source = path.join(temp, 'snapshots'), mount = path.join(temp, 'volume');
  const database = path.join(temp, 'history/jobs-history.duckdb');
  const stateFile = path.join(temp, 'history/daily-backup-state.json');
  const project = path.resolve(__dirname, '../..');
  const options = { project, database, stateFile, source, mount, runId: 'guard-test' };
  const drive = async () => ({ FreeSpace: 2 ** 40 });
  const first = '20260101-1200', snapshot = '20260102-1200';
  const directory = path.join(mount, 'Public Job Feed Archives/daily-history-v1');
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
    let prunes = 0;
    retention.retain = async () => { prunes++; throw Error('Unexpected retention'); };
    async function reject(name, changes = {}, probeDrive = drive) {
      await assert.rejects(B.recoverOne(options, { ...plan, ...changes }, { probeDrive }));
      assert.equal(await fileHash(database), plan.database);
      assert.equal(await fileHash(stateFile), plan.state);
      assert.deepEqual(await B.historyFiles(options), before);
      assert.equal(prunes, 0);
      cases.push(name);
    }
    await reject('drive absent', {}, async () => null);
    await reject('space too low', {}, async () => ({ FreeSpace: 1 }));
    await reject('drive rejected', {}, async () => { throw Error('wrong volume'); });
    await reject('drive capacity unknown', {}, async () => ({}));
    await reject('altered state', { state: 'b'.repeat(64) });
    await reject('unrecorded pending backup', { before: { ...before, backup: [] } });
    const oldFiles = require('../lib/job-history-migration').companions(database);
    oldFiles.manifest = path.join(database+'.operations', plan.generation, 'manifest.json');
    for (const [key,file] of Object.entries(oldFiles)) {
      const bytes = await fs.readFile(file);
      await fs.appendFile(file, ' ');
      try { await reject('changed prior ' + key); } finally { await fs.writeFile(file, bytes); }
    }
    await reject('earlier package', { snapshot: first });
    await reject('wrong csv', { upload: 'c'.repeat(64) });
    await reject('wrong source manifest', { sources: 'd'.repeat(64) });
    await reject('wrong prior database', { database: 'e'.repeat(64) });
    await reject('wrong audit', { audit: 'f'.repeat(64) });
    let probes = 0;
    await reject('drive gone at candidate check', {}, () => ++probes === 3 ? null : drive());
    assert.equal(probes, 3);
    const { status, proof } = await B.recoverOne(options, plan, { probeDrive: drive });
    assert.deepEqual([status.History, status.Backup, status.Imported], ['PASS','PASS',1]);
    assert.equal(status.LatestSnapshot, snapshot);
    assert.equal(proof.archive.fullRestore, true);
    assert.equal(proof.archive.reportMatches, true);
    assert.equal(prunes, 0);
    assert.deepEqual(await F.inventory(regular.LastVerified.folder), previous);
    for (const name of pending) assert.equal(await fs.readFile(path.join(directory, name, 'preserve'), 'utf8'), name);
    cases.push('single verified restore', 'prior archives kept', 'no retention');
    const installed = await B.historyFiles(options);
    const newDatabase = await fileHash(database);
    await assert.rejects(B.recoverOne(options, plan, { probeDrive: drive }));
    assert.deepEqual(await B.historyFiles(options), installed);
    assert.equal(await fileHash(database), newDatabase);
    cases.push('duplicate denied without writes');
    for (const key of ['fullRestore','reportMatches']) {
      const invalid = structuredClone(proof);
      invalid.archive[key] = false;
      assert.throws(() => checks.closure(plan, status, invalid));
      cases.push('missing '+key);
    }
    for (const [key, value] of [['Imported',2],['Warnings',['failure']],['Backup','UNCHANGED'],['LatestSnapshot',first]]) {
      assert.throws(() => checks.closure(plan,{ ...status, [key]:value },proof));
      cases.push('reject '+key);
    }
    // Disconnect on the first probe after the accepted journal. A failed backup
    // must not cause a retry of the now committed generation.
    const third = '20260103-1200';
    await fixture(source, third, [job], [exported]);
    const nextRef = path.join(temp, 'next-reference/jobs-history.duckdb');
    await runtime.runHistory('build', { root: source, database: nextRef, format: 'v2' });
    const nextAudit = (await runtime.inspect(nextRef, source)).result;
    const nextSources = await runtime.manifest(source);
    delete nextSources.root;
    const later = { snapshot: third, before: installed, generation: proof.generation.id,
      journal: installed.journalHash, database: newDatabase, state: await fileHash(stateFile),
      manifest: proof.generation.manifestHash, sources: F.digest(nextSources),
      upload: nextSources.files[third + '/01_good_documentation_jobs.csv'],
      payloadBytes: plan.payloadBytes, audit: F.digest(nextAudit) };
    const disconnect = async () => {
      const j = JSON.parse(await fs.readFile(database+'.history-operation.json','utf8'));
      return j.state === 'accepted' && j.id !== later.generation ? null : drive();
    };
    await assert.rejects(B.recoverOne(options, later, { probeDrive: disconnect }),
      e => e.code === 'RECOVERY_REQUIRED' && e.status.History === 'PASS'
        && e.status.Imported === 1 && e.status.Backup === 'SKIPPED');
    const incomplete = await B.historyFiles(options);
    assert.notEqual(incomplete.journalHash, installed.journalHash);
    assert.deepEqual(incomplete.archives, installed.archives);
    assert.deepEqual(incomplete.backup, pending);
    assert.equal(incomplete.operations.length, installed.operations.length + 1);
    assert.equal((await retention.loadState(stateFile)).lastVerified.generation, proof.generation.id);
    await assert.rejects(B.recoverOne(options, later, { probeDrive: drive }));
    assert.deepEqual(await B.historyFiles(options), incomplete);
    assert.equal(prunes, 0);
    cases.push('disconnect after import held', 'prior backup pointer retained', 'no reimport on restored drive');
    console.log(JSON.stringify({ scope: 'Synthetic snapshots and local test volume', passed: cases.length, cases }, null, 2));
  } finally {
    retention.retain = oldRetain;
    await fs.rm(temp, { recursive: true, force: true });
  }
}
main().catch(error=>{console.error(error); process.exitCode=1;});
