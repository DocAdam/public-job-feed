const perf = require("../lib/run-performance");
const fs = require("fs/promises");
const path = require("path");
const { rowsToCsv } = require("../lib/csv");
const { ensureDir, fromRoot, writeJsonFile } = require("../lib/files");
const { withBatchMaintenance, assertHistoryIdle } = require("../lib/batch-maintenance");
const { check: checkRefreshLock, assertSharedOwner } = require("../lib/feed-refresh-lock");
const { indexOutputDigest } = require("../lib/maintenance-index-evidence");
const { createBatchHistory } = require("../lib/batch-history");

const batchesRoot = fromRoot("data", "jobs", "batches");
const outputDir = fromRoot("data", "jobs", "index");
const { hash, regularFile } = require("../lib/feed-release-evidence");

function guardedIndex() {
  const marker = fromRoot('data/jobs/.cooperative-board-pilot.json');
  try { require('node:fs').lstatSync(marker); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return !!process.env.PJF_STAGE_COOPERATIVE; }
}
function assertIndexWrite(destination) { if (guardedIndex()) require('../lib/board-cooperative-pilot').assertIndexWrite(destination); }

const indexHeaders = [
  "BatchName",
  "BatchFolder",
  "ATS",
  "Priority",
  "Offset",
  "Limit",
  "BoardsSelected",
  "BoardsAttempted",
  "BoardsSucceeded",
  "BoardsFailed",
  "BoardsEmpty",
  "JobsFetched",
  "PublicFeedRows",
  "ExportOKCount",
  "ExportReviewCount",
  "ExportBadRowCount",
  "PossibleDuplicateCount",
  "DuplicateGroupCount",
  "GeneratedAt",
  "IndexedAt",
  "IndexStatus",
  "IndexIssue",
  "BoardsPartial",
];

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

async function readJsonChecked(filePath, metrics) {
  if (!(await fileExists(filePath))) {
    return {
      ok: false,
      issue: "missing file",
      data: null,
    };
  }

  try {
    await regularFile(filePath);
    const bytes = await fs.readFile(filePath);
    metrics.FilesRead++;
    metrics.BytesRead += bytes.length;
    if (path.basename(filePath) === "jobs-batch-fetch-log.json") {
      metrics.FetchLogsRead++;
      metrics.FetchLogBytesRead += bytes.length;
    }
    return {
      digest: hash(bytes),
      ok: true,
      issue: "",
      data: JSON.parse(bytes),
    };
  } catch (error) {
    return {
      ok: false,
      issue: "invalid JSON",
      data: null,
    };
  }
}

function inferBatchParts(batchName) {
  const cleanName = String(batchName || "").trim();
  const parts = cleanName.split("-").filter(Boolean);
  const offsetIndex = parts.findIndex((part) => /^\d{4,}$/.test(part));

  if (parts.length === 0 || offsetIndex === -1) {
    return {
      ATS: "",
      Priority: "",
      Offset: "",
      Limit: "",
    };
  }

  return {
    ATS: parts[0].toLowerCase(),
    Priority: offsetIndex > 0 ? parts[offsetIndex - 1].toUpperCase() : "",
    Offset: Number(parts[offsetIndex]),
    Limit: /^\d+$/.test(parts[offsetIndex + 1] || "") ? Number(parts[offsetIndex + 1]) : "",
  };
}

function getFirstAts(fetchLogRows, feedRows, inferredAts) {
  const fromLog = Array.isArray(fetchLogRows) && fetchLogRows.find((row) => row && row.ATS);
  if (fromLog) {
    return String(fromLog.ATS).toLowerCase();
  }

  const fromFeed = Array.isArray(feedRows) && feedRows.find((row) => row && row.ATS);
  if (fromFeed) {
    return String(fromFeed.ATS).toLowerCase();
  }

  return inferredAts || "";
}

