const fs = require("fs/promises");
const { createHash } = require("node:crypto");
const path = require("path");
const { rowsToCsv, writeLargeCsvFile } = require("../lib/csv");
const {
  ensureDir,
  iterateStrictLineJsonArrayFile,
  writeJsonFile,
  writeJsonObjectFile,
  writeTextFile,
  writeLargeJsonArrayFile,
} = require("../lib/files");
const {
  bucketSummaryHeaders,
  buildJobExportArtifacts,
  duplicateSummaryHeaders,
  duplicatesHeaders,
  formatCsvValue,
  mergedPublicFeedHeaders,
  qualitySummaryHeaders,
  remoteSummaryHeaders,
  salarySummaryHeaders,
  writerFitSummaryHeaders,
} = require("../lib/job-export");
const { normalizeTitle, parseJobTitlesMarkdown } = require("../lib/job-titles");
const { hash, batchFiles, readEvidence, shaFile, processingRules, receiptName, regularFile, selectBatches, supportedAts } = require("../lib/feed-release-evidence");
const { leaf, replayContext } = require("../lib/replay-input");
const { cleanText, parseDateTime, getBoardKey, getLatestLiveFetchByBoard, updateLatestLiveFetchByBoard, isLiveFetch } = require("../lib/batch-history");
const { filterExcludedBoards } = require("../lib/public-feed-board-exclusions");


const mergedSummaryHeaders = [
  "GeneratedAt",
  "ATS",
  "SupportedATS",
  "ATSIncluded",
  "BatchCount",
  "TotalRows",
  "UniqueCompanies",
  "UniqueTitles",
  "ExportOKCount",
  "ExportReviewCount",
  "ExportBadRowCount",
  "PossibleDuplicateCount",
  "DuplicateGroupCount",
  "StrongMatchCount",
  "PossibleMatchCount",
  "AdjacentCount",
  "LowSignalCount",
  "IgnoreForNowCount",
  "RemoteCount",
  "HybridCount",
  "OnsiteCount",
  "UnknownRemoteStatusCount",
  "USRemoteEligibleTrueCount",
  "SalaryDetectedCount",
  "WriterFitACount",
  "WriterFitBCount",
  "WriterFitCCount",
  "WriterFitDCount",
  "WriterFitFCount",
  "AverageWriterFitScore",
  "MaxWriterFitScore",
  "WriterFitGuardrailAppliedCount",
  "WriterFitPenaltyAppliedCount",
  "DemotedHighScoreCount",
];

const mergedDuplicatesHeaders = [
  "SourceBatch",
  "SourceATSCount",
  "CrossATSDuplicate",
  "CrossATSDuplicateATSList",
  ...duplicatesHeaders,
];
const atsSummaryHeaders = [
  "ATS",
  "Rows",
  "UniqueCompanies",
  "UniqueTitles",
  "ExportOKCount",
  "ExportReviewCount",
  "ExportBadRowCount",
  "WriterFitACount",
  "WriterFitBCount",
  "WriterFitCCount",
  "WriterFitDCount",
  "WriterFitFCount",
  "RemoteCount",
  "USRemoteEligibleTrueCount",
  "SalaryDetectedCount",
  "PossibleDuplicateCount",
  "CrossATSDuplicateCount",
];

function selectRow(headers, row) {
  const selected = {};

  for (const header of headers) {
    selected[header] = row[header];
  }

  return selected;
}

