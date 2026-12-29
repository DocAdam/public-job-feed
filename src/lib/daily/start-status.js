'use strict';
// Advisory only. Authority and observations are pinned separately by the private profile.
// Never derive a collection deadline from a notice, the clock or maintenance.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { file, json, present, directory } = require('../fixture-trend-contract');
const { uuid } = require('../release-evidence');
const { pinned } = require('./settings');
const { assertNoOtherRefresh } = require('./evidence');

const incomplete = { state: 'INCOMPLETE', missed: null };
const streams = ['requests', 'launches', 'owners', 'operations'];

function readReview(state, ref, name) {
  assert.equal(ref.reference, state + '/' + name);
  const s = fs.lstatSync(ref.reference);
  assert(s.isFile() && s.uid === process.getuid() && s.nlink === 1 && !(s.mode & 0o077));
  return pinned(ref);
}

const local = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
function instant(value) {
  assert.equal(typeof value, 'string');
  assert.match(value, /^\d{4}-\d\d-\d\dT[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d{3})?(?:Z|[-+]\d\d:\d\d)$/);
  const date = value.slice(0, 10);
  assert.equal(new Date(date).toISOString().slice(0, 10), date);
  const time = Date.parse(value);
  assert(Number.isFinite(time) && Number(value.slice(11, 13)) < 24);
  return time;
}
function chicago(time) {
  const p = Object.fromEntries(local.formatToParts(time).map(({ type, value }) => [type, value]));
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second;
}

// Existing local records can contradict a reviewed inventory. Never treat a gap as absence.
function checkLocal(stateDir, day, request, launch, operation) {
  const dir = stateDir + '/' + day;
  if (!present(dir)) return;
  directory(dir);
  const req = dir + '/request.json';
  assert.equal(file(req).sha256, request.request);
  const localRequest = pinned({ reference: req, sha256: request.request });
  assert.equal(localRequest.day, day);
  assert.equal(instant(localRequest.at), instant(request.at));
  if (present(dir + '/launch.json')) {
    const saved = json(dir + '/launch.json');
    assert.equal(saved.request, launch.request);
    assert.equal(instant(saved.at), instant(launch.at));
  } else assert(!launch);
  const accepted = dir + '/accepted.json';
  const receipt = present(accepted) ? localRecord(accepted) : undefined;
  if (receipt !== undefined) assert.equal(receipt.run, operation.runId);
  if (present(dir + '/done.json')) {
    assert(receipt);
    const done = json(dir + '/done.json');
    assert.equal(done.request, request.request);
    assert.equal(done.candidate, file(dir + '/candidate.json').sha256);
    assert.equal(operation.state, 'COMPLETE');
  }
  return receipt;
}

function localRecord(reference) {
  return pinned({ reference, sha256: file(reference).sha256 });
}

function checkRollingStart(reports, operation, owner, saved) {
  const name = reports + 'refresh-run.json';
  if (!present(name)) return;
  const rolling = localRecord(name);
  assert.match(rolling.RunId, uuid);
  if (rolling.RunId !== operation.runId) {
    if (owner && Object.hasOwn(rolling, 'OwnershipRelease')) {
      const other = rolling.OwnershipRelease?.OperationId;
      assert.match(other, uuid);
      assert.notEqual(other, owner);
    }
    return;
  }
  // The writer saves the dated report first. Progress can change between writes.
  assert(saved);
  assert.equal(instant(rolling.StartedAt), instant(operation.at));
  assert.deepEqual(rolling.OwnershipRelease, saved.OwnershipRelease);
  return rolling;
}

