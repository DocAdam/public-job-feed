'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { buildPublication } = require('./static-publication');
const { withLease, noWal, regular } = require('./job-history-access');
const { fileHash } = require('./job-history-bounded-storage');
const { requireIndependentDirectory } = require('./package-history-guard');
const { verifyHandoff, contentIdentity, validationComparison } = require('./publication-handoff-verify');
const { syncDirectory } = require('./batch-maintenance');
const run = promisify(execFile);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const check = (value, message) => { if (!value) throw new Error(message); };
const JOBS = '01_good_documentation_jobs.csv';
const base = path.resolve(__dirname, '../..');

async function revision() {
  const { stdout } = await run('git', ['rev-parse', 'HEAD'], { cwd: base });
  const files = ['src/lib/static-publication.js', 'src/lib/publication-handoff.js', 'src/lib/publication-handoff-verify.js',
    'src/lib/csv.js', 'src/lib/run-performance.js', 'src/lib/job-history-access.js',
    'src/lib/package-history-guard.js', 'src/scripts/test-gsheet-package.js', 'package.json', 'package-lock.json'];
  const hashes = {};
  for (const name of files) hashes[name] = hash(await fs.readFile(path.join(base, name)));
  return { gitHead: stdout.trim(), node: process.version, selectedFileHashes: hashes,
    limitation: 'Selected file hashes do not identify every transitive runtime input.' };
}

function artifact(role, bytes) { return { role, size: bytes.length, sha256: hash(bytes) }; }
async function writeDurable(file, bytes) {
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}