function getOutputPaths(outputDir) {
  return {
    publicFeedCsv: path.join(outputDir, "public-job-feed-merged.csv"),
    publicFeedJson: path.join(outputDir, "public-job-feed-merged.json"),
    summaryCsv: path.join(outputDir, "public-job-feed-merged-summary.csv"),
    summaryJson: path.join(outputDir, "public-job-feed-merged-summary.json"),
    duplicatesCsv: path.join(outputDir, "public-job-feed-merged-duplicates.csv"),
    qualitySummaryCsv: path.join(outputDir, "public-job-feed-merged-quality-summary.csv"),
    qualitySummaryJson: path.join(outputDir, "public-job-feed-merged-quality-summary.json"),
    titleBucketSummaryCsv: path.join(outputDir, "public-job-feed-merged-title-bucket-summary.csv"),
    titleBucketSummaryJson: path.join(outputDir, "public-job-feed-merged-title-bucket-summary.json"),
    remoteSummaryCsv: path.join(outputDir, "public-job-feed-merged-remote-summary.csv"),
    remoteSummaryJson: path.join(outputDir, "public-job-feed-merged-remote-summary.json"),
    salarySummaryCsv: path.join(outputDir, "public-job-feed-merged-salary-summary.csv"),
    salarySummaryJson: path.join(outputDir, "public-job-feed-merged-salary-summary.json"),
    writerFitSummaryCsv: path.join(outputDir, "public-job-feed-merged-writer-fit-summary.csv"),
    writerFitSummaryJson: path.join(outputDir, "public-job-feed-merged-writer-fit-summary.json"),
    duplicateSummaryCsv: path.join(outputDir, "public-job-feed-merged-duplicate-summary.csv"),
    duplicateSummaryJson: path.join(outputDir, "public-job-feed-merged-duplicate-summary.json"),
    atsSummaryCsv: path.join(outputDir, "public-job-feed-merged-ats-summary.csv"),
    atsSummaryJson: path.join(outputDir, "public-job-feed-merged-ats-summary.json"),
  };
}

function getPublicLatestPaths(publicRoot) {
  return {
    publicFeedCsv: path.join(publicRoot, "public-job-feed-latest.csv"),
    publicFeedJson: path.join(publicRoot, "public-job-feed-latest.json"),
    summaryCsv: path.join(publicRoot, "public-job-feed-latest-summary.csv"),
    summaryJson: path.join(publicRoot, "public-job-feed-latest-summary.json"),
  };
}

function getUniqueCount(rows, field, normalizer) {
  return new Set(
    rows
      .map((row) => (normalizer ? normalizer(row[field]) : row[field]))
      .map((value) => (value === null || value === undefined ? "" : String(value).trim()))
      .filter(Boolean)
  ).size;
}

function average(values) {
  if (values.length === 0) {
    return 0;
  }

  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
}

function maxValue(values, fallback = "") {
  let max = -Infinity;

  for (const value of values) {
    if (value > max) {
      max = value;
    }
  }

  return max === -Infinity ? fallback : max;
}

function getAtsIncluded(jobRows) {
  return Array.from(new Set(jobRows.map((row) => String(row.ATS || "").toLowerCase()).filter(Boolean)))
    .sort((a, b) => supportedAts.indexOf(a) - supportedAts.indexOf(b))
    .join("|");
}

