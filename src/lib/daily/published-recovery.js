'use strict';
// A published recovery closes the calendar gap, but is never an ordinary
// candidate. The pin covers one verified incident, reader, and release only.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { file, json, sha, present, directory } = require('../fixture-trend-contract');
const { pinned } = require('./settings');
const digest = 'a714417c72efef092339d7385a653f779743499b7c15b31b9baf23fc6eb07307';
const marker = 'published-recovery.json';

function certificate(value) {
  assert.equal(sha(JSON.stringify(value)), digest, 'Unrecognized recovery receipt');
  return value;
}

function load(dir) {
  const name = path.join(dir, marker);
  if (!present(name)) return null;
  file(name);
  const { proof, readers } = json(name);
  const p = certificate(proof);
  assert.equal(path.basename(dir), p.day);
  for (const n of ['done', 'attempt', 'prepared', 'completion', 'recovered-review'])
    assert(!present(path.join(dir, n + '.json')), 'Conflicting day state');
  for (const [n, h] of Object.entries(p.originalFiles))
    assert.equal(file(path.join(dir, n)).sha256, h, 'Original recovery input changed');
  const prior = path.join(path.dirname(dir), p.priorDay);
  const prev = json(path.join(prior, 'done.json'));
  assert.equal(prev.candidate, p.previous.candidate);
  assert.equal(file(path.join(prior, 'candidate.json')).sha256, prev.candidate);
  assert.equal(prev.readers.sha256, p.previous.view);
  const m = pinned(readers);
  assert.equal(readers.reference, path.join(m.view, 'view.json'));
  assert.equal(path.dirname(m.view), dir);
  const { view, ...content } = m;
  assert.equal(sha(JSON.stringify(content)), p.readerDigest, 'Wrong recovered reader');
  return { proof: p, readers };
}

function head(c, recovered) {
  const { proof: p, readers: ref } = recovered;
  const m = pinned(ref);
  assert.deepEqual([m.host, m.id, m.generation, m.journal, m.upload, m.run, m.slot],
    [c.root, p.current.id, p.current.generation, p.current.journal, p.current.upload, p.source, 1 - p.previous.slot]);
  return { m, ref };
}

function publication(p, prior, base, today, action) {
  assert.deepEqual(base, p.current, 'Recovery is for a different generation');
  assert.equal(prior.receiptSha256, p.release.sha256);
  assert.deepEqual(prior.receipt, pinned(p.release));
  assert.equal(prior.receipt.packageId, base.id);
  assert.equal(prior.receipt.state, 'publication-completed');
  assert.equal(prior.receipt.trafficPercent, 100);
  const { candidate } = pinned(p.review);
  assert.deepEqual([candidate.handoffId, candidate.manifestSha256, candidate.listingCount],
    [prior.receipt.handoffId, prior.receipt.manifestSha256, prior.receipt.listingCount]);
  assert.equal(prior.previous.handoff, candidate.current.handoff);
  if (action === 'run') assert.equal(today, p.nextDay, 'Recovery is restricted to the next authorized day');
  return candidate.current;
}

// Bind both released successors to the original interruption. Never use the
// maintenance ID as the collection ID or replace the failed refresh report.
function history(c, base, p) {
  assert.deepEqual(c.baseline, p.baseline);
  assert.deepEqual(base, p.current);
  const jobs = path.join(c.root, 'data/jobs');
  const reports = path.join(jobs, 'reports');
  const failed = pinned({ reference: path.join(reports, 'refresh-run.json'), sha256: p.original.report });
  assert.deepEqual([failed.RunId, failed.Status, failed.OwnershipRelease.OperationId],
    [p.source, 'RECOVERY_REQUIRED', p.incident]);
  assert.equal(file(path.join(reports, 'daily-history-backup.json')).sha256, p.original.backupReport);
  const broken = path.join(c.root, 'operation-' + p.incident);
  assert(!present(path.join(broken, 'released.json')));
  for (const [name, h] of Object.entries(p.interrupt)) assert.equal(file(path.join(broken, name)).sha256, h);
  const evidence = require('./evidence');
  let previous = json(path.join(broken, 'history-backup-closure.json'));
  let report;
  for (const { run, hash } of p.ledgers) {
    const dir = path.join(c.root, 'operation-' + run);
    directory(dir);
    const entries = [];
    for (const name of fs.readdirSync(dir, { recursive: true }).sort()) {
      const target = path.join(dir, name);
      if (!fs.lstatSync(target).isDirectory()) entries.push([name, file(target).sha256]);
    }
    assert.equal(sha(JSON.stringify(entries)), hash, 'Recovery ledger changed');
    const records = new Map(entries);
    const read = name => pinned({ reference: path.join(dir, name), sha256: records.get(name) });
    const next = read('history-backup-closure.json');
    evidence.requireUnscopedClosure(next);
    assert.deepEqual(next.before, previous.after);
    assert.deepEqual([next.history, next.backup, next.archive.fullRestore, next.archive.reportMatches],
      ['PASS', 'PASS', true, true]);
    // Inspect every retained status, including the earlier repair. Only the
    // report named by the certificate can describe the selected generation.
    if (records.has('history-status.json')) {
      const status = read('history-status.json');
      evidence.requireUnscoped(status);
      evidence.requireUnscoped(status.LastVerified);
      if (run === p.archive.report) report = status;
    }
    previous = next;
  }
  assert(report, 'Missing archived correction report');
  const backup = evidence.link(base, report);
  const state = path.join(jobs, 'history/daily-backup-state.json');
  assert.equal(file(state).sha256, p.archive.state);
  evidence.checkBackupState(pinned({ reference: state, sha256: p.archive.state }), backup);
  assert.deepEqual([report.RunId, report.Imported, backup.folder, backup.verifiedAt],
    [p.archive.report, 1, p.archive.folder, p.archive.verifiedAt]);
  return { state: 'RECOVERED', kind: 'PUBLISHED_CORRECTION', original: 'NOT_RUN',
    source: p.source, id: base.id, generation: base.generation, run: report.RunId, backupRun: report.RunId, report };
}

function pending(c, p, archive, work) {
  const closure = json(path.join(c.root, 'operation-' + p.archive.report, 'history-backup-closure.json'));
  assert.deepEqual(work, closure.after, 'Post-recovery history inventory changed');
  assert.deepEqual(work.backup, p.pending.map(x => x.name));
  for (const entry of p.pending) {
    const dir = path.join(archive, entry.name);
    directory(dir);
    const m = pinned({ reference: path.join(dir, 'manifest.json'), sha256: entry.manifest });
    assert.deepEqual([m.latestSnapshot, m.generation], [entry.snapshot, entry.generation]);
    assert(m.latestSnapshot < p.current.id && m.generation !== p.current.generation);
  }
}
module.exports = { marker, certificate, load, head, publication, history, pending };
