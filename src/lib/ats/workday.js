const { collectPages, isUsablePosting, rejectPage, validateJobResponse } = require("../failure-diagnostics");
const { fetchJson } = require("../http");

function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function parseWorkdaySlug(value) {
  const parts = cleanText(value).split("|").map(cleanText).filter(Boolean);
  if (parts.length < 3 || !/^wd\d+$/i.test(parts[1])) {
    return null;
  }

  return {
    tenant: parts[0],
    hostSegment: parts[1],
    site: parts[2],
  };
}

function getWorkdaySlugFromUrl(value) {
  const text = cleanText(value);
  if (!text) {
    return "";
  }

  try {
    const url = new URL(text);
    const hostMatch = url.hostname.match(/^([^.]+)\.(wd\d+)\.myworkdayjobs\.com$/i);
    const parts = url.pathname.split("/").filter(Boolean);

    if (!hostMatch) {
      return "";
    }

    if (parts[0] === "wday" && parts[1] === "cxs" && parts[2] && parts[3]) {
      return `${parts[2]}|${hostMatch[2]}|${parts[3]}`;
    }

    if (parts[0]) {
      return `${hostMatch[1]}|${hostMatch[2]}|${parts[0]}`;
    }

    return "";
  } catch (error) {
    return "";
  }
}

function getWorkdayFetchUrl(slug, sourceUrl = "") {
  const directUrl = cleanText(sourceUrl);
  if (directUrl && directUrl.includes("/wday/cxs/")) {
    return directUrl.split("?")[0];
  }

  const parsedFromUrl = getWorkdaySlugFromUrl(directUrl);
  const parsed = parseWorkdaySlug(parsedFromUrl || slug);
  if (!parsed) {
    return "";
  }

  return `https://${parsed.tenant}.${parsed.hostSegment}.myworkdayjobs.com/wday/cxs/${parsed.tenant}/${parsed.site}/jobs`;
}

function getWorkdayBoardUrl(slug, sourceUrl = "") {
  const directUrl = cleanText(sourceUrl);
  if (directUrl && !directUrl.includes("/wday/cxs/")) {
    return directUrl;
  }

  const parsed = parseWorkdaySlug(getWorkdaySlugFromUrl(directUrl) || slug);
  if (!parsed) {
    return directUrl;
  }

  return `https://${parsed.tenant}.${parsed.hostSegment}.myworkdayjobs.com/${parsed.site}`;
}

