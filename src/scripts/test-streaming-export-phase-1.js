const assert = require("assert/strict");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const Database = require("better-sqlite3");
const { selectDedupedRows } = require("../adapters/exports/export-dedupe");
const { fromRoot, readJsonFile, readLargeJsonArrayFile, iterateStrictLineJsonArrayFile } = require("../lib/files");

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function getOnlyDirectory(parentPath) {
  const entries = await fs.readdir(parentPath, { withFileTypes: true });
  const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  assert.equal(directories.length, 1, "Expected one staging run directory");
  return path.join(parentPath, directories[0]);
}

function runDryRun(inputPath, stagingRoot) {
  return spawnSync(
    process.execPath,
    [
      "src/scripts/export-public-slices-streaming-dry-run.js",
      "--input",
      inputPath,
      "--staging-root",
      stagingRoot,
      "--profile",
      "full",
    ],
    { cwd: fromRoot(), encoding: "utf8" }
  );
}

async function testFraming(directory) {
  const file = path.join(directory, "array.json");
  const rows = [{ nested: [{ text: 'a "}\\\n[' + "é".repeat(100000) }] }, {}];
  const readers = [
    (options) => readLargeJsonArrayFile(file, options),
    async (options) => {
      const result = [];
      for await (const { row } of iterateStrictLineJsonArrayFile(file, options)) result.push(row);
      return result;
    },
  ];
  for (const read of readers) {
    for (const text of [JSON.stringify(rows), JSON.stringify(rows, null, 2),
      "\uFEFF[\r\n" + rows.map(row => JSON.stringify(row)).join(",\r\n") + "\r\n]\r\n"]) {
      await fs.writeFile(file, text);
      assert.deepEqual(await read({ expectedRows: 2 }), rows);
      await assert.rejects(read({ expectedRows: 3 }), /row count/);
    }
    for (const text of ["[]", "[\n\n]\n"]) {
      await fs.writeFile(file, text);
      assert.deepEqual(await read({ expectedRows: 0 }), []);
    }
    for (const text of ["", "{}", "[", "[{}", "[{} {}", "[{},]", "[,{}]", "[{}]{}", "[{}]]",
      "[[]]", "[null]", '[{"value":}]', '[{"value":"partial', "[{}\u00a0]", Buffer.from([91,123,34,255,34,58,49,125,93])]) {
      await fs.writeFile(file, text);
      await assert.rejects(read());
    }
  }
}