function getIssue(summaryResult, fetchLogResult, feedResult) {
  const issues = [];

  if (!summaryResult.ok) {
    issues.push(summaryResult.issue === "missing file" ? "missing summary" : "invalid JSON");
  }

  if (!fetchLogResult.ok) {
    issues.push(fetchLogResult.issue === "missing file" ? "missing fetch log" : "invalid JSON");
  }

  if (!feedResult.ok) {
    issues.push(feedResult.issue === "missing file" ? "missing feed" : "invalid JSON");
  }

  if (summaryResult.ok && (!summaryResult.data || typeof summaryResult.data !== "object" || Array.isArray(summaryResult.data))) issues.push("invalid summary");
  for (const result of [fetchLogResult, feedResult]) {
    if (result.ok && (!Array.isArray(result.data) || result.data.some(row => !row || typeof row !== "object" || Array.isArray(row)))) issues.push("invalid rows");
  }
  const declared = summaryResult.data?.JobsFetched;
  if (declared !== undefined && Array.isArray(feedResult.data) &&
      (!Number.isSafeInteger(declared) || declared !== feedResult.data.length)) issues.push("batch count mismatch");
  if (Array.isArray(fetchLogResult.data) && Array.isArray(feedResult.data) && !feedResult.data.length &&
      fetchLogResult.data.some(row => row?.Status === "success")) issues.push("success has no saved rows");
  return Array.from(new Set(issues)).join(" | ");
}

async function indexBatchFolder(batchName, indexedAt, metrics) {
  const batchFolder = path.join(batchesRoot, batchName);
  const summaryPath = path.join(batchFolder, "jobs-batch-summary.json");
  const fetchLogPath = path.join(batchFolder, "jobs-batch-fetch-log.json");
  const feedPath = path.join(batchFolder, "public-job-feed-batch.json");
  const [summaryResult, fetchLogResult, feedResult] = await Promise.all([
    readJsonChecked(summaryPath, metrics),
    readJsonChecked(fetchLogPath, metrics),
    readJsonChecked(feedPath, metrics),
  ]);
  const inferred = inferBatchParts(batchName);
  const summary = summaryResult.data || {};
  const fetchLogRows = Array.isArray(fetchLogResult.data) ? fetchLogResult.data.filter(Boolean) : [];
  const feedRows = Array.isArray(feedResult.data) ? feedResult.data.filter(Boolean) : [];
  metrics.PostingRowsRead += feedRows.length;
  const indexIssue = getIssue(summaryResult, fetchLogResult, feedResult);

  const row = {
    SourceSHA256: { "jobs-batch-summary.json": summaryResult.digest, "jobs-batch-fetch-log.json": fetchLogResult.digest,
      "public-job-feed-batch.json": feedResult.digest },
    BatchName: batchName,
    BatchFolder: batchFolder,
    ATS: summary.ATS || getFirstAts(fetchLogRows, feedRows, inferred.ATS),
    Priority: summary.Priority || inferred.Priority,
    Offset: summary.Offset !== undefined ? summary.Offset : inferred.Offset,
    Limit: summary.Limit !== undefined ? summary.Limit : inferred.Limit,
    BoardsSelected:
      summary.BoardsSelected !== undefined ? summary.BoardsSelected : summary.BoardsAttempted || fetchLogRows.length,
    BoardsAttempted: summary.BoardsAttempted || fetchLogRows.length,
    BoardsSucceeded: summary.BoardsSucceeded || fetchLogRows.filter((row) => row.Status === "success").length,
    BoardsFailed: summary.BoardsFailed || fetchLogRows.filter((row) => row.Status === "failed").length,
    BoardsPartial: summary.BoardsPartial ?? null,
    BoardsEmpty: summary.BoardsEmpty || fetchLogRows.filter((row) => row.Status === "empty").length,
    JobsFetched: summary.JobsFetched || feedRows.length,
    PublicFeedRows: feedRows.length,
    ExportOKCount: summary.ExportOKCount || feedRows.filter((row) => row.ExportQualityFlag === "OK").length,
    ExportReviewCount: summary.ExportReviewCount || feedRows.filter((row) => row.ExportQualityFlag === "REVIEW").length,
    ExportBadRowCount: summary.ExportBadRowCount || feedRows.filter((row) => row.ExportQualityFlag === "BAD_ROW").length,
    PossibleDuplicateCount:
      summary.PossibleDuplicateCount || feedRows.filter((row) => row.PossibleDuplicate === true).length,
    DuplicateGroupCount:
      summary.DuplicateGroupCount ||
      new Set(feedRows.map((row) => row.DuplicateGroupKey).filter(Boolean)).size,
    GeneratedAt: summary.GeneratedAt || "",
    IndexedAt: indexedAt,
    IndexStatus: indexIssue ? "REVIEW" : "OK",
    IndexIssue: indexIssue,
  };
  return { row, fetchLogRows };
}

