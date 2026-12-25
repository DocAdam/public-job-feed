'use strict';
// Exact private review. Neither a failed backup nor a release of ownership
// alone permits this branch. Never issue a backup receipt for a waiver.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { settings, pinned } = require('./settings');
const { file, present, inventory, directory, sha, json } = require('../fixture-trend-contract');
const { digest } = require('../history-backup-files');
const { fileHash } = require('../job-history-bounded-storage');
const { originalLedger, verifyInterruptedOutputs } = require('./backup-only');
const same = assert.deepStrictEqual;
const REVIEW = '04fcb2a8d471998b083d954d496ae408ec8f21043e8b87424dc7eed82b12eb91';
const match = current => current?.id === '20261223-0752';

function reviewed(root) {
  const ref = root + '/.scratch/gdj-stabilization-implementation/waiver-20261225/review.json';
  same(fs.realpathSync(ref), ref);
  const input = json(ref);
  same(sha(JSON.stringify(input)), REVIEW, 'Unreviewed backup waiver');
  same(input.root, root);
  same(input.day, settings(root).state + '/2026-12-23');
  const selected = pinned({
    reference: root + '/.scratch/gdj-stabilization-implementation/waiver-pair-20261225/selection.json',
    sha256: 'e42e8680854fe61dda5bd9d8f2a51171ec0f03c1d64e59818d98cc9ca327a10a',
  });
  const { selection, prior, ...original } = selected.review;
  same(original, input.review);
  same(prior, input.review.pins.reader);
  return selected;
}

function check(root, current) {
  assert(match(current));
  const input = reviewed(root);
  const { review: r, day } = input;
  const { pins, incident, source, snapshot, generation, database, run } = r;
  for (const { reference, ...identity } of Object.values(pins)) {
    const s = fs.lstatSync(reference);
    assert(s.isFile() && s.nlink === 1 && fs.realpathSync(reference) === reference);
    same(file(reference), identity, 'Changed waiver evidence ' + path.basename(reference));
  }
  const request = pinned(pins.request), base = request.base;
  same([request.day, pinned(pins.launch).request], [path.basename(day), r.request]);
  same(pinned(pins.dailyPlan), { profile: request.profileId, run: source, request: r.request });
  const refresh = pinned(pins.refresh), recovery = pinned(pins.recovery);
  same(refresh, pinned(pins.refreshCopy));
  same([refresh.ProjectRoot, refresh.RunId, refresh.GitRevision, refresh.Status, refresh.ExitCode],
    [root, source, request.revision, 'RECOVERY_REQUIRED', 1]);
  same([recovery.runId, recovery.kind, recovery.reason], [incident, 'refresh', refresh.Error]);
  const dir = root + '/operation-' + incident, next = root + '/operation-' + run;
  same(refresh.OwnershipRelease, { OperationId: incident, Receipt: dir + '/released.json',
    Barrier: root + '/operation.release', RequiresAbsentBarrier: true });
  originalLedger(root, dir, r.original);
  directory(next);
  same(digest(inventory(next, root)), r.successor);
  const { binding: b } = require('./history-sequence').releasedSuccessor(root,
    { ...r, operation: incident }, source, recovery);
  const disposition = pinned(pins['ownership-disposition.json']);
  same([disposition.runId, disposition.binding, disposition.closedWorkers], [run, b, 81]);
  same([b.scope, b.mode, b.edition, b.sourceRun, b.predecessor, b.generation, b.priorReader],
    ['OWNERSHIP_ONLY', 'PRESERVE_INTERRUPTION', snapshot, source, incident, generation, base.id]);
  same([b.simulated, b.refreshRelease, b.imports, b.collection, b.publication, b.readerSelected,
    b.backup, b.additionalBackup], [false, false, 0, false, false, false, 'FAILED', 'WAIVED']);
  for (const name of ['plan','approval','waiver','source','driveCheck','audit']) same(b[name], pins[name].sha256);
  const { expected, inventory: work, outer, inner } = pinned(pins.plan);
  const edge = pinned(pins['predecessor.json']);
  same([edge.outer, edge.inner], [outer, inner]);
  same([expected.plan.database, expected.plan.journal, expected.plan.generation],
    [base.database, base.journal, base.generation]);
  same([expected.runId, expected.generation, expected.database, expected.plan.snapshot, expected.plan.upload,
    expected.journal, expected.state], [source, generation, database, snapshot, current.upload,
    current.journal, pins.state.sha256]);
  const daily = pinned(pins.original), journal = pinned(pins.journal), validation = pinned(pins.validation);
  same(daily, expected.status);
  same([daily.RunId, daily.LatestSnapshot, daily.Imported, daily.History, daily.Backup],
    [source, snapshot, 1, 'PASS', 'FAILED']);
  same(pinned(pins.state).lastVerified, daily.LastVerified);
  same([daily.LastVerified.snapshot, daily.LastVerified.generation], [base.id, base.generation]);
  same([current.generation, current.database, current.validation, current.count, current.ids],
    [generation, database, pins.validation.sha256, 814, [...base.ids, snapshot]]);
  same(pinned(pins.manifest), journal);
  same([journal.state, journal.id, journal.oldHash, journal.newHash, journal.sources.ids],
    ['accepted', generation, base.database, database, current.ids]);
  const restored = pinned(pins.audit);
  same([restored.reportMatches, restored.generation, restored.database_sha256], [true, generation, database]);
  const { status, generation: accepted, database_sha256: db, source_manifest_hash: sources, ...audit } = validation;
  same([status, accepted, db, sources, audit], ['passed', generation, database, digest(journal.sources), restored.audit]);
  const drive = pinned(pins.driveCheck), sourceProof = pinned(pins.source);
  same([drive.generation, drive.manifest, drive.files, drive.fingerprint],
    [generation, b.pending, 5037, sourceProof.fingerprint]);
  const decision = { original: 'FAILED', additionalBackup: 'WAIVED', generation, source, ownership: run,
    approval: b.waiver, review: REVIEW, stateHash: expected.state, manifest: b.pending };
  // The owner has completed this selection. A missing marker must never permit a replay.
  const selected = r.selection;
  const read = (name, sha256) => pinned({ reference: day + '/' + name + '.json', sha256 });
  const done = read('done', selected.done);
  const acceptedDay = read('accepted', selected.accepted);
  same([acceptedDay.current, acceptedDay.run, acceptedDay.op, acceptedDay.waiver],
    [current, source, incident, decision]);
  same(read('backup', selected.backup), decision);
  const candidate = read('candidate', done.candidate);
  same(candidate.archive, decision);
  same([done.request, done.readers.reference], [r.request, selected.reader]);
  const view = pinned(done.readers);
  same([view.id, view.generation, view.run, view.upload], [snapshot, generation, source, current.upload]);
  same(candidate.current.deliveryPin, { reference: day + '/delivery-pin.json', sha256: selected.pin });
  require('./edition-paths').checkedDelivery(day, candidate.current.deliveryPin, snapshot, candidate.manifestSha256);
  const times = { originalReportedAt: daily.GeneratedAt, pendingCheckedAt: drive.at, isolatedAuditAt: restored.time };
  return { input, request, refresh, recovery, decision, work, times, done, handoff: candidate.manifestSha256, history: {
    state: 'BACKUP_WAIVED', kind: 'REFRESH', originalStatus: refresh.Status, id: snapshot,
    ...decision, ...times, report: daily,
  } };
}

