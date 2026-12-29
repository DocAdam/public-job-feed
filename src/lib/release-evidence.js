'use strict';
// Adapted from the corrected offline selector publish2.cjs (38a71c03…).
// Use verifier code from this installation, never code from a proposed root.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { file, directory, inventory, json } = require('./fixture-trend-contract');
const { packageIdentity, packageHash } = require('./package-status');
const { manifestCsv } = require('./package-manifest'),
  { parseCsvRecords } = require('./csv');
const { hash } = require('./feed-release-evidence');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const releaseTrees = Object.freeze([
  'data/config',
  'src/config',
  'data/jobs/gsheet-package',
  'data/jobs/public',
  'data/jobs/consumers',
  'data/jobs/trends',
]);

// The owner and the daily reader must agree on the files covered by a release.
function releaseFiles(root, op, run) {
  const ledger = root + '/operation-' + op + '/';
  const reports = root + '/data/jobs/reports/';
  const selection = [
    fs.existsSync(ledger + 'daily-plan.json') ? ledger + 'daily-plan.json' : root + '/selection-plan.json',
    ledger + 'refresh-complete.json',
    ledger + 'history-backup-closure.json',
    ledger + 'regression/entry-28/accepted.json',
    reports + 'test-all-results.json',
    reports + 'daily-history-backup.json',
    reports + 'daily-history-backup.md',
    reports + 'refresh-output-validation.json',
    reports + 'release-run-summary.json',
  ];
  const terminal = [
    reports + 'refresh-run.json',
    reports + 'refresh-runs/' + run + '.json',
    reports + 'refresh-job-feed-status.md',
  ];
  return { selection, terminal, health: reports + 'curated-submissions-health.json' };
}

// Retain the owner's pre-release identities, including unversioned reader dependencies.
// History and backup have separate outcomes. This proof confers no handoff permission.
function qualification(root, op, id, run) {
  const jobs = root + '/data/jobs/',
    reports = jobs + 'reports/',
    ledger = root + '/operation-' + op + '/';
  const roster = require('./fixture-suite-policy').verifiedRoster(json(root + '/package.json'));
  const summary = json(reports + 'test-all-results.json');
  assert.deepEqual([summary.RunId, summary.PackageRun, summary.Status], [run, id, 'PASS']);
  assert.equal(roster.length, 50);
  assert.deepEqual(
    summary.Tests.map((t) => [t.Name, t.ExitCode, t.Signal]),
    roster.map((s) => [s.name, 0, null]),
  );
  const history = json(ledger + 'history-backup-closure.json'),
    daily = json(reports + 'daily-history-backup.json');
  assert.deepEqual(history.status, file(reports + 'daily-history-backup.json'));
  assert.deepEqual(history.report, file(reports + 'daily-history-backup.md'));
  assert.deepEqual(
    [history.runId, daily.RunId, history.history, history.backup],
    [run, run, daily.History, daily.Backup],
  );
  assert.deepEqual([daily.History, daily.LatestSnapshot], ['PASS', id]);
  assert(['PASS', 'UNCHANGED', 'SKIPPED', 'FAILED'].includes(daily.Backup));
  const trees = {};
  for (const part of releaseTrees) {
    const target = path.join(root, part);
    directory(target);
    const entries = inventory(target, root);
    for (const [name, entry] of Object.entries(entries)) {
      if (entry.type === 'file')
        assert.equal(fs.lstatSync(path.join(target, name)).nlink, 1, 'Shared generation file: ' + name);
    }
    trees[part] = hash(JSON.stringify(entries));
  }
  const outputs = {};
  const { selection, health } = releaseFiles(root, op, run);
  for (const p of selection) outputs[p] = file(p);
  outputs[health] = fs.lstatSync(health, { throwIfNoEntry: false }) ? file(health) : null;
  if (outputs[health]) assert.equal(fs.lstatSync(health).nlink, 1, 'Shared review input');
  const simulated = Boolean(
    summary.Simulation || summary.Tests.some((t) => t.Simulation) || history.Simulation || daily.Simulation,
  );
  if (simulated)
    assert(summary.Simulation && daily.Simulation && history.Simulation, 'Mixed simulated and ordinary gates');
  return { root, op, id, run, trees, outputs, simulated };
}

