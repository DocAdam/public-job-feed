const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { parseCsvRecords } = require('./csv');
const { SIMPLE_PUBLIC_HEADERS } = require('./simple-public-export');
const { spreadsheetRows } = require('./export-validation');
const { packageIdentity } = require('./package-status');
const { requireIndependentDirectory } = require('./package-history-guard');
const { fileHash } = require('./job-history-bounded-storage');
const { noWal } = require('./job-history-access');
const run = promisify(execFile);
const JOBS = '01_good_documentation_jobs.csv';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const serialize = value => JSON.stringify(value, null, 2) + '\n';
const check = (condition, message) => { if (!condition) throw new Error(message); };

// The shared parser is deliberately permissive. Reject malformed records
// before using it, so missing or extra cells cannot be silently discarded.
function checkCsvShape(text, width) {
  check(!/[ \t]+(?:\r?\n)*$/.test(text), 'Trailing whitespace in final CSV cell cannot be preserved');
  let fields = 1, quoted = false, closed = false, atStart = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') i++;
      else if (c === '"') { quoted = false; closed = true; }
      else if (c === '\r') throw new Error('Carriage return inside CSV cell');
    } else if (c === '"' && atStart) { quoted = true; atStart = false; }
    else if (c === ',') { fields++; atStart = true; closed = false; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      check(fields === width, 'CSV row width mismatch');
      fields = 1; atStart = true; closed = false;
    } else {
      check(c !== '"' && !closed, 'Malformed CSV quoting');
      atStart = false;
    }
  }
  check(!quoted && (atStart && fields === 1 || fields === width), 'Incomplete CSV record');
}

