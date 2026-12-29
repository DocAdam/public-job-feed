const outbound = require("../lib/outbound-http");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const configuration = require("../config/public-feed-board-exclusions.json");
const { selectDedupedRows } = require("../lib/dedupe-select");
const {
  excludedBoards,
  filterExcludedBoards,
  getRowBoardKey,
} = require("../lib/public-feed-board-exclusions");
const { fetchAtsRows, getCandidateRows } = require("./fetch-batch-jobs");
const { selectMaintenanceBoards } = require("./maintain-board-index");
const { readBatchRows } = require("./merge-batches");
const { getSlices } = require("./export-public-slices");
const { filterKnownGoodCandidates } = require("./refresh-known-good-boards");

const excludedQueueRow = {
  PreferredCompanyName: "Jobgether",
  CompanyKey: "jobgether",
  BestATS: "Lever",
  CrawlReady: true,
  CrawlPriority: "HIGH",
  HasLever: true,
  LeverSlug: "jobgether",
  LeverURL: "https://jobs.lever.co/jobgether",
};

const eligibleQueueRow = {
  PreferredCompanyName: "Direct Employer",
  CompanyKey: "directemployer",
  BestATS: "Lever",
  CrawlReady: true,
  CrawlPriority: "HIGH",
  HasLever: true,
  LeverSlug: "direct-employer",
  LeverURL: "https://jobs.lever.co/direct-employer",
};

function feedRow(catalogSlug, company, id) {
  return {
    Source: "public-job-feed",
    ATS: "lever",
    Company: company,
    CompanyKey: company.toLowerCase().replace(/[^a-z0-9]+/g, ""),
    CatalogSlug: catalogSlug,
    RawJobId: id,
    JobKey: `lever:${id.replace(/-/g, "")}`,
    CanonicalURLKey: `https://jobs.lever.co/${catalogSlug}/${id}`,
    DuplicateGroupKey: `${company}:${id}`,
    CompanyTitleLocationKey: `${company}:technicalwriter:us`,
    Title: "Technical Writer",
    Location: "US",
    URL: `https://jobs.lever.co/${catalogSlug}/${id}`,
    WriterFitScore: 85,
    WriterFitTier: "A",
    TitleReviewBucket: "STRONG_MATCH",
    TitleReviewPriority: 1,
    ExportQualityFlag: "OK",
    RemoteStatus: "Remote",
    USRemoteEligible: true,
    SalaryDetected: false,
  };
}

async function main() {
  assert.equal(configuration.ExcludedBoards.length, 1);
  assert.equal(configuration.ExcludedBoards[0].BoardKey, "lever|jobgether");
  assert.deepEqual(Array.from(excludedBoards.keys()), ["lever|jobgether"]);
  assert.equal(getRowBoardKey(excludedQueueRow, "lever"), "lever|jobgether");

  const manualSelection = getCandidateRows(
    [excludedQueueRow, eligibleQueueRow],
    "lever",
    "HIGH",
    1,
    0
  );
  assert.deepEqual(manualSelection.map((row) => row.LeverSlug), ["direct-employer"]);

  const entries = [
    {
      BoardKey: "lever|jobgether",
      ATS: "lever",
      CatalogSlug: "jobgether",
      Company: "Jobgether",
      CompanyKey: "jobgether",
      BoardURL: "https://jobs.lever.co/jobgether",
      FetchEligible: true,
      CrawlPriority: "HIGH",
    },
    {
      BoardKey: "lever|direct-employer",
      ATS: "lever",
      CatalogSlug: "direct-employer",
      Company: "Direct Employer",
      CompanyKey: "directemployer",
      BoardURL: "https://jobs.lever.co/direct-employer",
      FetchEligible: true,
      CrawlPriority: "HIGH",
    },
  ];
  const normalSelection = selectMaintenanceBoards(entries, {}, [], {
    includeKnownGood: false,
    maxTotal: 10,
    perAtsLimits: { lever: 10 },
    now: "2026-11-28T12:00:00.000Z",
  });
  assert.deepEqual(normalSelection.entries.map((row) => row.BoardKey), ["lever|direct-employer"]);
  assert.deepEqual(normalSelection.selected.map((row) => row.BoardKey), ["lever|direct-employer"]);
  assert.equal(normalSelection.excluded.length, 1);

  const knownGood = new Map(entries.map((row) => [row.BoardKey, row]));
  const knownGoodSelection = filterKnownGoodCandidates(knownGood);
  assert.deepEqual(Array.from(knownGoodSelection.candidates.keys()), ["lever|direct-employer"]);

  const savedFetch = outbound.request;
  const requestUrls = [];
  outbound.request = async (url) => {
    requestUrls.push(String(url));
    return new Response("[]", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const fetchResult = await fetchAtsRows([excludedQueueRow, eligibleQueueRow], "lever", [], 0, 1);
    assert.equal(requestUrls.length, 1);
    assert.match(requestUrls[0], /\/direct-employer\?mode=json$/);
    assert.doesNotMatch(requestUrls[0], /\/jobgether(?:\?|$)/);
    assert.equal(fetchResult.excludedBoardCount, 1);
    assert.deepEqual(fetchResult.fetchLogRows.map((row) => row.CatalogSlug), ["direct-employer"]);
    assert.deepEqual(fetchResult.jobRows, []);
  } finally {
    outbound.request = savedFetch;
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "public-feed-board-exclusion-"));
  try {
    const batchDir = path.join(tempRoot, "saved-november-27-copy");
    await fs.mkdir(batchDir);
    const excludedRow = feedRow("jobgether", "Jobgether", "11111111-1111-1111-1111-111111111111");
    const eligibleRow = feedRow("direct-employer", "Direct Employer", "22222222-2222-2222-2222-222222222222");
    await fs.writeFile(
      path.join(batchDir, "public-job-feed-batch.json"),
      `${JSON.stringify([excludedRow, eligibleRow], null, 2)}\n`,
      "utf8"
    );

    const batchRows = await readBatchRows({ BatchFolder: batchDir, BatchName: "saved-november-27-copy" });
    assert.equal(batchRows.excludedBoardRowCount, 1);
    assert.deepEqual(batchRows.rows.map((row) => getRowBoardKey(row)), ["lever|direct-employer"]);

    const rebuiltFeed = batchRows.rows;
    assert.equal(filterExcludedBoards(rebuiltFeed).excluded.length, 0);
    assert.equal(rebuiltFeed.length, 1);

    const slices = getSlices(rebuiltFeed);
    for (const slice of slices) {
      assert.equal(filterExcludedBoards(slice.rows).excluded.length, 0, slice.name);
    }
    const top = slices.find((slice) => slice.name === "strong-matches").rows;
    const dedupedTop = selectDedupedRows(top, "deduped-top").rows;
    assert.equal(filterExcludedBoards(dedupedTop).excluded.length, 0);
    assert.deepEqual(dedupedTop.map((row) => row.CatalogSlug), ["direct-employer"]);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }

  console.log("Public feed board exclusion tests passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