function createMergedSummary(ats, batchCount, jobRows, duplicateSummary, generatedAt) {
  return {
    GeneratedAt: generatedAt,
    ATS: ats,
    SupportedATS: supportedAts.join("|"),
    ATSIncluded: getAtsIncluded(jobRows),
    BatchCount: batchCount,
    TotalRows: jobRows.length,
    UniqueCompanies: getUniqueCount(jobRows, "CompanyKey") || getUniqueCount(jobRows, "Company"),
    UniqueTitles: getUniqueCount(jobRows, "Title", normalizeTitle),
    ExportOKCount: jobRows.filter((row) => row.ExportQualityFlag === "OK").length,
    ExportReviewCount: jobRows.filter((row) => row.ExportQualityFlag === "REVIEW").length,
    ExportBadRowCount: jobRows.filter((row) => row.ExportQualityFlag === "BAD_ROW").length,
    PossibleDuplicateCount: duplicateSummary.PossibleDuplicateCount,
    DuplicateGroupCount: duplicateSummary.DuplicateGroupCount,
    StrongMatchCount: jobRows.filter((row) => row.TitleReviewBucket === "STRONG_MATCH").length,
    PossibleMatchCount: jobRows.filter((row) => row.TitleReviewBucket === "POSSIBLE_MATCH").length,
    AdjacentCount: jobRows.filter((row) => row.TitleReviewBucket === "ADJACENT").length,
    LowSignalCount: jobRows.filter((row) => row.TitleReviewBucket === "LOW_SIGNAL").length,
    IgnoreForNowCount: jobRows.filter((row) => row.TitleReviewBucket === "IGNORE_FOR_NOW").length,
    RemoteCount: jobRows.filter((row) => row.RemoteStatus === "Remote").length,
    HybridCount: jobRows.filter((row) => row.RemoteStatus === "Hybrid").length,
    OnsiteCount: jobRows.filter((row) => row.RemoteStatus === "Onsite").length,
    UnknownRemoteStatusCount: jobRows.filter((row) => row.RemoteStatus === "Unknown").length,
    USRemoteEligibleTrueCount: jobRows.filter((row) => row.USRemoteEligible === true).length,
    SalaryDetectedCount: jobRows.filter((row) => row.SalaryDetected).length,
    WriterFitACount: jobRows.filter((row) => row.WriterFitTier === "A").length,
    WriterFitBCount: jobRows.filter((row) => row.WriterFitTier === "B").length,
    WriterFitCCount: jobRows.filter((row) => row.WriterFitTier === "C").length,
    WriterFitDCount: jobRows.filter((row) => row.WriterFitTier === "D").length,
    WriterFitFCount: jobRows.filter((row) => row.WriterFitTier === "F").length,
    AverageWriterFitScore: average(jobRows.map((row) => Number(row.WriterFitScore) || 0)),
    MaxWriterFitScore: maxValue(jobRows.map((row) => Number(row.WriterFitScore) || 0), 0),
    WriterFitGuardrailAppliedCount: jobRows.filter((row) => row.WriterFitGuardrailApplied).length,
    WriterFitPenaltyAppliedCount: jobRows.filter((row) => row.WriterFitPenaltySignals).length,
    DemotedHighScoreCount: jobRows.filter(
      (row) =>
        (row.WriterFitGuardrailApplied || row.WriterFitPenaltySignals) && (Number(row.WriterFitBaseScore) || 0) >= 75
    ).length,
  };
}

function createMergedDuplicateRows(jobRows) {
  return jobRows
    .filter((row) => row.PossibleDuplicate)
    .map((row) => ({
      SourceBatch: row.SourceBatch,
      SourceATSCount: row.SourceATSCount,
      CrossATSDuplicate: row.CrossATSDuplicate,
      CrossATSDuplicateATSList: row.CrossATSDuplicateATSList,
      DuplicateGroupKey: row.DuplicateGroupKey,
      DuplicateReason: row.DuplicateReason,
      Company: row.Company,
      Title: row.Title,
      Location: row.Location,
      URL: row.URL,
      ATS: row.ATS,
      RawJobId: row.RawJobId,
    }))
    .sort(
      (a, b) =>
        a.DuplicateGroupKey.localeCompare(b.DuplicateGroupKey) ||
        a.SourceBatch.localeCompare(b.SourceBatch) ||
        a.Company.localeCompare(b.Company) ||
        a.Title.localeCompare(b.Title)
    );
}

function addToSetMap(map, key, value) {
  if (!key || !value) {
    return;
  }

  if (!map.has(key)) {
    map.set(key, new Set());
  }

  map.get(key).add(value);
}

function getSortedAtsList(values) {
  return Array.from(values).sort((a, b) => supportedAts.indexOf(a) - supportedAts.indexOf(b));
}

function addCrossAtsFields(jobRows) {
  const atsByCompanyTitleLocation = new Map();
  const atsByCanonicalUrl = new Map();

  for (const row of jobRows) {
    const ats = String(row.ATS || "").toLowerCase();
    addToSetMap(atsByCompanyTitleLocation, row.CompanyTitleLocationKey, ats);
    addToSetMap(atsByCanonicalUrl, row.CanonicalURLKey, ats);
  }

  for (const row of jobRows) {
    const atsValues = new Set();
    const companyTitleLocationAts = atsByCompanyTitleLocation.get(row.CompanyTitleLocationKey);
    const canonicalUrlAts = atsByCanonicalUrl.get(row.CanonicalURLKey);

    if (companyTitleLocationAts) {
      for (const ats of companyTitleLocationAts) atsValues.add(ats);
    }

    if (canonicalUrlAts) {
      for (const ats of canonicalUrlAts) atsValues.add(ats);
    }

    if (atsValues.size === 0 && row.ATS) {
      atsValues.add(String(row.ATS).toLowerCase());
    }

    const atsList = getSortedAtsList(atsValues);
    const crossAtsDuplicate = Boolean(row.PossibleDuplicate && atsList.length > 1);

    row.SourceATSCount = atsList.length || 1;
    row.CrossATSDuplicate = crossAtsDuplicate;
    row.CrossATSDuplicateATSList = crossAtsDuplicate ? atsList.join(" | ") : "";
  }

  return jobRows;
}