// The history journal pins the source files and the corresponding validation.
// Refuse a changed database, a pending WAL, or a different package root.
async function acceptedPackage(directory) {
  const dir = await fs.realpath(directory);
  const id = path.basename(dir);
  check(/^\d{8}-\d{4}$/.test(id), 'Use a dated package directory');
  const root = await fs.realpath(path.dirname(dir));
  check(await packageIdentity(dir, { packageRoot: root }) === id, 'Package identity mismatch');
  const database = path.join(path.dirname(root), 'history', 'jobs-history.duckdb');
  const journalPath = database + '.history-operation.json';
  const validationPath = path.join(path.dirname(database), 'validation.json');
  await noWal(database);
  const journalBytes = await fs.readFile(journalPath);
  const validationBytes = await fs.readFile(validationPath);
  const journal = JSON.parse(journalBytes), validation = JSON.parse(validationBytes);
  check(journal.state === 'accepted' && journal.database === database &&
    await fs.realpath(journal.sources.root) === root && journal.sources.ids.includes(id), 'Package is not in the accepted history journal');
  check(validation.status === 'passed' && validation.generation === journal.id &&
    validation.database_sha256 === journal.newHash && validation.source_manifest_hash === sha(JSON.stringify(journal.sources)) &&
    journal.companions?.validation?.newHash === sha(validationBytes) && Array.isArray(validation.errors) && validation.errors.length === 0,
    'History validation does not match the accepted journal');
  check(await fileHash(database) === journal.newHash, 'Accepted history database hash mismatch');
  const snapshots = await require('./job-history-runtime').openRead(database, async connection =>
    (await connection.runAndReadAll(`SELECT snapshot_id, good_job_count FROM snapshots WHERE snapshot_id='${id}'`)).getRowObjectsJson());
  check(snapshots.length === 1, 'Accepted history snapshot is missing');
  const files = {};
  for (const name of [JOBS, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md']) {
    files[name] = await fs.readFile(path.join(dir, name));
    check(sha(files[name]) === journal.sources.files[id + '/' + name], 'Accepted source hash mismatch: ' + name);
  }
  await noWal(database);
  check((await fs.readFile(journalPath)).equals(journalBytes) && (await fs.readFile(validationPath)).equals(validationBytes), 'History evidence changed during validation');
  return { dir, id, files, journal, journalBytes, validationBytes, historyCount: Number(snapshots[0].good_job_count) };
}

async function validatePackage(dir, { captureEvidence = false } = {}) {
  const reports = await fs.mkdtemp(path.join(os.tmpdir(), 'static-publication-check-'));
  try {
    await run(process.execPath, [path.join(__dirname, '../scripts/test-gsheet-package.js'), '--package-dir', dir, '--report-dir', reports], { maxBuffer: 2 * 1024 * 1024 });
    const bytes = await fs.readFile(path.join(reports, 'test-gsheet-package-results.json'));
    const result = JSON.parse(bytes);
    check(['PASS', 'WARN'].includes(result.Status) && result.Failures.length === 0, 'Package validation failed');
    return captureEvidence ? { result, bytes } : result;
  } finally { await fs.rm(reports, { recursive: true, force: true }); }
}

async function buildPublication(packageDir, { captureEvidence = false } = {}) {
  const source = await acceptedPackage(packageDir);
  const optionalInput = async name => fs.readFile(path.join(source.dir, name)).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const schemaBefore = captureEvidence ? await optionalInput('public-schema.json') : null;
  const summaryBefore = captureEvidence ? await optionalInput('01_good_documentation_jobs-url-check-summary.json') : null;
  const validationRecord = await validatePackage(source.dir, { captureEvidence });
  const validation = captureEvidence ? validationRecord.result : validationRecord;
  for (const [name, bytes] of Object.entries(source.files)) {
    check((await fs.readFile(path.join(source.dir, name))).equals(bytes), 'Accepted source changed during validation: ' + name);
  }
  checkCsvShape(source.files[JOBS].toString('utf8'), SIMPLE_PUBLIC_HEADERS.length);
  const parsed = parseCsvRecords(source.files[JOBS].toString('utf8'));
  const schemaBytes = await fs.readFile(path.join(source.dir, 'public-schema.json'));
  const schema = JSON.parse(schemaBytes);
  if (captureEvidence) check(schemaBefore && schemaBefore.equals(schemaBytes), 'Public schema changed during validation');
  check(JSON.stringify(parsed.headers) === JSON.stringify(SIMPLE_PUBLIC_HEADERS) &&
    JSON.stringify(schema.publicHeaders) === JSON.stringify(SIMPLE_PUBLIC_HEADERS) && schema.schemaVersion === 2, 'Unexpected public columns');
  const count = parsed.rows.length;
  const start = parseCsvRecords(source.files['00_start_here.csv'].toString('utf8')).rows;
  check(count > 0 && count === schema.rowCount && count === validation.GoodDocumentationJobsRows &&
    count === source.historyCount &&
    start.length === 1 && Number(start[0]['Good Documentation Jobs Count']) === count &&
    schema.tableRange === require('./employment-type-report').sheetRange(parsed.headers, count), 'Publication row counts do not match');
  spreadsheetRows(parsed.headers, parsed.rows, JOBS, { encoded: true });
  for (const row of parsed.rows) {
    check(row.Title.trim() && row.Company.trim() && row['Apply Link'].trim(), 'Required listing field is blank');
    let url; try { url = new URL(row['Apply Link']); } catch { throw new Error('Invalid primary application URL'); }
    check(['http:', 'https:'].includes(url.protocol), 'Invalid primary application URL scheme');
  }
  const sourceCsvSha256 = sha(source.files[JOBS]);
  const values = [parsed.headers, ...parsed.rows.map(row => parsed.headers.map(header => row[header]))];
  const jobs = serialize({ schemaVersion: 1, source: { type: 'accepted-public-job-feed-package', packageId: source.id, csvSha256: sourceCsvSha256 }, values });
  const counts = Object.create(null);
  for (const row of parsed.rows) counts[row['Work Arrangement']] = (counts[row['Work Arrangement']] || 0) + 1;
  const checked = parsed.rows.map(row => row['Last Checked']).filter(Boolean).sort();
  const readme = source.files['README_GSHEET_PACKAGE.md'].toString('utf8');
  const created = readme.match(/^Generated: (.+)$/m)?.[1] || null;
  let urlCheck = null;
  const summaryBytes = await fs.readFile(path.join(source.dir, '01_good_documentation_jobs-url-check-summary.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (captureEvidence) check(summaryBefore === null ? summaryBytes === null : summaryBytes && summaryBefore.equals(summaryBytes), 'URL summary changed during validation');
  if (summaryBytes) {
    const summary = JSON.parse(summaryBytes);
    check(summary.Applied === true && summary.KeptRows === count && summary.TotalRows === summary.KeptRows + summary.PrunedRows &&
      summary.GoodRows + summary.KeptAmbiguousFailureRows === count &&
      path.basename(path.dirname(summary.InputPath || '')) === source.id, 'URL check evidence does not match the package');
    urlCheck = { checkedAt: summary.CheckedAt, summarySha256: sha(summaryBytes), inputRows: summary.TotalRows,
      removedConfirmedInvalid: summary.PrunedRows, retainedInconclusive: summary.KeptAmbiguousFailureRows,
      note: 'Saved primary-link check outcomes; retained listings are not all verified and may have changed.' };
  }
  const manifest = serialize({ schemaVersion: 1, sourcePackageId: source.id, sourceCsvSha256, jobsJsonSha256: sha(jobs), listingCount: count,
    packageGeneratedAt: created, reportRunDate: start[0]['Report Run Date'] || null,
    sourceLastChecked: { earliest: checked[0] || null, latest: checked.at(-1) || null },
    workArrangementCounts: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b, 'en'))),
    urlCheck,
    freshness: 'Package time and per-listing Last Checked are source evidence, not publication time or proof that every listing remains open.' });
  const result = { jobs, manifest, count, id: source.id };
  if (captureEvidence) {
    await noWal(path.join(path.dirname(path.dirname(source.dir)), 'history', 'jobs-history.duckdb'));
    const history = path.join(path.dirname(path.dirname(source.dir)), 'history');
    check((await fs.readFile(path.join(history, 'jobs-history.duckdb.history-operation.json'))).equals(source.journalBytes) &&
      (await fs.readFile(path.join(history, 'validation.json'))).equals(source.validationBytes), 'History evidence changed during capture');
    for (const [name, bytes] of Object.entries(source.files))
      check((await fs.readFile(path.join(source.dir, name))).equals(bytes), 'Accepted source changed during capture: ' + name);
    check((await fs.readFile(path.join(source.dir, 'public-schema.json'))).equals(schemaBytes), 'Public schema changed during capture');
    const finalSummary = await optionalInput('01_good_documentation_jobs-url-check-summary.json');
    check(summaryBytes === null ? finalSummary === null : finalSummary && summaryBytes.equals(finalSummary), 'URL summary changed during capture');
    result.evidence = { sourceFiles: source.files, journalBytes: source.journalBytes, validationBytes: source.validationBytes,
      packageValidation: validation, packageValidationBytes: validationRecord.bytes, schemaBytes, summaryBytes, historyCount: source.historyCount, generation: source.journal.id,
      databaseSha256: source.journal.newHash };
  }
  return result;
}

