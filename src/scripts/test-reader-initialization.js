'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { file, json, sha, inventory } = require('../lib/fixture-trend-contract');
const readers = require('../lib/daily/readers');
const { readerView, put, hash, feed } = require('./fixtures/reader-view');

function fixture(t) {
  const { c, current, evidence, jobs, source, FeedGeneratedAt } = readerView(t);
  const { root } = c;
  const { id } = current;
  put(jobs + 'history/daily-backup-state.json', evidence.backupState);
  put(jobs + 'history/validation.json', evidence.validation);
  put(jobs + 'reports/daily-history-backup.json', evidence.historyBackup);
  put(jobs + 'reports/refresh-run.json', evidence.refreshRun);
  put(jobs + 'reports/refresh-runs/' + evidence.refreshRun.RunId + '.json', evidence.refreshRun);
  const titles = '# Roles\n- Writer\n';
  put(readers.titles(root), titles);
  const selected = require('../lib/job-finder-consumer').selectJobFinderConsumerRows(
    json(source + feed), require('../lib/job-titles').parseJobTitlesMarkdown(titles));
  assert.equal(selected.jobs[0].rawJobId, '007');
  const consumer = '/data/jobs/consumers/job-finder/latest.json';
  put(root + consumer, { schemaVersion: 1, generatedAt: '2026-12-18T09:01:00.000Z',
    source: { name: 'public-job-feed', inputPath: source + feed, titlePolicyPath: readers.titles(root),
      titlePolicySha256: sha(titles), titleCount: 1, feedGeneratedAt: FeedGeneratedAt }, ...selected });
  const ref = { reviewSha256: sha('checked') };
  const prior = { receipt: { packageId: id }, previous: ref, receiptSha256: sha('receipt') };
  const marker = c.state + '/initial-readers.json';
  const setup = proofs => readers.initialize(c, current, prior, ref, proofs);
  return { c, consumer, current, prior, ref, marker, setup };
}

for (const [name, change, error = /Export differs from accepted output/] of [
  ['different job ID', payload => { payload.jobs[0].rawJobId = '006'; }],
  ['same ID with a different title', payload => { payload.jobs[0].title = 'Prior'; }],
  ['missing job', payload => { payload.jobs = []; }],
  ['different summary', payload => { payload.summary.titleMatches = 0; }],
  ['different policy count', payload => { payload.source.titleCount = 2; }],
  ['missing generation time', payload => { delete payload.generatedAt; }, /Invalid consumer generation time/],
]) {
  test('first setup refuses invalid consumer data - ' + name, async t => {
    const { c, consumer, current, prior, ref } = fixture(t);
    const source = c.root + consumer, payload = json(source);
    change(payload);
    put(source, payload);
    const before = file(source);
    await assert.rejects(readers.initialize(c, current, prior, ref), error);
    assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
    assert.deepEqual(file(source), before);
  });
}

test('first setup preserves the accepted consumer and reuses the same marker', async t => {
  const { c, consumer, current, prior, ref } = fixture(t);
  const source = c.root + consumer, original = file(source);
  const marker = c.state + '/initial-readers.json';
  await readers.initialize(c, current, prior, ref);
  const before = file(marker);
  for (const scope of ['job-finder', 'folder']) {
    const view = await readers.select(c.root, scope);
    assert.equal(view.current.id, current.id);
    assert.equal(json(view.feedFile)[0].RawJobId, '007');
    assert.equal(fs.readFileSync(view.fireFile, 'utf8'), 'Title,RawJobId\nWriter,007\n');
    assert.equal(hash(view.current.root + consumer), original.sha256);
    assert.equal(json(view.current.root + consumer).jobs[0].rawJobId, '007');
    await view.check();
  }
  assert.deepEqual(file(source), original);
  fs.appendFileSync(source, ' ');
  await readers.initialize(c, current, prior, ref);
  assert.deepEqual(file(marker), before);
  assert.equal(hash((await readers.select(c.root, 'job-finder')).current.root + consumer), original.sha256);
});

