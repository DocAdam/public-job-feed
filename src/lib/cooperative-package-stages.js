'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { commandResult, runCommandController } = require('./cooperative-command');
const { projectWrites } = require('./cooperative-leaf');
const { file, json, present } = require('./fixture-trend-contract');
const { packageIdentity, previousPackage } = require('./package-status');
const { requiredOutputs, verifyRelease } = require('./feed-release-evidence');

const jobs = 'data/jobs';
const reports = jobs + '/reports';
const packages = jobs + '/gsheet-package';
const scripts = 'src/scripts';
const withExts = (stems, extensions) => stems.flatMap(stem => extensions.map(ext => stem + ext));
const dailyPublic = [...requiredOutputs('daily'), ...withExts([
  'public-job-feed-top',
  'slices/deduped/public-job-feed-dedupe-decisions', 'slices/deduped/public-job-feed-dedupe-summary',
  'slices/deduped/public-job-feed-deduped-top'
], ['.csv', '.json'])].map(name => jobs + '/public/' + name);
const reportFiles = {
  'ats-health': [...withExts(['ats-health-summary', 'ats-fetch-health', 'ats-public-feed-health',
    'ats-catalog-health', 'ats-scale-recommendations'], ['.json', '.csv']), 'ats-health-report.md'],
  'crawl-coverage': [...withExts(['crawl-coverage-summary', 'crawl-coverage-by-ats', 'company-coverage',
    'crawl-remaining', 'crawl-attempted'], ['.json', '.csv']), 'crawl-coverage-report.md'],
  'package-validator': ['test-gsheet-package-results.json', 'test-gsheet-package-results.md']
};

function nodeStage(owner, scope, script, args, env, { files = [], subpaths = [], offline, flags = [], accept, stderr } = {}) {
  const source = path.join(owner.root, scripts, script);
  const timing = path.join(reports, 'refresh-runs', env.FEED_RUN_ID, 'timings');
  return {
    scope, command: process.execPath, args: [...flags, source, ...args],
    sources: [source], env, register: true, timeout: 60 * 60000,
    expectedOutputs: files.map(relative => path.join(owner.root, relative)),
    policy: projectWrites(owner.root, {
      files, subpaths: [...subpaths, timing], offline: offline ?? (env.PJF_COOPERATIVE_OFFLINE === '1')
    }),
    stdout: chunk => process.stdout.write(chunk), stderr: stderr || (chunk => process.stderr.write(chunk)),
    accept
  };
}

function checkedEnv(env) {
  if (!/^[0-9a-f-]{36}$/.test(env.FEED_RUN_ID || '') || !env.FEED_REFRESH_TOKEN) {
    throw Error('The package and release stages require refresh ownership');
  }
}

function reportStage(owner, scope, script, args, env, flags = [], candidate) {
  const files = reportFiles[scope].map(name => path.join(reports, name));
  const absolute = files.map(file => path.join(owner.root, file));
  const initial = absolute.map(target => present(target) ? file(target) : null);
  const stamp = target => {
    const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join('/');
  };
  const initialStamps = absolute.map(stamp);
  return owner.leaf(nodeStage(owner, scope, script, args, env, {
    files, flags, offline: true,
    accept(exit) {
      const writes = {};
      const coverageUnavailable = scope === 'crawl-coverage' &&
        ['data/catalogs/crawl/crawl-queue.json', jobs + '/index/batch-index.json']
          .some(relative => !present(path.join(owner.root, relative)));
      for (const [index, target] of absolute.entries()) {
        const after = present(target) ? file(target) : null;
        if (coverageUnavailable || exit.code !== 0 && scope !== 'package-validator') {
          assert.deepEqual(after, initial[index], 'Unexpected partial report write');
        } else {
          assert.ok(after, 'Missing report output: ' + target);
          assert.notEqual(stamp(target), initialStamps[index], 'Report was not written by this invocation: ' + target);
          writes[target] = after;
        }
      }
      if (candidate && exit.code === 0) {
        const report = json(absolute[0]);
        assert.equal(report.PackageRun, candidate);
        assert.ok(['PASS', 'WARN'].includes(report.Status));
        return { writes, report, markdown: fs.readFileSync(absolute[1], 'utf8') };
      }
      return writes;
    }
  })).then(commandResult);
}

function fixedArgs(actual, expected) {
  return actual.length === expected.length && actual.every((argument, index) => argument === expected[index]);
}

