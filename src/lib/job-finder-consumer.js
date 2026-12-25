const { selectDedupedRows } = require("./dedupe-select");
const { normalizeTitle } = require("./job-titles");
const { resolveCompanyDisplayName } = require("./company-display-name");
const { readConditionalWorkPolicy } = require("./work-arrangement");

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

    const policy = readConditionalWorkPolicy(row);
    const description = typeof row.Description === "string" ? row.Description : "";
    const officePolicy = ["conditional", "conflicting", "incomplete"].includes(policy?.status) &&
      Array.isArray(policy.officeRequirements) && policy.officeRequirements.some(item =>
        typeof item?.sourceText === "string" && item.sourceText && description.includes(item.sourceText));
    const conditionalReview = officePolicy &&
      policy.remoteOptions.some(item => ["outside_office_area", "alternative_geography"].includes(item?.relation) &&
        typeof item.sourceText === "string" && item.sourceText && description.includes(item.sourceText));
    const restrictedReview = ["restricted", "conflicting"].includes(policy?.status) && Array.isArray(policy.geographicRestrictions) &&
      policy.geographicRestrictions.some(item => typeof item?.sourceText === "string" &&
        item.sourceText && description.includes(item.sourceText));
    if (!["Remote", "Unknown"].includes(String(row.RemoteStatus || "")) && !conditionalReview) {
      excludedWorkArrangementCount += 1;
      return;
    }

    matched.push({
      ...row,
      ...(officePolicy ? {
        // Candidate eligibility is separate from the saved flat arrangement.
        USRemoteEligible: "unknown",
        LocationReviewReason: [row.LocationReviewReason,
          policy.status === "conflicting" ? "Conflicting conditional work arrangement; candidate eligibility requires review"
            : conditionalReview ? "Conditional remote option; candidate eligibility requires review"
              : "Conditional office attendance; remote eligibility requires review"].filter(Boolean).join("; "),
      } : {}),
      ...(restrictedReview ? { USRemoteEligible: "unknown", LocationReviewReason: [row.LocationReviewReason,
        "Employer states remote geographic restrictions; candidate eligibility requires review"].filter(Boolean).join("; ") } : {}),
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
  createJobFinderConsumerSelector,
  matchPersonalTitle,
  schemaVersion,
  selectJobFinderConsumerRows,
  toConsumerJob,
};
