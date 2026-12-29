'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { compareHistory, historyEvidence } = require('../lib/daily/history-sequence');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = o => JSON.stringify(o);
const put = (file, o) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = typeof o === 'string' ? o : bytes(o);
  fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
  return hash(data);
};

function start() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'history comparison '));
  const day = root + '/days/2024-02-04';
  const base = { id: '20240203-2102', generation: randomUUID(), ids: ['20240203-2102'],
    database: hash('base db'), journal: hash('base journal'), count: 2, upload: hash('base csv') };
  const packages = root + '/data/jobs/gsheet-package';
  base.validation = hash('seed validation');
  base.continuity = { version: 1, mapped: 5, base_generation: randomUUID(), timeline_sha256: hash('timeline'), unresolved: 0 };
  const priorManifest = { root: packages, database: root + '/data/jobs/history/jobs-history.duckdb',
    state: 'accepted', id: base.generation, newHash: base.database, companions: { validation: { newHash: base.validation } },
    sources: { root: packages, ids: base.ids, allIds: base.ids,
      files: { [base.id + '/01_good_documentation_jobs.csv']: base.upload }, skipped: [] } };
  base.journal = digest(priorManifest);
  const reader = { id: base.id, generation: base.generation, run: randomUUID(), upload: base.upload,
    journal: base.journal, slot: 0, host: root };
  const reference = root + '/previous/view.json';
  const prior = { reference, sha256: put(reference, reader) };
  const registry = root + '/registry.json';
  const policy = put(day + '/policy.json', { registry: { reference: registry, sha256: put(registry, {}) } });
  const profileId = { device: 1, inode: 2, mode: 384, sha256: hash('profile') };
  const request = { day: '2024-02-04', revision: '1'.repeat(40), siteRevision: '2'.repeat(40), profileId, base };
  const review = { request: put(day + '/request.json', request), prior, policy };
  const input = { root, day, review, simulation: true };
  return { root, day, request, input, reader, priorManifest };
}

test('request alone keeps the prior reader and never authorizes launch', () => {
  const { input, reader } = start();
  const result = compareHistory(input);
  assert.equal(result.state, 'LAUNCH_UNCONFIRMED');
  assert.equal(result.reader.id, reader.id);
  assert.equal(result.reader.run, reader.run);
  assert.equal(result.comparisonOnly, true);
  assert.match(result.next, /spent/);
  assert.deepEqual(compareHistory(input), result);
});

function interrupt(s) {
  const { root, day, input: { review }, request } = s;
  const source = randomUUID(), incident = randomUUID();
  const dir = root + '/operation-' + incident;
  const launch = { request: review.request, at: '2024-02-04T09:00:00Z' };
  review.launch = put(day + '/launch.json', launch);
  const run = { RunId: source, StartedAt: launch.at, ProjectRoot: root, GitRevision: request.revision,
    Status: 'RECOVERY_REQUIRED', OwnershipRelease: { OperationId: incident, Receipt: dir + '/released.json',
      Barrier: root + '/operation.release', RequiresAbsentBarrier: true } };
  review.source = put(root + '/data/jobs/reports/refresh-run.json', run);
  put(dir + '/daily-plan.json', { run: source, profile: request.profileId, request: review.request });
  review.recovery = put(dir + '/recovery.json', { kind: 'refresh', runId: incident, ownerPid: 91 });
  return Object.assign(s, { source, incident, dir });
}

test('an interrupted owner keeps the source and requires release evidence', () => {
  const s = interrupt(start());
  const r = compareHistory(s.input);
  assert.equal(r.state, 'RELEASE_REQUIRED');
  assert.equal(r.source, s.source);
  assert.equal(r.operation, s.incident);
  assert.equal(r.reader.run, s.reader.run);
  assert.deepEqual(compareHistory(s.input), r);
});

test('a synthetic input cannot be presented as a saved incident', () => {
  const { input } = interrupt(start());
  assert.equal(compareHistory({ ...input, simulation: false }).state, 'UNREVIEWED');
});

test('an unrecognized published recovery cannot close a request', () => {
  const s = interrupt(start());
  s.input.review.certificate = put(s.day + '/published-recovery.json', { proof: { day: s.request.day } });
  const result = compareHistory(s.input);
  assert.equal(result.state, 'CERTIFICATE_REQUIRED');
  assert.equal(result.reader.id, s.reader.id);
});