function localFiles(owner, env) {
  const roots = ['src', 'data/config', 'data/catalogs', jobs + '/batches']
    .map(relative => path.join(owner.root, relative)).filter(present);
  const checked = new Set();
  return runCommandController(owner, nodeStage(owner, 'local-files', 'check-local-file-availability.js', [], env, {
    offline: true
  }), async (command, args) => {
    if (command === 'find' && fixedArgs(args, [...roots, '-flags', '+dataless', '-type', 'f', '-print'])) {
      const result = commandResult(await owner.leaf({
        scope: 'local-find', command: '/usr/bin/find', args, policy: { offline: true }, timeout: 30000
      }), 1024 * 1024);
      for (const name of result.stdout.split(/\r?\n/).filter(Boolean)) {
        if (roots.some(root => name.startsWith(root + path.sep))) checked.add(name);
      }
      return result;
    }
    if (command === 'head' && args.length === 3 && args[0] === '-c' && args[1] === '1' && checked.delete(args[2])) {
      return commandResult(await owner.leaf({
        scope: 'local-head', command: '/usr/bin/head', args, policy: { offline: true }, timeout: 5000
      }));
    }
    throw Error('Unexpected local file probe');
  }).then(commandResult);
}

async function runRelease(owner, env) {
  checkedEnv(env);
  const stage = path.join(jobs, '.release-' + env.FEED_RUN_ID);
  const publicStage = path.join(stage, 'public');
  const receiptPath = path.join(owner.root, reports, 'release-run-summary.json');
  let slicesStarted = false;
  const release = nodeStage(owner, 'public-release', 'build-public-release.js', ['--profile', 'daily'], env, {
    flags: ['--max-old-space-size=16384'], subpaths: [stage, jobs + '/index/history/fetch-events', jobs + '/merged/public-feed-release'],
    files: [...dailyPublic, jobs + '/batches/.batch-maintenance.lock', jobs + '/index/batch-index.json', jobs + '/index/batch-index.csv',
      jobs + '/index/board-latest-fetch.json', reports + '/curated-submissions-included.json', path.relative(owner.root, receiptPath)],
    async accept(exit) {
      if (exit.code !== 0 || !slicesStarted || present(path.join(owner.root, stage))) throw Error('Public release is not closed and installed');
      if (present(path.join(owner.root, jobs, 'batches/.batch-maintenance.lock'))) throw Error('Public release still holds a batch lease');
      const report = await verifyRelease(path.join(owner.root, jobs), env.FEED_RUN_ID);
      if (report.Profile !== 'daily' || report.ArchiveEnabled !== false || report.ReleaseFolder !== null ||
          !fixedArgs(Object.keys(report.Outputs).sort(), dailyPublic.map(name => name.slice((jobs + '/public/').length)).sort())) {
        throw Error('Release receipt exceeds its daily write scope');
      }
      return { receipt: file(receiptPath), outputs: report.Outputs };
    }
  });
  // Curated outputs are prepared in staging. Grant only their final rename
  // targets, without granting sibling files or temporary-file patterns.
  for (const relative of [reports + '/curated-submissions-health.json', jobs + '/state/curated-submissions-cache.json']) {
    const target = path.join(owner.root, relative);
    release.policy.literals.push(target);
    release.expectedOutputs.push(target);
  }
  const result = await runCommandController(owner, release, async (command, args) => {
    if (command === 'npm' && fixedArgs(args, ['run', 'jobs:check-local-files'])) return localFiles(owner, env);
    if (command === 'git' && fixedArgs(args, ['rev-parse', 'HEAD'])) {
      try { return { code: 0, stdout: await owner.readGit(args) }; }
      catch (error) { if (owner.hasFault()) throw error; return { code: 1 }; }
    }
    if (command !== process.execPath) throw Error('Unexpected release executable');
    for (const name of ['ats-health', 'crawl-coverage']) {
      const script = 'report-' + name + '.js';
      if (fixedArgs(args, ['--max-old-space-size=12288', scripts + '/' + script])) {
        return reportStage(owner, name, script, [], env, [args[0]]);
      }
    }
    const sliceCode = 'require("./src/scripts/export-public-slices").exportPublicSlices(...JSON.parse(process.argv[1])).catch(error => { console.error(error); process.exitCode = 1; })';
    if (slicesStarted || args.length !== 4 || !fixedArgs(args.slice(0, 3), ['--max-old-space-size=16384', '-e', sliceCode])) {
      throw Error('Unexpected release slice command');
    }
    const [destination, options, time, rows] = JSON.parse(args[3]);
    assert.equal(destination, path.join(owner.root, publicStage));
    assert.deepEqual(options, { profile: 'daily', writeFullSlices: false });
    assert.ok(Number.isFinite(Date.parse(time)) && Number.isSafeInteger(rows) && rows >= 0);
    slicesStarted = true;
    const top = withExts(['public-job-feed-top', 'public-job-feed-deduped-top'], ['.csv', '.json']).map(name => path.join(publicStage, name));
    return commandResult(await owner.leaf({
      scope: 'release-slices', command: process.execPath, args, register: true, env, timeout: 60 * 60000,
      policy: projectWrites(owner.root, { files: top, subpaths: [publicStage + '/slices',
        reports + '/refresh-runs/' + env.FEED_RUN_ID + '/timings'], offline: true }),
      accept(exit) {
        if (exit.code !== 0) throw Error('Release slice export failed');
        return Object.fromEntries(top.map(name => [name, file(path.join(owner.root, name))]));
      },
      stdout: chunk => process.stdout.write(chunk), stderr: chunk => process.stderr.write(chunk)
    }));
  });
  owner.beforeRelease('public release', async () => {
    assert.deepEqual(file(receiptPath), result.outputs.receipt);
    await verifyRelease(path.join(owner.root, jobs), env.FEED_RUN_ID);
  });
}

