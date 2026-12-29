'use strict';
// Comparison only. Never infer authority from a directory name, date or current profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { file, directory, present, sha } = require('../fixture-trend-contract');
const { uuid } = require('../release-evidence');
const hex = /^[0-9a-f]{64}$/;
const same = assert.deepStrictEqual;
const packageId = /^\d{8}-\d{4}$/;

// Hashes of the independently reviewed comparison inputs (December 17–19).
// Only these exact review objects may be described as saved evidence.
const saved = new Set([
  '2c2de0cd0bf10f2894c07bac6f248c10d4eeaba3c17af3eae5f3f4b60e156b3a',
  'ab3490b02a240a05a9bf7d83dc7829a0ef1bc6d904c6febc063fce40cb5d3703',
  '2ef1c47c3ea12c08354ef363f362fdad4837a21dd19fe0bee3b17132a91f5577',
]);

function record(name, digest) {
  assert.equal(fs.realpathSync(name), name);
  const identity = file(name);
  assert.equal(fs.lstatSync(name).nlink, 1);
  const data = fs.readFileSync(name);
  same(sha(data), identity.sha256);
  if (digest !== undefined) {
    assert.match(digest, hex);
    same(identity.sha256, digest);
  }
  return JSON.parse(data);
}

function view(ref, base) {
  assert.match(ref.sha256, hex);
  const m = record(ref.reference, ref.sha256);
  for (const key of ['id', 'generation', 'journal', 'upload']) same(m[key], base[key]);
  assert.match(m.run, uuid);
  assert([0, 1].includes(m.slot));
  return { id: m.id, run: m.run, generation: m.generation, slot: m.slot, sha256: ref.sha256 };
}

function released(dir, run, kind, expected, archived = false) {
  const receipt = record(dir + '/released.json', expected);
  const p = dir + '/release-intent.json';
  const intent = record(p);
  same([intent.runId, intent.kind, receipt.runId, receipt.kind], [run, kind, run, kind]);
  assert(Number.isSafeInteger(intent.ownerPid) && intent.ownerPid > 0);
  same(receipt.ownerPid, intent.ownerPid);
  assert(Number.isSafeInteger(intent.completed) && intent.completed > 0);
  same(receipt.requiresAbsentBarrier, true);
  assert(!intent.selection && !present(dir + '/release-failed.json') && !present(dir + '/recovery.json'));
  // For an archived certificate the ledger digest authenticates both original objects.
  // Current filesystem identifiers describe the copy, not the original operation.
  if (archived) same(receipt.intent.sha256, file(p).sha256);
  else same(receipt.intent, file(p));
  return receipt;
}

function exceptional({ root, day, snapshot, review }, report, evidence) {
  const saved = require('./published-recovery');
  assert.match(review.certificate, hex);
  record(day + '/' + saved.marker, review.certificate);
  const recovered = saved.load(day);
  const p = recovered.proof;
  same([p.source, p.incident, p.previous.view], [report.source, report.operation, report.reader.sha256]);
  same(p.ledgers.length, 2);
  const { m, ref } = saved.head({ root }, recovered);
  // Keep the same closure bytes across the certificate's complete ledger check.
  const closurePath = snapshot + '/operation-' + p.archive.report + '/history-backup-closure.json';
  const identity = file(closurePath);
  const closure = record(closurePath, identity.sha256);
  const history = saved.history({ root: snapshot, baseline: p.baseline }, p.current, p);
  same(file(closurePath), identity);
  const [repair, correction] = p.ledgers.map(x => x.run);
  same(history.backupRun, correction);
  const parent = snapshot + '/operation-' + repair;
  const child = snapshot + '/operation-' + correction;
  released(parent, repair, 'history-recovery', undefined, true);
  released(child, correction, 'maintenance', undefined, true);
  const first = record(parent + '/history-result.json');
  const second = record(child + '/history-result.json');
  same([first.predecessor, second.parent, second.child, second.imported], [p.incident, first.package, m.id, 1]);
  unique(root, review, report, repair, correction, [first.package, second.child]);
  const receipt = record(p.release.reference, p.release.sha256);
  const { candidate } = record(p.review.reference, p.review.sha256);
  saved.publication(p, { receipt, receiptSha256: p.release.sha256, previous: { handoff: candidate.current.handoff } },
    p.current, p.nextDay, 'run');
  const original = record(snapshot + '/data/jobs/reports/daily-history-backup.json', p.original.backupReport);
  same(original.RunId, p.source);
  require('./admission').idle(root);
  const reader = view(ref, p.current);
  evidence.saved = { current: p.current, report: history.report, archive: p.archive, closure };
  return { ...report, state: 'RECOVERED', history: 'RECOVERED', kind: history.kind,
    original: { ...report.original, history: original.History, backup: original.Backup },
    steps: [repair, correction], reader, closure: 'CERTIFICATE',
    publication: 'SAVED_RECEIPT', backup: history.report.Backup, count: p.current.count,
    next: 'Preserve the exceptional reader and both ledgers. No ordinary completion is implied.' };
}

