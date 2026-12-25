const perf = require("./run-performance");
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const {execHistory,execHistoryAudit,auditSpillBytes,hasHistoryOwner,assertHistoryOwner}=require('./cooperative-history-exec');
const runtime = require('./job-history-runtime');
const { withLease, noWal, regular, exists, assertLease } = require('./job-history-access');
const { fileHash } = require('./job-history-bounded-storage');
const { companions, closed } = require('./job-history-migration');
const { safeDirectory, syncDirectory } = require('./batch-maintenance');
const files = require('./history-backup-files');
const retention = require('./history-backup-retention');
const { POLICY: metadataPolicy } = require('./history-backup-metadata');
const DRIVE = '/Volumes/PJF-Backup';
const DRIVE_UUID = 'UNCONFIGURED-BACKUP-DEVICE';
const backupDirectory = mount => path.join(mount, 'Public Job Feed Archives', 'daily-history-v1');

async function historyFiles(options) {
  const { database, stateFile, mount = DRIVE } = options;
  const directory = backupDirectory(mount);
  async function prefixed(folder, pattern) {
    if (!await exists(folder)) return [];
    await safeDirectory(folder);
    return (await fs.readdir(folder)).filter(name => pattern.test(name)).sort();
  }
  const journal = database + '.history-operation.json';
  const temp = await prefixed(path.dirname(database), /^(?:jobs-history\.duckdb(?:\.next-|\.history-operation\.json\.next-)|daily-backup-state\.json\.next-)/);
  const backup = await prefixed(directory, /^\.(?:pending|retired)-daily-/);
  const archives = await prefixed(directory, retention.NAME);
  const operations = await prefixed(database + '.operations', /^[a-f0-9-]{36}$/);
  const state = await retention.loadState(stateFile);
  return {
    journalHash: await exists(journal) ? await fileHash(await regular(journal)) : null,
    temp,
    backup, archives, operations,
    prepared: state.operations.filter(operation => operation.state === 'prepared').map(operation => operation.id).sort()
  };
}

