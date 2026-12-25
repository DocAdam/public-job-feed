const assert = require("assert");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { buildSimpleTopFiles, groupPublicSheetCountryPostings } = require("./build-gsheet-package");
const { parseCsvRecords, rowsToCsv } = require("../lib/csv");
const { fromRoot } = require("../lib/files");
const { spreadsheetRows } = require("../lib/export-validation");
const {
  SIMPLE_FORMULA_HEADERS,
  SIMPLE_PUBLIC_HEADERS,
  buildSimpleFormulaRow,
  buildSimplePublicRow,
} = require("../lib/simple-public-export");

assert.ok(SIMPLE_PUBLIC_HEADERS.includes("Additional Apply Links"));
assert.ok(SIMPLE_FORMULA_HEADERS.includes("Additional Apply Links"));

function buildRow(overrides = {}) {
  return {
    Title: "Technical Writer",
    Company: "Jobgether",
    Location: "US",
    "Apply Link": "https://example.com/us",
    "Writer Fit Score": "80",
    "Age (Days)": "2",
    "Posted Date": "2026-07-18",
    "Last Checked": "2026-07-20 10:00 UTC",
    Source: "lever",
    ...overrides,
  };
}

const groupedJobgether = groupPublicSheetCountryPostings([
  buildRow(),
  buildRow({
    Location: "Canada",
    "Apply Link": "https://example.com/ca",
    "Writer Fit Score": "85",
    "Age (Days)": "3",
    "Posted Date": "2026-07-17",
    "Last Checked": "2026-07-20 11:00 UTC",
  }),
]);

assert.strictEqual(groupedJobgether.length, 1);
assert.strictEqual(groupedJobgether[0].Location, "Multiple locations (2 postings): Canada; US");
assert.strictEqual(groupedJobgether[0]["Apply Link"], "https://example.com/us");
assert.strictEqual(groupedJobgether[0]["Additional Apply Links"], "https://example.com/ca");
assert.strictEqual(groupedJobgether[0]["Posted Date"], "2026-07-17");
assert.strictEqual(groupedJobgether[0]["Age (Days)"], 3);
assert.strictEqual(groupedJobgether[0]["Last Checked"], "2026-07-20 11:00 UTC");

const rawSimpleRow = buildSimplePublicRow({ URL: "https://example.com/plain" }, "2026-07-20T00:00:00Z");
assert.strictEqual(rawSimpleRow["Additional Apply Links"], "");
const rawFormulaRow = buildSimpleFormulaRow({ URL: "https://example.com/formula" }, "2026-07-20T00:00:00Z");
assert.strictEqual(rawFormulaRow["Additional Apply Links"], "");
assert.strictEqual(rawFormulaRow["Apply Link"], "https://example.com/formula");
assert.strictEqual(
  buildSimplePublicRow({ ApplyURL: "https://example.com/direct", URL: "https://example.com/ats" }, "2026-07-20T00:00:00Z")["Apply Link"],
  "https://example.com/direct",
  "ordinary rows should continue to prefer a direct application URL"
);

const posthogSimpleRow = buildSimplePublicRow(
  {
    ATS: "ashby",
    CompanyKey: "posthog",
    RawJobId: "56cc4793-348c-46c8-bba8-3337b990ecad",
    URL: "https://jobs.ashbyhq.com/posthog/56cc4793-348c-46c8-bba8-3337b990ecad",
  },
  "2026-07-20T00:00:00Z"
);
assert.strictEqual(posthogSimpleRow["Apply Link"], "https://posthog.com/careers/member-of-the-technical-writing-staff");
assert.strictEqual(
  buildSimpleFormulaRow(
    {
      ATS: " AshBy ",
      CompanyKey: " PostHog ",
      RawJobId: "ec954b2d-5bb1-4d8a-b968-88002f78d62c",
      URL: "https://jobs.ashbyhq.com/posthog/ec954b2d-5bb1-4d8a-b968-88002f78d62c",
    },
    "2026-07-20T00:00:00Z"
  ).Apply,
  '=HYPERLINK("https://posthog.com/careers/technical-content-writer","Apply")',
  "formula exports should use the public URL override"
);
assert.strictEqual(
  buildSimplePublicRow(
    {
      ATS: "ashby",
      CompanyKey: "posthog",
      RawJobId: "different-job-id",
      URL: "https://jobs.ashbyhq.com/posthog/different-job-id",
    },
    "2026-07-20T00:00:00Z"
  )["Apply Link"],
  "https://jobs.ashbyhq.com/posthog/different-job-id",
  "an override must not apply to a different job"
);

