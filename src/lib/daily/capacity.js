'use strict';
// A capacity estimate is not a lease or permission to collect. Keep the stage-specific
// disk guards, full backup verification and reader checks even when this check passes.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { file, json, directory } = require('../fixture-trend-contract');
const { diskGuard, HISTORY_CAPACITY, replacementSupportBytes } = require('../job-history-migration');
const history = require('../daily-history-backup');
const files = require('../history-backup-files');
const retention = require('../history-backup-retention');
const { regular } = require('../job-history-access');
const GiB = 1024 ** 3;

function bytes(n) {
  assert(Number.isSafeInteger(n) && n >= 0, 'Missing or invalid capacity measurement');
  return n;
}

function estimate({ database, payload, exportsBytes, support, local, external, working }) {
  for (const n of [local, external, working]) bytes(n);
  for (const n of [database, payload, exportsBytes]) assert(bytes(n) > 0);
  assert(payload >= database, 'Incomplete backup sizing');
  // Dec 16–17 grew by 51 MiB of database and 63 MiB of backup input.
  // Allow 5% growth or the rounded-up minimum, whichever is larger.
  const next = bytes(database + Math.max(GiB / 16, Math.ceil(database / 20)));
  const restore = bytes(payload + Math.max(GiB / 8, Math.ceil(payload / 20)));
  const full = bytes(exportsBytes + Math.ceil(exportsBytes / 20));
  // Six batches, merge, package and regression evidence previously used 1.42 GiB.
  const outputs = bytes(full + Math.max(2 * GiB, Math.ceil(full / 5)));
  const { auditSpillBytes } = require('../cooperative-history-exec');
  const replacement = bytes(database + 2 * next + Math.max(bytes(support), 8 * 1024 ** 2) + auditSpillBytes);
  const reserve = HISTORY_CAPACITY.minFreeBytes;
  // Output files persist. A restore and the fallback copy to the inactive reader
  // cache are successive phases. Never credit old cache slots, clones or cleanup.
  const thresholds = {
    history: bytes(reserve + outputs + replacement),
    restore: bytes(reserve + outputs + next + restore + auditSpillBytes),
    readers: bytes(reserve + outputs + next + full),
  };
  const peak = Math.max(...Object.values(thresholds));
  const target = bytes(Math.max(52, Math.ceil(peak / GiB) + 3) * GiB);
  const historyTarget = bytes(Math.max(replacement, HISTORY_CAPACITY.planningHeadroomBytes + next));
  const externalTarget = bytes(restore + GiB);
  const issues = [];
  if (local < target) issues.push('local or temporary storage');
  if (external < externalTarget) issues.push('external backup space');
  if (working < historyTarget) issues.push('history working limit');
  return { issues, local, external, working, thresholds, peak, target, externalTarget, historyTarget };
}

