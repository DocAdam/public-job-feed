'use strict';
// Recorded history evidence is informational. It never authorizes a release or
// replaces discovery, external bundle verification or source hash checks.
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { uuid, releaseFiles, releaseTrees } = require('../release-evidence');
const fs = require('node:fs');
const path = require('node:path');
const { directory, file, inventory, json, present, sha } = require('../fixture-trend-contract');
const good = (s) => ['PASS', 'UNCHANGED'].includes(s);

function recordedInputs(root) {
  const read = (name) => {
    const p = root + '/data/jobs/' + name + '.json';
    return present(p) ? json(p) : null;
  };
  return {
    journal: read('history/jobs-history.duckdb.history-operation'),
    validation: read('history/validation'),
    backupState: read('history/daily-backup-state'),
    supplement: read('reports/history-backup-only'),
  };
}

function marked(record) {
  return record.scope || record.Simulation || record.simulation || record.simulated;
}

function requireUnscoped(record) {
  assert(!marked(record), 'Scoped backup evidence');
}

function checkListingCount(value, count) {
  assert(Number.isSafeInteger(count) && count >= 0);
  assert(value === count || value === String(count), 'Listing count differs from selected package');
}

function checkArchiveScope(bundle, validation) {
  for (const record of [bundle, bundle.proof, bundle.proof.audit, validation]) requireUnscoped(record);
}

// A matching digest identifies the record. It cannot authorize a simulation.
function checkBackupState(state, verified) {
  requireUnscoped(state);
  assert.deepEqual(state.lastVerified, verified);
}

function requireUnscopedClosure(closure) {
  requireUnscoped(closure);
  requireUnscoped(closure.archive);
}

function matchesGeneration(report, generation, database) {
  return (!('Generation' in report) || report.Generation === generation)
    && (!('DatabaseHash' in report) || report.DatabaseHash === database);
}

// A legacy original can omit Mode. A backup-only operation never imports a package.
function importIdentity(d, id) {
  const kind = Object.hasOwn(d, 'RunType') ? d.RunType : 'REFRESH';
  const repair = kind === 'HISTORY_REPAIR',
    correction = kind === 'PACKAGE_CORRECTION';
  const source = repair ? d.RepairOfRunId : correction ? d.SourceRunId : d.RunId;
  if (
    !['REFRESH', 'PACKAGE_CORRECTION', 'HISTORY_REPAIR'].includes(kind) ||
    typeof source !== 'string' || !uuid.test(source) ||
    typeof d.RunId !== 'string' || !uuid.test(d.RunId) ||
    ((repair || correction) && (source === d.RunId || d.PackageRun !== id)) ||
    Object.hasOwn(d, 'RepairOfRunId') !== repair ||
    Object.hasOwn(d, 'SourceRunId') !== correction ||
    (Object.hasOwn(d, 'PackageRun') && d.PackageRun !== id) ||
    (Object.hasOwn(d, 'Mode') && d.Mode !== 'UPDATE_AND_BACKUP')
  ) return null;
  return { kind, source };
}

// Require an explicit time zone and retain the writer's millisecond precision.
function backupTime(value) {
  assert.match(value, /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/);
  const time = Date.parse(value);
  assert(Number.isFinite(time));
  // Date.parse can roll an impossible day into the next month.
  const day = value.slice(0, 10);
  assert.equal(new Date(day).toISOString().slice(0, 10), day);
  return time;
}