const groupedCgsFederal = groupPublicSheetCountryPostings([
  buildRow({ Company: "Cgsfederal", Location: "Atlanta, GA" }),
  buildRow({ Company: "Cgsfederal", Location: "Chicago, IL" }),
]);
assert.strictEqual(groupedCgsFederal.length, 1);

const groupedCompany = groupPublicSheetCountryPostings([
  buildRow({ Company: "Caci", Location: "Reston, VA" }),
  buildRow({ Company: "Caci", Location: "Sterling, VA" }),
]);
assert.strictEqual(groupedCompany.length, 1);

const sameLocationRowsStaySeparate = groupPublicSheetCountryPostings([
  buildRow({ Company: "Caci", Location: "Reston, VA", "Apply Link": "https://example.com/a" }),
  buildRow({ Company: "Caci", Location: "Reston, VA", "Apply Link": "https://example.com/b" }),
]);
assert.strictEqual(sameLocationRowsStaySeparate.length, 2);

const remoteVariantStaysRemote = groupPublicSheetCountryPostings([
  buildRow({ Company: "Remote Co", Location: "London", "Work Arrangement": "Onsite" }),
  buildRow({ Company: "Remote Co", Location: "USA", "Work Arrangement": "Remote" }),
]);
assert.strictEqual(remoteVariantStaysRemote.length, 1);
assert.strictEqual(remoteVariantStaysRemote[0]["Work Arrangement"], "Remote");

const differentTitles = groupPublicSheetCountryPostings([
  buildRow(),
  buildRow({ Title: "Senior Technical Writer", Location: "Canada" }),
]);
assert.strictEqual(differentTitles.length, 2);

