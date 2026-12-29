const perf = require("../lib/run-performance");
const { spawn } = require("child_process");
const { randomUUID } = require("crypto");
const { mkdtemp } = require("fs/promises");
const { tmpdir } = require("os");
const path = require("path");
const { fromRoot, writeJsonFile } = require("../lib/files");
const { packageIdentity } = require("../lib/package-status");
const config = require("../../package.json");

const reportCommands = new Set([
  "jobs:test-release",
  "jobs:test-gsheet-package",
  "jobs:test-scoring",
  "jobs:test-greenhouse-normalize",
  "jobs:compare-last-release",
  "jobs:test-trends",
]);

function runTest(name, temporaryReportsDir, entry) {
  const args = ["run", name];
  if (temporaryReportsDir && reportCommands.has(name)) args.push("--", "--report-dir", temporaryReportsDir);
  if (entry) return entry.run(name,args);
  return new Promise((resolve) => {
    const child = spawn("npm", args, { cwd: fromRoot(), stdio: "inherit", env: { ...process.env, PJF_TIMINGS_OFF: "1" } });
    child.once("error", (error) => resolve({ ExitCode: null, Error: error.message }));
    child.once("close", (code, signal) => resolve({ ExitCode: code, Signal: signal }));
  });
}

async function executeTests(names, run, save, context = {}, fixtureStop = false) {
  const result = { ...context, GeneratedAt: new Date().toISOString(), Status: "RUNNING", Tests: [] };
  await save(result);
  if (fixtureStop === true) return result;
  for (const name of names) {
    const started = perf.tick();
    let outcome;
    try {
      outcome = await run(name);
    } catch (error) {
      outcome = { ExitCode: null, Error: error.message };
    }
    result.Tests.push({ Name: name, ...outcome, DurationMs: Math.round(perf.tick() - started) });
    result.GeneratedAt = new Date().toISOString();
    if (outcome.ExitCode !== 0) {
      result.Status = "FAIL";
      result.FailedTest = name;
      await save(result);
      return result;
    }
    await save(result);
    if (typeof fixtureStop === "function") {
      if (await fixtureStop() !== false) return result;
    }
  }
  result.Status = "PASS";
  result.CompletedAt = new Date().toISOString();
  await save(result);
  return result;
}

async function main(startup) {
  if (!startup) require("../lib/cooperative-operation").assertOperationUse(fromRoot());
  const temporaryReportsDir = process.argv.includes("--temporary-reports")
    ? await mkdtemp(path.join(tmpdir(), "public-job-feed-test-reports-")) : null;
  const reportsDir = temporaryReportsDir ?? fromRoot("data", "jobs", "reports");
  if (temporaryReportsDir) console.log(`Test reports: ${reportsDir}`);
  const result = await executeTests(config.testSuites, (name) => runTest(name, temporaryReportsDir, startup?.firstSuite ? startup : null),
    startup ? startup.save : (value) => writeJsonFile(path.join(reportsDir, "test-all-results.json"), value),
    { ...startup?.context, RunId: process.env.FEED_RUN_ID || randomUUID(), PackageRun: await packageIdentity(fromRoot("data", "jobs", "gsheet-package", "latest")) }, startup?.firstSuite ? startup.stopBeforeNext : Boolean(startup));
  if (startup) await startup.finish();
  else if (result.Status !== "PASS") process.exitCode = 1;
  return result;
}

if (require.main === module) {
  const marked = process.env.PJF_R1BC_RUNNER_STARTUP === "1" || process.env.PJF_REGRESSION_STARTUP_INVOCATION ||
    require("node:fs").lstatSync(fromRoot("data/jobs/.cooperative-refresh-pilot.json"), {throwIfNoEntry:false});
  const run = marked
    ? require("../lib/fixture-regression-startup").registerStartup(config).then(main)
    : perf.measure("validation.regression", main, {}, result => ({ Suites: result.Tests.length }),
        result => result.Status === "PASS" ? "complete" : "failed");
  run.catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    if (marked && process.connected) process.disconnect();
  });
}
module.exports = { executeTests };