function link(current, d, r = d, source) {
  const identity = importIdentity(d, current.id);
  assert(identity && (source === undefined || identity.source === source), 'Invalid original backup operation');
  for (const item of [d, r]) {
    requireUnscoped(item);
    assert.equal(item.History, 'PASS');
    assert.equal(item.LatestSnapshot, current.id);
    assert(matchesGeneration(item, current.generation, current.database));
    assert(backupTime(item.GeneratedAt) <= Date.now());
  }
  if (r !== d) {
    assert(['FAILED', 'SKIPPED'].includes(d.Backup));
    assert.equal(r.Mode, 'BACKUP_ONLY');
    for (const key of ['RunType', 'SourceRunId', 'RepairOfRunId']) assert(!Object.hasOwn(r, key));
    if ('PackageRun' in r) assert.equal(r.PackageRun, current.id);
    assert.equal(r.Imported, 0);
    assert.deepEqual(r.Warnings, []);
    assert.match(r.RunId, uuid);
    assert(![d.RunId, d.SourceRunId, d.RepairOfRunId].includes(r.RunId));
    assert.equal(r.Generation, current.generation);
    assert.equal(r.DatabaseHash, current.database);
    assert(backupTime(r.GeneratedAt) > backupTime(d.GeneratedAt));
  }
  assert(good(r.Backup));
  const b = r.LastVerified;
  // The state and release hashes can agree on a simulated verification.
  requireUnscoped(b);
  // A report link alone can omit the folder. Saved backup verification requires it.
  if (Object.hasOwn(b, 'folder')) assert.equal(b.folder, path.resolve(b.folder), 'Invalid saved archive path');
  assert.deepEqual(
    [b.status, b.snapshot, b.generation, b.databaseHash],
    [r.Backup, current.id, current.generation, current.database],
  );
  assert(backupTime(b.verifiedAt) <= backupTime(r.GeneratedAt));
  return b;
}

// Follow the release receipt to the producer's selection record. Only
// historical checks can compare identities across mount epochs.
function releasedIntent(root, source, run, { historical = false } = {}) {
  requireUnscoped(run);
  assert.equal(run.RunId, source, 'Refresh run differs from the backup source');
  const op = run.OwnershipRelease.OperationId;
  assert.match(op, uuid);
  const ledger = root + '/operation-' + op;
  directory(ledger);
  file(ledger + '/released.json');
  const released = json(ledger + '/released.json');
  requireUnscoped(released);
  const recordedDevice = released.intent.device;
  const liveDevice = fs.statSync(root).dev;
  assert(Number.isSafeInteger(recordedDevice));
  if (!historical) assert.equal(recordedDevice, liveDevice);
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
  requireUnscoped(intent);
  assert.equal(intent.runId, op);
  assert.equal(intent.kind, 'refresh');
  assert.equal(intent.ownerPid, released.ownerPid);
  return { ledger, linked, intent, op, recordedDevice, liveDevice };
}

function releasedSelection(root, base, source, { linked, intent, op }) {
  const selected = linked('selection-ready', intent.selection);
  requireUnscoped(selected);
  assert.deepEqual([selected.root, selected.op, selected.id, selected.run, selected.simulated],
    [root, op, base.id, source, false]);
  return selected;
}

// The rolling and dated reports come from one writer. A retained producer
// record for this refresh rules out legacy replay, even if both reports agree.
function verifyLegacyRefresh(root, base, refresh) {
  assert(refresh.Status === 'COMPLETE' && !Object.hasOwn(refresh, 'OwnershipRelease') &&
    !Object.hasOwn(refresh, 'FeedOutcome'), 'Producer evidence contradicts legacy reports');
  assertNoOtherRefresh(root, refresh.RunId, { packageId: base.id });
}

// A second owner cannot claim the same run or its dated output. Without an
// owner link, also check for modern evidence before accepting a legacy report.
function assertNoOtherRefresh(root, source, { operation, request, packageId, beforeReport = false }) {
  let pendingOwner;
  const dated = root + '/data/jobs/reports/refresh-runs/' + source + '.json';
  const conflict = operation ? 'Competing refresh owner' : 'Producer evidence contradicts legacy reports';
  const unresolved = operation ? 'Unresolved refresh owner' : 'Resolve incomplete producer evidence before legacy setup';
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith('operation-') || !uuid.test(name.slice('operation-'.length))) continue;
    if (operation && name === 'operation-' + operation) continue;
    const ledger = root + '/' + name;
    directory(ledger);
    const read = key => {
      const path = ledger + '/' + key + '.json';
      if (!present(path)) return;
      file(path);
      const record = json(path);
      assert(record && typeof record === 'object' && !Array.isArray(record), unresolved);
      return record;
    };
    const terminal = read('refresh-complete');
    if (terminal) {
      assert(uuid.test(terminal.runId), unresolved);
      assert(terminal.runId !== source && !Object.hasOwn(terminal.outputs ?? {}, dated), conflict);
    }
    const plan = read('daily-plan');
    if (plan) {
      assert(uuid.test(plan.run), unresolved);
      if (plan.run === source || (request && plan.request === request)) {
        // The writer records one plan before it writes the first dated report.
        assert(beforeReport && !pendingOwner && !terminal, conflict);
        assert(plan.run === source && plan.request === request, conflict);
        for (const key of ['release-intent', 'released', 'recovery']) assert(!read(key), conflict);
        pendingOwner = name.slice('operation-'.length);
      }
    }
    const selected = read('selection-ready');
    if (selected) {
      assert(uuid.test(selected.run) && /^\d{8}-\d{4}$/.test(selected.id), unresolved);
      assert(selected.run !== source && selected.id !== packageId, conflict);
    }
    assert(read('history-backup-closure')?.runId !== source, conflict);
    // First setup must resolve unbound releases. A status check has a specific
    // daily request and must not inherit another day's pre-launch refusal.
    if (!request && !selected && !terminal) {
      assert(read('release-intent')?.kind !== 'refresh' && read('released')?.kind !== 'refresh', unresolved);
    }
  }
  return pendingOwner;
}