for (const [input, reason] of [
  ['JSON', /Reader cache changed: JSON/],
  ['CSV', /Reader cache changed: CSV/],
  ['consumer', /Reader input changed/],
]) {
  test('repeat setup refuses a changed selected ' + input + ' without replacing it', async t => {
    const { c, consumer, marker, setup } = fixture(t);
    const select = () => readers.select(c.root, 'edition');
    await setup();
    const view = await select();
    const selected = file(marker);
    const path = { JSON: view.feedFile, CSV: view.fireFile, consumer: view.current.root + consumer }[input];
    fs.appendFileSync(path, ' ');
    const changed = file(path);
    await assert.rejects(select(), reason);
    await assert.rejects(setup(), reason);
    assert.deepEqual(file(marker), selected);
    assert.deepEqual(file(path), changed);
  });
}

test('repeat setup refuses an earlier cache change during the last file check', async t => {
  const { c, marker, setup } = fixture(t);
  await setup();
  const { feedFile, fireFile } = await readers.select(c.root, 'edition');
  const selected = file(marker);
  const open = fs.openSync;
  let changed = false;
  t.mock.method(fs, 'openSync', (path, ...args) => {
    if (path === fireFile && !changed) {
      changed = true;
      fs.appendFileSync(feedFile, ' ');
    }
    return open(path, ...args);
  });
  await assert.rejects(setup(), /Reader .*changed/);
  assert(changed);
  assert.deepEqual(file(marker), selected);
  await assert.rejects(readers.select(c.root, 'edition'), /Reader cache changed: JSON/);
});

test('first setup reports a change after marker creation and keeps the committed view', async t => {
  const { c, marker, setup } = fixture(t);
  const rename = fs.renameSync;
  let selected;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === marker) {
      selected = file(marker);
      fs.appendFileSync(c.state + '/reader-cache-0/' + feed, ' ');
    }
  });
  await assert.rejects(setup(), /Reader .*changed/);
  assert.deepEqual(file(marker), selected);
  await assert.rejects(readers.select(c.root, 'edition'), /Reader cache changed: JSON/);
  await assert.rejects(setup(), /Reader cache changed: JSON/);
  assert.deepEqual(file(marker), selected);
});

test('repeat setup preserves a file that blocks the reader export directory', async t => {
  const { c, marker, setup } = fixture(t);
  await setup();
  const blocker = c.state + '/exports';
  put(blocker, 'preserve');
  const before = [file(marker), file(blocker)];
  await assert.rejects(readers.select(c.root, 'edition'));
  await assert.rejects(setup(), /directory/);
  assert.deepEqual([file(marker), file(blocker)], before);
});

test('repeat setup refuses a linked marker that the edition reader cannot open', async t => {
  const { c, marker, setup } = fixture(t);
  await setup();
  const original = file(marker);
  fs.renameSync(marker, marker + '.retained');
  fs.symlinkSync(marker + '.retained', marker);
  const { readEdition } = require('../lib/daily/read-edition');
  await assert.rejects(readEdition(c.root, () => {}), /Unsafe promotion evidence/);
  await assert.rejects(setup(), /Unsafe promotion evidence/);
  assert.deepEqual(file(marker + '.retained'), original);
  assert.equal(fs.readlinkSync(marker), marker + '.retained');
});

for (const change of ['pending request', 'extra file', 'replaced marker']) {
  test('repeat setup refuses a late ' + change, async t => {
    const { c, marker, setup } = fixture(t);
    await setup();
    const { current: selected } = await readers.select(c.root, 'edition');
    const empty = selected.root + '/empty';
    fs.mkdirSync(empty);
    const original = file(marker);
    const proofs = {
      async verifyContext() {
        await new Promise(resolve => setImmediate(resolve));
        if (change === 'pending request') fs.mkdirSync(c.state + '/2026-12-19');
        if (change === 'extra file') put(empty + '/extra', 'late');
        if (change === 'replaced marker') {
          fs.renameSync(marker, marker + '.retained');
          fs.copyFileSync(marker + '.retained', marker);
        }
      },
    };
    await assert.rejects(setup(proofs), /changed|pending refresh/);
    assert.deepEqual(file(change === 'replaced marker' ? marker + '.retained' : marker), original);
  });
}

