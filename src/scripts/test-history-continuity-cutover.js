const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { COPYFILE_FICLONE } = require('node:fs').constants;
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const { DuckDBInstance } = require('@duckdb/node-api');
const { FORMAT, digest, cutoverIdentity, applyContinuity, rollbackContinuity, planContinuityBackup } = require('../lib/job-history-continuity-cutover');
const { withLease, exists } = require('../lib/job-history-access');
const { withRefreshLock, fileFor } = require('../lib/feed-refresh-lock');
const { companions, prepareMigration, recoverHistory } = require('../lib/job-history-migration');
const { backupOnly } = require('../lib/daily-history-backup');
const { createContinuityState, MAP_COLUMNS, continuityMode } = require('../lib/job-history-continuity-state');
const { installLifecycleViews } = require('../lib/job-history-lifecycle');
const { installPostingLifecycle } = require('../lib/job-history-sql-compatibility');
const { runHistory, openRead, inspect, manifest } = require('../lib/job-history-runtime');
const { fileHash, q } = require('../lib/job-history-bounded-storage');
const { query } = require('../lib/jobs-history');
const { fixture, job, exported } = require('./test-job-history-lifecycle');

const repo = path.resolve(__dirname, '../..');
const load = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const save = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const clone = (from, to) => fs.copyFile(from, to, COPYFILE_FICLONE);
const copyTree = (from, to) => fs.cp(from, to, { recursive: true, mode: COPYFILE_FICLONE });
const settings = s => ({ mount: s.mount, probe: async () => ({ FreeSpace: 200 * 1024 ** 3 }) });
const fresh = s => ({ ...s.approval, operationId: randomUUID() });
const bucket = s => path.join(s.database + '.operations', s.approval.operationId + '.continuity');

async function base() {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'continuity-cutover-test-'));
  const project = path.join(workspace, 'project');
  const database = path.join(project, 'data/jobs/history/jobs-history.duckdb');
  const root = path.join(project, 'data/jobs/gsheet-package');
  const mount = path.join(workspace, 'volume');
  const s = { workspace, project, database, root, mount, journal: database + '.history-operation.json',
    stateFile: path.join(path.dirname(database), 'daily-backup-state.json'),
    candidate: path.join(workspace, 'candidate.duckdb'), timeline: path.join(workspace, 'timeline.json') };
  for (const dir of [path.dirname(database), root, path.join(mount, 'Public Job Feed Archives')]) await fs.mkdir(dir, { recursive: true });
  for (const dir of ['src', 'launchers', 'node_modules', 'data/config']) await copyTree(path.join(repo, dir), path.join(project, dir));
  for (const file of ['package.json', 'package-lock.json']) await clone(path.join(repo, file), path.join(project, file));
  return s;
}

async function smallCase(s) {
  const oldKey = 'https://fixture.example/jobs', nextKey = oldKey + '?gh_jid=101';
  const ids = ['20261127-1200', '20261128-1200'];
  await fixture(s.root, ids[0], [{ ...job, ATS: 'greenhouse', CatalogSlug: 'fixture', RawJobId: '101', URL: nextKey,
    CanonicalURLKey: oldKey }], [{ ...exported, 'Apply Link': nextKey }]);
  await fixture(s.root, ids[1], [{ ...job, ATS: 'greenhouse', CatalogSlug: 'fixture', RawJobId: '101', URL: nextKey,
    CanonicalURLKey: nextKey }], [{ ...exported, 'Apply Link': nextKey }]);
  await runHistory('build', { database: s.database, root: s.root, format: 'v2' });
  await clone(s.database, s.candidate);
  const original = await load(s.journal);
  await save(s.timeline, [{ evidence: 'fixture stage', from: oldKey, to: nextKey }]);
  const db = await DuckDBInstance.create(s.candidate);
  const c = await db.connect();
  try {
    await c.run(`CREATE TEMP TABLE continuity_plan AS
      SELECT o.snapshot_id,o.selected_raw_row_number source_row,o.canonical_url_key legacy_key,
        ${q(nextKey)} proposed_key,'greenhouse|fixture' ats_board,'101' posting_id,${q(nextKey)} saved_url,
        r.raw_hash accepted_source_raw_hash,${q(original.sources.files[ids[0] + '/03_top_matches_full.csv'])} accepted_source_sha256
      FROM history_v2_observations o JOIN history_v2_raw_rows r ON r.snapshot_id=o.snapshot_id
        AND r.raw_row_number=o.selected_raw_row_number AND r.file_name='03_top_matches_full.csv'
      WHERE o.snapshot_id=${q(ids[0])}`);
    await createContinuityState(c, { generation: original.id, database_sha256: original.newHash,
      source_manifest_sha256: digest(original.sources), timeline_sha256: await fileHash(s.timeline) }, 'SELECT ' + MAP_COLUMNS + ' FROM continuity_plan');
    await installLifecycleViews(c);
    await installPostingLifecycle(c);
    await c.run('CHECKPOINT');
  } finally { c.closeSync(); db.closeSync(); }
  return { changes: 1, candidateAudit: (await inspect(s.candidate, s.root)).result };
}