async function getBatchNames() {
  try {
    const entries = await fs.readdir(batchesRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeIndexRows(destination, rows) {
  assertIndexWrite(destination);
  await fs.writeFile(path.join(destination, "batch-index.csv"), rowsToCsv(indexHeaders, rows), "utf8");
  assertIndexWrite(destination);
  await writeJsonFile(path.join(destination, "batch-index.json"), rows);
}

function indexBatches(destination = outputDir, indexedAt) {
  assertIndexWrite(destination);
  const metrics = { FilesRead: 0, BytesRead: 0, FetchLogsRead: 0, FetchLogBytesRead: 0, FetchLogsReread: 0, PostingRowsRead: 0 };
  return perf.measure(destination === outputDir ? "index.maintenance" : "index.release",
    () => buildIndex(destination, metrics, indexedAt), metrics, result => ({ IndexRows: result.rows.length, ChangedMonths: result.changedMonths.length }));
}

async function buildIndex(destination, metrics, indexedAt = new Date().toISOString()) {
  await assertHistoryIdle(outputDir);
  const batchNames = await getBatchNames();

  metrics.BatchFolders = batchNames.length;
  assertIndexWrite(destination);
  await ensureDir(destination);

  if (batchNames.length === 0) {
    await writeIndexRows(destination, []);
    console.log("No batch folders found.");
    console.log(`Expected folder: ${batchesRoot}`);
    return { rows: [], changedMonths: [] };
  }

  const rows = [];
  const history = createBatchHistory();
  for (const batchName of batchNames) {
    const { row, fetchLogRows } = await indexBatchFolder(batchName, indexedAt, metrics);
    rows.push(row);
    if (row.IndexStatus === "OK") history.addBatch(fetchLogRows, row.BatchName);
  }

  await writeIndexRows(destination, rows);
  const { boardCount, eventCount, changedMonths } = await history.write({
    outputDir: destination,
    generatedAt: indexedAt,
    sourceBatchCount: rows.filter((row) => row.IndexStatus === "OK").length,
  });

  console.log("Batch index complete.");
  console.log(`Batches indexed: ${rows.length}`);
  console.log(`OK batches: ${rows.filter((row) => row.IndexStatus === "OK").length}`);
  console.log(`Review batches: ${rows.filter((row) => row.IndexStatus === "REVIEW").length}`);
  console.log(`Current board state: ${boardCount} boards from ${eventCount} compact fetch events.`);
  console.log("Output folder:");
  console.log(destination);
  return { rows, changedMonths };
}

async function main({ onLocked = async () => {} } = {}) {
  if (!guardedIndex()) assertSharedOwner(fromRoot());
  assertIndexWrite(outputDir);
  return withBatchMaintenance(batchesRoot, "index", async () => {
    await onLocked();
    const result = await indexBatches();
    if (process.send && process.env.FEED_RUN_ID && process.env.FEED_REFRESH_TOKEN &&
        (!process.env.PJF_LEAF_INVOCATION || process.env.PJF_LEAF_COMMANDS === '1')) {
      const metrics = { ProofFilesRead: 0, ProofBytesRead: 0 };
      try {
        await checkRefreshLock(fromRoot(), process.env.FEED_REFRESH_TOKEN);
        const digest = await perf.measure("index.maintenanceProof", () => indexOutputDigest(outputDir, metrics), metrics);
        await new Promise((resolve, reject) => process.send({ IndexOutputDigest: digest }, error => error ? reject(error) : resolve()));
      } catch (error) { console.warn("Index reuse evidence unavailable:", error.message); }
    }
    return result;
  });
}

if (require.main === module) (async () => {
  const pilot = guardedIndex() ? require('../lib/board-cooperative-pilot') : null;
  if (pilot) await pilot.enterStage('index');
  await main();
  if (pilot) await pilot.finishStage('index');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => { if (process.env.PJF_STAGE_COOPERATIVE && process.connected) process.disconnect(); });
module.exports = { main, indexBatches, writeIndexRows, indexHeaders };