test('explicit competing successors block the chain regardless of directory order', () => {
  const s = interrupt(start());
  for (let i = 0; i < 2; i++) {
    const runId = randomUUID();
    put(s.root + '/operation-' + runId + '/predecessor.json', { runId, predecessor: s.incident });
  }
  const result = compareHistory(s.input);
  assert.equal(result.state, 'SEQUENCE_CONFLICT');
  assert.equal(result.reader.run, s.reader.run);
});

const { file } = require('../lib/fixture-trend-contract');
const digest = value => hash(bytes(value));
const limits = { scope: 'HISTORY_ONLY', readerSelected: false, publication: false, collection: false };
const at = '2024-02-04T10:00:00Z';

// Store the expected first gap beside each write. Hide the suffix in reverse
// order so every read sees the same original file identities as the writer.
function series(fault) {
  const s = interrupt(start());
  const { root, day, input: { review }, request, incident, source } = s;
  const jobs = root + '/data/jobs';
  const database = jobs + '/history/jobs-history.duckdb';
  const packages = jobs + '/gsheet-package';
  const writes = [];
  let gap = 'RELEASE_REQUIRED';
  function add(name, data, after = gap) {
    const pin = put(name, data);
    gap = after;
    writes.push({ name, gap });
    return pin;
  }
  const base = request.base;
  const prior = s.priorManifest;
  add(database + '.operations/' + prior.id + '/manifest.json', prior);
  review.original = add(jobs + '/reports/daily-history-backup.json', { RunId: source, History: 'FAILED',
    Backup: 'NOT_RUN', LastVerified: { snapshot: base.id, generation: base.generation, databaseHash: base.database } });
  let before = { journalHash: base.journal, temp: [], prepared: [], operations: [prior.id], archives: [], backup: [] };
  let previous = prior, state = hash('initial state'), parent, current, auditPin, audit;
  const profile = root + '/profile';
  add(profile, 'profile');
  for (const correction of [false, true]) {
    const runId = randomUUID(), ownerPid = correction ? 93 : 92;
    const dir = root + '/operation-' + runId;
    const id = correction ? '20240204-1017' : '20240204-0936';
    const kind = correction ? 'maintenance' : 'history-recovery';
    const pins = { run: runId };
    review[correction ? 'correction' : 'repair'] = pins;
    const pkg = packages + '/' + id;
    const InputPath = pkg + '/01_good_documentation_jobs.csv';
    const ReviewCsv = pkg + '/01_good_documentation_jobs-url-review.csv';
    const count = correction ? 3 : 4;
    const upload = add(InputPath, 'Title\nA\nB\nC\n' + (correction ? '' : 'D\n'));
    if (correction) review.editorial = add(day + '/editorial.json', { id, parent: parent.id, sourceRun: source,
      parentCsv: parent.upload, parentAudit: auditPin.sha256, upload, rows: count });
    audit = { output: count, reviewSha256: add(ReviewCsv, 'Review\n'), policySha256: digest({}),
      topSha256: add(pkg + '/03_top_matches_full.csv', 'Title\nA\n') };
    if (correction) audit.editorial = { decision: review.editorial };
    const reference = pkg + '/01_good_documentation_jobs-url-check-summary.json';
    add(reference, { InputPath, ReviewCsv, KeptRows: count, DailyPolicy: audit });
    auditPin = { reference, ...file(reference) };
    const sources = { root: packages, ids: [...previous.sources.ids, id], allIds: [...previous.sources.allIds, id],
      files: { ...previous.sources.files, [id + '/01_good_documentation_jobs.csv']: upload }, skipped: [] };
    const { root: ignored, ...stable } = sources;
    const result = { format: 'v2', latest: { snapshot_id: id, good_postings: count }, continuity: base.continuity,
      errors: [], pending_snapshots: [] };
    const plan = { snapshot: id, generation: previous.id, database: previous.newHash, journal: before.journalHash,
      before, state, manifest: digest(previous), sources: digest(stable), upload, audit: digest(result), payloadBytes: 101 };
    let binding;
    if (correction) {
      pins.plan = add(dir + '/child-plan.json', { ...limits, runId, plan, parent: parent.id });
    } else {
      const outer = add(dir + '/original-outer', { runId: incident, operation: 'refresh', pid: 91 });
      const inner = add(dir + '/original-inner', { pid: 91 });
      binding = { ...limits, mode: 'update', predecessor: incident, request: review.request, previous: request.revision,
        revision: '3'.repeat(40), tree: '4'.repeat(40), site: request.siteRevision, outer, inner, recovery: review.recovery,
        draft: id, generation: base.generation, previousDatabase: base.database, upload, plan,
        priorProfile: request.profileId.sha256, newProfile: hash('new'), retainedProfile: profile };
      pins.plan = add(dir + '/predecessor.json', { runId, kind, ownerPid, previousPid: 91, predecessor: incident,
        outer: file(dir + '/original-outer'), inner: file(dir + '/original-inner'), binding });
    }
    add(dir + '/release-intent.json', { kind, runId, ownerPid, completed: 1 });
    pins.release = add(dir + '/released.json', { runId, kind, ownerPid, requiresAbsentBarrier: true,
      intent: file(dir + '/release-intent.json') }, 'ACCEPTANCE_REQUIRED');
    const generation = randomUUID();
    const db = 'db-' + generation;
    const databaseHash = hash(db);
    const op = database + '.operations/' + generation;
    const validation = add(op + '/after-validation', { status: 'passed', generation, database_sha256: databaseHash,
      source_manifest_hash: digest(sources), ...result });
    const manifest = { root: packages, database, kind: 'update', state: 'accepted', id: generation,
      oldHash: plan.database, newHash: databaseHash, sources, companions: { validation: { newHash: validation } } };
    const manifestHash = add(op + '/manifest.json', manifest);
    const journal = digest(manifest);
    current = { id, upload, generation, database: databaseHash, validation, journal, ids: sources.ids,
      count, continuity: result.continuity };
    if (correction) {
      add(database, db);
      add(database + '.history-operation.json', manifest);
      add(jobs + '/history/validation.json', fs.readFileSync(op + '/after-validation', 'utf8'));
    }
    const folder = root + '/archive/' + id;
    const lastVerified = { status: 'PASS', snapshot: id, generation, databaseHash, folder, verifiedAt: at };
    const status = { RunId: runId, History: 'PASS', Backup: 'PASS', Imported: 1, LatestSnapshot: id,
      GeneratedAt: at, Warnings: [], LastVerified: lastVerified };
    const owned = { id: generation, oldHash: manifest.oldHash, newHash: databaseHash, manifestHash,
      createdAt: at, state: 'owned' };
    const backupState = { lastVerified, operations: [owned] };
    // Apply the fault before hashing so all references still agree.
    const mutate = records => {
      if (fault && correction === fault.correction && records[fault.part])
        records[fault.part][fault.key] = fault.value;
    };
    mutate({ state: backupState, report: status, verification: lastVerified });
    state = digest(backupState);
    const archive = { folder, stateHash: state, databaseHash, fullRestore: true, reportMatches: true, manifestHash: hash(id) };
    const after = { ...before, journalHash: journal, operations: [...before.operations, generation].sort(),
      archives: [...before.archives, id].sort() };
    const closure = { before, after, history: 'PASS', backup: 'PASS', archive,
      generation: { id: generation, databaseHash, manifestHash, companions: { validation } } };
    mutate({ closure, archive });
    pins.result = add(dir + '/history-result.json', { ...limits, runId, generation, ...(correction ?
      { parent: parent.id, child: id, imported: 1, upload, archive: archive.manifestHash } :
      { kind, package: id, binding: digest(binding), predecessor: incident, status: digest(status),
        closure: digest(closure) }) }, 'BACKUP_REQUIRED');
    pins.status = add(dir + '/history-status.json', status);
    if (correction) add(jobs + '/history/daily-backup-state.json', backupState);
    pins.closure = add(dir + '/history-backup-closure.json', closure, correction ? 'CLOSURE_REQUIRED' : 'RELEASE_REQUIRED');
    if (!correction) parent = current;
    previous = manifest;
    before = after;
  }
  const c = review.correction;
  review.reconciliation = add(day + '/reconciliation.json', { request: review.request, parent: review.repair.run,
    source, child: current.id, upload: current.upload, operation: c.run, generation: current.generation,
    files: { 'child-plan': c.plan, 'history-result': c.result, 'history-status': c.status,
      'history-backup-closure': c.closure, released: c.release } });
  add(day + '/accepted.json', { current, run: source, op: incident, audit, auditPin,
    recoveredBy: review.repair.run, correction: c.run });
  const candidate = add(day + '/candidate.json', { packageId: current.id, database: current.database,
    generation: current.generation, listingCount: current.count });
  const reference = root + '/selected/view.json';
  const readers = { reference, sha256: add(reference, { ...current, run: source, slot: 1 }) };
  review.done = add(day + '/done.json', { request: review.request, readers, candidate,
    reconciliation: review.reconciliation }, 'RECOVERED');
  return { ...s, writes, current };
}