test('a blocked export directory during first setup prevents the marker', async t => {
  const { c, marker, setup } = fixture(t);
  const blocker = c.state + '/exports';
  const proofs = { async verifyContext() { put(blocker, 'late'); } };
  await assert.rejects(setup(proofs), /directory/);
  assert(!fs.existsSync(marker));
  assert.equal(hash(blocker), sha('late'));
});

// Model the producer's release receipt separately from the legacy COMPLETE case.
function seal({ c: { root }, current }, remounted = false) {
  const op = randomUUID();
  const ledger = root + '/operation-' + op;
  const report = root + '/data/jobs/reports/refresh-run.json';
  const release = root + '/data/jobs/reports/release-run-summary.json';
  const run = json(report).RunId;
  const receipt = ledger + '/released.json';
  put(report, { RunId: run, ExitCode: 0, Status: 'FEED_COMPLETE', OwnershipRelease: {
    OperationId: op, Receipt: receipt, Barrier: root + '/operation.release', RequiresAbsentBarrier: true,
  } });
  const dated = root + '/data/jobs/reports/refresh-runs/' + run + '.json';
  put(dated, json(report));
  const original = entry => remounted ? { ...entry, device: entry.device + 1 } : entry;
  const part = 'data/jobs/consumers';
  const tree = inventory(root + '/' + part, root);
  for (const key of Object.keys(tree)) tree[key] = original(tree[key]);
  const selected = ledger + '/selection-ready.json';
  put(selected, { root, op, id: current.id, run, simulated: false,
    outputs: { [release]: original(file(release)) }, trees: { [part]: sha(JSON.stringify(tree)) } });
  const owner = { runId: op, kind: 'refresh', ownerPid: process.pid };
  const intent = ledger + '/release-intent.json';
  put(intent, { ...owner, selection: original(file(selected)) });
  put(receipt, { ...owner, intent: original(file(intent)), requiresAbsentBarrier: true });
  return { selected, release, report, dated, ledger, owner, intent, receipt };
}

function asLegacy({ report, dated }) {
  const run = json(report);
  delete run.OwnershipRelease;
  put(report, { ...run, Status: 'COMPLETE' });
  put(dated, json(report));
}

test('matching legacy reports cannot hide a released selection', async t => {
  const f = fixture(t);
  const { c, consumer, current, prior, ref } = f;
  asLegacy(seal(f));
  const source = c.root + consumer;
  put(source, { ...json(source), generatedAt: '2026-12-18T09:02:00.000Z' });
  const before = file(source);
  await assert.rejects(readers.initialize(c, current, prior, ref), /legacy/);
  assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
  assert.deepEqual(file(source), before);
});

test('first setup refuses a valid replacement time that differs from the released consumer', async t => {
  const f = fixture(t);
  seal(f);
  const { c, consumer, current, prior, ref } = f;
  const source = c.root + consumer, payload = json(source);
  payload.generatedAt = '2026-12-18T09:02:00.000Z';
  put(source, payload);
  const before = file(source);
  await assert.rejects(readers.initialize(c, current, prior, ref), /Released consumer changed/);
  assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
  assert.deepEqual(file(source), before);
});

for (const remounted of [false, true]) {
  test('first setup verifies released files ' + (remounted ? 'after a remount' : 'on the same mount'), async t => {
    const f = fixture(t);
    seal(f, remounted);
    const { c, consumer, current, prior, ref } = f;
    await readers.initialize(c, current, prior, ref);
    const view = await readers.select(c.root, 'edition');
    assert.equal(view.current.id, current.id);
    assert.equal(hash(view.current.root + consumer), hash(c.root + consumer));
    await view.check();
  });
}