async function verifyHistoryWrites(options, before, status) {
  const { database, stateFile, mount = DRIVE } = options;
  if (await exists(database + '.history-lock')) throw Error('The history lease remains held');
  await noWal(database);
  const after = await historyFiles(options);
  for (const key of ['temp', 'backup', 'prepared']) {
    if (after[key].some(name => !before[key].includes(name))) throw Error('New unfinished history or backup work: ' + key);
  }
  const proof = { history: status.History, backup: status.Backup, before, after };
  const newOperations = after.operations.filter(id => !before.operations.includes(id));
  const newArchives = after.archives.filter(name => !before.archives.includes(name));
  if (after.journalHash) {
    const j = JSON.parse(await fs.readFile(database + '.history-operation.json', 'utf8'));
    if (j.database !== database || j.version !== 1 || !['accepted', 'rolled_back'].includes(j.state) ||
        before.journalHash !== after.journalHash && j.state !== 'accepted') throw Error('History journal has no valid terminal state');
    if (j.state === 'accepted') {
      if (!/^[a-f0-9-]{36}$/.test(j.id) || !/^[a-f0-9]{64}$/.test(j.newHash)) throw Error('Invalid accepted history identity');
      const manifest = path.join(database + '.operations', j.id, 'manifest.json');
      await regular(manifest);
      if (!isDeepStrictEqual(JSON.parse(await fs.readFile(manifest, 'utf8')), j)) throw Error('Accepted operation manifest differs from its journal');
      if (await fileHash(await regular(database)) !== j.newHash) throw Error('Accepted database differs from its journal');
      const companionsVerified = {};
      for (const [name, target] of Object.entries(companions(database))) {
        const hash = await fileHash(await regular(target));
        if (hash !== j.companions?.[name]?.newHash) throw Error('Accepted history companion differs: ' + name);
        companionsVerified[name] = hash;
      }
      proof.generation = { id: j.id, databaseHash: j.newHash, manifestHash: await fileHash(manifest), companions: companionsVerified };
    } else {
      const hash = await fileHash(await regular(database));
      if (hash !== j.oldHash) throw Error('Rolled-back database differs from its journal');
      for (const [name, target] of Object.entries(companions(database))) {
        const actual = await exists(target) ? await fileHash(await regular(target)) : null;
        if (actual !== j.companions?.[name]?.oldHash) throw Error('Rolled-back companion differs: ' + name);
      }
      proof.rollback = { id: j.id, databaseHash: hash };
    }
  }
  if (newOperations.some(id => id !== proof.generation?.id)) throw Error('A new history operation has no accepted journal');
  if (status.History === 'PASS' && !proof.generation && !proof.rollback) {
    if (await runtime.detect(database) !== 'v1') throw Error('Successful history has no terminal generation');
    proof.legacyDatabaseHash = await fileHash(await regular(database));
  }
  if (['PASS', 'UNCHANGED'].includes(status.Backup)) {
    const { lastVerified } = await retention.loadState(stateFile);
    const directory = backupDirectory(mount);
    if (!proof.generation || !lastVerified || !isDeepStrictEqual(lastVerified, status.LastVerified) ||
        path.dirname(lastVerified.folder) !== directory || !retention.NAME.test(path.basename(lastVerified.folder))) {
      throw Error('Backup report and saved verification state differ');
    }
    const verified = await files.verifyBundle(lastVerified.folder);
    if (verified.generation !== proof.generation.id || verified.databaseHash !== proof.generation.databaseHash ||
        verified.generation !== lastVerified.generation || verified.databaseHash !== lastVerified.databaseHash ||
        verified.proof.verifiedAt !== lastVerified.verifiedAt || verified.latestSnapshot !== status.LatestSnapshot) {
      throw Error('Installed backup differs from the accepted generation or restore proof');
    }
    proof.archive = { folder: verified.folder, manifestHash: verified.proof.manifestHash, fullRestore: true,
      reportMatches: true, members: verified.files.length, databaseHash: verified.databaseHash,
      verificationHash: await fileHash(await regular(path.join(verified.folder, 'VERIFIED.json'))),
      manifestFileHash: await fileHash(await regular(path.join(verified.folder, 'manifest.json'))),
      stateHash: await fileHash(await regular(stateFile)) };
  }
  if (newArchives.some(name => name !== path.basename(proof.archive?.folder || '.'))) {
    throw Error('A new backup has no recorded restore verification');
  }
  return proof;
}
function validateDrive(info, mount, localDevice, driveDevice) {
  if (info.VolumeUUID !== DRIVE_UUID || info.MountPoint !== mount || info.Internal !== false ||
      !info.Writable || localDevice === driveDevice) throw new Error('PJF-Backup identity or writable external-device check failed');
}
async function probeDrive(project, mount = DRIVE) {
  assertHistoryOwner();
  if (!await exists(mount)) return null;
  await safeDirectory(mount);
  const infoArgs = ['info', '-plist', mount];
  const plistArgs = ['-convert', 'json', '-o', '-', '--', '-'];
  let info;
  if (hasHistoryOwner()) {
    const { stdout: xml } = await execHistory('history-drive-info', infoArgs);
    info = JSON.parse((await execHistory('history-drive-plist', plistArgs, { input: xml })).stdout);
  } else {
    const xml = execFileSync('/usr/sbin/diskutil', infoArgs, { maxBuffer: 1024 * 1024 });
    info = JSON.parse(execFileSync('/usr/bin/plutil', plistArgs, { input: xml, encoding: 'utf8' }));
  }
  validateDrive(info, mount, (await fs.stat(project)).dev, (await fs.stat(mount)).dev);
  return info;
}
async function inputs(project, database, source) {
  const selected = [], sourceManifest = await runtime.manifest(source);
  for (const id of sourceManifest.allIds) for (const r of await files.inventory(path.join(source, id))) {
    selected.push({ ...r, path: 'snapshots/' + id + '/' + r.path, from: path.join(source, id, r.path) });
  }
  const dispositionDirectory = require('./package-snapshot-disposition').DIRECTORY;
  const dispositionRoot = path.join(source, dispositionDirectory);
  if (await exists(dispositionRoot)) for (const r of await files.inventory(dispositionRoot)) {
    selected.push({ ...r, path: 'snapshots/' + dispositionDirectory + '/' + r.path, from: path.join(dispositionRoot, r.path) });
  }
  for (const name of ['src', 'launchers']) for (const r of await files.inventory(path.join(project, name))) {
    selected.push({ ...r, path: 'runtime/' + name + '/' + r.path, from: path.join(project, name, r.path) });
  }
  const single = { 'history/jobs-history.duckdb': database,
    'metadata/accepted-operation.json': database + '.history-operation.json',
    ...Object.fromEntries(Object.entries(companions(database, project)).map(([k, v]) => ['metadata/' + k, v])),
    'runtime/package.json': path.join(project, 'package.json'), 'runtime/package-lock.json': path.join(project, 'package-lock.json') };
  for (const name of require('./work-arrangement').referenceFiles) single['runtime/' + name] = path.join(project, name);
  for (const [name, from] of Object.entries(single)) {
    await regular(from); selected.push({ path: name, from, bytes: (await fs.stat(from)).size, sha256: await fileHash(from) });
  }
  selected.sort((a, b) => a.path.localeCompare(b.path));
  return { sourceManifest, selected, fingerprint: files.digest(selected.map(({ from, ...r }) => r)) };
}
async function restoreAudit(directory, manifest, project) {
  const db = path.join(directory, 'history/jobs-history.duckdb'), source = path.join(directory, 'snapshots');
  const restoredRuntime = path.join(directory, 'runtime');
  const env = { ...process.env, NODE_PATH: path.join(project, 'node_modules') };
  const inspect = path.join(restoredRuntime, 'src/scripts/job-history-runtime-worker.js');
  const { stdout } = await execHistoryAudit('history-restore-inspect', ['--max-old-space-size=128', '--expose-gc',
    inspect, 'inspect', db, source], { env, nodePath: env.NODE_PATH, sources: [inspect], maxBuffer: 8 * 1024 ** 2 });
  const audit = JSON.parse(stdout).result;
  if (audit.errors.length || audit.pending_snapshots.length) throw new Error('Restored history audit failed');
  // Use restored code and a fixed report timestamp. Retain its result with the proof.
  const script = `const fs=require('node:fs/promises'); const p=require('node:path');
    const r=process.argv[1],db=process.argv[2];
    const j=JSON.parse(require('node:fs').readFileSync(p.join(r,'metadata/accepted-operation.json'),'utf8'));
    require(p.join(r,'runtime/src/lib/jobs-history-report')).historyReport(db,j.created_at,{spill:process.argv[4]}).then(async v=>{
      const text=v.markdown+'\\n<!-- history-generation: '+j.id+'; database-sha256: '+j.newHash+' -->\\n';
      if(text!==await fs.readFile(p.join(r,'metadata/report'),'utf8'))throw new Error('Restored report differs');
      console.log('PASS');
    }).catch(e=>{console.error(e);process.exitCode=1;});`;
  await execHistoryAudit('history-restore-report', ['--max-old-space-size=128', '-e', script, directory, db],
    { env, nodePath: env.NODE_PATH, files: [db + '.history-lock'], maxBuffer: 1024 ** 2 });
  if (await exists(db + '.history-lock')) throw new Error('Restore audit history lease remains held');
  if (await fileHash(db) !== manifest.databaseHash) throw new Error('Restore audit changed database');
  return audit;
}
// macOS sandbox literals must name the physical lock. Use this path for
// capacity checks and for the temporary tree passed to the restore worker.
async function restoreScratch() {
  const scratch = await fs.realpath(os.tmpdir());
  if (!(await fs.stat(scratch)).isDirectory()) throw Error('Expected a temporary restore directory');
  await fs.access(scratch, fs.constants.W_OK | fs.constants.X_OK);
  return scratch;
}