async function qualifiedCase(s, qualified) {
  assert.match(qualified, /^\/private\/tmp\/public-job-feed-continuity-qualification\.[A-Za-z0-9]+$/);
  const result = await load(path.join(qualified, 'qualification-summary.json'));
  assert.equal(result.Status, 'PASSED_ISOLATED_QUALIFICATION');
  const input = name => path.join(qualified, 'inputs', name);
  await clone(input('accepted.duckdb'), s.database);
  await clone(result.StagedResult.path, s.candidate);
  await clone(input('full-timeline-manifest.json'), s.timeline);
  await copyTree(input('packages'), s.root);
  assert.equal(await fileHash(s.database), result.Pins.databaseHash);
  assert.equal(await fileHash(s.candidate), result.StagedResult.sha256);
  assert.equal(await fileHash(s.timeline), result.Pins.timelineHash);
  const original = await load(input('accepted-operation.json'));
  original.database = s.database;
  original.root = s.root;
  // Preserve the historic source receipt; its root is part of its hash. The
  // command independently compares all source IDs and hashes after relocation.
  const c = companions(s.database);
  await clone(input('accepted-validation.json'), c.validation);
  await clone(input('accepted-report.md'), c.report);
  await fs.writeFile(c.readme, '# Disposable copy of the accepted history\n', { flag: 'wx' });
  original.companions.readme.newHash = await fileHash(c.readme);
  await save(s.journal, original);
  const audit = await load(path.join(qualified, 'evidence/restart-audit.json'));
  delete audit.mode;
  return { changes: result.Pins.changes, candidateAudit: audit, qualified: result };
}

async function disposableBackup(s) {
  // Real complete backup and restore audit, on a simulated drive using only
  // isolated inputs. No production mount is read.
  return backupOnly({ project: s.project, database: s.database, source: s.root, stateFile: s.stateFile,
    runId: 'disposable', mount: s.mount }, { probeDrive: settings(s).probe });
}

async function approve(s, definition) {
  const original = await load(s.journal);
  const backup = await disposableBackup(s);
  assert.equal(backup.Backup, 'PASS', JSON.stringify(backup.Warnings));
  const folder = backup.LastVerified.folder;
  s.approval = { format: FORMAT, approved: true, operationId: randomUUID(), generation: original.id,
    databaseSha256: original.newHash, operationSha256: await fileHash(s.journal),
    validationSha256: await fileHash(companions(s.database).validation), sourceManifestSha256: digest(original.sources),
    ...await cutoverIdentity(), snapshots: original.sources.ids.length, changes: definition.changes,
    candidate: { path: s.candidate, sha256: await fileHash(s.candidate), auditSha256: digest(definition.candidateAudit) },
    manifest: { path: s.timeline, sha256: await fileHash(s.timeline) },
    backup: { folder, manifestSha256: digest(await load(path.join(folder, 'manifest.json'))),
      proofSha256: await fileHash(path.join(folder, 'VERIFIED.json')) } };
  s.before = await fingerprint(s);
  return s;
}

async function fingerprint(s) {
  const files = [s.database, s.journal, ...Object.values(companions(s.database)), s.candidate, s.timeline, s.stateFile,
    path.join(s.approval.backup.folder, 'manifest.json'), path.join(s.approval.backup.folder, 'VERIFIED.json')];
  return { files: Object.fromEntries(await Promise.all(files.map(async file => [file, await fileHash(file)]))), sources: await manifest(s.root) };
}

async function interrupted(s, command, phase) {
  const name = path.join(s.workspace, 'worker-' + s.approval.operationId + '-' + phase + '.json');
  await save(name, { ...s, before: undefined, phase, command });
  await assert.rejects(run(process.execPath, [__filename, '--worker', name]), e => e.signal === 'SIGKILL');
  assert.equal(await exists(fileFor(s.project)), phase !== 'gate');
  assert.equal(await exists(s.database + '.history-lock'), !['gate', 'refresh_locked'].includes(phase));
}

async function worker(file) {
  const s = await load(file);
  assert.match(s.workspace, /\/continuity-cutover-test-[A-Za-z0-9]+$/);
  assert.equal(s.project, path.join(s.workspace, 'project'));
  const action = s.command === 'apply' ? applyContinuity : rollbackContinuity;
  await action(s.project, s.approval, { ...settings(s), at: async phase => {
    if (s.phase === phase) process.kill(process.pid, 'SIGKILL');
  } });
  throw new Error('Fault phase was not reached');
}

