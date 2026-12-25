'use strict';
// Portable fault injection at the installer boundary. Never a native permissions test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const io = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { promoteStaged } = require('../../lib/staged-publication');
const { receiptName } = require('../../lib/feed-release-evidence');
const { withOperation } = require('../../lib/cooperative-operation');
const { file } = require('../../lib/fixture-trend-contract');
const { plan } = require('../../lib/daily/workflow');
const { resume } = require('../../lib/daily/publication');

const health = 'reports/curated-submissions-health.json';
const cache = 'state/curated-submissions-cache.json';
const outputs = ['index/batch-index.json', health, 'reports/curated-submissions-included.json',
  cache, 'reports/' + receiptName];
for (const [denied, code] of [[health, 'EPERM'], [cache, 'EPERM'], [cache, 'ENOSPC']]) {
  test('preserve advanced index, claims and six batches on ' + code + ' at ' + denied, async (t) => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'gdj-install-'));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const jobs = root + '/data/jobs';
    const stage = jobs + '/.release-attempt';
    function put(p, text) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text, { flag: 'wx' });
    }
    const batches = Array.from({ length: 6 }, (_, i) => jobs + '/batches/' + i + '/saved.json');
    for (const p of batches) put(p, JSON.stringify({ batch: p, title: 'Technical Writer ' + path.basename(path.dirname(p)), status: 'complete' }));
    const original = batches.map(file);
    const old = (n) => n === outputs[0] ? 'already advanced index' : 'old ' + n;
    for (const n of outputs) {
      put(jobs + '/' + n, old(n));
      put(stage + '/' + n, 'candidate ' + n);
    }
    const guard = jobs + '/state/feed-refresh.lock';
    let ownership;
    const rename = io.rename;
    let failures = 0;
    const injected = t.mock.method(io, 'rename', async (a, b) => {
      if (a === stage + '/' + denied && b === jobs + '/' + denied) {
        failures++;
        assert.equal(fs.readFileSync(jobs + '/' + outputs[0], 'utf8'), 'candidate ' + outputs[0]);
        throw Object.assign(Error('injected ' + code), { code, path: a, dest: b });
      }
      return rename(a, b);
    });
    await assert.rejects(withOperation(root, 'refresh', async (owner) => {
      put(guard, 'fixture owner');
      owner.protectLock(guard, { stat: fs.lstatSync(guard), bytes: 'fixture owner' });
      ownership = file(guard);
      await promoteStaged(jobs, stage, outputs, { files: true });
    }), /injected/);
    injected.mock.restore();
    assert.equal(failures, 1);
    const claim = root + '/operation.lock';
    const marker = file(claim);
    const op = JSON.parse(fs.readFileSync(claim)).runId;
    const ledger = root + '/operation-' + op;
    assert.match(JSON.parse(fs.readFileSync(ledger + '/recovery.json')).reason, /Prior package restored/);
    assert(!fs.existsSync(ledger + '/released.json'));
    for (const n of outputs) {
      assert.equal(fs.readFileSync(jobs + '/' + n, 'utf8'), old(n));
      assert.equal(fs.readFileSync(stage + '/' + n, 'utf8'), 'candidate ' + n);
    }
    for (const kind of ['maintenance', 'refresh']) {
      await assert.rejects(withOperation(root, kind, () => assert.fail('contending owner entered')),
        { code: 'EEXIST' });
      assert.deepEqual(file(claim), marker);
      assert.deepEqual(file(guard), ownership);
    }
    assert.deepEqual(batches.map(file), original);
    assert(!fs.existsSync(jobs + '/reports/daily-history-backup.json'));
    if (denied === health && process.env.GDJ_SUCCESSOR_FIXTURE === '1') {
      await require('./successor-fixture').exercise(t, batches, original);
      assert.deepEqual(file(claim), marker);
      assert.deepEqual(file(guard), ownership);
      assert.deepEqual(batches.map(file), original);
      assert(!fs.existsSync(ledger + '/released.json'));
      for (const n of outputs) assert.equal(fs.readFileSync(jobs + '/' + n, 'utf8'), old(n));
    }
  });
}

test('a repeated request never starts a second collection', () => {
  const today = '2026-12-17', id = '20261217-1052';
  const ready = { today, action: 'run', base: { id, generation: 'recorded' }, published: id,
    days: [{ day: today, packageId: id, generation: 'recorded', done: true }] };
  assert.equal(plan(ready), 'DUPLICATE');
  assert.equal(plan({ ...ready, today: '2026-12-18' }), 'COLLECT');
  const pending = { ...ready, days: [{ day: today, done: false }] };
  assert.equal(plan(pending), 'RECOVERY_REQUIRED');
  assert.equal(plan({ ...pending, action: 'recover' }), 'RESUME');
  assert.equal(plan({ ...ready, today: '2026-12-18', published: '20261216-0716' }), 'QUALITY_REVIEW_REQUIRED');
});

for (const kind of ['upload', 'promotion']) {
  test('uncertain ' + kind + ' waits for evidence, then reconciles once', async () => {
    let state = kind + '-outcome-uncertain', observed = false;
    const calls = [];
    const event = (next) => {
      state = next;
      return { state };
    };
    const api = {
      read: async () => [{ state }],
      reconcileUpload: async () => {
        calls.push('lookup upload');
        return event(observed ? 'uploaded-version-identified' : state);
      },
      reconcilePromotion: async () => {
        calls.push('lookup promotion');
        return event(observed ? 'deployment-observed' : state);
      },
      hosted: async () => { calls.push('verify hosted'); return event('hosted-version-verified'); },
      verifyProduction: async () => {
        calls.push('verify production');
        return event('simulated-production-deployment-verified');
      },
      complete: async () => { calls.push('complete'); return event('simulated-publication-completed'); },
      upload: () => assert.fail('duplicate upload'),
      promote: () => assert.fail('duplicate promotion'),
    };
    const reconcile = () => resume(api, 'offline', { hosted: {}, production: {} });
    await assert.rejects(reconcile(), /Reconcile|reconciliation/);
    assert.deepEqual(calls, ['lookup ' + kind]);
    observed = true;
    const result = await reconcile();
    assert.equal(result.state, kind === 'upload' ? 'hosted-version-verified' : 'simulated-publication-completed');
    assert.deepEqual(await reconcile(), result);
    assert.deepEqual(calls, kind === 'upload'
      ? ['lookup upload', 'lookup upload', 'verify hosted']
      : ['lookup promotion', 'lookup promotion', 'verify production', 'complete']);
  });
}