for (const correction of [false, true]) {
  const step = correction ? 'correction' : 'repair';
  const parts = ['report', 'verification', 'closure', 'archive'];
  if (correction) parts.push('state');
  for (const part of parts) {
    for (const [key, value] of Object.entries({ scope: 'fixture', Simulation: true, simulated: true })) {
      test(step + ' rejects ' + key + ' on the ' + part + ' with matching hashes', () => {
        const s = series({ correction, part, key, value });
        const r = compareHistory(s.input);
        assert.equal(r.state, 'BACKUP_REQUIRED');
        assert.equal(r.history, 'ACCEPTED');
        assert.equal(r.steps.length, correction ? 2 : 1);
        assert.equal(r.steps.at(-1).backup, undefined);
        assert.equal(r.reader.sha256, s.input.review.prior.sha256);
        assert.deepEqual(compareHistory(s.input), r);
        assert.throws(() => archivedHistory(s), /Scoped backup evidence/);
      });
    }
  }
}

test('two releases, two imports and a separate closure preserve the source', () => {
  const s = series();
  const r = compareHistory(s.input);
  assert.equal(r.state, 'RECOVERED', JSON.stringify(r));
  assert.equal(r.reader.run, s.source);
  assert.equal(r.count, 3);
  assert.equal(r.ids, 3);
  assert.equal(r.reader.id, s.current.id);
  assert.equal(r.publication, 'UNVERIFIED');
});

