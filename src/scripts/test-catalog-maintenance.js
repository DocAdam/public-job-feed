const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { refreshCatalogSources } = require("../lib/catalog-refresh");
const { buildBoardCatalog, diffBoardEntries } = require("../lib/board-registry");
const { selectBoards, syncBoardState, updateBoardState } = require("../lib/board-state");
const { nullableNumber } = require("../lib/number");
const { detectSalary } = require("../lib/salary-detect");
const { getICIMSFetchUrl, parseICIMSJobs } = require("../lib/ats/icims");
const { getWorkdayFetchUrl } = require("../lib/ats/workday");
const { countCsvRows } = require("./test-release");
const { getLatestLiveFetchByBoard, keepFreshBoardRow } = require("./merge-batches");
const { fetchAtsGroups } = require("./maintain-board-index");
const { withBatchRun } = require("../lib/batch-run");
const { LOCK_NAME, withBatchMaintenance } = require("../lib/batch-maintenance");

function response(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: status === 200 ? "OK" : "Error",
    text: async () => body,
    headers: { get: (name) => headers[String(name).toLowerCase()] || null },
  };
}

function queueRow(company, slug) {
  return {
    CompanyKey: company.toLowerCase(),
    PreferredCompanyName: company,
    ATSList: ["ashby"],
    HasAshby: true,
    AshbySlug: slug,
    AshbyURL: `https://jobs.ashbyhq.com/${slug}`,
    BestATS: "Ashby",
    CrawlReady: true,
    CrawlPriority: "HIGH",
  };
}

async function testCatalogFallbacks(tempDir) {
  const rawDir = path.join(tempDir, "raw");
  const manifestPath = path.join(tempDir, "manifest.json");
  const sources = [{ ats: "test", filename: "test.json", url: "https://example.test/catalog" }];
  const baseOptions = {
    sources,
    rawDir,
    manifestPath,
    timeoutMs: 1000,
    maximumDropRatio: 0.2,
    allowLargeDrop: false,
    force: false,
    strict: false,
  };
  const initialRows = Array.from({ length: 10 }, (_, index) => ({ slug: `company-${index}` }));
  let manifest = await refreshCatalogSources({
    ...baseOptions,
    fetchImpl: async () => response(200, JSON.stringify(initialRows), { etag: "one" }),
  });
  assert.equal(manifest.RefreshStatus, "complete");
  assert.equal(manifest.Sources[0].Status, "updated");
  assert.equal(JSON.parse(await fs.readFile(path.join(rawDir, "test.json"), "utf8")).length, 10);

  manifest = await refreshCatalogSources({
    ...baseOptions,
    fetchImpl: async () => response(200, "not json"),
  });
  assert.equal(manifest.RefreshStatus, "partial");
  assert.equal(manifest.Sources[0].Status, "fallback");
  assert.equal(JSON.parse(await fs.readFile(path.join(rawDir, "test.json"), "utf8")).length, 10);

  manifest = await refreshCatalogSources({
    ...baseOptions,
    fetchImpl: async () => response(200, JSON.stringify([{ slug: "only-one" }])),
  });
  assert.equal(manifest.Sources[0].Status, "fallback");
  assert.match(manifest.Sources[0].Error, /row count fell/);
  assert.equal(JSON.parse(await fs.readFile(path.join(rawDir, "test.json"), "utf8")).length, 10);
}

