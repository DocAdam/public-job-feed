'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { fixtureRoot, syncDirectory } = require('../../prototypes/cooperative-operation-ownership/coordinator');
const { directory, file, json, present, record } = require('./fixture-trend-contract');
const { observeInputs } = require('./fixture-report-inputs');
const { sandbox, closeRestricted } = require('./cooperative-leaf');
const { groupAlive } = require('./fixture-entry-one-process');
const { inventory } = require('./fixture-employment-snapshot');
const { suites } = require('./fixture-regression-roster.json');

const command = 'jobs:validate-refresh-output';
const script = 'src/scripts/validate-refresh-output.js';
const marker = 'data/jobs/.cooperative-refresh-pilot.json';
const outputName = 'refresh-output-validation.json';

function inputPaths(root, packageId) {
  const jobs = path.join(root, 'data/jobs');
  const reports = path.join(jobs, 'reports');
  const packages = path.join(jobs, 'gsheet-package');
  const latest = path.join(packages, 'latest');
  return {
    script: path.join(root, script),
    manifest: path.join(latest, 'gsheet-package-manifest.json'),
    packageReadme: path.join(latest, 'README_GSHEET_PACKAGE.md'),
    packageOverview: path.join(latest, '00_start_here.csv'),
    urlFailures: path.join(packages, packageId, '01_good_documentation_jobs-url-failures.csv'),
    us: path.join(reports, 'us-remote-daily-report.json'),
    international: path.join(reports, 'international-remote-daily-report.json'),
    combined: path.join(reports, 'all-remote-daily-report.md'),
    trend: path.join(jobs, 'trends/latest/trend-manifest.json'),
    consumer: path.join(jobs, 'consumers/job-finder/latest.json'),
    feed: path.join(jobs, 'public/public-job-feed-latest-summary.json')
  };
}

function requireInside(root, target) {
  assert.ok(path.isAbsolute(target) && target.startsWith(root + path.sep) && path.resolve(target) === target,
    'Expected a private path inside ' + root);
}

function validatePrefix(prefix, runId, packageId) {
  const identity = file(prefix.Path);
  assert.equal(identity.sha256, prefix.SHA256, 'Regression completion digest');
  const completed = json(prefix.Path);
  assert.equal(file(prefix.Path).sha256, identity.sha256, 'Regression completion changed during read');
  assert.deepEqual([completed.ownerPid, completed.refreshRunId, completed.packageId, completed.verifiedCount],
    [process.pid, runId, packageId, suites.length], 'Complete prefix for this owner and package');
  assert.deepEqual([completed.runnerStatus, completed.suitesStarted, completed.suitesCompleted, completed.code, completed.signal],
    ['PASS', suites.length, suites.length, 0, null], 'Closed successful regression runner');
  assert.deepEqual(completed.roster, suites, 'Accepted regression roster');
  return identity;
}

function utcNow() {
  return new Date(performance.timeOrigin + performance.now()).toISOString();
}