// Each claim must belong to the reviewed edge, even when a rival lacks a receipt.
function unique(root, review, report, repair, correction, packages = []) {
  const incident = report.operation;
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith('operation-')) continue;
    const dir = root + '/' + name;
    directory(dir);
    const run = name.slice('operation-'.length);
    const read = key => {
      const p = dir + '/' + key + '.json';
      return present(p) ? record(p) : {};
    };
    const daily = read('daily-plan');
    if (daily.request === review.request || daily.run === report.source) same(run, incident);
    const link = read('recovery-link');
    assert(link.request !== review.request);
    if (link.failedOperation === incident || link.originalRequest === review.request) {
      // December 17's separately requested refresh cannot release the interrupted owner.
      same(run, '00000000-0000-4000-8000-000000000001');
      same([link.originalRequest, link.failedRun], [review.request, report.source]);
      record(dir + '/recovery-link.json', '75c653f7beef01d969bcf32de19e4c7352cf494a01aace6feb65f06787b65ece');
    }
    // Expected records are checked in sequence. A damaged later status
    // must not hide a missing earlier release.
    const expected = run === repair || run === correction;
    if (!expected) {
      const status = read('history-status');
      if (review.run) assert.notEqual(status.RunId, review.run, 'Conflicting backup owner');
      assert(status.SourceRunId !== report.source && status.RepairOfRunId !== report.source);
    }
    const keys = expected ? [run === repair ? 'child-plan' : 'predecessor'] :
      ['predecessor', 'history-result', 'child-plan'];
    for (const key of keys) {
      const edge = read(key);
      if (expected) same(edge, {});
      if (edge.predecessor === incident || edge.binding?.request === review.request) {
        same(run, repair);
        same(edge.runId, run);
        same(edge.predecessor, incident);
      }
      if (edge.predecessor && [repair, correction].includes(edge.predecessor)) assert.fail();
      if (edge.parent && packages.includes(edge.parent)) {
        same([run, edge.runId, edge.parent], [correction, correction, packages[0]]);
      }
    }
  }
}

const checks = require('../history-recovery-checks');
const digest = value => sha(JSON.stringify(value));
function limited(value) {
  same([value.scope, value.readerSelected, value.collection, value.publication], ['HISTORY_ONLY', false, false, false]);
  assert(!value.Simulation && !value.simulated);
}

function successor(ctx, pins, previous, parent) {
  const { root, review, recovery, request, report } = ctx;
  const { run } = pins;
  if (parent) assert.notEqual(run, ctx.review.repair.run);
  assert.match(run, uuid);
  assert(![report.operation, report.source].includes(run));
  const dir = root + '/operation-' + run;
  const kind = parent ? 'maintenance' : 'history-recovery';
  assert.match(pins.plan, hex);
  assert.match(pins.release, hex);
  const edge = record(dir + (parent ? '/child-plan.json' : '/predecessor.json'), pins.plan);
  same(edge.runId, run);
  const receipt = released(dir, run, kind, pins.release);
  if (parent) {
    limited(edge);
    same(edge.parent, previous.id);
  } else {
    const b = edge.binding;
    limited(b);
    same([edge.kind, edge.predecessor, edge.previousPid, edge.ownerPid],
      [kind, report.operation, recovery.ownerPid, receipt.ownerPid]);
    same([b.mode, b.request, b.previous, b.site, b.priorProfile, b.recovery, b.predecessor],
      ['update', review.request, request.revision, request.siteRevision, request.profileId.sha256,
        review.recovery, report.operation]);
    for (const rev of [b.revision, b.tree]) assert.match(rev, /^[a-f0-9]{40}$/);
    assert.match(b.newProfile, hex);
    same(file(b.retainedProfile).sha256, b.priorProfile);
    same([b.generation, b.previousDatabase, b.draft, b.upload],
      [previous.generation, previous.database, b.plan.snapshot, b.plan.upload]);
    for (const name of ['outer', 'inner']) {
      const p = dir + '/original-' + name;
      same(file(p), edge[name]);
      const lock = record(p, b[name]);
      same(lock.pid, recovery.ownerPid);
      if (name === 'outer') same([lock.runId, lock.operation], [report.operation, 'refresh']);
    }
  }
  const plan = checks.planFor(parent ? edge.plan : edge.binding.plan);
  same([plan.generation, plan.database, plan.journal], [previous.generation, previous.database, previous.journal]);
  if (parent) {
    same(plan.before, parent.proof.after);
    same(plan.state, parent.proof.archive.stateHash);
  }
  return { dir, run, pins, edge, plan };
}

