'use strict';
// Recorded history evidence is informational. It never authorizes a release or
// replaces discovery, external bundle verification or source hash checks.
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { uuid } = require('../release-evidence');
const { json, present } = require('../fixture-trend-contract');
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

function link(current, d, r = d) {
  for (const item of [d, r]) {
    assert(!item.scope && !item.Simulation && !item.simulated);
    assert.equal(item.History, 'PASS');
    assert.equal(item.LatestSnapshot, current.id);
    if ('Generation' in item) assert.equal(item.Generation, current.generation);
    if ('DatabaseHash' in item) assert.equal(item.DatabaseHash, current.database);
    assert(Date.parse(item.GeneratedAt) <= Date.now());
  }
  if (r !== d) {
    assert(['FAILED', 'SKIPPED'].includes(d.Backup));
    assert.equal(r.Mode, 'BACKUP_ONLY');
    assert(!r.RunType && !r.SourceRunId && !r.RepairOfRunId);
    if ('PackageRun' in r) assert.equal(r.PackageRun, current.id);
    assert.equal(r.Imported, 0);
    assert.deepEqual(r.Warnings, []);
    assert.match(r.RunId, uuid);
    assert(![d.RunId, d.SourceRunId, d.RepairOfRunId].includes(r.RunId));
    assert.equal(r.Generation, current.generation);
    assert.equal(r.DatabaseHash, current.database);
    assert(Date.parse(r.GeneratedAt) >= Date.parse(d.GeneratedAt));
  }
  assert(good(r.Backup));
  const b = r.LastVerified;
  assert.deepEqual(
    [b.status, b.snapshot, b.generation, b.databaseHash],
    [r.Backup, current.id, current.generation, current.database],
  );
  assert(Date.parse(b.verifiedAt) <= Date.parse(r.GeneratedAt));
  return b;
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
  const kind = d.RunType ?? 'REFRESH';
  const repair = kind === 'HISTORY_REPAIR',
    correction = kind === 'PACKAGE_CORRECTION';
  const source = repair ? d.RepairOfRunId : correction ? d.SourceRunId : d.RunId;
  if (
    !['REFRESH', 'PACKAGE_CORRECTION', 'HISTORY_REPAIR'].includes(kind) ||
    !uuid.test(source) ||
    !uuid.test(d.RunId) ||
    source !== refresh.RunId ||
    ((repair || correction) && (source === d.RunId || d.PackageRun !== id)) ||
    (!repair && d.RepairOfRunId != null) ||
    (!correction && d.SourceRunId != null) ||
    (d.PackageRun != null && d.PackageRun !== id) ||
    (d.Mode != null && d.Mode !== 'UPDATE_AND_BACKUP') ||
    refresh.Simulation ||
    refresh.simulated ||
    refresh.scope ||
    d.scope ||
    d.Simulation ||
    d.simulated ||
    !/^\d{8}-\d{4}$/.test(id)
  )
    return hold('MISMATCH');
  if (d.History !== 'PASS') return hold('HISTORY_INCOMPLETE', kind);
  if (!j || !v || !backupState) return hold('MISSING', kind);
  if (
    d.LatestSnapshot !== id ||
    d.Imported !== 1 ||
    j.state !== 'accepted' ||
    !uuid.test(j.id) ||
    !/^[a-f0-9]{64}$/.test(j.newHash) ||
    v.status !== 'passed' ||
    !isDeepStrictEqual(v.errors, []) ||
    !isDeepStrictEqual(v.pending_snapshots, []) ||
    v.generation !== j.id ||
    v.latest?.snapshot_id !== id ||
    v.continuity?.unresolved !== 0 ||
    (expected && (!['COMPLETE', 'FEED_COMPLETE'].includes(refresh.Status) || refresh.ExitCode !== 0)) ||
    (expected && (expected.id !== id || expected.database !== j.newHash || expected.generation !== j.id)) ||
    (correction &&
      (d.Generation !== j.id ||
        d.DatabaseHash !== j.newHash ||
        refresh.ExitCode !== 0 ||
        !['COMPLETE', 'FEED_COMPLETE'].includes(refresh.Status)))
  )
    return hold('MISMATCH', kind);
  const r = good(d.Backup) ? d : supplement;
  if (!r) return hold('BACKUP_REQUIRED', kind);
  try {
    const proof = link({ id, generation: j.id, database: j.newHash }, d, r);
    assert.equal(typeof proof.folder, 'string');
    assert(proof.folder && !proof.scope && !proof.Simulation && !proof.simulated);
    assert.deepEqual(proof, backupState.lastVerified);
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
module.exports = { resolve, recordedInputs, edition, link };
