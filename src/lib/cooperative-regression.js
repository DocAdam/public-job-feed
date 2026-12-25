'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { executeTests } = require('../scripts/run-test-suite');
const { packageIdentity } = require('./package-status');
const { execute, verifyTrace } = require('./fixture-suite-process');
const { suitePolicy, verifiedRoster, verifyFiles, reportOutputs, verifyCaptures } = require('./fixture-suite-policy');
const { directory, file, record, json, sha, present } = require('./fixture-trend-contract');
const { writeJsonFile, writeTextFile } = require('./files');
const { sandbox, projectWrites } = require('./cooperative-leaf');

async function installReport(owner, source, identity, installed) {
  owner.verifyOutput(installed);
  assert.deepEqual(file(source), identity);
  const bytes = fs.readFileSync(source);
  assert.equal(sha(bytes), identity.sha256, 'Report source differs');
  await writeTextFile(installed, bytes);
  assert.deepEqual(file(source), identity);
  const output = file(installed);
  assert.equal(output.sha256, identity.sha256, 'Installed report differs');
  owner.protectOutput(installed, output);
  return output;
}

async function runRegression(owner, env) {
  const root = owner.root, ledger = path.join(owner.evidence, 'regression');
  const config = path.join(root, 'package.json');
  const configId = file(config);
  const roster = verifiedRoster(json(config));
  const testSuites = roster.map(suite => suite.name);
  const accepted = [];
  fs.mkdirSync(ledger, { mode: 0o700 });
  const reportsDir = path.join(root, 'data/jobs/reports');
  const packageId = await packageIdentity(path.join(root, 'data/jobs/gsheet-package/latest'));
  const summary = path.join(reportsDir, 'test-all-results.json');
  let summaryId;
  function checkSummary() {
    owner.verify();
    verifyFiles({ [config]: configId, [summary]: summaryId });
  }
  async function save(value) {
    owner.checkClaim();
    if (summaryId) verifyFiles({ [summary]: summaryId });
    await writeJsonFile(summary, value);
    summaryId = file(summary);
    assert.deepEqual(json(summary), JSON.parse(JSON.stringify(value)), 'Installed suite summary differs');
  }
  function verifyRound(round) {
    verifyFiles(round.files);
    for (const worker of round.workers) owner.verifyWorker(worker);
    for (const target of round.installed) owner.verifyOutput(target);
    if (round.rows) {
      verifyCaptures(round.grant, round.rows, null, round.artifacts);
    } else {
      assert.deepEqual(reportOutputs(round.grant, packageId), round.artifacts);
    }
  }
  function verify() {
    checkSummary();
    const value = json(summary);
    assert.deepEqual([value.RunId, value.PackageRun], [env.FEED_RUN_ID, packageId]);
    if (value.Status === 'PASS') {
      assert.equal(accepted.length, roster.length);
      assert.equal(value.Tests.length, roster.length);
    } else {
      const last = value.Tests.at(-1);
      assert.equal(value.Status, 'FAIL');
      assert.equal(value.Tests.length, accepted.length + 1);
      assert.equal(value.FailedTest, testSuites[accepted.length]);
      assert.ok(last.Name === value.FailedTest && Number.isInteger(last.ExitCode) && last.ExitCode > 0 && last.Signal === null);
    }
    assert.deepEqual(value.Tests.slice(0, accepted.length).map(t => [t.Name,t.ExitCode,t.Signal]),
      testSuites.slice(0, accepted.length).map(name => [name,0,null]));
    for (const round of accepted) verifyRound(round);
    owner.verify();
  }
  async function run(name) {
    try {
      checkSummary();
      const position = accepted.length + 1;
      assert.equal(name, testSuites[position - 1]);
      if (accepted.length) verifyRound(accepted.at(-1));
      const policy = [2, 3].includes(position) ? { kind: 'temporary' } : suitePolicy(position, name);
      const dir = path.join(ledger, 'entry-' + position);
      const work = path.join(dir, 'work');
      const localTmp = path.join(work, 'tmp');
      // Replay deliberately rejects any destination below a Git checkout.
      // Grant only a new private directory, then retain it in this entry.
      const replay = ['jobs:test-provider-response-integrity', 'jobs:test-pagination-completeness', 'jobs:test-standalone-replay'].includes(name);
      const scratch = replay && fs.realpathSync(os.tmpdir());
      if (replay && (scratch === root || scratch.startsWith(root + path.sep) ||
          directory(scratch).device !== directory(ledger).device)) {
        throw Error('Replay requires a separate temporary directory on the project volume');
      }
      const tmp = replay ? fs.mkdtempSync(path.join(scratch, 'pjf-replay-')) : localTmp;
      const retired = path.join(work, 'retired'), capture = path.join(dir, 'capture'), reports = path.join(dir, 'reports');
      for (const target of [dir, work, ...(replay ? [] : [tmp]), retired, capture, reports, path.join(work, 'cache')]) fs.mkdirSync(target, { mode: 0o700 });
      const args = policy.kind === 'reports' ? ['--', '--report-dir', reports] : [];
      let previousReport;
      if (name === 'jobs:compare-last-release') {
        const source = path.join(reportsDir, 'test-gsheet-package-results.json');
        owner.verifyOutput(source);
        const copied = path.join(reports, path.basename(source));
        fs.copyFileSync(source, copied, fs.constants.COPYFILE_EXCL);
        previousReport = file(copied);
        owner.verifyOutput(source);
        assert.equal(previousReport.sha256, file(source).sha256);
      }
      const writeRoots = [path.join(work, 'cache')];
      if (policy.kind === 'temporary') writeRoots.push(tmp, retired, capture);
      if (policy.kind === 'reports') writeRoots.push(reports);
      const grant = {
        position, name, script: roster[position - 1].script, policy, args, input: root, work, tmp, retired, capture, reports,
        writeRoots, observer: path.join(root, 'src/lib/fixture-suite-observer.js'), trace: path.join(dir, 'events.jsonl'),
        node: process.execPath, npm: fs.realpathSync(path.join(path.dirname(process.execPath), 'npm')), sandbox,
        runnerPid: process.pid, ownerPid: process.pid, invocation: randomUUID(), workIdentity: directory(work), tmpIdentity: directory(tmp), timeout: 20 * 60000,
        environment: { FEED_RUN_ID: env.FEED_RUN_ID }, ...(previousReport && { previousReport })
      };
      const grantPath = path.join(dir, 'grant.json');
      const round = { grant, files: {}, workers: [], installed: [] };
      function retain(target, identity) {
        owner.retain(target, identity);
        round.files[target] = identity;
      }
      function accept(proof) {
        verifyRound(round);
        owner.verify();
        const target = path.join(dir, 'accepted.json');
        retain(target, record(target, { invocation: grant.invocation, position, grant: round.files[grantPath],
          workers: round.workers, ...proof }));
        accepted.push(round);
      }
      checkSummary();
      retain(grantPath, record(grantPath, grant));
      if (policy.kind === 'reports') {
        const [node, ...commandParts] = grant.script.split(' ');
        if (node !== 'node') throw Error('Unexpected report runtime');
        const source = path.join(root, commandParts.pop());
        const names = ['.json', '.md'].map(ext => policy.basename + ext);
        if (previousReport) names.push(path.join('run-summaries', packageId + '.json'));
        const privateReports = names.map(relative => path.join(reports, relative));
        const result = await owner.leaf({
          scope: 'suite-report', command: process.execPath, register: true,
          args: [...commandParts, source, '--report-dir', reports], sources: [source],
          policy: projectWrites(root, { files: privateReports, offline: true }),
          env: { ...env, HOME: work, TMPDIR: tmp, PJF_TIMINGS_OFF: '1' }, timeout: grant.timeout,
          stdout: chunk => process.stdout.write(chunk), stderr: chunk => process.stderr.write(chunk),
          accept(exit) {
            if (exit.code !== 0) return null;
            round.artifacts = reportOutputs(grant, packageId);
            return Object.fromEntries(privateReports.map(source => [source, file(source)]));
          }
        });
        if (result.exit.code === 0) {
          round.workers.push(result.evidence);
          const installed = {};
          for (const [index, source] of privateReports.entries()) {
            retain(source, result.outputs[source]);
            const target = path.join(reportsDir, names[index]);
            installed[target] = await installReport(owner, source, result.outputs[source], target);
            round.installed.push(target);
          }
          accept({ installed, reports: round.artifacts });
        }
        return { ExitCode: result.exit.code, Signal: result.exit.signal };
      }
      const result = await execute(grant, dir, owner.signal);
      const receipt = path.join(dir, 'closed.json');
      retain(receipt, record(receipt, result));
      if (result.error) throw Error(result.error);
      owner.verify();
      const rows = fs.readFileSync(grant.trace, 'utf8').trim().split('\n').map(JSON.parse);
      const processes = verifyTrace(grant, result, rows);
      if (result.signal || result.groupAlive !== false || result.incomplete) throw Error('Regression suite has unresolved closure: ' + name);
      for (const stream of ['stdout', 'stderr']) {
        retain(path.join(dir, stream + '.log'), result.logs[stream]);
      }
      retain(grant.trace, result.trace);
      if (result.code === 0) {
        round.rows = rows;
        if (replay) {
          owner.verify();
          assert.deepEqual(directory(tmp), grant.tmpIdentity);
          assert.deepEqual(fs.readdirSync(tmp), []);
          assert.equal(present(localTmp), false);
          fs.renameSync(tmp, localTmp);
          round.grant = { ...grant, tmp: localTmp, originalTmp: tmp };
        }
        const artifacts = await verifyCaptures(round.grant, rows, async (source, capture) => {
          const checked = await owner.leaf({
            scope: 'suite-native-audit', command: process.execPath, register: true,
            args: [source, capture], sources: [source], policy: { offline: true }, timeout: 60000
          });
          if (checked.exit.code !== 0 || fs.statSync(checked.stdoutPath).size > 16 * 1024 * 1024) {
            throw Error('Native suite capture could not be verified');
          }
          round.workers.push(checked.evidence);
          return fs.readFileSync(checked.stdoutPath, 'utf8');
        });
        for (const [target, identity] of Object.entries(artifacts.projects)) retain(target, identity);
        round.artifacts = artifacts;
        accept({ receipt: round.files[receipt], processes, artifacts });
      }
      return { ExitCode: result.code, Signal: result.signal };
    } catch (error) { throw owner.fail(error); }
  }
  const result = await executeTests(testSuites, run, save, { RunId: env.FEED_RUN_ID, PackageRun: packageId });
  owner.verify();
  owner.protectOutput(summary, summaryId);
  verify();
  owner.beforeRelease('regression evidence', verify);
  return { code: result.Status === 'PASS' ? 0 : 1, verify };
}

module.exports = { runRegression, installReport };