function accepted(ctx, operation, previous, parent) {
  const { jobs, root, review, report } = ctx;
  const { dir, run, pins, edge, plan } = operation;
  const id = plan.snapshot;
  assert.match(pins.result, hex);
  const result = record(dir + '/history-result.json', pins.result);
  limited(result);
  same(result.runId, run);
  if (parent) {
    same([result.parent, result.child, result.imported, result.upload], [previous.id, id, 1, plan.upload]);
  } else {
    same([result.predecessor, result.kind, result.package, result.binding],
      [report.operation, 'history-recovery', id, digest(edge.binding)]);
  }
  const generation = result.generation;
  assert.match(generation, uuid);
  assert(!plan.before.operations.includes(generation));
  const database = jobs + '/history/jobs-history.duckdb';
  const ops = database + '.operations/';
  const prior = record(ops + previous.generation + '/manifest.json', plan.manifest);
  same([digest(prior), prior.id, prior.newHash, prior.database, prior.state, prior.root],
    [previous.journal, previous.generation, previous.database, database, 'accepted', jobs + '/gsheet-package']);
  same(prior.sources.ids, previous.ids);
  same(prior.sources.files[previous.id + '/01_good_documentation_jobs.csv'], previous.upload);
  same(prior.companions.validation.newHash, previous.validation);
  assert(id > previous.id);
  const manifest = ops + generation + '/manifest.json';
  const j = record(manifest);
  same([j.state, j.kind, j.id, j.database, j.oldHash, j.root],
    ['accepted', 'update', generation, database, plan.database, prior.root]);
  assert.match(j.newHash, hex);
  assert.notEqual(j.newHash, j.oldHash);
  const { root: packages, ...stable } = j.sources;
  same(packages, prior.root);
  same(digest(stable), plan.sources);
  for (const key of ['ids', 'allIds']) {
    assert(!prior.sources[key].includes(id));
    same(stable[key], [...prior.sources[key], id]);
  }
  same(stable.skipped, prior.sources.skipped);
  const files = stable.files;
  const added = Object.keys(files).filter(k => !Object.hasOwn(prior.sources.files, k));
  for (const [name, pin] of Object.entries(prior.sources.files)) same(files[name], pin);
  for (const name of added) {
    assert(name.startsWith(id + '/') && path.dirname(name) === id);
    same(file(packages + '/' + name).sha256, files[name]);
  }
  const csv = id + '/01_good_documentation_jobs.csv';
  same(files[csv], plan.upload);
  const validation = j.companions.validation.newHash;
  assert.match(validation, hex);
  const v = record(ops + generation + '/after-validation', validation);
  const { status, generation: gen, database_sha256, source_manifest_hash, ...audit } = v;
  same([status, gen, database_sha256, source_manifest_hash], ['passed', generation, j.newHash, digest(j.sources)]);
  checks.candidate(plan, audit);
  require('./admission').continuity(v, previous.continuity);
  const count = require('../csv').parseCsvRecords(fs.readFileSync(packages + '/' + csv, 'utf8')).rows.length;
  require('./evidence').checkListingCount(audit.latest.good_postings, count);
  const current = { id, generation, database: j.newHash, validation, journal: digest(j),
    ids: stable.ids, upload: plan.upload, count, continuity: audit.continuity };
  const dated = require('./edition-paths').datedAudit(root, current);
  same(dated.audit.policySha256, ctx.policy);
  if (parent) {
    assert.match(review.editorial, hex);
    const e = record(ctx.day + '/editorial.json', review.editorial);
    same([e.parent, e.parentCsv, e.parentAudit, e.sourceRun, e.id, e.upload, e.rows],
      [previous.id, previous.upload, parent.dated.pin.sha256, report.source, id, current.upload, count]);
    same(dated.audit.editorial.decision, review.editorial);
    same(dated.audit.policySha256, parent.dated.audit.policySha256);
    same(file(database).sha256, j.newHash);
    same(record(database + '.history-operation.json', current.journal), j);
    same(record(jobs + '/history/validation.json', validation), v);
  }
  return { current, dated, result, manifestHash: file(manifest).sha256 };
}

