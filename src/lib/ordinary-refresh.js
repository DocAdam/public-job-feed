'use strict';

const fs = require('node:fs/promises');
const { appendFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fromRoot, writeJsonFile, writeTextFile } = require('./files');
const { withOperation } = require('./cooperative-operation');
const { runShellController } = require('./cooperative-shell');
const { nodeStage, runRelease, runPackage } = require('./cooperative-package-stages');
const { runDashboard } = require('./cooperative-dashboard');
const { runRegression, installReport } = require('./cooperative-regression');
const feedLock = require('./feed-refresh-lock');
const { packageIdentity } = require('./package-status');
const { startRun, finishRun } = require('../scripts/record-refresh-run');
const perf = require('./run-performance');
const { file, json, record, treeInventory } = require('./fixture-trend-contract');

const reports = 'data/jobs/reports';
const packageRoot = 'data/jobs/gsheet-package';
const maintenanceArgs = ['--dry-run', 'false', '--budget-minutes', '45', '--catalog-max-age-hours', '24',
  '--due-limit', '300', '--catalog-delta-limit', '250', '--include-known-good', 'true'];

async function runOrdinary(launcher, args, daily) {
  const root = await fs.realpath(fromRoot());
  const expected = path.join(root, 'launchers/Refresh Job Feed.command');
  if (await fs.realpath(launcher) !== expected) throw Error('The ordinary refresh launcher is required');
  if (process.env.FEED_REFRESH_TOKEN || process.env.FEED_RUN_ID) throw Error('Refusing inherited refresh authority');
  const site = require('./verified-releases');
  if (daily) {
    assert.deepEqual(daily.profile, file(require('./daily/settings').profile(root)));
    require('./daily/settings').settings(root);
  } else site.checkWriterRoot(root);
  let refused;
  const result = await withOperation(root, 'refresh', async owner => {
    if (daily) {
      try {
        const hold = await daily.checkBase(owner);
        if (hold !== undefined) {
          assert(['BACKUP_REQUIRED', 'CAPACITY_REQUIRED', 'PREFLIGHT_REQUIRED'].includes(hold.state));
          return hold;
        }
      } catch (error) {
        // No stage has started. Finish normal claim release before rethrowing
        // a pre-launch refusal. A failed release still takes precedence.
        refused = error;
        return;
      }
    }
    site.startPrivateRun(root, owner.runId);
    const resolve = relative => path.join(root, relative);
    const token = await feedLock.acquire(root);
    const lockPath = feedLock.fileFor(root);
    const lock = owner.protectLock(lockPath, { stat: await fs.lstat(lockPath), bytes: await fs.readFile(lockPath, 'utf8') });
    let report = await startRun(launcher, args, root, owner.readGit);
    const runId = report.RunId;
    // This report is sealed before unlock. Never update a shared report
    // after release, when another owner may already be writing the next run.
    report.OwnershipRelease = {
      OperationId: owner.runId, Receipt: path.join(owner.evidence, 'released.json'),
      Barrier: resolve('operation.release'), RequiresAbsentBarrier: true
    };
    const refreshTime = perf.initialize('refresh', runId);
    report.PerformanceStartMs = refreshTime;
    const env = { ...process.env, FEED_RUN_ID: runId, FEED_REFRESH_TOKEN: token };
    if (daily) {
      const plan = path.join(owner.evidence, 'daily-plan.json');
      owner.retain(plan, record(plan, { profile: daily.profile, run: runId, request: daily.request }));
    }
    const status = resolve(reports + '/refresh-job-feed-status.md');
    const cleanStatus = resolve(reports + '/clean-broken-links-status.md');
    const runRecord = resolve(reports + '/refresh-runs/' + runId + '.json');
    const latest = resolve(reports + '/refresh-run.json');
    const utc = () => new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const writeReport = async () => {
      owner.checkClaim();
      await writeJsonFile(runRecord, report);
      await writeJsonFile(latest, report);
    };
    owner.onReleaseFailure(async error => {
      const recoveryReport = { ...report, FeedOutcome: report.FeedOutcome, Status: 'RECOVERY_REQUIRED',
        ExitCode: error.exitCode || 1, Error: error.message };
      await writeJsonFile(runRecord, recoveryReport);
      await writeJsonFile(latest, recoveryReport);
      await fs.appendFile(status, '\nOwnership release needs recovery. See ' + owner.evidence + '.\n');
    });
    let currentStep = 'Starting', packageId, verifyRegression;
    function finishFeed(status, code) {
      report = { ...finishRun(report, status, code, currentStep), Status: 'FEED_' + status, FeedOutcome: status };
    }
    const note = async text => { owner.verify(); await fs.appendFile(status, text + '\n'); };
    const named = (name, label, action) => ({
      name, async run() {
        owner.verify();
        currentStep = label;
        const start = performance.now();
        await note('- ' + label + ': started ' + utc());
        const result = await action() || 0;
        if (result === 0) await note('- ' + label + ' complete (' + Math.floor((performance.now() - start) / 1000) + 's)');
        return result;
      }
    });
    const child = async (scope, script, files, options = {}) => {
      const required = files.filter(name => !name.endsWith('.history-lock'));
      const identity = async name => {
        const stat = await fs.lstat(resolve(name), { bigint: true }).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        return stat && [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join('/');
      };
      const prior = await Promise.all(required.map(identity));
      const readerEnv = daily && ['job-finder', 'package-review', 'all-remote'].includes(scope)
        ? { ...env, PJF_DAILY_POLICY: '1' } : env;
      if (daily && scope === 'job-finder') readerEnv.JOB_FINDER_TITLES_PATH = require('./daily/readers').titles(root);
      const result = await owner.leaf(nodeStage(owner, scope, script, options.args || [], readerEnv, {
        ...options, files,
        async accept(exit) {
          if (exit.code !== 0) throw Error(scope + ' exited with ' + exit.code);
          const after = await Promise.all(required.map(identity));
          if (required.some((name, index) => !after[index] || prior[index] === after[index])) throw Error(scope + ' did not refresh every required output');
          for (const name of files.filter(name => name.endsWith('.history-lock'))) {
            if (await identity(name)) throw Error(scope + ' still holds its history lease');
          }
          const outputs = Object.fromEntries(required.map(name => [name, file(resolve(name))]));
          for (const [name, identity] of Object.entries(outputs)) owner.protectOutput(resolve(name), identity);
          return options.sharedEvidence ? { outputs, evidence: await options.sharedEvidence() } : outputs;
        }
      }));
      return result.exit.code;
    };
    const remote = region => child(region + '-remote', 'report-' + region + '-remote-daily.js',
      (region === 'all' ? ['.md'] : ['.md', '.json']).map(ext => reports + '/' + region + '-remote-daily-report' + ext),
      { offline: true });
    const checkPaths = () => require('./refresh-output-paths').checkReportedOutputs(root);
    const stages = [
      { name: 'start', async run() {
        await writeReport();
        await writeTextFile(status, '# Refresh Job Feed Status\n\nStarted: ' + utc() + '\n\n' +
          '- Run ID: ' + runId + '\n- Launcher: ' + launcher + '\n- Run evidence: ' + runRecord +
          '\n- Project: ' + root + '\n- Google Sheets package: ' + resolve(packageRoot + '/latest') + '\n\n');
        return 0;
      } },
      named('maintain', 'Step 1: maintaining catalogs and board snapshots', async () => {
        const prior = process.argv, before = [process.env.FEED_RUN_ID, process.env.FEED_REFRESH_TOKEN];
        process.argv = [process.execPath, resolve('src/scripts/refresh-job-index.js'), ...maintenanceArgs];
        Object.assign(process.env, { FEED_RUN_ID: runId, FEED_REFRESH_TOKEN: token });
        try { return (await require('../scripts/refresh-job-index').main({ operationOwner: owner })).ExitCode; }
        finally {
          process.argv = prior;
          for (const [index, name] of ['FEED_RUN_ID','FEED_REFRESH_TOKEN'].entries()) {
            if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index];
          }
        }
      }),
      named('release', 'Step 2: rebuilding daily public release', () => runRelease(owner, env)),
      named('consumer', 'Step 3: exporting Job Finder consumer slice', () =>
        child('job-finder', 'export-job-finder-consumer.js', ['data/jobs/consumers/job-finder/latest.json'], { offline: true })),
      named('package', 'Step 4: staging daily Google Sheets package', () => runPackage(owner, env)),
      named('cleanup', 'Step 5: cleaning, validating, and promoting the staged package', async () => {
        await writeTextFile(cleanStatus, '# Clean Broken Links Status\n\nStarted: ' + utc() +
          '\n\n- Latest package destination: ' + resolve(packageRoot + '/latest') + '\n');
        await runPackage(owner, daily ? { ...env, PJF_DAILY_POLICY: '1' } : env, { cleanup: true, stderr: chunk => {
          owner.verify();
          appendFileSync(cleanStatus, chunk);
          process.stderr.write(chunk);
        } });
        packageId = await packageIdentity(resolve(packageRoot + '/latest'));
        const failures = await require('./refresh-output-paths').urlFailurePath(resolve(packageRoot));
        owner.protectOutput(failures, file(failures));
        await fs.appendFile(cleanStatus, '- URL failures: ' + failures + '\n- Package validation: ' +
          resolve(reports + '/test-gsheet-package-results.md') + '\n');
        const historyLease = 'data/jobs/history/jobs-history.duckdb.history-lock';
        const manifests = [packageId, 'latest'].map(name => 'data/jobs/trends/' + name + '/trend-manifest.json');
        await child('trend', 'report-job-trends.js', [historyLease, ...manifests], {
          subpaths: ['data/jobs/trends/' + packageId, 'data/jobs/trends/latest'], offline: true,
          async sharedEvidence() {
            const dated = treeInventory(path.dirname(resolve(manifests[0])), root);
            const latest = treeInventory(path.dirname(resolve(manifests[1])), root);
            const hashes = tree => Object.fromEntries(Object.entries(tree).filter(([name]) => name)
              .map(([name, value]) => [name, value.sha256]));
            assert.deepEqual(hashes(dated), hashes(latest), 'Trend output copies differ');
            const manifest = json(resolve(manifests[0]));
            assert.equal(manifest.CurrentSnapshot, packageId);
            for (const label of ['Current', 'Previous']) {
              const id = manifest[label + 'Snapshot'];
              const target = resolve(packageRoot + '/' + id);
              assert.match(id, /^\d{8}-\d{4}$/);
              assert.equal(manifest[label + 'SnapshotPath'], target);
              assert.equal(await packageIdentity(target), id);
            }
            assert.ok(manifest.PreviousSnapshot < packageId, 'Trend snapshot pair is out of order');
            for (const [tree, inventory] of [[path.dirname(resolve(manifests[0])), dated],
              [path.dirname(resolve(manifests[1])), latest]]) {
              for (const [name, identity] of Object.entries(inventory)) {
                if (name) {
                  const { type, ...descriptor } = identity;
                  owner.protectOutput(path.join(tree, name), descriptor);
                }
              }
            }
            return { dated, latest };
          }
        });
        await child('category', 'report-unknown-title-categories.js',
          ['.json', '.csv', '.md'].map(ext => reports + '/unknown-title-category-analysis' + ext), { offline: true });
        await fs.appendFile(cleanStatus, 'Completed: ' + utc() + '\n');
        await child('package-review', 'review-package-evidence.js',
          ['.json', '.csv', '.md'].map(ext => reports + '/package-evidence-review' + ext), { offline: true });
        await note('  - Cleaned timestamped package: ' + path.dirname(failures) + '\n  - URL failures: ' + failures);
      }),
      named('regional', 'Step 6: generating remote daily reports', async () => {
        for (const region of ['us', 'international', 'all']) await remote(region);
      }),
      named('regression', 'Step 7: running validation tests', async () => {
        const result = await runRegression(owner, env);
        verifyRegression = result.verify;
        return result.code;
      }),
      named('validate', 'Step 7: validating refresh outputs', async () => {
        verifyRegression();
        const output = path.join(owner.evidence, 'refresh-output-validation.json');
        const source = resolve('src/scripts/validate-refresh-output.js');
        const result = await owner.leaf({
          scope: 'final-validator', command: process.execPath, args: [source, '--output', output],
          register: true, sources: [source], expectedOutputs: [output], timeout: 30000,
          policy: { offline: true, literals: [output] }, env: { ...env, PJF_TIMINGS_OFF: '1' },
          accept: exit => ({ output: file(output), code: exit.code })
        });
        verifyRegression();
        const verified = json(output);
        if (!Array.isArray(verified.Failures) || !verified.Failures.every(message => typeof message === 'string') ||
            !Number.isFinite(Date.parse(verified.GeneratedAt)) || (verified.Failures.length ?
              verified.Status !== 'FAIL' || result.exit.code !== 1 :
              verified.Status !== 'PASS' || result.exit.code !== 0 || verified.PackageRun !== packageId)) {
          throw Error('Refresh output validation returned inconsistent evidence');
        }
        const installed = resolve(reports + '/refresh-output-validation.json');
        await installReport(owner, output, result.outputs.output, installed);
        const verifySuites = verifyRegression;
        verifyRegression = () => {
          verifySuites();
          owner.verifyWorker(result.evidence);
          assert.deepEqual(file(output), result.outputs.output);
          owner.verifyOutput(installed);
        };
        require('./cooperative-claim').syncDirectory(path.dirname(output));
        owner.retain(output, result.outputs.output);
        return result.exit.code;
      }),
      named('dashboard-sync', 'Package: finalizing the dashboard before history', async () => {
        verifyRegression();
        await runDashboard(owner, { sync: true, env });
        await checkPaths();
      }),
      named('history', 'History: updating and verifying the PJF-Backup backup', async () => {
        Object.assign(process.env, { FEED_RUN_ID: runId, FEED_REFRESH_TOKEN: token });
        try {
          verifyRegression();
          await require('../scripts/daily-history-backup').runHistoryStage({ owner });
          verifyRegression();
        }
        finally { delete process.env.FEED_RUN_ID; delete process.env.FEED_REFRESH_TOKEN; }
      }),
      named('finalize', 'Step 8: refreshing status dashboard', async () => {
        finishFeed('COMPLETE', 0);
        report.Performance = perf.collect('refresh', runId, refreshTime);
        await writeReport();
        if (report.Performance) await fs.appendFile(status, perf.markdown(report.Performance));
        await runDashboard(owner, { env });
        await checkPaths();
      })
    ];
    try {
      const code = await runShellController(owner, expected, stages, { PATH: '/usr/bin:/bin' });
      if (code !== 0) {
        finishFeed('FAILED', code);
        await writeReport();
        await note('Failed: ' + currentStep + ' (exit ' + code + ')');
        await runDashboard(owner, { env });
      } else await note('Feed work completed at ' + utc());
      await note('Check ownership release separately. The receipt must match operation ' + owner.runId +
        ' and the release barrier must be absent. Receipt file ' + report.OwnershipRelease.Receipt);
      const terminal = path.join(owner.evidence, 'refresh-complete.json');
      const terminalOutputs = Object.fromEntries([runRecord, latest, status].map(target => [target, file(target)]));
      owner.retain(terminal, record(terminal, { runId, outputs: terminalOutputs }));
      for (const [target, identity] of Object.entries(terminalOutputs)) owner.protectOutput(target, identity);
      await owner.verifyOutputs();
      if (!code && (daily || site.isPrivate(root))) {
        const ready = path.join(owner.evidence, 'selection-ready.json');
        const proof = () => require('./release-evidence').qualification(root, owner.runId, packageId, runId);
        const closed = proof();
        owner.retain(ready, record(ready, closed));
        owner.beforeRelease('verified package inputs', () => assert.deepEqual(proof(), closed));
      }
      lock.release();
      return code;
    } catch (error) {
      const unresolved = owner.fail(error);
      try {
        report = { ...report, Status: 'RECOVERY_REQUIRED', ExitCode: unresolved.exitCode || 1,
          LastStep: currentStep, Error: unresolved.message, CompletedAt: new Date().toISOString() };
        await writeReport();
      } catch (recordError) { console.error('Could not record refresh recovery:', recordError.message); }
      throw unresolved;
    }
  });
  if (refused) throw refused;
  return result;
}

module.exports = { runOrdinary };
