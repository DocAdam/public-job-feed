// Maintenance and release hold the batch lock when they check these files.
// The normal merge verifies batch content before release can accept the index.
const fs = require("node:fs/promises");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { hash, shaFile, regularFile, batchFiles, supportedAts, processingRules, listFiles } = require("./feed-release-evidence");
const { safeDirectory, LOCK_NAME } = require("./batch-maintenance");

const indexFiles = ["batch-index.json", "batch-index.csv", "board-latest-fetch.json"];
const ledger = "history/fetch-events";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const emptyFolder = "missing summary | missing fetch log | missing feed";

async function indexOutputDigest(index, metrics, months = path.join(index, ledger), parsed, readGit) {
  await safeDirectory(months);
  const names = (await fs.readdir(months)).sort();
  if (names.some(n => !/^(?:\d{4}-(?:0[1-9]|1[0-2])|unknown)\.jsonl\.gz$/.test(n))) throw Error("Unexpected ledger entry");
  const digests = {};
  const countRead = bytes => {
    metrics.ProofFilesRead++;
    metrics.ProofBytesRead += bytes;
  };
  for (const name of [...indexFiles, ...names.map(n => path.join(ledger, n))]) {
    const file = indexFiles.includes(name) ? path.join(index, name) : path.join(months, path.basename(name));
    await regularFile(file);
    if (parsed && (name === indexFiles[0] || name === indexFiles[2])) {
      const bytes = await fs.readFile(file);
      digests[name] = hash(bytes);
      parsed[name] = JSON.parse(bytes);
      countRead(bytes.length);
    } else {
      digests[name] = await shaFile(file, countRead);
    }
  }
  const rules = await processingRules("../scripts/index-batches", countRead, readGit);
  return hash(JSON.stringify([process.env.FEED_RUN_ID, process.env.FEED_REFRESH_TOKEN, rules, digests]));
}

async function readRecord(file, metrics) {
  await regularFile(file);
  const bytes = await fs.readFile(file);
  metrics.ProofBytesRead += bytes.length;
  metrics.ProofFilesRead++;
  return JSON.parse(bytes);
}

async function checkInventory(batchesRoot, rows) {
  const entries = await fs.readdir(batchesRoot, { withFileTypes: true });
  if (entries.some(e => !e.isDirectory() && !(e.isFile() && [LOCK_NAME, ".DS_Store"].includes(e.name)))) {
    throw Error("Unexpected batch entry");
  }
  const names = entries.filter(e => e.isDirectory()).map(e => e.name).sort((a, b) => a.localeCompare(b));
  if (!rows.length || names.length !== rows.length) throw Error("Batch inventory changed");
  for (const [i, row] of rows.entries()) {
    if (row.BatchName !== names[i] || row.BatchFolder !== path.join(batchesRoot, names[i])) throw Error("Batch inventory changed");
    if (row.IndexStatus === "OK" && supportedAts.includes(String(row.ATS).toLowerCase()) &&
        batchFiles.every(n => /^[a-f0-9]{64}$/.test(row.SourceSHA256?.[n]))) continue;
    if (row.IndexStatus !== "REVIEW" || row.IndexIssue !== emptyFolder) throw Error("Batch needs a rebuild");
    for (const name of batchFiles) {
      const stat = await fs.lstat(path.join(row.BatchFolder, name)).catch(e => { if (e.code !== "ENOENT") throw e; return null; });
      if (stat) throw Error("Historical missing input is present");
    }
  }
}

async function readMaintenanceIndex(jobs, stageIndex, runId, metrics) {
  // A controlled rollback leaves empty directories. Remaining saved files need review.
  for (const name of await fs.readdir(jobs)) {
    if (!name.startsWith(".release-") || path.join(jobs, name) === path.dirname(stageIndex)) continue;
    const previous = path.join(jobs, name, "previous");
    await safeDirectory(path.dirname(previous));
    const stat = await fs.lstat(previous).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (stat && (!stat.isDirectory() || (await listFiles(previous)).length)) throw Error("Saved release recovery files are present");
  }
  if ((await fs.readdir(path.join(jobs, "index"))).some(name => name.startsWith(".fetch-history-") && name.endsWith(".tmp"))) {
    throw Error("Pending history temporary file");
  }
  const reports = path.join(jobs, "reports");
  const parent = await readRecord(path.join(reports, "refresh-runs", runId + ".json"), metrics);
  const latest = await readRecord(path.join(reports, "job-index-maintenance-run.json"), metrics);
  if (parent.RunId !== runId || parent.ProjectRoot !== path.dirname(path.dirname(jobs)) || parent.Status !== "RUNNING" || !uuid.test(latest.RunId)) throw Error("No current refresh index");
  const run = await readRecord(path.join(reports, "index-runs", latest.RunId + ".json"), metrics);
  if (!isDeepStrictEqual(latest, run)) throw Error("Maintenance records disagree");
  if (run.ProjectRoot !== parent.ProjectRoot || run.RunId !== latest.RunId || run.ParentRunId !== runId || run.RunOrigin !== "full_refresh" ||
      run.Kind !== "INDEX_MAINTENANCE" || run.DryRun !== false || run.ExitCode !== 0 || !run.CompletedAt ||
      !["COMPLETE", "COMPLETE_WITH_WARNINGS"].includes(run.Status)) throw Error("No completed maintenance for this refresh");
  const steps = run.Steps.filter(s => s.Script === "index-batches.js");
  if (steps.length !== 1 || steps[0].ExitCode !== 0 || steps[0].Signal !== null || !/^[a-f0-9]{64}$/.test(steps[0].IndexOutputDigest)) {
    throw Error("Missing maintenance index evidence");
  }
  const parsed = {};
  const digest = await indexOutputDigest(path.join(jobs, "index"), metrics, path.join(stageIndex, ledger), parsed);
  if (digest !== steps[0].IndexOutputDigest) throw Error("Index outputs, ledger or runtime changed");
  const rows = parsed[indexFiles[0]];
  await checkInventory(path.join(jobs, "batches"), rows);
  return { rows, state: parsed[indexFiles[2]] };
}
module.exports = { checkInventory, indexOutputDigest, readMaintenanceIndex };
