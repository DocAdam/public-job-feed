const perf = require("../lib/run-performance");
const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const { spawn } = require("child_process");
const { ensureDir, fromRoot, readJsonFile, writeTextFile } = require("../lib/files");
const { startIndexRun, saveIndexRun, recordPath, readQueue } = require("./record-index-run");
const { sumAttempts, terminalResult, fetchHealth } = require("../lib/index-run-status");

const stateDir = fromRoot("data", "jobs", "state");
const lockPath = path.join(stateDir, "maintenance.lock");
const reportsDir = fromRoot("data", "jobs", "reports");
const diffPath = fromRoot("data", "catalogs", "crawl", "catalog-queue-diff.json");

function getArgValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 || index + 1 >= process.argv.length ? fallback : process.argv[index + 1];
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return String(value).toLowerCase() !== "false";
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function timestampForName(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "").toLowerCase();
}

function processIsRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireLock(waitMinutes, options = {}) {
  require("../lib/board-cooperative-pilot").assertOwnerWrite();
  const file = options.lockPath || lockPath;
  await ensureDir(path.dirname(file));
  const deadline = Date.now() + waitMinutes * 60 * 1000;
  let lastNotice = 0;

  while (true) {
    require("../lib/board-cooperative-pilot").assertOwnerWrite();
    options.checkInterrupted?.();
    try {
      const handle = await fs.open(file, "wx");
      const bytes = `${JSON.stringify({ PID: process.pid, StartedAt: new Date().toISOString() }, null, 2)}\n`;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
        return { bytes, stat: await handle.stat() };
      } finally { await handle.close(); }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let lock = {};
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe maintenance lock.");
        lock = JSON.parse(await fs.readFile(file, "utf8"));
      } catch (readError) {
        throw new Error("Cannot verify the maintenance lock; manual review is required.");
      }
      if (!Number.isInteger(lock.PID) || lock.PID <= 0) throw new Error("Cannot verify the maintenance lock owner; manual review is required.");
      if (!processIsRunning(lock.PID)) {
        const error = new Error("Maintenance lock owner is not running or cannot be verified; preserve the lock and review the operation before recovery.");
        error.code = "MAINTENANCE_RECOVERY_REQUIRED";
        throw error;
      }
      if (Date.now() >= deadline) {
        const error = new Error(`another maintenance run (PID ${lock.PID}) is still active after ${waitMinutes} minutes`);
        error.code = "MAINTENANCE_OVERLAP";
        throw error;
      }
      if (Date.now() - lastNotice > 30000) {
        console.log(`Another maintenance run (PID ${lock.PID}) is active; waiting for it to finish...`);
        lastNotice = Date.now();
      }
      await sleep(5000);
    }
  }
}

function runNode(scriptName, args = [], options = {}) {
  const startedAt = perf.tick();
  if (options.owner) {
    return require("../lib/cooperative-maintenance-stages").runMaintenanceStage(options.owner, scriptName, args, {
      env: options.env || process.env, runId: options.runId, timeout: options.timeout
    }).then(({ exit, outputs }) => {
      const result = { Script: scriptName, PID: exit.pid, ExitCode: exit.code, Signal: exit.signal,
        ElapsedSeconds: Math.round((perf.tick() - startedAt) / 1000) };
      if (exit.code === 0) {
        if (outputs?.IndexOutputDigest && process.env.FEED_RUN_ID && process.env.FEED_REFRESH_TOKEN) {
          result.IndexOutputDigest = outputs.IndexOutputDigest;
        }
        return result;
      }
      const error = Object.assign(Error(`${scriptName} exited with code ${exit.code}`), { result });
      if (scriptName !== "refresh-catalogs.js") options.owner.fail(error);
      throw error;
    });
  }
  return new Promise((resolve, reject) => {
    const requestProof = scriptName === "index-batches.js" && process.env.FEED_RUN_ID && process.env.FEED_REFRESH_TOKEN;
    let indexOutputDigest;
    const child = spawn(process.execPath, [fromRoot("src", "scripts", scriptName), ...args], {
      cwd: fromRoot(),
      stdio: requestProof ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
      shell: false,
      env: options.env || process.env,
    });
    if (requestProof) child.on("message", message => { indexOutputDigest = message?.IndexOutputDigest; });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const result = { Script: scriptName, PID: child.pid, ExitCode: code, Signal: signal, ElapsedSeconds: Math.round((perf.tick() - startedAt) / 1000) };
      if (code === 0 && indexOutputDigest) result.IndexOutputDigest = indexOutputDigest;
      if (code === 0) resolve(result);
      else {
        const error = new Error(`${scriptName} exited with code ${code}`);
        error.result = result;
        reject(error);
      }
    });
  });
}