// This checks saved reports only. It cannot establish present drive or restore readiness.
function backup(ctx, operation, accepted, parent) {
  const { current, manifestHash, result } = accepted;
  const { dir, pins, plan, run } = operation;
  assert.match(pins.status, hex);
  assert.match(pins.closure, hex);
  const status = record(dir + '/history-status.json', pins.status);
  const proof = record(dir + '/history-backup-closure.json', pins.closure);
  assert(!status.SourceRunId && !status.RepairOfRunId && !status.RunType);
  checks.closure(plan, status, proof);
  const evidence = require('./evidence');
  evidence.requireUnscopedClosure(proof);
  const b = evidence.link(current, status);
  same([status.RunId, proof.history, proof.backup, proof.archive.folder, proof.after.journalHash],
    [run, 'PASS', 'PASS', b.folder, current.journal]);
  const g = proof.generation;
  same([g.id, g.databaseHash, g.manifestHash, g.companions.validation],
    [current.generation, current.database, manifestHash, current.validation]);
  if (parent) {
    same(result.archive, proof.archive.manifestHash);
    const state = record(ctx.jobs + '/history/daily-backup-state.json', proof.archive.stateHash);
    evidence.checkBackupState(state, b);
  } else {
    same([result.status, result.closure], [pins.status, pins.closure]);
  }
  return { proof, status };
}

function close(ctx, { current, dated }) {
  const { review, day, report, root } = ctx;
  const c = review.correction;
  assert.match(review.reconciliation, hex);
  const r = record(day + '/reconciliation.json', review.reconciliation);
  same([r.request, r.source, r.parent, r.operation, r.child, r.upload, r.generation],
    [review.request, report.source, review.repair.run, c.run, current.id, current.upload, current.generation]);
  same(r.files, { 'child-plan': c.plan, 'history-result': c.result, 'history-status': c.status,
    'history-backup-closure': c.closure, released: c.release });
  const a = record(day + '/accepted.json');
  same([a.run, a.op, a.recoveredBy, a.correction], [report.source, report.operation, review.repair.run, c.run]);
  same(a.current, current);
  same(a.audit, dated.audit);
  same(a.auditPin, dated.pin);
  assert.match(review.done, hex);
  const done = record(day + '/done.json', review.done);
  same([done.request, done.reconciliation], [review.request, review.reconciliation]);
  assert.match(done.candidate, hex);
  const candidate = record(day + '/candidate.json', done.candidate);
  same([candidate.packageId, candidate.generation, candidate.database, candidate.listingCount],
    [current.id, current.generation, current.database, current.count]);
  if (!report.simulation) require('./reconciled-history').check(root, current);
  report.closure = review.reconciliation;
  return done.readers;
}

function compareHistory(input) {
  return historyEvidence(input).history;
}

// Keep the verified records in this read. The CLI exposes only the history summary.
function historyEvidence(input) {
  const evidence = {};
  const history = evaluate(input, evidence);
  return { history, saved: evidence.saved };
}