// The producer sealed the complete consumer inventory, including the original
// export time, in the same selection record as the canonical feed summary.
function verifyInitialRelease(root, base, source, run, watch = () => {}) {
  const proof = releasedIntent(root, source, run, { historical: true });
  const { recordedDevice, liveDevice, ledger, intent, op } = proof;
  const original = entry => {
    assert.equal(entry.device, liveDevice);
    return { ...entry, device: recordedDevice };
  };
  const verifyOwner = () => assertNoOtherRefresh(root, source, { operation: op, packageId: base.id });
  verifyOwner();
  const { selection, terminal, health } = releaseFiles(root, op, source);
  const identify = name => {
    watch(name);
    directory(path.dirname(name));
    return original(file(name));
  };
  const verifyTerminal = () => {
    const name = ledger + '/refresh-complete.json';
    watch(name);
    file(name);
    const record = json(name);
    requireUnscoped(record);
    assert.equal(record.runId, source);
    for (const report of terminal.slice(0, 2)) assert(Object.hasOwn(record.outputs, report), 'Missing refresh report');
    for (const [output, pin] of Object.entries(record.outputs)) {
      assert(terminal.includes(output), 'Unexpected refresh output');
      assert.deepEqual(identify(output), pin, 'Released refresh report changed');
    }
  };
  // Before daily enrollment the ordinary owner released accepted worker
  // outputs without a selection record. Never substitute this for a lost pin.
  if (!('selection' in intent)) {
    assert(!present(ledger + '/daily-plan.json') && !present(ledger + '/selection-ready.json'),
      'Missing selection in release intent');
    verifyTerminal();
    const outputs = require('../release-evidence').acceptedOutputs(root, op, intent.ownerPid, 'job-finder', identify);
    const consumer = 'data/jobs/consumers/job-finder/latest.json';
    assert.deepEqual(outputs, [{ [consumer]: identify(root + '/' + consumer) }], 'Released consumer changed');
    return verifyOwner;
  }
  const selected = releasedSelection(root, base, source, proof);
  const release = root + '/data/jobs/reports/release-run-summary.json';
  // Keep the required summary and consumer. Check all declared outputs, including
  // an absent optional report. Never follow a path supplied by the record alone.
  assert(Object.hasOwn(selected.outputs, release), 'Missing released feed summary');
  for (const [name, pin] of Object.entries(selected.outputs)) {
    assert(selection.includes(name) || name === health, 'Unexpected release output');
    watch(name);
    const observed = name === health && !present(name) ? null : identify(name);
    assert.deepEqual(observed, pin, name === release ? 'Released feed summary changed' : 'Released output changed');
  }
  if (Object.hasOwn(selected.outputs, ledger + '/refresh-complete.json')) verifyTerminal();
  const consumer = 'data/jobs/consumers';
  assert(Object.hasOwn(selected.trees, consumer), 'Missing released consumer');
  for (const [part, digest] of Object.entries(selected.trees)) {
    assert(releaseTrees.includes(part), 'Unexpected release directory');
    const dir = root + '/' + part;
    watch(dir);
    directory(dir);
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
      watch(path.join(entry.parentPath, entry.name));
    const tree = inventory(dir, root);
    for (const [key, entry] of Object.entries(tree)) {
      if (entry.targetIdentity) entry.targetIdentity = original(entry.targetIdentity);
      tree[key] = original(entry);
    }
    assert.equal(sha(JSON.stringify(tree)), digest,
      part === consumer ? 'Released consumer changed' : 'Released directory changed');
  }
  return verifyOwner;
}