test('each incomplete evidence set has one repeatable gap, preserves the exact reader and dispatches nothing', t => {
  const s = series();
  const prefix = ['request.json', 'launch.json'].map(name => s.day + '/' + name);
  const origin = [s.root + '/data/jobs/reports/refresh-run.json', s.dir + '/daily-plan.json', s.dir + '/recovery.json'];
  const cuts = [{ name: prefix[0], gap: 'LAUNCH_UNCONFIRMED' },
    ...[prefix[1], ...origin].map(name => ({ name, gap: 'RELEASE_REQUIRED' })), ...s.writes];
  for (const { name, gap } of cuts.reverse()) {
    const r = compareHistory(s.input);
    assert.equal(r.state, gap, name + ' ' + JSON.stringify(r));
    assert.deepEqual(compareHistory(s.input), r);
    assert.equal(r.reader.sha256, gap === 'RECOVERED' ? file(s.root + '/selected/view.json').sha256 : s.input.review.prior.sha256);
    if (gap === 'BACKUP_REQUIRED') assert.equal(r.history, 'ACCEPTED');
    if (gap === 'CLOSURE_REQUIRED') assert.equal(r.history, 'RECOVERED');
    fs.renameSync(name, name + '.future');
  }
  t.diagnostic(cuts.length + ' evidence boundaries checked twice');
});

function change(name, update) {
  const value = JSON.parse(fs.readFileSync(name));
  update(value);
  fs.writeFileSync(name, bytes(value));
  return digest(value);
}

test('conflicting evidence cannot replace the prior reader', t => {
  const cases = {
    'active barrier': s => put(s.root + '/operation.release', {}),
    'history lease': s => put(s.root + '/data/jobs/history/jobs-history.duckdb.history-lock', {}),
    'stale owner': (s, d, r) => r.release = change(d + '/released.json', x => x.ownerPid++),
    'missing barrier proof': (s, d, r) => r.release = change(d + '/released.json', x => delete x.requiresAbsentBarrier),
    'unknown transition': (s, d, r) => r.plan = change(d + '/child-plan.json', x => x.scope = 'REPLACE'),
    'changed prior inventory': (s, d, r) => r.plan = change(d + '/child-plan.json', x => x.plan.before.archives = []),
    'wrong generation': (s, d, r) => r.result = change(d + '/history-result.json', x => x.generation = randomUUID()),
    'competing correction': s => put(s.root + '/operation-' + randomUUID() + '/child-plan.json', { parent: '20240204-0936' }),
    'stale release': (s, d) => change(d + '/release-intent.json', x => x.selection = true),
    'substituted package': s => fs.appendFileSync(s.root + '/data/jobs/gsheet-package/' + s.current.id +
      '/01_good_documentation_jobs.csv', 'X\n'),
    'wrong reconciliation': s => s.input.review.done = change(s.day + '/done.json', x => x.reconciliation = hash('other')),
    'reader missing': s => fs.renameSync(s.root + '/selected/view.json', s.root + '/other'),
    'different registry': s => {
      const reference = s.root + '/other-policy.json';
      const registry = { reference, sha256: put(reference, { version: 4 }) };
      s.input.review.policy = change(s.day + '/policy.json', x => x.registry = registry);
    },
    'simulated status': (s, d, r) => r.status = change(d + '/history-status.json', x => x.Simulation = true),
    'unknown source link': s => put(s.root + '/operation-' + randomUUID() + '/history-status.json',
      { RepairOfRunId: s.source, RunType: 'UNKNOWN' }),
  };
  for (const [label, tamper] of Object.entries(cases)) {
    const s = series();
    const pins = s.input.review.correction;
    tamper(s, s.root + '/operation-' + pins.run, pins);
    const r = compareHistory(s.input);
    assert.notEqual(r.state, 'RECOVERED', label);
    assert.equal(r.reader.sha256, s.input.review.prior.sha256, label);
    assert.deepEqual(compareHistory(s.input), r);
  }
  t.diagnostic(Object.keys(cases).length + ' conflicts');
});

