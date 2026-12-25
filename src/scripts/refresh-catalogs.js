const fs = require("fs/promises");
const path = require("path");
const { diffBoardEntries, toBoardEntries } = require("../lib/board-registry");
const { rowsToCsv } = require("../lib/csv");
const { fromRoot, readJsonFile, writeJsonFile, writeTextFile } = require("../lib/files");
const cooperative = require("../lib/catalog-cooperative-pilot");

const manifestPath = fromRoot("data", "catalogs", "catalog-manifest.json");
const queuePath = fromRoot("data", "catalogs", "crawl", "crawl-queue.json");
const boardCatalogPath = fromRoot("data", "catalogs", "crawl", "board-catalog.json");
const diffJsonPath = fromRoot("data", "catalogs", "crawl", "catalog-queue-diff.json");
const diffCsvPath = fromRoot("data", "catalogs", "crawl", "catalog-queue-added.csv");

const diffHeaders = [
  "BoardKey",
  "ATS",
  "CatalogSlug",
  "Company",
  "CompanyKey",
  "BoardURL",
  "FetchEligible",
  "CrawlPriority",
];

function getArgValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 || index + 1 >= process.argv.length ? fallback : process.argv[index + 1];
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return String(value).toLowerCase() !== "false";
}

async function readJsonIfExists(filePath, fallback) {
  try {
    return await readJsonFile(filePath);
  } catch (error) {
    return fallback;
  }
}

function isFresh(manifest, maxAgeHours) {
  const timestamp = Date.parse(manifest.PipelineCompletedAt || "");
  if (!Number.isFinite(timestamp) || manifest.PipelineStatus !== "complete") return false;
  return Date.now() - timestamp < maxAgeHours * 60 * 60 * 1000;
}

function compactEntry(entry) {
  const row = {};
  for (const header of diffHeaders) row[header] = entry[header];
  return row;
}

async function writeDiff(previousQueue, nextQueue, generatedAt, skippedReason = "") {
  cooperative.assertCatalogWrite();
  const diff = diffBoardEntries(previousQueue, nextQueue);
  const added = diff.AddedBoards.map(compactEntry).sort((a, b) => a.BoardKey.localeCompare(b.BoardKey));
  const removed = diff.RemovedBoards.map(compactEntry).sort((a, b) => a.BoardKey.localeCompare(b.BoardKey));
  const report = {
    GeneratedAt: generatedAt,
    SkippedReason: skippedReason,
    PreviousBoardCount: toBoardEntries(previousQueue, { includeIneligible: true }).length,
    CurrentBoardCount: toBoardEntries(nextQueue, { includeIneligible: true }).length,
    AddedBoardCount: added.length,
    RemovedBoardCount: removed.length,
    RetainedBoardCount: diff.RetainedBoardCount,
    AddedBoards: added,
    RemovedBoards: removed,
  };
  await Promise.all([
    writeJsonFile(diffJsonPath, report),
    writeTextFile(diffCsvPath, rowsToCsv(diffHeaders, added)),
  ]);
  return report;
}

async function updateManifest(values) {
  cooperative.assertCatalogWrite();
  const manifest = await readJsonIfExists(manifestPath, {});
  cooperative.assertCatalogWrite();
  await writeJsonFile(manifestPath, { ...manifest, ...values });
}

async function runCatalogStage(script, options) {
  try {
    await require(`./${script}`).main(options);
  } catch (error) {
    error.catalogStage = script;
    throw error;
  }
}