async function verify(root, name, id) {
  assert.match(id, /^\d{8}-\d{4}$/);
  const jobs = root + '/data/jobs/',
    reports = jobs + 'reports/';
  const run = json(reports + 'refresh-run.json'),
    op = run.OwnershipRelease.OperationId,
    ledger = root + '/operation-' + op + '/';
  assert.match(op, uuid);
  directory(root);
  directory(ledger.slice(0, -1));
  assert.deepEqual(
    [run.ProjectRoot, run.Status, run.FeedOutcome, run.ExitCode],
    [root, 'FEED_COMPLETE', 'COMPLETE', 0],
  );
  const absent = (p) => assert.equal(fs.lstatSync(p, { throwIfNoEntry: false }), undefined, p);
  [
    root + '/operation.lock',
    root + '/operation.release',
    jobs + 'state/feed-refresh.lock',
    jobs + 'history/jobs-history.duckdb.history-lock',
    ledger + 'recovery.json',
    ledger + 'release-failed.json',
  ].forEach(absent);
  for (const n of ['released.json', 'release-intent.json', 'refresh-complete.json', 'selection-ready.json'])
    file(ledger + n);
  const receipt = json(ledger + 'released.json'),
    intent = json(ledger + 'release-intent.json');
  assert.equal(run.OwnershipRelease.Receipt, ledger + 'released.json');
  assert.equal(run.OwnershipRelease.Barrier, root + '/operation.release');
  assert.equal(receipt.requiresAbsentBarrier, true);
  assert.equal(run.OwnershipRelease.RequiresAbsentBarrier, true);
  assert.equal(receipt.runId, op);
  assert.equal(intent.runId, op);
  assert.equal(intent.ownerPid, receipt.ownerPid);
  assert.deepEqual(receipt.intent, file(ledger + 'release-intent.json'));
  const terminal = json(ledger + 'refresh-complete.json');
  assert.equal(terminal.runId, run.RunId);
  assert.match(run.RunId, uuid);
  const { terminal: expected } = releaseFiles(root, op, run.RunId);
  assert.deepEqual(Object.keys(terminal.outputs).sort(), expected.sort());
  for (const [p, v] of Object.entries(terminal.outputs)) assert.deepEqual(file(p), v);
  assert.deepEqual(json(reports + 'refresh-runs/' + run.RunId + '.json'), run);
  assert.equal(receipt.kind, 'refresh');
  assert.equal(intent.kind, 'refresh');
  assert.equal(intent.completed > 0, true);
  assert.deepEqual(intent.selection, file(ledger + 'selection-ready.json'));
  const { recordedUTC, ...outputs } = await verifyOutputs(root, name, id, run, receipt.ownerPid);
  const ready = qualification(root, op, id, run.RunId);
  assert.deepEqual(json(ledger + 'selection-ready.json'), ready, 'candidate differs from verified closure');
  return {
    name,
    id,
    root,
    op,
    run: run.RunId,
    recordedUTC,
    simulated: ready.simulated,
    ready: hash(JSON.stringify(ready)),
    receipt: file(ledger + 'released.json'),
    ...outputs,
  };
}

function acceptedOutputs(root, op, ownerPid, scope, identify = file) {
  const ledger = root + '/operation-' + op + '/';
  return fs
    .readdirSync(ledger)
    .filter((p) => p.startsWith(scope + '-') && p.length === scope.length + 37)
    .map((p) => {
      const work = ledger + p + '/',
        a = json(work + 'accepted.json'),
        c = json(work + 'closed.json'),
        g = json(work + 'grant.json');
      assert.equal(g.runId, op);
      assert.equal(g.cwd, root);
      assert.equal(g.scope, scope);
      assert.equal(c.scope, scope);
      assert.equal(p, scope + '-' + g.invocation);
      assert.deepEqual(c.grant, a.grant);
      assert.deepEqual(c.started, identify(work + 'started.json'));
      assert.equal(g.invocation, a.invocation);
      assert.equal(c.invocation, g.invocation);
      assert.equal(g.ownerPid, ownerPid);
      assert.equal(c.code, 0);
      assert.equal(c.signal, null);
      assert.deepEqual(a.grant, identify(work + 'grant.json'));
      assert.deepEqual(a.closed, identify(work + 'closed.json'));
      assert.deepEqual(Object.keys(c.logs).sort(), ['stderr', 'stdout']);
      for (const [n, r] of Object.entries(c.logs)) assert.deepEqual(identify(work + n + '.log'), r);
      return a.outputs;
    });
}