async function admission(root, current, request, requestHash) {
  const saved = check(root, current);
  const { review: r } = saved.input;
  same([request, requestHash], [saved.request, r.request]);
  const out = await verifyInterruptedOutputs(root, current, saved, r.pins.summary.sha256, r.outputs);
  same(check(root, current), saved);
  return { run: r.source, op: r.incident, upload: out.upload, waiver: saved.decision };
}

// Read the existing pending payloads in place. No retention, restore or archive write.
async function archive(root, current, run) {
  const saved = check(root, current);
  const { review: r } = saved.input;
  same(run, r.source);
  const history = require('../daily-history-backup');
  const dir = r.pending, jobs = root + '/data/jobs';
  const options = { database: jobs + '/history/jobs-history.duckdb', stateFile: jobs + '/history/daily-backup-state.json' };
  const probe = async () => {
    const drive = await history.probeDrive(root);
    assert(drive);
    same(drive.VolumeUUID, pinned(r.pins.driveCheck).volume);
    same(fs.statSync(dir).dev, fs.statSync(history.DRIVE).dev);
    same(await history.historyFiles(options), saved.work);
    directory(dir);
    same(fs.readdirSync(dir).sort(), ['manifest.json','payload']);
    return pinned({ reference: dir + '/manifest.json', sha256: saved.decision.manifest });
  };
  const manifest = await probe();
  same([manifest.generation, manifest.latestSnapshot, manifest.databaseHash, manifest.fingerprint],
    [current.generation, current.id, current.database, pinned(r.pins.source).fingerprint]);
  directory(dir + '/payload');
  const names = manifest.files.map(part => path.basename(part.stored));
  same(fs.readdirSync(dir + '/payload').sort(), names);
  for (const part of manifest.files) {
    assert(/^payload\/[0-9]{6}\.gz$/.test(part.stored));
    const name = dir + '/' + part.stored;
    assert(fs.lstatSync(name).isFile());
    same(await fileHash(name), part.storedHash, 'Pending archive payload changed');
  }
  same(await probe(), manifest);
  same(check(root, current), saved);
  return saved.decision;
}

// A replacement still requires the last verified archive and the complete
// interrupted payload. Its size is measured without treating it as verified.
async function replacementInventory(c, base, completed, last, work) {
  const { input, decision, request, work: expected } = check(c.root, base);
  same(work, expected);
  same(completed.dir, input.day);
  same(completed.generation, base.generation);
  const previous = pinned({ reference: path.dirname(input.review.pins.prior.reference) + '/candidate.json',
    sha256: request.supersession.plan.candidateSha256 });
  same([previous.packageId, previous.archive.generation, previous.archive.folder, previous.archive.verifiedAt],
    [last.snapshot, last.generation, last.folder, last.verifiedAt]);
  const prior = await require('../history-backup-files').verifyBundle(last.folder);
  same([prior.generation, prior.databaseHash, prior.latestSnapshot, prior.proof.fullRestore, prior.proof.reportMatches],
    [last.generation, last.databaseHash, last.snapshot, true, true]);
  same(file(last.folder + '/manifest.json').sha256, previous.archive.manifest);
  same(file(last.folder + '/VERIFIED.json').sha256, previous.archive.proof);
  await archive(c.root, base, decision.source);
  return pinned({ reference: input.review.pending + '/manifest.json', sha256: decision.manifest });
}

module.exports = { match, check, admission, archive, reviewed, replacementInventory };