function createAtsSummaryRows(jobRows) {
  return supportedAts
    .map((ats) => {
      const rows = jobRows.filter((row) => String(row.ATS || "").toLowerCase() === ats);

      return {
        ATS: ats,
        Rows: rows.length,
        UniqueCompanies: getUniqueCount(rows, "CompanyKey") || getUniqueCount(rows, "Company"),
        UniqueTitles: getUniqueCount(rows, "Title", normalizeTitle),
        ExportOKCount: rows.filter((row) => row.ExportQualityFlag === "OK").length,
        ExportReviewCount: rows.filter((row) => row.ExportQualityFlag === "REVIEW").length,
        ExportBadRowCount: rows.filter((row) => row.ExportQualityFlag === "BAD_ROW").length,
        WriterFitACount: rows.filter((row) => row.WriterFitTier === "A").length,
        WriterFitBCount: rows.filter((row) => row.WriterFitTier === "B").length,
        WriterFitCCount: rows.filter((row) => row.WriterFitTier === "C").length,
        WriterFitDCount: rows.filter((row) => row.WriterFitTier === "D").length,
        WriterFitFCount: rows.filter((row) => row.WriterFitTier === "F").length,
        RemoteCount: rows.filter((row) => row.RemoteStatus === "Remote").length,
        USRemoteEligibleTrueCount: rows.filter((row) => row.USRemoteEligible === true).length,
        SalaryDetectedCount: rows.filter((row) => row.SalaryDetected).length,
        PossibleDuplicateCount: rows.filter((row) => row.PossibleDuplicate).length,
        CrossATSDuplicateCount: rows.filter((row) => row.CrossATSDuplicate).length,
      };
    })
    .filter((row) => row.Rows > 0);
}

function keepFreshBoardRow(row, latestLiveFetchByBoard, sourceBatch = row.SourceBatch) {
  const key = getBoardKey(row);
  const latestFetch = key ? latestLiveFetchByBoard.get(key) : null;
  if (!latestFetch) {
    return true;
  }

  const latestStatus = cleanText(latestFetch.Status).toLowerCase();
  if (latestStatus === "empty") {
    return parseDateTime(row.FetchedAt) > parseDateTime(latestFetch.FetchedAt);
  }

  if (latestStatus === "success") {
    return cleanText(sourceBatch) === cleanText(latestFetch.SourceBatch);
  }

  return true;
}

function filterSupersededBoardRows(rows, fetchLogRows) {
  const latestLiveFetchByBoard = getLatestLiveFetchByBoard(fetchLogRows);
  const filteredRows = rows.filter((row) => keepFreshBoardRow(row, latestLiveFetchByBoard));
  return {
    rows: filteredRows,
    removedCount: rows.length - filteredRows.length,
    refreshedBoardCount: latestLiveFetchByBoard.size,
  };
}

async function readBatchFeed(batch, expected) {
  const feedPath = path.join(batch.BatchFolder, "public-job-feed-batch.json");
  const { bytes, digest } = await readEvidence(feedPath, expected);
  const rows = JSON.parse(bytes);
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== "object" || Array.isArray(row) ||
      (batch.ATS && cleanText(row.ATS).toLowerCase() !== cleanText(batch.ATS).toLowerCase()))) {
    throw new Error("Invalid batch feed or provider: " + feedPath);
  }
  if (batch.PublicFeedRows !== undefined && rows.length !== batch.PublicFeedRows) throw new Error("Batch row count mismatch: " + batch.BatchName);
  return { rows, digest };
}

