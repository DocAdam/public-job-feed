'use strict';
// One independently reviewed maintenance operation after the December 22 backup.
// This comparison cannot issue a release receipt, authorize selection or advance a pin.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { file, inventory, json, present, sha } = require('../fixture-trend-contract');
const { batchFiles, selectBatches } = require('../feed-release-evidence');
const { checkInventory } = require('../maintenance-index-evidence');
const digest = value => sha(JSON.stringify(value));
const eq = assert.deepEqual;
const source = '00000000-0000-4000-8000-000000000006';
const operation = '00000000-0000-4000-8000-000000000002';
const run = '00000000-0000-4000-8000-000000000007';
const ledger = root => root + '/operation-' + operation;
const reportsBefore = 'bfba10437a89d03a05c04ad0d0f08a9c7b4136b4bade48aae617cfa2be37f8e9';
const reportsAfter = 'a982aa6a3bea16252239e1a1ececf83aeb74bf62561b7618151af03385490d96';

function matches(root, id) {
  return id === source && present(ledger(root));
}

function ownership(root) {
  require('./admission').idle(root);
  const dir = ledger(root);
  // Includes every grant, log, start, closure, acceptance, lock release and receipt.
  eq(digest(inventory(dir, root)), '2af87f3405279d6fcf23e75e777486ee482faccb37e1884b156db3154c4431cd',
    'Maintenance ledger changed');
  const released = json(dir + '/released.json');
  eq(released.intent, file(dir + '/release-intent.json'));
  eq([released.runId, released.kind, released.requiresAbsentBarrier], [operation, 'maintenance', true]);
  const last = root + '/operation-00000000-0000-4000-8000-000000000008';
  const backup = Date.parse(json(last + '/released.json').time);
  for (const name of fs.readdirSync(root).filter(n => n.startsWith('operation-'))) {
    const p = root + '/' + name;
    if (p !== dir) assert(fs.lstatSync(p).birthtimeMs <= backup, 'Unreviewed operation');
  }
  const reports = root + '/data/jobs/reports/';
  const p = reports + 'job-index-maintenance-run.json';
  eq(file(p).sha256, 'd04cd83afb87de8240c286ec546345d492e3a7e690ea400fff005f834fdd4f53');
  const report = json(p);
  eq(json(reports + 'index-runs/' + run + '.json'), report);
  eq([report.RunId, report.PID, report.ProjectRoot, report.Kind, report.DryRun, report.ExitCode,
    report.LockDisposition], [run, released.ownerPid, root, 'INDEX_MAINTENANCE', false, 0, 'RELEASED']);
  assert(backup < Date.parse(report.StartedAt) && Date.parse(report.CompletedAt) <= Date.parse(released.time));
  const additions = [];
  for (const name of fs.readdirSync(dir)) {
    const worker = dir + '/' + name;
    if (!fs.lstatSync(worker).isDirectory()) continue;
    if (!present(worker + '/accepted.json')) continue;
    const { outputs } = json(worker + '/accepted.json');
    for (const [target, expected] of Object.entries(outputs.files ?? outputs)) {
      eq(file(target), expected, 'Maintenance output changed: ' + target);
      if (name.startsWith('board-') && target.startsWith(root + '/data/jobs/batches/')) {
        eq(json(target).status, 'complete');
        additions.push(path.basename(path.dirname(target)));
      }
    }
  }
  eq(additions.length, 6);
  eq(new Set(additions).size, additions.length);
  return additions.sort();
}

// All eligible batches must belong either to the release or to the verified board worker.
// The raw inputs are checked again because the original index file was replaced.
async function compareBatches(jobs, rows, original, additions, reviewDigest = digest([])) {
  await checkInventory(path.join(jobs, 'batches'), rows);
  const review = rows.filter(row => row.IndexStatus === 'REVIEW').map(row => row.BatchName);
  eq(digest(review), reviewDigest, 'Review inventory changed');
  const batches = selectBatches(rows, 'all');
  const extra = new Set(additions);
  eq(batches.filter(x => extra.has(x.BatchName)).map(x => x.BatchName).sort(), additions);
  const retained = batches.filter(x => !extra.has(x.BatchName));
  eq(retained.length, original.length, 'Release batch count changed');
  for (const [i, row] of retained.entries()) {
    const saved = original[i];
    eq([row.BatchName, row.ATS, row.GeneratedAt, row.SourceSHA256],
      [saved.BatchName, saved.ATS, saved.GeneratedAt, saved.SHA256], 'Original release batch changed');
  }
  for (const row of batches) {
    eq(fs.realpathSync(row.BatchFolder), row.BatchFolder);
    for (const n of batchFiles) eq(file(path.join(row.BatchFolder, n)).sha256, row.SourceSHA256[n],
      'Batch input changed: ' + row.BatchName + '/' + n);
  }
  return retained;
}

async function verifyIndex(jobs, receipt, index) {
  const root = path.resolve(jobs, '../..');
  eq(receipt.RunId, source);
  eq(sha(index.bytes), index.digest);
  eq(receipt, json(path.join(jobs, 'reports/release-run-summary.json')));
  eq(file(path.join(jobs, 'reports/release-run-summary.json')).sha256,
    '8297ec278063356e0ef287a74f6fc33d01922de9183b83468cd5147ef300fb72');
  eq(receipt.Inputs.IndexSHA256, 'cde4276eabdfab056214292572ba444353dc6fe3861147e2b316889304c21c9c');
  eq(index.digest, 'ab24bcf0a7430cec31f1f3ac74b630fe6fe9f7271df3662c7871ed6f43d698ae');
  return compareBatches(jobs, JSON.parse(index.bytes), receipt.Inputs.Batches, ownership(root),
    '19c51eea2547d8d2619b1dd044bb028b590b453e28b042ac4dc9195e48a5fb66');
}

function verifyOutputs(root, checksums, expected) {
  ownership(root);
  // Both complete observations must match. The prior aggregate cannot recover individual old reports.
  eq(checksums.reports, reportsAfter, 'Unexpected maintenance report inventory');
  eq(digest({ ...checksums, reports: reportsBefore }), expected, 'Retained release outputs changed');
  const base = root + '/data/jobs/reports/';
  const observed = inventory(base, root);
  eq(digest(observed), reportsAfter);
  // Start at the beginning of the saved pre-maintenance inventory, in UTC.
  const start = Date.parse('2026-12-22T21:20:50Z');
  const changed = Object.keys(observed).sort().filter(n => observed[n].type === 'file' &&
    fs.lstatSync(base + n).ctimeMs >= start);
  eq(changed.length, 18);
  eq(digest(changed.map(n => [n, observed[n].sha256])),
    'b1c27225ea1f5243b4cfc19c61808859a5c58429c5481a2f82489bdda55d8c8a', 'Unexpected report change');
  require('./admission').idle(root);
}

module.exports = { matches, verifyIndex, verifyOutputs, compareBatches };