for (const [name, change, error] of [
  ['missing operation', ({ report, dated }) => {
    const run = json(report);
    delete run.OwnershipRelease;
    put(report, run);
    put(dated, run);
  }, /Missing producer operation/],
  ['false legacy report', ({ report }) => {
    const run = json(report);
    delete run.OwnershipRelease;
    put(report, { ...run, Status: 'COMPLETE' });
  }, /Refresh reports disagree/],
  ['missing producer record', ({ selected }) => fs.renameSync(selected, selected + '.saved'), /selection-ready/],
  ['changed producer record', ({ selected }) => fs.appendFileSync(selected, ' '), /Expected values/],
  ['changed release summary', ({ release }) => fs.appendFileSync(release, ' '), /Released feed summary changed/],
]) {
  test('first setup refuses a ' + name, async t => {
    const f = fixture(t);
    change(seal(f));
    const { c, current, prior, ref } = f;
    await assert.rejects(readers.initialize(c, current, prior, ref), error);
    assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
  });
}

// Ordinary refreshes before enrollment have no selection in the release intent.
function beforeEnrollment(f) {
  const { ledger, owner, selected, intent, receipt, report, dated } = seal(f);
  fs.renameSync(selected, selected + '.unused');
  put(intent, owner);
  put(receipt, { ...owner, intent: file(intent), requiresAbsentBarrier: true });
  put(ledger + '/refresh-complete.json', { runId: json(report).RunId,
    outputs: { [report]: file(report), [dated]: file(dated) } });
  const invocation = randomUUID(), scope = 'job-finder';
  const worker = ledger + '/' + scope + '-' + invocation + '/';
  const save = (name, data) => { put(worker + name, data); return file(worker + name); };
  const grant = save('grant.json', { ...owner, invocation, scope, cwd: f.c.root });
  const started = save('started.json', { invocation, grant });
  const logs = { stdout: save('stdout.log', ''), stderr: save('stderr.log', '') };
  const closed = save('closed.json', { scope, invocation, grant, started, code: 0, signal: null, logs });
  save('accepted.json', { invocation, grant, closed,
    outputs: { [f.consumer.slice(1)]: file(f.c.root + f.consumer) } });
  return { report, dated };
}

test('legacy reports cannot replace the terminal record of an ordinary refresh', async t => {
  const f = fixture(t);
  asLegacy(beforeEnrollment(f));
  const { c, current, prior, ref } = f;
  await assert.rejects(readers.initialize(c, current, prior, ref), /legacy/);
  assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
});

for (const [name, record] of [
  ['selection for the same edition', (run, id, other) => ['selection-ready', { run: other, id }]],
  ['dated output for the same run', (run, id, other, dated) => ['refresh-complete', { runId: other, outputs: { [dated]: {} } }]],
  ['daily plan', run => ['daily-plan', { run }]],
  ['refresh history closure', run => ['history-backup-closure', { runId: run }]],
  ['incomplete selection', () => ['selection-ready', {}]],
  ['null terminal record', () => ['refresh-complete', null]],
  ['unresolved release intent', () => ['release-intent', { kind: 'refresh' }]],
]) {
  test('legacy reports cannot override a retained ' + name, async t => {
    const { c, current, prior, ref } = fixture(t);
    const reports = c.root + '/data/jobs/reports/';
    const run = json(reports + 'refresh-run.json').RunId;
    const other = randomUUID();
    const [key, value] = record(run, current.id, other, reports + 'refresh-runs/' + run + '.json');
    put(c.root + '/operation-' + other + '/' + key + '.json', value);
    await assert.rejects(readers.initialize(c, current, prior, ref), /legacy/);
    assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
  });
}

test('genuine legacy setup tolerates unrelated refresh and maintenance records', async t => {
  const { c, current, prior, ref } = fixture(t);
  const other = randomUUID();
  const ledger = c.root + '/operation-' + randomUUID();
  put(ledger + '/selection-ready.json', { run: other, id: '20261217-0900' });
  put(ledger + '/refresh-complete.json', { runId: other });
  put(ledger + '/release-intent.json', { kind: 'refresh' });
  put(c.root + '/operation-' + other + '/released.json', { kind: 'maintenance' });
  await readers.initialize(c, current, prior, ref);
  assert.equal((await readers.select(c.root, 'edition')).current.id, current.id);
});

