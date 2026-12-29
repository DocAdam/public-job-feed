const assert = require("assert/strict");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn, execFile } = require("child_process");
const { promisify } = require("util");
const { fromRoot, writeJsonFile, readJsonFile } = require("../lib/files");
const { acquireLock } = require("./refresh-job-index");
const { withBatchMaintenance, LOCK_NAME, assertHistoryIdle } = require("../lib/batch-maintenance");
const { countAttempts, sumAttempts, terminalResult } = require("../lib/index-run-status");
const exec = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const { createHash } = require("node:crypto");
const { gzipSync, gunzipSync } = require("node:zlib");
const { parseCsvRecords } = require("../lib/csv");

// Fix one observation time for both providers and all restarts in this run.
// An absolute fixture date eventually makes successful boards due again.
const fetchTime = new Date().toISOString();
const priorMonth = new Date(fetchTime);
priorMonth.setUTCDate(1);
priorMonth.setUTCMonth(priorMonth.getUTCMonth() - 1);
const priorTime = priorMonth.toISOString();
const ledgerPath = time => "history/fetch-events/" + time.slice(0, 7) + ".jsonl.gz";
const month = ledgerPath(fetchTime);
const previous = ledgerPath(priorTime);
const indexFiles = ["batch-index.csv", "batch-index.json", "board-latest-fetch.json", month];
const reports = ["board-freshness-report.json", "board-freshness-report.md", "board-freshness-by-ats.csv",
  "ats-anomaly-alert.json", "ats-anomaly-alert.md"];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const missing = file => assert.rejects(fs.lstat(file), { code: "ENOENT" });

async function identity(file) {
  const stat = await fs.lstat(file, { bigint: true });
  assert.ok(stat.isFile() && stat.nlink === 1n, "unsafe " + file);
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join("/");
}

async function output(directory, name, prior) {
  const file = path.join(directory, name);
  assert.equal(await fs.realpath(file), file, "alias " + name);
  const current = await identity(file);
  assert.notEqual(current, prior, "stale " + name);
  const bytes = await fs.readFile(file);
  assert.ok(bytes.length, "empty " + name);
  assert.equal(await identity(file), current, "changed " + name);
  return bytes;
}

async function prepareEvidence(root) {
  const jobs = path.join(root, "data/jobs");
  const index = path.join(jobs, "index");
  const old = { EventId: ["prior", "ashby|fixture", priorTime, "success"].join("|"), SourceBatch: "prior",
    BoardKey: "ashby|fixture", ATS: "ashby", CatalogSlug: "fixture", FetchedAt: priorTime,
    Status: "success", JobCount: 1, HttpStatus: "", ErrorClass: "" };
  const bytes = gzipSync(JSON.stringify(old) + "\n");
  await fs.mkdir(path.dirname(path.join(index, previous)), { recursive: true });
  await fs.writeFile(path.join(index, previous), bytes, { flag: "wx" });
  // Exercise replacement of an existing output as well as creation from absence.
  await fs.writeFile(path.join(index, indexFiles[0]), "old index\n", { flag: "wx" });
  for (const name of indexFiles.slice(1)) await missing(path.join(index, name));
  for (const name of reports) await missing(path.join(jobs, "reports", name));
  return { bytes, csv: await identity(path.join(index, indexFiles[0])) };
}

async function verifyIndex(index, run, prior) {
  const [csv, json, latest, archive] = await Promise.all(indexFiles.map(name =>
    output(index, name, name === "batch-index.csv" ? prior.csv : undefined)));
  assert.deepEqual(await output(index, previous), prior.bytes, previous);
  assert.deepEqual((await fs.readdir(path.dirname(path.join(index, month)))).sort(),
    [path.basename(previous), path.basename(month)], "unexpected ledger month");
  const batches = JSON.parse(json);
  const parsed = parseCsvRecords(csv.toString());
  assert.equal(batches.length, 2, "batch-index.json");
  assert.deepEqual(parsed.rows, batches.map(({ SourceSHA256, ...row }) =>
    Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value)]))), "batch-index.csv");
  const state = JSON.parse(latest);
  assert.deepEqual([state.SourceBatchCount, state.BoardCount, state.Boards.length], [2, 2, 2], "board-latest-fetch.json");
  const events = gunzipSync(archive).toString().trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(events.length, 2, month);
  assert.equal(run.Cycles.length, 1);
  assert.equal(run.Cycles[0].Batches.length, 2);
  for (const ATS of ["ashby", "lever"]) {
    const expected = run.Cycles[0].Batches.find(row => row.ATS === ATS);
    assert.ok(expected && expected.Boards === 1);
    const batch = expected.BatchName;
    assert.equal(path.basename(batch), batch);
    const folder = path.join(run.ProjectRoot, "data/jobs/batches", batch);
    const row = batches.find(item => item.ATS === ATS);
    assert.ok(row, "batch-index.json " + ATS);
    assert.deepEqual([row.BatchName, row.BatchFolder, row.IndexStatus], [batch, folder, "OK"], "batch-index.json");
    assert.deepEqual([row.BoardsSelected, row.BoardsAttempted, row.BoardsSucceeded, row.JobsFetched, row.PublicFeedRows,
      row.BoardsFailed, row.BoardsPartial, row.BoardsEmpty], [1, 1, 1, 1, 1, 0, 0, 0], "batch-index.json counts");
    for (const source of ["jobs-batch-summary.json", "jobs-batch-fetch-log.json", "public-job-feed-batch.json"]) {
      assert.equal(row.SourceSHA256[source], sha(await output(folder, source)), "batch-index.json " + source);
    }
    const key = ATS + "|fixture";
    const board = { BoardKey: key, ATS, CatalogSlug: "fixture", Status: "success", FetchedAt: fetchTime,
      SourceBatch: batch, JobCount: 1 };
    assert.deepEqual(state.Boards.find(item => item.ATS === ATS), board, "board-latest-fetch.json " + ATS);
    assert.deepEqual(events.find(item => item.ATS === ATS), {
      ...board, EventId: [batch, key, fetchTime, "success"].join("|"), HttpStatus: "", ErrorClass: "",
    }, month + " " + ATS);
  }
  return { csv, json, latest, archive };
}

async function rejectDamagedOutputs(base, index, run, prior, good) {
  const same = await identity(path.join(index, "batch-index.csv"));
  await assert.rejects(output(index, "batch-index.csv", same), /stale batch-index.csv/);
  const copy = path.join(base, "damaged");
  await fs.cp(index, copy, { recursive: true });
  const check = () => verifyIndex(copy, run, prior);
  const latest = path.join(copy, "board-latest-fetch.json");
  const ledger = path.join(copy, month);
  await fs.rename(latest, latest + ".saved");
  await assert.rejects(check(), error => error.code === "ENOENT" && error.path === latest);
  await fs.writeFile(latest, JSON.stringify({ ...JSON.parse(good.latest), BoardCount: 1 }));
  await assert.rejects(check(), /board-latest-fetch.json/);
  await fs.writeFile(latest, good.latest);
  const rows = gunzipSync(good.archive).toString().trimEnd().split("\n");
  const wrong = JSON.stringify({ ...JSON.parse(rows[0]), Status: "failed" });
  for (const invalid of [[rows[0]], [rows[0], rows[0]], [...rows, wrong], [wrong, rows[1]]]) {
    await fs.writeFile(ledger, gzipSync(invalid.join("\n") + "\n"));
    await assert.rejects(check(), error => error.code === "ERR_ASSERTION" && error.message.includes(month));
  }
  await fs.writeFile(ledger, good.archive);
  const protectedFile = path.join(base, "outside-index");
  await fs.writeFile(protectedFile, good.latest, { flag: "wx" });
  for (const [link, expected] of [[fs.link, /unsafe .*board-latest-fetch/], [fs.symlink, /alias board-latest-fetch/]]) {
    await fs.unlink(latest);
    await link(protectedFile, latest);
    await assert.rejects(check(), expected);
    assert.deepEqual(await fs.readFile(protectedFile), good.latest);
  }
  await fs.unlink(latest);
  await fs.rename(latest + ".saved", latest);
  await check();
}

async function verifyReports(directory) {
  const [fresh, text, csv, anomaly, alert] = await Promise.all(reports.map(name => output(directory, name)));
  const snapshot = JSON.parse(fresh);
  assert.equal(snapshot.ConsistencyStatus, "PASS", reports[0]);
  assert.deepEqual(snapshot.ConsistencyIssues, [], reports[0]);
  const columns = row => [row.ATS, row.AttemptedBoards, row.ActiveBoards, row.SuccessfulSnapshots7Days,
    row.FailedBoards, row.EmptyBoards, row.DueBoards];
  const summary = [["all", 2, 2, 2, 0, 0, 0], ["ashby", 1, 1, 1, 0, 0, 0], ["lever", 1, 1, 1, 0, 0, 0]];
  assert.deepEqual([snapshot.Overall, ...snapshot.ByATS].map(columns), summary, reports[0]);
  assert.deepEqual(parseCsvRecords(csv.toString()).rows.map(columns), summary.map(row => row.map(String)), reports[2]);
  const lines = text.toString().split("\n");
  for (const line of ["Generated: " + snapshot.GeneratedAt, "- Attempted at least once: 2 (100%)",
    "- Successful snapshots in the last 7 days: 2 (100%)", "- Current failed boards: 0 (0%)"]) {
    assert.ok(lines.includes(line), reports[1]);
  }
  const alerts = JSON.parse(anomaly);
  assert.deepEqual(alerts.ByATS.map(row => row.ATS), ["ashby", "lever"], reports[3]);
  assert.equal(alerts.Status, "OK", reports[3]);
  assert.equal(alerts.AbsoluteStatus, "INSUFFICIENT_DATA", reports[3]);
  for (const row of alerts.ByATS) {
    assert.deepEqual([row.Status, row.AbsoluteHealth.Attempts, row.AbsoluteHealth.FailureCount],
      ["INSUFFICIENT_DATA", 1, 0], reports[3]);
  }
  assert.equal(alerts.AlertCount, 0, reports[3]);
  assert.deepEqual(alerts.Alerts, [], reports[3]);
  const alertLines = alert.toString().split("\n");
  assert.ok(alertLines.includes("Generated: " + alerts.GeneratedAt) &&
    alertLines.includes("Change from baseline: " + alerts.Status) &&
    alertLines.includes("Absolute recent failure status: " + alerts.AbsoluteStatus), reports[4]);
}

