const { selectDedupedRows } = require("./dedupe-select");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const perf = require("./run-performance");
const { iterateLargeJsonArrayFile } = require("./files");
const { normalizeTitle, parseJobTitlesMarkdown } = require("./job-titles");
const { resolveCompanyDisplayName } = require("./company-display-name");
const { reviewCandidateWorkArrangement } = require("./work-arrangement");

const schemaVersion = 1;

function normalizeAvailableTitle(value) {
  try { return normalizeTitle(value); }
  catch { return ""; }
}

function normalizeVariant(normalizedTitle) {
  return normalizedTitle
    .split(" ")
    .map((token) => {
      if (token === "sr") return "senior";
      if (token === "tech") return "technical";
      return token;
    })
    .join(" ");
}

function prepareTitleRecords(records) {
  return (Array.isArray(records) ? records : [])
    .filter((record) => record && typeof record === "object")
    .map((record) => {
      const original = { Title: record.Title, Category: record.Category };
      const title = normalizeAvailableTitle(original.Title);
      return { original, title, variant: normalizeVariant(title) };
    });
}

function matchPreparedTitle(title, records) {
  const normalizedTitle = normalizeAvailableTitle(title);
  if (!normalizedTitle) return null;
  const variantTitle = normalizeVariant(normalizedTitle);

  const exact = records.find((record) => record.title === normalizedTitle);
  if (exact) return matchFor(exact.original, "exact", "exact normalized title match");

  const variant = records.find((record) => record.variant === variantTitle);
  if (variant) return matchFor(variant.original, "variant", "Sr/Senior or Tech/Technical title variant match");

  const contained = records
    .filter((record) => containsPhrase(variantTitle, record.variant) &&
      !isContainedTitleCollision(variantTitle, record.variant))
    .sort((left, right) => right.variant.length - left.variant.length)[0];

  return contained
    ? matchFor(contained.original, "contains", "watchlist title phrase contained in posting title")
    : null;
}

function matchPersonalTitle(title, records = []) {
  return matchPreparedTitle(title, prepareTitleRecords(records));
}

function selectJobFinderConsumerRows(rows = [], titleRecords = []) {
  const selector = createJobFinderConsumerSelector(titleRecords);
  for (const row of rows) selector.add(row);
  return selector.finish();
}

function createJobFinderConsumerSelector(titleRecords = []) {
  const matched = [];
  const preparedTitles = prepareTitleRecords(titleRecords);
  let scannedRows = 0;
  let titleMatchCount = 0;
  let excludedWorkArrangementCount = 0;

  function add(row) {
    scannedRows += 1;
    const titleMatch = matchPreparedTitle(row.Title, preparedTitles);
    if (!titleMatch) return;
    titleMatchCount += 1;

    const candidate = reviewCandidateWorkArrangement(row);
    if (!candidate) {
      excludedWorkArrangementCount += 1;
      return;
    }

    matched.push({
      ...candidate,
      ConsumerTitleMatchType: titleMatch.matchType,
      ConsumerTitleMatchCategory: titleMatch.category,
      ConsumerMatchedTitle: titleMatch.label,
      ConsumerTitleMatchReason: titleMatch.reason,
    });
  }

  function finish() {
    const deduped = selectDedupedRows(matched, "job-finder-consumer");
    return {
      jobs: deduped.rows.map(toConsumerJob),
      summary: {
        scannedRows,
        titleMatches: titleMatchCount,
        excludedWorkArrangement: excludedWorkArrangementCount,
        eligibleBeforeDedupe: matched.length,
        jobs: deduped.rows.length,
        duplicatesRemoved: deduped.summary.RemovedDuplicateRows,
      },
    };
  }

  return { add, finish };
}

// Read only the supplied files. The source paths identify the producer even
// when a verified reader replays a frozen copy of the feed and title policy.
async function buildJobFinderConsumer({
  inputPath, titlesPath, feedSummary, feedFile = inputPath, titleFile = titlesPath,
  retained, expectedFeedHash, onProgress,
}) {
  const { titleText, titleRecords, selector } = await perf.measure("consumer.titlePolicy", async () => {
    const titleText = await fs.readFile(titleFile, "utf8");
    const titleRecords = parseJobTitlesMarkdown(titleText);
    return { titleText, titleRecords, selector: createJobFinderConsumerSelector(titleRecords) };
  });
  const digest = expectedFeedHash === undefined ? undefined : crypto.createHash("sha256");
  let scannedRows = 0;
  for await (const row of iterateLargeJsonArrayFile(feedFile, { expectedRows: feedSummary?.TotalRows, digest })) {
    selector.add(row);
    if (++scannedRows % 50000 === 0) onProgress?.(scannedRows);
  }
  if (digest) assert.equal(digest.digest("hex"), expectedFeedHash, "Feed changed during consumer replay");
  const selected = perf.measure("consumer.deduplicate", () => selector.finish(), {}, value => ({ ...value.summary }));
  const replay = retained !== undefined;
  const payload = {
    schemaVersion,
    generatedAt: replay ? retained.generatedAt : new Date().toISOString(),
    source: {
      name: "public-job-feed",
      feedGeneratedAt: feedSummary?.GeneratedAt || null,
      inputPath,
      titlePolicyPath: titlesPath,
      titlePolicySha256: crypto.createHash("sha256").update(titleText).digest("hex"),
      titleCount: titleRecords.length,
    },
    summary: selected.summary,
    jobs: selected.jobs,
  };
  if (replay) {
    assert.deepEqual(JSON.parse(JSON.stringify(payload)), retained, "Export differs from accepted output");
  }
  return payload;
}

function toConsumerJob(row) {
  return {
    sourceId: `public-job-feed:${clean(row.ATS)}:${clean(row.CatalogSlug || row.CompanyKey)}`.toLowerCase(),
    source: "Public Job Feed",
    ats: clean(row.ATS).toLowerCase(),
    company: resolveCompanyDisplayName(row),
    title: clean(row.Title),
    location: clean(row.Location),
    description: clean(row.Description),
    url: clean(row.URL),
    datePosted: clean(row.DatePosted),
    salary: clean(row.Salary || row.SalaryText),
    department: clean(row.Department),
    remoteStatus: clean(row.RemoteStatus) || "Unknown",
    remoteSignal: clean(row.RemoteSignal),
    remoteConfidence: clean(row.RemoteConfidence),
    usRemoteEligible: normalizeTriState(row.USRemoteEligible),
    locationRisk: clean(row.LocationRisk),
    locationReviewReason: clean(row.LocationReviewReason),
    rawJobId: clean(row.RawJobId),
    jobKey: clean(row.JobKey),
    canonicalUrlKey: clean(row.CanonicalURLKey),
    catalogSlug: clean(row.CatalogSlug),
    fetchedAt: clean(row.FetchedAt),
    writerFitScore: numberOrNull(row.WriterFitScore),
    writerFitTier: clean(row.WriterFitTier),
    writerFitReasons: clean(row.WriterFitReasons),
    titleMatchType: clean(row.ConsumerTitleMatchType),
    titleMatchCategory: clean(row.ConsumerTitleMatchCategory),
    matchedTitle: clean(row.ConsumerMatchedTitle),
    titleMatchReason: clean(row.ConsumerTitleMatchReason),
  };
}

function containsPhrase(jobTitle, watchTitle) {
  return Boolean(jobTitle && watchTitle && ` ${jobTitle} `.includes(` ${watchTitle} `));
}

function isContainedTitleCollision(jobTitle, watchTitle) {
  const marketingModifiers = [
    "content marketing",
    "demand generation",
    "growth marketing",
    "marketing content",
    "product marketing",
    "social media",
  ];
  return marketingModifiers.some((term) => jobTitle.includes(term))
    && !marketingModifiers.some((term) => watchTitle.includes(term));
}

function matchFor(record, matchType, reason) {
  return {
    label: clean(record.Title),
    category: clean(record.Category),
    matchType,
    reason: `Always Review: ${reason} for ${clean(record.Category)} title "${clean(record.Title)}".`,
  };
}

function normalizeTriState(value) {
  if (value === true || String(value).toLowerCase() === "true") return true;
  if (value === false || String(value).toLowerCase() === "false") return false;
  return "unknown";
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clean(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

module.exports = {
  buildJobFinderConsumer,
  createJobFinderConsumerSelector,
  matchPersonalTitle,
  schemaVersion,
  selectJobFinderConsumerRows,
  toConsumerJob,
};
