'use strict';
// Backup continuation only. The controller supplies independently pinned evidence
// and takes exclusive ownership before invoking this function. No import or retention.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { hasHistoryOwner, assertHistoryOwner } = require('./cooperative-history-exec');
const { fileHash } = require('./job-history-bounded-storage');
const { regular } = require('./job-history-access');
const { codeManifest } = require('./job-history-migration');
const runtime = require('./job-history-runtime');
const checks = require('./history-recovery-checks');
const backup = require('./daily-history-backup');
const retention = require('./history-backup-retention');
const files = require('./history-backup-files');
const { link } = require('./daily/evidence');

const { uuid } = require('./release-evidence');
const hash = async name => fileHash(await regular(name));

function bind(input, backupId) {
  const e = structuredClone(input);
  assert.deepEqual(Object.keys(e).sort(), ['database', 'generation', 'journal', 'manifest', 'plan', 'runId', 'state', 'status']);
  const p = checks.planFor(e.plan);
  for (const key of ['journal', 'manifest', 'database', 'state']) {
    assert.match(e[key], /^[a-f0-9]{64}$/);
    assert.notEqual(e[key], p[key], 'Still at previous ' + key);
  }
  const ids = [e.runId, backupId, p.generation, e.generation];
  for (const value of ids) assert.match(value, uuid);
  assert.equal(new Set(ids).size, ids.length);
  const s = e.status;
  assert.deepEqual([s.RunId, s.History, s.Imported, s.LatestSnapshot], [e.runId, 'PASS', 1, p.snapshot]);
  assert.deepEqual(Object.keys(s).sort(), ['Backup', 'GeneratedAt', 'History', 'Imported', 'LastVerified',
    'LatestSnapshot', 'RunId', 'SkippedPackages', 'Warnings']);
  assert(['SKIPPED', 'FAILED'].includes(s.Backup));
  assert(Array.isArray(s.Warnings) && s.Warnings.length === 1 && typeof s.Warnings[0] === 'string' && s.Warnings[0].length);
  if (s.Backup === 'SKIPPED') assert.equal(s.Warnings[0], 'PJF-Backup is not connected. No backup or retention ran.');
  assert(Date.parse(s.GeneratedAt) <= Date.now());
  assert.deepEqual([s.LastVerified.generation, s.LastVerified.databaseHash], [p.generation, p.database]);
  assert(['PASS', 'UNCHANGED'].includes(s.LastVerified.status));
  assert(Date.parse(s.LastVerified.verifiedAt) <= Date.parse(s.GeneratedAt));
  assert(!p.before.operations.includes(e.generation));
  const before = { ...p.before, journalHash: e.journal, operations: [...p.before.operations, e.generation].sort() };
  return { e, p, before };
}

async function driveFor(options, dependencies) {
  const { project, database, stateFile, source, mount = backup.DRIVE } = options;
  assert.equal(project, path.resolve(__dirname, '../..'));
  if (mount === backup.DRIVE) {
    assert(hasHistoryOwner(), 'Missing registered history owner');
    assert.deepEqual(Object.keys(dependencies), []);
    assert.equal(database, path.join(project, 'data/jobs/history/jobs-history.duckdb'));
    assert.equal(stateFile, path.join(project, 'data/jobs/history/daily-backup-state.json'));
    assert.equal(source, path.join(project, 'data/jobs/gsheet-package'));
    return () => backup.probeDrive(project, backup.DRIVE);
  }
  // A simulated drive is restricted to an independent scratch database and sources.
  const scratch = await fs.realpath(os.tmpdir());
  assert.notEqual(scratch, path.parse(scratch).root);
  for (const name of [database, source, stateFile, mount]) {
    assert.equal(await fs.realpath(name), name);
    assert(name.startsWith(scratch + path.sep));
    assert(!name.startsWith(path.join(project, 'data') + path.sep));
    assert(name !== backup.DRIVE && !name.startsWith(backup.DRIVE + path.sep));
  }
  assert.deepEqual(Object.keys(dependencies), ['probeDrive']);
  return dependencies.probeDrive;
}