// Output verification alone confers no release receipt or selection authority.
async function verifyOutputs(root, name, id, run, ownerPid, interrupted = false) {
  const jobs = root + '/data/jobs/', reports = jobs + 'reports/', pk = jobs + 'gsheet-package/';
  const op = run.OwnershipRelease.OperationId, ledger = root + '/operation-' + op + '/';
  const maintained = interrupted && require('./daily/maintenance-successor').matches(root, run.RunId);
  const { verifyMaintainedRelease, verifyRelease } = require('./feed-release-evidence');
  const release = await (maintained ? verifyMaintainedRelease : verifyRelease)(jobs, run.RunId);
  const validation = json(reports + 'refresh-output-validation.json');
  assert.deepEqual(validation, json(ledger + 'refresh-output-validation.json'));
  assert.deepEqual([validation.Status, validation.PackageRun, validation.Failures], ['PASS', id, []]);
  const accepted = scope => acceptedOutputs(root, op, ownerPid, scope);
  const checks = accepted('package-validator');
  assert.equal(checks.length, 3);
  for (const v of checks)
    assert(
      v.report.PackageRun === id && ['PASS', 'WARN'].includes(v.report.Status) && !v.report.Failures.length,
    );
  const syncWrites = accepted('dashboard-sync');
  assert.equal(syncWrites.length, 1);
  const written = syncWrites[0];
  await require('./refresh-output-paths').checkReportedOutputs(root);
  const latest = pk + 'latest',
    dated = pk + id;
  const one = (scope) => {
    const v = accepted(scope);
    assert.equal(v.length, 1);
    return v[0];
  };
  const stable = (v) => {
    assert(Object.keys(v).length);
    for (const [p, identity] of Object.entries(v)) {
      const f = path.resolve(root, p);
      assert(f.startsWith(jobs) && fs.realpathSync(f) === f);
      assert.deepEqual(file(f), identity, 'retained output changed ' + f);
    }
  };
  const clean = one('package-cleanup');
  for (const d of [dated, latest])
    for (const n of ['01_good_documentation_jobs.csv', '03_top_matches_full.csv']) {
      const f = d + '/' + n;
      assert.deepEqual(file(f), clean[f], 'retained package changed ' + f);
    }
  for (const scope of [
    'job-finder',
    'category',
    'package-review',
    'us-remote',
    'international-remote',
    'all-remote',
  ])
    stable(one(scope));
  // The history stage runs after dashboard sync and before finalization.
  if (interrupted) {
    assert.deepEqual(accepted('dashboard'), []);
    stable(written);
  } else stable(one('dashboard'));
  const final = one('final-validator');
  assert.equal(final.code, 0);
  assert.deepEqual(file(ledger + 'refresh-output-validation.json'), final.output);
  const pub = one('public-release');
  assert.deepEqual(file(reports + 'release-run-summary.json'), pub.receipt);
  assert.deepEqual(release.Outputs, pub.outputs);
  const trend = one('trend');
  stable(trend.outputs);
  for (const [key, name] of [
    ['dated', id],
    ['latest', 'latest'],
  ])
    assert.deepEqual(inventory(jobs + 'trends/' + name, root), trend.evidence[key]);
  const latestTest = checks.filter((v) => path.basename(v.report.PackageDir) === 'latest');
  assert.equal(latestTest.length, 1);
  assert.deepEqual(
    checks.map((v) => v.report.PackageDir).sort(),
    [id, id, 'latest'].map((n) => pk + '.candidate-' + run.RunId + '/' + n).sort(),
  );
  // Entry 28 replaces the cleanup validator's temporary reports.
  const suite = ledger + 'regression/entry-28/',
    grant = json(suite + 'grant.json'),
    result = json(suite + 'accepted.json');
  const policy = require('./fixture-suite-policy');
  assert.deepEqual(
    [grant.position, grant.name, grant.input, grant.ownerPid, grant.environment.FEED_RUN_ID, grant.reports],
    [28, 'jobs:test-gsheet-package', root, ownerPid, run.RunId, suite + 'reports'],
  );
  assert.deepEqual(grant.policy, policy.suitePolicy(28, grant.name));
  assert.deepEqual(
    [result.grant, result.position, result.invocation],
    [file(suite + 'grant.json'), 28, grant.invocation],
  );
  assert.deepEqual(result.reports, policy.reportOutputs(grant, id));
  assert.equal(result.workers.length, 1);
  const worker = result.workers[0],
    work = worker.ledger + '/';
  assert.equal(path.dirname(worker.ledger), ledger.slice(0, -1));
  const acceptedReport = json(work + 'accepted.json'),
    closed = json(work + 'closed.json'),
    admission = json(work + 'grant.json');
  assert.equal(worker.ledger, ledger + 'suite-report-' + admission.invocation);
  assert.deepEqual(
    [closed.invocation, acceptedReport.invocation, closed.grant, closed.started],
    [admission.invocation, admission.invocation, acceptedReport.grant, file(work + 'started.json')],
  );
  for (const stream of ['stdout', 'stderr'])
    assert.deepEqual(file(work + stream + '.log'), closed.logs[stream]);
  assert.deepEqual(
    [admission.runId, admission.scope, admission.ownerPid, closed.code, closed.signal],
    [op, 'suite-report', ownerPid, 0, null],
  );
  assert.deepEqual(
    [worker.accepted, worker.closed, acceptedReport.closed, acceptedReport.grant],
    [
      file(work + 'accepted.json'),
      file(work + 'closed.json'),
      file(work + 'closed.json'),
      file(work + 'grant.json'),
    ],
  );
  for (const ext of ['json', 'md']) {
    const name = 'test-gsheet-package-results.' + ext,
      source = grant.reports + '/' + name;
    assert.deepEqual(file(source), acceptedReport.outputs[source]);
    assert.deepEqual(file(reports + name), result.installed[reports + name]);
    assert.equal(file(reports + name).sha256, file(source).sha256);
  }

  assert.equal(await packageHash(latest), await packageHash(dated));
  const checksums = {};
  for (const d of [dated, latest]) {
    assert.equal(await packageIdentity(d, { packageRoot: pk }), id);
    const m = json(d + '/gsheet-package-manifest.json'),
      csv = fs.readFileSync(d + '/gsheet-package-manifest.csv', 'utf8');
    assert.equal(manifestCsv(m, parseCsvRecords(csv).headers), csv);
    assert.equal(new Set(m.map((row) => row.FileName)).size, m.length);
    for (const row of m) {
      assert.equal(path.basename(row.FileName), row.FileName);
      const full = row.FileName === '06_full_firehose.csv';
      assert.equal(row.OutputPath, (full ? latest : dated) + '/' + row.FileName);
      if (full) assert.equal(row.SourcePath, jobs + 'public/public-job-feed-latest.csv');
    }
    for (const n of [
      '01_good_documentation_jobs.csv',
      '03_top_matches_full.csv',
      'PROJECT_STATUS_DASHBOARD.md',
      ...(d === latest ? ['06_full_firehose.csv'] : []),
    ])
      assert.equal(m.find((v) => v.FileName === n)?.Exists, true);
    for (const v of m) if (v.Exists) assert.equal(fs.statSync(d + '/' + v.FileName).size, v.SizeBytes);
    for (const n of [
      'PROJECT_STATUS_DASHBOARD.md',
      'gsheet-package-manifest.json',
      'gsheet-package-manifest.csv',
    ])
      assert.deepEqual(file(d + '/' + n), written[d + '/' + n]);
    assert(fs.readFileSync(d + '/PROJECT_STATUS_DASHBOARD.md', 'utf8').includes('Package run: ' + id + '\n'));
    checksums[path.basename(d)] = hash(JSON.stringify(inventory(d, root)));
  }
  for (const n of ['01_good_documentation_jobs.csv', '03_top_matches_full.csv', 'PROJECT_STATUS_DASHBOARD.md'])
    assert.equal(file(latest + '/' + n).sha256, file(dated + '/' + n).sha256);
  const fire = inventory(latest, root)['06_full_firehose.csv'];
  assert.equal(fire.type, 'symlink');
  assert.equal(fire.targetSHA256, release.Outputs['public-job-feed-latest.csv']);
  assert(!fs.lstatSync(dated + '/06_full_firehose.csv', { throwIfNoEntry: false }));
  const consumer = json(jobs + 'consumers/job-finder/latest.json'),
    feed = json(jobs + 'public/public-job-feed-latest-summary.json');
  const saved = {
    packageRun: id,
    packageTime: (await require('./package-time').readPackageTimestamp(latest)).toISOString(),
    consumer,
    feed,
    us: json(reports + 'us-remote-daily-report.json'),
    international: json(reports + 'international-remote-daily-report.json'),
    combined: fs.readFileSync(reports + 'all-remote-daily-report.md', 'utf8'),
    trends: json(jobs + 'trends/latest/trend-manifest.json'),
  };
  assert.deepEqual(require('../scripts/validate-refresh-output').validateOutputs(saved), []);
  assert.equal(json(reports + 'package-evidence-review.json').PackageRun, id);
  for (const n of ['public', 'consumers', 'reports', 'trends', 'gsheet-package'])
    checksums[n] = hash(JSON.stringify(inventory(jobs + n, root)));
  const title = name === 'persistent' && fs.existsSync(ledger + 'daily-plan.json')
    ? require('./daily/readers').titles(root) : root + '/data/config/job-titles.md';
  assert.equal(consumer.source.inputPath, jobs + 'public/public-job-feed-latest.json');
  assert.equal(consumer.source.titlePolicyPath, title);
  assert.equal(consumer.source.titlePolicySha256, file(title).sha256);
  assert.equal(saved.packageTime, (await require('./package-time').readPackageTimestamp(dated)).toISOString());
  return { ...(maintained ? { maintained } : {}), recordedUTC: saved.packageTime, checksums, upload: await packageHash(latest), fire: fire.targetSHA256 };
}

module.exports = { releaseTrees, releaseFiles, acceptedOutputs, qualification, verify, verifyOutputs, uuid };