function testKeyDiffAndState() {
  const previous = [queueRow("Zulu", "zulu")];
  const next = [queueRow("Alpha", "alpha"), queueRow("Zulu", "zulu")];
  const diff = diffBoardEntries(previous, next);
  assert.deepEqual(diff.AddedBoards.map((row) => row.BoardKey), ["ashby|alpha"]);
  assert.equal(diff.RetainedBoardCount, 1);

  const now = "2026-07-14T12:00:00.000Z";
  let state = syncBoardState(next, {}, [], now);
  const selected = selectBoards(state, { keys: ["ashby|alpha"], maxTotal: 10, now });
  assert.deepEqual(selected.map((row) => row.BoardKey), ["ashby|alpha"]);
  state = updateBoardState(
    state,
    [
      {
        ATS: "ashby",
        CatalogSlug: "alpha",
        Status: "success",
        JobCount: 1,
        FetchedAt: now,
        Error: "",
      },
    ],
    [{ ATS: "ashby", CatalogSlug: "alpha", WriterFitTier: "C" }],
    now
  );
  const alpha = state.Boards.find((row) => row.BoardKey === "ashby|alpha");
  assert.equal(alpha.CoverageStatus, "JOBS_FOUND");
  assert.equal(alpha.JobCount, 1);
  assert.ok(Date.parse(alpha.NextCheckAt) > Date.parse(now));
  assert.equal(
    selectBoards(state, { keys: ["ashby|alpha"], keysUnattemptedOnly: true, maxTotal: 10, now }).length,
    0
  );

  const goodMatchAt = "2026-07-14T13:00:00.000Z";
  state = updateBoardState(
    state,
    [
      {
        ATS: "ashby",
        CatalogSlug: "alpha",
        Status: "success",
        JobCount: 1,
        FetchedAt: goodMatchAt,
        Error: "",
      },
    ],
    [{ ATS: "ashby", CatalogSlug: "alpha", WriterFitTier: "A" }],
    goodMatchAt
  );
  assert.equal(alpha.CoverageStatus, "GOOD_MATCHES_FOUND");
  assert.equal(alpha.GoodMatchCount, 1);

  const workdayCatalog = buildBoardCatalog(
    [
      { ATS: "workday", CatalogSlug: "example|wd1|careers", CatalogValue: "example|wd1|careers" },
      { ATS: "workday", CatalogSlug: "example|wd1|students", CatalogValue: "example|wd1|students" },
    ],
    [],
    now
  );
  assert.deepEqual(
    workdayCatalog.map((row) => row.BoardKey),
    ["workday|example|wd1|careers", "workday|example|wd1|students"]
  );
}

function testCorrectnessFixtures() {
  assert.equal(nullableNumber(""), null);
  assert.equal(nullableNumber("0"), 0);
  const nebius = detectSalary({
    Description: "<strong>Base Compensation Range</strong><span>$150,000</span><span> - </span><span>$187,500 USD</span>",
  });
  assert.equal(nebius.SalaryDetected, true);
  assert.equal(nebius.SalaryMin, 150000);
  assert.equal(nebius.SalaryMax, 187500);
  const stripe = detectSalary({ Description: "The annual US base range is $135,800 - $203,800." });
  assert.equal(stripe.SalaryDetected, true);
  assert.equal(stripe.SalaryMin, 135800);
  assert.equal(stripe.SalaryMax, 203800);
  assert.equal(
    getWorkdayFetchUrl("23andme|wd5|23"),
    "https://23andme.wd5.myworkdayjobs.com/wday/cxs/23andme/23/jobs"
  );
  assert.match(getICIMSFetchUrl("horizon"), /^https:\/\/careers-horizon\.icims\.com\/jobs\/search/);
  const icimsJobs = parseICIMSJobs(`
    <li class="iCIMS_JobCardItem"><div class="header left"><span class="sr-only">Job Locations</span><span>US-Remote</span></div>
    <div class="title"><a href="https://careers-example.icims.com/jobs/123/technical-writer/job?in_iframe=1"><h3>Technical Writer</h3></a></div>
    <div class="description">Write API documentation &amp; guides.</div></li>`);
  assert.equal(icimsJobs.length, 1);
  assert.equal(icimsJobs[0].title, "Technical Writer");
  assert.equal(icimsJobs[0].location, "US-Remote");
  const icimsSpecial = parseICIMSJobs(`
    <li class="iCIMS_JobCardItem"><a href="https://careers-tatitlek.icims.com/jobs/2630/*technical-writer-iii*/job?x=1&amp;y=2"><h3>Technical &amp; Documentation</h3></a></li>`);
  assert.equal(icimsSpecial[0].url, "https://careers-tatitlek.icims.com/jobs/2630/*technical-writer-iii*/job?x=1&y=2");
  assert.equal(icimsSpecial[0].title, "Technical & Documentation");
  const { decodeHtmlEntities } = require("../lib/html-entities");
  assert.equal(decodeHtmlEntities("&amp;lt; &amp; &#x1f600; &#1114112;"), "&lt; & 😀 &#1114112;");
  assert.equal(decodeHtmlEntities(null), "");
  assert.equal(decodeHtmlEntities("&constructor; &unknown;"), "&constructor; &unknown;");

}

