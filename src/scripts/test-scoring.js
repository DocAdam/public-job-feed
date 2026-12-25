const fs = require("fs/promises");
const assert = require("node:assert/strict");
const path = require("path");
const { fromRoot, ensureDir, getTestReportsDir, readJsonFile, writeJsonFile } = require("../lib/files");
const { readJobTitles, parseJobTitlesMarkdown } = require("../lib/job-titles");
const { matchTitle } = require("../lib/title-match");
const { getTitleReview } = require("../lib/title-review");
const { addExportValidationFields } = require("../lib/export-validation");
const { scoreWriterFit } = require("../lib/writer-fit-score");

const fixturePath = fromRoot("test", "writer-fit-regression.json");
const titleListPath = fromRoot("data", "config", "job-titles.md");
const reportsDir = getTestReportsDir();
const tierRank = { A: 5, B: 4, C: 3, D: 2, F: 1 };

function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function tierMeetsMinimum(actual, expectedMinimum) {
  return (tierRank[actual] || 0) >= (tierRank[expectedMinimum] || 0);
}

function tierMeetsMaximum(actual, expectedMaximum) {
  return (tierRank[actual] || 0) <= (tierRank[expectedMaximum] || 0);
}

function buildTestRow(title, titleRecords) {
  const titleMatch = matchTitle(title, titleRecords);
  const titleReview = getTitleReview(title, titleMatch);
  const [validated] = addExportValidationFields([
    {
      Source: "writer-fit-regression",
      ATS: "test",
      Company: "Regression Test Company",
      CompanyKey: "regressiontestcompany",
      Title: title,
      Location: "Remote",
      Description:
        "Regression test role for documentation, technical writing, content, product education, knowledge systems, and developer documentation scoring behavior.",
      URL: `https://example.com/jobs/${encodeURIComponent(title.toLowerCase().replace(/\s+/g, "-"))}`,
      RemoteStatus: "Remote",
      USRemoteEligible: true,
      LocationRisk: "LOW",
      SalaryDetected: false,
      PossibleDuplicate: false,
      ...titleMatch,
      ...titleReview,
    },
  ]);

  return validated;
}

function buildMarkdown(result) {
  return [
    "# Writer Fit Regression Results",
    "",
    `Generated: ${result.GeneratedAt}`,
    "",
    `Status: ${result.Status}`,
    "",
    "## Results",
    "",
    "| Title | Tier | Score | Expected | Status |",
    "| --- | --- | ---: | --- | --- |",
    ...result.Results.map((row) => `| ${row.Title} | ${row.WriterFitTier} | ${row.WriterFitScore} | ${row.Expected} | ${row.Status} |`),
    "",
    "## Failures",
    "",
    ...(result.Failures.length ? result.Failures.map((item) => `- ${item}`) : ["None"]),
    "",
  ].join("\n");
}