test('first setup accepts the verified child output of an ordinary refresh before enrollment', async t => {
  const f = fixture(t);
  beforeEnrollment(f);
  const { c, current, prior, ref } = f;
  await readers.initialize(c, current, prior, ref);
  assert.equal((await readers.select(c.root, 'edition')).current.id, current.id);
});

test('first setup refuses a replacement of the ordinary worker output', async t => {
  const f = fixture(t);
  beforeEnrollment(f);
  const { c, consumer, current, prior, ref } = f;
  fs.appendFileSync(c.root + consumer, ' ');
  await assert.rejects(readers.initialize(c, current, prior, ref), /Released consumer changed/);
  assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
});

test('a modern feed outcome cannot authorize legacy setup without its operation', async t => {
  const { c, current, prior, ref } = fixture(t);
  const reports = c.root + '/data/jobs/reports/';
  const run = { ...json(reports + 'refresh-run.json'), FeedOutcome: 'COMPLETE' };
  put(reports + 'refresh-run.json', run);
  put(reports + 'refresh-runs/' + run.RunId + '.json', run);
  await assert.rejects(readers.initialize(c, current, prior, ref), /legacy/);
  assert.equal(fs.existsSync(c.state + '/initial-readers.json'), false);
});

for (const existing of [false, true]) {
  test('legacy setup rechecks a ' + (existing ? 'changed record' : 'new operation') + ' before the first marker', async t => {
    const { c, current, prior, ref } = fixture(t);
    const marker = c.state + '/initial-readers.json';
    const run = json(c.root + '/data/jobs/reports/refresh-run.json').RunId;
    const other = randomUUID();
    const terminal = c.root + '/operation-' + other + '/refresh-complete.json';
    if (existing) put(terminal, { runId: other });
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (name, flags, ...args) => {
      if (flags === 'wx' && name.startsWith(marker + '.')) put(terminal, { runId: run });
      return open(name, flags, ...args);
    });
    await assert.rejects(readers.initialize(c, current, prior, ref), /legacy/);
    assert.equal(json(terminal).runId, run);
    assert.equal(fs.existsSync(marker), false);
  });
}

test('an owner that starts during the last legacy check prevents first selection', async t => {
  const { c, current, prior, ref } = fixture(t);
  const marker = c.state + '/initial-readers.json';
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (name, ...args) => {
    if (name === c.root && list(c.state).some(n => n.startsWith('initial-readers.json.')))
      put(c.root + '/operation.lock', 'busy');
    return list(name, ...args);
  });
  await assert.rejects(readers.initialize(c, current, prior, ref), /Preserve owner/);
  assert.equal(fs.existsSync(marker), false);
});

test('interrupted setup rechecks the release on retry and never replaces the first view', async t => {
  const f = fixture(t);
  const { c, consumer, current, prior, ref } = f;
  const proof = seal(f);
  const approved = fs.readFileSync(proof.report, 'utf8');
  const source = file(c.root + consumer);
  const marker = c.state + '/initial-readers.json';
  const initialize = () => readers.initialize(c, current, prior, ref);
  const rename = fs.renameSync;
  const interrupted = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === marker) throw Error('Interrupted before initial marker');
    return rename(from, to);
  });
  await assert.rejects(initialize(), /Interrupted before initial marker/);
  interrupted.mock.restore();
  assert.equal(fs.existsSync(marker), false);
  asLegacy(proof);
  await assert.rejects(initialize(), /legacy/);
  assert.equal(fs.existsSync(marker), false);
  for (const scope of ['job-finder', 'folder']) await assert.rejects(readers.select(c.root, scope), /initial-readers/);
  for (const path of [proof.report, proof.dated]) put(path, approved);
  await initialize();
  const selected = file(marker);
  asLegacy(proof);
  fs.appendFileSync(c.root + consumer, ' ');
  await initialize();
  assert.deepEqual(file(marker), selected);
  for (const scope of ['job-finder', 'folder']) {
    const view = await readers.select(c.root, scope);
    assert.equal(view.current.id, current.id);
    assert.equal(hash(view.current.root + consumer), source.sha256);
    await view.check();
  }
});

