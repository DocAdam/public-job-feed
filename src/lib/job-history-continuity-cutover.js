// The ordinary format migration never dispatches here.
const fs = require('node:fs/promises');
const { O_CREAT, O_NOFOLLOW, O_RDWR } = require('node:fs').constants;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { regular, exists, claimContinuityLock, reclaimContinuityLock, withContinuityLease } = require('./job-history-access');
const { fileHash } = require('./job-history-bounded-storage');
const { safeDirectory, syncDirectory } = require('./batch-maintenance');
const { fileFor, release } = require('./feed-refresh-lock');
const { closed, codeManifest, companions, copyChecked, diskGuard, replaceHistory, writeAtomic } = require('./job-history-migration');
const runtime = require('./job-history-runtime');
const { continuityMode } = require('./job-history-continuity-state');
const { query } = require('./jobs-history');
const backupFiles = require('./history-backup-files');

const FORMAT = 'public-job-feed-continuity-cutover-v1';
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const BUNDLE = /^daily-[0-9]{8}T[0-9]{9}Z-[a-f0-9-]{36}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = async file => JSON.parse(await fs.readFile(await regular(file), 'utf8'));
const check = (ok, message) => { if (!ok) throw new Error(message); };
const same = (a, b) => digest(a) === digest(b);
const shaOrMissing = async file => await exists(file) ? fileHash(await regular(file)) : null;

async function cutoverIdentity() {
  const native = process.report.getReport().sharedObjects.filter(file => /[/\\](?:duckdb[.]node|libduckdb[.][^/\\]+)$/.test(file));
  check(native.some(file => path.basename(file) === 'duckdb.node'), 'DuckDB native runtime is unavailable');
  const binaries = {};
  for (const file of native.sort((a, b) => path.basename(a).localeCompare(path.basename(b)))) {
    binaries[path.basename(file)] = await fileHash(file);
  }
  const packages = {};
  for (const name of ['@duckdb/node-api', '@duckdb/node-bindings']) {
    const directory = path.dirname(require.resolve(name + '/package.json'));
    packages[name] = digest(await backupFiles.inventory(directory));
  }
  return {
    codeSha256: digest(await codeManifest()),
    runtime: { node: process.version, nodeSha256: await fileHash(process.execPath), duckdb: require('@duckdb/node-api/package.json').version,
      platform: process.platform, arch: process.arch, binaries, packages },
  };
}

function pinsFor(approval) {
  check(approval?.format === FORMAT && approval.approved === true, 'Explicit continuity cutover approval required');
  check(UUID.test(approval.operationId) && UUID.test(approval.generation) && approval.operationId !== approval.generation,
    'Invalid continuity operation or generation');
  for (const value of [approval.databaseSha256, approval.operationSha256, approval.validationSha256, approval.sourceManifestSha256,
    approval.codeSha256, approval.candidate?.sha256, approval.candidate?.auditSha256, approval.manifest?.sha256,
    approval.backup?.manifestSha256, approval.backup?.proofSha256]) check(SHA.test(value ?? ''), 'Missing or invalid cutover checksum');
  for (const file of [approval.candidate?.path, approval.manifest?.path, approval.backup?.folder]) {
    check(typeof file === 'string' && path.isAbsolute(file) && path.normalize(file) === file, 'Cutover inputs need canonical absolute paths');
  }
  check(approval.runtime && Number.isSafeInteger(approval.snapshots) && approval.snapshots > 0 &&
    Number.isSafeInteger(approval.changes) && approval.changes > 0 && approval.databaseSha256 !== approval.candidate.sha256, 'Invalid continuity counts or runtime');
  return approval;
}

function locations(project, id) {
  const database = path.join(project, 'data/jobs/history/jobs-history.duckdb');
  const operations = database + '.operations';
  const recovery = path.join(operations, id);
  const receipt = path.join(operations, id + '.continuity');
  return { project, database, operations, recovery, receipt, root: path.join(project, 'data/jobs/gsheet-package'),
    journal: database + '.history-operation.json', intent: path.join(receipt, 'intent.json'), result: path.join(receipt, 'result.json'),
    oldJournal: path.join(receipt, 'accepted-operation.json') };
}

// lockf on an inherited descriptor locks the parent's open file description.
// The kernel releases this outer gate on process exit, including SIGKILL.
async function withGate(live, action) {
  check(process.platform === 'darwin', 'Continuity cutover requires macOS lockf');
  const file = live.database + '.continuity-gate';
  await regular(file, { missing: true });
  const handle = await fs.open(file, O_CREAT | O_NOFOLLOW | O_RDWR, 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/lockf', ['-t', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error('Continuity gate is busy or unavailable')));
    });
    return await action();
  } finally { await handle.close(); }
}