async function checkRelease(root, run, granted) {
  assert.equal(run.LockDisposition, "RELEASED");
  const lock = path.join(root, "data/jobs/state/maintenance.lock");
  await missing(lock);
  for (const name of ["operation.lock", "operation.release", path.join("data/jobs/batches", LOCK_NAME)]) {
    await missing(path.join(root, name));
  }
  await assertHistoryIdle(path.join(root, "data/jobs/index"));
  const ledgers = (await fs.readdir(root)).filter(n => n.startsWith("operation-"));
  if (granted) {
    assert.deepEqual(ledgers, [], "private suite unexpectedly used ordinary maintenance");
    return; // The parent releases its own operation after the registered suites.
  }
  assert.equal(ledgers.length, 1);
  const ledger = path.join(root, ledgers[0]);
  const receipt = await readJsonFile(path.join(ledger, "released.json"));
  assert.equal(ledgers[0], "operation-" + receipt.runId);
  assert.equal(receipt.kind, "maintenance");
  assert.equal(receipt.ownerPid, run.PID);
  assert.equal(receipt.requiresAbsentBarrier, true);
  const intent = await output(ledger, "release-intent.json");
  assert.equal(receipt.intent.sha256, sha(intent));
  assert.equal(JSON.parse(intent).runId, receipt.runId);
  const done = (await fs.readdir(ledger)).filter(file => /^release-.*-done\.json$/.test(file));
  assert.equal(done.length, 1);
  const release = JSON.parse(await output(ledger, done[0]));
  assert.equal(release.runId, receipt.runId);
  assert.equal(release.target, lock);
  assert.equal(release.intent.sha256, sha(await output(ledger, done[0].replace("-done.", "-intent."))));
}