// Workday search may supply a bullet (for example a location) as RawJobId.
function getWorkdayPostingIdentity(row) {
  const board = cleanText(row.CatalogSlug).toLowerCase();
  const value = row.URL || row.ListingURL || row.RawJobURL;
  if (!board || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.port) return null;
  // Keep observations separate when a link has an unknown selector.
  if (url.hash && url.hash.toLowerCase() !== "#apply") return null;
  for (const key of url.searchParams.keys()) {
    if (!/^utm_/i.test(key) && key.toLowerCase() !== "source") return null;
  }
  url.pathname = url.pathname.replace(/^\/[a-z]{2}-[a-z]{2}\//i, "/");
  if (getWorkdaySlugFromUrl(url.href).toLowerCase() !== board) return null;
  // Require one title/ID delimiter. A partial ID could link different requisitions.
  const requisition = /^\/[^/]+\/job\/(?:[^/]+\/)?[^/_]+_([a-z]*-?\d+[a-z]*(?:-\d+)*)\/?$/i.exec(url.pathname);
  if (!requisition || !/[1-9]/.test(requisition[1])) return null;
  return { source: `workday:${board}`, rawJobId: cleanText(row.RawJobId), postingId: requisition[1] };
}

function getWorkdayListingUrl(externalPath, board) {
  const boardUrl = cleanText(board).replace(/\/+$/g, "");
  return externalPath.startsWith("http")
    ? externalPath
    : externalPath
      ? `${boardUrl}${externalPath.startsWith("/") ? "" : "/"}${externalPath}`
      : boardUrl;
}

async function fetchWorkdayBoard(slug, sourceUrl = "") {
  const fetchUrl = getWorkdayFetchUrl(slug, sourceUrl);
  if (!fetchUrl) {
    const error = new Error("No usable Workday fetch URL");
    error.skip = true;
    throw error;
  }

  const limit = 20;
  const maximumJobs = 2000;
  const boardUrl = getWorkdayBoardUrl(slug, sourceUrl);
  const postingFields = ["title", "jobTitle", "externalPath", "externalUrl", "url", "jobReqId"];
  return collectPages(async (progress, requestPage) => {
    const jobs = [];
    const seen = new Set();
    let allKeysKnown = true;
    let allowLaterZeroTotal = false;
    let usedLaterZeroTotal = false;
    for (let page = 0; page < maximumJobs / limit; page++) {
      const offset = jobs.length;
      const result = await requestPage(() => fetchJson(fetchUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ appliedFacets: {}, limit, offset, searchText: "" }),
      }));
      const data = result.data;
      const batch = validateJobResponse(result, ["jobPostings", "jobs", "data.jobPostings"], { completeBoard: true });
      progress.retrieved_records += batch.length;
      progress.distinct_listing_keys = null;
      const value = data.total;
      // Some CXS boards send the count only at offset zero. Later populated
      // jobPostings pages carry a numeric zero, including the final page.
      const cxsPage = result.status === 200 && batch === data.jobPostings;
      if (page === 0) allowLaterZeroTotal = cxsPage && Number.isSafeInteger(value) && value > 0;
      if (allowLaterZeroTotal && offset > 0 && cxsPage && value === 0 && batch.length > 0) {
        usedLaterZeroTotal = true;
      } else if (value !== undefined) {
        const total = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
        if (!Number.isSafeInteger(total) || total < 0) rejectPage(result, "invalid_total", "schema_validation_failure");
        if (progress.expected_records !== null && total !== progress.expected_records) {
          progress.conflicting_total = total;
          rejectPage(result, "total_changed");
        }
        progress.expected_records = total;
        if (total > maximumJobs) rejectPage(result, "collection_limit");
      }
      if (data.partial === true || data.nextCursor) rejectPage(result, "unsupported_continuation");
      if (batch.length > limit) rejectPage(result, "page_size_exceeded");
      const expected = progress.expected_records;
      if (expected !== null && progress.retrieved_records > expected) rejectPage(result, "total_exceeded");
      if (expected !== null && progress.retrieved_records < expected && (data.hasMore === false || data.moreDataAvailable === false)) {
        allowLaterZeroTotal = false;
        if (usedLaterZeroTotal) rejectPage(result, "continuation_conflict");
      }
      const invalid = batch.filter(record => !isUsablePosting(record, postingFields)).length;
      if (invalid) {
        progress.invalid_records = invalid;
        rejectPage(result, "invalid_posting", invalid === batch.length ? "schema_validation_failure" : "incomplete_collection");
      }
      const pageKeys = [];
      for (const record of batch) {
        const listing = cleanText(record.externalPath || record.externalUrl || record.url);
        const url = listing && getWorkdayListingUrl(listing, boardUrl);
        const identity = getWorkdayPostingIdentity({ CatalogSlug: slug, URL: url });
        const key = identity ? "req:" + identity.postingId.toLowerCase() : url;
        if (!key && (offset > 0 || expected !== progress.retrieved_records)) rejectPage(result, "unverified_page_identity");
        if (key) pageKeys.push(key);
        else allKeysKnown = false;
      }
      // Raw totals include the entries actually returned, before any grouping.
      const overlap = pageKeys.some(key => seen.has(key));
      for (const key of pageKeys) seen.add(key);
      progress.distinct_listing_keys = allKeysKnown ? seen.size : null;
      if (overlap) rejectPage(result, "page_overlap");
      if (usedLaterZeroTotal && seen.size !== progress.retrieved_records) rejectPage(result, "duplicate_listing_key");
      jobs.push(...batch);
      if (expected !== null && jobs.length === expected) {
        if (data.hasMore === true || data.moreDataAvailable === true) {
          rejectPage(result, "continuation_conflict");
        }
        return { fetchUrl, httpStatus: result.status, jobs, raw: { total: expected, jobPostings: jobs }, stopReason: "declared_total" };
      }
      if (expected === null && batch.length < limit) rejectPage(result, "missing_total");
      if (!batch.length) rejectPage(result, "unexpected_empty_page");
      if (jobs.length >= maximumJobs || page + 1 === maximumJobs / limit) rejectPage(result, "collection_limit");
    }
  });
}

module.exports = {
  fetchWorkdayBoard,
  getWorkdayListingUrl,
  getWorkdayPostingIdentity,
  getWorkdayBoardUrl,
  getWorkdayFetchUrl,
  getWorkdaySlugFromUrl,
  parseWorkdaySlug,
};