// Preserve older pending bundles recorded on both sides of the last completed
// operation. Never use a pending folder as a backup, a source of space or a reason
// to skip checking the current archive. New or interrupted retirements always stop.
function checkPending(root, base, archive, pending, source) {
  const run = json(root + '/data/jobs/reports/refresh-run.json');
  if (!pending.length && !run.OwnershipRelease) return;
  const op = run.OwnershipRelease.OperationId;
  assert.match(op, require('../release-evidence').uuid);
  const ledger = root + '/operation-' + op;
  directory(ledger);
  file(ledger + '/released.json');
  const released = json(ledger + '/released.json');
  const recordedDevice = released.intent.device;
  const liveDevice = fs.statSync(root).dev;
  assert(Number.isSafeInteger(recordedDevice));
  // A macOS remount can renumber the filesystem. Only compare device numbers
  // within one mount epoch. Identity, mode and SHA-256 must match across epochs.
  const linked = (name, expected) => {
    const p = ledger + '/' + name + '.json';
    assert.equal(expected.device, recordedDevice);
    const actual = file(p);
    assert.equal(actual.device, liveDevice);
    assert.deepEqual(actual, { ...expected, device: liveDevice });
    return json(p);
  };
  assert.equal(released.runId, op);
  assert.equal(released.kind, 'refresh');
  assert(Number.isSafeInteger(released.ownerPid) && released.ownerPid > 0);
  assert.equal(run.OwnershipRelease.Barrier, root + '/operation.release');
  assert.equal(run.OwnershipRelease.Receipt, ledger + '/released.json');
  assert(released.requiresAbsentBarrier === true && run.OwnershipRelease.RequiresAbsentBarrier === true);
  for (const name of ['recovery.json', 'release-failed.json'])
    assert(!fs.lstatSync(ledger + '/' + name, { throwIfNoEntry: false }));
  const intent = linked('release-intent', released.intent);
  assert.equal(intent.runId, op);
  assert.equal(intent.kind, 'refresh');
  assert.equal(intent.ownerPid, released.ownerPid);
  const selected = linked('selection-ready', intent.selection);
  assert.deepEqual([selected.root, selected.op, selected.id, selected.run, selected.simulated],
    [root, op, base.id, source, false]);
  const closed = linked('history-backup-closure', selected.outputs[ledger + '/history-backup-closure.json']);
  assert.deepEqual([closed.runId, closed.history, closed.generation.id, closed.generation.databaseHash, closed.after.journalHash],
    [source, 'PASS', base.generation, base.database, base.journal]);
  assert.deepEqual(pending, closed.before.backup, 'Unrecognized pending backup');
  assert.deepEqual(pending, closed.after.backup, 'Backup inventory changed after completion');
  for (const name of pending) {
    assert(name.startsWith('.pending-') && retention.NAME.test(name.slice(9)), 'Unfinished retirement');
    const dir = archive + '/' + name;
    directory(dir);
    file(dir + '/manifest.json');
    const m = json(dir + '/manifest.json');
    assert.match(m.generation, require('../release-evidence').uuid);
    assert(m.format === files.FORMAT && m.generation !== base.generation &&
      /^\d{8}-\d{4}$/.test(m.latestSnapshot) && m.latestSnapshot < base.id, 'Unresolved backup for current edition');
  }
}

function free(folder) {
  const s = fs.statfsSync(folder);
  return bytes(bytes(s.bavail) * bytes(s.bsize));
}
function size(p) {
  const s = fs.lstatSync(p);
  assert(s.isFile() && s.size > 0 && fs.realpathSync(p) === p, 'Missing or unsafe capacity input');
  return bytes(s.size);
}

async function verifiedInventory(c, base, completed, proofOfRecovery, observed, last, work, archive, folder, jobs) {
  if (proofOfRecovery) require('./published-recovery').pending(c, proofOfRecovery, archive, work);
  else if (require('./reconciled-history').match(base))
    require('./reconciled-history').pending(c, base, archive, work);
  else if (require('./backup-only').match(base))
    require('./backup-only').pending(c, base, archive, work);
  else checkPending(c.root, base, archive, work.backup, observed.source);
  if (completed) {
    assert.equal(completed.packageId, base.id);
    const saved = proofOfRecovery ? proofOfRecovery.archive : json(completed.dir + '/candidate.json').archive;
    assert.deepEqual(saved, {
      folder, generation: base.generation, verifiedAt: last.verifiedAt, report: observed.backupRun,
      manifest: file(folder + '/manifest.json').sha256, proof: file(folder + '/VERIFIED.json').sha256,
      state: file(jobs + '/history/daily-backup-state.json').sha256,
    }, 'The last accepted backup evidence changed');
  }
  // Check the saved restore proof and required payload names. Full compressed-byte
  // verification remains in the backup and retirement workflows.
  const m = json(await regular(folder + '/manifest.json'));
  const proof = json(await regular(folder + '/VERIFIED.json'));
  for (const evidence of [m, proof])
    assert(!evidence.scope && !evidence.Simulation && !evidence.simulated, 'Scoped backup evidence');
  assert.equal(proof.manifestHash, files.digest(m));
  assert.deepEqual(
    [m.format, proof.format, m.generation, m.databaseHash, m.latestSnapshot, proof.databaseHash, proof.verifiedAt],
    [files.FORMAT, files.FORMAT, base.generation, base.database, base.id, base.database, last.verifiedAt],
  );
  assert.deepEqual([proof.status, proof.fullRestore, proof.reportMatches], ['PASS', true, true]);
  assert.equal(proof.audit.latest.snapshot_id, base.id);
  assert.deepEqual(proof.audit.errors, []);
  assert.deepEqual(proof.audit.pending_snapshots, []);
  return m;
}