function testMergeFreshnessFiltering() {
  const latest = getLatestLiveFetchByBoard([
    {
      ATS: "ashby",
      CatalogSlug: "alpha",
      Status: "success",
      FetchedAt: "2026-07-15T01:00:00.000Z",
      SourceBatch: "alpha-latest-success",
    },
    {
      ATS: "ashby",
      CatalogSlug: "alpha",
      Status: "failed",
      FetchedAt: "2026-07-15T02:00:00.000Z",
      SourceBatch: "alpha-later-failure",
    },
    {
      ATS: "lever",
      CatalogSlug: "empty-board",
      Status: "empty",
      FetchedAt: "2026-07-15T03:00:00.000Z",
      SourceBatch: "empty-latest",
    },
  ]);

  assert.equal(
    keepFreshBoardRow(
      { ATS: "ashby", CatalogSlug: "alpha", SourceBatch: "alpha-latest-success" },
      latest
    ),
    true
  );
  assert.equal(
    keepFreshBoardRow({ ATS: "ashby", CatalogSlug: "alpha", SourceBatch: "alpha-old" }, latest),
    false
  );
  assert.equal(
    keepFreshBoardRow(
      {
        ATS: "lever",
        CatalogSlug: "empty-board",
        FetchedAt: "2026-07-14T03:00:00.000Z",
        SourceBatch: "empty-old",
      },
      latest
    ),
    false
  );
}

async function testSerialBatchCollection(tempDir) {
  const groups = new Map([["ashby", [{ BoardKey: "ashby:one" }]], ["lever", [{ BoardKey: "lever:two" }]]]);
  const entries = new Map();
  const options = { outputRoot: path.join(tempDir, "serial-batches"), deadlineAt: Date.now() + 60000 };
  const events = [];
  const result = await fetchAtsGroups(groups, entries, options, async (ats, records, entryByKey, passedOptions) => {
    assert.strictEqual(records, groups.get(ats));
    assert.strictEqual(entryByKey, entries);
    assert.strictEqual(passedOptions, options);
    return withBatchRun(path.join(options.outputRoot, ats), async phase => {
      events.push(`start:${ats}`);
      await phase("fetching");
      assert.equal(JSON.parse(await fs.readFile(path.join(options.outputRoot, LOCK_NAME), "utf8")).operation, "collect");
      events.push(`end:${ats}`);
      return ats;
    });
  });
  assert.deepEqual(result, ["ashby", "lever"]);
  assert.deepEqual(events, ["start:ashby", "end:ashby", "start:lever", "end:lever"]);
  for (const ats of groups.keys()) {
    const dir = path.join(options.outputRoot, ats);
    const markers = (await fs.readdir(dir)).filter(name => name.startsWith("batch-run-"));
    assert.equal(markers.length, 1);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, markers[0]), "utf8")).status, "complete");
  }
  await assert.rejects(fs.stat(path.join(options.outputRoot, LOCK_NAME)), { code: "ENOENT" });
  assert.deepEqual(await fetchAtsGroups(new Map(), entries, options), []);

  const failedRoot = path.join(tempDir, "failed-batches");
  const attempted = [];
  await assert.rejects(fetchAtsGroups(groups, entries, options, ats => {
    attempted.push(ats);
    return withBatchRun(path.join(failedRoot, ats), async () => { throw new Error("test collection failure"); });
  }), /test collection failure/);
  assert.deepEqual(attempted, ["ashby"]);
  const failedMarkers = await fs.readdir(path.join(failedRoot, "ashby"));
  assert.equal(failedMarkers.length, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(failedRoot, "ashby", failedMarkers[0]), "utf8")).status, "failed");
  await assert.rejects(fs.stat(path.join(failedRoot, LOCK_NAME)), { code: "ENOENT" });

  const lockedRoot = path.join(tempDir, "locked-batches");
  await withBatchMaintenance(lockedRoot, "index", async owner => {
    let actionStarted = false;
    await assert.rejects(fetchAtsGroups(groups, entries, options, ats =>
      withBatchRun(path.join(lockedRoot, ats), async () => { actionStarted = true; })
    ), /Batch maintenance lock exists/);
    assert.equal(actionStarted, false);
    assert.deepEqual(await fs.readdir(lockedRoot), [LOCK_NAME]);
    assert.equal(JSON.parse(await fs.readFile(path.join(lockedRoot, LOCK_NAME), "utf8")).nonce, owner.nonce);
  });
}

async function main() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "public-job-feed-catalog-test-"));
  try {
    await testCatalogFallbacks(tempDir);
    await require("./test-board-listing-freshness").main(tempDir);
    await testSerialBatchCollection(tempDir);
    testKeyDiffAndState();
    testCorrectnessFixtures();
    testMergeFreshnessFiltering();
    await require("./test-board-state-identity").main();
    const csvFixture = path.join(tempDir, "quoted.csv");
    await fs.writeFile(csvFixture, 'Title,Description\n"Writer, Senior","Line one\nLine two with ""quotes"""\nPlain,Text\n');
    assert.equal(await countCsvRows(csvFixture), 2);
    console.log("Catalog maintenance tests passed.");
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };
