const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { publishStatic } = require('../lib/static-publication');
const { parseCsvRecords, rowsToCsv } = require('../lib/csv');
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const id = '20261205-0510', jobsName = '01_good_documentation_jobs.csv';

async function main() {
  const source = process.env.PJF_STATIC_TEST_PACKAGE;
  const website = process.env.PJF_STATIC_WEBSITE_MODULE;
  assert(source, 'Set PJF_STATIC_TEST_PACKAGE to the accepted December 5 package');
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'static-publication-test-')));
  try {
    const start = performance.now();
    const one = path.join(temp, 'real-one'), two = path.join(temp, 'real-two');
    await publishStatic({ packageDir: source, outputDir: one });
    await publishStatic({ packageDir: source, outputDir: two });
    const jobsBytes = await fs.readFile(path.join(one, 'jobs.json'));
    const manifestBytes = await fs.readFile(path.join(one, 'manifest.json'));
    assert.deepEqual(jobsBytes, await fs.readFile(path.join(two, 'jobs.json')));
    assert.deepEqual(manifestBytes, await fs.readFile(path.join(two, 'manifest.json')));
    const jobs = JSON.parse(jobsBytes), manifest = JSON.parse(manifestBytes);
    const csvBytes = await fs.readFile(path.join(source, jobsName));
    const csv = parseCsvRecords(csvBytes.toString('utf8'));
    const values = [csv.headers, ...csv.rows.map(row => csv.headers.map(h => row[h]))];
    assert.deepEqual(jobs.values, values);
    assert.equal(csv.rows.length, 805);
    assert.equal(manifest.listingCount, 805);
    assert.equal(manifest.sourceCsvSha256, hash(csvBytes));
    assert.equal(manifest.jobsJsonSha256, hash(jobsBytes));
    const counts = {};
    for (const row of csv.rows) counts[row['Work Arrangement']] = (counts[row['Work Arrangement']] || 0) + 1;
    assert.deepEqual(manifest.workArrangementCounts, Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b, 'en'))));
    assert(csv.rows.some(row => row['Additional Apply Links'].includes(' | ')), 'Expected grouped links in fixture');
    if (website) {
      const consumer = await import(pathToFileURL(website).href);
      const normalized = consumer.normalize(jobs.values);
      assert.equal(normalized.length, csv.rows.length);
      normalized.forEach((item, index) => {
        const row = csv.rows[index];
        assert.equal(item.id, row['Apply Link'].trim());
        assert.equal(item.url, consumer.safeURL(row['Apply Link'].trim()));
        assert.equal(item.additional, row['Additional Apply Links'].trim());
        assert.equal(item.arrangement, row['Work Arrangement'].trim() || 'Unknown');
        assert.equal(item.role, row['Role Type'].trim() || 'Not classified');
      });
      console.log('Actual website data.mjs: 805 rows normalized');
    } else console.log('Website module not supplied; direct consumer check skipped');
    const realMs = performance.now() - start;
    const savedOne = await fs.readFile(path.join(one, 'jobs.json'));
    await assert.rejects(publishStatic({ packageDir: source, outputDir: one }), /already exists/);
    await assert.rejects(publishStatic({ packageDir: source, outputDir: path.join(source, 'forbidden') }), /Protected package/);
    await assert.rejects(publishStatic({ packageDir: source, outputDir: '/dev/null/output' }));
    assert.deepEqual(await fs.readFile(path.join(one, 'jobs.json')), savedOne);
    const dry = path.join(temp, 'dry');
    await publishStatic({ packageDir: source, outputDir: dry, dryRun: true });
    await assert.rejects(fs.lstat(dry), { code: 'ENOENT' });

    // Isolated fixture: a small test database and a self-consistent test journal.
    // It is never used as evidence that an actual package was accepted.
    const root = path.join(temp, 'fixture', 'data', 'jobs', 'gsheet-package');
    const dir = path.join(root, id), history = path.join(path.dirname(root), 'history');
    await fs.mkdir(dir, { recursive: true }); await fs.mkdir(history, { recursive: true });
    for (const name of await fs.readdir(source)) {
      if ((await fs.stat(path.join(source, name))).isFile()) await fs.copyFile(path.join(source, name), path.join(dir, name));
    }
    const database = path.join(history, 'jobs-history.duckdb');
    const { DuckDBInstance } = require('@duckdb/node-api');
    const instance = await DuckDBInstance.create(database);
    const connection = await instance.connect();
    await connection.run(`CREATE TABLE snapshots (snapshot_id VARCHAR, good_job_count INTEGER); INSERT INTO snapshots VALUES ('${id}', 805)`);
    connection.closeSync(); instance.closeSync();
    const originalManifest = await readJson(path.join(dir, 'gsheet-package-manifest.json'));
    for (const row of originalManifest) if (row.OutputPath) row.OutputPath = path.join(dir, row.FileName);
    await writeJson(path.join(dir, 'gsheet-package-manifest.json'), originalManifest);
    const journal = { state: 'accepted', id: 'fixture', database, newHash: hash(await fs.readFile(database)),
      sources: { root, ids: [id], files: {} }, companions: { validation: {} } };
    async function pin() {
      for (const name of [jobsName, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md'])
        journal.sources.files[id + '/' + name] = hash(await fs.readFile(path.join(dir, name)));
      const validation = { status: 'passed', generation: journal.id, database_sha256: journal.newHash,
        source_manifest_hash: hash(JSON.stringify(journal.sources)), errors: [] };
      const bytes = JSON.stringify(validation, null, 2) + '\n';
      journal.companions.validation.newHash = hash(bytes);
      await fs.writeFile(path.join(history, 'validation.json'), bytes);
      await writeJson(database + '.history-operation.json', journal);
    }
    const originalCsv = await fs.readFile(path.join(dir, jobsName));
    await pin();
    const fixtureOut = path.join(temp, 'fixture-result');
    await publishStatic({ packageDir: dir, outputDir: fixtureOut });
    const fixtureSaved = await fs.readFile(path.join(fixtureOut, 'jobs.json'));
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const readOnly = path.join(temp, 'read-only');
      await fs.mkdir(readOnly, { mode: 0o500 });
      try {
        await assert.rejects(publishStatic({ packageDir: dir, outputDir: path.join(readOnly, 'out') }), error => error.code === 'EACCES' || error.code === 'EPERM');
      } finally { await fs.chmod(readOnly, 0o700); }
    } else console.log('Read-only directory permission test skipped for this user');
    const summaryPath = path.join(dir, '01_good_documentation_jobs-url-check-summary.json');
    const savedSummary = await fs.readFile(summaryPath);
    await fs.unlink(summaryPath);
    const noSummary = path.join(temp, 'no-summary');
    await publishStatic({ packageDir: dir, outputDir: noSummary });
    assert.equal((await readJson(path.join(noSummary, 'manifest.json'))).urlCheck, null);
    await fs.writeFile(summaryPath, savedSummary);
    await assert.rejects(publishStatic({ packageDir: path.join(root, '20990101-0000'), outputDir: path.join(temp, 'missing') }));
    async function invalid(label, change, pattern) {
      await fs.writeFile(path.join(dir, jobsName), originalCsv);
      await change(); await pin();
      const target = path.join(temp, 'invalid-' + label);
      await assert.rejects(publishStatic({ packageDir: dir, outputDir: target }), pattern);
      await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
      assert.deepEqual(await fs.readFile(path.join(fixtureOut, 'jobs.json')), fixtureSaved);
    }
    await invalid('url', async () => {
      const parsed = parseCsvRecords(originalCsv.toString()); parsed.rows[0]['Apply Link'] = 'javascript:alert(1)';
      await fs.writeFile(path.join(dir, jobsName), rowsToCsv(parsed.headers, parsed.rows));
    });
    await invalid('width', async () => {
      const lines = originalCsv.toString().split('\n'); lines[1] += ',extra';
      await fs.writeFile(path.join(dir, jobsName), lines.join('\n'));
    }, /CSV row width/);
    await invalid('empty', async () => fs.writeFile(path.join(dir, jobsName), ''));
    await invalid('count', async () => {
      const p = parseCsvRecords(originalCsv.toString()); p.rows.pop();
      await fs.writeFile(path.join(dir, jobsName), rowsToCsv(p.headers, p.rows));
    });
    await invalid('header', async () => {
      const p = parseCsvRecords(originalCsv.toString()); p.headers[0] = 'Wrong';
      await fs.writeFile(path.join(dir, jobsName), rowsToCsv(p.headers, p.rows));
    });
    await invalid('quotes', async () => fs.writeFile(path.join(dir, jobsName), originalCsv.toString() + '"unfinished'));
    await fs.writeFile(path.join(dir, jobsName), originalCsv); await pin();
    journal.state = 'pending'; await writeJson(database + '.history-operation.json', journal);
    await assert.rejects(publishStatic({ packageDir: dir, outputDir: path.join(temp, 'unaccepted') }), /not in the accepted/);
    journal.state = 'accepted'; await pin();
    await fs.appendFile(path.join(dir, jobsName), 'tamper');
    await assert.rejects(publishStatic({ packageDir: dir, outputDir: path.join(temp, 'tampered') }), /hash mismatch/);
    await fs.writeFile(path.join(dir, jobsName), originalCsv); await pin();
    const altered = await readJson(path.join(dir, 'gsheet-package-manifest.json'));
    altered.find(row => row.FileName === jobsName).OutputPath = path.join(root, '20990101-0000', jobsName);
    await writeJson(path.join(dir, 'gsheet-package-manifest.json'), altered);
    await pin();
    await assert.rejects(publishStatic({ packageDir: dir, outputDir: path.join(temp, 'identity') }), /identity/i);
    await writeJson(path.join(dir, 'gsheet-package-manifest.json'), originalManifest); await pin();
    const race = path.join(temp, 'race');
    const results = await Promise.allSettled([publishStatic({ packageDir: dir, outputDir: race }), publishStatic({ packageDir: dir, outputDir: race })]);
    assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(results.filter(x => x.status === 'rejected').length, 1);
    console.log(JSON.stringify({ rows: csv.rows.length, workArrangementCounts: counts, firstTwoRealRunsMs: Math.round(realMs),
      csvSha256: hash(csvBytes), jobsSha256: hash(jobsBytes), manifestSha256: hash(manifestBytes), status: 'PASS' }, null, 2));
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