function evaluate({ root, day, review, sourceReport, snapshot, simulation = false }, evidence) {
  const report = { comparisonOnly: true, simulation: simulation === true, history: 'UNVERIFIED', reader: null };
  let state, next;
  function step(code, instruction) {
    state = code;
    next = instruction;
  }
  try {
    step('UNREVIEWED', 'Check independent input pins. Keep simulations separate.');
    assert.equal(typeof simulation, 'boolean');
    if (!simulation) assert(saved.has(sha(JSON.stringify({ root, day, sourceReport, review, snapshot }))));
    step('REQUEST_REQUIRED', 'Check the reviewed request, profile, policy and prior reader.');
    directory(root);
    directory(day);
    assert.match(review.request, hex);
    const request = record(day + '/request.json', review.request);
    report.day = request.day;
    const base = request.base;
    assert.match(base.id, packageId);
    assert.match(base.generation, uuid);
    assert.match(base.database, hex);
    assert.match(base.journal, hex);
    same(base.ids.at(-1), base.id);
    same([...new Set(base.ids)].sort(), base.ids);
    for (const id of base.ids) assert.match(id, packageId);
    for (const rev of [request.revision, request.siteRevision]) assert.match(rev, /^[a-f0-9]{40}$/);
    assert.match(request.profileId.sha256, hex);
    report.reader = view(review.prior, base);
    assert.match(review.policy, hex);
    const { registry } = record(day + '/policy.json', review.policy);
    assert.match(registry.sha256, hex);
    const policy = digest(record(registry.reference, registry.sha256));

    step('LAUNCH_UNCONFIRMED', 'Check whether the original request was spent. Do not launch it again.');
    const launch = record(day + '/launch.json', review.launch);
    same(launch.request, review.request);
    step('RELEASE_REQUIRED', 'Inspect ownership, release intent, receipt and barriers. Preserve unresolved locks.');
    const jobs = root + '/data/jobs';
    assert.match(review.launch, hex);
    assert.match(review.source, hex);
    const source = record(sourceReport || jobs + '/reports/refresh-run.json', review.source);
    assert(!source.Simulation && !source.simulated && !source.scope);
    assert.match(source.RunId, uuid);
    same(source.ProjectRoot, root);
    same(source.GitRevision, request.revision);
    assert(Date.parse(source.StartedAt) >= Date.parse(launch.at));
    const incident = source.OwnershipRelease.OperationId;
    assert.match(incident, uuid);
    const dir = root + '/operation-' + incident;
    const plan = record(dir + '/daily-plan.json');
    same([plan.request, plan.run, plan.profile], [review.request, source.RunId, request.profileId]);
    same(source.OwnershipRelease.Receipt, dir + '/released.json');
    same(source.OwnershipRelease.Barrier, root + '/operation.release');
    same(source.OwnershipRelease.RequiresAbsentBarrier, true);
    report.source = source.RunId;
    report.operation = incident;
    report.original = { status: source.Status };
    require('./admission').idle(root);
    assert.match(review.recovery, hex);
    const recovery = record(dir + '/recovery.json', review.recovery);
    same([source.Status, recovery.runId, recovery.kind], ['RECOVERY_REQUIRED', incident, 'refresh']);
    assert(!present(dir + '/released.json'));
    assert(Number.isSafeInteger(recovery.ownerPid) && recovery.ownerPid > 0);
    if (review.certificate || present(day + '/published-recovery.json')) {
      step('CERTIFICATE_REQUIRED', 'Verify the published recovery certificate and both successor ledgers.');
      return exceptional({ root, day, snapshot, review }, report, evidence);
    }
    step('SEQUENCE_CONFLICT', 'Compare explicit successor claims. Do not choose between competing records.');
    if (!review.repair) unique(root, review, report, undefined, review.correction?.run);
    step('RELEASE_REQUIRED', 'Inspect the reviewed successor and both ownership records. Preserve the interrupted operation.');
    if (!review.repair) return { ...report, state, next };
    const ctx = { root, day, jobs, request, review, recovery, report, policy };
    assert.match(review.original, hex);
    const original = record(jobs + '/reports/daily-history-backup.json', review.original);
    assert(!original.scope && !original.Simulation && !original.simulated);
    same([original.RunId, original.History, original.Backup], [report.source, 'FAILED', 'NOT_RUN']);
    const last = original.LastVerified;
    same([last.snapshot, last.generation, last.databaseHash], [base.id, base.generation, base.database]);
    Object.assign(report.original, { history: original.History, backup: original.Backup });
    report.steps = [];
    let parent;
    for (const pins of [review.repair, review.correction]) {
      step('RELEASE_REQUIRED', 'Inspect the next successor, owner, intent, release receipt and barrier.');
      const previous = parent?.current || base;
      const op = successor(ctx, pins, previous, parent);
      step('SEQUENCE_CONFLICT', 'Check for conflicting successors of the reviewed package.');
      unique(root, review, report, review.repair.run, review.correction?.run,
        parent ? [previous.id, op.plan.snapshot] : [op.plan.snapshot]);
      step('ACCEPTANCE_REQUIRED', 'Check the accepted journal, package inventory and validation before inferring an import.');
      const acceptedStep = accepted(ctx, op, previous, parent);
      const { current } = acceptedStep;
      report.history = 'ACCEPTED';
      report.steps.push({ run: op.run, id: current.id, generation: current.generation, count: current.count });
      step('BACKUP_REQUIRED', 'Preserve the import. Check saved backup and restore evidence for its generation.');
      const { proof, status } = backup(ctx, op, acceptedStep, parent);
      report.steps.at(-1).backup = 'SAVED_PASS';
      parent = { ...acceptedStep, proof, status };
    }
    const { current } = parent;
    Object.assign(report, { history: 'RECOVERED', count: current.count, ids: current.ids.length,
      unresolved: current.continuity.unresolved, publication: 'UNVERIFIED' });
    evidence.saved = { current, report: parent.status, closure: parent.proof };
    step('CLOSURE_REQUIRED', 'Check reconciliation and completion separately from recovered history.');
    const ref = close(ctx, parent);
    step('READER_REQUIRED', 'Check the selected view and its original source run.');
    const reader = view(ref, current);
    require('./admission').idle(root);
    same([reader.run, reader.slot], [report.source, 1 - report.reader.slot]);
    report.reader = reader;
    step('RECOVERED', 'Preserve the original failure. Check publication separately. No action is authorized.');
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'missing' : 'conflict';
    return { ...report, state, next, reason, evidence: error.path && path.basename(error.path) };
  }
  return { ...report, state, next };
}

