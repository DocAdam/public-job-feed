const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { execFile, fork } = require('node:child_process');
const { promisify } = require('node:util');
const { DuckDBInstance } = require('@duckdb/node-api');
const { SIMPLE_PUBLIC_HEADERS } = require('../lib/simple-public-export');
const { rowsToCsv } = require('../lib/csv');
const { withLease } = require('../lib/job-history-access');
const { captureHandoff, verifyHandoff } = require('../lib/publication-handoff');
const { contentIdentity, validationComparison } = require('../lib/publication-handoff-verify');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';
const id = '20261206-0620', jobs = '01_good_documentation_jobs.csv';

async function main() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-test-')));
  try {
    const root = path.join(temp, 'source/data/jobs/gsheet-package'), dir = path.join(root, id);
    const hist = path.join(temp, 'source/data/jobs/history'), database = path.join(hist, 'jobs-history.duckdb');
    await fs.mkdir(dir, { recursive: true }); await fs.mkdir(hist, { recursive: true });
    const rows = Array.from({ length: 30 }, (_, i) => ({ Title: 'Writer ' + i, Company: 'Example', Location: 'Remote',
      'Apply Link': `https://example.org/jobs/${i}`, 'Work Arrangement': 'Remote', 'Employment Type': 'Not stated' }));
    await fs.writeFile(path.join(dir, jobs), rowsToCsv(SIMPLE_PUBLIC_HEADERS, rows));
    await fs.writeFile(path.join(dir, '00_start_here.csv'), 'Report Run Date,Good Documentation Jobs Count\n2026-12-06 12:20 UTC,30\n');
    await fs.writeFile(path.join(dir, 'README_GSHEET_PACKAGE.md'), 'Generated: 2026-12-06T12:20:00.000Z\n');
    await fs.writeFile(path.join(dir, 'public-schema.json'), json({ schemaVersion: 2, publicHeaders: SIMPLE_PUBLIC_HEADERS, rowCount: 30, tableRange: 'A1:P31' }));
    await fs.writeFile(path.join(dir, 'gsheet-package-manifest.json'), json([{ FileName: jobs, OutputPath: path.join(dir, jobs) }]));
    const db = await DuckDBInstance.create(database), con = await db.connect();
    await con.run(`CREATE TABLE snapshots (snapshot_id VARCHAR, good_job_count INTEGER); INSERT INTO snapshots VALUES ('${id}', 30)`);
    con.closeSync(); db.closeSync();
    const journal = { state: 'accepted', id: 'fixture-generation', database, newHash: sha(await fs.readFile(database)),
      sources: { root, ids: [id], files: {} }, companions: { validation: {} } };
    async function pin() {
      for (const n of [jobs, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md'])
        journal.sources.files[id + '/' + n] = sha(await fs.readFile(path.join(dir, n)));
      const validation = { status: 'passed', generation: journal.id, database_sha256: journal.newHash,
        source_manifest_hash: sha(JSON.stringify(journal.sources)), errors: [] };
      const bytes = json(validation); journal.companions.validation.newHash = sha(bytes);
      await fs.writeFile(path.join(hist, 'validation.json'), bytes);
      await fs.writeFile(database + '.history-operation.json', json(journal));
    }
    await pin();
    const out = path.join(temp, 'handoff'), capture = (outputDir = out, hooks = {}) =>
      captureHandoff({ packageDir: dir, outputDir, now: () => new Date('2026-12-07T00:00:00.000Z'), hooks });
    const protectedFiles = [database, database + '.history-operation.json', path.join(hist, 'validation.json'),
      ...[jobs, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md', 'public-schema.json'].map(n => path.join(dir, n))];
    const beforeHashes = await Promise.all(protectedFiles.map(async f => sha(await fs.readFile(f))));
    const first = await capture();
    assert.equal(first.status, 'created');
    assert.deepEqual(await Promise.all(protectedFiles.map(async f => sha(await fs.readFile(f)))), beforeHashes);
    let m = await verifyHandoff(out);
    assert.equal(m.listingCount, 30); assert.deepEqual(m.workArrangementCounts, { Remote: 30 });
    assert.equal((await capture()).status, 'already-exists');
    console.log('PASS: accepted capture, independent verification, matching repeat');

    const report = path.join(out, 'private/package-validation.json'), reportBytes = await fs.readFile(report);
    await fs.unlink(report); await assert.rejects(verifyHandoff(out)); await fs.writeFile(report, reportBytes);
    const stored = path.join(out, 'public/jobs.json'), bytes = await fs.readFile(stored);
    await fs.appendFile(stored, 'damage'); await assert.rejects(verifyHandoff(out), /integrity/); await fs.writeFile(stored, bytes);
    const mix = path.join(temp, 'mixed-evidence');
    await fs.cp(await fs.realpath(out), mix, { recursive: true });
    const mixedManifestFile = path.join(mix, 'handoff.json');
    const mixedManifest = JSON.parse(await fs.readFile(mixedManifestFile));
    const mixedReportPath = path.join(mix, 'private/package-validation.json');
    const mixedReport = JSON.parse(await fs.readFile(mixedReportPath));
    mixedReport.PackageRun = '20261205-0510';
    const mixedBytes = Buffer.from(json(mixedReport));
    await fs.writeFile(mixedReportPath, mixedBytes);
    mixedManifest.artifacts['private/package-validation.json'].sha256 = sha(mixedBytes);
    mixedManifest.artifacts['private/package-validation.json'].size = mixedBytes.length;
    mixedManifest.validation.comparisonSha256 = validationComparison(mixedReport);
    mixedManifest.contentKey = contentIdentity(mixedManifest.packageId, mixedManifest.history.generation,
      mixedManifest.producer, mixedManifest.artifacts, mixedManifest.validation.comparisonSha256);
    await fs.writeFile(mixedManifestFile, json(mixedManifest));
    await assert.rejects(verifyHandoff(mix), /Package validation evidence does not match/);
    const mixedHistory = path.join(temp, 'mixed-history');
    await fs.cp(await fs.realpath(out), mixedHistory, { recursive: true });
    const mhFile = path.join(mixedHistory, 'handoff.json'), mh = JSON.parse(await fs.readFile(mhFile));
    const historyPath = path.join(mixedHistory, 'private/history-validation.json');
    const history = JSON.parse(await fs.readFile(historyPath)); history.generation = 'different-generation';
    const historyBytes = Buffer.from(json(history)); await fs.writeFile(historyPath, historyBytes);
    mh.artifacts['private/history-validation.json'].sha256 = sha(historyBytes);
    mh.artifacts['private/history-validation.json'].size = historyBytes.length;
    mh.contentKey = contentIdentity(mh.packageId, mh.history.generation, mh.producer, mh.artifacts, mh.validation.comparisonSha256);
    await fs.writeFile(mhFile, json(mh));
    await assert.rejects(verifyHandoff(mixedHistory), /Conflicting history validation/);
    const publicManifest = JSON.parse(await fs.readFile(path.join(out, 'public/manifest.json')));
    if (process.env.PJF_HANDOFF_WEBSITE_MODULE) {
      const website = await import(pathToFileURL(process.env.PJF_HANDOFF_WEBSITE_MODULE).href);
      const valid = await website.validatePublication(bytes, publicManifest); assert.equal(valid.jobs.length, 30);
    } else throw new Error('Set PJF_HANDOFF_WEBSITE_MODULE to the website data.mjs');
    console.log('PASS: missing and mixed evidence, damaged artifact, site consumer compatibility');

    const savedCsv = await fs.readFile(path.join(dir, jobs));
    await fs.appendFile(path.join(dir, jobs), 'corrupt');
    await assert.rejects(capture(path.join(temp, 'corrupt')), /hash mismatch/);
    await fs.writeFile(path.join(dir, jobs), savedCsv);
    const savedHash = journal.sources.files[id + '/' + jobs]; delete journal.sources.files[id + '/' + jobs];
    await fs.writeFile(database + '.history-operation.json', json(journal));
    await assert.rejects(capture(path.join(temp, 'missing-hash')));
    journal.sources.files[id + '/' + jobs] = savedHash; await pin();
    journal.state = 'unaccepted'; await fs.writeFile(database + '.history-operation.json', json(journal));
    await assert.rejects(capture(path.join(temp, 'unaccepted'))); journal.state = 'accepted'; await pin();
    const savedValidation = await fs.readFile(path.join(hist, 'validation.json'));
    await fs.unlink(path.join(hist, 'validation.json')); await assert.rejects(capture(path.join(temp, 'missing-validation')));
    await fs.writeFile(path.join(hist, 'validation.json'), savedValidation);
    const generation = journal.id; journal.id = 'other-generation'; await fs.writeFile(database + '.history-operation.json', json(journal));
    await assert.rejects(capture(path.join(temp, 'conflicting-history'))); journal.id = generation; await pin();
    const start = path.join(dir, '00_start_here.csv'), startBytes = await fs.readFile(start);
    await fs.writeFile(start, 'Report Run Date,Good Documentation Jobs Count\n2026-12-06 12:20 UTC,29\n'); await pin();
    await assert.rejects(capture(path.join(temp, 'wrong-count')), /counts/);
    await fs.writeFile(start, startBytes); await pin();
    console.log('PASS: unaccepted, missing evidence, conflicting generation, source corruption and count mismatch');

    const partial = path.join(temp, 'partial');
    await assert.rejects(capture(partial, { afterArtifact: () => { throw Error('injected artifact interruption'); } }), /injected/);
    await assert.rejects(fs.lstat(partial), { code: 'ENOENT' });
    await assert.rejects(capture(partial, { beforePublish: () => { throw Error('injected publication interruption'); } }), /injected/);
    await assert.rejects(fs.lstat(partial), { code: 'ENOENT' });
    assert.equal((await capture(partial)).status, 'created');
    const beforeHiddenStage = new Set(await fs.readdir(temp));
    await assert.rejects(capture(path.join(temp, 'hidden-stage'), { beforePublish: async () => {
      const pending = (await fs.readdir(temp)).find(n => n.startsWith('.publication-handoff-') && !beforeHiddenStage.has(n));
      assert(pending);
      await assert.rejects(verifyHandoff(path.join(temp, pending)), /Unpublished handoff staging directory/);
      throw Error('injected unpublished-stage check');
    } }), /injected unpublished-stage/);
    const beforeAlteredStage = new Set(await fs.readdir(temp));
    const alteredTarget = path.join(temp, 'altered-stage');
    await assert.rejects(capture(alteredTarget, { beforePublish: async () => {
      const pending = (await fs.readdir(temp)).find(n => n.startsWith('.publication-handoff-') && !beforeAlteredStage.has(n));
      assert(pending);
      await fs.appendFile(path.join(temp, pending, 'public/jobs.json'), 'changed');
    } }), /Artifact integrity mismatch/);
    await assert.rejects(fs.lstat(alteredTarget), { code: 'ENOENT' });
    const uncertain = path.join(temp, 'uncertain-after-link');
    await assert.rejects(capture(uncertain, { afterPublish: () => { throw Error('injected after link'); } }), /injected after link/);
    assert.equal((await verifyHandoff(uncertain)).listingCount, 30);
    assert.equal((await capture(uncertain)).status, 'already-exists');
    const killedTarget = path.join(temp, 'killed-stage');
    const beforeStage = new Set(await fs.readdir(temp));
    const child = fork(__filename, ['--interrupt-child', dir, killedTarget], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Interrupted capture did not reach staging')); }, 15000);
      child.once('message', () => child.kill('SIGKILL'));
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', (code, signal) => { clearTimeout(timer); signal === 'SIGKILL' ? resolve() : reject(Error(`Unexpected child exit: ${code} ${signal}`)); });
    });
    await assert.rejects(fs.lstat(killedTarget), { code: 'ENOENT' });
    assert((await fs.readdir(temp)).some(name => name.startsWith('.publication-handoff-') && !beforeStage.has(name)), 'Killed capture must retain its private stage');
    assert.equal((await capture(killedTarget)).status, 'created');
    await assert.rejects(capture(path.join(temp, 'mutating'), { afterCapture: async () => fs.appendFile(path.join(dir, jobs), 'changed') }), /changed during capture/);
    await fs.writeFile(path.join(dir, jobs), savedCsv);
    const newer = path.join(root, '20261207-0727');
    const selected = await capture(path.join(temp, 'newer-appears'), { afterCapture: () => fs.mkdir(newer) });
    assert.equal(selected.packageId, id);
    const offlineSource = path.join(temp, 'source-temporarily-unavailable');
    const disconnected = await capture(path.join(temp, 'lease-released'), { afterLeaseRelease: () => fs.rename(path.join(temp, 'source'), offlineSource) });
    assert.equal(disconnected.packageId, id);
    assert.equal((await verifyHandoff(path.join(temp, 'lease-released'))).listingCount, 30);
    await fs.rename(offlineSource, path.join(temp, 'source'));
    await withLease(database, async () => assert.rejects(capture(path.join(temp, 'contended')), { code: 'EEXIST' }));
    await assert.rejects(capture(path.join(dir, 'unsafe')), /Protected package/);
    const link = path.join(temp, 'unsafe-link'); await fs.symlink(out, link); await assert.rejects(verifyHandoff(link), /Unsafe handoff link/);
    const latest = path.join(root, 'latest'); await fs.symlink(id, latest);
    await assert.rejects(captureHandoff({ packageDir: latest, outputDir: path.join(temp, 'latest-handoff') }), /explicitly selected dated/);
    const savedSource = path.join(temp, 'original-source.csv');
    await fs.rename(path.join(dir, jobs), savedSource); await fs.symlink(savedSource, path.join(dir, jobs));
    await assert.rejects(capture(path.join(temp, 'linked-source')), /symlink/);
    await fs.unlink(path.join(dir, jobs)); await fs.rename(savedSource, path.join(dir, jobs));
    await fs.writeFile(path.join(dir, jobs), savedCsv.toString().replace('Writer 0', 'Editor 0')); await pin();
    await assert.rejects(capture(out), /conflicts/);
    await fs.writeFile(path.join(dir, jobs), savedCsv); await pin();
    console.log('PASS: interruptions, retry, mutation, lock contention, unsafe paths and conflicting handoff');

    // Exercise the daily receipt at the actual capture boundary, including
    // the restart case where a completed destination must not be re-enrolled.
    const paths = require('../lib/daily/edition-paths');
    const { reference } = require('../lib/daily/website');
    const daily = path.join(temp, 'day'), delivery = path.join(daily, 'delivery');
    await fs.mkdir(daily, { mode: 0o700 });
    const current = { id, count: 30, upload: sha(savedCsv), generation: journal.id, database: journal.newHash,
      journal: sha(await fs.readFile(database + '.history-operation.json')), validation: sha(savedValidation) };
    await fs.writeFile(path.join(dir, paths.review), 'review');
    await fs.writeFile(path.join(dir, '03_top_matches_full.csv'), 'top');
    await fs.writeFile(path.join(dir, paths.summary), json({
      InputPath: path.join(dir, jobs), ReviewCsv: path.join(dir, paths.review),
      Applied: true, CheckedAt: '2026-12-06T12:19:00.000Z', TotalRows: 30, PrunedRows: 0,
      GoodRows: 30, KeptRows: 30, KeptAmbiguousFailureRows: 0,
      DailyPolicy: { output: 30, reviewSha256: sha('review'), topSha256: sha('top') },
    }));
    const source = path.join(temp, 'source');
    const auditPin = paths.datedAudit(source, current).pin;
    const hooks = { afterPublish: (target, digest) => paths.recordDelivery(daily, target, digest, current, auditPin) };
    assert.equal((await capture(delivery, hooks)).status, 'created');
    const receipt = paths.deliveryPin(daily);
    const dailyRef = await reference(source, current, delivery, receipt, auditPin);
    assert.equal((await capture(delivery, hooks)).status, 'already-exists');
    assert.deepEqual(await reference(source, current, delivery, receipt, auditPin), dailyRef);
    console.log('PASS: delivery captured once, original pin and dated audit verified on recovery');

    await fs.rename(path.join(temp, 'source'), path.join(temp, 'source-offline'));
    m = await verifyHandoff(out);
    assert.equal(m.packageId, id);
    assert.equal(sha(await fs.readFile(path.join(out, 'public/jobs.json'))), publicManifest.jobsJsonSha256);
    const detached = await promisify(execFile)(process.execPath, [path.join(out, 'private/publication-handoff-verify.js'), out],
      { cwd: temp, env: { PATH: process.env.PATH } });
    assert.equal(JSON.parse(detached.stdout).status, 'verified');
    console.log('PASS: verification and site data access without producer state');
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
if (process.argv[2] === '--interrupt-child') {
  captureHandoff({ packageDir: process.argv[3], outputDir: process.argv[4],
    hooks: { afterArtifact: async () => { process.send('staged'); await new Promise(() => {}); } } })
    .catch(error => { console.error(error); process.exitCode = 1; });
} else main().catch(error => { console.error(error); process.exitCode = 1; });
