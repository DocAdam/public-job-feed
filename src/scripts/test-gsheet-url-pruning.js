const assert = require("assert");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { applyPrune, isPrunableFailure, shouldKeepReviewRow } = require("./check-gsheet-url-health");
const { buildSimpleTopFiles } = require("./build-gsheet-package");
const { parseCsvRecords } = require("../lib/csv");

const ashbyShell = {
  status: "Bad",
  issue: "Ashby job URL returned an empty generic Jobs page.",
};

assert.strictEqual(isPrunableFailure(ashbyShell), true, "Ashby empty shell should be safe to prune");
assert.strictEqual(
  shouldKeepReviewRow({ UrlCheckOk: "No", UrlCheckStatus: ashbyShell.status, UrlCheckIssue: ashbyShell.issue }, true),
  false,
  "safe mode should remove an Ashby empty shell"
);

for (const check of [
  { status: "Timeout", issue: "Timed out after 15000ms." },
  { status: "Rate Limited", issue: "HTTP 429; URL was not pruned because the site rate-limited the checker." },
  { status: "Fetch Error", issue: "network connection reset" },
]) {
  assert.strictEqual(isPrunableFailure(check), false, `${check.status} should stay for review`);
  assert.strictEqual(
    shouldKeepReviewRow({ UrlCheckOk: "No", UrlCheckStatus: check.status, UrlCheckIssue: check.issue }, true),
    true,
    `${check.status} should be kept in safe mode`
  );
}

const { countUrlOutcomes, urlOutcome } = require("../lib/url-check-outcomes");
const historical429 = { UrlCheckOk: "Yes", UrlCheckStatus: "Rate Limited", UrlCheckHttpStatus: "429" };
assert.strictEqual(urlOutcome(historical429), "rateLimited");
assert.strictEqual(shouldKeepReviewRow(historical429, false), true);
assert.deepStrictEqual(countUrlOutcomes([{ status: "Good", httpStatus: 200 }, historical429, ashbyShell,
  { status: "Policy Rejected" }, { status: "Greenhouse Detail 406" }, null]), {
  passed: 1, confirmedInvalid: 1, rateLimited: 1, policyRejected: 1, otherInconclusive: 1, unchecked: 1,
});

async function checkRewrite() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gsheet-pruning-"));
  const file = "01_good_documentation_jobs.csv";
  const input = path.join(directory, file);
  const outputs = { backupCsv: path.join(directory, "backup.csv") };
  const date = "2026-07-20T12:00:00Z";
  try {
    await buildSimpleTopFiles(directory, date, { exists: true, rows: [
      { Title: " \t=1+1, \"Écrit\"\nSecond line", Company: "+Example", Location: "00123",
        URL: "https://example.test/keep", WriterFitScore: -10, DatePosted: "2026-07-19" },
      { Title: "Remove this closed role", Company: "Example", URL: "https://example.test/closed" },
      { Title: "Keep this unchecked role", Company: "Example", URL: "https://example.test/timeout",
        ATS: "workday", DatePosted: "Posted 30+ Days Ago", FetchedAt: "2026-07-19T12:00:00Z" },
    ] }, { includeStartHere: true, simpleFileName: file });
    const parse = async (name) => parseCsvRecords(await fs.readFile(path.join(directory, name), "utf8"));
    const { headers, rows } = await parse(file);
    const keep = rows.find((row) => row["Apply Link"].endsWith("/keep"));
    const timeout = rows.find((row) => row["Apply Link"].endsWith("/timeout"));
    assert.strictEqual(keep["Age (Days)"], "1");
    assert.strictEqual(timeout["Posted Date"], "");
    assert.strictEqual(timeout["Age (Days)"], "");
    const notes = (await parse("00_start_here.csv")).rows[0].Notes;
    assert.match(notes, /publication, creation, update, or start date/);
    assert.match(notes, /missing or cannot be parsed, including relative dates/);
    const review = rows.map((row) => ({
      ...row, UrlCheckOk: row === keep ? "Yes" : "No",
      UrlCheckStatus: row === keep ? "Good" : row === timeout ? "Timeout" : "Bad",
      UrlCheckIssue: row === keep ? "" : row === timeout ? "Timed out" : "HTTP 410",
    }));
    const names = [file, "00_start_here.csv", "public-schema.json", "employment-type-coverage.json", "EMPLOYMENT_TYPE_IMPORT.md"];
    const snapshot = () => Promise.all(names.map((name) => fs.readFile(path.join(directory, name))));
    const before = await snapshot();
    await assert.rejects(applyPrune(input, headers, review.map((row) => row.UrlCheckOk === "Yes"
      ? { ...row, Title: "=1+1" } : row), outputs, { applySafe: true }), /URL|literal-text representation/);
    assert.deepStrictEqual(await snapshot(), before);
    await assert.rejects(fs.access(outputs.backupCsv), { code: "ENOENT" });
    const result = await applyPrune(input, headers, review, outputs, { applySafe: true });
    assert.strictEqual(result.prunedRows, 1);
    assert.strictEqual(result.keptAmbiguousFailureRows, 1);
    assert.deepStrictEqual((await parse(file)).rows, rows.filter((row) => row === keep || row === timeout));
    assert.deepStrictEqual(await fs.readFile(outputs.backupCsv), before[0]);
    const final = await snapshot();
    assert.strictEqual(JSON.parse(final[2]).tableRange, "A1:P3");
    assert.strictEqual(JSON.parse(final[3]).public.denominator, 2);
    assert.strictEqual((await parse("00_start_here.csv")).rows[0]["Good Documentation Jobs Count"], "2");
    await applyPrune(input, headers, (await parse(file)).rows.map((row) => ({ ...row, UrlCheckOk: "Yes" })), outputs, { applySafe: true });
    assert.deepStrictEqual(await snapshot(), final);
    await fs.writeFile(path.join(directory, "employment-type-coverage.json"), "invalid metadata");
    const corrupt = await snapshot();
    await assert.rejects(applyPrune(input, headers, [{ ...keep, UrlCheckOk: "Yes" }], outputs, { applySafe: true }), SyntaxError);
    assert.deepStrictEqual(await snapshot(), corrupt);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

checkRewrite().then(() => {
  console.log("Google Sheets safe URL pruning and protected rewrite tests passed.");
}).catch((error) => { console.error(error); process.exitCode = 1; });
