'use strict';
// Native DuckDB runs only in the replay subprocess with a new temporary root.
// The archive and controller worker has no access to native code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fixture, job, exported } = require('../test-job-history-lifecycle');
const runtime = require('../../lib/job-history-runtime');
const { fileHash } = require('../../lib/job-history-bounded-storage');
const backup = require('../../lib/daily-history-backup');
const { verifyBundle } = require('../../lib/history-backup-files');

test('one v2 import, interrupted backup, verified restore and zero-import recovery', async () => {
  const work = process.env.GDJ_HISTORY_SCRATCH;
  assert(work && work === process.env.TMPDIR && work === (await fs.realpath(work)));
  assert.equal(process.env.HOME, work);
  const dir = await fs.mkdtemp(path.join(work, 'history-'));
  const source = path.join(dir, 'snapshots');
  const database = path.join(dir, 'history/jobs-history.duckdb');
  const mount = path.join(dir, 'drive');
  const options = {
    project: path.resolve(__dirname, '../../..'),
    source,
    database,
    mount,
    stateFile: path.join(dir, 'history/daily-backup-state.json'),
    runId: 'offline-replay',
  };
  await fs.mkdir(path.join(mount, 'Public Job Feed Archives'), { recursive: true });
  await fixture(source, '20260101-1200', [job], [exported]);
  await runtime.runHistory('build', { root: source, database, format: 'v2' });
  await fixture(source, '20260102-1200', [{ ...job, Title: 'Changed' }], [{ ...exported, Title: 'Changed' }]);
  const lost = await backup.dailyHistory(options, { probeDrive: async () => null });
  assert.deepEqual([lost.History, lost.Imported, lost.Backup], ['PASS', 1, 'SKIPPED']);
  const hash = await fileHash(database);
  const probeDrive = async () => ({ FreeSpace: 1024 ** 4 });
  // backupOnly uses the real restoreAudit on a scratch copy, including its report.
  const recovered = await backup.backupOnly({ ...options, runId: 'offline-repair' }, { probeDrive });
  assert.deepEqual(
    [recovered.Imported, recovered.History, recovered.Backup],
    [0, 'PASS', 'PASS'],
    recovered.Warnings.join(' '),
  );
  const folder = recovered.LastVerified.folder;
  const bundle = await verifyBundle(folder);
  assert.equal(bundle.latestSnapshot, '20260102-1200');
  assert.equal(bundle.databaseHash, hash);
  assert.equal(bundle.generation, recovered.Generation);
  assert(bundle.proof.fullRestore && bundle.proof.reportMatches);
  const repeat = await backup.backupOnly({ ...options, runId: 'offline-repeat' }, { probeDrive });
  assert.equal(repeat.Imported, 0);
  assert.equal(repeat.Backup, 'UNCHANGED');
  assert.equal(repeat.LastVerified.folder, folder);
  const member = path.join(folder, bundle.files.at(-1).stored);
  const absent = path.join(dir, 'missing');
  await fs.rename(member, absent);
  await assert.rejects(verifyBundle(folder), /Missing backup files/);
  await fs.rename(absent, member);
  assert.equal((await verifyBundle(folder)).databaseHash, hash);
  assert.equal(await fileHash(database), hash);
});