async function recoverBackup(input, expected, dependencies = {}) {
  const options = { ...input };
  const { database, stateFile, source, project, runId, mount = backup.DRIVE } = options;
  const { e, p, before } = bind(expected, runId);
  const probe = await driveFor(options, dependencies);
  const directory = path.join(mount, 'Public Job Feed Archives/daily-history-v1');
  const opDir = path.join(database + '.operations', e.generation);
  const priorManifest = path.join(database + '.operations', p.generation, 'manifest.json');
  const unchanged = async inventory => {
    assertHistoryOwner();
    const volume = await probe();
    assert(volume, 'Backup drive disconnected');
    assert(await files.managedRoot(directory), 'Missing archive owner');
    assert.equal(await hash(stateFile), e.state, 'Backup state changed');
    assert.deepEqual(await backup.historyFiles(options), inventory, 'Unresolved history or archive changes');
    return volume;
  };
  await checks.capacity(p, await unchanged(before));
  const original = await retention.loadState(stateFile);
  assert.deepEqual(original.lastVerified, e.status.LastVerified);
  assert.equal(path.dirname(original.lastVerified.folder), directory);
  assert(before.archives.includes(path.basename(original.lastVerified.folder)));
  const previousState = { ...original, operations: original.operations.slice(0, -1) };
  const previousBytes = JSON.stringify(previousState, null, 2) + '\n';
  assert.equal(crypto.createHash('sha256').update(previousBytes).digest('hex'), p.state,
    'Prior backup state did not advance by exactly one registration');

  const auditCurrent = async () => {
    await unchanged(before);
    const j = await checks.priorFiles(e, database, project);
    assert.deepEqual([j.version, j.database, j.root, j.kind, j.state, j.id, j.oldHash, j.newHash],
      [1, database, source, 'update', 'accepted', e.generation, p.database, e.database]);
    assert.deepEqual(original.operations.at(-1), { id: j.id, oldHash: j.oldHash, newHash: j.newHash,
      manifestHash: e.manifest, createdAt: j.created_at, state: 'owned' });
    assert.equal(await hash(priorManifest), p.manifest);
    const prior = JSON.parse(await fs.readFile(priorManifest, 'utf8'));
    assert.equal(files.digest(prior), p.journal);
    assert.deepEqual([prior.id, prior.newHash, prior.state, prior.database, prior.root],
      [p.generation, p.database, 'accepted', database, source]);
    assert.equal(await hash(path.join(opDir, 'before.duckdb')), p.database);
    for (const key of ['readme','validation','report']) {
      assert.equal(j.companions[key].oldHash, prior.companions[key].newHash);
      assert.equal(await hash(path.join(opDir, 'before-' + key)), j.companions[key].oldHash);
    }
    assert.deepEqual(j.code, await codeManifest());
    assert.deepEqual(j.runtime, { node: process.version, duckdb: require('@duckdb/node-api/package.json').version });
    assert(Date.parse(j.created_at) <= Date.parse(e.status.GeneratedAt));
    assert.equal(prior.sources.ids.at(-1), original.lastVerified.snapshot);
    assert.deepEqual(j.sources.ids, [...prior.sources.ids, p.snapshot]);
    assert.deepEqual(j.sources.allIds, [...prior.sources.allIds, p.snapshot]);
    assert.deepEqual(j.sources.skipped, prior.sources.skipped);
    for (const [key,h] of Object.entries(prior.sources.files)) assert.equal(j.sources.files[key], h);
    const { root, ...stable } = j.sources;
    assert.equal(root, source);
    assert.equal(files.digest(stable), p.sources);
    assert.equal(stable.files[p.snapshot + '/01_good_documentation_jobs.csv'], p.upload);
    await runtime.verifyManifest(j.sources);
    const checked = await runtime.inspect(database, source);
    checks.candidate(p, checked.result);
    assert.deepEqual(e.status.SkippedPackages, checked.result.skipped_packages);
    return checked;
  };
  let finalInventory;
  const status = await backup.backupOnly(options, {
    probeDrive: probe,
    inspect: auditCurrent,
    async createBackup(args) {
      assert.equal(args.directory, directory);
      await unchanged(before);
      const result = await backup.createBackup(args);
      assert.deepEqual([result.status, result.generation, result.databaseHash, result.snapshot],
        ['PASS', e.generation, e.database, p.snapshot], 'Expected a new verified backup');
      assert.equal(path.dirname(result.folder), directory);
      const added = path.basename(result.folder);
      assert(retention.NAME.test(added) && !before.archives.includes(added));
      finalInventory = { ...before, archives: [...before.archives, added].sort() };
      await unchanged(finalInventory);
      return result;
    }
  });
  assert.deepEqual([status.History, status.Imported, status.Backup, status.Warnings],
    ['PASS', 0, 'PASS', []], 'Backup interrupted. Reconcile before retry.');
  link({ id: p.snapshot, generation: e.generation, database: e.database }, e.status, status);
  assertHistoryOwner();
  assert(await probe(), 'Drive unavailable after backup');
  const proof = await backup.verifyHistoryWrites(options, before, status);
  assert.deepEqual(proof.after, finalInventory);
  assert.deepEqual([proof.generation.id, proof.generation.manifestHash, proof.archive.databaseHash,
    proof.archive.fullRestore, proof.archive.reportMatches], [e.generation, e.manifest, e.database, true, true]);
  assert.deepEqual(await retention.loadState(stateFile), { ...original, lastVerified: status.LastVerified });
  assert.deepEqual(await codeManifest(), JSON.parse(await fs.readFile(await regular(path.join(opDir, 'manifest.json')), 'utf8')).code);
  assertHistoryOwner();
  return { status, proof };
}
module.exports = { recoverBackup };
