'use strict';
// Private process. Use the same loader and v2 migration code as replay/history.js.
const fs = require('node:fs'),
  fsp = require('node:fs/promises'),
  assert = require('node:assert/strict');
const { sha, json } = require('../../lib/fixture-trend-contract');
const perf = require('../../lib/run-performance');
const access = require('../../lib/job-history-access');
const { fileHash } = require('../../lib/job-history-bounded-storage');
const purposes = [
  'prior live',
  'validate candidate',
  'before replacement',
  'rollback copy',
  'installed generation',
  'final audit',
];
const gates = {
  'retention.beforeUpdate': 'prior retention',
  backup: 'fingerprint lookup',
  'retention.afterBackup': 'final retention',
};
function measure(directory) {
  // P3.1 observers are scoped to a one-stage worker. Never patch the verifier or change concurrency.
  const spans = [],
    leases = [],
    walks = [];
  const original = perf.measure,
    lease = access.withLease,
    open = fsp.open;
  let walk;
  access.withLease = (db, fn, options) =>
    lease(
      db,
      async (key) => {
        const start = perf.tick();
        try {
          return await fn(key);
        } finally {
          leases.push({
            pid: process.pid,
            recovery: !!options?.recovery,
            borrowed: !!options?.lease,
            durationMs: perf.tick() - start,
          });
        }
      },
      options,
    );
  fsp.open = async (file, mode, ...rest) => {
    const handle = await open(file, mode, ...rest);
    if (mode === 'r' && walk && typeof file === 'string' && file.startsWith(directory + '/daily-')) {
      const read = handle.read.bind(handle),
        pass = walk;
      pass.files++;
      pass.first ??= perf.tick();
      handle.read = async (...args) => {
        const value = await read(...args);
        pass.bytes += value.bytesRead;
        pass.last = perf.tick();
        return value;
      };
    }
    return handle;
  };
  perf.measure = (name, action, metrics, results, outcome) => {
    const start = perf.tick(),
      parent = walk;
    if (gates[name]) {
      walk = { purpose: gates[name], files: 0, bytes: 0 };
      walks.push(walk);
    }
    // Keep synchronous functions synchronous.
    const finish = (status, value) => {
      const end = perf.tick();
      spans.push({
        Name: name,
        StartMs: start,
        EndMs: end,
        DurationMs: end - start,
        Status: status,
        PID: process.pid,
        PeakProcessRSSKiB: process.resourceUsage().maxRSS,
        Metrics: { ...metrics, ...(status === 'complete' ? perf.optional(() => results?.(value)) : {}) },
      });
      walk = parent;
    };
    const ok = (value) => {
        finish('complete', value);
        return value;
      },
      bad = (error) => {
        finish('failed');
        throw error;
      };
    let answer;
    try {
      answer = original(name, action, metrics, results, outcome);
    } catch (e) {
      return bad(e);
    }
    return answer?.then ? answer.then(ok, bad) : ok(answer);
  };
  let start = perf.tick();
  const take = (kind) => {
    const { Stages } = perf.summarize(start, perf.tick(), spans);
    const inspect = Stages.filter((s) => s.Name === 'history.inspect');
    const six =
      inspect.map((x) => x.Metrics.Database).join() ===
      'jobs-history.duckdb,prototype.duckdb,prototype.duckdb,before.duckdb,jobs-history.duckdb,jobs-history.duckdb';
    return {
      leases: [...leases],
      walks: walks.map(({ first, last, ...m }) => ({
        ...m,
        hashWindowMs: first == null ? null : last - first,
      })),
      inspections: inspect.map((x, i) => ({
        purpose: six
          ? purposes[i]
          : kind === 'bootstrap'
            ? 'fixture setup'
            : kind === 'backup' && inspect.length === 1
              ? 'audit accepted generation before retry'
              : null,
        ms: x.DurationMs,
        peakBytes: x.Metrics.WorkerPeakRSSBytes,
      })),
      stages: Stages.filter((s) =>
        /^backup|^retention|^history\.(audit|update|importPackage)$/.test(s.Name),
      ).map(({ Name, Status, DurationMs, Metrics }) => ({ Name, Status, DurationMs, Metrics })),
    };
  };
  let bootstrap = null;
  const report = (kind) => ({ ...take(kind), bootstrap });
  report.reset = () => {
    bootstrap = take('bootstrap');
    spans.length = leases.length = walks.length = 0;
    start = perf.tick();
  };
  return report;
}
async function history(c) {
  const { work, scenario, index, id, project, recovery, attemptId } = c;
  const database = work + '/history/jobs-history.duckdb',
    source = work + '/snapshots',
    mount = work + '/drive',
    stateFile = work + '/history/state.json';
  const directory = mount + '/Public Job Feed Archives/daily-history-v1';
  const timed = measure(directory),
    runtime = require('../../lib/job-history-runtime'),
    B = require('../../lib/daily-history-backup');
  const options = { database, project, source, mount, stateFile, runId: attemptId };
  const opt = { root: source, database };
  const fail = !index && !recovery;
  if (!fs.existsSync(database)) {
    assert(!index && !recovery);
    const { fixture, job, exported } = require('../test-job-history-lifecycle');
    const incoming = source + '/' + id,
      pending = work + '/incoming';
    fs.renameSync(incoming, pending);
    await fixture(source, '20000101-1200', [job], [exported]);
    await runtime.runHistory('build', { ...opt, format: 'v2' });
    fs.renameSync(pending, incoming);
    fs.mkdirSync(require('node:path').dirname(directory), { recursive: true });
    timed.reset();
  }
  const origin = await fileHash(database);
  if (recovery === 'journal') {
    const result = await require('../../lib/job-history-migration').recoverHistory(database);
    assert.equal(result.state, 'rolled_back');
    assert.equal(await fileHash(database), c.pending.before);
  }
  if (fail && scenario === 'interrupt-history') {
    await assert.rejects(
      runtime.runHistory('update', {
        ...opt,
        at: async (phase) => {
          if (phase === 'renamed') throw Error('SIMULATED interruption');
        },
      }),
      /SIMULATED interruption/,
    );
    assert.equal(json(database + '.history-operation.json').state, 'prepared');
    return { recover: 'journal', before: origin, reason: 'interrupted after replacement', metrics: timed() };
  }
  const drive = async () => ({ FreeSpace: 1024 ** 4 });
  const failures = ['backup-failure', 'capacity', 'drive-loss', 'disconnect', 'next-day'];
  let status;
  if (recovery === 'backup') {
    const journal = json(database + '.history-operation.json');
    assert.deepEqual(
      [journal.newHash, journal.id, origin],
      [c.pending.hash, c.pending.generation, c.pending.hash],
    );
    status = await B.backupOnly(options, { probeDrive: drive });
    assert.equal(status.Imported, 0);
    assert.equal(await fileHash(database), origin);
  } else {
    let calls = 0;
    const probeDrive = async () => {
      calls++;
      if (fail && ((scenario === 'disconnect' && calls >= 5) || scenario === 'drive-loss')) return null;
      return fail && scenario === 'capacity' ? { FreeSpace: 1 } : drive();
    };
    const createBackup = (opts) =>
      B.createBackup({
        ...opts,
        at: async (phase) => {
          if (fail && ['backup-failure', 'next-day'].includes(scenario) && phase === 'copied')
            throw Error('SIMULATED failed backup after import');
        },
      });
    status = await B.dailyHistory(options, { probeDrive, createBackup });
    assert.equal(status.History, 'PASS', status.Warnings.join(' '));
    assert.equal(status.Imported, 1);
    if (fail && failures.includes(scenario)) {
      assert.equal(status.Backup, scenario === 'drive-loss' ? 'SKIPPED' : 'FAILED');
      const journal = json(database + '.history-operation.json');
      assert.equal(journal.state, 'accepted');
      assert.equal(journal.newHash, await fileHash(database));
      const reason = status.Warnings.join(' ');
      assert.match(
        reason,
        scenario === 'capacity'
          ? /Insufficient space/
          : scenario === 'drive-loss'
            ? /not connected/
            : scenario === 'disconnect'
              ? /disconnected/
              : /SIMULATED/,
      );
      return {
        recover: 'backup',
        imports: 1,
        backup: status.Backup,
        hash: journal.newHash,
        generation: journal.id,
        metrics: timed(),
        reason,
      };
    }
  }
  assert.deepEqual([status.Backup, status.LatestSnapshot], ['PASS', id]);
  const pendingWarning = 'Pre-update retention stopped: Pending history recovery blocks retention';
  assert.deepEqual(status.Warnings, recovery === 'journal' ? [pendingWarning] : []);
  if (recovery !== 'backup') assert.deepEqual(status.Retention, { localRetired: [], externalRetired: [] });
  const { verifyBundle } = require('../../lib/history-backup-files');
  const folder = status.LastVerified.folder,
    bundle = await verifyBundle(folder);
  const validation = json(work + '/history/validation.json'),
    current = json(database + '.history-operation.json');
  assert.equal(current.state, 'accepted');
  assert.equal(validation.generation, current.id);
  assert.equal(current.newHash, await fileHash(database));
  assert.equal(current.newHash, bundle.databaseHash);
  assert.equal(bundle.generation, current.id);
  assert.equal(bundle.latestSnapshot, id);
  assert.deepEqual(
    [validation.status, validation.errors, validation.pending_snapshots, Number(validation.snapshots)],
    ['passed', [], [], index + 2],
  );
  assert(bundle.proof.fullRestore && bundle.proof.reportMatches);
  assert.equal(
    bundle.files.find((r) => r.path === 'snapshots/' + id + '/01_good_documentation_jobs.csv').sha256,
    c.previous.staging.sheet,
  );
  let negatives = 0;
  if (scenario === 'corrupt') {
    for (const name of [bundle.files[0].stored, 'VERIFIED.json']) {
      const target = folder + '/' + name,
        saved = fs.readFileSync(target);
      try {
        fs.appendFileSync(target, 'corrupt');
        await assert.rejects(verifyBundle(folder), /checksum|JSON/);
        negatives++;
      } finally {
        fs.writeFileSync(target, saved);
      }
    }
    assert.deepEqual(await verifyBundle(folder), bundle);
  }
  const metrics = timed(recovery);
  const records = Number(validation.latest.good_postings);
  assert.equal(records, c.previous.staging.records);
  const count = fs
    .readdirSync(directory)
    .filter((n) => require('../../lib/history-backup-retention').NAME.test(n)).length;
  assert.equal(count, index + 1);
  assert(!fs.existsSync(database + '.history-lock'));
  return {
    imports: status.Imported,
    backup: status.Backup,
    verified: count,
    restored: true,
    reportMatches: true,
    generation: current.id,
    snapshot: id,
    hash: current.newHash,
    metrics,
    negatives,
    records,
    retention: status.Retention ?? null,
    warnings: status.Warnings,
    workerPeakBytes: runtime.stats.worker_peak_rss_bytes,
  };
}
module.exports = { history };