test('changing the producer report while preparing the first marker prevents selection', async t => {
  const f = fixture(t);
  const { dated } = seal(f);
  const { c, current, prior, ref } = f;
  const marker = c.state + '/initial-readers.json';
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (name, flags, ...args) => {
    if (flags === 'wx' && name.startsWith(marker + '.')) fs.appendFileSync(dated, ' ');
    return open(name, flags, ...args);
  });
  await assert.rejects(readers.initialize(c, current, prior, ref), /Reader sources changed/);
  assert.equal(fs.existsSync(marker), false);
});

for (const relative of [
  '.gdj-daily.json',
  'data/jobs/reports/daily-history-backup.json',
  'data/jobs/history/validation.json',
  'data/jobs/history/daily-backup-state.json',
]) {
  test('first marker refuses changed evidence during copy - ' + relative, async t => {
    const f = fixture(t);
    seal(f);
    const { c, current, prior, ref } = f;
    const marker = c.state + '/initial-readers.json';
    const source = c.root + '/' + relative, original = hash(source);
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === c.state + '/reader-cache-0/public-job-feed-latest.csv') {
        assert(!fs.existsSync(marker));
        fs.appendFileSync(source, ' ');
      }
      return rename(from, to);
    });
    await assert.rejects(readers.initialize(c, current, prior, ref), /Reader sources changed/);
    assert.notEqual(hash(source), original);
    assert(!fs.existsSync(marker));
  });
}

test('a configured first selection requires the final context check', async t => {
  const f = fixture(t);
  seal(f);
  const { c, current, prior, ref } = f;
  c.baseline = { reference: c.state + '/baseline.json', sha256: sha('{}') };
  put(c.baseline.reference, '{}');
  put(c.root + '/.gdj-daily.json', c);
  const marker = c.state + '/initial-readers.json';
  await assert.rejects(readers.initialize(c, current, prior, ref), /Missing reader context/);
  assert(!fs.existsSync(marker));
  let checked = false;
  const proofs = {
    async verifyContext() {
      assert(fs.readdirSync(c.state).some(n => n.startsWith('initial-readers.json.')));
      checked = true;
      await new Promise(resolve => setImmediate(resolve));
      fs.appendFileSync(c.root + '/data/jobs/gsheet-package/' + current.id + '/00_start_here.csv', ' ');
    },
  };
  await assert.rejects(readers.initialize(c, current, prior, ref, proofs), /Reader sources changed/);
  assert(checked);
  assert(!fs.existsSync(marker));
});

// Bind a declared producer output through the same receipt chain as the feed.
function bindOutput(release, name, value = file(name)) {
  const { selected, intent, receipt } = release;
  const proof = json(selected);
  proof.outputs[name] = value;
  put(selected, proof);
  put(intent, { ...json(intent), selection: file(selected) });
  put(receipt, { ...json(receipt), intent: file(intent) });
}

async function noSelection(f, error) {
  await assert.rejects(f.setup(), error);
  assert(!fs.existsSync(f.marker));
  for (const scope of ['job-finder', 'folder'])
    await assert.rejects(readers.select(f.c.root, scope), /initial-readers/);
}