async function assertRestored(s) {
  assert.equal(await exists(fileFor(s.project)), false);
  assert.equal(await exists(s.database + '.history-lock'), false);
  assert.deepEqual(await fingerprint(s), s.before);
  assert.equal(await openRead(s.database, continuityMode), null);
}

async function faultMatrix(s) {
  const cutover = ['gate', 'refresh_locked', 'locked', 'intent', 'backup', 'before_prepared', 'prepared', 'renamed', 'replaced',
    'companion_readme', 'companion_validation', 'companion_report', 'accepted', 'completed'];
  for (const phase of cutover) {
    s.approval = fresh(s);
    await interrupted(s, 'apply', phase);
    if (!['gate', 'refresh_locked'].includes(phase)) await assert.rejects(recoverHistory(s.database), /continuity rollback/);
    await rollbackContinuity(s.project, s.approval);
    await assertRestored(s);
    console.log('PASS cutover interruption at', phase);
  }
  const rollback = ['rollback_marked', 'rollback_database', 'rollback_readme', 'rollback_validation', 'rollback_report', 'rollback_journal'];
  for (const phase of rollback) {
    s.approval = fresh(s);
    await applyContinuity(s.project, s.approval, settings(s));
    await interrupted(s, 'rollback', phase);
    await rollbackContinuity(s.project, s.approval);
    await assertRestored(s);
    assert.equal((await load(path.join(bucket(s), 'result.json'))).state, 'rolled_back');
    console.log('PASS rollback interruption at', phase);
  }
}

async function smallGuards(s) {
  await assert.rejects(prepareMigration({ database: s.database, candidate: s.candidate, root: s.root }), /must change between supported formats/);
  await withRefreshLock(s.project, async () => {
    await assert.rejects(applyContinuity(s.project, s.approval, settings(s)), /EEXIST/);
    assert.equal(await exists(s.database + '.history-lock'), false);
    await assert.rejects(rollbackContinuity(s.project, s.approval), /Unrelated or invalid lock/);
  });
  await withLease(s.database, async () => {
    await assert.rejects(applyContinuity(s.project, s.approval, settings(s)), /EEXIST/);
    assert.equal(await exists(fileFor(s.project)), false);
  });
  const invalid = [
    [{ generation: randomUUID() }, /journal, or database pin/],
    [{ databaseSha256: '0'.repeat(64) }, /journal, or database pin/],
    [{ sourceManifestSha256: '0'.repeat(64) }, /source manifest checksum/],
    [{ validationSha256: '0'.repeat(64) }, /validation pin/],
    [{ codeSha256: '0'.repeat(64) }, /runtime or code identity/],
    [{ runtime: { ...s.approval.runtime, arch: 'other' } }, /runtime or code identity/],
    [{ manifest: { ...s.approval.manifest, sha256: '0'.repeat(64) } }, /manifest bytes changed/],
    [{ backup: { ...s.approval.backup, proofSha256: '0'.repeat(64) } }, /backup manifest or restore proof changed/i],
    [{ candidate: { ...s.approval.candidate, sha256: '0'.repeat(64) } }, /Approved candidate changed/],
    [{ candidate: { ...s.approval.candidate, auditSha256: '0'.repeat(64) } }, /Qualified candidate audit differs/],
  ];
  for (const [change, message] of invalid) {
    await assert.rejects(applyContinuity(s.project, { ...fresh(s), ...change }, settings(s)), message);
    await assertRestored(s);
  }
  const source = path.join(s.root, Object.keys(s.before.sources.files)[0]);
  const bytes = await fs.readFile(source);
  try {
    await fs.appendFile(source, '\n');
    await assert.rejects(applyContinuity(s.project, fresh(s), settings(s)), /source files|checksum/i);
  } finally { await fs.writeFile(source, bytes); }
  await assertRestored(s);
  const readme = companions(s.database).readme, original = await fs.readFile(readme);
  try {
    await assert.rejects(applyContinuity(s.project, fresh(s), { ...settings(s), at: async phase => {
      if (phase === 'backup') await fs.appendFile(readme, '\n');
    } }), /Accepted companion changed: readme/);
  } finally { await fs.writeFile(readme, original); }
  await assertRestored(s);
  const apply = await applyContinuity(s.project, s.approval, { ...settings(s), at: async phase => {
    if (phase !== 'locked') return;
    for (const lock of [fileFor(s.project), s.database + '.history-lock']) assert.equal((await load(lock)).continuityCutover, s.approval.operationId);
    await assert.rejects(rollbackContinuity(s.project, s.approval), /gate is busy/);
  } });
  assert.equal(apply.databaseSha256, s.approval.candidate.sha256);
  const plan = await planContinuityBackup(s.project, s.approval);
  assert.deepEqual(plan, { generation: s.approval.operationId, databaseSha256: s.approval.candidate.sha256,
    recordedBackupMatches: false, command: 'npm run jobs:history-backup', backupRun: false, retentionRun: false });
  await withRefreshLock(s.project, () => assert.rejects(planContinuityBackup(s.project, s.approval), /unchanged accepted cutover/));
  const oldBackupState = await fs.readFile(s.stateFile);
  try {
    for (const status of ['PASS', 'UNCHANGED']) {
      const backup = await disposableBackup(s);
      assert.equal(backup.Backup, status, JSON.stringify(backup.Warnings));
      assert.equal((await planContinuityBackup(s.project, s.approval)).recordedBackupMatches, true);
    }
  } finally { await fs.writeFile(s.stateFile, oldBackupState); }
  await assert.rejects(applyContinuity(s.project, s.approval, settings(s)), /already started/);
  const accepted = await fs.readFile(s.journal);
  try {
    await fs.writeFile(s.journal, JSON.stringify({ ...JSON.parse(accepted), id: randomUUID() }));
    await assert.rejects(rollbackContinuity(s.project, s.approval), /not the approved interrupted cutover/);
  } finally { await fs.writeFile(s.journal, accepted); }
  await rollbackContinuity(s.project, s.approval);
  await assertRestored(s);
  console.log('PASS standard migration guard, lock order, approval pins and isolated backup plan');
}

