'use strict';
// Synthetic successor on another disposable root. Never adopt or clear a failed operation.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { file } = require('../../lib/fixture-trend-contract');
const { fixture, job, exported } = require('../test-job-history-lifecycle');
const runtime = require('../../lib/job-history-runtime');
const B = require('../../lib/daily-history-backup');
const F = require('../../lib/history-backup-files');
const { withOperation } = require('../../lib/cooperative-operation');
const { promoteStaged } = require('../../lib/staged-publication');
const { GOOD, TOP } = require('../../lib/job-history-storage');
const { parseCsvRecords } = require('../../lib/csv');

function reuse(batches, expected) {
  assert.equal(batches.length, 6);
  assert.equal(new Set(batches).size, 6);
  assert.deepEqual(batches.map(file), expected);
  return batches.map((p, i) => {
    const saved = JSON.parse(fs.readFileSync(p));
    assert.equal(saved.status, 'complete');
    assert.equal(saved.batch, p);
    assert.equal(path.basename(path.dirname(p)), String(i));
    const url = 'https://fixture/batch-' + i;
    return { ...job, URL: url, CanonicalURLKey: url, JobKey: 'batch-' + i, Title: saved.title };
  });
}

async function exercise(t, batches, expected) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()), 'successor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = reuse(batches, expected);
  assert.throws(() => reuse(batches.slice(1), expected));
  assert.throws(() => reuse([...batches.slice(1), batches[1]], expected));
  assert.throws(() => reuse([...batches].reverse(), expected));
  assert.throws(() => reuse(batches, [{ ...expected[0], sha256: 'changed' }, ...expected.slice(1)]));
  const jobs = root + '/data/jobs', stage = jobs + '/.release-successor';
  const source = jobs + '/snapshots', database = jobs + '/history/jobs-history.duckdb';
  const id = '20260102-1200', files = [TOP, GOOD, 'README_GSHEET_PACKAGE.md'];
  await fixture(source, '20260101-1200', [job], [exported]);
  await runtime.runHistory('build', { root: source, database, format: 'v2' });
  const initial = file(database).sha256;
  const output = rows.map(r => ({ ...exported, 'Apply Link': r.URL, Title: r.Title }));
  await fixture(stage + '/snapshots', id, rows, output);
  let successor;
  await withOperation(root, 'refresh', async owner => {
    successor = owner.runId;
    assert.deepEqual(reuse(batches, expected), rows);
    await promoteStaged(jobs, stage, files.map(n => 'snapshots/' + id + '/' + n), { files: true });
  });
  assert.ok(fs.existsSync(root + '/operation-' + successor + '/released.json'));
  assert.equal(fs.existsSync(stage), false);
  const mount = root + '/drive';
  fs.mkdirSync(mount + '/Public Job Feed Archives', { recursive: true });
  const directory = mount + '/Public Job Feed Archives/daily-history-v1';
  const options = {
    project: path.resolve(__dirname, '../../..'), database, source, mount,
    stateFile: jobs + '/history/daily-backup-state.json', runId: successor,
  };
  const drive = { probeDrive: async () => ({ FreeSpace: 1024 ** 4 }) };
  let updates = 0;
  const failed = await B.dailyHistory(options, {
    ...drive,
    update: () => {
      assert.equal(++updates, 1);
      return runtime.runHistory('update', { root: source, database });
    },
    createBackup: args => B.createBackup({
      ...args, checkDrive: async () => { throw Error('fixture disconnect after import'); },
    }),
  });
  assert.deepEqual([failed.History, failed.Imported, failed.Backup], ['PASS', 1, 'FAILED'], failed.Warnings.join());
  assert.match(failed.Warnings.join(), /fixture disconnect after import/);
  const accepted = file(database).sha256;
  assert.notEqual(accepted, initial);
  const journal = JSON.parse(fs.readFileSync(database + '.history-operation.json'));
  assert.equal(journal.newHash, accepted);
  assert.equal(journal.oldHash, initial);
  const ok = await B.backupOnly(options, drive);
  assert.deepEqual([ok.Imported, ok.Backup, ok.LatestSnapshot], [0, 'PASS', id], ok.Warnings.join());
  const repeated = await B.backupOnly(options, drive);
  assert.deepEqual([repeated.Imported, repeated.Backup], [0, 'UNCHANGED'], repeated.Warnings.join());
  assert.equal(updates, 1);
  assert.equal(repeated.LastVerified.folder, ok.LastVerified.folder);
  assert.equal(fs.readdirSync(directory).filter(n => n.startsWith('daily-')).length, 1);
  const bundle = await F.verifyBundle(ok.LastVerified.folder);
  assert.equal(bundle.generation, journal.id);
  assert.equal(bundle.databaseHash, accepted);
  assert.ok(bundle.proof.fullRestore && bundle.proof.reportMatches);
  const restored = root + '/readback';
  fs.mkdirSync(restored);
  await F.restore(bundle.folder, restored, bundle);
  assert.equal(file(restored + '/history/jobs-history.duckdb').sha256, accepted);
  assert.equal(file(database).sha256, accepted);
  for (const n of files)
    assert.equal(file(restored + '/snapshots/' + id + '/' + n).sha256, file(source + '/' + id + '/' + n).sha256);
  const table = parseCsvRecords(fs.readFileSync(restored + '/snapshots/' + id + '/' + GOOD, 'utf8'));
  assert.deepEqual(table.rows.map(r => [r['Apply Link'], r.Title]),
    rows.map(r => [r.URL, r.Title]));
  assert.deepEqual(reuse(batches, expected), rows);
  t.diagnostic('Six synthetic inputs, one successor and one update. Drive loss followed by backup-only and unchanged retry. Restored DB and six rows match.');
}
module.exports = { exercise };