for (const change of ['report bytes', 'report and state', 'owner', 'late owner', 'late output', 'optional input']) {
  test('first setup refuses conflicting producer evidence - ' + change, async t => {
    const f = fixture(t), release = seal(f);
    const { root } = f.c;
    const jobs = root + '/data/jobs/';
    const report = jobs + 'reports/daily-history-backup.json';
    const state = jobs + 'history/daily-backup-state.json';
    const terminal = root + '/operation-' + randomUUID() + '/refresh-complete.json';
    const runId = json(release.report).RunId;
    const health = jobs + 'reports/curated-submissions-health.json';
    bindOutput(release, report);
    bindOutput(release, health, null);
    if (change === 'report bytes') fs.appendFileSync(report, ' ');
    if (change === 'report and state') {
      const status = json(report), saved = json(state);
      status.LastVerified.folder = saved.lastVerified.folder = '/other/bundle';
      put(report, status);
      put(state, saved);
    }
    if (change === 'optional input') put(health, {});
    if (change === 'owner') put(terminal, { runId });
    if (change.startsWith('late')) {
      put(terminal, { runId: randomUUID() });
      const additional = root + '/data/jobs/reports/test-all-results.json';
      put(additional, { RunId: runId });
      bindOutput(release, additional);
      const open = fs.openSync;
      t.mock.method(fs, 'openSync', (name, flags, ...args) => {
        if (flags === 'wx' && name.startsWith(f.marker + '.')) {
          if (change === 'late owner') put(terminal, { runId });
          else fs.appendFileSync(additional, ' ');
        }
        return open(name, flags, ...args);
      });
    }
    await noSelection(f, change.endsWith('owner') ? /Competing refresh/ : /Released output changed|Reader sources changed/);
  });
}

test('first setup accepts exact outputs and a different run after an interrupted attempt', async t => {
  const f = fixture(t), release = seal(f);
  const { root } = f.c;
  const report = root + '/data/jobs/reports/daily-history-backup.json';
  bindOutput(release, report);
  const terminal = root + '/operation-' + randomUUID() + '/refresh-complete.json';
  put(terminal, { runId: randomUUID() });
  const rename = fs.renameSync;
  const interruption = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.marker) throw Error('Interrupted before first selection');
    return rename(from, to);
  });
  await noSelection(f, /Interrupted before first selection/);
  interruption.mock.restore();
  const text = fs.readFileSync(report, 'utf8');
  fs.appendFileSync(report, ' ');
  await noSelection(f, /Released output changed/);
  put(report, text);
  await f.setup();
  const selected = file(f.marker);
  put(terminal, { runId: json(release.report).RunId });
  await f.setup();
  assert.deepEqual(file(f.marker), selected);
  for (const scope of ['job-finder', 'folder']) {
    const view = await readers.select(root, scope);
    assert.equal(view.current.id, f.current.id);
    await view.check();
  }
});

function correctedSetup(t, change) {
  const f = fixture(t);
  const { c: { root }, current } = f;
  const release = seal(f);
  const jobs = root + '/data/jobs/';
  const report = jobs + 'reports/daily-history-backup.json';
  const state = jobs + 'history/daily-backup-state.json';
  const d = json(report), saved = json(state);
  const runId = randomUUID(), dir = root + '/operation-' + runId;
  Object.assign(d, { RunId: runId, RunType: 'PACKAGE_CORRECTION', SourceRunId: d.RunId,
    PackageRun: current.id, Generation: current.generation, DatabaseHash: current.database });
  saved.operations = [];
  if (change === 'unchanged') d.Backup = d.LastVerified.status = saved.lastVerified.status = 'UNCHANGED';
  if (change === 'supplement') {
    put(jobs + 'reports/history-backup-only.json', { ...d, RunId: randomUUID(), Mode: 'BACKUP_ONLY',
      RunType: undefined, SourceRunId: undefined, GeneratedAt: '2026-12-16T13:50:00.000Z', Imported: 0 });
    d.Backup = 'FAILED';
    d.LastVerified = null;
  }
  if (change === 'warning') d.Warnings = ['incomplete'];
  if (change === 'prepared') saved.operations.push({ state: 'prepared' });
  put(report, d);
  put(state, saved);
  const owner = { runId, kind: 'maintenance', ownerPid: process.pid };
  put(dir + '/release-intent.json', { ...owner, completed: 1 });
  put(dir + '/released.json', { ...owner, intent: file(dir + '/release-intent.json'), requiresAbsentBarrier: true });
  const closure = dir + '/history-backup-closure.json';
  const archive = { databaseHash: current.database, folder: saved.lastVerified.folder, members: 12,
    manifestHash: sha('manifest'), manifestFileHash: sha('file'), stateHash: hash(state),
    verificationHash: sha('verification'), fullRestore: true, reportMatches: true };
  if (change === 'incomplete restore') archive.fullRestore = false;
  if (change === 'state mismatch') archive.stateHash = sha('other state');
  if (change === 'simulated restore') archive.simulated = true;
  if (change !== 'missing proof') put(closure, {
    runId, status: file(report), history: 'PASS', backup: d.Backup, archive,
    generation: { id: current.generation, databaseHash: current.database },
    before: { archives: change === 'old bundle' ? ['daily'] : [] },
    after: { archives: ['daily'], journalHash: current.journal },
  });
  if (change === 'late proof') {
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (name, flags, ...args) => {
      if (flags === 'wx' && name.startsWith(f.marker + '.')) fs.appendFileSync(closure, ' ');
      return open(name, flags, ...args);
    });
  }
  return { f, report, state, release };
}