async function readBatchRows(batch, latestLiveFetchByBoard = null, expected, expectedBoards = new Set()) {
  const { rows, digest } = await readBatchFeed(batch, expected);
  const selectedRows = [];
  for (const row of rows) {
    const board = getBoardKey(row);
    const observation = latestLiveFetchByBoard?.get(board);
    if (observation?.SourceBatch === batch.BatchName && observation.Status === "empty" &&
        parseDateTime(observation.FetchedAt) === parseDateTime(row.FetchedAt)) throw new Error("Empty observation has a saved posting: " + board);
    expectedBoards.delete(board);
    if (latestLiveFetchByBoard && !keepFreshBoardRow(row, latestLiveFetchByBoard, batch.BatchName)) {
      continue;
    }

    row.SourceBatch = batch.BatchName;
    selectedRows.push(row);
  }

  if (expectedBoards.size) throw new Error("Successful board has no saved postings: " + [...expectedBoards].join(", "));
  const exclusion = filterExcludedBoards(selectedRows);
  return {
    digest,
    rows: exclusion.included,
    originalRowCount: rows.length,
    excludedBoardRowCount: exclusion.excluded.length,
  };
}

function isLargeCsvWriteError(error) {
  return error instanceof RangeError || /invalid string length/i.test(error.message || "");
}

async function writeMergedOutputs(
  outputPaths,
  jobRows,
  summary,
  artifacts,
  duplicateRows,
  atsSummaryRows,
  skipJson,
  skipCsv,
  writeFullFeed = true
) {
  const canonical = writeFullFeed
    ? await writeCanonicalFiles(outputPaths, jobRows, summary, skipJson, skipCsv)
    : null;
  if (!writeFullFeed) {
    await writeTextFile(outputPaths.summaryCsv, rowsToCsv(mergedSummaryHeaders, [summary]));
    await writeJsonObjectFile(outputPaths.summaryJson, summary);
  }
  await writeLargeCsvFile(outputPaths.duplicatesCsv, duplicateRows, mergedDuplicatesHeaders, formatCsvValue);
  await writeTextFile(outputPaths.qualitySummaryCsv, rowsToCsv(qualitySummaryHeaders, artifacts.qualitySummaryRows));
  await writeJsonFile(outputPaths.qualitySummaryJson, artifacts.qualitySummaryRows);
  await writeTextFile(
    outputPaths.titleBucketSummaryCsv,
    rowsToCsv(bucketSummaryHeaders, artifacts.bucketSummaryRows)
  );
  await writeJsonFile(outputPaths.titleBucketSummaryJson, artifacts.bucketSummaryRows);
  await writeTextFile(outputPaths.remoteSummaryCsv, rowsToCsv(remoteSummaryHeaders, artifacts.remoteSummaryRows));
  await writeJsonFile(outputPaths.remoteSummaryJson, artifacts.remoteSummaryRows);
  await writeTextFile(outputPaths.salarySummaryCsv, rowsToCsv(salarySummaryHeaders, artifacts.salarySummaryRows));
  await writeJsonFile(outputPaths.salarySummaryJson, artifacts.salarySummaryRows);
  await writeTextFile(
    outputPaths.writerFitSummaryCsv,
    rowsToCsv(writerFitSummaryHeaders, artifacts.writerFitSummaryRows)
  );
  await writeJsonFile(outputPaths.writerFitSummaryJson, artifacts.writerFitSummaryRows);
  await writeTextFile(
    outputPaths.duplicateSummaryCsv,
    rowsToCsv(duplicateSummaryHeaders, [artifacts.duplicateSummary])
  );
  await writeJsonFile(outputPaths.duplicateSummaryJson, artifacts.duplicateSummary);
  await writeTextFile(outputPaths.atsSummaryCsv, rowsToCsv(atsSummaryHeaders, atsSummaryRows));
  await writeJsonFile(outputPaths.atsSummaryJson, atsSummaryRows);
  return canonical;
}

async function replaceWithRelativeSymlink(linkPath, targetPath) {
  const relativeTarget = path.relative(path.dirname(linkPath), targetPath);
  await fs.rm(linkPath, { force: true });
  await fs.symlink(relativeTarget, linkPath);
}

async function linkMergedCurrentFeed(outputPaths, skipJson, skipCsv, publicRoot) {
  const publicPaths = getPublicLatestPaths(publicRoot);
  if (!skipCsv) await replaceWithRelativeSymlink(outputPaths.publicFeedCsv, publicPaths.publicFeedCsv);
  if (!skipJson) await replaceWithRelativeSymlink(outputPaths.publicFeedJson, publicPaths.publicFeedJson);
}

async function writeCanonicalFiles(paths, jobRows, summary, skipJson, skipCsv) {
  const digests = {};
  if (!skipCsv) {
    const digest = createHash("sha256");
    await writeLargeCsvFile(paths.publicFeedCsv, jobRows, mergedPublicFeedHeaders, formatCsvValue, digest);
    digests[path.basename(paths.publicFeedCsv)] = digest.digest("hex");
  }
  if (!skipJson) {
    const digest = createHash("sha256");
    await writeLargeJsonArrayFile(paths.publicFeedJson, jobRows, row => selectRow(mergedPublicFeedHeaders, row), digest);
    digests[path.basename(paths.publicFeedJson)] = digest.digest("hex");
  }
  const csv = rowsToCsv(mergedSummaryHeaders, [summary]);
  const json = JSON.stringify(summary, null, 2) + "\n";
  await writeTextFile(paths.summaryCsv, csv);
  await writeTextFile(paths.summaryJson, json);
  digests[path.basename(paths.summaryCsv)] = hash(csv);
  digests[path.basename(paths.summaryJson)] = hash(json);
  return digests;
}

function verifyCanonicalOutputs(emitted, saved) {
  for (const [name, digest] of Object.entries(emitted)) {
    if (saved[name] !== digest) throw new Error("Canonical output differs from producer: " + name);
  }
}