async function qualifiedChecks(s, qualified) {
  const output = await applyContinuity(s.project, s.approval, settings(s));
  assert.equal(output.databaseSha256, qualified.StagedResult.sha256);
  const runtimeAudit = await run(process.execPath, [path.join(repo, 'src/scripts/jobs-history.js'),
    'audit', '--database', s.database, '--root', s.root]);
  const audit = JSON.parse(runtimeAudit.stdout);
  delete audit.mode;
  assert.equal(digest(audit), s.approval.candidate.auditSha256);
  const repeat = await runHistory('update', { database: s.database, root: s.root });
  assert.equal(repeat.imported, 0);
  assert.equal(await fileHash(s.database), output.databaseSha256);
  const counts = await openRead(s.database, async c => {
    const events = await query(c, 'SELECT stream,event_type,count(*)::INTEGER n FROM history_event_boundaries GROUP BY ALL ORDER BY stream,event_type');
    assert.deepEqual(events, qualified.DryRun.event_totals.pass1);
    const jobgether = await query(c, "SELECT event_type,count(*)::INTEGER n FROM history_event_boundaries WHERE snapshot_id='20261128-0758' AND previous_snapshot='20261127-1022' AND starts_with(lower(subject_key),'https://jobs.lever.co/jobgether/') AND event_type IN ('absent_from_snapshot','left_public_export') GROUP BY event_type");
    const counts = Object.fromEntries(jobgether.map(row => [row.event_type, row.n]));
    assert.deepEqual(counts, qualified.DryRun.jobgether_exclusion_events);
    const archive = (await query(c, `SELECT count(*)::INTEGER observations,count_if(included_in_good_jobs)::INTEGER good_members,
      sum(canonical_group_row_count-1)::INTEGER duplicate_excess,
      (SELECT count(*)::INTEGER FROM history_effective_good_job_rows) good_source_rows,
      (SELECT count(*)::INTEGER FROM history_effective_good_job_rows WHERE matched_canonical_url_key IS NULL) unmatched
      FROM history_effective_observations`))[0];
    assert.deepEqual(archive, qualified.DryRun.archive_counts_before_and_after);
    return { events, jobgether: counts, archive };
  });
  const plan = await planContinuityBackup(s.project, s.approval);
  assert.equal(plan.recordedBackupMatches, false);
  await rollbackContinuity(s.project, s.approval);
  await assertRestored(s);
  const report = path.join(s.workspace, 'qualified-cutover-results.json');
  await save(report, { status: 'PASS', snapshots: audit.snapshots, continuity: audit.continuity, ...counts,
    cutover: output, restartAudit: 'PASS', repeatImported: repeat.imported, repeatHashUnchanged: true, rollback: 'PASS', backupPlan: plan });
  console.log('PASS exact qualified candidate, audit, lifecycle comparison, repeat import, backup plan and rollback:', report);
}

async function main() {
  const [action, argument] = process.argv.slice(2);
  if (action === '--worker') return worker(argument);
  assert(action === undefined || action === '--qualified');
  assert.equal(Boolean(argument), action === '--qualified');
  const s = await base();
  console.log('Disposable continuity workspace:', s.workspace);
  const definition = argument ? await qualifiedCase(s, argument) : await smallCase(s);
  await approve(s, definition);
  if (argument) await qualifiedChecks(s, definition.qualified);
  else { await smallGuards(s); await faultMatrix(s); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
