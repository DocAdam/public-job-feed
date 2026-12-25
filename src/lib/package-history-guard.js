const fs = require('node:fs/promises');
const path = require('node:path');

const { exists, regular, withLease, noWal } = require('./job-history-access');
const { safeDirectory } = require('./batch-maintenance');

// Resolve the existing prefix before comparing destinations. A child need not exist yet.
async function canonicalDirectory(directory) {
  let current = path.resolve(directory);
  const missing = [];
  while (!await exists(current)) {
    missing.unshift(path.basename(current));
    current = path.dirname(current);
  }
  await safeDirectory(current);
  return path.join(await fs.realpath(current), ...missing);
}

function managedLocation(directory) {
  // Include the same installed layout in a different checkout.
  return /(?:^|[/\\])data[/\\]jobs[/\\](?:gsheet-package|history)(?:[/\\]|$)/i.test(directory);
}

async function protectedEvidence(directory) {
  const target = await canonicalDirectory(directory);
  if (managedLocation(target)) return true;
  for (let dir = target; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (await exists(path.join(dir, 'VERIFIED.json'))) return true;
    const manifest = path.join(dir, 'gsheet-package-manifest.json');
    if (!await exists(manifest)) {
      for (const marker of ['gsheet-package-manifest.csv', 'README_GSHEET_PACKAGE.md', 'preview-report.json']) {
        if (await exists(path.join(dir, marker))) return true;
      }
      continue;
    }
    // A relocated copy retains its original manifest. A local preview identifies
    // its own upload. Missing or unreadable identity grants no write permission.
    await regular(manifest);
    const entries = await readMetadata(manifest);
    const uploads = Array.isArray(entries) && entries.filter(row => row?.FileName === '01_good_documentation_jobs.csv');
    if (!uploads || uploads.length !== 1 || !path.isAbsolute(uploads[0].OutputPath || '')) return true;
    const output = uploads[0].OutputPath;
    if (managedLocation(output) || path.dirname(output) !== dir || path.basename(output) !== uploads[0].FileName) return true;
    // A dated manifest by itself does not establish a mutable preview.
    const preview = path.join(dir, 'preview-report.json');
    if (!await exists(preview)) return true;
    await regular(preview);
    if ((await readMetadata(preview))?.derivedPreview !== true) return true;
  }
  return false;
}

async function readMetadata(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { throw new Error('Cannot verify package metadata in ' + file + '. Preserve it and use a separate review directory.', { cause: error }); }
}

async function requireIndependentDirectory(directory) {
  if (await protectedEvidence(directory)) {
    throw new Error('Protected package evidence. Use --output-dir outside installed packages and history for a review. Use jobs:gsheet-prune-latest-urls for checked pair cleanup before import.');
  }
}

async function writableFile(file, { exclusive = false } = {}) {
  await regular(file, { missing: true });
  const stat = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (stat && (stat.nlink !== 1 || exclusive)) {
    throw new Error('Output collision or shared file: ' + file + '. Choose a separate review directory.');
  }
}

async function withMutablePackage(packageRoot, id, action) {
  if (!/^\d{8}-\d{4}$/.test(id)) throw new Error('Invalid package run identity');
  const database = path.resolve(packageRoot, '../history/jobs-history.duckdb');
  // The first history build must also wait until the package writer finishes.
  return withLease(database, async lease => {
    await noWal(database);
    const dispositions = path.join(packageRoot, require('./package-snapshot-disposition').DIRECTORY);
    if (await exists(dispositions)) {
      await safeDirectory(dispositions);
      if (await exists(path.join(dispositions, id + '.json'))) {
        throw new Error('This package has a snapshot disposition. Preserve the package and its recorded evidence.');
      }
    }
    if (await exists(database)) {
      const { openRead } = require('./job-history-runtime');
      const imported = await openRead(database, async connection =>
        (await connection.runAndReadAll(`SELECT snapshot_id FROM snapshots WHERE snapshot_id='${id}'`)).getRowObjectsJson());
      if (imported.length) throw new Error(`Package ${id} is already imported into history; keep later status in data/jobs/reports.`);
    }
    else if (await exists(database + '.history-operation.json') || await exists(database + '.operations') ||
             await exists(path.join(path.dirname(database), 'validation.json'))) {
      throw new Error('History evidence exists but the database is missing. Preserve the package and review history recovery.');
    }
    // Hold the history lease until all package writes finish.
    return action(lease);
  });
}

async function checkPendingDashboards(packageRoot, database) {
  return withLease(database, async () => {
    let imported = [];
    if (await exists(database)) {
      imported = await require('./job-history-runtime').openRead(database, async connection =>
        (await connection.runAndReadAll('SELECT snapshot_id FROM snapshots')).getRowObjectsJson());
    }
    const ids = new Set(imported.map(row => row.snapshot_id));
    const entries = await fs.readdir(packageRoot, { withFileTypes: true });
    const packageIds = entries.filter(entry => entry.isDirectory() && /^\d{8}-\d{4}$/.test(entry.name)).map(entry => entry.name).sort();
    const dispositions = await require('./package-snapshot-disposition').resolveDispositions(packageRoot, packageIds);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !/^\d{8}-\d{4}$/.test(entry.name) || ids.has(entry.name)) continue;
      if (dispositions.records.has(entry.name)) continue;
      const directory = path.join(packageRoot, entry.name), dashboard = path.join(directory, 'PROJECT_STATUS_DASHBOARD.md');
      // Older source fixtures and archives can have no operational dashboard.
      if (!await exists(dashboard)) {
        const manifestPath = path.join(directory, 'gsheet-package-manifest.json');
        if (await exists(manifestPath)) {
          const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
          if (Array.isArray(manifest) && manifest.some(row => row.FileName === 'PROJECT_STATUS_DASHBOARD.md')) {
            throw new Error(`Package dashboard is not finalized: ${entry.name}; dashboard is missing.`);
          }
        }
        continue;
      }
      const text = await fs.readFile(dashboard, 'utf8');
      const manifest = JSON.parse(await fs.readFile(path.join(directory, 'gsheet-package-manifest.json'), 'utf8'));
      const row = Array.isArray(manifest) && manifest.find(item => item.FileName === 'PROJECT_STATUS_DASHBOARD.md');
      if (text.match(/^Package run: (.+)$/m)?.[1] !== entry.name || !row || row.Exists !== true || row.SizeBytes !== Buffer.byteLength(text)) {
        throw new Error(`Package dashboard is not finalized: ${entry.name}; sync it before history import.`);
      }
    }
    return { skipped: dispositions.skipped };
  });
}

module.exports = { withMutablePackage, checkPendingDashboards, protectedEvidence, requireIndependentDirectory, writableFile };
