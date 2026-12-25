#!/usr/bin/env node
'use strict';
const { parseArgs } = require('node:util'),
  assert = require('node:assert/strict');
const { names, labels, root, runDir, digest } = require('./simulation/contract');
const { session, signal, inspect } = require('./simulation/session');
process.umask(0o077);
const help = `jobs:simulate start [--scenario NAME] [--package YYYYMMDD-HHMM | YYYY-MM-DD] [--days 1..5]
    [--clock ISO-UTC] [--pause-after STAGE] [--stop-after STAGE] [--keep] [--auto-recover]
jobs:simulate status|inspect|pause|continue|cancel RUN
jobs:simulate resume RUN [--from STAGE] [--stop-after STAGE] [--auto-recover]
jobs:simulate compare BASELINE CANDIDATE
jobs:simulate benchmark [--scenario NAME] [--repeat 2..6]
jobs:simulate list|preflight
Use --json for machine output. Private storage is ${root}. No authority for live operations.`;
function comparable(id) {
  const r = inspect(id);
  assert.equal(r.status, 'COMPLETE', 'Incomplete simulation');
  return r;
}
function compare(a, b) {
  const key = (s) => ({
    ...s.inputs,
    code: {
      node: s.inputs.code.node,
      dependencies: s.inputs.code.dependencies,
      productionSuites: s.inputs.code.productionSuites,
    },
  });
  assert.deepEqual(key(a), key(b), 'Inputs, clock, execution mode or scenario differ');
  const signature = (s) =>
    s.completed.map(({ stage, result: r }) => [
      stage,
      r.response,
      r.catalog,
      r.generatedAt,
      r.sheet,
      r.groups,
      r.records,
      r.links,
      r.reused,
      r.watch,
      r.conflicts,
      r.imports,
      r.backup,
      r.reportMatches,
      r.assets,
      r.decision,
      r.quality,
      r.remainingAlerts,
      r.top,
      r.comparison,
      r.alteredCases,
      r.fieldAndDuplicateTests,
      r.qualityHolds,
      r.outcomes,
      r.replacements,
      r.suites?.map((s) => [s.name, s.code, s.drained]),
    ]);
  const same = digest(signature(a)) === digest(signature(b)) && digest(a.summary) === digest(b.summary);
  const times = (s) => s.completed.map((x) => x.metrics.elapsedMs);
  return {
    equivalent: same,
    scenario: a.plan.scenario,
    runs: [a.runId, b.runId],
    runtime: [a.inputs.code, b.inputs.code],
    activeMs: [a.wallMs - a.pauseMs, b.wallMs - b.pauseMs],
    stages: a.completed.map(({ stage, index }, i) => ({
      stage,
      day: index + 1,
      before: times(a)[i],
      after: times(b)[i],
    })),
  };
}
async function main() {
  const {
    positionals: [verb, id, second, ...extra],
    values: v,
  } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries([
      ...['scenario', 'package', 'clock', 'days', 'pause-after', 'stop-after', 'from', 'repeat'].map((k) => [
        k,
        { type: 'string' },
      ]),
      ...['json', 'auto-recover', 'keep', 'help'].map((k) => [k, { type: 'boolean' }]),
    ]),
  });
  assert(!extra.length && (!second || verb === 'compare'), 'Unexpected arguments');
  if (!verb || v.help) return console.log(help);
  if (verb !== 'benchmark') assert(!v.repeat, 'Use repeat with benchmark only');
  const output = (x) => console.log(JSON.stringify(x, null, v.json ? 0 : 2));
  if (verb === 'preflight') {
    assert(!id && !second && Object.keys(v).every((k) => k === 'json'), 'Preflight takes only --json');
    return output(require('./simulation/preflight').preflight());
  }
  if (verb === 'list') return output({ scenarios: names, stages: labels });
  if (verb === 'compare') {
    const result = compare(comparable(id), comparable(second));
    output(result);
    if (!result.equivalent) process.exitCode = 2;
    return;
  }
  if (['status', 'inspect'].includes(verb)) {
    const r = inspect(id, verb === 'inspect');
    if (v.json || verb === 'inspect') return output(r);
    return output({
      run: r.runId,
      status: r.status,
      step: r.current,
      worker: r.worker,
      currentMs: r.currentMs,
      elapsedMs: r.elapsedMs ?? r.wallMs,
      done: r.completed.map((t) => [t.id, t.stage, t.metrics.records]),
      pending: r.pending,
      counts: r.summary,
      error: r.error,
      warning: r.warning,
    });
  }
  if (['pause', 'continue', 'cancel'].includes(verb)) return output(signal(id, verb));
  assert(['start', 'resume', 'benchmark'].includes(verb), 'Unknown command');
  assert.equal(Boolean(id), verb === 'resume', 'Only resume takes a run ID');
  if (id) assert(!['scenario', 'days', 'clock', 'package'].some((k) => v[k]), 'Resume cannot change inputs');
  else assert(!v.from, 'Use resume with the next verified stage');
  const log = (e) => {
    if (!v.json || (v['pause-after'] && e.type === 'run-start'))
      console.error(
        [
          e.runId,
          e.type,
          e.stage,
          e.suite,
          e.metrics?.records,
          e.metrics && Math.round(e.metrics.elapsedMs) + 'ms',
        ]
          .filter((x) => x != null)
          .join(' '),
      );
  };
  if (verb === 'benchmark') {
    assert(!v.keep && !v['pause-after'] && !v['stop-after']);
    const times = [],
      runs = [],
      count = Number(v.repeat || 3);
    assert(Number.isInteger(count) && count >= 2 && count <= 6);
    let prior;
    for (let i = 0; i < count; i++) {
      const r = await session(null, { ...v, mode: 'benchmark' }, log);
      assert.equal(r.status, 'COMPLETE', r.error);
      if (prior) assert(compare(prior, r).equivalent, 'Nondeterministic output');
      times.push(r.wallMs);
      runs.push(r.runId);
      prior = r;
    }
    const t = [...times].sort((a, b) => a - b);
    return output({
      mode: 'benchmark',
      runs,
      wallMs: times,
      medianMs: (t[Math.floor((count - 1) / 2)] + t[Math.floor(count / 2)]) / 2,
      scope:
        'Local isolated workload from claim through cleanup, excludes initial input scan, command startup and live waits.',
    });
  }
  const r = await session(id, v, log);
  output(
    v.json
      ? r
      : {
          run: r.runId,
          status: r.status,
          summary: r.summary,
          elapsedMs: r.wallMs,
          quality: r.drafts,
          gaps: r.gaps,
          location: runDir(r.runId),
          error: r.error,
          next: r.pending[0]?.stage,
          reason: r.repair?.reason,
        },
  );
  process.exitCode =
    { COMPLETE: 0, STOPPED: 2, HELD: 2, RECOVERY_REQUIRED: 3, CANCELLED: 130 }[r.status] ?? 1;
}
main().catch((e) => {
  console.error(e.message.slice(0, 1800));
  process.exitCode = 1;
});