async function fixture(base, name) {
  const root = path.join(base, name);
  await fs.mkdir(root);
  // Only the parent runs these tests. Copy everything if the reviewed list changes.
  const scripts = fromRoot("src/scripts");
  const tests = (await fs.readdir(scripts, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^test-.*\.js$/.test(entry.name))
    .map(entry => entry.name).sort();
  const digest = require("node:crypto").createHash("sha256").update(JSON.stringify(tests)).digest("hex");
  const omit = new Set(digest === "eb20d3112001aec3ea26688c7f0731ba8e6c7f7819f94575675b1099395465a6"
    ? tests.map(name => path.join(scripts, name)) : []);
  await fs.cp(fromRoot("src"), path.join(root, "src"), {
    recursive: true, mode: fs.constants.COPYFILE_FICLONE, filter: source => !omit.has(source),
  });
  const entries = ["ashby", "lever"].map(ats => ({
    ATS: ats, BoardKey: `${ats}|fixture`, CatalogSlug: "fixture", Company: "Fixture",
    CompanyKey: "fixture", BoardURL: `https://example.test/${ats}`, FetchEligible: true, CrawlPriority: "HIGH",
  }));
  await writeJsonFile(path.join(root, "data/catalogs/crawl/board-catalog.json"), entries);
  await writeJsonFile(path.join(root, "data/catalogs/crawl/crawl-queue.json"), [{}]);
  await writeJsonFile(path.join(root, "data/catalogs/crawl/catalog-queue-diff.json"), { AddedBoardCount: 0 });
  await writeJsonFile(path.join(root, "data/jobs/state/board-state.json"), { Boards: entries.map(entry => ({
    ...entry, Active: true, CoverageStatus: "NOT_ATTEMPTED", AttemptCount: 0, NextCheckAt: "1970-01-01T00:00:00.000Z",
  })) });
  await fs.mkdir(path.join(root, "data/config"), { recursive: true });
  for (const file of require("../lib/work-arrangement").referenceFiles) {
    await fs.copyFile(fromRoot(file), path.join(root, file));
  }
  await fs.writeFile(path.join(root, "data/config/job-titles.md"), "# Titles\n- Technical Writer\n");
  if (name === "command-failure") {
    await fs.writeFile(path.join(root, "src/scripts/index-batches.js"), "process.exit(7);\n");
  }
  await fs.writeFile(path.join(root, "src/scripts/refresh-catalogs.js"), `
    const fs = require('fs'), path = require('path');
    const parent = process.env.PJF_CATALOG_PARENT, id = process.env.PJF_CATALOG_INVOCATION;
    const file = path.join(__dirname, '../../data/jobs/reports/index-runs', parent, 'catalog-' + id + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const started = new Date().toISOString();
    fs.writeFileSync(file + '.start', JSON.stringify({ ParentRunId: parent, InvocationId: id, WriterPID: process.pid, StartedAt: started }));
    fs.writeFileSync(file, JSON.stringify({ ParentRunId: parent, InvocationId: id, WriterPID: process.pid,
      StartedAt: started, CompletedAt: new Date().toISOString(), Outcome: 'COMPLETED', Error: null }));
  `);
  await fs.writeFile(path.join(root, "mock-fetch.cjs"), `
    require("./src/lib/outbound-http").request = () => { throw new Error("External fetch is forbidden in this test"); };
    const fs = require("fs/promises");
    const path = require("path");
    const batch = require("./src/scripts/fetch-batch-jobs");
    batch.fetchAtsRows = async (rows, ats) => {
      const scenario = process.env.FIXTURE_SCENARIO;
      if (scenario === "stall") return { fetchLogRows: [], jobRows: [] };
      if (scenario === "interrupt" && ats === "lever") {
        const result = process.argv[process.argv.indexOf("--result-path") + 1];
        await fs.writeFile(path.join(path.dirname(result), "ready"), String(process.pid));
        await new Promise(resolve => setTimeout(resolve, 1500));
        throw new Error("Fixture interrupted before group checkpoint");
      }
      const status = scenario === "all_failed" || (["mixed", "interrupt"].includes(scenario) && ats === "ashby") ? "failed" : scenario === "empty" ? "empty" : "success";
      const fetchedAt = ${JSON.stringify(fetchTime)};
      return { fetchLogRows: rows.map(row => ({ ATS: ats, CatalogSlug: "fixture", Company: row.PreferredCompanyName, Status: status, FetchedAt: fetchedAt, JobCount: status === "success" ? 1 : 0 })),
        jobRows: status === "success" ? [{ ATS: ats, CatalogSlug: "fixture", Company: "Fixture", Title: "Technical Writer", URL: "https://example.test/job/" + ats, FetchedAt: fetchedAt, Description: "Fixture role" }] : [] };
    };
  `);
  // The ordinary sandbox removes NODE_OPTIONS. Load the mock inside the
  // temporary board entry point, preserving the parent's observer unmodified.
  const board = path.join(root, "src/scripts/maintain-board-index.js");
  await fs.writeFile(board, 'require("../../mock-fetch.cjs");\n' + await fs.readFile(board, "utf8"));
  const env = { ...process.env, FIXTURE_SCENARIO: name };
  for (const key of ["FEED_RUN_ID", "INDEX_PARENT_RUN_ID", "INDEX_CYCLE_NUMBER", "INDEX_RUN_ORIGIN", "XPC_SERVICE_NAME"]) delete env[key];
  return { root, env };
}

const args = ["--dry-run", "false", "--include-known-good", "false", "--due-limit", "10"];
async function maintain(f, extra = []) {
  let result;
  try { result = await exec(process.execPath, [path.join(f.root, "src/scripts/refresh-job-index.js"), ...args, ...extra], { env: f.env, timeout: 15000 }); }
  catch (error) { result = error; }
  return { ...result, run: await readJsonFile(path.join(f.root, "data/jobs/reports/job-index-maintenance-run.json")) };
}

async function launcher(f, env = {}, onStart) {
  await fs.mkdir(path.join(f.root, "launchers"), { recursive: true });
  await fs.mkdir(path.join(f.root, "bin"), { recursive: true });
  const source = await fs.readFile(fromRoot("launchers/Run Overnight Index Catch-Up.command"), "utf8");
  const file = path.join(f.root, "launchers/Run Overnight Index Catch-Up.command");
  await fs.writeFile(file, source.replace(/^PROJECT_DIR=.*$/m, `PROJECT_DIR="${f.root}"`).replace(/^export PATH=.*$/m, `export PATH="${f.root}/bin:$PATH"`));
  await fs.writeFile(path.join(f.root, "bin/npm"), '#!/bin/bash\nexec "$FIXTURE_NODE" "$FIXTURE_ROOT/src/scripts/refresh-job-index.js" "${@:4}"\n', { mode: 0o755 });
  try {
    const promise = exec("/bin/bash", [file], { env: { ...f.env, OVERNIGHT_CAFFEINATED: "1", FIXTURE_ROOT: f.root, FIXTURE_NODE: process.execPath, ...env }, timeout: 20000 });
    // Attach the rejection handler before sending a fixture interruption.
    const outcome = promise.catch(error => error);
    if (onStart) await onStart(promise.child);
    return await outcome;
  }
  catch (error) { return error; }
}

async function retainedFailure(root, run) {
  assert.equal(run.Status, "FAILED");
  assert.equal(run.ExitReason, "recovery_required");
  assert.equal(run.LockDisposition, "RETAINED_RECOVERY_REQUIRED");
  const claim = await readJsonFile(path.join(root, "operation.lock"));
  assert.equal(claim.pid, run.PID);
  assert.equal(claim.operation, "maintenance");
  const recovery = await readJsonFile(path.join(root, "operation-" + claim.runId, "recovery.json"));
  assert.equal(recovery.runId, claim.runId);
  assert.equal(recovery.ownerPid, run.PID);
  assert.equal((await readJsonFile(path.join(root, "data/jobs/state/maintenance.lock"))).PID, run.PID);
  return recovery;
}

async function boardReady(root) {
  const reports = path.join(root, "data/jobs/reports");
  try {
    const run = await readJsonFile(path.join(reports, "job-index-maintenance-run.json"));
    await fs.access(path.join(reports, "index-runs", run.RunId, "ready"));
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function main() {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "index-run-record-test-"));
  try {
    const granted = process.env.PJF_SUITE_GRANT !== undefined;
    if (granted) {
      const { isPrivateSuiteProject } = require("../lib/fixture-suite-process");
      assert.ok(isPrivateSuiteProject(base), "invalid or expired suite grant");
      const grant = await readJsonFile(process.env.PJF_SUITE_GRANT);
      assert.equal(grant.name, "jobs:test-index-run-records");
      assert.equal(grant.position, 16);
      assert.equal(grant.script, "node src/scripts/test-index-run-records.js");
      assert.equal(grant.input, fromRoot());
      assert.equal(grant.tmp, path.dirname(base));
    }
    for (const [name, status, success, empty, failed] of [
      ["success", "COMPLETE", 2, 0, 0], ["empty", "COMPLETE", 0, 2, 0],
      ["mixed", "COMPLETE_WITH_WARNINGS", 1, 0, 1], ["all_failed", "FAILED", 0, 0, 2],
    ]) {
      const f = await fixture(base, name);
      const prior = name === "success" ? await prepareEvidence(f.root) : null;
      const result = await maintain(f);
      assert.deepEqual([result.run.Counts.Successful, result.run.Counts.Empty, result.run.Counts.Failed], [success, empty, failed], name);
      if (prior) {
        const index = path.join(f.root, "data/jobs/index");
        assert.equal(result.run.ProjectRoot, f.root);
        const good = await verifyIndex(index, result.run, prior);
        await rejectDamagedOutputs(base, index, result.run, prior, good);
        const directory = path.join(f.root, "data/jobs/reports");
        await verifyReports(directory);
        const invalid = path.join(base, "bad-reports");
        await fs.mkdir(invalid);
        for (const file of reports) await fs.copyFile(path.join(directory, file), path.join(invalid, file));
        const freshFile = path.join(invalid, reports[0]);
        const inconsistent = await readJsonFile(freshFile);
        inconsistent.Overall.FailedBoards = 1;
        await fs.writeFile(freshFile, JSON.stringify(inconsistent));
        await assert.rejects(verifyReports(invalid), /board-freshness-report.json/);
        await fs.copyFile(path.join(directory, reports[0]), freshFile);
        const alertFile = path.join(invalid, reports[3]);
        const originalAlert = await readJsonFile(alertFile);
        await fs.writeFile(alertFile, JSON.stringify({ ...originalAlert, Status: "HIGH" }));
        await assert.rejects(verifyReports(invalid), /ats-anomaly-alert.json/);
        await fs.writeFile(path.join(invalid, reports[3]), JSON.stringify({ ByATS: [] }));
        await assert.rejects(verifyReports(invalid), /ats-anomaly-alert.json/);
        assert.deepEqual(result.run.Steps.map(step => step.Script), [
          "refresh-catalogs.js", "maintain-board-index.js", "index-batches.js",
          "report-board-freshness.js", "report-ats-anomalies.js",
        ]);
        for (const step of result.run.Steps) {
          assert.ok(Number.isInteger(step.PID) && step.PID > 0);
          assert.deepEqual([step.ExitCode, step.Signal], [0, null]);
        }
        assert.equal(result.code, undefined);
        assert.equal(result.run.ExitCode, 0);
      }
      assert.equal(result.run.Status, status, result.stderr);
      await checkRelease(f.root, result.run, granted);
      if (prior) {
        const marker = path.join(f.root, "data/jobs/index/.fetch-history-recovery.lock");
        await fs.writeFile(marker, "pending", { flag: "wx" });
        await assert.rejects(checkRelease(f.root, result.run, granted), /History write or recovery is pending/);
        assert.equal(await fs.readFile(marker, "utf8"), "pending");
        await fs.unlink(marker);
      }
      assert.equal(result.run.Counts.Total, 2);
      assert.equal(result.run.QueueAfter.DueBoards, 0);
      assert.equal(result.run.QueueAfter.RetryDelayedFailedBoards, failed);
      assert.equal(result.run.Results.Publication, "NOT_RUN");
      assert.equal(result.run.Cycles[0].Batches.length, 2);
      assert.ok(result.run.CompletedAt && result.run.StartedAt);
      if (name === "all_failed") {
        assert.equal(result.code, 1);
        assert.equal(result.run.ExitReason, "all_failed");
        assert.equal(result.run.FetchHealth, "ALL_FAILED");
        assert.doesNotMatch(result.stdout, /Maintenance complete:|Catch-up complete:/);
      }
      const state = await fs.readFile(path.join(f.root, "data/jobs/state/board-state.json"));
      const record = await fs.readFile(path.join(f.root, "data/jobs/reports/index-runs", `${result.run.RunId}.json`));
      // A second pass retains retry dates, failures, and earlier run records.
      const restart = await maintain(f, ["--run-id", "same-restart-label"]);
      assert.equal(restart.run.Counts.Total, 0);
      assert.equal(restart.run.QueueAfter.RetryDelayedFailedBoards, failed);
      assert.deepEqual(JSON.parse(state).Boards.map(row => [row.AttemptCount, row.NextCheckAt, row.ConsecutiveFailures]),
        (await readJsonFile(path.join(f.root, "data/jobs/state/board-state.json"))).Boards.map(row => [row.AttemptCount, row.NextCheckAt, row.ConsecutiveFailures]));
      assert.deepEqual(await fs.readFile(path.join(f.root, "data/jobs/reports/index-runs", `${result.run.RunId}.json`)), record);
      // Catch-up reads current board state, including retry deferrals, without fetching.
      const caught = await launcher(f);
      assert.equal(caught.code, undefined, caught.stderr);
      const catchRun = await readJsonFile(path.join(f.root, "data/jobs/reports/overnight-index-catch-up-run.json"));
      assert.equal(catchRun.Status, failed ? "COMPLETE_WITH_WARNINGS" : "COMPLETE");
      assert.equal(catchRun.ExitReason, failed ? "retry_deferred" : "queue_exhausted");
    }

    const interrupted = await fixture(base, "interrupt");
    const child = spawn(process.execPath, [path.join(interrupted.root, "src/scripts/refresh-job-index.js"), ...args], { env: interrupted.env, stdio: "ignore" });
    const stopped = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
    let ready = false;
    for (let i = 0; i < 300; i++) {
      if (await boardReady(interrupted.root)) { ready = true; break; }
      await delay(20);
    }
    assert.ok(ready, "Fixture child must reach its second ATS group");
    child.kill("SIGTERM"); // Only the test process created above receives this signal.
    assert.deepEqual(await stopped, { code: 143, signal: null });
    const old = await readJsonFile(path.join(interrupted.root, "data/jobs/reports/job-index-maintenance-run.json"));
    if (granted) {
      assert.equal(old.Status, "INTERRUPTED");
      assert.equal(old.ExitReason, "interrupted");
      await checkRelease(interrupted.root, old, granted);
    } else {
      const recovery = await retainedFailure(interrupted.root, old);
      assert.match(recovery.reason, /SIGTERM/);
    }
    assert.equal(old.Counts.Failed, 1);
    const oldPath = path.join(interrupted.root, "data/jobs/reports/index-runs", `${old.RunId}.json`);
    const earlierRecord = await fs.readFile(oldPath);
    const batch = path.join(interrupted.root, "data/jobs/batches", old.Cycles[0].Batches[0].BatchName, "jobs-batch-fetch-log.json");
    const earlierAttempts = await fs.readFile(batch);
    const oldState = await readJsonFile(path.join(interrupted.root, "data/jobs/state/board-state.json"));
    // Never clear a retained claim. Check refusal on that root, then replay
    // the saved board state in a separate clean project.
    let resumed = interrupted;
    if (!granted) {
      const blocked = await maintain(interrupted);
      assert.equal(blocked.code, 1);
      assert.equal(blocked.run.RunId, old.RunId);
      await retainedFailure(interrupted.root, old);
      resumed = await fixture(base, "restart");
      await writeJsonFile(path.join(resumed.root, "data/jobs/state/board-state.json"), oldState);
    }
    resumed.env.FIXTURE_SCENARIO = "success";
    const restart = await maintain(resumed, ["--run-id", "restart"]);
    assert.equal(restart.run.Counts.Successful, 1);
    const nextState = await readJsonFile(path.join(resumed.root, "data/jobs/state/board-state.json"));
    const { LastCatalogSeenAt: oldSeen, ...oldFailure } = oldState.Boards.find(row => row.ATS === "ashby");
    const { LastCatalogSeenAt: newSeen, ...newFailure } = nextState.Boards.find(row => row.ATS === "ashby");
    assert.ok(newSeen >= oldSeen);
    assert.deepEqual(newFailure, oldFailure);
    assert.deepEqual(await fs.readFile(oldPath), earlierRecord);
    assert.deepEqual(await fs.readFile(batch), earlierAttempts);

    const allFailed = await fixture(base, "catch-all-failed");
    allFailed.env.FIXTURE_SCENARIO = "all_failed";
    const caught = await launcher(allFailed);
    assert.equal(caught.code, 1, caught.stderr);
    const failedRun = await readJsonFile(path.join(allFailed.root, "data/jobs/reports/overnight-index-catch-up-run.json"));
    assert.equal(failedRun.Status, "FAILED");
    assert.equal(failedRun.FetchHealth, "ALL_FAILED");
    assert.equal(failedRun.ExitReason, "all_failed");
    assert.equal(failedRun.Cycles.length, 1);
    assert.equal(failedRun.QueueAfter.DueBoards, 0);
    assert.equal(failedRun.QueueAfter.RetryDelayedFailedBoards, 2);
    assert.doesNotMatch(caught.stdout, /Catch-up complete:/);

    for (const [name, expected] of [["success", "COMPLETE"], ["empty", "COMPLETE"], ["mixed", "COMPLETE_WITH_WARNINGS"]]) {
      const f = await fixture(base, `catch-${name}`);
      f.env.FIXTURE_SCENARIO = name;
      const result = await launcher(f);
      assert.equal(result.code, undefined, result.stderr);
      const run = await readJsonFile(path.join(f.root, "data/jobs/reports/overnight-index-catch-up-run.json"));
      assert.equal(run.Status, expected);
      assert.equal(run.Cycles.length, 1);
      assert.equal(run.Counts.Total, 2);
      const child = await readJsonFile(path.join(f.root, "data/jobs/reports/index-runs", `${run.Cycles[0].RunId}.json`));
      assert.equal(child.ParentRunId, run.RunId);
      assert.equal(child.RunOrigin, "overnight_catch_up");
    }
    for (const [name, env, reason] of [["stall", { MAX_STALLED_RUNS: "2" }, "no_progress"], ["limit", { MAX_ITERATIONS: "1" }, "cycle_limit"]]) {
      const f = await fixture(base, name);
      f.env.FIXTURE_SCENARIO = "stall";
      const result = await launcher(f, env);
      assert.equal(result.code, 2, result.stderr);
      const run = await readJsonFile(path.join(f.root, "data/jobs/reports/overnight-index-catch-up-run.json"));
      assert.equal(run.Status, "STOPPED");
      assert.equal(run.ExitReason, reason);
      assert.equal(run.QueueAfter.DueBoards, 2);
    }
    const shellInterrupt = await fixture(base, "shell-interrupt");
    shellInterrupt.env.FIXTURE_SCENARIO = "interrupt";
    const shellResult = await launcher(shellInterrupt, {}, async processUnderTest => {
      let ready = false;
      for (let i = 0; i < 300; i++) {
        if (await boardReady(shellInterrupt.root)) { ready = true; break; }
        await delay(20);
      }
      assert.ok(ready);
      const active = await readJsonFile(path.join(shellInterrupt.root, "data/jobs/reports/overnight-index-catch-up-run.json"));
      assert.equal(active.PID, processUnderTest.pid);
      processUnderTest.kill("SIGTERM");
    });
    assert.equal(shellResult.code, 143, shellResult.stderr);
    const shellRun = await readJsonFile(path.join(shellInterrupt.root, "data/jobs/reports/overnight-index-catch-up-run.json"));
    assert.equal(shellRun.Status, "INTERRUPTED");
    assert.equal(shellRun.Cycles.length, 1);
    assert.equal(shellRun.Counts.Failed, 1);

    const command = await fixture(base, "command-failure");
    const failedCommand = await maintain(command);
    assert.equal(failedCommand.run.Status, "FAILED");
    assert.equal(failedCommand.code, 1);
    assert.equal(failedCommand.run.Counts.Total, 2);
    assert.equal(failedCommand.run.Counts.Successful, 2);
    assert.equal(failedCommand.run.Results.Publication, "NOT_RUN");
    assert.deepEqual(failedCommand.run.Steps.map(step => [step.Script, step.ExitCode, step.Signal]), [
      ["refresh-catalogs.js", 0, null], ["maintain-board-index.js", 0, null], ["index-batches.js", 7, null],
    ]);
    if (granted) {
      assert.equal(failedCommand.run.ExitReason, "command_failure");
      await checkRelease(command.root, failedCommand.run, granted);
    } else {
      const recovery = await retainedFailure(command.root, failedCommand.run);
      assert.match(recovery.reason, /index-batches.js exited with code 7/);
    }

    const firstPass = await fixture(base, "first-pass");
    await fs.unlink(path.join(firstPass.root, "data/jobs/state/board-state.json"));
    const initialized = await maintain(firstPass);
    assert.equal(initialized.run.Status, "COMPLETE");
    assert.equal(initialized.run.QueueBefore, null);
    assert.equal(initialized.run.Counts.Total, 2);

    const unreadable = await fixture(base, "unreadable-state");
    const unreadablePath = path.join(unreadable.root, "data/jobs/state/board-state.json");
    await fs.writeFile(unreadablePath, "invalid saved state");
    const unreadableResult = await launcher(unreadable);
    assert.equal(unreadableResult.code, 1);
    assert.equal((await readJsonFile(path.join(unreadable.root, "data/jobs/reports/overnight-index-catch-up-run.json"))).ExitReason, "unreadable_state");
    assert.equal(await fs.readFile(unreadablePath, "utf8"), "invalid saved state");

    const lockPath = path.join(base, "overlap.lock");
    const owner = JSON.stringify({ PID: process.pid, StartedAt: new Date().toISOString() });
    await fs.writeFile(lockPath, owner);
    await assert.rejects(acquireLock(0, { lockPath }), /still active/);
    assert.equal(await fs.readFile(lockPath, "utf8"), owner);
    await fs.writeFile(lockPath, "unverified lock");
    await assert.rejects(acquireLock(0, { lockPath }), /Cannot verify/);
    assert.equal(await fs.readFile(lockPath, "utf8"), "unverified lock");
    // A missing PID does not prove that its child processes or writes stopped.
    const stale = JSON.stringify({ PID: 2147483647, StartedAt: "2000-01-01T00:00:00.000Z" });
    await fs.writeFile(lockPath, stale);
    await assert.rejects(acquireLock(0, { lockPath }), error => error.code === "MAINTENANCE_RECOVERY_REQUIRED");
    assert.equal(await fs.readFile(lockPath, "utf8"), stale);
    const staleRun = await fixture(base, "stale-maintenance-lock");
    const staleRunLock = path.join(staleRun.root, "data/jobs/state/maintenance.lock");
    await fs.writeFile(staleRunLock, stale);
    const staleResult = await maintain(staleRun);
    assert.equal(staleResult.run.Status, "FAILED");
    assert.equal(staleResult.run.Counts.Total, 0);
    assert.match(staleResult.run.Warnings.join(" "), /preserve the lock/);
    assert.equal(await fs.readFile(staleRunLock, "utf8"), stale);
    const locked = await fixture(base, "batch-overlap");
    const batches = path.join(locked.root, "data/jobs/batches");
    await withBatchMaintenance(batches, "fixture-owner", async () => {
      const before = await fs.readFile(path.join(batches, LOCK_NAME));
      const result = await maintain(locked);
      assert.equal(result.run.Status, "FAILED");
      assert.equal(result.run.Counts.Total, 0);
      assert.deepEqual(await fs.readFile(path.join(batches, LOCK_NAME)), before);
    });

    const counts = sumAttempts([countAttempts([{ Status: "success" }]), countAttempts([{ Status: "failed" }])]);
    assert.equal(counts.Total, 2); // Totals count attempts, even if one board is fetched twice.
    for (const [reason, status, code] of [["no_progress", "STOPPED", 2], ["cycle_limit", "STOPPED", 2], ["overlap", "BLOCKED", 1]]) {
      assert.equal(terminalResult({ Counts: counts, QueueAfter: { DueBoards: 1 }, Warnings: [] }, reason, code).Status, status);
    }
    console.log("Fixture record extract:", JSON.stringify({ RunId: failedRun.RunId, Kind: failedRun.Kind,
      RunOrigin: failedRun.RunOrigin, StartedAt: failedRun.StartedAt, CompletedAt: failedRun.CompletedAt,
      Status: failedRun.Status, ExitReason: failedRun.ExitReason, ExitCode: failedRun.ExitCode,
      FetchHealth: failedRun.FetchHealth, QueueState: failedRun.QueueState, Counts: failedRun.Counts,
      DueBoards: failedRun.QueueAfter.DueBoards, RetryDelayedFailedBoards: failedRun.QueueAfter.RetryDelayedFailedBoards }));
    console.log("Index run records: success, empty, mixed, all-failed, retry delay, interruption/restart, command failure, overlap, and stop status checks passed. No live collection ran.");
  } finally { await fs.rm(base, { recursive: true, force: true }); }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { main };