async function validateFinal({ root, input, ledger, packageId, runId, verify, prefix }) {
  assert.equal(fixtureRoot(root), root);
  assert.match(packageId, /^\d{8}-\d{4}$/);
  requireInside(root, input);
  requireInside(root, ledger);
  requireInside(root, prefix.Path);
  assert.ok(!ledger.startsWith(input + path.sep) && ledger !== input, 'Keep the validator output outside its inputs');
  assert.equal(json(path.join(root, marker)).version, 1);
  assert.equal(present(path.join(input, marker)), false, 'Validator input is an unmarked copy');

  await verify();
  const accepted = validatePrefix(prefix, runId, packageId);
  const runtimePaths = [path.join(root, 'src'), path.join(input, 'src')];
  const runtime = inventory(runtimePaths[0]);
  assert.ok(Object.values(runtime).every(item => item.type !== 'link'), 'Expected a self-contained validator source tree');
  assert.deepEqual(inventory(runtimePaths[1]), runtime, 'Private validator source tree differs');
  const sourcePaths = inputPaths(root, packageId);
  const copyPaths = inputPaths(input, packageId);
  const sources = observeInputs(sourcePaths);
  const inputs = observeInputs(copyPaths);
  for (const [name, item] of Object.entries(sources)) {
    if (!['packageReadme', 'packageOverview'].includes(name)) assert.ok(item.identity, 'Missing validator input ' + name);
    assert.equal(inputs[name].identity?.sha256, item.identity?.sha256, 'Private copy differs for ' + name);
  }
  const invocation = randomUUID();
  const output = path.join(ledger, outputName);
  const commandConfig = json(path.join(root, 'package.json'));
  assert.equal(commandConfig.scripts[command], 'node ' + script);

  if (!present(ledger)) {
    directory(path.dirname(ledger));
    fs.mkdirSync(ledger, { mode: 0o700 });
    syncDirectory(path.dirname(ledger));
  }
  const ledgerIdentity = directory(ledger);
  assert.equal(ledgerIdentity.mode, 0o700, 'Expected private validator ledger');
  assert.deepEqual(fs.readdirSync(ledger), [], 'Expected fresh validator ledger');
  const profile = ['(version 1)', '(allow default)', '(deny network*)', '(deny process-fork)', '(deny file-write*)',
    '(allow file-write* (literal ' + JSON.stringify(output) + ') (literal "/dev/null"))'].join('\n');
  const argv = ['-p', profile, process.execPath, copyPaths.script, '--output', output];
  const env = { PATH: '/usr/bin:/bin', PJF_TIMINGS_OFF: '1', NODE_DISABLE_COMPILE_CACHE: '1' };
  const grantPath = path.join(ledger, 'grant.json');
  const tools = { node: file(process.execPath), sandbox: file(sandbox) };
  const grantedAt = utcNow();
  const grant = record(grantPath, { invocation, ownerPid: process.pid, runId, packageId, input, ledger,
    prefix: { path: prefix.Path, identity: accepted }, ledgerIdentity, command, tools, sources, inputs, runtime, argv, env, grantedAt });

  async function boundary() {
    await verify();
    assert.deepEqual(file(prefix.Path), accepted, 'Accepted prefix identity');
    assert.deepEqual(observeInputs(sourcePaths), sources, 'Verified output inputs');
    assert.deepEqual(observeInputs(copyPaths), inputs, 'Private validation inputs');
    for (const source of runtimePaths) assert.deepEqual(inventory(source), runtime, 'Validator source contents');
    assert.deepEqual(directory(ledger), ledgerIdentity, 'Validation ledger identity');
    assert.deepEqual(file(grantPath), grant, 'Validation grant identity');
    assert.deepEqual({ node: file(process.execPath), sandbox: file(sandbox) }, tools, 'Validator runtime identity');
  }

  const receiptPath = path.join(ledger, 'receipt.json');
  await boundary();
  assert.equal(present(output), false, 'Expected a fresh validation report');
  const closed = await closeRestricted({ argv, cwd: input, env, ledger, timeout: 30000, now: utcNow });
  const exit = { ...closed.exit, groupAlive: closed.exit.pid ? groupAlive(closed.exit.pid) : null };
  const closedLogs = closed.logs;
  if (closed.fault) throw closed.fault;
  await boundary();
  const result = present(output) ? file(output) : null;
  const receipt = record(receiptPath, { invocation, ownerPid: process.pid, grant, ...exit, result, logs: closedLogs });

  async function verifyResult() {
    await boundary();
    assert.deepEqual([exit.code, exit.signal, exit.groupAlive], [0, null, false], 'Final validator exit');
    assert.equal(groupAlive(exit.pid), false, 'Final validator process group');
    assert.deepEqual(file(receiptPath), receipt, 'Validation receipt identity');
    assert.deepEqual(file(output), result, 'Validation report identity');
    for (const [stream, identity] of Object.entries(closedLogs)) {
      assert.deepEqual(file(path.join(ledger, stream + '.log')), identity, 'Closed validation ' + stream);
    }
    assert.equal(fs.readFileSync(path.join(ledger, 'stdout.log'), 'utf8'), 'Refresh output validation: PASS\n');
    assert.equal(fs.readFileSync(path.join(ledger, 'stderr.log'), 'utf8'), '');
    const report = json(output);
    const generated = new Date(report.GeneratedAt).toISOString();
    assert.deepEqual(report, { GeneratedAt: generated, PackageRun: packageId, Status: 'PASS', Failures: [] });
    assert.ok(generated >= grantedAt && generated <= exit.closedAt, 'Validation time is outside the invocation');
  }

  await verifyResult();
  const completePath = path.join(ledger, 'complete.json');
  const complete = record(completePath, { invocation, ownerPid: process.pid, runId, packageId, verifiedCount: suites.length,
    prefix: accepted, grant, receipt, result, ...exit });
  async function verifyCompletion() {
    await verifyResult();
    assert.deepEqual(file(completePath), complete, 'Validation completion identity');
    assert.deepEqual(fs.readdirSync(ledger).sort(),
      ['complete.json', 'grant.json', 'receipt.json', outputName, 'stderr.log', 'stdout.log'].sort(), 'Unexpected validator ledger entries');
  }
  await verifyCompletion();
  return { checkpoint: { Path: completePath, SHA256: complete.sha256, WriterPID: exit.pid, InvocationId: invocation },
    verify: verifyCompletion };
}

module.exports = { validateFinal };