async function checkSpreadsheetProjection() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gsheet-grouping-"));
  const options = {
    includeStartHere: true,
    simpleFileName: "top_matches_simple.csv",
    formulaFileName: "top_matches_simple_with_formula.csv",
  };
  const run = "2026-07-20T12:00:00Z";
  const job = (url, fields = {}) => ({
    Title: '=1+1, "Résumé"\r\nSecond line', Company: "@Synthetic", Location: " \t-1+1",
    SalaryText: "+1+1", ATS: "greenhouse", WriterFitScore: -7, WriterFitTier: "A",
    DatePosted: "2026-07-17", FetchedAt: run, URL: `https://example.test/${url}`, ...fields,
  });
  try {
    await buildSimpleTopFiles(directory, run, { exists: true, rows: [
      job("main"), job("a", { Title: "Grouped writer", Location: "=2+2", RemoteStatus: "Remote" }),
      job("b", { Title: "Grouped writer", Location: "Zürich", RemoteStatus: "Onsite" }),
      job("ordinary", { Title: "'Original apostrophe", Location: "00123", SalaryText: "2026-07-16", WriterFitScore: 0 }),
    ] }, options);
    const load = async (file) => parseCsvRecords(await fs.readFile(path.join(directory, file), "utf8"));
    const { headers, rows } = await load(options.simpleFileName);
    assert.deepStrictEqual(headers, SIMPLE_PUBLIC_HEADERS);
    assert.strictEqual(rows.length, 3);
    const main = rows.find((row) => row["Apply Link"].endsWith("/main"));
    assert.strictEqual(main.Title, '\'=1+1, "Résumé"\nSecond line');
    assert.strictEqual(main.Company, "'@Synthetic");
    assert.strictEqual(main.Location, "' \t-1+1");
    assert.strictEqual(main.Salary, "'+1+1");
    assert.strictEqual(main["Writer Fit Score"], "-7");
    assert.strictEqual(main["Posted Date"], "2026-07-17");
    assert.strictEqual(main["Age (Days)"], "3");
    const grouped = rows.find((row) => row.Title === "Grouped writer");
    assert.strictEqual(grouped.Location, "Multiple locations (2 postings): =2+2; Zürich");
    assert.strictEqual(grouped["Work Arrangement"], "Remote");
    assert.strictEqual(grouped["Apply Link"], "https://example.test/a");
    assert.strictEqual(grouped["Additional Apply Links"], "https://example.test/b");
    const ordinary = rows.find((row) => row["Apply Link"].endsWith("/ordinary"));
    assert.strictEqual(ordinary.Title, "''Original apostrophe");
    assert.strictEqual(ordinary.Location, "'00123");
    assert.strictEqual(ordinary.Salary, "'2026-07-16");
    assert.strictEqual(ordinary["Writer Fit Score"], "0");
    const formulas = await load(options.formulaFileName);
    assert.deepStrictEqual(formulas.headers, SIMPLE_FORMULA_HEADERS);
    assert.deepStrictEqual(formulas.rows.map((row) => row.Apply),
      rows.map((row) => `=HYPERLINK("${row["Apply Link"]}","Apply")`));
    assert.deepStrictEqual(formulas.rows.map((row) => row.Title), rows.map((row) => row.Title));
    assert.deepStrictEqual(spreadsheetRows(headers, rows, options.simpleFileName, { encoded: true }), rows);
    assert.strictEqual(spreadsheetRows(["Title"], [{ Title: '=HYPERLINK("https://example.test/plain","Apply")' }], "test")[0].Title,
      '\'=HYPERLINK("https://example.test/plain","Apply")');
    assert.throws(() => spreadsheetRows(["Apply"], [{ Apply: "=1+1" }], "legacy", { formulaUrls: ["https://example.test/"] }), /generated HYPERLINK/);
    for (const title of ["\n=1+1", "\u200B=1+1", "\uFF1D1+1", "\tplain"]) {
      const protectedRows = spreadsheetRows(["Title"], [{ Title: title }], "test");
      assert.strictEqual(protectedRows[0].Title, `'${title}`);
      assert.deepStrictEqual(spreadsheetRows(["Title"], protectedRows, "test", { encoded: true }), protectedRows);
    }
    const before = await fs.readFile(path.join(directory, options.simpleFileName));
    await assert.rejects(buildSimpleTopFiles(directory, run, { exists: true, rows: [job("bad", { WriterFitScore: "=1+1" })] }, options),
      /top_matches_simple.csv: row 2, Writer Fit Score: expected a finite number/);
    assert.deepStrictEqual(await fs.readFile(path.join(directory, options.simpleFileName)), before);
    const fixture = await fs.readFile(fromRoot("verification/spreadsheet-literal-text-20261201/consumer-qualification.csv"), "utf8");
    const sample = parseCsvRecords(fixture);
    assert.deepStrictEqual(sample.headers, [...SIMPLE_PUBLIC_HEADERS, "Apply"]);
    assert.strictEqual(sample.rows.length, 3);
    assert.deepStrictEqual(spreadsheetRows(sample.headers, sample.rows, "consumer-qualification.csv", {
      encoded: true, formulaUrls: sample.rows.map((row) => row["Apply Link"]),
    }), sample.rows);
    assert.strictEqual(rowsToCsv(sample.headers, sample.rows), fixture);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

checkSpreadsheetProjection().then(() => {
  console.log("Google Sheets grouping and final spreadsheet cell tests passed.");
}).catch((error) => { console.error(error); process.exitCode = 1; });