function releasedClosure(root, base, source, run, options) {
  const proof = releasedIntent(root, source, run, options);
  const { ledger, linked } = proof;
  const selected = releasedSelection(root, base, source, proof);
  const closed = linked('history-backup-closure', selected.outputs[ledger + '/history-backup-closure.json']);
  requireUnscoped(closed);
  assert.deepEqual([closed.runId, closed.history, closed.generation.id, closed.generation.databaseHash, closed.after.journalHash],
    [source, 'PASS', base.generation, base.database, base.journal]);
  if (closed.archive) requireUnscoped(closed.archive);
  return closed;
}

function checkSavedClosure(input, b) {
  const hex = /^[0-9a-f]{64}$/;
  requireUnscopedClosure(input.closure);
  const { archive, generation, after, before, history, backup } = input.closure;
  assert.deepEqual([generation.id, generation.databaseHash, after.journalHash, history, backup],
    [b.generation, b.databaseHash, input.current.journal, 'PASS', b.status]);
  assert.deepEqual([archive.folder, archive.databaseHash, archive.fullRestore, archive.reportMatches],
    [b.folder, b.databaseHash, true, true]);
  for (const key of ['manifestHash', 'manifestFileHash', 'verificationHash', 'stateHash']) assert.match(archive[key], hex);
  assert(Number.isSafeInteger(archive.members) && archive.members > 0);
  const name = path.basename(b.folder);
  assert(after.archives.includes(name));
  if (b.status === 'UNCHANGED') {
    assert(before.archives.includes(name));
    assert.deepEqual(input.previous.bundle, { ...b, status: 'PASS' });
    const { stateHash, ...original } = input.previous.archive;
    assert.match(stateHash, hex);
    assert.deepEqual({ ...original, stateHash: archive.stateHash }, archive);
  } else {
    assert(!before.archives.includes(name));
  }
}

// A correction has its own operation. Its successful report alone does
// not establish that a new archive was made and fully restored.
function verifyInitialCorrection(root, base, history, watch) {
  if (history.kind !== 'PACKAGE_CORRECTION') return;
  // The dated reconciliation already checks its own pinned successor chain.
  if (require('./reconciled-history').match(base)) return;
  const { report, run } = history;
  const dir = root + '/operation-' + run;
  const name = dir + '/history-backup-closure.json';
  try {
    for (const p of [dir, name, dir + '/released.json', dir + '/release-intent.json',
      dir + '/recovery.json', dir + '/release-failed.json']) watch(p);
    directory(dir);
    const receipt = require('./history-sequence').released(dir, run, 'maintenance');
    requireUnscoped(receipt);
    requireUnscoped(json(dir + '/release-intent.json'));
    file(name);
    const closure = json(name);
    assert.equal(closure.runId, run);
    assert.deepEqual(closure.status, file(root + '/data/jobs/reports/daily-history-backup.json'));
    checkSavedClosure({ closure, current: base }, report.LastVerified);
    assert.equal(closure.archive.stateHash, file(root + '/data/jobs/history/daily-backup-state.json').sha256);
  } catch (cause) {
    throw new Error('Reconcile correction proof before reader initialization', { cause });
  }
}