async function locked(live, approval, action, { rollback = false, at = async () => {} } = {}) {
  await safeDirectory(path.dirname(live.database));
  return withGate(live, async () => {
    await at('gate');
    const id = approval.operationId, file = fileFor(live.project);
    await safeDirectory(path.dirname(file), true);
    if (rollback) await reclaimContinuityLock(file, id);
    const token = randomUUID();
    await claimContinuityLock(file, { pid: process.pid, token, continuityCutover: id });
    try {
      await at('refresh_locked');
      return await withContinuityLease(live.database, id, action, { rollback });
    }
    finally { await release(live.project, token); }
  });
}

async function acceptedInputs(live, a, journal = live.journal) {
  const old = await read(journal), targets = companions(live.database);
  check(await fileHash(journal) === a.operationSha256 && old.version === 1 && old.state === 'accepted' && old.id === a.generation &&
    old.database === live.database && old.root === live.root && old.newHash === a.databaseSha256,
  'Accepted generation, journal, or database pin changed');
  check(digest(old.sources) === a.sourceManifestSha256, 'Accepted source manifest checksum changed');
  await safeDirectory(live.root);
  check(await fs.realpath(live.root) === live.root, 'Live source directory must use its canonical path');
  const sources = await runtime.manifest(live.root);
  check(sources.ids.length === a.snapshots && same({ ...sources, root: old.sources.root }, old.sources),
    'Current source files or package inventory differ');
  for (const key of Object.keys(targets)) check(SHA.test(old.companions?.[key]?.newHash ?? ''), 'Accepted companion has no checksum: ' + key);
  check(old.companions.validation.newHash === a.validationSha256, 'Accepted validation pin changed');
  return { old, sources, targets };
}

async function verifyOldFiles(live, a, input) {
  check(await fileHash(live.database) === a.databaseSha256, 'Accepted database bytes changed');
  for (const [key, file] of Object.entries(input.targets)) {
    check(await shaOrMissing(file) === input.old.companions[key].newHash, 'Accepted companion changed: ' + key);
  }
  const validation = await read(input.targets.validation);
  check(validation.status === 'passed' && validation.generation === a.generation && validation.database_sha256 === a.databaseSha256 &&
    validation.source_manifest_hash === a.sourceManifestSha256 && Number(validation.snapshots) === a.snapshots &&
    Array.isArray(validation.errors) && !validation.errors.length &&
    Array.isArray(validation.pending_snapshots) && !validation.pending_snapshots.length,
  'Invalid accepted history validation');
  return validation;
}

async function verifiedBackup(live, a, { old, sources }, options) {
  const { DRIVE, probeDrive } = require('./daily-history-backup');
  const mount = options.mount ?? DRIVE;
  const managed = path.join(mount, 'Public Job Feed Archives/daily-history-v1');
  const { folder, manifestSha256, proofSha256 } = a.backup;
  check(path.dirname(folder) === managed && BUNDLE.test(path.basename(folder)), 'Backup is outside the managed PJF-Backup inventory');
  const probe = options.probe ?? (() => probeDrive(live.project, mount));
  check(await probe(), 'Verified PJF-Backup volume is unavailable');
  check(await backupFiles.managedRoot(managed), 'Managed backup directory is missing');
  const b = await backupFiles.verifyBundle(folder);
  const proofFile = path.join(folder, 'VERIFIED.json');
  const proof = await read(proofFile);
  const manifest = await read(path.join(folder, 'manifest.json'));
  check(digest(manifest) === manifestSha256 && proof.manifestHash === manifestSha256 && await fileHash(proofFile) === proofSha256 &&
    same(b.proof, proof), 'Backup manifest or restore proof changed');
  check(b.generation === a.generation && b.databaseHash === a.databaseSha256 && b.latestSnapshot === sources.ids.at(-1) &&
    proof.databaseHash === a.databaseSha256 && proof.status === 'PASS' && proof.fullRestore === true && proof.reportMatches === true &&
    Number(proof.audit?.snapshots) === a.snapshots && proof.audit?.latest?.snapshot_id === b.latestSnapshot &&
    Array.isArray(proof.audit?.errors) && !proof.audit.errors.length &&
    Array.isArray(proof.audit?.pending_snapshots) && !proof.audit.pending_snapshots.length, 'Backup does not fully cover the accepted generation');
  const members = new Map(b.files.map(entry => [entry.path, entry.sha256]));
  check(members.get('metadata/accepted-operation.json') === a.operationSha256 &&
    Object.entries(old.companions).every(([key, item]) => members.get('metadata/' + key) === item.newHash) &&
    Object.entries(sources.files).every(([file, hash]) => members.get('snapshots/' + file) === hash), 'Backup source or acceptance evidence differs');
  check(await probe(), 'Verified PJF-Backup volume disconnected');
}