async function runPackage(owner, env, { cleanup = false, stderr } = {}) {
  checkedEnv(env);
  const stage = path.join(packages, '.candidate-' + env.FEED_RUN_ID);
  const candidate = path.join(owner.root, stage, 'candidate.json');
  const args = cleanup ? ['--clean-and-promote', '--stage-for-refresh'] : ['--profile', 'daily', '--stage-for-refresh'];
  const subpaths = [stage];
  const files = [jobs + '/history/jobs-history.duckdb.history-lock'];
  let packageId, previous, candidates, completed = 0;
  if (cleanup) {
    packageId = json(candidate).id;
    if (!/^\d{8}-\d{4}$/.test(packageId)) throw Error('Invalid staged package identity');
    candidates = [packageId, packageId, 'latest'].map(name => path.join(owner.root, stage, name));
    previous = await previousPackage(candidates[0], path.join(owner.root, packages));
    subpaths.push(path.join(packages, packageId), path.join(packages, 'latest'));
  }
  await runCommandController(owner, nodeStage(owner, cleanup ? 'package-cleanup' : 'package-build',
    'build-gsheet-package.js', args, env, {
      subpaths, files, stderr,
      async accept(exit) {
        if (exit.code !== 0) throw Error('Package writer failed before verified completion');
        if (present(path.join(owner.root, files[0]))) throw Error('Package writer still holds a history lease');
        if (!cleanup) return { [candidate]: file(candidate) };
        if (completed !== 3 || present(path.join(owner.root, stage))) throw Error('Package cleanup did not close the expected candidate stages');
        const manifest = name => path.join(owner.root, packages, name, 'gsheet-package-manifest.json');
        assert.equal(await packageIdentity(path.dirname(manifest('latest'))), packageId);
        const dated = manifest(packageId), latest = manifest('latest');
        const installed = Object.fromEntries([dated, latest].flatMap(target => [target,
          path.join(path.dirname(target), '01_good_documentation_jobs.csv'),
          path.join(path.dirname(target), '03_top_matches_full.csv')]).map(target => [target, file(target)]));
        for (const [target, identity] of Object.entries(installed)) owner.protectOutput(target, identity);
        return installed;
      }
    }), async (command, args) => {
    if (command !== 'npm') throw Error('Unexpected package executable');
    if (!cleanup && fixedArgs(args, ['run', 'jobs:crawl-coverage'])) {
      return reportStage(owner, 'crawl-coverage', 'report-crawl-coverage.js', [], env);
    }
    const expected = ['run', 'jobs:test-gsheet-package', '--', ...(previous ? ['--previous-package-dir', previous] : []),
      '--package-dir', candidates?.[completed]];
    if (!cleanup || completed >= 3 || !fixedArgs(args, expected)) throw Error('Unexpected package validator invocation');
    const result = await reportStage(owner, 'package-validator', 'test-gsheet-package.js', args.slice(3), env, [], packageId);
    if (result.code === 0) completed++;
    return result;
  });
}

module.exports = { nodeStage, runRelease, runPackage };