// kind identifies the producer. state describes recovery, never publication.
function resolve(data, expected) {
  const {
    historyBackup: d,
    refreshRun: refresh,
    packageRun: id,
    journal: j,
    validation: v,
    backupState,
    supplement,
  } = data;
  const hold = (state, kind = null) => ({
    state,
    kind,
    original: kind ? (d?.Backup ?? null) : null,
    report: null,
  });
  if (!refresh || !d || !id) return hold('MISSING');
  const identity = importIdentity(d, id);
  if (!identity) return hold('MISMATCH');
  const { kind, source } = identity;
  const correction = kind === 'PACKAGE_CORRECTION';
  if (
    source !== refresh.RunId ||
    marked(refresh) ||
    marked(d) ||
    !/^\d{8}-\d{4}$/.test(id)
  )
    return hold('MISMATCH');
  const selectedJournal = j && j.state === 'accepted' && uuid.test(j.id) && /^[a-f0-9]{64}$/.test(j.newHash)
    && (!expected || (expected.id === id && expected.database === j.newHash && expected.generation === j.id));
  // A correction can explain a history failure only for the generation it identifies.
  if (correction) {
    if (!j) return hold('MISSING', kind);
    if (!selectedJournal || d.Generation !== j.id || d.DatabaseHash !== j.newHash) return hold('MISMATCH', kind);
  }
  if (d.History !== 'PASS') return hold('HISTORY_INCOMPLETE', kind);
  if (!j || !v || !backupState) return hold('MISSING', kind);
  if (
    !selectedJournal ||
    d.LatestSnapshot !== id ||
    d.Imported !== 1 ||
    marked(v) ||
    v.status !== 'passed' ||
    !isDeepStrictEqual(v.errors, []) ||
    !isDeepStrictEqual(v.pending_snapshots, []) ||
    v.generation !== j.id ||
    v.latest?.snapshot_id !== id ||
    v.continuity?.unresolved !== 0 ||
    ((expected || correction) && (!['COMPLETE', 'FEED_COMPLETE'].includes(refresh.Status) || refresh.ExitCode !== 0))
  )
    return hold('MISMATCH', kind);
  if (!good(d.Backup) && !['FAILED', 'SKIPPED'].includes(d.Backup)) return hold('MISMATCH', kind);
  // An importing correction cannot reuse a previous archive or borrow a
  // later backup-only result. Earlier failed reports can retain warnings.
  if (correction && d.Backup !== 'PASS') return hold('MISMATCH', kind);
  const r = good(d.Backup) ? d : supplement;
  if (!r) return hold(matchesGeneration(d, j.id, j.newHash) ? 'BACKUP_REQUIRED' : 'MISMATCH', kind);
  try {
    assert.deepEqual(r.Warnings, []);
    // Older unversioned records can omit the operations list.
    if ('operations' in backupState || 'version' in backupState) {
      assert(Array.isArray(backupState.operations));
      assert(backupState.operations.every(op => ['owned', 'retired'].includes(op.state)));
    }
    const proof = link({ id, generation: j.id, database: j.newHash }, d, r);
    assert.equal(typeof proof.folder, 'string');
    checkBackupState(backupState, proof);
  } catch {
    return hold('MISMATCH', kind);
  }
  return {
    state: r === d ? 'RECORDED' : 'RECOVERED',
    kind,
    source,
    run: d.RunId,
    original: d.Backup,
    ...(r !== d && {
      originalStatus: refresh.Status,
      effectiveBackup: r.Backup,
      verifiedAt: r.LastVerified.verifiedAt,
    }),
    id,
    generation: j.id,
    backupRun: r.RunId,
    report: r,
  };
}

function edition(root, base) {
  const waiver = require('./waived-backup');
  if (waiver.match(base)) return waiver.check(root, base).history;
  const recovery = require('./reconciled-history');
  if (recovery.match(base)) return recovery.edition(root, base);
  const supplement = require('./backup-only');
  if (supplement.match(base)) return supplement.check(root, base).history;
  const p = root + '/data/jobs/reports/';
  return resolve(
    {
      ...recordedInputs(root),
      packageRun: base.id,
      historyBackup: json(p + 'daily-history-backup.json'),
      refreshRun: json(p + 'refresh-run.json'),
    },
    base,
  );
}
module.exports = {
  resolve, recordedInputs, edition, link, releasedClosure, verifyInitialRelease, verifyLegacyRefresh, assertNoOtherRefresh,
  verifyInitialCorrection, checkSavedClosure,
  requireUnscoped, requireUnscopedClosure, checkArchiveScope, checkBackupState, checkListingCount,
};