function checkStartReport(root, operation, accepted, request) {
  const { runId } = operation;
  const reports = root + '/data/jobs/reports/';
  const report = reports + 'refresh-runs/' + runId + '.json';
  if (!accepted && !present(report)) {
    const owner = assertNoOtherRefresh(root, runId, { request, beforeReport: operation.state !== 'COMPLETE' });
    return checkRollingStart(reports, operation, owner);
  }
  assert.equal(fs.realpathSync(report), report);
  const identity = file(report);
  const saved = pinned({ reference: report, sha256: identity.sha256 });
  assert.equal(saved.RunId, runId);
  assert.equal(instant(saved.StartedAt), instant(operation.at));
  const rolling = checkRollingStart(reports, operation, saved.OwnershipRelease?.OperationId, saved);

  // Earlier records have no owner link. Never downgrade a modern report to that format.
  if (!Object.hasOwn(saved, 'OwnershipRelease') && !Object.hasOwn(accepted ?? {}, 'op')) {
    for (const record of [saved, rolling]) {
      if (!record) continue;
      assert(!Object.hasOwn(record, 'FeedOutcome'));
      assert(!Object.hasOwn(record, 'Status') || record.Status === 'COMPLETE');
    }
    return assertNoOtherRefresh(root, runId, { request });
  }
  const op = saved.OwnershipRelease?.OperationId;
  assert.match(op, uuid);
  if (accepted) assert.equal(accepted.op, op);
  assertNoOtherRefresh(root, runId, { operation: op, request });
  const ledger = root + '/operation-' + op;
  directory(ledger);
  const name = ledger + '/refresh-complete.json';
  const hasTerminal = present(name);
  const planPath = ledger + '/daily-plan.json';
  // Without a terminal record, the plan binds this operation to the daily request.
  if (!hasTerminal || present(planPath)) {
    const plan = localRecord(planPath);
    assert.deepEqual([plan.request, plan.run], [request, runId]);
  }
  if (!hasTerminal) {
    assert(!present(ledger + '/released.json'));
    if (!accepted && operation.state !== 'COMPLETE' && saved.Status !== 'RECOVERY_REQUIRED') return;
    // An interrupted refresh can have a reviewed successor instead of an ordinary completion.
    // Check only the original operation here. Admission verifies the successor separately.
    assert.equal(saved.Status, 'RECOVERY_REQUIRED');
    assert(typeof saved.Error === 'string' && saved.Error.trim());
    const recovery = localRecord(ledger + '/recovery.json');
    assert.deepEqual([recovery.runId, recovery.kind, recovery.reason], [op, 'refresh', saved.Error]);
    return;
  }
  const terminal = localRecord(name);
  assert.equal(terminal.runId, runId);
  // The rolling report and status file can already belong to a later refresh.
  const expected = [reports + 'refresh-run.json', report, reports + 'refresh-job-feed-status.md'];
  assert.deepEqual(Object.keys(terminal.outputs).sort(), expected.sort());
  assert.deepEqual(terminal.outputs[report], identity);
}