// A backup successor releases ownership without importing a new generation.
function releasedSuccessor(root, review, source, recovery) {
  assert(!present(root + '/operation.release'), 'Unresolved release barrier');
  const { operation, run } = review;
  assert.match(operation, uuid);
  assert.match(run, uuid);
  assert(![operation, source].includes(run));
  unique(root, review, { source, operation }, run, undefined, [review.snapshot]);
  const dir = root + '/operation-' + run;
  const edge = record(dir + '/predecessor.json');
  const receipt = released(dir, run, 'history-recovery', review.release);
  same([edge.version, edge.kind, edge.runId, edge.predecessor, edge.previousPid, edge.ownerPid],
    [1, receipt.kind, run, operation, recovery.ownerPid, receipt.ownerPid]);
  for (const name of ['outer', 'inner']) {
    const p = dir + '/original-' + name;
    same(file(p), edge[name]);
    const claim = record(p);
    same(claim.pid, recovery.ownerPid);
    if (name === 'outer') same([claim.runId, claim.operation], [operation, 'refresh']);
  }
  return { binding: edge.binding, receipt };
}

function backupSuccessor(root, review, source, recovery) {
  const { binding: b, receipt } = releasedSuccessor(root, review, source, recovery);
  const { operation, run } = review;
  const dir = root + '/operation-' + run;
  const result = record(dir + '/history-result.json');
  limited(b);
  limited(result);
  same([b.mode, b.request, b.source, b.predecessor, b.snapshot],
    ['BACKUP_ONLY', review.request, source, operation, review.snapshot]);
  same([result.version, result.kind, result.mode, result.runId, result.predecessor, result.binding,
    result.package, result.generation, result.imported],
    [1, receipt.kind, b.mode, run, operation, digest(b), b.snapshot, b.generation, 0]);
  const { expected, inventory } = record(dir + '/recovery-inputs.json');
  same([digest(expected), digest(inventory)], [b.expected, b.inventory]);
  const proof = record(dir + '/history-backup-closure.json', result.closure);
  const status = record(dir + '/history-status.json', result.status);
  for (const item of [status, status.LastVerified, proof]) assert(!item.Simulation && !item.simulated && !item.scope);
  same([status.Generation, status.LatestSnapshot, status.DatabaseHash],
    [b.generation, b.snapshot, b.database]);
  same([status.LastVerified.generation, status.LastVerified.snapshot, status.LastVerified.databaseHash],
    [b.generation, b.snapshot, b.database]);
  same([expected.runId, expected.generation, expected.database], [source, b.generation, b.database]);
  same([proof.history, proof.backup, proof.archive.fullRestore, proof.archive.reportMatches],
    ['PASS', 'PASS', true, true]);
  same([proof.generation.id, proof.generation.databaseHash, proof.archive.databaseHash,
    proof.archive.folder, proof.generation.manifestHash],
    [b.generation, b.database, b.database, status.LastVerified.folder, expected.manifest]);
  same(proof.before, inventory);
  same(proof.after, { ...inventory, archives: [...inventory.archives, path.basename(proof.archive.folder)].sort() });
  same([inventory.journalHash, inventory.temp, inventory.prepared, inventory.backup],
    [expected.journal, [], [], b.pending.map(x => x.name)]);
  same([status.RunId, status.Mode, status.Imported, status.Warnings, status.History, status.Backup],
    [run, b.mode, 0, [], 'PASS', 'PASS']);
  return { binding: b, result, expected, proof, status };
}

module.exports = { compareHistory, historyEvidence, backupSuccessor, releasedSuccessor, released };
