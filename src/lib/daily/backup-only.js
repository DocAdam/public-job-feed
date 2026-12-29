'use strict';
// Reviewed inputs for the interrupted refresh. No operational record can opt
// itself into this path. Keep the original failure and the successor distinct.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const eq = assert.deepEqual;
const { directory, inventory, file, json, sha } = require('../fixture-trend-contract');
const { settings, pinned } = require('./settings');
const digest = x => sha(JSON.stringify(x));
const review =
{
  "day": "2026-12-22",
  "snapshot": "20261222-1223",
  "operation": "00000000-0000-4000-8000-000000000004",
  "run": "00000000-0000-4000-8000-000000000008",
  "request": "9211ecc872e1ebdc1e8d345429d3e899797a1cae01951da17788b004e7c519b1",
  "policy": "fe3e8f642d0bde1b25dcca2a6044460b28b52ffd9aebbfc8de52a53cae081bec",
  "source": "d641e850665fc5124cd3807ba6d177bd4aa6b5c85a276e9a442a1bd5cd621599",
  "release": "11eefd71723b367709f97aba8539aec93f87515dca11124aaca9eaf21e1e4f65",
  "original": "85e72c0b37912037cc310cee59b1623c49e4abe663e935d4333a09d20abcf414",
  "successor": "6a27e6291a30793d11c6d3bf89b03728342a85cdc18e681839bab96355141538",
  "summary": "e4178bf54d11fcde691aeed43b3de5d89728edee4714cd104ab78eef5939149e",
  "audit": "f7c1bedc0a1ada36f1a3cd6dcb7844a0c8841fa2a38f0628eff02e0b2e2e596f",
  "outputs": "7a051f46e57213068473a78044620885fc79cbe0af38069c1885a94370fc69fc"
};

function match(current) {
  return current?.id === review.snapshot;
}

// Bind every original worker ledger and the direct records of each suite.
// Scratch work inside the regression harness is outside the release evidence.
function originalLedger(root, dir, expected = review.original) {
  const entries = {};
  directory(dir);
  for (const name of fs.readdirSync(dir).sort()) {
    if (name === 'regression') continue;
    const p = dir + '/' + name;
    entries[name] = fs.lstatSync(p).isDirectory() ? inventory(p, root) : file(p);
  }
  for (let i = 1; i <= 50; i++) {
    const p = dir + '/regression/entry-' + i;
    directory(p);
    for (const name of fs.readdirSync(p).sort()) {
      if (!fs.lstatSync(p + '/' + name).isDirectory()) entries[i + '/' + name] = file(p + '/' + name);
    }
  }
  eq(digest(entries), expected, 'Interrupted refresh evidence changed');
}

