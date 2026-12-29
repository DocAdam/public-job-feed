'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseCsvRecords } = require('./csv');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const check = (value, message) => { if (!value) throw new Error(message); };
const JOBS = '01_good_documentation_jobs.csv';
const SOURCE = [JOBS, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md'];
// Static publication schema 1 and source public schema 2 use this exact order.
const HEADERS = ['Title', 'Company', 'Location', 'Apply Link', 'Additional Apply Links', 'Writer Fit Score', 'Fit Tier',
  'Why It Matched', 'Role Type', 'Work Arrangement', 'Salary', 'Posted Date', 'Age (Days)', 'Last Checked', 'Source', 'Employment Type'];
const ROLES = {
  'public/jobs.json': 'website jobs', 'public/manifest.json': 'website manifest',
  ['consumer/' + JOBS]: 'sheets source CSV', 'private/gsheet-package-manifest.json': 'accepted source manifest',
  'private/00_start_here.csv': 'accepted source orientation', 'private/README_GSHEET_PACKAGE.md': 'accepted source readme',
  'private/public-schema.json': 'captured source schema', 'private/history-journal.json': 'accepted history journal',
  'private/history-validation.json': 'accepted history validation', 'private/package-validation.json': 'package validation',
  'private/url-check-summary.json': 'captured URL check summary', 'private/publication-handoff-verify.js': 'offline verification code',
  'private/csv.js': 'offline verification code', 'private/run-performance.js': 'offline verification code',
};
function validationComparison(validation) {
  const normalized = { ...validation };
  delete normalized.GeneratedAt;
  return hash(JSON.stringify(normalized));
}
function contentIdentity(packageId, generation, producer, artifacts, validationSha256) {
  return hash(JSON.stringify({ packageId, generation, producer, validationSha256,
    inputs: Object.fromEntries(Object.entries(artifacts).filter(([name]) => name !== 'private/package-validation.json').map(([name, value]) => [name, value.sha256])) }));
}

async function readRegular(directory, name) {
  check(/^(public|consumer|private)\/[a-zA-Z0-9_.-]+$/.test(name), 'Unsafe artifact path');
  const parent = path.join(directory, name.split('/')[0]);
  const parentStat = await fs.lstat(parent);
  check(parentStat.isDirectory() && !parentStat.isSymbolicLink(), 'Unsafe artifact directory');
  const file = path.join(directory, name), stat = await fs.lstat(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'Unsafe artifact file');
  return fs.readFile(file);
}

async function verifyHandoff(directory, { allowStaged = false } = {}) {
  const link = await fs.lstat(directory);
  if (!link.isSymbolicLink() && /^\.publication-handoff-/.test(path.basename(path.resolve(directory))))
    check(allowStaged, 'Unpublished handoff staging directory');
  if (link.isSymbolicLink()) {
    const ref = await fs.readlink(directory);
    check(/^\.publication-handoff-[a-zA-Z0-9]+$/.test(ref), 'Unsafe handoff link');
  }
  const root = await fs.realpath(directory), rootStat = await fs.lstat(root);
  check(rootStat.isDirectory(), 'Handoff is not a directory');
  const manifestPath = path.join(root, 'handoff.json'), manifestStat = await fs.lstat(manifestPath);
  check(manifestStat.isFile() && !manifestStat.isSymbolicLink() && manifestStat.nlink === 1, 'Unsafe handoff manifest');
  const m = JSON.parse(await fs.readFile(manifestPath));
  check(m.handoffSchemaVersion === 1 && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(m.handoffId || '') && /^\d{8}-\d{4}$/.test(m.packageId || '') &&
    typeof m.capturedAt === 'string' && Number.isFinite(Date.parse(m.capturedAt)) && m.history && m.validation && m.producer, 'Unsupported or invalid handoff identity');
  const required = ['public/jobs.json', 'public/manifest.json', 'consumer/' + JOBS,
    'private/gsheet-package-manifest.json', 'private/00_start_here.csv', 'private/README_GSHEET_PACKAGE.md',
    'private/public-schema.json', 'private/history-journal.json', 'private/history-validation.json', 'private/package-validation.json',
    'private/publication-handoff-verify.js', 'private/csv.js', 'private/run-performance.js'];
  if (m.artifacts?.['private/url-check-summary.json']) required.push('private/url-check-summary.json');
  check(m.artifacts && JSON.stringify(Object.keys(m.artifacts).sort()) === JSON.stringify(required.sort()), 'Missing or unexpected handoff artifacts');
  const data = {};
  for (const name of required) {
    data[name] = await readRegular(root, name);
    const a = m.artifacts[name];
    check(a && Number.isSafeInteger(a.size) && a.size === data[name].length && a.sha256 === hash(data[name]) && a.role === ROLES[name], 'Artifact integrity mismatch: ' + name);
  }
  check(m.contentKey === contentIdentity(m.packageId, m.history.generation, m.producer, m.artifacts, m.validation.comparisonSha256), 'Handoff content identity mismatch');
  for (const dir of ['public', 'private', 'consumer']) {
    const actual = (await fs.readdir(path.join(root, dir))).sort();
    const expected = required.filter(n => n.startsWith(dir + '/')).map(n => n.split('/')[1]).sort();
    check(JSON.stringify(actual) === JSON.stringify(expected), 'Unexpected handoff files');
  }
  check(JSON.stringify((await fs.readdir(root)).sort()) === JSON.stringify(['consumer', 'handoff.json', 'private', 'public']), 'Unexpected handoff root files');
  const journal = JSON.parse(data['private/history-journal.json']);
  const history = JSON.parse(data['private/history-validation.json']);
  const validation = JSON.parse(data['private/package-validation.json']);
  check(m.validation.comparisonSha256 === validationComparison(validation), 'Package validation identity mismatch');
  const publication = JSON.parse(data['public/manifest.json']);
  const jobs = JSON.parse(data['public/jobs.json']);
  const schema = JSON.parse(data['private/public-schema.json']);
  check(journal.state === 'accepted' && journal.id === m.history.generation && journal.newHash === m.history.databaseSha256 &&
    Array.isArray(journal.sources?.ids) && journal.sources.ids.includes(m.packageId), 'Conflicting accepted history');
  check(history.status === 'passed' && history.generation === journal.id && history.database_sha256 === journal.newHash &&
    history.source_manifest_hash === hash(JSON.stringify(journal.sources)) &&
    journal.companions?.validation?.newHash === hash(data['private/history-validation.json']) && Array.isArray(history.errors) && history.errors.length === 0,
    'Conflicting history validation');
  for (const name of SOURCE) {
    const location = name === JOBS ? 'consumer/' + name : 'private/' + name;
    check(journal.sources.files?.[m.packageId + '/' + name] === hash(data[location]), 'Accepted source hash mismatch: ' + name);
  }
  const sourceManifest = JSON.parse(data['private/gsheet-package-manifest.json']);
  const uploads = Array.isArray(sourceManifest) ? sourceManifest.filter(row => row?.FileName === JOBS) : [];
  check(uploads.length === 1 && typeof uploads[0].OutputPath === 'string' && path.isAbsolute(uploads[0].OutputPath) &&
    path.basename(uploads[0].OutputPath) === JOBS && path.basename(path.dirname(uploads[0].OutputPath)) === m.packageId,
    'Source manifest package identity mismatch');
  check(['PASS', 'WARN'].includes(validation.Status) && Array.isArray(validation.Failures) && validation.Failures.length === 0 &&
    validation.PackageRun === m.packageId && validation.GoodDocumentationJobsRows === m.listingCount && m.validation.status === validation.Status,
    'Package validation evidence does not match');
  check(m.history.snapshotId === m.packageId && m.history.snapshotCount === m.listingCount &&
    publication.schemaVersion === 1 && m.staticPublicationSchemaVersion === 1 && publication.sourcePackageId === m.packageId &&
    publication.sourceCsvSha256 === hash(data['consumer/' + JOBS]) && publication.jobsJsonSha256 === hash(data['public/jobs.json']) &&
    publication.listingCount === m.listingCount && JSON.stringify(publication.workArrangementCounts) === JSON.stringify(m.workArrangementCounts), 'Publication identity mismatch');
  const csv = parseCsvRecords(data['consumer/' + JOBS].toString('utf8'));
  const expected = [csv.headers, ...csv.rows.map(row => csv.headers.map(header => row[header]))];
  check(jobs.schemaVersion === 1 && jobs.source?.type === 'accepted-public-job-feed-package' && jobs.source.packageId === m.packageId &&
    jobs.source.csvSha256 === publication.sourceCsvSha256 && JSON.stringify(jobs.values) === JSON.stringify(expected) &&
    csv.rows.length === m.listingCount && schema.schemaVersion === 2 && schema.rowCount === m.listingCount &&
    JSON.stringify(schema.publicHeaders) === JSON.stringify(csv.headers) && JSON.stringify(csv.headers) === JSON.stringify(HEADERS), 'Publication and source data differ');
  const counts = {};
  for (const row of csv.rows) counts[row['Work Arrangement']] = (counts[row['Work Arrangement']] || 0) + 1;
  check(JSON.stringify(Object.entries(counts).sort()) === JSON.stringify(Object.entries(m.workArrangementCounts).sort()), 'Workplace counts differ');
  if (publication.urlCheck) check(data['private/url-check-summary.json'] && publication.urlCheck.summarySha256 === hash(data['private/url-check-summary.json']), 'URL summary mismatch');
  else check(!data['private/url-check-summary.json'], 'Unexpected URL summary');
  return m;
}

module.exports = { verifyHandoff, contentIdentity, validationComparison };
if (require.main === module) {
  if (process.argv.length !== 3) { console.error('Usage: node publication-handoff-verify.js HANDOFF'); process.exitCode = 1; }
  else verifyHandoff(process.argv[2]).then(m => console.log(JSON.stringify({ status: 'verified', packageId: m.packageId, handoffId: m.handoffId, listingCount: m.listingCount, contentKey: m.contentKey, limitation: 'Acceptance depends on trust in the producer receipt and captured evidence.' }, null, 2))).catch(e => { console.error(e.message); process.exitCode = 1; });
}
