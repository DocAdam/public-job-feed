'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { batchFiles, verifyRelease, verifyMaintainedRelease } = require('../lib/feed-release-evidence');
const { sha } = require('../lib/fixture-trend-contract');
const { compareBatches } = require('../lib/daily/maintenance-successor');

function fixture(t) {
  const jobs = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/retained-release-');
  t.after(() => fs.rmSync(jobs, { recursive: true, force: true }));
  const rows = ['first', 'maintenance', 'second'].map(BatchName => {
    const BatchFolder = jobs + '/batches/' + BatchName;
    fs.mkdirSync(BatchFolder, { recursive: true });
    const SourceSHA256 = {};
    for (const n of batchFiles) {
      const value = JSON.stringify([BatchName, n]);
      fs.writeFileSync(BatchFolder + '/' + n, value);
      SourceSHA256[n] = sha(value);
    }
    return { BatchName, BatchFolder, IndexStatus: 'OK', ATS: 'lever', GeneratedAt: '2025-02-02', SourceSHA256 };
  });
  const original = [rows[0], rows[2]].map(({ BatchName, ATS, GeneratedAt, SourceSHA256 }) =>
    ({ BatchName, ATS, GeneratedAt, SHA256: { ...SourceSHA256 } }));
  return { jobs, rows, original, additions: ['maintenance'] };
}

test('compare maintenance inputs without adding later batches to the release', async t => {
  const { jobs, rows, original, additions } = fixture(t);
  const result = await compareBatches(jobs, rows, original, additions);
  assert.deepEqual(result.map(row => row.BatchName), ['first', 'second']);
});

test('a changed source after indexing cannot be accepted as an addition', async t => {
  const { jobs, rows, original, additions } = fixture(t);
  fs.appendFileSync(rows[1].BatchFolder + '/' + batchFiles[0], 'changed');
  await assert.rejects(compareBatches(jobs, rows, original, additions), /Batch input changed/);
});

test('unexpected review folders cannot disappear from comparison', async t => {
  const { jobs, rows, original, additions } = fixture(t);
  const folder = jobs + '/batches/unknown';
  fs.mkdirSync(folder);
  rows.push({ BatchName: 'unknown', BatchFolder: folder, IndexStatus: 'REVIEW',
    IndexIssue: 'missing summary | missing fetch log | missing feed' });
  await assert.rejects(compareBatches(jobs, rows, original, additions), /Review inventory changed/);
});

for (const [name, change] of [
  ['missing original', f => f.original.push(f.original[0])],
  ['reordered originals', f => f.original.reverse()],
  ['provider mismatch', f => { f.rows[0].ATS = 'ashby'; }],
  ['recorded source mismatch', f => { f.original[0].SHA256[batchFiles[0]] = sha('other'); }],
  ['changed original bytes', f => fs.appendFileSync(f.rows[2].BatchFolder + '/' + batchFiles[2], 'x')],
  ['missing source', f => fs.unlinkSync(f.rows[0].BatchFolder + '/' + batchFiles[1])],
  ['unindexed folder', f => fs.mkdirSync(f.jobs + '/batches/other')],
  ['duplicate addition', f => f.additions.push(f.additions[0])],
  ['unknown addition', f => f.additions.pop()],
  ['missing addition', f => f.additions.push('unknown')],
  ['renamed folder', f => { f.rows[2].BatchFolder = f.rows[0].BatchFolder; }],
  ['substituted source link', f => {
    const p = f.rows[0].BatchFolder + '/' + batchFiles[0];
    fs.renameSync(p, p + '.old');
    fs.symlinkSync(p + '.old', p);
  }],
]) {
  test('refuse ' + name, async t => {
    const f = fixture(t);
    change(f);
    await assert.rejects(compareBatches(f.jobs, f.rows, f.original, f.additions));
  });
}

test('ordinary release still requires its exact index and unknown runs cannot use recovery', async t => {
  const { jobs, original, rows } = fixture(t);
  const index = jobs + '/index/batch-index.json';
  fs.mkdirSync(jobs + '/index');
  fs.mkdirSync(jobs + '/reports');
  fs.writeFileSync(index, JSON.stringify(rows));
  const run = '5a44e93e-dc95-4b61-895f-220283dce3da';
  fs.writeFileSync(jobs + '/reports/release-run-summary.json', JSON.stringify({
    State: 'VALIDATED', RunId: run, RowCount: 1, Destination: jobs + '/public',
    Inputs: { Index: index, IndexSHA256: sha(JSON.stringify([rows[0], rows[2]])), Batches: original },
  }));
  await assert.rejects(verifyRelease(jobs, run), /Release input index differs/);
  await assert.rejects(verifyMaintainedRelease(jobs, run), { code: 'ERR_ASSERTION' });
});