function check(root, current) {
  assert(match(current));
  const c = settings(root);
  const day = c.state + '/' + review.day;
  const jobs = root + '/data/jobs', reports = jobs + '/reports/';
  const dir = root + '/operation-' + review.operation;
  const next = root + '/operation-' + review.run;
  const read = (reference, sha256) => pinned({ reference, sha256 });
  const request = read(day + '/request.json', review.request);
  const base = request.base;
  eq(request.day, review.day);
  read(day + '/policy.json', review.policy);
  const refresh = read(reports + 'refresh-run.json', review.source);
  eq(json(reports + 'refresh-runs/' + refresh.RunId + '.json'), refresh);
  eq([refresh.ProjectRoot, refresh.Status, refresh.ExitCode, refresh.GitRevision],
    [root, 'RECOVERY_REQUIRED', 1, request.revision]);
  eq(refresh.OwnershipRelease, { OperationId: review.operation, Receipt: dir + '/released.json',
    Barrier: root + '/operation.release', RequiresAbsentBarrier: true });
  originalLedger(root, dir);
  directory(next);
  eq(digest(inventory(next, root)), review.successor, 'Backup-only evidence changed');
  const recovery = json(dir + '/recovery.json');
  eq([recovery.runId, recovery.kind, recovery.reason], [review.operation, 'refresh', refresh.Error]);
  eq(json(dir + '/daily-plan.json'), { profile: request.profileId, run: refresh.RunId, request: review.request });
  const { binding: b, result, expected, proof, status } =
    require('./history-sequence').backupSuccessor(root, review, refresh.RunId, recovery);
  eq(read(day + '/launch.json', b.launch).request, review.request);
  eq(file(dir + '/recovery.json').sha256, b.recovery);
  eq([b.revision, b.site, b.profile, b.previous],
    [request.revision, request.siteRevision, request.profileId.sha256, base.id]);
  eq([expected.plan.generation, expected.plan.database, expected.plan.journal, expected.plan.upload],
    [base.generation, base.database, base.journal, current.upload]);
  eq([expected.generation, expected.database, expected.journal, expected.runId],
    [current.generation, current.database, current.journal, refresh.RunId]);
  eq([b.generation, b.database, proof.generation.companions.validation],
    [current.generation, current.database, current.validation]);
  eq(current.ids, [...base.ids, current.id], 'Changed ordered history');
  const db = jobs + '/history/jobs-history.duckdb';
  const journal = read(db + '.history-operation.json', current.journal);
  eq(read(db + '.operations/' + current.generation + '/manifest.json', expected.manifest), journal);
  eq([journal.kind, journal.oldHash, journal.sources.ids], ['update', base.database, current.ids]);
  const daily = read(reports + 'daily-history-backup.json', b.originalReport);
  eq(daily, expected.status);
  eq([daily.RunId, daily.History, daily.Imported, daily.Backup], [refresh.RunId, 'PASS', 1, 'FAILED']);
  eq(result.outputPins, ['.json', '.md'].map(ext => file(reports + 'history-backup-only' + ext)));
  const evidence = require('./evidence');
  const inputs = evidence.recordedInputs(root);
  eq(inputs.supplement, status);
  eq(file(jobs + '/history/daily-backup-state.json').sha256, proof.archive.stateHash);
  const history = evidence.resolve({ ...inputs, packageRun: current.id, refreshRun: refresh, historyBackup: daily });
  eq([history.state, history.source, history.generation, history.backupRun],
    ['RECOVERED', refresh.RunId, current.generation, review.run]);
  const audit = require('./edition-paths').datedAudit(root, current);
  eq(audit.pin.sha256, review.audit);
  return { history, proof, refresh, request, recovery, pending: b.pending };
}

async function admission(root, current, request, requestHash) {
  const saved = check(root, current);
  eq([request, requestHash], [saved.request, review.request]);
  const outputs = await verifyInterruptedOutputs(root, current, saved, review.summary, review.outputs);
  eq(check(root, current), saved);
  return { run: saved.refresh.RunId, op: review.operation, upload: outputs.upload, closure: saved.proof };
}

async function verifyInterruptedOutputs(root, current, saved, summaryHash, outputHash) {
  const summary = pinned({ reference: root + '/data/jobs/reports/test-all-results.json', sha256: summaryHash });
  const roster = require('../fixture-suite-policy').verifiedRoster(json(root + '/package.json'));
  eq([summary.Status, summary.RunId, summary.PackageRun, roster.length], ['PASS', saved.refresh.RunId, current.id, 50]);
  eq(summary.Tests.map(t => [t.Name, t.ExitCode, t.Signal]), roster.map(s => [s.name, 0, null]));
  assert(!summary.Simulation && !summary.Tests.some(t => t.Simulation));
  const outputs = await require('../release-evidence').verifyOutputs(
    root, 'persistent', current.id, saved.refresh, saved.recovery.ownerPid, true);
  if (outputs.maintained) require('./maintenance-successor').verifyOutputs(root, outputs.checksums, outputHash);
  else eq(digest(outputs.checksums), outputHash, 'Interrupted refresh outputs changed');
  return outputs;
}

function pending(c, current, archive, work) {
  const saved = check(c.root, current);
  eq(work, saved.proof.after);
  for (const item of saved.pending) {
    const dir = archive + '/' + item.name;
    directory(dir);
    const m = pinned({ reference: dir + '/manifest.json', sha256: item.manifest });
    eq([m.latestSnapshot, m.generation], [item.snapshot, item.generation]);
    assert(item.snapshot < current.id && item.generation !== current.generation);
  }
  return saved.proof.archive;
}
module.exports = { match, check, admission, pending, originalLedger, verifyInterruptedOutputs };