function classify(approval, evidence, at, c) {
  const { day, deadline, action, owner, authority } = approval;
  const due = instant(deadline);
  const scope = { day, deadline, action, owner, authority };
  assert.match(day, /^\d{4}-\d\d-\d\d$/);
  assert.match(deadline, /-0[56]:00$/);
  assert.equal(deadline.slice(0, 10), day);
  assert.equal(chicago(due), deadline.slice(0, 19));
  assert(instant(approval.approvedAt) <= due && due < instant(approval.expiresAt));
  for (const value of [authority, owner])
    assert(typeof value === 'string' && value.trim() === value && value);
  assert.equal(approval.state, 'approved');
  assert.equal(action, 'run');
  assert.equal(typeof approval.hold, 'boolean');
  for (const key of Object.keys(scope)) assert.equal(evidence[key], scope[key]);
  if (approval.hold) return { ...scope, state: 'OWNER_HOLD', missed: null };
  let covered = true;
  for (const key of streams) {
    const stream = evidence[key];
    if (stream.coverage !== 'complete') covered = false;
    const from = instant(stream.from),
      through = instant(stream.through);
    assert.equal(chicago(from), day + 'T00:00:00');
    assert(from % 1000 === 0 && from <= through && through <= at);
    if (through < Math.min(at, due)) covered = false;
    assert(Array.isArray(stream.records) && stream.records.length <= 1);
    for (const record of stream.records) {
      const time = instant(record.at);
      assert(from <= time && time <= through);
    }
  }
  const [ownership] = evidence.owners.records;
  const [request] = evidence.requests.records;
  const [launch] = evidence.launches.records;
  const [operation] = evidence.operations.records;
  const accepted = checkLocal(c.state, day, request, launch, operation);
  if (operation) {
    const { runId, state, completion } = operation;
    assert.match(runId, uuid);
    assert.match(request.request, /^[0-9a-f]{64}$/);
    assert.equal(ownership.state, 'OWNED');
    assert.equal(ownership.runId, runId);
    assert.equal(launch.request, request.request);
    assert.equal(launch.runId, runId);
    const start = instant(operation.at);
    checkStartReport(c.root, operation, accepted, request.request);
    assert(instant(approval.approvedAt) <= instant(request.at) && start < instant(approval.expiresAt));
    assert(instant(request.at) <= instant(ownership.at) && instant(ownership.at) <= instant(launch.at));
    assert(instant(launch.at) <= start);
    assert(['STARTED', 'STALLED', 'COMPLETE'].includes(state));
    const progress = { ...scope, startedAt: operation.at, runId, missed: start > due };
    if (!covered)
      return {
        ...progress,
        ...incomplete,
        next: 'Inspect the recorded start and gaps in coverage. Do not repeat the start.',
      };
    if (state === 'COMPLETE') {
      assert.equal(completion.verified, true);
      assert.equal(completion.request, request.request);
      assert.equal(completion.runId, runId);
      assert(
        start <= instant(completion.at) && instant(completion.at) <= instant(evidence.operations.through),
      );
      return { ...progress, state };
    }
    assert(!completion && ['STALLED', 'STARTED'].includes(state));
    return {
      ...progress,
      state: state === 'STALLED' ? 'OVERDUE' : state,
      next: 'Inspect the existing operation. Do not repeat the start.',
    };
  }
  assert(covered && !launch);
  if (ownership) {
    if (ownership.state === 'BUSY' && ownership.exit === 75)
      return { ...scope, state: 'DEFERRED', missed: null };
    assert.equal(ownership.state, 'BLOCKED');
    assert(['LOW_SPACE', 'MISSING_DRIVE', 'FAILED_BACKUP'].includes(ownership.reason));
    return { ...scope, state: 'BLOCKED', reason: ownership.reason, missed: null };
  }
  assert(!evidence.requests.records.length);
  if (at <= due) return { ...scope, state: 'BEFORE_DUE', missed: false };
  return { ...scope, state: 'MISSED_START', missed: true };
}

function assess(c) {
  if (!Object.hasOwn(c, 'startReview')) return { state: 'NO_DEADLINE', missed: null };
  try {
    const { version } = require('./workflow');
    assert.equal(version(c.root), c.feedRevision);
    assert.equal(version(c.site), c.siteRevision);
    const approvals = readReview(c.state, c.startReview.approvals, 'approved-starts.json');
    const { asOf, days } = readReview(c.state, c.startReview.observations, 'start-observations.json');
    const at = instant(asOf);
    assert(at <= Date.now());
    assert(Array.isArray(approvals) && approvals.length && Array.isArray(days));
    // Two spellings of one instant cannot create separate decisions.
    // Keep the original values for the exact evidence and Chicago checks.
    const key = (row) => {
      const deadline = row?.deadline;
      const time = typeof deadline === 'string' ? Date.parse(deadline) : NaN;
      return JSON.stringify([row?.action, row?.authority, Number.isFinite(time) ? time : deadline]);
    };
    const unique = (rows) => {
      const byIncident = new Map();
      for (const row of rows) {
        const id = key(row);
        if (!byIncident.has(id)) byIncident.set(id, row);
        else if (!isDeepStrictEqual(byIncident.get(id), row)) byIncident.set(id, null);
      }
      return byIncident;
    };
    const observations = unique(days);
    const results = [];
    for (const [id, approval] of unique(approvals)) {
      try {
        results.push(classify(approval, observations.get(id), at, c));
      } catch {
        const day = approval?.day;
        results.push({ ...incomplete, day: typeof day === 'string' ? day : undefined });
      }
    }
    return { asOf, days: results };
  } catch {
    return incomplete;
  }
}
module.exports = { assess };
