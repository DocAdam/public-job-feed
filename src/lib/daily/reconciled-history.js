'use strict';
// A recovered import followed by an editorial snapshot. Retain the failed
// collection report and check both released operations before using the backup.
const assert = require('node:assert/strict');
const path = require('node:path');
const { file, json, present, directory } = require('../fixture-trend-contract');
const { uuid } = require('../release-evidence');
const { settings } = require('./settings');
const checks = require('../history-recovery-checks');
const pin = {
  "id": "20261219-1020",
  "upload": "dd3b2367835f50911d423a70c5d1a7ee8f379029ee50850e9e126e7361e0a419",
  "summary": "1b584bdfdfabaf70971a3de5d71a113dcbfb94b253f0bba70a15675a9249a3d8",
  "decision": "6a63fc1fb95d33a2c229d7d7a409c445df572737049707a85e703f6ca069a041",
  "parent": "20261219-0854",
  "prior": "00000000-0000-4000-8000-000000000005",
  "source": "00000000-0000-4000-8000-000000000003",
  "request": "870818b125b9627d55fac18ca81b606214bda989f84d7a8c2614eacd4436866c",
  "launch": "29f547f9fc9ca611f28ef504a7564a574e06fc70cdd2ce599c1fad80e48db9b5",
  "policy": "ae11065028a26121c8bf1f86ae6be9d8b36d72f56e0ce272f7628a09c1df62fc",
  "refresh": "2d338db5985057586568b5c059f08f0f510241b1aef5594751e0c8bb96eac252",
  "backup": "abea1a2cc8050bffbe42a52c212c21a8d5078fbe832be4e6d8547035ff4655b3",
  "closure": "18b2ca214d710e237fbb17fcae1f25e556a0adefe956ddb00ce43e661ce565ba",
  "release": "15c1c877f303c9cbee6f343e56534d297b276c82685ee13e2bb8af8fb28006a1",
  "validation": "e1ec371066ebc44f3200573a282e1d62c9956432602b36617ec67da36144c1a8"
};
const eq = assert.deepEqual;
const digest = name => file(name).sha256;
function match(current) {
  return current?.id === pin.id;
}
function check(root, current) {
  assert(match(current));
  const jobs = root + '/data/jobs';
  const day = settings(root).state + '/2026-12-19';
  const prior = root + '/operation-' + pin.prior;
  const bound = (name, expected) => {
    assert.equal(digest(name), expected, 'Changed recovery input ' + name);
    return json(name);
  };
  const request = bound(day + '/request.json', pin.request);
  eq(bound(day + '/launch.json', pin.launch).request, pin.request);
  bound(day + '/policy.json', pin.policy);
  bound(day + '/editorial.json', pin.decision);
  const failure = bound(jobs + '/reports/refresh-run.json', pin.refresh);
  eq([failure.RunId, failure.Status], [pin.source, 'RECOVERY_REQUIRED']);
  bound(jobs + '/reports/daily-history-backup.json', pin.backup);
  const validation = bound(jobs + '/reports/refresh-output-validation.json', pin.validation);
  eq([validation.PackageRun, validation.Status, validation.Failures], [pin.id, 'PASS', []]);
  const evidence = require('./evidence');
  const before = bound(prior + '/history-backup-closure.json', pin.closure);
  evidence.requireUnscopedClosure(before);
  eq(bound(prior + '/released.json', pin.release).runId, pin.prior);
  const name = day + '/reconciliation.json';
  if (present(day + '/done.json')) {
    const done = json(day + '/done.json');
    eq([done.request, done.reconciliation], [pin.request, digest(name)]);
    eq(done.candidate, digest(day + '/candidate.json'));
    eq(json(day + '/accepted.json').current, current);
  }
  const r = json(name);
  eq([r.request, r.parent, r.source, r.child, r.upload, r.generation],
    [pin.request, pin.prior, pin.source, pin.id, pin.upload, current.generation]);
  assert.match(r.operation, uuid);
  const dir = root + '/operation-' + r.operation;
  directory(dir);
  const read = key => bound(dir + '/' + key + '.json', r.files[key]);
  const released = read('released');
  eq([released.kind, released.runId, released.requiresAbsentBarrier, released.intent],
    ['maintenance', r.operation, true, file(dir + '/release-intent.json')]);
  const intent = json(dir + '/release-intent.json');
  eq([intent.runId, intent.ownerPid, intent.kind], [r.operation, released.ownerPid, 'maintenance']);
  assert(!intent.selection && !present(dir + '/recovery.json') && !present(dir + '/release-failed.json'));
  const result = read('history-result');
  eq([result.runId, result.parent, result.child, result.upload, result.generation, result.imported,
    result.readerSelected, result.collection, result.publication],
    [r.operation, pin.parent, pin.id, pin.upload, current.generation, 1, false, false, false]);
  const saved = read('child-plan');
  const plan = checks.planFor(saved.plan);
  eq([saved.runId, saved.parent, plan.snapshot, plan.upload, plan.generation, plan.database],
    [r.operation, pin.parent, pin.id, pin.upload, before.generation.id, before.generation.databaseHash]);
  eq(plan.before, before.after);
  const proof = read('history-backup-closure');
  const report = read('history-status');
  checks.closure(plan, report, proof);
  evidence.requireUnscopedClosure(proof);
  const b = evidence.link(current, report);
  eq([report.RunId, proof.after.journalHash, proof.archive.folder, proof.generation.databaseHash],
    [r.operation, current.journal, b.folder, current.database]);
  const state = bound(jobs + '/history/daily-backup-state.json', proof.archive.stateHash);
  evidence.checkBackupState(state, b);
  const j = bound(jobs + '/history/jobs-history.duckdb.history-operation.json', current.journal);
  eq([j.state, j.id, j.oldHash, j.newHash, j.sources.ids],
    ['accepted', current.generation, plan.database, current.database, [...request.base.ids, pin.parent, pin.id]]);
  eq(current.ids, j.sources.ids);
  eq([current.upload, current.count, current.continuity.unresolved], [pin.upload, 820, 0]);
  const { pin: auditPin, audit } = require('./edition-paths').datedAudit(root, current);
  eq([auditPin.sha256, audit.editorial.decision], [pin.summary, pin.decision]);
  return { report, proof };
}
function edition(root, current) {
  const { report } = check(root, current);
  return { state: 'RECOVERED', kind: 'PACKAGE_CORRECTION', source: pin.source,
    original: 'RECOVERY_REQUIRED', run: report.RunId, backupRun: report.RunId,
    id: current.id, generation: current.generation, report };
}
function pending(c, current, archive, work) {
  const { proof } = check(c.root, current);
  eq(work, proof.after);
  const prev = require('./published-recovery').load(path.join(c.state, '2026-12-18'));
  eq(work.backup, prev.proof.pending.map(x => x.name));
  for (const x of prev.proof.pending) {
    const dir = path.join(archive, x.name);
    directory(dir);
    const m = require('./settings').pinned({ reference: path.join(dir, 'manifest.json'), sha256: x.manifest });
    eq([m.latestSnapshot, m.generation], [x.snapshot, x.generation]);
    assert(m.latestSnapshot < current.id && m.generation !== current.generation);
  }
}
module.exports = { match, check, edition, pending, source: pin.source };