async function main() {
  await ensureDir(reportsDir);

  const fixtures = await readJsonFile(fixturePath);
  const titleRecords = await readJobTitles(titleListPath);
  // A prepared posting title must preserve policy order and all diagnostics.
  const matchingPolicy = parseJobTitlesMarkdown("# First\n- Technical Writer\n- Senior Technical Writer\n- API Documentation Writer\n# Second\n- Technical Writer\n- Content Designer");
  const exact = matchTitle("TECHNICAL-writer", matchingPolicy);
  assert.deepEqual([exact.TitleMatchType, exact.TitleMatchCategory, exact.MatchedWatchlistTitle, exact.TitleMatchScore, exact.Reason],
    ["exact", "First", "Technical Writer", 100, "Exact normalized title match"]);
  const token = matchTitle("API & Documentation Writer", matchingPolicy);
  assert.deepEqual([token.TitleMatchType, token.TitleMatchScore, token.JobTitleTokens, token.SharedStrongTokens, token.Reason],
    ["token", 75, ["api", "and", "documentation", "writer"], ["api", "documentation", "writer"], "Strong token overlap candidate"]);
  const repeated = matchTitle("Writer writer technical", matchingPolicy);
  assert.deepEqual([repeated.TitleMatchType, repeated.BestCandidateTitle, repeated.JobTitleTokens, repeated.Reason],
    ["none", "Senior Technical Writer", ["writer", "technical"], "Strong token overlap below threshold"]);
  const unicode = matchTitle("👩‍💻 Content—Designer", matchingPolicy);
  assert.deepEqual([unicode.TitleMatchType, unicode.JobTitleTokens, unicode.NormalizedTitle],
    ["none", ["👩‍💻", "content—designer"], "👩‍💻 content—designer"]);
  const unprepared = matchTitle("Senior Technical Writer", [{ Title: "Technical Writer", Category: "fallback" }]);
  assert.deepEqual([unprepared.TitleMatchType, unprepared.Reason, unprepared.BestCandidateTokens],
    ["contains", "Watchlist phrase contained in title", ["technical", "writer"]]);
  assert.equal(matchTitle("anything", []).Reason, "No watchlist candidate");
  assert.doesNotThrow(() => matchTitle(null, matchingPolicy));

  const punctuation = { Title: "Developer / Advocate", Description: "API_(Documentation): CONTENT",
    MatchedWatchlistTitle: "Developer Advocate", TitleDomainSignal: "docs",
    TitleReviewBucket: "STRONG_MATCH", TitleMatchType: "contains", ExportQualityFlag: "OK" };
  const normalized = { ...punctuation, Title: "developer advocate", Description: "api documentation content" };
  assert.deepEqual(scoreWriterFit(punctuation), scoreWriterFit(normalized));
  const changed = { ...punctuation, Title: "Nurse", Description: "Clinical office" };
  assert.notDeepEqual(scoreWriterFit(changed), scoreWriterFit(punctuation));
  assert.doesNotThrow(() => scoreWriterFit({ Title: null, Description: undefined }));

  // A partial token match must not supply its missing content signal.
  const scoreTitle = (title, description) => {
    const match = matchTitle(title, titleRecords);
    return scoreWriterFit({ ...match, ...getTitleReview(title, match), Title: title,
      Description: description, ExportQualityFlag: "OK" });
  };
  const developer = scoreTitle("Full Stack Technical Developer", "Build and maintain backend applications.");
  assert(developer.WriterFitScore < 85);
  assert(!developer.WriterFitReasons.includes("Watchlist strong title match floor"));
  assert.equal(scoreTitle("Technical Content Developer", "Create developer education.").WriterFitScore, 85);
  assert.equal(scoreTitle("Technical Developer", "Write and maintain developer documentation.").WriterFitScore, 85);
  assert.equal(scoreTitle("Technical Writer", "Write API guides using TypeScript.").WriterFitScore, 85);
  assert.equal(scoreTitle("Technical Training Developer", "Create technical training materials.").WriterFitScore, 85);

  const result = {
    GeneratedAt: new Date().toISOString(),
    Status: "PASS",
    Results: [],
    Failures: [],
  };

  for (const fixture of fixtures) {
    const baseRow = buildTestRow(fixture.title, titleRecords);
    const writerFit = scoreWriterFit(baseRow);
    const expected = fixture.expectedMinimumTier
      ? `minimum ${fixture.expectedMinimumTier}`
      : `maximum ${fixture.expectedMaximumTier}`;
    let passed = true;

    if (fixture.expectedMinimumTier) {
      passed = tierMeetsMinimum(writerFit.WriterFitTier, fixture.expectedMinimumTier);
    } else if (fixture.expectedMaximumTier) {
      passed = tierMeetsMaximum(writerFit.WriterFitTier, fixture.expectedMaximumTier);
    }

    const row = {
      Title: fixture.title,
      Expected: expected,
      Status: passed ? "PASS" : "FAIL",
      ...writerFit,
      TitleReviewBucket: baseRow.TitleReviewBucket,
      TitleDomainSignal: baseRow.TitleDomainSignal,
      MatchedWatchlistTitle: baseRow.MatchedWatchlistTitle,
      TitleMatchType: baseRow.TitleMatchType,
    };

    result.Results.push(row);
    if (!passed) {
      result.Failures.push(
        `${fixture.title}: expected ${expected}, got ${cleanText(writerFit.WriterFitTier)} (${writerFit.WriterFitScore})`
      );
    }
  }

  result.Status = result.Failures.length > 0 ? "FAIL" : "PASS";

  await writeJsonFile(path.join(reportsDir, "test-scoring-results.json"), result);
  await fs.writeFile(path.join(reportsDir, "test-scoring-results.md"), buildMarkdown(result), "utf8");

  console.log(`Writer Fit regression: ${result.Status}`);
  for (const row of result.Results) {
    console.log(`${row.Status}: ${row.Title} -> ${row.WriterFitTier} (${row.WriterFitScore})`);
  }

  if (result.Failures.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