async function measure(c, base, drive) {
  // The workflow pins the launcher sources. Check their actual paths and
  // permissions before allocating a request and again under the refresh owner.
  for (const name of ['daily.py', 'Refresh Job Feed.command']) {
    const launcher = path.join(c.root, 'launchers', name);
    assert(fs.realpathSync(launcher) === launcher && fs.statSync(launcher).isFile(), 'Invalid launcher: ' + name);
    fs.accessSync(launcher, fs.constants.R_OK | fs.constants.X_OK);
  }
  const scratch = await history.restoreScratch();
  const jobs = c.root + '/data/jobs';
  const db = jobs + '/history/jobs-history.duckdb';
  const archive = history.DRIVE + '/Public Job Feed Archives/daily-history-v1';
  const completed = require('./workflow').days(c.state).findLast(day => day.done || day.recovered);
  const proofOfRecovery = completed?.recovered?.proof;
  const observed = proofOfRecovery
    ? require('./published-recovery').history(c, base, proofOfRecovery)
    : require('./evidence').edition(c.root, base);
  const waived = observed.state === 'BACKUP_WAIVED' && require('./waived-backup').match(base);
  if (waived) assert(completed?.done && completed.packageId === base.id,
    'Complete the reviewed selection before requesting a replacement');
  else assert(observed.backupRun, 'Reconcile the last history operation and backup');
  const last = observed.report.LastVerified;
  const folder = last.folder;
  assert(path.dirname(folder) === archive && retention.NAME.test(path.basename(folder)));
  const dev = fs.statSync(c.root).dev;
  const externalDevice = fs.statSync(history.DRIVE).dev;
  history.validateDrive(drive, history.DRIVE, dev, externalDevice);
  assert.equal(drive.Writable, true);
  assert.equal(fs.statSync(folder).dev, externalDevice);
  assert(await files.managedRoot(archive), 'Missing backup owner');
  const work = await history.historyFiles({
    database: db,
    mount: history.DRIVE,
    stateFile: jobs + '/history/daily-backup-state.json',
  });
  assert.equal(work.journalHash, base.journal);
  assert(!work.temp.length && !work.prepared.length, 'Incomplete history work');
  const m = waived
    ? await require('./waived-backup').replacementInventory(c, base, completed, last, work)
    : await verifiedInventory(c, base, completed, proofOfRecovery, observed, last, work, archive, folder, jobs);
  assert.equal(m.fingerprint, files.digest(m.files.map(({ stored, storedHash, ...entry }) => entry)));
  const payloadFolder = waived ? require('./waived-backup').reviewed(c.root).review.pending : folder;
  directory(payloadFolder + '/payload');
  const names = new Set(fs.readdirSync(payloadFolder + '/payload', { withFileTypes: true })
    .filter(e => e.isFile()).map(e => 'payload/' + e.name));
  const members = new Map();
  let payload = 0;
  for (const part of m.files) {
    assert(/^payload\/\d{6}\.gz$/.test(part.stored) && names.delete(part.stored), 'Missing backup payload');
    assert(files.relative(part.path) && !members.has(part.path), 'Unexpected backup member');
    members.set(part.path, part);
    payload = bytes(payload + bytes(part.bytes));
  }
  const database = size(db);
  assert.equal(fs.lstatSync(db).nlink, 1, 'History has extra hard links');
  assert.equal(members.get('history/jobs-history.duckdb').bytes, database);
  assert.equal(members.get('history/jobs-history.duckdb').sha256, base.database);
  assert.equal(members.get('metadata/accepted-operation.json').sha256, base.journal);
  assert.equal(members.get('metadata/validation').sha256, base.validation);
  assert.equal(members.get('metadata/report').sha256, file(jobs + '/reports/jobs-history-report.md').sha256);
  const release = json(jobs + '/reports/release-run-summary.json');
  const consumer = json(jobs + '/consumers/job-finder/latest.json');
  const stem = jobs + '/public/public-job-feed-latest';
  assert(Number.isSafeInteger(release.RowCount) && release.RowCount > 0 && Number.isFinite(Date.parse(release.FeedGeneratedAt)));
  assert.deepEqual([release.State, release.RunId, consumer.source.inputPath,
    consumer.source.feedGeneratedAt, consumer.summary.scannedRows],
    ['VALIDATED', observed.source, stem + '.json', release.FeedGeneratedAt, release.RowCount],
    'Job Finder export and accepted release differ');

  const localPaths = [path.dirname(db), jobs + '/public', c.state, scratch];
  for (const p of localPaths) assert.equal(fs.statSync(p).dev, dev, 'Check history, reader and temporary volumes');
  const support = await replacementSupportBytes(db, c.root);
  const budget = await diskGuard(db);
  const view = require('./readers').head(c).m;
  assert.deepEqual([view.id, view.generation, view.journal], [base.id, base.generation, base.journal], 'Stale reader selection');
  const consumerKey = 'data/jobs/consumers/job-finder/latest.json';
  assert.equal(view.files[consumerKey], file(c.root + '/' + consumerKey).sha256, 'Changed Job Finder export');
  assert.equal(view.run, release.RunId, 'Reader is behind the release');
  let exportsBytes = 0;
  for (const [ext, hash] of [['json', view.feed], ['csv', view.fire]]) {
    const name = 'public-job-feed-latest.' + ext;
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(hash, release.Outputs[name]);
    const n = size(stem + '.' + ext);
    assert.equal(n, size(c.state + '/reader-cache-' + view.slot + '/' + name), 'Reader cache and export sizes differ');
    exportsBytes = bytes(exportsBytes + n);
  }
  return estimate({
    database, payload, exportsBytes, support,
    local: Math.min(bytes(budget.free_bytes), ...localPaths.map(free)),
    external: Math.min(bytes(drive.FreeSpace), free(folder)),
    working: budget.working_available_bytes,
  });
}

async function check(c, base, owner) {
  try {
    const probe = () => history.probeDrive(c.root);
    const drive = owner
      ? await require('../cooperative-history-exec').withHistoryWorkers(owner, probe)
      : await probe();
    if (!drive) return { state: 'BACKUP_REQUIRED', detail: 'Connect the configured drive before collection.' };
    // A replacement rechecks the mount before and after reading the pending files.
    const measureDrive = () => module.exports.measure(c, base, drive);
    const plan = owner
      ? await require('../cooperative-history-exec').withHistoryWorkers(owner, measureDrive)
      : await measureDrive();
    require('./admission').idle(c.root, owner);
    if (!plan.issues.length) return null;
    return { state: 'CAPACITY_REQUIRED', detail: plan.issues.join(', '), capacity: plan };
  } catch (error) {
    if (error.code === 'OWNED') throw error;
    return { state: 'PREFLIGHT_REQUIRED', detail: 'Check storage and recovery evidence. ' +
      error.message.slice(0, 350) };
  }
}
module.exports = { estimate, measure, check };