test('missing closure, selection and publication are distinct', () => {
  const s = series();
  fs.renameSync(s.root + '/selected/view.json', s.root + '/outside-view');
  const head = compareHistory(s.input);
  assert.equal(head.state, 'READER_REQUIRED');
  assert.equal(head.history, 'RECOVERED');
  assert.equal(head.closure, s.input.review.reconciliation);
  assert.equal(head.reader.sha256, s.input.review.prior.sha256);
  assert.equal(head.publication, 'UNVERIFIED');
  const { history, saved } = historyEvidence(s.input);
  assert.deepEqual(history, head);
  assert.deepEqual(saved.current, s.current);
  assert.equal(saved.report.RunId, s.input.review.correction.run);
  assert.equal(saved.closure.archive.databaseHash, s.current.database);
  fs.renameSync(s.day + '/done.json', s.day + '/other');
  const prior = compareHistory(s.input);
  assert.equal(prior.state, 'CLOSURE_REQUIRED');
  assert.equal(prior.history, 'RECOVERED');
  assert.equal(prior.closure, undefined);
});

test('import and backup writes before either release never spend the request or select a reader', () => {
  for (const which of ['repair', 'correction']) {
    const s = series();
    const dir = s.root + '/operation-' + s.input.review[which].run;
    const history = s.root + '/data/jobs/history';
    const database = history + '/jobs-history.duckdb';
    const journal = database + '.history-operation.json';
    const state = history + '/daily-backup-state.json';
    const validation = history + '/validation.json';
    const generation = JSON.parse(fs.readFileSync(dir + '/history-result.json')).generation;
    const operation = database + '.operations/' + generation;
    const manifest = operation + '/manifest.json';
    const accepted = JSON.parse(fs.readFileSync(manifest));
    const receipt = dir + '/released.json';
    const intent = dir + '/release-intent.json';
    const result = dir + '/history-result.json';
    const status = dir + '/history-status.json';
    const closure = dir + '/history-backup-closure.json';
    const launch = file(s.day + '/launch.json');
    const before = file(s.input.review.prior.reference);
    const suffix = s.writes.slice(s.writes.findIndex(x => x.name === closure) + 1);
    for (const { name } of suffix) fs.renameSync(name, name + '.future');
    const hold = () => {
      const r = compareHistory(s.input);
      assert.equal(r.state, 'RELEASE_REQUIRED', JSON.stringify(r));
      assert.equal(r.reader.sha256, s.input.review.prior.sha256);
      assert.deepEqual(compareHistory(s.input), r);
      assert.deepEqual(file(s.day + '/launch.json'), launch);
      assert.deepEqual(file(s.input.review.prior.reference), before);
    };
    for (const name of [receipt, intent, result, status, closure, state, validation, manifest, journal, database]) {
      if (fs.existsSync(name)) fs.renameSync(name, name + '.later');
    }
    const write = (name, value) => {
      fs.writeFileSync(name, bytes(value));
      hold();
    };
    const restore = name => {
      fs.renameSync(name + '.later', name);
      hold();
    };
    write(journal, { ...accepted, state: 'prepared' });
    put(database, 'db-' + generation);
    hold();
    write(journal, { ...accepted, state: 'replaced' });
    put(history + '/README.md', 'Updated history');
    hold();
    put(validation, fs.readFileSync(operation + '/after-validation', 'utf8'));
    hold();
    put(s.root + '/data/jobs/reports/jobs-history-report.md', 'Updated report');
    hold();
    write(journal, accepted);
    restore(manifest);
    const operations = [{ id: generation, oldHash: accepted.oldHash, newHash: accepted.newHash,
      manifestHash: file(manifest).sha256, createdAt: at, state: 'owned' }];
    write(state, { operations });
    write(state, { lastVerified: JSON.parse(fs.readFileSync(status + '.later')).LastVerified, operations });
    for (const name of [status, closure, result, intent]) restore(name);
    put(s.root + '/operation.lock', { runId: s.input.review[which].run });
    hold();
    put(s.root + '/operation.release', { runId: s.input.review[which].run });
    hold();
    fs.renameSync(s.root + '/operation.lock', s.root + '/claim-removed');
    hold();
    restore(receipt);
    fs.renameSync(s.root + '/operation.release', s.root + '/barrier-cleared');
    const cleared = compareHistory(s.input);
    assert.equal(cleared.state, which === 'repair' ? 'RELEASE_REQUIRED' : 'CLOSURE_REQUIRED', JSON.stringify(cleared));
    assert.equal(cleared.steps.length, which === 'repair' ? 1 : 2);
    assert.equal(cleared.reader.sha256, s.input.review.prior.sha256);
    assert.deepEqual(compareHistory(s.input), cleared);
  }
});

