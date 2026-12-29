'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { packageIdentity } = require('./package-status');
const { manifestCsv } = require('./package-manifest');
const { parseCsvRecords } = require('./csv');
const { directory, file, json, present } = require('./fixture-trend-contract');
const { projectWrites } = require('./cooperative-leaf');

const reports = 'data/jobs/reports';
const packages = 'data/jobs/gsheet-package';
const lease = 'data/jobs/history/jobs-history.duckdb.history-lock';
const jsonName = 'gsheet-package-manifest.json';
const csvName = 'gsheet-package-manifest.csv';
const dashboardName = 'PROJECT_STATUS_DASHBOARD.md';

async function runDashboard(owner, { sync = false, env = process.env } = {}) {
  owner.verify();
  const resolve = relative => path.join(owner.root, relative);
  const latest = resolve(packages + '/latest');
  const packageId = present(path.join(latest, jsonName)) ? await packageIdentity(latest) : null;
  const summary = packageId ? reports + '/run-summaries/' + packageId + '.json' : null;
  const plainOutputs = [reports + '/project-status-dashboard.json', reports + '/project-status-dashboard.md'];
  if (summary) plainOutputs.push(summary);
  const files = [...plainOutputs];
  const packageCopies = [];
  if (sync) {
    if (!packageId || present(resolve(lease))) throw Error('Cannot bind the dashboard sync package and history lease');
    files.push(lease);
    for (const name of [packageId, 'latest']) {
      const parent = packages + '/' + name;
      const relative = [dashboardName, jsonName, csvName].map(fileName => parent + '/' + fileName);
      const [dashboard, manifest, csv] = relative.map(resolve);
      owner.verifyOutput(manifest);
      const rows = json(manifest);
      const entries = rows.filter(row => row.FileName === dashboardName);
      if (entries.length !== 1) throw Error('Cannot bind the dashboard manifest entry: ' + manifest);
      const headers = present(csv) ? parseCsvRecords(fs.readFileSync(csv, 'utf8')).headers : [];
      packageCopies.push({ parent: resolve(parent), identity: directory(resolve(parent)), dashboard, manifest, csv, rows, headers });
      files.push(...relative);
    }
  }
  const source = resolve('src/scripts/build-status-dashboard.js');
  const expectedOutputs = files.filter(name => name !== lease).map(resolve);
  for (const target of expectedOutputs) owner.verifyOutput(target);
  const prior = expectedOutputs.map(target => present(target) ? file(target) : null);
  return owner.leaf({
    scope: sync ? 'dashboard-sync' : 'dashboard', command: process.execPath,
    args: [source, ...(sync ? ['--sync-package'] : [])], sources: [source], expectedOutputs,
    policy: projectWrites(owner.root, { files, offline: true }), env, timeout: 120000, register: true,
    stdout: chunk => process.stdout.write(chunk), stderr: chunk => process.stderr.write(chunk),
    accept(exit) {
      if (exit.code !== 0) throw Error('Dashboard writer failed: ' + exit.code);
      const written = Object.fromEntries(expectedOutputs.map(target => [target, file(target)]));
      for (const [position, target] of expectedOutputs.entries()) {
        if (target.endsWith('/project-status-dashboard.md')) continue; // Written directly, so identical bytes can keep its inode.
        assert.notDeepEqual(written[target], prior[position], 'Dashboard output was not replaced: ' + target);
      }
      assert.equal(json(resolve(plainOutputs[0])).PackageRun, packageId || 'Unknown');
      if (summary) assert.equal(json(resolve(summary)).PackageRun, packageId);
      if (sync) {
        assert.equal(present(resolve(lease)), false, 'Dashboard history lease was not removed');
        const markdown = fs.readFileSync(packageCopies[0].dashboard, 'utf8');
        assert.ok(markdown.includes('Package run: ' + packageId + '\n'));
        for (const copy of packageCopies) {
          assert.deepEqual(directory(copy.parent), copy.identity);
          const expectedRows = copy.rows.map(row => row.FileName === dashboardName ?
            { ...row, Exists: true, SizeBytes: Buffer.byteLength(markdown) } : row);
          assert.deepEqual(json(copy.manifest), expectedRows);
          assert.equal(fs.readFileSync(copy.csv, 'utf8'), manifestCsv(expectedRows, copy.headers));
          assert.equal(fs.readFileSync(copy.dashboard, 'utf8'), markdown);
        }
      }
      for (const [target, identity] of Object.entries(written)) owner.protectOutput(target, identity);
      return written;
    }
  });
}

module.exports = { runDashboard };