async function publishStatic({ packageDir, outputDir, dryRun = false }) {
  check(packageDir && outputDir, 'Both packageDir and outputDir are required');
  const target = path.resolve(outputDir), parent = await fs.realpath(path.dirname(target));
  const resolvedTarget = path.join(parent, path.basename(target));
  // A sibling staging directory is retained as the completed target. Creating
  // the relative symlink publishes both complete files in one exclusive step.
  let stage;
  try {
    try { await fs.lstat(resolvedTarget); throw new Error('Output already exists'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await requireIndependentDirectory(target);
    const result = await buildPublication(packageDir);
    stage = await fs.mkdtemp(path.join(parent, '.static-publication-'));
    await fs.writeFile(path.join(stage, 'jobs.json'), result.jobs, { flag: 'wx' });
    await fs.writeFile(path.join(stage, 'manifest.json'), result.manifest, { flag: 'wx' });
    const jobs = JSON.parse(await fs.readFile(path.join(stage, 'jobs.json'), 'utf8'));
    const manifest = JSON.parse(await fs.readFile(path.join(stage, 'manifest.json'), 'utf8'));
    check(jobs.values.length === result.count + 1 && manifest.listingCount === result.count &&
      sha(await fs.readFile(path.join(stage, 'jobs.json'))) === manifest.jobsJsonSha256, 'Staged publication validation failed');
    if (!dryRun) {
      await fs.symlink(path.basename(stage), resolvedTarget, 'dir');
      stage = null;
    }
    return { packageId: result.id, listingCount: result.count, dryRun, outputDir: resolvedTarget };
  } finally { if (stage) await fs.rm(stage, { recursive: true, force: true }); }
}
module.exports = { buildPublication, publishStatic };
