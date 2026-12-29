const assert = require("assert/strict");
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { promisify } = require("util");
const exec = promisify(require("child_process").execFile);
const { fromRoot } = require("../lib/files");
const { readPackageTimestamp, parseRecordedTime } = require("../lib/package-time");
const { validateOutputs } = require("./validate-refresh-output");
const { boardCoverage } = require("../lib/board-coverage");
async function testPerformance(dir) {
  const lib = path.join(dir, "src/lib/run-performance.js");
  await fs.mkdir(path.dirname(lib), { recursive: true });
  for (const name of ["run-performance.js", "board-cooperative-pilot.js", "files.js"]) {
    await fs.copyFile(fromRoot("src/lib", name), path.join(path.dirname(lib), name));
  }
  const perf = require(lib);
  const id = require("crypto").randomUUID();
  const saved = { FEED_RUN_ID: process.env.FEED_RUN_ID, PJF_TIMINGS_OFF: process.env.PJF_TIMINGS_OFF };
  process.env.FEED_RUN_ID = id;
  delete process.env.PJF_TIMINGS_OFF;
  try {
    const start = perf.initialize("refresh", id);
    const failure = new Error("operation failed");
    assert.equal(perf.measure("outer", () => perf.measure("inner", () => 13)), 13);
    await assert.rejects(perf.measure("failed", async () => { throw failure; }), e => e === failure);
    perf.skipped("restore", "drive absent");
    assert.equal(perf.measure("optional counter", () => 9, {}, () => { throw Error(); }), 9);
    const report = perf.collect("refresh", id, start);
    assert.deepEqual(report.Stages.map(s => s.Status).sort(), ["complete", "complete", "complete", "failed", "skipped"]);
    assert.equal(perf.collect("refresh", id, undefined), undefined);
    await fs.writeFile(path.join(perf.currentDirectory(), "123.jsonl"), "incomplete");
    assert.equal(perf.collect("refresh", id, start).UnreadableRecords, 1);

    let time = 10;
    const clock = () => time;
    const a = perf.begin("catalog", {}, dir, clock);
    time = 12;
    const b = perf.begin("boards", {}, dir, clock);
    time = 20;
    b("complete");
    time = 24;
    a("complete");
    const stages = (await fs.readFile(path.join(dir, process.pid + ".jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    const parallel = perf.summarize(10, 24, stages);
    assert.equal(parallel.TotalElapsedMs, 14);
    assert.deepEqual(parallel.Stages.map(s => [s.OffsetMs, s.DurationMs]), [[0, 14], [2, 8]]);
    const overlaps = perf.summarize(10, 28, [{ ...stages[0], Name: "worker", StartMs: 10, EndMs: 24 },
      { ...stages[1], Name: "worker", StartMs: 18, EndMs: 28 }]);
    assert.equal(overlaps.StageSummary[0].ActiveMs, 18);
    const read = (identity, file) => ({ ...stages[0], Name: "canonical.read", Metrics: { File: file, FileIdentity: identity, BytesRead: 71 } });
    const artifacts = perf.summarize(10, 24, [read("first", "staged"), read("first", "installed"), read("second", "installed")]).CanonicalArtifacts;
    assert.deepEqual(artifacts.map(a => [a.Reads, a.BytesRead]), [[2, 142], [1, 71]]);

    await fs.rename(perf.currentDirectory(), path.join(dir, "unavailable"));
    assert.equal(await perf.measure("cannot save", async () => 31), 31);
    assert.throws(() => perf.measure("original error", () => { throw failure; }), e => e === failure);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// Both public rows say only "Remote". Detailed records establish the regions.
// One post stays in both regions and another moves from Canada to the US.
// Reusing only today's details would hide the change. Omitting yesterday's
// details would incorrectly classify both posts as additions.
async function testRemotePublication(root) {
  const { rowsToCsv } = require("../lib/csv");
  const { buildSubstackMarkdown } = require("../lib/all-remote-daily-report");
  const { buildSubstackFullReport } = require("../lib/substack-full-report");
  const currentSnapshot = "20260923-0709", previousSnapshot = "20260922-0709";
  const generatedAt = "2026-09-23T12:10:00Z", reportDate = "2026-09-23T12:09:00Z";
  const write = async (name, value) => {
    const file = path.join(root, "data/jobs", name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  await fs.cp(fromRoot("src/lib"), path.join(root, "src/lib"), { recursive: true });
  // Never copy either configuration directory wholesale from an operational checkout.
  const maps = require("../lib/work-arrangement").referenceFiles;
  const rules = ["src/config/company-display-names.json", "src/config/public-package-role-exclusions.json"];
  for (const file of [...maps, ...rules]) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(fromRoot(file), target);
  }
  for (const [folder, files] of [["data/config", maps], ["src/config", rules]]) {
    assert.deepEqual((await fs.readdir(path.join(root, folder))).sort(),
      files.map(file => path.basename(file)).sort());
  }
  const rows = ["Writer", "Editor"].map(Title => ({
    Title, Company: "Example", "Apply Link": "https://example.test/" + Title,
    "Work Arrangement": "Remote", Location: "Remote",
  }));
  const detailsFor = location => rows.map((row, i) => ({
    Title: row.Title, Company: row.Company, URL: row["Apply Link"], RemoteStatus: "Remote",
    Location: i === 0 ? "US / Canada" : location,
  }));
  const details = detailsFor("US"), previousDetails = detailsFor("Canada");
  for (const [id, source] of [[currentSnapshot, details], [previousSnapshot, previousDetails]]) {
    const dir = "gsheet-package/" + id + "/";
    await write(dir + "01_good_documentation_jobs.csv", rowsToCsv(Object.keys(rows[0]), rows));
    await write(dir + "03_top_matches_full.csv", rowsToCsv(Object.keys(source[0]), source));
  }
  const header = { CurrentSnapshot: currentSnapshot, PreviousSnapshot: previousSnapshot, GeneratedAt: generatedAt };
  await write("reports/us-remote-daily-report.json", header);
  await write("reports/international-remote-daily-report.json", header);
  await write("trends/latest/trend-manifest.json", header);
  await write("public/public-job-feed-latest-summary.json", { GeneratedAt: reportDate, TotalRows: 2 });
  await write("consumers/job-finder/latest.json", { source: { feedGeneratedAt: reportDate }, summary: { scannedRows: 2 } });
  await write("reports/all-remote-daily-report.md", `Generated: ${generatedAt}\nPackages: ${currentSnapshot} (current)\n`);
  const dates = { generatedAt, reportDate, currentSnapshot, previousSnapshot };
  await write("reports/substack-full-report.md", buildSubstackFullReport({
    ...dates, sourceGeneratedAt: reportDate, currentRows: details, previousRows: previousDetails,
  }));
  const markdown = buildSubstackMarkdown({ ...dates, currentRows: rows, previousRows: rows, details, previousDetails });
  assert.ok(markdown.includes("2 unique remote jobs · 2 U.S. remote · 1 international remote"));
  assert.ok(markdown.includes("1 unique remote jobs added since the previous package."));
  const check = async (text, label) => {
    await write("reports/substack-remote-jobs.md", text);
    const output = path.join(root, label + ".json");
    let exitCode = 0;
    try {
      await exec(process.execPath, [path.join(root, "src/scripts/validate-refresh-output.js"), "--publication", "--output", output]);
    } catch (error) {
      if (error.code !== 1) throw error;
      exitCode = error.code;
    }
    const result = JSON.parse(await fs.readFile(output, "utf8"));
    assert.equal(exitCode, result.Status === "FAIL" ? 1 : 0);
    return result;
  };
  const good = await check(markdown, "details");
  assert.deepEqual(good.Failures, []);
  assert.equal(good.Status, "PASS");
  const bad = await check(markdown.replace("1 unique remote jobs added", "2 unique remote jobs added"), "incorrect");
  assert.equal(bad.Status, "FAIL");
  assert.equal(bad.Failures.length, 1);
  assert.match(bad.Failures[0], /Remote Substack report statistics differ.*1 unique remote jobs added/);
}

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "report-test-"));
  try {
    await testPerformance(dir);
    for (const date of ["2026-09-23T12:09:47.814Z", "2026-01-23T13:09:47.814Z", "2026-11-01T06:30:00Z", "2026-11-01T07:30:00Z"]) {
      await fs.writeFile(path.join(dir, "README_GSHEET_PACKAGE.md"), `Generated: ${date}\n`);
      assert.equal((await readPackageTimestamp(dir)).toISOString(), new Date(date).toISOString());
    }
    await fs.rm(path.join(dir, "README_GSHEET_PACKAGE.md"));
    await fs.writeFile(path.join(dir, "00_start_here.csv"), "Report Run Date\n2026-09-23 12:09 UTC\n");
    assert.equal((await readPackageTimestamp(dir)).toISOString(), "2026-09-23T12:09:00.000Z");
    assert.equal(parseRecordedTime("20260923-0709"), null);
    await fs.rm(path.join(dir, "00_start_here.csv"));
    await assert.rejects(readPackageTimestamp(dir), /no recorded UTC timestamp/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "validation-cli-test-"));
  try {
    for (const folder of ["src/scripts", "src/lib", "data/jobs/reports", "data/jobs/gsheet-package/latest"]) {
      await fs.mkdir(path.join(root, folder), { recursive: true });
    }
    for (const file of ["src/scripts/validate-refresh-output.js", "src/lib/files.js", "src/lib/run-performance.js", "src/lib/csv.js", "src/lib/package-status.js", "src/lib/package-manifest.js", "src/lib/package-history-guard.js", "src/lib/batch-maintenance.js", "src/lib/job-history-access.js", "src/lib/package-time.js", "src/lib/refresh-output-paths.js"]) {
      await fs.copyFile(fromRoot(file), path.join(root, file));
    }
    const latest = path.join(root, "data/jobs/gsheet-package/latest");
    await fs.mkdir(path.join(root, "data/jobs/gsheet-package/20260923-0709"));
    await fs.writeFile(path.join(root, "data/jobs/gsheet-package/20260923-0709/01_good_documentation_jobs-url-failures.csv"), "Title\n");
    const manifest = path.join(latest, "gsheet-package-manifest.json");
    const reports = path.join(root, "data/jobs/reports");
    const output = path.join(reports, "refresh-output-validation.json");
    const validManifest = JSON.stringify([{ FileName: "01_good_documentation_jobs.csv", OutputPath: "/packages/20260923-0709/01_good_documentation_jobs.csv" }]);
    await fs.writeFile(path.join(latest, "README_GSHEET_PACKAGE.md"), "Generated: 2026-09-23T12:09:00Z\n");
    for (const scenario of ["missing manifest", "invalid manifest", "corrupt report", "missing reports"]) {
      await fs.writeFile(output, JSON.stringify({ Status: "PASS", GeneratedAt: "2000-01-01T00:00:00Z" }));
      await fs.writeFile(manifest, scenario === "invalid manifest" ? "[]" : validManifest);
      const report = path.join(reports, "us-remote-daily-report.json");
      await fs.rm(report, { force: true });
      if (scenario === "missing manifest") await fs.rm(manifest);
      if (scenario === "corrupt report") await fs.writeFile(report, "{invalid JSON");
      await assert.rejects(exec(process.execPath, [path.join(root, "src/scripts/validate-refresh-output.js")]), error => error.code === 1);
      const result = JSON.parse(await fs.readFile(output, "utf8"));
      assert.equal(result.Status, "FAIL", scenario);
      assert.ok(result.Failures.length > 0, scenario);
      assert.notEqual(result.GeneratedAt, "2000-01-01T00:00:00Z", scenario);
    }
    await fs.writeFile(manifest, validManifest);
    await testRemotePublication(root);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
  const catalog = [{ ATS: "workday", CatalogSlug: "one|wd1|jobs", FetchEligible: true }, { ATS: "workday", CatalogSlug: "two|wd1|jobs", FetchEligible: true }];
  const log = { ATS: "workday", CatalogSlug: "one|wd1|jobs", FetchedAt: "2026-09-23T12:00:00Z", Status: "success" };
  const result = boardCoverage(catalog, [log, log, { ...log, CatalogSlug: "outside" }, { ...log, FetchedAt: "2026-09-24T12:00:00Z", Status: "failed" }]);
  assert.equal(result.byAts[0].CoveragePercent, 50);
  assert.equal(result.byAts[0].AttemptedRows, 1);
  assert.equal(result.byAts[0].FailedRows, 1);
  assert.equal(result.remaining.length, 1);
  assert.throws(() => boardCoverage([catalog[0], catalog[0]], []), /duplicate/);
  const data = { packageRun: "20260923-0709", packageTime: "2026-09-23T12:09:00Z", feed: { GeneratedAt: "2026-09-23T12:00:00Z", TotalRows: 10 } };
  data.us = data.international = data.trends = { CurrentSnapshot: data.packageRun, GeneratedAt: "2026-09-23T12:10:00Z" };
  data.combined = `Generated: 2026-09-23 12:10:00 UTC\nPackages: ${data.packageRun} (current)`;
  data.consumer = { source: { feedGeneratedAt: data.feed.GeneratedAt }, summary: { scannedRows: 10 } };
  assert.deepEqual(validateOutputs(data), []);
  assert.ok(validateOutputs({ ...data, us: { ...data.us, CurrentSnapshot: "old" } }).some(x => x.includes("US report package")));
  assert.ok(validateOutputs({ ...data, consumer: { source: {}, summary: { scannedRows: 9 } } }).length >= 2);
  assert.ok(validateOutputs({ ...data, trends: { ...data.trends, GeneratedAt: "2026-09-22T12:00:00Z" } }).some(x => x.includes("predates")));
  const section = "## Added since previous package\n\n- [Writer](https://example.test/job)\n\n## Remote jobs";
  const checkAdded = markdown => validateOutputs({ ...data, publication: [{
    label: "Full", markdown, date: "September 23, 2026", statistics: [],
    addedLines: ["- [Writer](https://example.test/job)"],
  }] }).some(x => x.includes("added section"));
  assert.equal(checkAdded(section), false);
  assert.equal(checkAdded(section.replaceAll("\n", "\r\n")), false);
  for (const invalid of ["", section + "\n" + section, section.replace("/job", "/other"),
    section.replace("- [Writer]", "None.\n- [Writer]")]) assert.equal(checkAdded(invalid), true);
  const publication = { label: "Substack", date: "September 23, 2026", statistics: ["4 current jobs · 1 remote · 1 hybrid · 1 onsite · 1 unknown"],
    markdown: "Snapshot: September 23, 2026\nPackages: 20260923-0709 (current); 20260922-0709 (previous).\n4 current jobs · 1 remote · 1 hybrid · 1 onsite · 1 unknown\n" };
  const publicationData = { ...data, us: { ...data.us, PreviousSnapshot: "20260922-0709" }, publication: [publication] };
  assert.deepEqual(validateOutputs(publicationData), []);
  for (const [before, after] of [["4 current jobs", "5 current jobs"], ["4 current jobs", "14 current jobs"], [" · 1 unknown", ""], ["20260923-0709 (current)", "20260922-0709 (current)"], ["Snapshot: September 23", "Snapshot: September 24"]]) {
    assert.ok(validateOutputs({ ...publicationData, publication: [{ ...publication, markdown: publication.markdown.replace(before, after) }] }).length > 0);
  }
  assert.ok(validateOutputs({ ...publicationData, publication: [{ ...publication, markdown: publication.markdown + "New this week" }] }).some(x => x.includes("weekly")));
  console.log("Report identity, UTC timestamp, and board coverage fixtures passed.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