async function captureHandoff({ packageDir, outputDir, now = () => new Date(), hooks = {} }) {
  check(packageDir && outputDir, 'Both packageDir and outputDir are required');
  const selected = path.resolve(packageDir), id = path.basename(selected);
  check(/^\d{8}-\d{4}$/.test(id), 'Use an explicitly selected dated package');
  const selectedStat = await fs.lstat(selected);
  check(selectedStat.isDirectory() && !selectedStat.isSymbolicLink(), 'Package must be a real dated directory');
  const dir = await fs.realpath(selected);
  check(path.basename(dir) === id, 'Selected package identity changed');
  const target = path.resolve(outputDir), parent = await fs.realpath(path.dirname(target));
  const destination = path.join(parent, path.basename(target));
  // The completed destination is a symlink; check its real parent before
  // allowing either a new handoff or verification of an existing one.
  await requireIndependentDirectory(parent);
  const database = path.join(path.dirname(path.dirname(dir)), 'history', 'jobs-history.duckdb');
  const producer = await revision();
  const captured = await withLease(database, async () => {
    await hooks.afterLease?.();
    for (const name of [JOBS, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md', 'public-schema.json'])
      await regular(path.join(dir, name));
    await regular(path.join(path.dirname(database), 'validation.json'));
    const summaryFile = path.join(dir, '01_good_documentation_jobs-url-check-summary.json');
    if (await fs.lstat(summaryFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; })) await regular(summaryFile);
    const value = await buildPublication(dir, { captureEvidence: true });
    await hooks.afterCapture?.();
    const e = value.evidence;
    for (const [name, bytes] of Object.entries(e.sourceFiles))
      check((await fs.readFile(path.join(dir, name))).equals(bytes), 'Source changed during capture: ' + name);
    check((await fs.readFile(path.join(dir, 'public-schema.json'))).equals(e.schemaBytes), 'Schema changed during capture');
    const currentSummary = await fs.readFile(path.join(dir, '01_good_documentation_jobs-url-check-summary.json')).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    check(e.summaryBytes === null ? currentSummary === null : currentSummary && currentSummary.equals(e.summaryBytes), 'URL summary changed during capture');
    check((await fs.readFile(database + '.history-operation.json')).equals(e.journalBytes) &&
      (await fs.readFile(path.join(path.dirname(database), 'validation.json'))).equals(e.validationBytes), 'History evidence changed during capture');
    await noWal(database);
    check(await fileHash(database) === e.databaseSha256, 'History database changed during capture');
    check(JSON.stringify(await revision()) === JSON.stringify(producer), 'Producer code identity changed during capture');
    const verifierFiles = {};
    for (const name of ['publication-handoff-verify.js', 'csv.js', 'run-performance.js']) {
      const bytes = await fs.readFile(path.join(base, 'src/lib', name));
      check(hash(bytes) === producer.selectedFileHashes['src/lib/' + name], 'Verifier source changed during capture');
      verifierFiles[name] = bytes;
    }
    return { value, verifierFiles };
  });
  await hooks.afterLeaseRelease?.();
  const result = captured.value;
  const ev = result.evidence, publication = JSON.parse(result.manifest);
  const files = {
    'public/jobs.json': ['website jobs', Buffer.from(result.jobs)],
    'public/manifest.json': ['website manifest', Buffer.from(result.manifest)],
    ['consumer/' + JOBS]: ['sheets source CSV', ev.sourceFiles[JOBS]],
    'private/gsheet-package-manifest.json': ['accepted source manifest', ev.sourceFiles['gsheet-package-manifest.json']],
    'private/00_start_here.csv': ['accepted source orientation', ev.sourceFiles['00_start_here.csv']],
    'private/README_GSHEET_PACKAGE.md': ['accepted source readme', ev.sourceFiles['README_GSHEET_PACKAGE.md']],
    'private/public-schema.json': ['captured source schema', ev.schemaBytes],
    'private/history-journal.json': ['accepted history journal', ev.journalBytes],
    'private/history-validation.json': ['accepted history validation', ev.validationBytes],
    'private/package-validation.json': ['package validation', ev.packageValidationBytes],
  };
  for (const [name, bytes] of Object.entries(captured.verifierFiles))
    files['private/' + name] = ['offline verification code', bytes];
  if (ev.summaryBytes) files['private/url-check-summary.json'] = ['captured URL check summary', ev.summaryBytes];
  const artifacts = Object.fromEntries(Object.entries(files).map(([name, [role, bytes]]) => [name, artifact(role, bytes)]));
  const validationSha256 = validationComparison(ev.packageValidation);
  const contentKey = contentIdentity(id, ev.generation, producer, artifacts, validationSha256);
  const manifest = { handoffSchemaVersion: 1, handoffId: crypto.randomUUID(), packageId: id,
    capturedAt: now().toISOString(), producer, contentKey, history: { generation: ev.generation, databaseSha256: ev.databaseSha256,
      snapshotId: id, snapshotCount: ev.historyCount }, validation: { status: ev.packageValidation.Status, comparisonSha256: validationSha256 },
    listingCount: result.count, workArrangementCounts: publication.workArrangementCounts, staticPublicationSchemaVersion: 1,
    provenance: 'Producer captured these observations while holding the history lease. The snapshot query is a producer assertion; no database is included. Hashes do not authenticate the source.', artifacts };
  let stage;
  try {
    stage = await fs.mkdtemp(path.join(parent, '.publication-handoff-'));
    for (const d of ['public', 'private', 'consumer']) await fs.mkdir(path.join(stage, d), { mode: 0o700 });
    for (const [name, [, bytes]] of Object.entries(files)) {
      await writeDurable(path.join(stage, name), bytes);
      await hooks.afterArtifact?.(name);
    }
    await writeDurable(path.join(stage, 'handoff.json'), json(manifest));
    await verifyHandoff(stage, { allowStaged: true });
    for (const d of ['public', 'private', 'consumer']) await syncDirectory(path.join(stage, d));
    await syncDirectory(stage);
    await hooks.beforePublish?.();
    // A test or another same-user process can change the private stage after
    // the first verification. Fail closed if the staged bytes now differ.
    await verifyHandoff(stage, { allowStaged: true });
    try {
      await fs.symlink(path.basename(stage), destination, 'dir');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await verifyHandoff(destination);
      check(existing.contentKey === contentKey, 'Existing handoff conflicts with selected inputs');
      return { status: 'already-exists', outputDir: destination, handoffId: existing.handoffId, packageId: id, contentKey };
    }
    const published = stage;
    stage = null;
    // If this fails, the link can already exist. Report an uncertain result;
    // never treat a sync error as a collision or delete the published stage.
    await hooks.afterPublish?.(published, hash(json(manifest)));
    await syncDirectory(parent);
    return { status: 'created', outputDir: destination, handoffId: manifest.handoffId, packageId: id, contentKey };
  } finally { if (stage) await fs.rm(stage, { recursive: true, force: true }); }
}
module.exports = { captureHandoff, verifyHandoff };