async function main() {
  const validFixture = fromRoot("test", "streaming-public-feed.json");
  const invalidFixture = fromRoot("test", "streaming-invalid-public-feed.json");
  const publishedPath = fromRoot("data", "jobs", "public", "public-job-feed-latest-summary.json");
  const publishedBefore = await fs.readFile(publishedPath);
  const parentPath = await fs.mkdtemp(path.join(os.tmpdir(), "public-job-feed-streaming-test-"));

  try {
    await testFraming(parentPath);
    await require("./test-streaming-csv-parity").testCsvParity();
    const validStaging = path.join(parentPath, "valid");
    const validRun = runDryRun(validFixture, validStaging);
    assert.equal(validRun.status, 0, validRun.stderr);
    const manifest = await readJsonFile(path.join(await getOnlyDirectory(validStaging), "manifest.json"));
    assert.equal(manifest.Status, "PHASE_2_COMPLETE");
    assert.equal(manifest.RowsRead, 3);
    assert.equal(manifest.PublishedOutputsChanged, false);
    assert.equal(manifest.Summary.totalRows, 3);
    assert.equal(manifest.Summary.metrics.find((metric) => metric.slice_name === "firehose").rows, 3);
    assert.equal(manifest.Summary.metrics.find((metric) => metric.slice_name === "top").rows, 2);
    assert.deepEqual(
      manifest.DedupeSummary.find((item) => item.sliceName === "deduped-top"),
      { sliceName: "deduped-top", inputRows: 2, outputRows: 1 }
    );
    const fixtureRows = JSON.parse(await fs.readFile(validFixture, "utf8"));
    const legacyDedupe = selectDedupedRows(
      fixtureRows.filter((row) => ["A", "B"].includes(row.WriterFitTier)),
      "deduped-top"
    );
    const database = new Database(path.join(await getOnlyDirectory(validStaging), "run-store.sqlite"), { readonly: true });
    const selectedRows = database
      .prepare("SELECT row_json FROM selected_rows WHERE slice_name = ? ORDER BY membership_sequence")
      .all("deduped-top")
      .map((row) => JSON.parse(row.row_json));
    const decisions = database
      .prepare("SELECT decision_json FROM dedupe_decisions WHERE slice_name = ? ORDER BY component_id")
      .all("deduped-top")
      .map((row) => JSON.parse(row.decision_json));
    database.close();
    assert.deepEqual(selectedRows, legacyDedupe.rows);
    assert.deepEqual(decisions, legacyDedupe.decisions);
    assert.ok(manifest.FinalRssBytes > 0);
    assert.ok(manifest.MaxRssBytes >= manifest.FinalRssBytes);
    assert.ok(manifest.StagingBytesAtCompletion > 0);

    const identityStaging = path.join(parentPath, "posting-identity");
    const identityInput = path.join(parentPath, "posting-identity.json");
    const { groups } = require("./fixtures/greenhouse-query-posting-identity.json");
    const identityRows = groups.flatMap(({ CatalogSlug, canonicalPath, postings }) => postings.map(posting => ({
      ...fixtureRows[0], ...posting, ATS: "greenhouse", CatalogSlug, CompanyKey: CatalogSlug,
      CanonicalURLKey: canonicalPath, DuplicateGroupKey: canonicalPath,
    })));
    const workday = require("./fixtures/workday-requisition-identity.json");
    const workdayRows = workday.postings.map(posting => ({
      ...fixtureRows[0], ...workday.common, ...posting, CanonicalURLKey: posting.URL, DuplicateGroupKey: "same-title",
    }));
    const observations = [...identityRows, ...workdayRows, { ...workdayRows[0], RawJobId: 0, WriterFitScore: 0 }];
    await fs.writeFile(identityInput, `[\n${observations.map(posting => JSON.stringify(posting)).join(",\n")}\n]\n`);
    const identityRun = runDryRun(identityInput, identityStaging);
    assert.equal(identityRun.status, 0, identityRun.stderr);
    const identityDb = new Database(path.join(await getOnlyDirectory(identityStaging), "run-store.sqlite"), { readonly: true });
    try {
      const selected = identityDb.prepare("SELECT row_json FROM selected_rows WHERE slice_name='deduped-top' ORDER BY membership_sequence").all()
        .map(result => JSON.parse(result.row_json));
      // The top slice applies presentation sorting after selection.
      const expectedOrder = [workdayRows[0], ...identityRows, workdayRows[1]].map(r => r.URL);
      assert.deepEqual(selected.map(r => r.URL), expectedOrder);
      const daily = new Map(selectDedupedRows(observations, "deduped-top").rows.map(r => [r.URL, r]));
      assert.deepEqual(selected, expectedOrder.map(url => daily.get(url)));
      assert.deepEqual(selected.filter(r => r.ATS === "workday").map(r => r.DedupeGroupSize), [2, 1]);
    } finally { identityDb.close(); }

    const invalidStaging = path.join(parentPath, "invalid");
    const invalidRun = runDryRun(invalidFixture, invalidStaging);
    assert.notEqual(invalidRun.status, 0, "Malformed input must fail");
    const invalidManifest = await readJsonFile(path.join(await getOnlyDirectory(invalidStaging), "manifest.json"));
    assert.equal(invalidManifest.Status, "FAILED");
    assert.match(invalidManifest.Error, /line 3/);

    const publishedAfter = await fs.readFile(publishedPath);
    assert.equal(digest(publishedAfter), digest(publishedBefore), "Dry runs must not modify published outputs");
    console.log("Streaming export Phase 1 tests passed.");
  } finally {
    await fs.rm(parentPath, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