async function mergeBatches(context) {
  const { ats, generatedAt, batchIndexPath, batchesRoot, outputDir, titlesPath, includeReview, skipJson, skipCsv, publicRoot } = context;
  const rules = await processingRules();
  const index = await readEvidence(batchIndexPath);
  const selectedBatches = selectBatches(JSON.parse(index.bytes), ats);
  const inputs = { Index: batchIndexPath, IndexSHA256: index.digest, Batches: [] };
  const outputPaths = getOutputPaths(outputDir);
  const titles = await readEvidence(titlesPath);
  const titleRecords = parseJobTitlesMarkdown(titles.bytes.toString("utf8"));
  inputs.Titles = { File: titlesPath, SHA256: titles.digest };
  const names = new Set();
  const latestLiveFetchByBoard = new Map();
  let mergedRows = [];
  let excludedBoardRowCount = 0;
  for (const batch of selectedBatches) {
    const name = leaf(batch.BatchName);
    if (!Number.isSafeInteger(batch.PublicFeedRows) || batch.PublicFeedRows < 0) throw new Error("Invalid indexed count: " + name);
    if (names.has(name)) throw new Error("Duplicate batch: " + name);
    names.add(name);
    batch.BatchFolder = path.join(batchesRoot, name);
    const evidence = { BatchName: name, ATS: batch.ATS, GeneratedAt: batch.GeneratedAt || null,
      PreviouslyHashed: Boolean(batch.SourceSHA256), SHA256: {} };
    for (const file of batchFiles) {
      const filePath = path.join(batch.BatchFolder, file);
      const expected = batch.SourceSHA256?.[file];
      if (batch.SourceSHA256 && !expected) throw new Error("Missing index digest: " + filePath);
      if (file === batchFiles[2]) continue;
      const { bytes, digest } = await readEvidence(filePath, expected);
      evidence.SHA256[file] = digest;
      const data = JSON.parse(bytes);
      if (file === batchFiles[0]) {
        if (!data || Array.isArray(data) || typeof data !== "object" ||
            (data.JobsFetched !== undefined && data.JobsFetched !== batch.PublicFeedRows) ||
            (data.ATS && cleanText(data.ATS).toLowerCase() !== cleanText(batch.ATS).toLowerCase())) throw new Error("Invalid batch summary: " + filePath);
      } else {
        if (!Array.isArray(data) || data.some(row => !row || !row.Status ||
            (isLiveFetch(row) && (!getBoardKey(row) || !Number.isFinite(Date.parse(row.FetchedAt)) ||
             (cleanText(row.Status).toLowerCase() === "empty" && (Number(row.JobCount) > 0 || Number(row.JobsFound) > 0)) ||
             cleanText(row.ATS).toLowerCase() !== cleanText(batch.ATS).toLowerCase())))) throw new Error("Invalid batch log: " + filePath);
        if (!batch.PublicFeedRows && data.some(row => row.Status === "success")) throw new Error("Successful board has no saved postings: " + name);
        updateLatestLiveFetchByBoard(latestLiveFetchByBoard, data, name);
      }
    }
    inputs.Batches.push(evidence);
  }
  if (!latestLiveFetchByBoard.size) throw new Error("No successful or confirmed empty board evidence");
  const successBoards = new Map();
  for (const [board, observation] of latestLiveFetchByBoard) {
    if (cleanText(observation.Status).toLowerCase() !== "success") continue;
    if (!successBoards.has(observation.SourceBatch)) successBoards.set(observation.SourceBatch, new Set());
    successBoards.get(observation.SourceBatch).add(board);
  }
  const latestBatchNames = new Set(
    Array.from(latestLiveFetchByBoard.values(), (row) => cleanText(row.SourceBatch)).filter(Boolean)
  );
  const batchesToRead = selectedBatches.filter(
    (batch) => latestBatchNames.has(batch.BatchName) || Number(batch.ExportBadRowCount || 0) > 0
  );
  const indexedRowCount = selectedBatches.reduce((sum, batch) => sum + Number(batch.PublicFeedRows || 0), 0);

  console.log(
    `Freshness prefilter: reading ${batchesToRead.length}/${selectedBatches.length} batches that can contribute current rows.`
  );

  const contributing = new Set(batchesToRead);
  for (const [position, batch] of selectedBatches.entries()) {
    const file = batchFiles[2];
    const expected = batch.SourceSHA256?.[file];
    const evidence = inputs.Batches[position];
    if (!contributing.has(batch)) {
      const filePath = path.join(batch.BatchFolder, file);
      await regularFile(filePath);
      evidence.SHA256[file] = expected ? await shaFile(filePath) : (await readBatchFeed(batch)).digest;
      if (expected && evidence.SHA256[file] !== expected) throw new Error("Input digest changed: " + filePath);
      continue;
    }
    const batchRows = await readBatchRows(batch, latestLiveFetchByBoard, expected, successBoards.get(batch.BatchName));
    evidence.SHA256[file] = batchRows.digest;
    excludedBoardRowCount += batchRows.excludedBoardRowCount;
    for (const row of batchRows.rows) mergedRows.push(row);
  }

  const freshnessFilter = {
    removedCount: Math.max(0, indexedRowCount - mergedRows.length - excludedBoardRowCount),
    refreshedBoardCount: latestLiveFetchByBoard.size,
  };

  if (!includeReview) {
    mergedRows = mergedRows.filter((row) => row.ExportQualityFlag === "OK");
  }

  context.onInputsVerified?.();
  const curated = await context.curated(titleRecords, generatedAt);
  inputs.Curated = curated.evidence;
  mergedRows.push(...curated.rows);
  console.log(`Approved curated submissions included: ${curated.rows.length}`);

  const finalExclusion = filterExcludedBoards(mergedRows);
  mergedRows = finalExclusion.included;
  excludedBoardRowCount += finalExclusion.excluded.length;

  if (publicRoot) await ensureDir(outputDir);
  else await fs.mkdir(outputDir, { mode: 0o700 });

  const artifacts = buildJobExportArtifacts(mergedRows, [], titleRecords, generatedAt, {
    includePublicFeedRows: false,
    cleanDisplayTitles: true,
  });
  artifacts.jobRows = addCrossAtsFields(artifacts.jobRows);
  const duplicateRows = createMergedDuplicateRows(artifacts.jobRows);
  const atsSummaryRows = createAtsSummaryRows(artifacts.jobRows);
  const summary = createMergedSummary(
    ats,
    selectedBatches.length,
    artifacts.jobRows,
    artifacts.duplicateSummary,
    generatedAt
  );

  let canonicalDigests;
  try {
    canonicalDigests = await writeMergedOutputs(
      outputPaths,
      artifacts.jobRows,
      summary,
      artifacts,
      duplicateRows,
      atsSummaryRows,
      skipJson,
      skipCsv,
      !publicRoot
    );

    if (publicRoot) {
      canonicalDigests = await writeCanonicalFiles(getPublicLatestPaths(publicRoot), artifacts.jobRows, summary, skipJson, skipCsv);
      await linkMergedCurrentFeed(outputPaths, skipJson, skipCsv, publicRoot);
    }
  } catch (error) {
    if (isLargeCsvWriteError(error)) {
      console.error("Large CSV output failed. Use streaming CSV support or rerun with --skip-csv true.");
    } else if (/heap|memory|string/i.test(error.message || "")) {
      console.error("Large output failed. Try rerunning with --skip-json true or --skip-csv true.");
    }
    throw error;
  }

  console.log("Batch merge complete.");
  console.log(`ATS: ${ats}`);
  console.log(`Batches merged: ${selectedBatches.length}`);
  console.log(`Boards with latest success/empty fetch: ${freshnessFilter.refreshedBoardCount}`);
  console.log(`Superseded older board rows removed: ${freshnessFilter.removedCount}`);
  console.log(`Configured board rows excluded: ${excludedBoardRowCount}`);
  console.log(`Rows merged: ${artifacts.jobRows.length}`);
  console.log(`Possible duplicates: ${artifacts.duplicateSummary.PossibleDuplicateCount}`);
  console.log(`Duplicate groups: ${artifacts.duplicateSummary.DuplicateGroupCount}`);
  console.log(`ATS included: ${summary.ATSIncluded}`);
  if (skipJson) {
    console.log("Large row JSON outputs were skipped because --skip-json true was provided.");
  }
  if (skipCsv) {
    console.log("Large row CSV outputs were skipped because --skip-csv true was provided.");
  }
  console.log("Output folder:", outputDir);
  if (JSON.stringify(rules) !== JSON.stringify(await processingRules())) throw new Error("Merge rules changed during processing");
  return { canonicalDigests, RunId: context.runId, Inputs: inputs, FeedGeneratedAt: generatedAt, RowCount: summary.TotalRows,
    Rules: rules, Options: { ats, includeReview, skipJson, skipCsv } };
}

