'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process'),
  { setTimeout: wait } = require('node:timers/promises');
const { runDir, plan, project, read } = require('./contract');
const { inspect, signal } = require('./session');
const { groupAlive } = require('../../lib/fixture-entry-one-process');
const cli = project + '/src/scripts/gdj-simulate.js';
process.umask(0o077);
function call(code, ...args) {
  const r = spawnSync(process.execPath, [cli, ...args, '--json'], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, code, r.error?.message || r.stderr || r.stdout.slice(-1800));
  return code === 1 ? r.stderr : JSON.parse(r.stdout);
}
async function active(args, act, exit) {
  const p = spawn(process.execPath, [cli, 'start', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '',
    out = '',
    id;
  p.stderr.on('data', (x) => {
    err += x;
    id ||= err.match(/^([0-9a-f-]+) run-start/m)?.[1];
  });
  p.stdout.on('data', (x) => (out += x));
  const done = new Promise((resolve) => p.once('close', resolve));
  const until = async (predicate) => {
    for (let i = 0; i < 800; i++) {
      if (id) {
        const s = inspect(id);
        if (predicate(s)) return s;
      }
      if (p.exitCode !== null) break;
      await wait(50);
    }
    assert.fail('Unreached control point ' + err.slice(-1000));
  };
  try {
    await act(until);
    await until((s) => !['STARTING', 'RUNNING', 'PAUSED', 'STOPPING'].includes(s.status));
    assert.equal(await done, exit, err + out);
    const observed = call(0, 'inspect', id);
    assert.equal(observed.events.at(-1).status, observed.status);
    return observed;
  } finally {
    if (p.exitCode === null && id) {
      try {
        signal(id, 'cancel');
      } catch {}
      await done;
    }
  }
}
test('configuration bounds, calendar and unavailable packages', () => {
  assert.throws(() => runDir('../'), /UUID/);
  for (const days of [0, 0.5, 6, -1]) assert.throws(() => plan({ days }));
  assert.throws(() => plan({ scenario: 'unknown' }));
  assert.match(call(1, 'start', '--package', '20000102-0001'), /COVERAGE_GAP.*20000102-0001/);
  assert.match(call(1, 'start', '--package', '2026-12-16'), /20261216-0615.*20261216-0716/);
  assert.match(call(1, 'start', '--from', 'preview'), /verified stage/);
  assert.equal(plan({ days: 2, clock: '2026-03-07T12:15:00.000Z' }).schedule.at(-1).id, '20260308-0715');
});
test('observe, pause, continue, stop and resume only the next verified stage', async (t) => {
  const r = await active(
    ['--stop-after', 'merge'],
    async (until) => {
      const s = await until((x) => x.status === 'RUNNING' && x.current);
      assert.ok(s.pending.length);
      signal(s.runId, 'pause');
      const paused = await until((x) => x.status === 'PAUSED');
      const display = call(0, 'status', s.runId);
      assert.equal(display.status, 'PAUSED');
      assert.ok(display.completed.length > 0 && display.completed.at(-1).metrics.records > 0);
      assert.deepEqual(display.checkpoint, paused.checkpoint);
      assert.equal(call(0, 'continue', s.runId).requested, 'continue');
    },
    2,
  );
  assert.equal(r.status, 'STOPPED');
  assert.equal(r.pending[0].stage, 'staging');
  assert(r.pauseMs > 0);
  assert.match(call(1, 'resume', r.runId, '--from', 'preview'), /does not match/);
  const next = call(2, 'resume', r.runId, '--from', 'staging', '--stop-after', 'regression');
  assert.deepEqual(
    next.completed.map((t) => t.stage),
    ['collect', 'index', 'merge', 'staging', 'regression'],
  );
  assert.equal(next.summary.collections, 1);
  assert.equal(next.summary.focusedRegressions, 1);
  assert.notEqual(next.ownership, r.ownership);
  const dir = runDir(r.runId);
  fs.writeFileSync(dir + '/work/unexpected', 'isolated damage', { flag: 'wx' });
  assert.match(call(1, 'resume', r.runId), /Checkpoint files differ/);
  assert(fs.existsSync(dir + '/work/unexpected'));
  t.diagnostic('control exercise ' + r.runId);
});
test('cancel a running history worker and preserve closure evidence', async (t) => {
  const r = await active(
    [],
    async (until) => {
      const s = await until((x) => x.current?.stage === 'history' && x.worker?.pid);
      await wait(600);
      assert(groupAlive(s.worker.pid));
      assert.equal(call(0, 'cancel', s.runId).requested, 'cancel');
    },
    130,
  );
  assert.equal(r.status, 'CANCELLED');
  assert.equal(r.closure.drained, true);
  assert(!groupAlive(r.closure.pid));
  assert.equal(
    r.completed.some((x) => x.stage === 'preview'),
    false,
  );
  assert(fs.existsSync(runDir(r.runId) + '/work'));
  assert.match(call(1, 'resume', r.runId), /verified stop/);
  t.diagnostic('cancelled ' + r.runId + ' pid ' + r.closure.pid);
});
test('a paused worker cannot continue with changed inputs', async () => {
  const r = await active(
    ['--pause-after', 'collect'],
    async (until) => {
      const s = await until((x) => x.status === 'PAUSED');
      fs.writeFileSync(runDir(s.runId) + '/work/changed', 'fixture', { flag: 'wx' });
      signal(s.runId, 'continue');
    },
    1,
  );
  assert.equal(r.status, 'FAILED');
  assert.equal(r.summary.imports, 0);
});
test('planner, concurrent owners, historical editions and reconciliation', () => {
  const r = call(0, 'start', '--scenario', 'incidents');
  assert.equal(r.status, 'COMPLETE');
  const x = r.completed[0].result;
  assert.equal(x.outcomes.duplicate, 'DUPLICATE');
  assert.equal(x.outcomes.maintenance, 'blocked');
  assert.equal(x.replacements.length, 4);
  assert.equal(x.dispatches, 0);
  assert.match(call(1, 'resume', r.runId), /verified stop/);
  const dir = runDir(r.runId);
  fs.appendFileSync(dir + '/events.jsonl', '{}\n');
  assert.equal(inspect(r.runId).status, 'INTERRUPTED');
  assert.match(call(1, 'compare', r.runId, r.runId), /Incomplete simulation/);
});
for (const scenario of ['rate-limit', 'empty', 'expired', 'missing', 'contradictory', 'material']) {
  test('hold ' + scenario + ' before history and delivery', () => {
    const r = call(2, 'start', '--scenario', scenario);
    assert.equal(r.status, 'HELD');
    assert.equal(r.summary.imports, 0);
    assert.equal(
      r.summary.newApprovedCorrectionDecisions,
      ['material', 'contradictory'].includes(scenario) ? 1 : 0,
    );
    assert.equal(r.verifiedPublicationMs, null);
  });
}
test('verified restart after backup failure imports nothing on retry', (t) => {
  const before = call(3, 'start', '--scenario', 'backup-failure');
  assert.equal(before.status, 'RECOVERY_REQUIRED');
  assert.equal(before.summary.imports, 1);
  assert.equal(before.summary.backups, 0);
  const next = call(0, 'resume', before.runId, '--from', 'history');
  assert.equal(next.status, 'COMPLETE');
  const h = next.completed.find((x) => x.stage === 'history');
  assert.equal(h.result.imports, 0);
  assert(h.metrics.recoveryMs > 0);
  assert.equal(before.repair.hash, h.result.hash);
  assert.equal(before.repair.generation, h.result.generation);
  assert.deepEqual([next.summary.collections, next.summary.imports, next.summary.backups], [1, 1, 1]);
  assert.equal(next.disposed, true);
  assert.equal(fs.existsSync(runDir(next.runId) + '/work'), false);
  assert.equal(read(runDir(next.runId) + '/status.json').authority, false);
  t.diagnostic('verified recovery ' + before.runId);
});

// Keep the longer scenarios opt-in and separate from daily qualification.
if (process.env.GDJ_SIMULATION_EXTENDED === '1') {
  for (const scenario of [
    'normal',
    'consecutive',
    'corrections',
    'interrupt-index',
    'interrupt-merge',
    'interrupt-history',
    'drive-loss',
    'disconnect',
    'capacity',
    'corrupt',
    'next-day',
    'registered',
    'archive',
  ]) {
    test('complete offline exercise ' + scenario, (t) => {
      const r = call(
        0,
        'start',
        '--scenario',
        scenario,
        '--auto-recover',
        ...(scenario === 'archive' ? ['--package', '2026-12-14'] : []),
      );
      assert.equal(r.status, 'COMPLETE');
      assert.equal(r.authority, false);
      assert.equal(r.pending.length, 0);
      assert(r.completed.every((x) => x.drained));
      assert.equal(r.summary.additionalImports, 0);
      assert.equal(r.summary.ordinaryProductionSuites, 0);
      t.diagnostic(scenario + ' ' + r.runId);
      if (scenario === 'registered') {
        assert.deepEqual(
          r.completed[0].result.suites.map((x) => x.position),
          [21, 22, 45],
        );
        return;
      }
      const { days } = r.plan;
      const stages = (name) => r.completed.filter((x) => x.stage === name);
      const views = stages('preview');
      assert(
        views.every(
          (x) =>
            x.result.builds === 2 && x.result.authority === false && x.result.publication === 'NOT_ATTEMPTED',
        ),
      );
      assert.equal(views.length, days);
      assert.deepEqual(
        stages('history').map((x) => x.result.verified),
        Array.from({ length: days }, (_, i) => i + 1),
      );
      assert.equal(r.summary.editions, days);
      if (scenario === 'corrections') {
        assert.deepEqual(
          [r.summary.reused, r.summary.repeatAlerts, r.summary.newApprovedCorrectionDecisions],
          [8, 0, 0],
        );
        assert.deepEqual(
          stages('staging').map((x) => x.result.alteredCases),
          [5, 5],
        );
        assert.equal(stages('staging')[0].result.fieldAndDuplicateTests, 4);
        assert.equal(r.decisionReadyMs, null);
        assert(
          views.every((x) => x.result.quality === 'RESOLVE_EXCEPTIONS' && x.result.qualityHolds.length === 4),
        );
      }
      if (scenario === 'archive') assert.equal(views[0].result.quality, 'EVIDENCE_GAP');
      if (scenario === 'corrupt') assert.equal(stages('history')[0].result.negatives, 2);
      if (scenario === 'next-day') {
        const events = inspect(r.runId, true).events;
        const first = events.find((e) => e.type === 'stage-interrupted');
        const retry = events.find((e) => e.type === 'stage-complete' && e.stage === 'history');
        assert.equal(Date.parse(retry.time) - Date.parse(first.time), 86400000);
        assert.equal(retry.result.imports, 0);
        assert.equal(retry.result.hash, first.result.hash);
        assert.equal(views[0].result.generatedAt, first.time);
        assert.equal(views[0].result.observedAt, retry.time);
      }
    });
  }
}