async function createBackup({ project, database, source, directory, checkDrive, audit, lease, now = new Date(),
  restoreCheck = restoreAudit, at = async () => {} }) {
  await assertLease(lease, database); await closed(database); await noWal(database);
  const snapshot = await inputs(project, database, source);
  const j = JSON.parse(await fs.readFile(database + '.history-operation.json', 'utf8'));
  if (j.state !== 'accepted' || j.newHash !== await fileHash(database)) throw new Error('History is not an accepted generation');
  await checkDrive();
  const old = await retention.listVerified(directory);
  const matching = old.find(b => b.fingerprint === snapshot.fingerprint);
  if (matching) {
    perf.skipped('backup.createPayload', 'Verified generation already present');
    perf.skipped('backup.restoreVerification', 'Prior restore proof reused');
    if ((await inputs(project, database, source)).fingerprint !== snapshot.fingerprint) throw new Error('Source inventory changed during backup verification');
    await checkDrive();
    return { status: 'UNCHANGED', folder: matching.folder, verifiedAt: matching.proof.verifiedAt,
      databaseHash: j.newHash, generation: j.id, snapshot: audit.latest.snapshot_id,
      metadata: { policy: matching.metadataPolicy || null, count: matching.metadataFiles.length, digest: files.digest(matching.metadataFiles) } };
  }
  const total = snapshot.selected.reduce((n, r) => n + r.bytes, 0);
  const drive = await checkDrive();
  const scratch = hasHistoryOwner() ? await restoreScratch() : os.tmpdir();
  const local = await fs.statfs(scratch);
  if (drive.FreeSpace < total + 1024 ** 3 || local.bavail * local.bsize < total + 32 * 1024 ** 3 + (hasHistoryOwner() ? auditSpillBytes : 0)) throw new Error('Insufficient space for backup and full restore test');
  await files.managedRoot(directory, true);
  const name = `daily-${now.toISOString().replace(/[-:.]/g, '')}-${crypto.randomUUID()}`;
  const pending = path.join(directory, '.pending-' + name), final = path.join(directory, name);
  await fs.mkdir(pending); await fs.mkdir(path.join(pending, 'payload'));
  const temporary = await fs.mkdtemp(path.join(scratch, 'feed-history-restore-'));
  try {
    const members = [];
    await perf.measure("backup.createPayload", async () => {
      for (const [index, r] of snapshot.selected.entries()) {
        const stored = 'payload/' + String(index).padStart(6, '0') + '.gz';
        await files.compress(r.from, path.join(pending, stored));
        if (await fileHash(r.from) !== r.sha256) throw new Error('Backup source changed');
        members.push({ path: r.path, bytes: r.bytes, sha256: r.sha256, stored, storedHash: await fileHash(path.join(pending, stored)) });
      }
    }, {}, () => ({ Members: members.length, InputBytes: members.reduce((sum, member) => sum + member.bytes, 0) }));
    const manifest = { format: files.FORMAT, metadataPolicy, createdAt: now.toISOString(), generation: j.id,
      databaseHash: j.newHash, fingerprint: snapshot.fingerprint, latestSnapshot: audit.latest.snapshot_id, files: members };
    await files.writeNew(path.join(pending, 'manifest.json'), manifest);
    await at('copied', pending);
    const restored = await perf.measure("backup.restoreVerification", async () => {
      await files.restore(pending, temporary, manifest);
      const value = await restoreCheck(temporary, manifest, project);
      if (JSON.stringify(value) !== JSON.stringify(audit)) throw new Error('Restored audit differs from the live audit');
      return value;
    });
    if ((await inputs(project, database, source)).fingerprint !== snapshot.fingerprint) throw new Error('Source inventory changed during backup');
    await checkDrive(); await at('verified', pending);
    await files.writeNew(path.join(pending, 'VERIFIED.json'), { format: files.FORMAT, status: 'PASS',
      manifestHash: files.digest(manifest), databaseHash: j.newHash, fullRestore: true,
      verifiedAt: new Date().toISOString(), audit: restored, reportMatches: true });
    const verified = await files.verifyBundle(pending);
    await syncDirectory(path.join(pending, 'payload')); await syncDirectory(pending);
    await checkDrive(); await fs.rename(pending, final); await syncDirectory(directory);
    return { status: 'PASS', folder: final, verifiedAt: verified.proof.verifiedAt, databaseHash: j.newHash,
      generation: j.id, snapshot: audit.latest.snapshot_id,
      metadata: { policy: metadataPolicy, count: verified.metadataFiles.length, digest: files.digest(verified.metadataFiles) } };
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
// Audit and back up the accepted generation. Do not import, collect or retain.
async function backupOnly(options, dependencies = {}) {
  const { project, database, source, stateFile, runId } = options;
  const mount = options.mount || DRIVE;
  const directory = backupDirectory(mount);
  const probe = dependencies.probeDrive || (() => probeDrive(project, mount));
  const checkDrive = async () => { const drive = await probe(); if (!drive) throw new Error('PJF-Backup disconnected'); return drive; };
  const status = { RunId: runId, Mode: 'BACKUP_ONLY', GeneratedAt: new Date().toISOString(), History: 'NOT_RUN', Backup: 'NOT_RUN', LastVerified: null, Warnings: [] };
  try {
    const state = await retention.loadState(stateFile);
    status.LastVerified = state.lastVerified;
    await withLease(database, async lease => {
      await closed(database); await noWal(database);
      const j = JSON.parse(await fs.readFile(database + '.history-operation.json', 'utf8'));
      if (j.state !== 'accepted' || j.newHash !== await fileHash(database)) throw new Error('History is not an accepted generation');
      const checked = await (dependencies.inspect || (() => runtime.inspect(database, source)))();
      if (checked.result.errors.length || checked.result.pending_snapshots.length) throw new Error('History audit did not pass');
      status.History = 'PASS'; status.Imported = 0; status.LatestSnapshot = checked.result.latest.snapshot_id;
      status.SkippedPackages = checked.result.skipped_packages;
      status.Generation = j.id; status.DatabaseHash = j.newHash;
      await checkDrive();
      const result = await (dependencies.createBackup || createBackup)({ project, database, source, directory, checkDrive, audit: checked.result, lease });
      if (!['PASS', 'UNCHANGED'].includes(result.status) || result.databaseHash !== j.newHash || result.generation !== j.id) throw new Error('Backup result does not cover the accepted generation');
      status.Backup = result.status; status.LastVerified = state.lastVerified = result;
      await retention.saveState(stateFile, state);
    });
  } catch (error) {
    if (status.History !== 'PASS') status.History = 'FAILED';
    else status.Backup = 'FAILED';
    status.Warnings.push(error.message);
  }
  status.GeneratedAt = new Date().toISOString();
  return status;
}
async function dailyHistory(options, dependencies = {}) {
  return historyStage(options, dependencies);
}

// Owner-scoped recovery never writes failed refresh reports or runs retention.
async function recoverOne(input, expected, dependencies = {}) {
  const options = { ...input };
  const checks = require('./history-recovery-checks');
  const plan = checks.planFor(expected);
  const { project, database, stateFile, source, mount = DRIVE } = options;
  const assert = require('node:assert/strict');
  let probe;
  if (mount === DRIVE) {
    probe = () => probeDrive(project, DRIVE);
    assert(hasHistoryOwner(), 'Missing registered history owner');
    assert.deepEqual(Object.keys(dependencies), []);
    assert.equal(project, path.resolve(__dirname, '../..'));
    assert.equal(database, path.join(project, 'data/jobs/history/jobs-history.duckdb'));
    assert.equal(source, path.join(project, 'data/jobs/gsheet-package'));
    assert.equal(stateFile, path.join(project, 'data/jobs/history/daily-backup-state.json'));
  } else {
    // A test volume may operate only on a separate temporary source and database.
    const scratch = await fs.realpath(os.tmpdir());
    for (const p of [mount, database, stateFile, source]) {
      assert.equal(await fs.realpath(p), p);
      assert(scratch !== path.parse(scratch).root && p.startsWith(scratch + path.sep));
      assert(!p.startsWith(DRIVE + path.sep) && p !== DRIVE);
      assert(!p.startsWith(path.resolve(__dirname, '../../data') + path.sep));
    }
    assert.deepEqual(Object.keys(dependencies), ['probeDrive']);
    probe = dependencies.probeDrive;
  }
  async function unchanged(preparing) {
    assertHistoryOwner();
    await checks.capacity(plan, await probe());
    assert.equal(await fileHash(await regular(stateFile)), plan.state, 'Backup state changed');
    const wanted = structuredClone(plan.before);
    if (preparing) {
      wanted.operations.push(preparing);
      wanted.operations.sort();
      wanted.temp.push(path.basename(database) + '.next-' + preparing);
    }
    assert.deepEqual(await historyFiles(options), wanted, 'Prior history or archive inventory changed');
    assert(await files.managedRoot(backupDirectory(mount)), 'Missing archive owner');
    await checks.priorFiles(plan, database, project);
  }
  await unchanged();
  const recovery = {
    beforePrepare: unchanged,
    async beforeUpdate(snapshot) {
      await checks.predecessor(plan, database, snapshot, project);
      await unchanged();
    },
    async checkCandidate(audit) {
      checks.candidate(plan, audit);
      await unchanged();
    },
  };
  const status = await historyStage(options, { probeDrive: probe }, recovery);
  if (status.History !== 'PASS' || status.Backup !== 'PASS' || status.Warnings.length) {
    throw Object.assign(Error('Reconcile history before retry: ' + status.Warnings.join(' | ')),
      { code: 'RECOVERY_REQUIRED', status });
  }
  assertHistoryOwner();
  assert(await probe(), 'Backup drive disconnected before verification');
  const proof = await verifyHistoryWrites(options, plan.before, status);
  checks.closure(plan, status, proof);
  return { status, proof };
}

async function historyStage(options, dependencies, recovery) {
  const { project, database, source, stateFile, runId } = options;
  const mount = options.mount || DRIVE;
  const directory = backupDirectory(mount);
  const probe = dependencies.probeDrive || (() => probeDrive(project, mount));
  const checkDrive = async () => { const drive = await probe(); if (!drive) throw new Error('PJF-Backup disconnected'); return drive; };
  const update = dependencies.update || (() => runtime.runHistory('update', { database, root: source, recovery }));
  const inspect = dependencies.inspect || (() => runtime.inspect(database, source));
  const backup = dependencies.createBackup || createBackup;
  const status = { RunId: runId, GeneratedAt: new Date().toISOString(), History: 'NOT_RUN', Backup: 'NOT_RUN', LastVerified: null, Warnings: [] };
  let state;
  try {
    state = await retention.loadState(stateFile); status.LastVerified = state.lastVerified;
    const guarded = await require('./package-history-guard').checkPendingDashboards(source, database);
    status.SkippedPackages = guarded.skipped;
    // Recovery preserves the entire pre-operation inventory.
    if (!recovery) try {
      const available = await probe();
      if (available) await perf.measure("retention.beforeUpdate", () => withLease(database, lease => retention.retain({ database, lease, directory, state, stateFile, checkDrive })));
      else perf.skipped("retention.beforeUpdate", "Drive unavailable");
    } catch (error) { status.Warnings.push('Pre-update retention stopped: ' + error.message); }
    const changed = await perf.measure("history.update", update, {}, result => ({ PackagesImported: result.imported }));
    await withLease(database, async lease => {
      if (changed.imported > 0) await retention.registerOperation(database, changed.generation, state, stateFile, lease);
      const checked = await perf.measure("history.audit", async () => {
        const value = await inspect();
        if (value.result.errors.length || value.result.pending_snapshots.length) throw new Error('History audit did not pass');
        return value;
      }, {}, value => ({ WorkerPeakRSSBytes: value.peak_rss_bytes }));

      status.History = 'PASS'; status.Imported = changed.imported; status.LatestSnapshot = checked.result.latest.snapshot_id;
      status.SkippedPackages = checked.result.skipped_packages;
      const drive = await probe();
      if (!drive) { perf.skipped('backup', 'Drive unavailable'); perf.skipped('retention.afterBackup', 'Drive unavailable'); status.Backup = 'SKIPPED'; status.Warnings.push('PJF-Backup is not connected. No backup or retention ran.'); return; }
      const result = await perf.measure("backup", () => backup({ project, database, source, directory, checkDrive, audit: checked.result, lease }), {}, value => ({ Outcome: value.status }));
      status.Backup = result.status; status.LastVerified = state.lastVerified = result;
      await retention.saveState(stateFile, state);
      if (!recovery) try { status.Retention = await perf.measure("retention.afterBackup", () => retention.retain({ database, lease, directory, state, stateFile, checkDrive })); }
      catch (error) { status.Warnings.push('Retention stopped: ' + error.message); }
    });
  } catch (error) {
    if (status.History !== 'PASS') status.History = 'FAILED';
    else status.Backup = 'FAILED';
    status.Warnings.push(error.message);
  }
  status.GeneratedAt = new Date().toISOString();
  return status;
}
module.exports = { DRIVE, DRIVE_UUID, validateDrive, probeDrive, inputs, restoreAudit, createBackup, dailyHistory, recoverOne, backupOnly,
  historyFiles, verifyHistoryWrites, restoreScratch };
