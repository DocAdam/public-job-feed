'use strict';
// Portable controller tests. The owner, seals, events, checkpoint inventory,
// cancellation and restart are real. Policy and worker outputs are private fixtures.
// No child, database, external drive or network operation runs in this suite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const { file } = require('../../lib/fixture-trend-contract');
const contract = require('./contract');
const worker = require('./process');

test('simulator restart boundaries with disposable policy and stage fixtures', async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'gdj-checkpoint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const policy = root + '/policy.json';
  const put = (p, data) => fs.writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
  put(policy, '{"version":2,"rules":[]}');
  const runDir = (id, create = false) => contract.privateDir(path.join(root, id), create);
  t.mock.method(contract, 'runDir', runDir);
  t.mock.method(contract, 'inputs', (plan) => ({
    registry: file(policy).sha256,
    configuration: contract.digest(plan),
    code: { feed: { runtime: 'fixture' }, site: { runtime: 'fixture' } },
  }));
  const calls = [];
  let cancelDuringHistory = false;
  t.mock.method(worker, 'execute', async (dir, task, onStart, abort) => {
    const { stage, attempt, id, recovery } = task;
    calls.push([stage, attempt]);
    const work = dir + '/work/';
    const reply = (result) => ({ result, drained: true, durationMs: 1 });
    if (stage !== 'history') {
      put(work + stage, id);
      return reply(stage === 'regression' ? { focusedRegression: 1 } : {});
    }
    if (cancelDuringHistory) {
      onStart(process.pid, 'fixture');
      signal(path.basename(dir), 'cancel');
      await once(abort, 'abort', { signal: AbortSignal.timeout(3000) });
      throw Object.assign(Error('cancelled test worker'), { evidence: { drained: true } });
    }
    if (!recovery) put(work + 'import', id);
    const generation = fs.readFileSync(work + 'import', 'utf8');
    const hash = file(work + 'import').sha256;
    const receipt = { generation, hash, imports: recovery ? 0 : 1 };
    if (recovery) {
      assert.equal(recovery, 'backup');
      assert.deepEqual([task.pending.hash, task.pending.generation], [hash, generation]);
    } else if (task.scenario === 'backup-failure') return reply({ ...receipt, recover: 'backup' });
    put(work + 'backup', hash);
    return reply({ ...receipt, backup: 'PASS' });
  });
  const operation = require('../../lib/cooperative-operation');
  const withOperation = operation.withOperation;
  let intercept;
  t.mock.method(operation, 'withOperation', (root, kind, work) =>
    withOperation(root, kind, (owner) => {
      const hook = intercept;
      intercept = undefined;
      hook?.(root, owner);
      return work(owner);
    }),
  );
  // Load only after substituting the three fixture boundaries above.
  const { signal, inspect, session } = require('./session');
  const stop = () => session(null, { 'stop-after': 'regression' });
  const restart = (s) => session(s.runId, { from: 'history', keep: true });

  for (const change of ['policy', 'checkpoint', 'events', 'status', 'scratch']) {
    await t.test('refuse a change during acquisition and release the unused claim - ' + change, async () => {
      const stopped = await stop();
      const dir = runDir(stopped.runId);
      const before = calls.length;
      const oldPolicy = fs.readFileSync(policy);
      const events = dir + '/events.jsonl';
      const oldEvents = fs.readFileSync(events);
      const status = dir + '/status.json';
      const oldStatus = fs.readFileSync(status);
      const work = dir + '/work/merge';
      const oldWork = fs.readFileSync(work);
      let claim;
      intercept = (root, owner) => {
        assert.equal(root, dir + '/owner');
        assert.equal(contract.read(root + '/operation.lock').runId, owner.runId);
        claim = owner.runId;
        if (change === 'policy') contract.save(policy, { version: 2, rules: ['new'] });
        if (change === 'checkpoint') fs.writeFileSync(work, 'new merge');
        if (change === 'events') fs.appendFileSync(events, '{}\n');
        if (change === 'status') contract.save(status, { ...stopped, status: 'COMPLETE' });
        if (change === 'scratch') fs.mkdirSync(dir + '/tmp');
      };
      await assert.rejects(restart(stopped), /Changed code|Checkpoint files|Event history|deep-equal|Worker scratch/);
      assert.ok(claim);
      assert.equal(calls.length, before);
      assert.equal(fs.existsSync(dir + '/work/import'), false);
      assert.equal(fs.existsSync(dir + '/owner/operation.lock'), false, 'abandoned claim');
      assert.equal(fs.existsSync(dir + '/owner/operation.release'), false);
      const receipt = contract.read(dir + '/owner/operation-' + claim + '/released.json');
      assert.equal(receipt.runId, claim);
      assert.equal(contract.read(status).status, change === 'status' ? 'COMPLETE' : 'STOPPED');
      assert.equal(fs.readFileSync(events, 'utf8'), oldEvents.toString() + (change === 'events' ? '{}\n' : ''));
      // Restore only the synthetic input changed by this test and retry the verified boundary.
      if (change === 'policy') fs.writeFileSync(policy, oldPolicy);
      if (change === 'checkpoint') fs.writeFileSync(work, oldWork);
      if (change === 'events') fs.writeFileSync(events, oldEvents);
      if (change === 'status') fs.writeFileSync(status, oldStatus);
      if (change === 'scratch') fs.rmdirSync(dir + '/tmp');
      const done = await restart(stopped);
      assert.equal(done.status, 'COMPLETE');
      assert.deepEqual(calls.slice(before), [['history', 1], ['preview', 1]]);
    });
  }
  await t.test('a competing owner stays intact when resume is refused', async () => {
    const stopped = await stop();
    const dir = runDir(stopped.runId);
    const before = calls.length;
    await withOperation(dir + '/owner', 'refresh', async (owner) => {
      const lock = file(dir + '/owner/operation.lock');
      await assert.rejects(restart(stopped), { code: 'EEXIST' });
      assert.deepEqual(file(dir + '/owner/operation.lock'), lock);
      assert.equal(contract.read(dir + '/owner/operation.lock').runId, owner.runId);
      assert.equal(calls.length, before);
    });
    assert.equal((await restart(stopped)).status, 'COMPLETE');
    assert.deepEqual(calls.slice(before), [['history', 1], ['preview', 1]]);
  });
  await t.test('an actual release failure still requires recovery', async () => {
    const stopped = await stop();
    const dir = runDir(stopped.runId);
    const before = calls.length;
    let claim;
    intercept = (root, owner) => {
      claim = owner.runId;
      fs.mkdirSync(dir + '/tmp');
      put(owner.evidence + '/release-intent.json', 'unexpected');
    };
    await assert.rejects(restart(stopped), { code: 'RECOVERY_REQUIRED' });
    assert.equal(calls.length, before);
    assert.equal(contract.read(dir + '/owner/operation.lock').runId, claim);
    assert.equal(fs.existsSync(dir + '/owner/operation-' + claim + '/released.json'), false);
    assert.equal(fs.existsSync(dir + '/owner/operation-' + claim + '/recovery.json'), true);
  });
  const stale = [
    [
      'changed policy',
      () => contract.save(policy, { version: 2, rules: ['require review'] }),
      /Changed code or fixture/,
    ],
    ['changed work file', (dir) => fs.writeFileSync(dir + '/work/merge', 'other'), /Checkpoint files differ/],
    ['worker debris', (dir) => fs.mkdirSync(dir + '/tmp'), /Worker scratch remains/],
    [
      'changed event history',
      (dir) => fs.appendFileSync(dir + '/events.jsonl', '{}\n'),
      /Event history changed/,
    ],
    [
      'changed release',
      (dir, s) => fs.appendFileSync(dir + '/owner/operation-' + s.ownership + '/released.json', ' '),
      /Missing or changed release/,
    ],
    [
      'changed stage',
      (dir, s) =>
        contract.save(dir + '/status.json', {
          ...s,
          pending: s.pending.slice(1),
        }),
      /State changed after checkpoint/,
    ],
  ];
  for (const [name, mutate, expected] of stale) {
    await t.test(name + ' blocks restart before dispatch', async () => {
      const s = await stop();
      assert.equal(s.status, 'STOPPED');
      const dir = runDir(s.runId);
      mutate(dir, s);
      const before = calls.length;
      const checkpoint = contract.inventory(dir);
      await assert.rejects(session(s.runId, {}), expected);
      assert.equal(calls.length, before);
      assert.deepEqual(contract.inventory(dir), checkpoint);
      assert.equal(fs.existsSync(dir + '/owner/operation.lock'), false);
      assert.equal(fs.existsSync(dir + '/work/import'), false);
    });
  }

  await t.test('a substituted import cannot be backed up on retry', async () => {
    const s = await session(null, { scenario: 'backup-failure' });
    assert.equal(s.status, 'RECOVERY_REQUIRED');
    const dir = runDir(s.runId);
    const before = calls.length;
    fs.writeFileSync(dir + '/work/import', 'different generation');
    const stale = contract.inventory(dir);
    await assert.rejects(restart(s), /Checkpoint files differ/);
    assert.equal(calls.length, before);
    assert.deepEqual(contract.inventory(dir), stale);
    assert.equal(fs.existsSync(dir + '/work/backup'), false);
  });
  await t.test('cancel at a pause closes the claim without starting history', async () => {
    const s = await session(null, { 'pause-after': 'regression' }, (event) => {
      if (event.type === 'paused') signal(event.runId, 'cancel');
    });
    assert.equal(s.status, 'CANCELLED');
    assert.equal(s.closure.drained, true);
    assert.equal(fs.existsSync(runDir(s.runId) + '/owner/operation.lock'), false);
    assert.equal(s.summary.imports, 0);
    await assert.rejects(restart(s), /verified stop/);
  });
  await t.test('cancel during history waits for worker closure and forbids reuse', async () => {
    cancelDuringHistory = true;
    const s = await session(null, {});
    cancelDuringHistory = false;
    assert.equal(s.status, 'CANCELLED');
    assert.equal(s.closure.drained, true);
    const events = inspect(s.runId, true).events;
    assert.deepEqual(
      events.slice(-3).map((x) => x.type),
      ['stage-cancelled', 'closing', 'run-end'],
    );
    assert.equal(fs.existsSync(runDir(s.runId) + '/owner/operation.lock'), false);
    assert.equal(s.summary.imports, 0);
    await assert.rejects(restart(s), /verified stop/);
  });
  await t.test(
    'only the pending stage resumes, preserving the verified import through backup retry',
    async () => {
      const before = calls.length;
      const s = await session(null, { scenario: 'backup-failure', 'stop-after': 'regression' });
      await assert.rejects(session(s.runId, { from: 'preview' }), /does not match/);
      const failed = await restart(s);
      assert.equal(failed.status, 'RECOVERY_REQUIRED');
      assert.deepEqual([failed.summary.imports, failed.summary.backups], [1, 0]);
      const dir = runDir(s.runId);
      const imported = file(dir + '/work/import');
      const done = await restart(failed);
      assert.equal(inspect(s.runId).status, 'COMPLETE');
      assert.deepEqual(file(dir + '/work/import'), imported);
      assert.equal(fs.readFileSync(dir + '/work/backup', 'utf8'), imported.sha256);
      assert.deepEqual([done.summary.collections, done.summary.imports, done.summary.backups], [1, 1, 1]);
      assert.equal(done.summary.recoveryAttempts, 1);
      assert.equal(done.authority, false);
      await assert.rejects(restart(done), /verified stop/);
      assert.deepEqual(calls.slice(before), [
        ['collect', 1],
        ['index', 1],
        ['merge', 1],
        ['staging', 1],
        ['regression', 1],
        ['history', 1],
        ['history', 2],
        ['preview', 1],
      ]);
    },
  );
});
