'use strict';
// Preconditions inside the history lease. The controller owns the request,
// operation and drive identities. No selector or publication authority here.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { regular } = require('./job-history-access');
const { fileHash } = require('./job-history-bounded-storage');
const { digest } = require('./history-backup-files');
const { HISTORY_CAPACITY } = require('./job-history-migration');

const gib = 1024 ** 3;
const hex = /^[a-f0-9]{64}$/;

function planFor(input) {
  const p = structuredClone(input);
  for (const field of ['database', 'journal', 'manifest', 'sources', 'upload', 'audit', 'state']) assert.match(p[field], hex);
  assert.match(p.snapshot, /^\d{8}-\d{4}$/);
  assert.match(p.generation, /^[a-f0-9-]{36}$/);
  assert(Number.isSafeInteger(p.payloadBytes) && p.payloadBytes > 0);
  assert.equal(p.before.journalHash, p.journal);
  for (const key of ['temp','prepared']) assert.deepEqual(p.before[key], []);
  for (const key of ['operations','archives','backup']) {
    assert(Array.isArray(p.before[key]));
    assert.deepEqual([...new Set(p.before[key])].sort(), p.before[key]);
  }
  assert(p.before.operations.includes(p.generation));
  return p;
}

async function capacity(plan, drive) {
  // This is a preflight lower bound. The replacement and full restore still
  // enforce their own capacity checks against the exact sizes at write time.
  assert(Number.isSafeInteger(drive?.FreeSpace) && drive.FreeSpace >= plan.payloadBytes + gib,
    'External backup capacity unavailable before history update');
  const local = await fs.statfs(os.tmpdir(), { bigint: true });
  assert(local.bavail * local.bsize >= BigInt(plan.payloadBytes) + BigInt(HISTORY_CAPACITY.minFreeBytes),
    'Insufficient restore workspace before history update');
}

async function priorFiles(plan, database, project) {
  const file = await regular(database + '.history-operation.json');
  const manifest = await regular(path.join(database + '.operations', plan.generation, 'manifest.json'));
  assert.equal(await fileHash(file), plan.journal, 'History operation changed');
  assert.equal(await fileHash(manifest), plan.manifest, 'Previous manifest changed');
  const prior = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(JSON.parse(await fs.readFile(manifest, 'utf8')), prior);
  for (const [key, name] of Object.entries(require('./job-history-migration').companions(database, project))) {
    assert.equal(await fileHash(await regular(name)), prior.companions[key].newHash, 'Prior companion changed: ' + key);
  }
  return prior;
}

async function predecessor(plan, database, { sources, oldHash, ids }, project) {
  assert.equal(oldHash, plan.database, 'Different database or already imported');
  const prior = await priorFiles(plan, database, project);
  assert.equal(prior.id, plan.generation);
  assert.equal(prior.database, database);
  assert.equal(prior.state, 'accepted');
  assert.equal(prior.newHash, oldHash);
  assert.deepEqual(prior.sources.ids, ids);
  assert.deepEqual(sources.ids, [...ids, plan.snapshot], 'Expected exactly one pending snapshot');
  assert.deepEqual(sources.allIds, [...prior.sources.allIds, plan.snapshot]);
  assert.deepEqual(sources.skipped, prior.sources.skipped);
  for (const [key, hash] of Object.entries(prior.sources.files)) assert.equal(sources.files[key], hash);
  const { root, ...stable } = sources;
  assert.equal(root, prior.root);
  assert.equal(digest(stable), plan.sources, 'Source inventory changed');
  assert.equal(sources.files[plan.snapshot + '/01_good_documentation_jobs.csv'], plan.upload);
}

function candidate(plan, audit) {
  assert.equal(audit.latest.snapshot_id, plan.snapshot);
  assert.deepEqual(audit.errors, []);
  assert.deepEqual(audit.pending_snapshots, []);
  assert.equal(digest(audit), plan.audit, 'Candidate differs from qualified audit');
}

function closure(plan, status, proof) {
  assert.deepEqual([status.History, status.Backup, status.Imported, status.LatestSnapshot, status.Warnings],
    ['PASS', 'PASS', 1, plan.snapshot, []], 'History recovery requires one import and a new restored backup');
  assert.equal(status.LastVerified.status, 'PASS');
  assert.equal(status.LastVerified.generation, proof.generation.id);
  assert.equal(status.LastVerified.snapshot, plan.snapshot);
  assert.notEqual(proof.generation.id, plan.generation);
  assert.notEqual(proof.generation.databaseHash, plan.database);
  assert.equal(proof.archive.databaseHash, proof.generation.databaseHash);
  assert.equal(proof.archive.fullRestore, true);
  assert.equal(proof.archive.reportMatches, true);
  assert.deepEqual(proof.before, plan.before);
  assert.notEqual(proof.after.journalHash, plan.journal);
  for (const key of ['temp', 'backup', 'prepared']) assert.deepEqual(proof.after[key], plan.before[key]);
  assert.deepEqual(proof.after.operations, [...plan.before.operations, proof.generation.id].sort());
  assert.deepEqual(proof.after.archives, [...plan.before.archives, path.basename(proof.archive.folder)].sort());
}
module.exports = { planFor, capacity, priorFiles, predecessor, candidate, closure };