function validCatalogReceipt(parent, invocation, step, started, saved) {
  if (!step || !Number.isInteger(step.PID) || step.PID <= 0 || step.Signal !== null ||
      !started || !saved) return false;
  const validTimestamp = value => {
    if (typeof value !== "string") return false;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
  };
  if (started.ParentRunId !== parent || saved.ParentRunId !== parent ||
      started.InvocationId !== invocation || saved.InvocationId !== invocation ||
      started.WriterPID !== step.PID || saved.WriterPID !== step.PID ||
      started.StartedAt !== saved.StartedAt || !validTimestamp(saved.StartedAt) ||
      !validTimestamp(saved.CompletedAt) || Date.parse(saved.CompletedAt) < Date.parse(saved.StartedAt)) return false;
  if (saved.Outcome === "COMPLETED") return step.ExitCode === 0 && saved.Error === null;
  if (saved.Outcome === "FAILED_CLEANLY") {
    return step.ExitCode === 1 && typeof saved.Error === "string" &&
      /^Catalog refresh (?:has [1-9]\d* unusable source\(s\): \S.*|used fallback data for: \S.*)$/.test(saved.Error);
  }
  return false;
}

async function getAddedBoardCount() {
  try {
    const diff = await readJsonFile(diffPath);
    return Number(diff.AddedBoardCount) || 0;
  } catch (error) {
    return 0;
  }
}

async function writeRunReport(report) {
  require("../lib/board-cooperative-pilot").assertOwnerWrite();
  await ensureDir(reportsDir);
  const markdown = [
    "# Job Index Maintenance Run",
    "",
    `Started: ${report.StartedAt}`,
    `Completed: ${report.CompletedAt}`,
    `Status: ${report.Status}`,
    `Run ID: ${report.RunId}`,
    `Exit reason: ${report.ExitReason}`,
    `Fetch health: ${report.FetchHealth || "UNKNOWN"}`,
    `Queue state: ${report.QueueState || "UNKNOWN"}`,
    `Attempts: success ${report.Counts.Successful}; empty ${report.Counts.Empty}; failed ${report.Counts.Failed}; skipped ${report.Counts.Skipped}; unknown ${report.Counts.Unknown}`,
    `Due boards: ${report.QueueAfter?.DueBoards ?? "UNKNOWN"}; retry-delayed failed boards: ${report.QueueAfter?.RetryDelayedFailedBoards ?? "UNKNOWN"}`,
    `Catalog status: ${report.CatalogStatus}`,
    `Catalog boards added: ${report.AddedBoardCount}`,
    "",
    "## Steps",
    "",
    ...report.Steps.map((row) => `- ${row.Script}: exit ${row.ExitCode}, ${row.ElapsedSeconds}s`),
    perf.markdown(report.Performance),
    ...(report.Warnings.length ? ["", "## Warnings", "", ...report.Warnings.map((warning) => `- ${warning}`)] : []),
    "",
  ].join("\n");
  require("../lib/board-cooperative-pilot").assertOwnerWrite();
  await Promise.all([
    saveIndexRun(report),
    writeTextFile(path.join(reportsDir, "job-index-maintenance-run.md"), markdown),
  ]);
}