async function checkLayout(live, a) {
  await closed(live.database);
  await closed(a.candidate.path);
  check(a.candidate.path !== live.database && !a.candidate.path.startsWith(live.root + path.sep) &&
    a.manifest.path !== live.database && !a.manifest.path.startsWith(live.root + path.sep), 'Cutover inputs must be separate from live source packages');
  check(await runtime.detect(live.database) === 'v2' && await runtime.detect(a.candidate.path) === 'v2',
    'Continuity cutover requires v2 layout 3 on both sides');
  check(!await runtime.openRead(live.database, continuityMode), 'Accepted history already uses continuity');
  const receipt = await runtime.openRead(a.candidate.path, continuityMode);
  check(receipt?.generation === a.generation && receipt.database_sha256 === a.databaseSha256 &&
    receipt.source_manifest_sha256 === a.sourceManifestSha256 && receipt.timeline_sha256 === a.manifest.sha256, 'Candidate continuity receipt differs');
}

async function applyContinuity(project, approval, options = {}) {
  const a = pinsFor(approval), live = locations(project, a.operationId);
  const at = options.at ?? (async () => {});
  return locked(live, a, async lease => {
    await at('locked');
    check(!await exists(live.receipt) && !await exists(live.recovery), 'Operation already started; use continuity rollback or inspect the accepted result');
    const input = await acceptedInputs(live, a);
    await verifyOldFiles(live, a, input);
    const identity = { codeSha256: a.codeSha256, runtime: a.runtime };
    check(same(await cutoverIdentity(), identity), 'Cutover runtime or code identity changed');
    check(await fileHash(await regular(a.manifest.path)) === a.manifest.sha256, 'Continuity manifest bytes changed');
    await checkLayout(live, a);
    await verifiedBackup(live, a, input, options);
    await diskGuard(live.database);
    await safeDirectory(live.operations, true);
    check((await fs.stat(live.operations)).dev === (await fs.stat(live.database)).dev, 'Recovery directory is on a different filesystem');
    await fs.mkdir(live.receipt);
    await syncDirectory(live.operations);
    check(await copyChecked(live.journal, live.oldJournal) === a.operationSha256, 'Accepted journal changed before staging');
    await writeAtomic(live.intent, JSON.stringify({ format: FORMAT, approvalSha256: digest(a), operationId: a.operationId }));
    await at('intent');
    const checkCandidate = audit => {
      check(digest(audit) === a.candidate.auditSha256 && Array.isArray(audit.errors) && !audit.errors.length &&
        Array.isArray(audit.pending_snapshots) && !audit.pending_snapshots.length &&
        Number(audit.snapshots) === a.snapshots && audit.continuity?.mapped === a.changes &&
        audit.continuity?.unresolved === 0, 'Qualified candidate audit differs');
    };
    const result = await replaceHistory({
      database: live.database, candidate: a.candidate.path, root: live.root, sources: input.sources, oldHash: a.databaseSha256,
      newHash: a.candidate.sha256, codeHash: a.codeSha256, operationId: a.operationId, lease, kind: 'continuity',
      checkCandidate,
      at: async phase => {
        if (phase === 'before_prepared') {
          const next = live.database + '.next-' + a.operationId;
          check((await fs.stat(next)).dev === (await fs.stat(live.database)).dev, 'Candidate staging is on a different filesystem');
          checkCandidate((await runtime.inspect(next, live.root)).result);
          check(await fileHash(live.journal) === a.operationSha256 && await fileHash(a.manifest.path) === a.manifest.sha256,
            'Accepted journal or continuity manifest changed before replacement');
          await verifyOldFiles(live, a, input);
          check(same(await cutoverIdentity(), identity), 'Cutover runtime or code identity changed before replacement');
          await verifiedBackup(live, a, input, options);
        }
        await at(phase);
      },
    });
    await writeAtomic(live.result, JSON.stringify({ state: 'accepted', generation: result.generation, databaseSha256: a.candidate.sha256 }));
    await at('completed');
    return { ...result, state: 'accepted', databaseSha256: a.candidate.sha256, recovery: live.receipt };
  }, { at });
}

