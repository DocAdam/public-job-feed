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

function runTest(name, temporaryReportsDir) {
  const args = ["run", name];
  if (temporaryReportsDir && reportCommands.has(name)) args.push("--", "--report-dir", temporaryReportsDir);
  return new Promise((resolve) => {
    const child = spawn("npm", args, { cwd: fromRoot(), stdio: "inherit" });
    child.once("error", (error) => resolve({ ExitCode: null, Error: error.message }));
    child.once("close", (code, signal) => resolve({ ExitCode: code, Signal: signal }));
  });
}

async function executeTests(names, run, save, context = {}) {
  const result = { ...context, GeneratedAt: new Date().toISOString(), Status: "RUNNING", Tests: [] };
  await save(result);
  for (const name of names) {
    const started = Date.now();
    let outcome;
    try {
      outcome = await run(name);
    } catch (error) {
      outcome = { ExitCode: null, Error: error.message };
    }
    result.Tests.push({ Name: name, ...outcome, DurationMs: Date.now() - started });
    result.GeneratedAt = new Date().toISOString();
    if (outcome.ExitCode !== 0) {
      result.Status = "FAIL";
      result.FailedTest = name;
      await save(result);
      return result;
    }
    await save(result);
  }
  result.Status = "PASS";
  result.CompletedAt = new Date().toISOString();
  await save(result);
  return result;
}

async function main() {
  const temporaryReportsDir = process.argv.includes("--temporary-reports")
    ? await mkdtemp(path.join(tmpdir(), "public-job-feed-test-reports-")) : null;
  const reportsDir = temporaryReportsDir ?? fromRoot("data", "jobs", "reports");
  if (temporaryReportsDir) console.log(`Test reports: ${reportsDir}`);
  const result = await executeTests(config.testSuites, (name) => runTest(name, temporaryReportsDir),
    (value) => writeJsonFile(path.join(reportsDir, "test-all-results.json"), value),
    { RunId: process.env.FEED_RUN_ID || randomUUID(), PackageRun: await packageIdentity(fromRoot("data", "jobs", "gsheet-package", "latest")) });
  if (result.Status !== "PASS") process.exitCode = 1;
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });
module.exports = { executeTests };