async function main(options = {}) {
  const pilot = require("../lib/maintenance-cooperative-pilot");
  const parallelFixture = options.parallelFixture;
  if (parallelFixture && !pilot.isParallelFixture(parallelFixture)) throw new Error("Maintenance fixture owner is not registered");
  if (!parallelFixture && pilot.requested()) {
    if (process.argv.includes("--pilot-maintenance-parallel")) return pilot.runParallelFixture(main, validCatalogReceipt, acquireLock);
    return pilot.run(validCatalogReceipt);
  }
  const { withOperation, isOperationOwner } = require("../lib/cooperative-operation");
  const owner = options.operationOwner;
  if (owner && !isOperationOwner(owner, fromRoot())) throw Error("Maintenance owner is not registered");
  if (!parallelFixture && !owner) {
    const projected = require("../lib/fixture-suite-process").isPrivateSuiteProject(fromRoot());
    if (!projected) {
      if (process.env.FEED_REFRESH_TOKEN || process.env.FEED_RUN_ID) throw Error("Nested maintenance requires its live refresh owner");
      return withOperation(fromRoot(), "maintenance", operationOwner => main({ operationOwner }));
    }
  }
  owner?.verify();
  const dryRun = parseBoolean(getArgValue("--dry-run", "true"), true);
  if (parallelFixture && dryRun) throw parallelFixture.fail(new Error("Parallel maintenance fixture requires --dry-run false"));
  const budgetMinutes = positiveNumber(getArgValue("--budget-minutes", "45"), 45);
  const maxAgeHours = positiveNumber(getArgValue("--catalog-max-age-hours", "24"), 24);
  const dueLimit = positiveNumber(getArgValue("--due-limit", "250"), 250);
  const deltaLimit = positiveNumber(getArgValue("--catalog-delta-limit", "250"), 250);
  const includeKnownGood = parseBoolean(getArgValue("--include-known-good", "true"), true);
  const forceCatalog = parseBoolean(getArgValue("--force-catalog", "false"));
  const report = await startIndexRun("INDEX_MAINTENANCE", __filename, process.argv.slice(2), {
    id: parallelFixture?.runId || getArgValue("--record-id", undefined), readGit: owner?.readGit
  });
  if (parallelFixture) parallelFixture.recordStarted();
  const perfKind = process.env.FEED_RUN_ID ? "refresh" : "index";
  const perfId = process.env.FEED_RUN_ID || report.RunId;
  const perfStart = perfKind === "index" ? perf.initialize("index", perfId) : perf.tick();
  if (perfKind === "index") process.env.PJF_INDEX_TIMING_ID = perfId;
  Object.assign(report, { DryRun: dryRun, CatalogStatus: "", AddedBoardCount: 0, Steps: [] });
  const runId = getArgValue("--run-id", parallelFixture?.runId || `${timestampForName()}-${report.RunId}`);
  if (parallelFixture && runId !== parallelFixture.runId) throw parallelFixture.fail(new Error("Fixture run identity must match the operation"));
  let ownsLock = !!parallelFixture;
  let ownedLock;
  let interrupted = null;
  let catalogActive = false;
  let catalogInterrupted = false;
  let recoveryRequired = false;
  let reason = "pass_finished";
  let exitCode = 0;
  const scopeResults = [];
  const onInterrupt = signal => { interrupted = signal; if (catalogActive) catalogInterrupted = true; };
  const onInt = () => onInterrupt("SIGINT");
  const onTerm = () => onInterrupt("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  const checkInterrupted = () => {
    if (interrupted) throw new Error(`Interrupted by ${interrupted}; current child commands have stopped.`);
    owner?.verify();
  };
  const stageOptions = { owner, runId: report.RunId, timeout: Math.ceil((budgetMinutes + 15) * 60000) };
  const runStep = async (script, args = []) => {
    checkInterrupted();
    if (script === "maintain-board-index.js") {
      const scope = args[args.indexOf("--scope") + 1];
      const resultPath = path.join(path.dirname(recordPath(report.RunId)), report.RunId, `${scope}.json`);
      scopeResults.push({ Scope: scope, ResultPath: resultPath });
      args = [...args, "--result-path", resultPath];
      report.ScopeResults = scopeResults;
      await saveIndexRun(report);
    }
    try { return await perf.measure("maintenance." + script.replace(/\.js$/, ""), () => parallelFixture ? parallelFixture.runStage(script, args) : runNode(script, args, stageOptions)); }
    catch (error) { if (error.result) report.Steps.push(error.result); throw error; }
  };
  const runCatalog = async args => {
    const invocation = report.Catalog.InvocationId;
    const receipt = report.Catalog.ReceiptPath;
    catalogActive = true;
    let step, failure;
    try {
      step = await perf.measure("maintenance.refresh-catalogs", () => parallelFixture ? parallelFixture.runCatalog(args, invocation) : runNode("refresh-catalogs.js", args, {
        ...stageOptions,
        env: { ...process.env, PJF_CATALOG_PARENT: report.RunId, PJF_CATALOG_INVOCATION: invocation },
      }));
    } catch (error) { failure = error; step = error.result; }
    finally { catalogActive = false; }
    if (step) report.Steps.push(step);
    let saved, started;
    try { saved = await readJsonFile(receipt); } catch { /* Missing evidence is unresolved. */ }
    try { started = await readJsonFile(receipt + ".start"); } catch { /* Missing evidence is unresolved. */ }
    const valid = validCatalogReceipt(report.RunId, invocation, step, started, saved);
    report.Catalog = { ...report.Catalog, WriterPID: step?.PID || null, ExitCode: step?.ExitCode ?? null,
      Signal: step?.Signal || null, StartedAt: saved?.StartedAt || null, CompletedAt: saved?.CompletedAt || null,
      Outcome: valid && !catalogInterrupted ? saved.Outcome : "RECOVERY_REQUIRED" };
    if (!valid || catalogInterrupted) {
      recoveryRequired = true;
      const error = new Error("Catalog writer completion is uncertain; preserve the maintenance lock and reconcile the catalog receipt and outputs.");
      error.code = "CATALOG_RECOVERY_REQUIRED";
      throw error;
    }
    if (owner) {
      const { file } = require("../lib/fixture-trend-contract");
      for (const target of [receipt, receipt + ".start"]) owner.protectOutput(target, file(target));
    }
    if (failure) throw failure;
    return step;
  };
  try {
    if (!parallelFixture) {
      const acquired = await acquireLock(budgetMinutes + 15, { checkInterrupted });
      ownedLock = owner?.protectLock(lockPath, acquired);
      ownsLock = true;
    }
    try { report.QueueBefore = await readQueue(); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      report.QueueBefore = null; // A first pass can create state from the catalog.
    }
    await saveIndexRun(report);
    const commonMaintenanceArgs = [
      "--dry-run",
      String(dryRun),
      "--budget-minutes",
      String(budgetMinutes),
      "--run-id",
      runId,
    ];
    for (const ats of ["ashby", "greenhouse", "lever", "bamboohr", "workday", "icims"]) {
      const value = getArgValue(`--${ats}-limit`, "");
      if (value) commonMaintenanceArgs.push(`--${ats}-limit`, value);
    }
    const catalogArgs = ["--max-age-hours", String(maxAgeHours)];
    if (forceCatalog) catalogArgs.push("--force", "true");
    const dueArgs = [
      ...commonMaintenanceArgs,
      "--stale-after-days", getArgValue("--stale-after-days", "7"),
      "--scope",
      "due",
      "--limit-total",
      String(dueLimit),
      "--include-known-good",
      String(includeKnownGood),
    ];

    console.log("Starting catalog refresh and due-board maintenance in parallel...");
    const catalogInvocation = randomUUID();
    report.Catalog = { ParentRunId: report.RunId, InvocationId: catalogInvocation,
      ReceiptPath: path.join(path.dirname(recordPath(report.RunId)), report.RunId, `catalog-${catalogInvocation}.json`), Outcome: "RUNNING" };
    report.Catalog.StartReceiptPath = report.Catalog.ReceiptPath + ".start";
    await saveIndexRun(report);
    if (parallelFixture) parallelFixture.prepareInitial(catalogInvocation);
    const [catalogResult, dueResult] = await Promise.allSettled([
      runCatalog(catalogArgs),
      runStep("maintain-board-index.js", dueArgs),
    ]);

    if (catalogResult.status === "rejected" && catalogResult.reason.code === "CATALOG_RECOVERY_REQUIRED") throw catalogResult.reason;
    checkInterrupted();
    if (dueResult.status === "rejected") throw dueResult.reason;
    report.Steps.push(dueResult.value);
    if (catalogResult.status === "fulfilled") {
      report.CatalogStatus = "complete";
      report.AddedBoardCount = await getAddedBoardCount();
      if (report.AddedBoardCount > 0) {
        report.Steps.push(
          await runStep("maintain-board-index.js", [
            ...commonMaintenanceArgs,
            "--scope",
            "catalog-delta",
            "--keys-file",
            diffPath,
            "--limit-total",
            String(deltaLimit),
          ])
        );
      }
    } else {
      report.CatalogStatus = "failed_using_last_known_good";
      report.Warnings.push(`Catalog refresh failed; continued with the last-known-good queue: ${catalogResult.reason.message}`);
    }

    if (dryRun) perf.skipped("index.maintenance", "Dry run");
    if (!dryRun) report.Steps.push(await runStep("index-batches.js"));
    report.Steps.push(await runStep("report-board-freshness.js"));
    report.Steps.push(await runStep("report-ats-anomalies.js"));
    checkInterrupted();
  } catch (error) {
    if (parallelFixture && (parallelFixture.hasFault() || error.code === "CATALOG_RECOVERY_REQUIRED")) recoveryRequired = true;
    if (owner && (!ownsLock || owner.hasFault() || interrupted || error.code === "CATALOG_RECOVERY_REQUIRED")) {
      owner.fail(error);
      recoveryRequired = true;
    }
    reason = recoveryRequired ? "recovery_required" : interrupted ? "interrupted" : error.code === "MAINTENANCE_OVERLAP" ? "overlap" : "command_failure";
    exitCode = interrupted ? (interrupted === "SIGINT" ? 130 : 143) : 1;
    report.Warnings.push(error.message);
  } finally {
    try {
      for (const scope of scopeResults) {
        try {
          const result = await readJsonFile(scope.ResultPath);
          if (result.RunId !== runId) throw new Error("Scope result run ID does not match.");
          report.Cycles.push(result);
          if (result.AttemptedBoardCount < result.SelectedBoardCount && !dryRun) report.Warnings.push(`${scope.Scope}: some selected boards were not attempted.`);
        } catch (error) {
          report.Warnings.push(`${scope.Scope}: result is unavailable: ${error.message}`);
          if (!exitCode) { reason = "command_failure"; exitCode = 1; }
        }
      }
      report.Counts = sumAttempts(report.Cycles.map(cycle => cycle.Counts));
      try { report.QueueAfter = await readQueue(); }
      catch (error) {
        report.QueueAfter = null;
        report.Warnings.push(error.message);
        if (!exitCode) { reason = "unreadable_state"; exitCode = 1; }
      }
      if (interrupted && !recoveryRequired) { reason = "interrupted"; exitCode = interrupted === "SIGINT" ? 130 : 143; }
      if (parallelFixture && !recoveryRequired && !interrupted) {
        try { parallelFixture.verify(); parallelFixture.assertLock(); await parallelFixture.finalizationBarrier(); parallelFixture.verify(); parallelFixture.assertLock(); }
        catch (error) { recoveryRequired = true; reason = "recovery_required"; exitCode = 1; report.Warnings.push(error.message); }
      }
      if (parallelFixture && interrupted) { recoveryRequired = true; reason = "recovery_required"; exitCode = 1; }
      if (owner && (owner.hasFault() || interrupted)) { recoveryRequired = true; reason = "recovery_required"; exitCode = 1; }
      if (!exitCode && fetchHealth(report.Counts) === "ALL_FAILED") { reason = "all_failed"; exitCode = 1; }
      else if (!exitCode && reason === "pass_finished") {
        if (dryRun) reason = "dry_run";
        else if (report.QueueAfter.DueBoards === 0) reason = report.QueueAfter.RetryDelayedFailedBoards ? "retry_deferred" : "queue_exhausted";
        else if (!report.Counts.Total) reason = "no_progress";
      }
      Object.assign(report, terminalResult(report, reason, exitCode));
      report.LockDisposition = recoveryRequired ? "RETAINED_RECOVERY_REQUIRED" : ownsLock ? "RELEASE_PENDING" : "NOT_OWNED";
      report.Performance = perf.collect(perfKind, perfId, perfStart);
      try {
        owner?.checkClaim();
        await writeRunReport(report);
        if (parallelFixture && !recoveryRequired) parallelFixture.captureStatus(report);
      }
      catch (error) { recoveryRequired = true; throw error; }
      console.log(`Index maintenance ${report.Status}: ${reason}; fetch health ${report.FetchHealth}; due ${report.QueueAfter?.DueBoards ?? "UNKNOWN"}; retry-delayed failed ${report.QueueAfter?.RetryDelayedFailedBoards ?? "UNKNOWN"}.`);
    } finally {
      // SIGTERM waits for current child commands. Do not release a lock while
      // those commands can still write. SIGKILL leaves records for manual review.
      if (ownsLock && !recoveryRequired) {
        if (parallelFixture) {
          try {
            parallelFixture.assertLock();
            const owner = await readJsonFile(lockPath);
            if (owner.PID !== process.pid) throw new Error("Maintenance lock owner changed; manual review is required.");
            parallelFixture.assertLock();
            await fs.rm(lockPath);
          }
          catch (error) {
            recoveryRequired = true;
            report.Warnings.push(error.message);
            Object.assign(report, terminalResult(report, "recovery_required", 1));
            report.LockDisposition = "RETAINED_RECOVERY_REQUIRED";
            await writeRunReport(report);
            throw error;
          }
        } else if (owner) {
          ownedLock.release();
        } else {
          const recordedOwner = await readJsonFile(lockPath);
          if (recordedOwner.PID !== process.pid) throw new Error("Maintenance lock owner changed; manual review is required.");
          await fs.rm(lockPath);
        }
        report.LockDisposition = "RELEASED";
        try {
          await saveIndexRun(report);
          if (owner) {
            const { file } = require("../lib/fixture-trend-contract");
            for (const target of [recordPath(report.RunId), path.join(reportsDir, "job-index-maintenance-run.json")]) {
              owner.protectOutput(target, file(target));
            }
          }
        }
        catch (error) {
          if (parallelFixture) throw parallelFixture.fail(error);
          if (owner) throw owner.fail(error);
          console.warn(`Maintenance lock was released, but its final run record could not be updated: ${error.message}`);
        }
      }
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    }
  }
  if (owner && recoveryRequired) throw owner.fail(Error("Maintenance requires recovery"));
  if (exitCode) process.exitCode = exitCode;
  return report;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = error.exitCode || 1;
  });
}

module.exports = { acquireLock, main, processIsRunning, validCatalogReceipt, writeRunReport };