async function rollbackContinuity(project, approval, options = {}) {
  const a = pinsFor(approval), live = locations(project, a.operationId);
  const at = options.at ?? (async () => {});
  return locked(live, a, async () => {
    await closed(live.database);
    const currentJournalHash = await fileHash(live.journal);
    if (currentJournalHash === a.operationSha256) {
      const input = await acceptedInputs(live, a);
      await verifyOldFiles(live, a, input);
      if (await exists(live.intent)) {
        check((await read(live.intent)).approvalSha256 === digest(a), 'Continuity intent differs from approval');
        await writeAtomic(live.result, JSON.stringify({ state: 'rolled_back', generation: a.generation, databaseSha256: a.databaseSha256 }));
      }
      return { state: 'rolled_back', generation: a.generation, databaseSha256: a.databaseSha256 };
    }
    check((await read(live.intent)).approvalSha256 === digest(a), 'Continuity intent differs from approval');
    const input = await acceptedInputs(live, a, live.oldJournal);
    const j = await read(live.journal);
    check(j.kind === 'continuity' && j.id === a.operationId && j.database === live.database && j.root === live.root &&
      j.oldHash === a.databaseSha256 && j.newHash === a.candidate.sha256 && same(j.sources, input.sources) &&
      ['prepared', 'replaced', 'accepted', 'rolling_back'].includes(j.state), 'Live journal is not the approved interrupted cutover');
    const current = await fileHash(live.database), oldDatabase = path.join(live.recovery, 'before.duckdb');
    check([a.databaseSha256, a.candidate.sha256].includes(current), 'Unknown live database bytes; preserve files for review');
    await closed(oldDatabase);
    check(await fileHash(oldDatabase) === a.databaseSha256, 'Rollback database changed');
    for (const [key, file] of Object.entries(input.targets)) {
      const oldHash = input.old.companions[key].newHash, newHash = j.companions?.[key]?.newHash;
      check(SHA.test(newHash ?? '') && j.companions[key].oldHash === oldHash &&
        [oldHash, newHash].includes(await shaOrMissing(file)) &&
        await fileHash(await regular(path.join(live.recovery, 'before-' + key))) === oldHash, 'Rollback companion changed: ' + key);
    }
    const audit = (await runtime.inspect(oldDatabase, live.root)).result;
    check(!audit.continuity && !audit.pending_snapshots.length && !audit.errors.length && Number(audit.snapshots) === a.snapshots,
      'Rollback source audit failed');
    const archived = path.join(live.receipt, 'cutover-journal.json');
    if (!await exists(archived)) await writeAtomic(archived, await fs.readFile(live.journal));
    await writeAtomic(live.journal, JSON.stringify({ ...j, state: 'rolling_back' }));
    await at('rollback_marked');
    if (current === a.candidate.sha256) {
      await diskGuard(live.database);
      const retained = path.join(live.receipt, 'retained-' + randomUUID() + '.duckdb');
      check(await copyChecked(live.database, retained) === current, 'Installed candidate changed');
      const replacement = live.database + '.next-' + randomUUID();
      check(await copyChecked(oldDatabase, replacement) === a.databaseSha256, 'Rollback staging differs');
      await closed(live.database);
      await fs.rename(replacement, live.database);
      await syncDirectory(path.dirname(live.database));
    }
    await at('rollback_database');
    for (const [key, file] of Object.entries(input.targets)) {
      await writeAtomic(file, await fs.readFile(path.join(live.recovery, 'before-' + key)));
      await at('rollback_' + key);
    }
    await verifyOldFiles(live, a, input);
    await writeAtomic(live.journal, await fs.readFile(live.oldJournal));
    await at('rollback_journal');
    await writeAtomic(live.result, JSON.stringify({ state: 'rolled_back', generation: a.generation, databaseSha256: a.databaseSha256 }));
    return { state: 'rolled_back', generation: a.generation, databaseSha256: a.databaseSha256 };
  }, { rollback: true });
}

async function planContinuityBackup(project, approval) {
  const a = pinsFor(approval), live = locations(project, a.operationId);
  const locks = [fileFor(live.project), live.database + '.history-lock', live.database + '.history-recovery-lock'];
  const unchanged = 'Only the unchanged accepted cutover can plan its backup';
  for (const file of locks) check(!await exists(file), unchanged);
  const journalHash = await fileHash(await regular(live.journal));
  const j = await read(live.journal), result = await read(live.result);
  check((await read(live.intent)).approvalSha256 === digest(a) &&
    result.state === 'accepted' && result.generation === a.operationId && result.databaseSha256 === a.candidate.sha256 &&
    j.kind === 'continuity' && j.state === 'accepted' && j.id === a.operationId && j.database === live.database &&
    j.newHash === a.candidate.sha256 && await fileHash(await regular(live.database)) === j.newHash, unchanged);
  const { loadState } = require('./history-backup-retention');
  const last = (await loadState(path.join(path.dirname(live.database), 'daily-backup-state.json'))).lastVerified;
  for (const file of locks) check(!await exists(file), unchanged);
  check(await fileHash(live.journal) === journalHash, unchanged);
  const matches = ['PASS', 'UNCHANGED'].includes(last?.status) && last.generation === j.id && last.databaseHash === j.newHash;
  return { generation: j.id, databaseSha256: j.newHash, recordedBackupMatches: matches,
    command: 'npm run jobs:history-backup', backupRun: false, retentionRun: false };
}

module.exports = { FORMAT, digest, cutoverIdentity, applyContinuity, rollbackContinuity, planContinuityBackup };