test('a missing repair release takes precedence over unrelated unreadable statuses', () => {
  const s = series();
  const repair = s.root + '/operation-' + s.input.review.repair.run;
  fs.renameSync(repair + '/released.json', repair + '/held');
  put(s.root + '/operation-' + randomUUID() + '/history-status.json', '{');
  const r = compareHistory(s.input);
  assert.equal(r.state, 'RELEASE_REQUIRED');
  assert.equal(r.evidence, 'released.json');
  fs.renameSync(repair + '/held', repair + '/released.json');
  assert.equal(compareHistory(s.input).state, 'SEQUENCE_CONFLICT');
});

test('a broken receipt stops comparison before a later malformed status', () => {
  const s = series();
  const repair = s.root + '/operation-' + s.input.review.repair.run;
  fs.renameSync(repair + '/released.json', repair + '/held');
  fs.appendFileSync(s.root + '/operation-' + s.input.review.correction.run + '/history-status.json', '{');
  const r = compareHistory(s.input);
  assert.equal(r.state, 'RELEASE_REQUIRED');
  assert.equal(r.evidence, 'released.json');
  assert.equal(r.reader.sha256, s.input.review.prior.sha256);
});

// Exercise the archived history reader directly. This fixture has no approved
// publication receipt and cannot pass the separate certificate allowlist.
function archivedHistory(s, omitCorrection = false) {
  const { root, source, incident, current, input: { review } } = s;
  const read = name => JSON.parse(fs.readFileSync(name));
  const ledger = run => root + '/operation-' + run;
  const closure = run => read(ledger(run) + '/history-backup-closure.json');
  const original = { report: review.source, backupReport: review.original };
  const key = 'history-backup-closure.json';
  const interruptHash = put(ledger(incident) + '/' + key, { after: closure(review.repair.run).before });
  const ledgers = [review.repair, review.correction].map(({ run }) => {
    const dir = ledger(run);
    const names = fs.readdirSync(dir, { recursive: true }).sort()
      .filter(name => fs.lstatSync(dir + '/' + name).isFile());
    return { run, hash: digest(names.map(name => [name, hash(fs.readFileSync(dir + '/' + name))])) };
  });
  const report = review.correction.run;
  const archive = { report, state: closure(report).archive.stateHash,
    folder: root + '/archive/' + current.id, verifiedAt: at };
  const baseline = s.request.base;
  if (omitCorrection) ledgers.pop();
  const proof = { source, incident, current, original, interrupt: { [key]: interruptHash }, ledgers, archive, baseline };
  return require('../lib/daily/published-recovery').history({ root, baseline }, current, proof);
}

test('archived correction requires the named report inside the verified ledgers', () => {
  const clean = archivedHistory(series());
  assert.equal(clean.state, 'RECOVERED');
  assert.equal(clean.original, 'NOT_RUN');
  assert.throws(() => archivedHistory(series(), true), /Missing archived correction report/);
});
