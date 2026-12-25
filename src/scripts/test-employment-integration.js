// Derived integration fixtures from the saved review. All writes use a new temporary project.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const { DuckDBInstance } = require("@duckdb/node-api");
const { sampleRows } = require("./test-employment-type");
const { EMPLOYMENT_FIELDS, displayEmploymentType, ensureEmploymentType } = require("../lib/employment-type");
const { buildJobExportArtifacts, publicFeedHeaders } = require("../lib/job-export");
const { rowsToCsv, parseCsvRecords } = require("../lib/csv");
const { writeLargeJsonArrayFile, fromRoot } = require("../lib/files");
const { preview } = require("./preview-employment-type");
const { runHistory, query } = require("../lib/jobs-history");
const runtime = require("../lib/job-history-runtime");
const { scoreWriterFit } = require("../lib/writer-fit-score");
const refreshLock = require("../lib/feed-refresh-lock");

async function checkStagedPromotion(project, cli, out, publicCsv, prunedSchema, prunedCoverage) {
  const root = path.join(project, "data/jobs/gsheet-package");
  const latest = path.join(root, "latest");
  const upload = "01_good_documentation_jobs.csv";
  const schema = "public-schema.json";
  const coverage = "employment-type-coverage.json";
  const removedUrl = publicCsv.rows[0]["Apply Link"];
  const read = (dir, name) => fs.readFile(path.join(dir, name), "utf8");
  const priorCsv = rowsToCsv(publicCsv.headers, publicCsv.rows);
  await fs.mkdir(latest, { recursive: true });
  await fs.writeFile(path.join(latest, upload), priorCsv);
  const priorMetadata = JSON.stringify({ previous: true });
  await fs.writeFile(path.join(latest, schema), priorMetadata);

  // Run the registered validator and pruner with saved URL results and a
  // smaller row minimum for this fixture. Skip the unrelated coverage report.
  const bin = path.join(project, "fixture-bin");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "npm"), [
    "#!/bin/bash",
    'case "$2" in',
    '  jobs:crawl-coverage|jobs:check-local-files) exit 0 ;;',
    '  jobs:test-gsheet-package) shift 3; exec "$FIXTURE_NODE" src/scripts/test-gsheet-package.js "$@" --min-rows 1 ;;',
    '  jobs:gsheet-check-urls) shift 3; exec "$FIXTURE_NODE" src/scripts/check-gsheet-url-health.js "$@" ;;',
    '  *) exit 2 ;;',
    "esac", "",
  ].join("\n"), { mode: 0o755 });

  const token = await refreshLock.acquire(project);
  const runId = randomUUID();
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    FEED_RUN_ID: runId,
    FEED_REFRESH_TOKEN: token,
    FIXTURE_NODE: process.execPath,
    FIXTURE_CLOSED_URL: removedUrl,
    FIXTURE_RATE_LIMIT: publicCsv.rows[1]["Apply Link"],
  };
  try {
    await cli("build-public-release.js", ["--profile", "daily"], env);
    await cli("build-gsheet-package.js", ["--profile", "daily", "--stage-for-refresh"], env);
    const stage = path.join(root, `.candidate-${runId}`);
    const { id } = JSON.parse(await read(stage, "candidate.json"));
    const candidate = path.join(stage, id);
    const promoted = path.join(root, id);
    assert.deepEqual(new Set(parseCsvRecords(await read(candidate, upload)).rows.map(row => row["Apply Link"])),
      new Set(publicCsv.rows.map(row => row["Apply Link"])));
    assert.equal(await read(latest, upload), priorCsv);
    assert.equal(await read(latest, schema), priorMetadata);
    await assert.rejects(fs.stat(promoted), { code: "ENOENT" });

    const cleanup = await cli("build-gsheet-package.js", ["--clean-and-promote", "--stage-for-refresh"], env);
    const report = JSON.parse(await read(promoted, "01_good_documentation_jobs-url-check-summary.json"));
    const passed = publicCsv.rows.length - 2;
    assert.deepEqual(report.OutcomeCounts, {
      passed, confirmedInvalid: 1, rateLimited: 1, policyRejected: 0, otherInconclusive: 0, unchecked: 0,
    });
    assert.equal(report.GoodRows, passed);
    assert.equal(report.KeptRows, passed + 1);
    assert.equal(report.PrunedRows, 1);
    const failures = parseCsvRecords(await read(promoted, "01_good_documentation_jobs-url-failures.csv")).rows;
    assert.equal(failures.length, 2);
    assert.equal(failures.find(row => row.UrlCheckOutcome === "rateLimited").UrlCheckOk, "No");
    const summaryMd = await read(promoted, "01_good_documentation_jobs-url-check-summary.md");
    const { outcomeLines } = require("../lib/url-check-outcomes");
    await cli("build-status-dashboard.js", ["--sync-package"], env);
    const dashboard = await read(promoted, "PROJECT_STATUS_DASHBOARD.md");
    assert.equal(await read(latest, "PROJECT_STATUS_DASHBOARD.md"), dashboard);
    for (const line of outcomeLines(report.OutcomeCounts)) {
      for (const view of [cleanup.stdout, dashboard, summaryMd]) assert.ok(view.includes(line), line);
    }
    assert.equal(report.InputPath, await fs.realpath(path.join(promoted, upload)));
    for (const name of [upload, schema, coverage, "EMPLOYMENT_TYPE_IMPORT.md"]) {
      assert.equal(await read(latest, name), await read(promoted, name));
    }
    const retained = parseCsvRecords(await read(latest, upload));
    const labelsByUrl = (rows) => Object.fromEntries(rows.map(row => [row["Apply Link"], row["Employment Type"]]));
    assert.deepEqual(retained.headers, publicCsv.headers);
    assert.equal(retained.rows.length, prunedSchema.rowCount);
    assert.deepEqual(labelsByUrl(retained.rows), labelsByUrl(parseCsvRecords(await read(out, upload)).rows));
    assert.deepEqual(JSON.parse(await read(latest, schema)), { ...prunedSchema, formulaFileName: "" });
    assert.deepEqual(JSON.parse(await read(latest, coverage)), prunedCoverage);
    await assert.rejects(fs.stat(stage), { code: "ENOENT" });
  } finally {
    await refreshLock.release(project, token);
  }
}

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "pjf-employment-integration-"));
  const project = path.join(temp, "project");
  const json = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n"); };
  try {
    await fs.mkdir(project);
    await fs.cp(fromRoot("src"), path.join(project, "src"), { recursive: true });
    await fs.symlink(fromRoot("node_modules"), path.join(project, "node_modules"));
    await fs.copyFile(fromRoot("package.json"), path.join(project, "package.json"));
    await fs.mkdir(path.join(project, "data/config"), { recursive: true });
    await fs.copyFile(fromRoot("data/config/job-titles.md"), path.join(project, "data/config/job-titles.md"));
    for (const file of require("../lib/work-arrangement").referenceFiles) {
      await fs.copyFile(fromRoot(file), path.join(project, file));
    }
    await fs.cp(fromRoot("test"), path.join(project, "test"), { recursive: true });
    const guard = path.join(temp, "no-network.cjs");
    await fs.writeFile(guard, [
      'require(require("node:path").join(process.cwd(), "src/lib/outbound-http")).request = async () => { throw new Error("Network is disabled in the employment integration test"); };',
      'if (process.argv.includes("--clean-and-promote") || process.argv[1]?.endsWith("/check-gsheet-url-health.js")) {',
      '  const health = require(require("node:path").join(process.cwd(), "src/lib/job-url-health.js"));',
      '  health.checkJobUrl = async (url) => {',
      '    if (url === process.env.FIXTURE_RATE_LIMIT) return { status: "Rate Limited", ok: false, httpStatus: 429, finalUrl: url };',
      '    const closed = url === process.env.FIXTURE_CLOSED_URL;',
      '    return { ok: !closed, status: closed ? "Bad" : "Good", issue: closed ? "HTTP 404" : "", finalUrl: url };',
      '  };',
      '}',
    ].join("\n"));
    const cli = async (script, args = [], env = {}) => {
      try { return await run(process.execPath, [path.join(project, "src/scripts", script), ...args], { cwd: project, env: { ...process.env, FEED_REFRESH_TOKEN: "", FEED_RUN_ID: "", ...env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --require=${guard}` }, maxBuffer: 8 * 1024 * 1024 }); }
      catch (error) { throw new Error(`${script}: ${error.stdout || ""}\n${error.stderr || error.message}`); }
    };
    const batchRows = sampleRows.map((row, i) => ({ ...row, CatalogSlug: `review-${i + 1}` }));
    const exportRows = buildJobExportArtifacts(batchRows, [], [], "2026-10-24T12:00:00Z").publicFeedRows;
    for (const row of batchRows) {
      const before = { ...row }; for (const field of EMPLOYMENT_FIELDS) delete before[field];
      assert.deepEqual(scoreWriterFit(row), scoreWriterFit(before), "Employment fields must not change scoring");
    }
    for (const ats of new Set(exportRows.map(row => row.ATS))) {
      const rows = exportRows.filter(row => row.ATS === ats);
      const folder = path.join(project, "data/jobs/batches", ats);
      await json(path.join(folder, "public-job-feed-batch.json"), rows);
      await json(path.join(folder, "jobs-batch-fetch-log.json"), rows.map(row => ({ ATS: ats, CatalogSlug: row.CatalogSlug, Status: "success", FetchedAt: row.FetchedAt })));
      await json(path.join(folder, "jobs-batch-summary.json"), { ATS: ats });
    }
    await cli("build-public-release.js", ["--profile", "daily"]);
    const mergedPath = path.join(project, "data/jobs/public/public-job-feed-latest.json");
    const merged = JSON.parse(await fs.readFile(mergedPath));
    assert.equal(merged.length, 18);
    for (const row of exportRows) {
      const after = merged.find(r => r.URL === row.URL);
      assert.ok(after);
      for (const key of publicFeedHeaders.filter(k => !["PossibleDuplicate", "DuplicateReason", "DuplicateGroupKey"].includes(k))) assert.deepEqual(after[key], row[key], `Merge changed ${key}: ${row.URL}`);
    }
    const topPath = path.join(project, "data/jobs/public/public-job-feed-deduped-top.json");
    const top = JSON.parse(await fs.readFile(topPath));
    assert.ok(top.length > 0);
    for (const row of top) assert.deepEqual(row.EmploymentTypeEvidence, merged.find(r => r.URL === row.URL).EmploymentTypeEvidence);
    const topCsv = parseCsvRecords(await fs.readFile(topPath.replace(/json$/, "csv"), "utf8"));
    for (const row of topCsv.rows) assert.deepEqual(JSON.parse(row.EmploymentTypeEvidence), top.find(r => r.URL === row.URL).EmploymentTypeEvidence);
    // Exercise the system temp alias even when the runner supplies its physical path.
    const previewParent = process.platform === "darwin" ? temp.replace(/^\/private\/(var|tmp)\//, "/$1/") : temp;
    const out = path.join(previewParent, "20261024-1200");
    await preview(topPath, out, "2026-10-24T12:00:00Z");
    const upload = path.join(out, "01_good_documentation_jobs.csv");
    const manifest = JSON.parse(await fs.readFile(path.join(out, "gsheet-package-manifest.json")));
    assert.equal(manifest.find(row => row.FileName === path.basename(upload)).OutputPath, await fs.realpath(upload));
    const publicCsv = parseCsvRecords(await fs.readFile(upload, "utf8"));
    assert.equal(publicCsv.headers.length, 16); assert.equal(publicCsv.headers[15], "Employment Type");
    assert.ok(!publicCsv.headers.some(h => h.includes("Evidence")));
    const formulaCsv = parseCsvRecords(await fs.readFile(path.join(out, "good_documentation_jobs_formula.csv"), "utf8"));
    assert.deepEqual(formulaCsv.rows.map(r => r["Employment Type"]), publicCsv.rows.map(r => r["Employment Type"]));
    await cli("test-gsheet-package.js", ["--package-dir", out, "--min-rows", "1", "--report-dir", path.join(temp, "reports")]);
    // New schema must reject a missing employment column. Old packages remain valid.
    const savedPublic = await fs.readFile(path.join(out, "01_good_documentation_jobs.csv"));
    await fs.writeFile(path.join(out, "01_good_documentation_jobs.csv"), rowsToCsv(publicCsv.headers.slice(0, -1), publicCsv.rows));
    await assert.rejects(cli("test-gsheet-package.js", ["--package-dir", out, "--min-rows", "1", "--report-dir", path.join(temp, "reports")]), /headers do not match|invalid Employment Type/);
    await fs.writeFile(path.join(out, "01_good_documentation_jobs.csv"), savedPublic);
    const historyRoot = path.join(temp, "snapshots");
    const oldDir = path.join(historyRoot, "20261023-1200"), newDir = path.join(historyRoot, "20261024-1200");
    await fs.mkdir(oldDir, { recursive: true }); await fs.mkdir(newDir);
    const oldHeaders = publicFeedHeaders.filter(k => ![...EMPLOYMENT_FIELDS, "LocationCountrySignal", "LocationMetadata"].includes(k));
    await fs.writeFile(path.join(oldDir, "03_top_matches_full.csv"), rowsToCsv(oldHeaders, exportRows));
    await fs.writeFile(path.join(oldDir, "01_good_documentation_jobs.csv"), rowsToCsv(publicCsv.headers.slice(0, -1), publicCsv.rows));
    await json(path.join(oldDir, "gsheet-package-manifest.json"), [{ FileName: "01_good_documentation_jobs.csv", OutputPath: path.join(oldDir, "01_good_documentation_jobs.csv") }]);
    await cli("test-gsheet-package.js", ["--package-dir", oldDir, "--min-rows", "1", "--report-dir", path.join(temp, "old-reports")]);
    await fs.writeFile(path.join(newDir, "03_top_matches_full.csv"), rowsToCsv(publicFeedHeaders, exportRows));
    await fs.writeFile(path.join(newDir, "01_good_documentation_jobs.csv"), savedPublic);
    for (const [kind, build] of [["legacy", runHistory], ["v2", runtime.runHistory]]) {
      const database = path.join(temp, `${kind}/history.duckdb`);
      await fs.mkdir(path.dirname(database));
      const options = { root: historyRoot, database, ...(kind === "v2" ? { format: "v2" } : {}) };
      await build("build", options);
      const audit = await build("audit", options); assert.equal(audit.errors.length, 0);
      const instance = await DuckDBInstance.create(database, { access_mode: "READ_ONLY" }), connection = await instance.connect();
      try {
        const historyRows = await query(connection, "SELECT snapshot_id, employment_type_evidence, location_metadata FROM posting_observations ORDER BY snapshot_id");
        assert.equal(historyRows.length, 36);
        assert.ok(historyRows.filter(r => r.snapshot_id === "20261023-1200").every(r => r.employment_type_evidence === null));
        const newRows = historyRows.filter(r => r.snapshot_id === "20261024-1200");
        assert.equal(newRows.length, 18); assert.ok(newRows.every(r => Array.isArray(JSON.parse(r.employment_type_evidence))));
        assert.ok(historyRows.filter(r => r.snapshot_id === "20261023-1200").every(r => r.location_metadata === null));
        assert.ok(newRows.every(r => JSON.parse(r.location_metadata).version === 2));
      } finally { connection.closeSync(); instance.closeSync(); }
      if (kind === "v2") {
        const previous = await DuckDBInstance.create(database), writer = await previous.connect();
        try {
          await writer.run("UPDATE historical_content_metrics SET definition_hash = repeat('a', 64)");
        } finally { writer.closeSync(); previous.closeSync(); }
        assert.equal((await build("audit", options)).stale_metric_definition, true);
        assert.equal((await build("update", options)).imported, 0);
        assert.equal((await build("audit", options)).stale_metric_definition, undefined);
      }
    }
    // Apply the existing prune function to a saved synthetic result. No URL is requested.
    const { applyPrune } = require("./check-gsheet-url-health");
    const pruneResult = await applyPrune(path.join(out, "01_good_documentation_jobs.csv"), publicCsv.headers,
      publicCsv.rows.map((row, index) => ({ ...row, UrlCheckOk: index ? "Yes" : "No", UrlCheckStatus: index ? "Good" : "Bad", UrlCheckIssue: index ? "" : "HTTP 404" })),
      { backupCsv: path.join(out, "before-prune.csv") }, { applySafe: true });
    assert.deepEqual(await fs.readFile(path.join(out, "before-prune.csv")), savedPublic);
    assert.equal(pruneResult.prunedRows, 1); assert.equal(pruneResult.updatedEmploymentMetadata, true);
    const prunedSchema = JSON.parse(await fs.readFile(path.join(out, "public-schema.json")));
    assert.equal(prunedSchema.rowCount, publicCsv.rows.length - 1);
    const prunedCoverage = JSON.parse(await fs.readFile(path.join(out, "employment-type-coverage.json")));
    assert.equal(prunedCoverage.public.denominator, publicCsv.rows.length - 1);
    assert.equal(prunedCoverage.detailed.denominator, top.length);
    assert.ok((await fs.readFile(path.join(out, "EMPLOYMENT_TYPE_IMPORT.md"), "utf8")).includes(prunedSchema.tableRange));
    const prunedFormula = parseCsvRecords(await fs.readFile(path.join(out, "good_documentation_jobs_formula.csv"), "utf8"));
    assert.equal(prunedFormula.rows.length, publicCsv.rows.length - 1);
    await cli("test-gsheet-package.js", ["--package-dir", out, "--min-rows", "1", "--report-dir", path.join(temp, "pruned-reports")]);
    await checkStagedPromotion(project, cli, out, publicCsv, prunedSchema, prunedCoverage);
    // Streaming selection and CSV evidence must agree with the normal daily path.
    const streamingInput = path.join(temp, "streaming.json");
    const contract = exportRows.find(r => r.EmploymentTerms.includes("Contract"));
    const permanent = exportRows.find(r => r.EmploymentTerms.includes("Permanent"));
    const streamRows = [
      { ...contract, DuplicateGroupKey: "bridge", WriterFitTier: "A" },
      { ...permanent, URL: contract.URL, CanonicalURLKey: contract.CanonicalURLKey, RawJobId: contract.RawJobId, ATS: contract.ATS, Company: contract.Company, CompanyKey: contract.CompanyKey, DuplicateGroupKey: "bridge", WriterFitTier: "A" },
      { ...permanent, DuplicateGroupKey: "bridge", WriterFitTier: "A" },
    ];
    await writeLargeJsonArrayFile(streamingInput, streamRows);
    const staging = path.join(temp, "streaming");
    await cli("export-public-slices-streaming-dry-run.js", ["--input", streamingInput, "--staging-root", staging, "--profile", "daily"]);
    const runDir = path.join(staging, (await fs.readdir(staging))[0]);
    const { ExportRunReader } = require("../adapters/storage/export-run-reader");
    const reader = new ExportRunReader(runDir);
    try {
      const selected = [...reader.iterateSelectedSlice("deduped-top")];
      assert.equal(selected.length, 2);
      assert.ok(selected.some(r => displayEmploymentType(r) === "Needs review"));
    } finally { reader.close(); }
    await cli("test-scoring.js");
    console.log(`PASS: actual merge, daily slices, ${top.length} shortlist records, public/formula CSV, new-schema rejection, old package loading, legacy and v2 history, URL pruning with formula preservation, staged promotion with matching employment data and metadata, streaming conflict protection, scoring regression. All writes used temporary paths. Collection was disabled.`);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