async function main(args = process.argv.slice(2)) {
  const context = await replayContext(args);
  const { canonicalDigests, ...result } = await mergeBatches(context);
  const outputs = {};
  const canonicalJson = getOutputPaths(context.outputDir).publicFeedJson;
  for (const name of await fs.readdir(context.outputDir)) {
    const file = path.join(context.outputDir, name);
    if (file === canonicalJson) {
      const digest = createHash("sha256");
      for await (const _row of iterateStrictLineJsonArrayFile(file, { expectedRows: result.RowCount, digest })) {
        // Validate the candidate in the receipt's existing hash pass.
      }
      outputs[name] = digest.digest("hex");
    } else {
      outputs[name] = await shaFile(file);
    }
  }
  verifyCanonicalOutputs(canonicalDigests, outputs);
  const receipt = path.join(context.outputDir, receiptName);
  await writeJsonFile(receipt + ".tmp", { ...result, State: "CANDIDATE", Destination: context.outputDir, Outputs: outputs });
  await fs.rename(receipt + ".tmp", receipt);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  filterSupersededBoardRows,
  getLatestLiveFetchByBoard,
  keepFreshBoardRow,
  main,
  mergeBatches,
  verifyCanonicalOutputs,
  readBatchRows,
  updateLatestLiveFetchByBoard,
};