for (const change of ['unchanged', 'supplement', 'warning', 'prepared', 'missing proof',
  'incomplete restore', 'state mismatch', 'simulated restore', 'old bundle', 'late proof']) {
  test('first setup rejects correction with ' + change, async t => {
    const { f, report, state } = correctedSetup(t, change);
    const before = [file(report), file(state)];
    await noSelection(f, /Reconcile backup|Reader sources changed|correction proof/);
    assert.deepEqual([file(report), file(state)], before);
    if (['unchanged', 'supplement', 'warning', 'prepared'].includes(change)) {
      const history = require('../lib/daily/evidence').edition(f.c.root, f.current);
      assert.equal(history.report, null);
      assert.notEqual(history.state, 'RECOVERED');
    }
  });
}

test('first setup accepts a correction with one new verified backup and retains the source run', async t => {
  const { f, release } = correctedSetup(t);
  await f.setup();
  const view = await readers.select(f.c.root, 'edition');
  assert.equal(view.current.id, f.current.id);
  assert.equal(json(json(f.marker).readers.reference).run, json(release.report).RunId);
  await view.check();
});

test('first setup keeps a valid ordinary supplement separate from the failed original', async t => {
  const f = fixture(t);
  seal(f);
  const reports = f.c.root + '/data/jobs/reports/';
  const report = reports + 'daily-history-backup.json';
  const d = json(report);
  put(reports + 'history-backup-only.json', { ...d, Mode: 'BACKUP_ONLY', RunId: randomUUID(),
    Generation: f.current.generation, DatabaseHash: f.current.database, Imported: 0,
    GeneratedAt: '2026-12-16T13:50:00.000Z' });
  put(report, { ...d, Warnings: ['original failure'], Backup: 'FAILED', LastVerified: null });
  const before = file(report);
  await f.setup();
  assert.deepEqual(file(report), before);
  await (await readers.select(f.c.root, 'edition')).check();
});

for (const change of ['none', 'status', 'config']) {
  test('first setup checks released terminal and directory outputs - ' + change, async t => {
    const f = fixture(t), proof = seal(f);
    const { root } = f.c;
    const status = root + '/data/jobs/reports/refresh-job-feed-status.md';
    const config = root + '/data/config';
    const settings = config + '/public-sheet.json';
    const terminal = proof.ledger + '/refresh-complete.json';
    put(status, 'complete');
    put(settings, {});
    put(terminal, { runId: json(proof.report).RunId,
      outputs: { [proof.report]: file(proof.report), [proof.dated]: file(proof.dated), [status]: file(status) } });
    const selection = json(proof.selected);
    selection.trees['data/config'] = sha(JSON.stringify(inventory(config, root)));
    put(proof.selected, selection);
    bindOutput(proof, terminal);
    if (change === 'none') {
      await f.setup();
      await (await readers.select(root, 'edition')).check();
    } else {
      fs.appendFileSync(change === 'status' ? status : settings, ' ');
      await noSelection(f, /Released refresh report changed|Released directory changed/);
    }
  });
}
