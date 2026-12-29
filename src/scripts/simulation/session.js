'use strict';
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  path = require('node:path');
const { randomUUID } = require('node:crypto'),
  { setTimeout: wait } = require('node:timers/promises');
const { withOperation } = require('../../lib/cooperative-operation');
const { record, file } = require('../../lib/fixture-trend-contract');
const {
  runDir,
  privateDir,
  read,
  save,
  digest,
  inventory,
  labels,
  version,
  inputs,
  plan,
} = require('./contract');
const { execute } = require('./process');
const active = ['RUNNING', 'PAUSED', 'STOPPING', 'STARTING'];
const now = () => new Date().toISOString();
const eventFile = (dir) => dir + '/events.jsonl';
const times = () => ({
  externalWaitMs: null,
  approvalCreatedAt: null,
  approvalDeliveredAt: null,
  operatorResponseMs: null,
  decisionReadyMs: null,
  verifiedPublicationMs: null,
});
function get(dir) {
  const current = read(dir + '/status.json');
  assert.equal(current.runId, path.basename(dir));
  assert.equal(current.version, version);
  assert.match(current.ownership, /^[a-f0-9-]{36}$/);
  return current;
}
function signal(id, action) {
  const dir = runDir(id),
    s = get(dir);
  assert(active.includes(s.status), 'No active owner. Use resume for a verified stop.');
  assert(
    action === 'cancel' ||
      (action === 'pause' && s.status === 'RUNNING') ||
      (action === 'continue' && s.status === 'PAUSED'),
    'Invalid command for this state',
  );
  const owner = read(dir + '/owner/operation.lock');
  assert.equal(owner.runId, s.ownership);
  assert.equal(owner.pid, s.pid);
  record(dir + '/' + action + '-' + s.ownership + '.json', { action, owner: s.ownership });
  return { runId: id, requested: action, status: s.status };
}
function inspect(id, events = false) {
  const dir = runDir(id),
    s = get(dir);
  if (active.includes(s.status)) {
    try {
      const owner = read(dir + '/owner/operation.lock');
      assert.equal(owner.runId, s.ownership);
      assert.equal(owner.pid, s.pid);
      process.kill(s.pid, 0);
      s.currentMs = s.startedStage ? Date.now() - Date.parse(s.startedStage) : null;
      s.elapsedMs = s.wallMs + Math.max(0, Date.now() - Date.parse(s.updated));
    } catch {
      s.status = 'INTERRUPTED';
      s.warning = 'Owner uncertain. Preserve this directory. Start a fresh simulation.';
    }
  }
  if (['COMPLETE', 'HELD', 'STOPPED', 'RECOVERY_REQUIRED'].includes(s.status)) {
    try {
      verifySeal(dir, s);
    } catch {
      s.status = 'INTERRUPTED';
      s.warning = 'Missing or changed close record. Preserve evidence and start a new simulation.';
    }
  }
  if (events)
    s.events = fs.readFileSync(eventFile(dir), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  return s;
}
function verifySeal(dir, s) {
  const saved = read(dir + '/sealed-' + s.ownership + '.json');
  assert.equal(saved.status, digest(s), 'State changed after checkpoint');
  assert.equal(saved.events, file(eventFile(dir)).sha256, 'Event history changed');
  const release = dir + '/owner/operation-' + s.ownership + '/released.json';
  assert.equal(saved.release, file(release).sha256, 'Missing or changed release');
  assert.equal(read(release).runId, s.ownership);
}
function validateCheckpoint(dir, s) {
  verifySeal(dir, s);
  assert.deepEqual(s.inputs, inputs(s.plan), 'Changed code or fixture. Start a new simulation.');
  assert.deepEqual(
    s.checkpoint,
    inventory(privateDir(dir + '/work')),
    'Checkpoint files differ. Start a new simulation.',
  );
  assert(!fs.existsSync(dir + '/tmp'), 'Worker scratch remains');
}
function aggregate(s) {
  const reports = s.completed.map((x) => x.result);
  const count = (key) => reports.reduce((n, r) => n + (r[key] || 0), 0);
  const imports = count('imports') + s.failures.reduce((n, x) => n + (x.imports || 0), 0);
  const accepted = new Set([...reports, ...s.failures].filter((x) => x.generation).map((x) => x.generation));
  const editions = accepted.size;
  return {
    collections: s.completed.filter((x) => x.stage === 'collect').length,
    recordedInputs: s.plan.source ? s.completed.filter((x) => x.stage === 'staging').length : 0,
    editions,
    imports,
    backups: reports.filter((x) => x.backup === 'PASS').length,
    focusedRegressions: count('focusedRegression'),
    ordinaryProductionSuites: 0,
    reused: count('reused'),
    newApprovedCorrectionDecisions:
      count('decisionRequests') + reports.filter((x) => x.requiresDecision).length,
    repeatAlerts: count('remainingAlerts'),
    additionalImports: Math.max(0, imports - count('focusedRegression')),
    recoveryAttempts: s.completed.filter((x) => x.metrics.recoveryMs != null).length,
  };
}
async function session(id, options, report = () => {}) {
  const fresh = !id;
  id ||= randomUUID();
  const spec = fresh ? plan(options) : null;
  if (fresh) {
    const space = fs.statfsSync('/private/tmp');
    assert(
      space.bavail * space.bsize >= 1024 ** 3,
      'Less than 1 GiB available in local scratch. Preserve existing evidence.',
    );
  }
  let s, fingerprint;
  if (fresh) {
    try {
      fingerprint = inputs(spec);
    } catch (e) {
      throw Error('COVERAGE_GAP during input verification. ' + e.message);
    }
  }
  const dir = runDir(id, fresh);
  if (fresh) {
    s = {
      version,
      runId: id,
      simulation: true,
      authority: false,
      plan: spec,
      inputs: fingerprint,
      status: 'STARTING',
      created: now(),
      drafts: [],
      gaps: [
        ...(spec.source ? ['Saved package starts at staging. No provider, index or merge.'] : []),
        'No live network, personal approval, publication or physical storage test.',
        'Selected checks only. No ordinary release.',
      ],
      wallMs: 0,
      workerMs: 0,
      pauseMs: 0,
      attempts: 0,
      sequence: 0,
      completed: [],
      failures: [],
      pending: structuredClone(spec.schedule),
      ...times(),
    };
    privateDir(dir + '/owner', true);
    privateDir(dir + '/work', true);
  } else {
    s = get(dir);
    assert(
      ['STOPPED', 'RECOVERY_REQUIRED'].includes(s.status),
      'Resume requires a verified stop or a known recovery point',
    );
    assert(
      !options.from || s.pending[0].stage === options.from,
      'Requested start does not match verified next stage',
    );
  }
  for (const key of ['pause-after', 'stop-after'])
    if (options[key])
      assert(
        s.pending.some((t) => t.stage === options[key]),
        'Unknown or unavailable boundary ' + options[key],
      );
  // A stale request must not create an abandoned writer claim. Repeat this
  // check under ownership below to catch changes during acquisition.
  if (!fresh) validateCheckpoint(dir, s);
  const begin = performance.now(),
    beforeWall = s.wallMs;
  const ownerRoot = privateDir(dir + '/owner');
  const emit = (type, details = {}) => {
    const event = {
      version,
      sequence: ++s.sequence,
      runId: id,
      attemptId: s.attemptId ?? null,
      scenario: s.plan.scenario,
      fixture:
        s.plan.source ||
        (['registered', 'incidents'].includes(s.plan.scenario) ? s.plan.scenario : 'synthetic-lever'),
      configuration: s.inputs.configuration,
      code: s.inputs.code.feed.runtime,
      site: s.inputs.code.site.runtime,
      at: now(),
      type,
      virtualTime: s.current?.time ?? null,
      stage: s.current?.stage ?? null,
      ...details,
    };
    fs.appendFileSync(eventFile(dir), JSON.stringify(event) + '\n', {
      flag: fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_CREAT | fs.constants.O_WRONLY,
      mode: 0o600,
    });
    s.updated = event.at;
    s.wallMs = beforeWall + performance.now() - begin;
    save(dir + '/status.json', s);
    report(event);
  };
  let final = 'FAILED',
    started = false;
  try {
    const refused = await withOperation(ownerRoot, 'refresh', async (owner) => {
      if (!fresh) {
        try {
          assert.deepEqual(get(dir), s);
          validateCheckpoint(dir, s);
        } catch (error) {
          // No worker or stage has started. Let the normal owner release its claim
          // before surfacing a stale request. A release fault takes precedence.
          return { error };
        }
      }
      started = true;
      s.ownership = owner.runId;
      s.pid = process.pid;
      const requested = (action) => dir + '/' + action + '-' + owner.runId + '.json';
      const has = (action) => fs.existsSync(requested(action));
      const consume = (action) => {
        if (!has(action)) return false;
        const target = requested(action);
        assert.deepEqual(read(target), { action, owner: owner.runId });
        fs.unlinkSync(target);
        return true;
      };
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.on('SIGINT', cancel);
      process.on('SIGTERM', cancel);
      const timer = setInterval(() => {
        if (has('cancel')) cancel();
      }, 75);
      const cancelled = () => controller.signal.aborted || has('cancel');
      const runStart = performance.now();
      const waiting = async () => {
        s.status = 'PAUSED';
        const start = performance.now(),
          marker = inventory(dir + '/work');
        assert.deepEqual(marker, s.checkpoint);
        emit('paused', { checkpoint: marker });
        while (!cancelled() && !consume('continue')) await wait(100);
        if (cancelled()) return;
        owner.verify();
        assert.deepEqual(inputs(s.plan), s.inputs);
        assert.deepEqual(inventory(dir + '/work'), marker);
        s.pauseMs += performance.now() - start;
        s.status = 'RUNNING';
        emit('continued');
      };
      try {
        s.status = 'RUNNING';
        emit(fresh ? 'run-start' : 'resume', { owner: owner.runId, inputs: s.inputs });
        let autoPause = options['pause-after'];
        while (s.pending.length) {
          if (cancelled()) {
            final = 'CANCELLED';
            break;
          }
          owner.verify();
          s.current = { ...s.pending[0] };
          s.attemptId = randomUUID();
          s.attempts++;
          const previous = Object.fromEntries(
            s.completed.filter((x) => x.index === s.current.index).map((x) => [x.stage, x.result]),
          );
          const task = {
            ...s.current,
            previous,
            mode: s.plan.mode,
            scenario: s.plan.scenario,
            source: s.plan.source,
            attemptId: s.attemptId,
            attempt: s.repair ? 2 : 1,
            recovery: s.repair?.recover,
            pending: s.repair,
          };
          const coverage =
            labels[task.stage] +
            (task.stage === 'staging' ? (task.source ? ' / saved review' : ' / simulated URL service') : '');
          s.startedStage = now();
          s.worker = null;
          const start = performance.now();
          emit('stage-start', { coverage, attempt: task.attempt, day: task.index + 1 });
          const startWorker = (pid, suite) => {
            s.worker = { pid, suite };
            emit('worker-start', s.worker);
          };
          const run = task.stage === 'registered' ? require('./registered').registered : execute;
          const entry = await run(dir, task, startWorker, AbortSignal.any([controller.signal, owner.signal]));
          assert(entry.drained);
          s.lastWorker = { pid: entry.pid ?? null, drained: entry.drained };
          s.worker = null;
          s.startedStage = null;
          const elapsed = performance.now() - start;
          s.workerMs = entry.durationMs == null ? null : s.workerMs + entry.durationMs;
          const { result } = entry;
          const marker = inventory(dir + '/work');
          const metrics = {
            elapsedMs: elapsed,
            workerMs: entry.durationMs ?? null,
            cpu: entry.cpu ?? null,
            peakKiB: entry.peakKiB ?? null,
            records: result.records ?? null,
            filesRead: null,
            bytesRead: null,
            filesWritten: null,
            bytesWritten: null,
            ...entry.io,
            retainedBytes: marker.bytes,
            retainedFiles: marker.count,
            temporaryBytes: entry.temporaryBytes ?? null,
            recoveryMs: s.repair ? elapsed : null,
          };
          const outcome = {
            ...s.current,
            attemptId: s.attemptId,
            attempt: task.attempt,
            result,
            metrics,
            coverage,
            drained: true,
          };
          s.checkpoint = marker;
          if (result.recover) {
            assert(!s.repair, 'Recovery failed. Restart from clean inputs.');
            s.repair = result;
            s.failures.push({ ...result, stage: task.stage, attemptId: task.attemptId });
            s.summary = aggregate(s);
            if (s.plan.scenario === 'next-day') {
              // The accepted generation remains the prior day's. Advance the retry clock only.
              const nextDay = s.pending.find((t) => t.index === task.index + 1);
              for (const step of s.pending.filter((t) => t.index === task.index)) step.time = nextDay.time;
            }
            emit('stage-interrupted', outcome);
            if (!options['auto-recover'] || options['stop-after'] === task.stage) {
              final = 'RECOVERY_REQUIRED';
              break;
            }
            if (consume('pause') || autoPause === task.stage) {
              autoPause = null;
              await waiting();
            }
            assert.deepEqual(inputs(s.plan), s.inputs);
            assert.deepEqual(inventory(dir + '/work'), marker);
            owner.verify();
            continue;
          }
          s.repair = null;
          s.completed.push(outcome);
          s.pending.shift();
          s.summary = aggregate(s);
          if (result.inbox) emit('simulated-review', result.inbox);
          if (result.gap && !s.gaps.includes(result.gap)) s.gaps.push(result.gap);
          if (task.stage === 'preview') {
            const atMs = beforeWall + performance.now() - begin;
            s.drafts.push({ day: task.index + 1, atMs, quality: result.quality, holds: result.qualityHolds });
            s.toReviewDraftMs ??= atMs;
            if (result.quality === 'DRAFT_ONLY') s.decisionReadyMs ??= atMs;
          }
          emit(result.expectedHold ? 'stage-held' : 'stage-complete', outcome);
          if (cancelled()) {
            final = 'CANCELLED';
            break;
          }
          if (result.expectedHold) {
            final = 'HELD';
            break;
          }
          if (s.pending.length && options['stop-after'] === task.stage) {
            final = 'STOPPED';
            break;
          }
          if (consume('pause') || autoPause === task.stage) {
            autoPause = null;
            await waiting();
          }
          if (cancelled()) {
            final = 'CANCELLED';
            break;
          }
        }
        if (!s.pending.length && final === 'FAILED') {
          const n = s.plan.days;
          if (s.plan.schedule.at(-1).stage === 'preview') {
            assert.deepEqual(
              [s.summary.editions, s.summary.imports, s.summary.backups, s.summary.focusedRegressions],
              [n, n, n, n],
            );
            assert.equal(s.summary.collections, s.plan.source ? 0 : n);
          }
          final = 'COMPLETE';
        }
        assert.deepEqual(inputs(s.plan), s.inputs, 'Runtime or fixture changed during run');
      } catch (e) {
        s.error = e.message.slice(0, 1800);
        s.closure = e.evidence ?? null;
        final = cancelled() && e.evidence?.drained ? 'CANCELLED' : 'FAILED';
        if (e.evidence && !e.evidence.drained) throw e;
      } finally {
        clearInterval(timer);
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
        if (final === 'CANCELLED') s.closure ??= s.lastWorker || { pid: null, drained: true };
        s.lockHeldMs = performance.now() - runStart;
        if (s.worker)
          emit(final === 'CANCELLED' ? 'stage-cancelled' : 'stage-failed', {
            message: s.error,
            closure: s.closure,
          });
        s.status = 'STOPPING';
        emit('closing', { outcome: final, closure: s.closure, lockHeldMs: s.lockHeldMs });
      }
    });
    if (refused) throw refused.error;
  } catch (e) {
    if (!started) throw e;
    final = 'FAILED';
    s.error = e.message.slice(0, 1800);
  }
  const release = ownerRoot + '/operation-' + s.ownership + '/released.json';
  if (!fs.existsSync(release) || fs.existsSync(ownerRoot + '/operation.release')) final = 'FAILED';
  if (fs.existsSync(dir + '/cancel-' + s.ownership + '.json') && final !== 'FAILED') final = 'CANCELLED';
  if (final === 'CANCELLED') s.closure ??= s.lastWorker || { pid: null, drained: true };
  s.status = final;
  s.worker = null;
  s.startedStage = null;
  s.summary = aggregate(s);
  s.closedAt = now();
  if (final === 'COMPLETE' && !options.keep) {
    // Retain decisions, timings and hashes. Only disposable worker output is removed.
    const tree = privateDir(dir + '/work');
    assert.deepEqual(inventory(tree), s.checkpoint);
    fs.rmSync(tree, { recursive: true });
    s.disposed = true;
    if (s.plan.scenario === 'registered') fs.rmSync(privateDir(dir + '/suite'), { recursive: true });
  }
  emit('run-end', { status: final, summary: s.summary, error: s.error });
  if (['STOPPED', 'RECOVERY_REQUIRED', 'COMPLETE', 'HELD'].includes(final))
    record(dir + '/sealed-' + s.ownership + '.json', {
      status: digest(s),
      events: file(eventFile(dir)).sha256,
      release: file(release).sha256,
    });
  return s;
}
module.exports = { get, inspect, signal, session };