async function main() {
  if (!cooperative.active()) require("../lib/cooperative-operation").assertOperationUse(fromRoot());
  cooperative.assertCatalogWrite();
  const maxAgeHours = Number(getArgValue("--max-age-hours", "24"));
  const force = parseBoolean(getArgValue("--force", "false"));
  const allowLargeDrop = parseBoolean(getArgValue("--allow-large-drop", "false"));
  const previousManifest = await readJsonIfExists(manifestPath, {});
  const queueRows = await readJsonIfExists(queuePath, []);
  const previousBoards = await readJsonIfExists(boardCatalogPath, queueRows);
  const startedAt = new Date().toISOString();

  if (!force && Number.isFinite(maxAgeHours) && maxAgeHours > 0 && isFresh(previousManifest, maxAgeHours)) {
    try {
      await fs.access(diffJsonPath);
    } catch (error) {
      await writeDiff(previousBoards, previousBoards, startedAt, `catalog pipeline is younger than ${maxAgeHours} hours`);
    }
    console.log(`Catalog refresh skipped: catalog pipeline is younger than ${maxAgeHours} hours.`);
    return;
  }

  try {
    // Run the supported catalog writers in this process. A controller can no
    // longer exit while one of these writers continues in another process.
    await runCatalogStage("download-catalogs", {
      timeoutMs: 30000,
      maximumDropRatio: 0.20,
      allowLargeDrop,
      force,
      strict: false,
    });
    await runCatalogStage("normalize-catalogs");
    await runCatalogStage("analyze-catalogs");
    await runCatalogStage("build-crawl-queue");

    const nextQueue = await readJsonIfExists(queuePath, []);
    const nextBoards = await readJsonIfExists(boardCatalogPath, []);
    if (!Array.isArray(nextQueue) || nextQueue.length === 0) {
      throw new Error("rebuilt crawl queue is empty");
    }
    const completedAt = new Date().toISOString();
    if (!Array.isArray(nextBoards) || nextBoards.length === 0) {
      throw new Error("rebuilt board catalog is empty");
    }
    const diff = await writeDiff(previousBoards, nextBoards, completedAt);
    await updateManifest({
      PipelineStatus: "complete",
      PipelineStartedAt: startedAt,
      PipelineCompletedAt: completedAt,
      QueueCompanyCount: nextQueue.length,
      QueueBoardCount: diff.CurrentBoardCount,
      AddedBoardCount: diff.AddedBoardCount,
      RemovedBoardCount: diff.RemovedBoardCount,
      PipelineError: "",
    });
    console.log(
      `Catalog pipeline complete: ${nextQueue.length} companies, ${diff.CurrentBoardCount} boards, ` +
        `${diff.AddedBoardCount} added, ${diff.RemovedBoardCount} removed.`
    );
  } catch (error) {
    await updateManifest({
      PipelineStatus: "failed",
      PipelineStartedAt: startedAt,
      PipelineFailedAt: new Date().toISOString(),
      PipelineError: error.catalogStage ? `${error.catalogStage}.js exited with code 1` : error.message,
    });
    throw error;
  }
}

async function verifySources() {
  const manifest = await readJsonFile(manifestPath);
  const sources = require("../config/catalog-sources");
  const { parseCatalogText, sha256 } = require("../lib/catalog-refresh");
  if (!Array.isArray(manifest.Sources) || manifest.Sources.length !== sources.length) throw new Error("Catalog manifest source inventory is incomplete.");
  for (const source of sources) {
    const entries = manifest.Sources.filter(row => row.ATS === source.ats && row.RawFile === source.filename);
    if (entries.length !== 1 || entries[0].Usable !== true) throw new Error(`Catalog source is not usable: ${source.ats}`);
    const text = await fs.readFile(fromRoot("data", "catalogs", "raw", source.filename), "utf8");
    const rows = parseCatalogText(text, source.ats);
    if (sha256(text) !== entries[0].SHA256 || rows.length !== entries[0].RowCount) throw new Error(`Catalog source and manifest differ: ${source.ats}`);
  }
}

async function recordedMain() {
  cooperative.assertCatalogWrite();
  const parent = process.env.PJF_CATALOG_PARENT;
  const invocation = process.env.PJF_CATALOG_INVOCATION;
  if (!parent && !invocation) return main();
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (!uuid.test(parent || "") || !uuid.test(invocation || "")) throw new Error("Invalid catalog invocation identity.");
  const receiptPath = fromRoot("data/jobs/reports/index-runs", parent, `catalog-${invocation}.json`);
  const startedAt = new Date().toISOString();
  await fs.mkdir(path.dirname(receiptPath), { recursive: true });
  const start = await fs.open(receiptPath + ".start", "wx", 0o600);
  try {
    await start.writeFile(JSON.stringify({ ParentRunId: parent, InvocationId: invocation, WriterPID: process.pid, StartedAt: startedAt }) + "\n");
    await start.sync();
  } finally { await start.close(); }
  const startDirectory = await fs.open(path.dirname(receiptPath), "r");
  try { await startDirectory.sync(); } finally { await startDirectory.close(); }
  let result = "COMPLETED", failure;
  try { await main(); await verifySources(); }
  catch (error) {
    failure = error;
    result = error.code === "CATALOG_SOURCES_UNUSABLE" ? "FAILED_CLEANLY" : "RECOVERY_REQUIRED";
  }
  const receipt = { ParentRunId: parent, InvocationId: invocation, WriterPID: process.pid,
    StartedAt: startedAt, CompletedAt: new Date().toISOString(), Outcome: result,
    Error: failure?.message || null };
  cooperative.assertCatalogWrite();
  const handle = await fs.open(receiptPath, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify(receipt) + "\n"); await handle.sync(); }
  finally { await handle.close(); }
  const directory = await fs.open(path.dirname(receiptPath), "r");
  try { await directory.sync(); } finally { await directory.close(); }
  if (failure) throw failure;
}

if (require.main === module) (async () => {
  const pilot = await cooperative.enter();
  let failure;
  try { await recordedMain(); } catch (error) { failure = error; }
  if (failure && process.env.PJF_M3_PARALLEL !== '1') throw failure;
  if (pilot) await new Promise((resolve, reject) => process.send({ type: 'catalog-complete', pid: process.pid }, error => error ? reject(error) : resolve()));
  if (failure) throw failure;
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => { if (process.env.PJF_CATALOG_COOPERATIVE && process.connected) process.disconnect(); });

module.exports = { isFresh, main, writeDiff };
