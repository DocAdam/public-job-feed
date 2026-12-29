const outbound = require("./outbound-http");
const { urlOutcome } = require("./url-check-outcomes");
const { safeUrl } = require("./failure-diagnostics");
const knownBadFinalUrlPatterns = [
  /[?&]error=true(?:&|$)/i,
  /\/404(?:\/|$)/i,
  /\/not-found(?:\/|$)/i,
  /\/job-not-found(?:\/|$)/i,
];

const knownBadPageTextPatterns = [
  /\bjob (?:is )?no longer available\b/i,
  /\bposting (?:is )?no longer available\b/i,
  /\bposition (?:has been )?filled\b/i,
  /\bjob not found\b/i,
  /\bpage not found\b/i,
  /\bthis job is closed\b/i,
  /\bthis position is closed\b/i,
  /\bno longer accepting applications\b/i,
];
const confirmedDeadUrls = new Set([
  // User confirmed Unity job 7921865 inactive on 2026-09-23.
  "https://unity.com/careers/positions?gh_jid=7921865",
  "https://unity.com/careers/positions/7921865?gh_jid=7921865",
  "https://jobs.ashbyhq.com/arketa/3bf07433-ac6b-45bd-bd48-5c3351c9c340",
  "https://jobs.ashbyhq.com/bjakcareer/faebc310-bb09-4cb9-9abb-e7b661e81404",
  "https://jobs.ashbyhq.com/clipboard/1e2cd9dc-78ba-4fc8-a327-3bcd4b9712a1",
  "https://jobs.ashbyhq.com/fitt/337f6c68-bffa-45be-84e6-51c8dc4ae703",
  "https://jobs.ashbyhq.com/kong/99cb9821-3f79-4336-a88c-1c97cdc84d4e",
  "https://jobs.ashbyhq.com/onhires/361f7d50-6e1b-4ab3-adfe-ee1226302cdf",
  "https://jobs.ashbyhq.com/parity/82fb9e54-1d83-477e-9618-b53df5dadb1e",
  "https://jobs.ashbyhq.com/telus-digital/6bb27489-8dc9-4946-866b-7157acd1fad1",
]);

function normalizeUrl(value) {
  const raw = String(value || "").replace(/\s+/g, " ").trim();
  const hyperlinkMatch = raw.match(/^=HYPERLINK\(\s*"([^"]+)"/i);
  const url = hyperlinkMatch ? hyperlinkMatch[1] : raw;

  if (!url) {
    return "";
  }

  if (/^https?:\/\//i.test(url)) {
    return url;
  }

  if (/^[\w.-]+\.[a-z]{2,}(?:\/|$)/i.test(url)) {
    return `https://${url}`;
  }

  return url;
}

function normalizeUrlKey(value) {
  return normalizeUrl(value).replace(/\/+$/, "").toLowerCase();
}

const { greenhouseBoardHost, greenhouseJobId } = require("./greenhouse-posting");

function ashbyJobHost(hostname) {
  return String(hostname || "").toLowerCase() === "jobs.ashbyhq.com";
}

function isAshbyEmptyJobShell(originalUrl, pageSample) {
  if (!ashbyJobHost(originalUrl.hostname)) {
    return false;
  }

  // Ashby returns this otherwise-successful generic document for removed job
  // IDs. Active jobs use a title in the form "<role> @ <company>".
  return /<title\b[^>]*>\s*jobs\s*<\/title>/i.test(pageSample);
}

function greenhouseBoardSlug(url) {
  if (!greenhouseBoardHost(url.hostname)) {
    return "";
  }

  const parts = url.pathname.split("/").filter(Boolean);
  const jobsIndex = parts.findIndex((part) => part === "jobs");
  if (jobsIndex > 0) {
    return parts[jobsIndex - 1] || "";
  }

  return parts[0] || "";
}

async function confirmGreenhouseJobViaApi(originalUrl, signal) {
  const slug = greenhouseBoardSlug(originalUrl);
  const jobId = greenhouseJobId(originalUrl);
  if (!slug || !jobId || originalUrl.hostname === "job-boards.eu.greenhouse.io") {
    return false;
  }

  try {
    const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=false`;
    const response = await outbound.request(apiUrl, {
      allowedHost: "boards-api.greenhouse.io", signal,
      headers: {
        accept: "application/json",
        "user-agent": "Mozilla/5.0 public-job-feed-url-checker",
      },
    });
    if (!response.ok) {
      return false;
    }

    const data = await response.json();
    const jobs = Array.isArray(data && data.jobs) ? data.jobs : [];
    return jobs.some(candidate => String(candidate?.id || "") === jobId);
  } catch (error) {
    if (error.category) throw error;
    return false;
  }
}

const generalCareersPages = new Set([
  "jobs", "careers", "positions", "openings", "open-positions", "open-roles", "open-jobs",
  "all-jobs", "job-opportunities", "current-openings", "job-openings", "job-board", "job-listings", "job-search", "search-jobs",
  "search", "search-results", "job-search-results",
]);

function boardComparisonPath(pathname) {
  // Decode only unreserved characters. An encoded slash is part of a segment.
  const decoded = pathname.replace(/%([0-9a-f]{2})/gi, (escape, hex) => {
    const character = String.fromCharCode(parseInt(hex, 16));
    return /[a-z0-9._~-]/i.test(character) ? character : escape;
  });
  return decoded.replace(/\/+/g, "/").replace(/\/$/, "")
    .replace(/\/index\.(?:html?|aspx)$/i, "").replace(/\.(?:html?|aspx)$/i, "");
}

function isGeneralCareersPage({ hostname, pathname }, id) {
  // Keep the observed URLs and posting IDs intact.
  const path = boardComparisonPath(pathname);
  const page = path.split("/").pop().replace(/_/g, "-").toLowerCase();
  // A search directory can end in two segments. A posting below it still has its own path.
  const general = !page || generalCareersPages.has(page) || /\/search\/results$/i.test(path);
  // A board slug or a query for a different provider cannot identify a posting.
  if (greenhouseBoardHost(hostname) || ashbyJobHost(hostname) || hostname === "jobs.lever.co")
    return general || /^\/[^/]+$/.test(path);
  if (hostname.endsWith(".myworkdayjobs.com"))
    return general || /^\/(?:[a-z]{2}-[a-z]{2}\/)?[^/]+$/i.test(path);
  if (hostname.endsWith(".bamboohr.com")) return general || /^\/careers\/list$/i.test(path);
  if (hostname.endsWith(".icims.com")) return general;
  // An employer can use a Greenhouse selector on its own careers page.
  return general && !id;
}

function postingId(url) {
  if (greenhouseBoardHost(url.hostname)) return greenhouseJobId(url);
  const ids = url.searchParams.getAll("gh_jid");
  if (ids.length) return ids.length === 1 && /^\d+$/.test(ids[0]) ? ids[0] : "";
  if (url.hostname.endsWith(".icims.com")) return url.pathname.match(/^\/jobs\/(\d+)(?:\/|$)/)?.[1] || "";
  if (url.hostname.endsWith(".myworkdayjobs.com"))
    return url.pathname.split("/").pop().split("_").slice(1).join("_");
  if (ashbyJobHost(url.hostname) || url.hostname === "jobs.lever.co") {
    return url.pathname.split("/").filter(Boolean)[1] || "";
  }
  return "";
}

function classifyUrlResult({ originalUrl, finalUrl, httpStatus, ok, pageSample = "" }) {
  const result = (reasonCode, issue) => ({reasonCode, issue});
  if (!ok && ![404, 410].includes(httpStatus)) {
    return result(httpStatus === 429 ? "RATE_LIMITED" : "HTTP_ERROR", "HTTP " + httpStatus);
  }
  const text = String(finalUrl || "");
  let final;
  try { final = new URL(text); }
  catch { return result("UNKNOWN_DESTINATION", "Could not verify the final URL."); }
  const before = postingId(originalUrl), after = postingId(final);
  for (const url of [originalUrl, final]) {
    if (greenhouseBoardHost(url.hostname) && url.searchParams.has("gh_jid") && !greenhouseJobId(url)) {
      return result("UNKNOWN_DESTINATION", "The job path and posting number need review.");
    }
  }
  // Check the destination before using its status or text as evidence of closure.
  if ((before && !after) || isGeneralCareersPage(final, after)) {
    return result("GENERIC_DESTINATION", "The link opened a general careers page. This posting could not be verified.");
  }
  if (before && after && (before !== after ||
      (greenhouseBoardHost(originalUrl.hostname) && greenhouseBoardHost(final.hostname) &&
        greenhouseBoardSlug(originalUrl) !== greenhouseBoardSlug(final)))) {
    return result("CHANGED_POSTING", "The destination identifies a different posting.");
  }
  const redirected = originalUrl.href !== final.href;
  // A redirect may preserve a recognizable job ID, but an error at the
  // destination cannot establish closure at the original posting URL.
  const unverified = () => result("UNKNOWN_DESTINATION", "The redirected posting needs verification.");
  if (redirected && !(before && before === after && final.hostname === originalUrl.hostname))
    return unverified();
  const closure = (code, issue) => redirected ? unverified() : result(code, issue);
  if (!ok) return closure("HTTP_CLOSED", "HTTP " + httpStatus);
  if (knownBadFinalUrlPatterns.some(pattern => pattern.test(text))) {
    return closure("EXPIRED_DESTINATION", "Final URL matches a known expired/error page pattern.");
  }
  if (knownBadPageTextPatterns.some(pattern => pattern.test(pageSample))) {
    return closure("CLOSED_PAGE", "Page text matches a known closed/not-found job pattern.");
  }
  if (isAshbyEmptyJobShell(originalUrl, pageSample)) {
    return closure("ASHBY_EMPTY_SHELL", "Ashby job URL returned an empty generic Jobs page.");
  }
  return result(before && after === before ? "POSTING_ROUTE" : "PAGE_REACHED", "");
}

// Compatibility for callers that display the issue without making a decision.
function classifyUrlIssue(input) {
  return classifyUrlResult(input).issue;
}

// A search page can mention both a title and an ID in unrelated listings.
// Only a single structured posting, bound to this exact route, counts.
function jobPostings(sample) {
  const postings = [];
  for (const match of sample.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let value;
    try { value = JSON.parse(match[1]); } catch { continue; }
    for (const item of [value].flat()) {
      for (const node of [item, ...(Array.isArray(item?.["@graph"]) ? item["@graph"] : [])]) {
        if (node?.["@type"] === "JobPosting") postings.push(node);
      }
    }
  }
  return postings;
}
function postingMatches(sample, expected) {
  const postings = jobPostings(sample);
  if (postings.length !== 1) return false;
  const item = postings[0];
  const identifier = item.identifier?.value ?? item.identifier;
  return item.title === expected.title && String(identifier) === expected.id &&
    item.url === expected.url && (!item.validThrough || Date.parse(item.validThrough) > Date.now());
}

async function readResponseSample(response) {
  const contentType = response.headers.get("content-type") || "";
  if (!/text|html|json|xml/i.test(contentType) || !response.body) {
    return "";
  }

  return response.text();
}

function buildResult(result) {
  return {
    ok: urlOutcome(result) === "passed",
    reasonCode: result.reasonCode || "INCONCLUSIVE",
    ...(result.detailProof ? {detailProof:result.detailProof} : {}),
    status: result.status || "",
    issue: result.issue || "",
    httpStatus: result.httpStatus || "",
    finalUrl: safeUrl(result.finalUrl),
    durationMs: result.durationMs || 0,
    checkedAt: result.checkedAt || new Date().toISOString(),
  };
}

async function checkJobUrl(rawUrl, options = {}) {
  const started = Date.now();
  const checkedAt = new Date().toISOString();
  const timeoutMs = options.timeoutMs || 15000;
  const normalizedUrl = normalizeUrl(rawUrl);

  if (!normalizedUrl) {
    return buildResult({
      reasonCode: "MISSING_URL",
      status: "Missing URL",
      issue: "URL cell is empty.",
      checkedAt,
      durationMs: Date.now() - started,
    });
  }

  let originalUrl;
  try {
    originalUrl = new URL(normalizedUrl);
  } catch (error) {
    return buildResult({
      reasonCode: "INVALID_URL",
      status: "Invalid URL",
      issue: "Could not parse URL.",
      checkedAt,
      durationMs: Date.now() - started,
    });
  }

  if (confirmedDeadUrls.has(normalizeUrlKey(originalUrl.toString()))) {
    return buildResult({
      reasonCode: "REVIEWED_DEAD",
      status: "Bad",
      issue: "URL is on the reviewed confirmed-dead job URL list.",
      finalUrl: originalUrl.toString(),
      checkedAt,
      durationMs: Date.now() - started,
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await outbound.request(originalUrl, {
      allowHttp: true, prefixBytes: 65536, maxBytes: 4 * outbound.MiB, timeoutMs,
      signal: controller.signal,
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "user-agent": "Mozilla/5.0 public-job-feed-url-checker",
      },
    });
    const finalUrl = response.url || originalUrl.toString();
    if (response.status === 429) {
      return buildResult({
        reasonCode: "RATE_LIMITED",
      status: "Rate Limited",
        issue: "HTTP 429; URL was not pruned because the site rate-limited the checker.",
        httpStatus: response.status,
        finalUrl,
        checkedAt,
        durationMs: Date.now() - started,
      });
    }

    if (response.status === 406 && greenhouseJobId(originalUrl)) {
      const apiConfirmation = await confirmGreenhouseJobViaApi(originalUrl, controller.signal);
      if (apiConfirmation) {
        return buildResult({
          reasonCode: "INCONCLUSIVE",
      status: "Greenhouse Detail 406",
          issue:
            "HTTP 406 from Greenhouse detail page; Greenhouse board API still lists this job, so it was kept for review.",
          httpStatus: response.status,
          finalUrl,
          checkedAt,
          durationMs: Date.now() - started,
        });
      }
    }

    const pageSample = await readResponseSample(response);
    const {reasonCode, issue} = classifyUrlResult({
      originalUrl,
      finalUrl,
      httpStatus: response.status,
      ok: response.ok,
      pageSample,
    });

    // Keep the existing response in memory only for the enrolled correction check.
    if (options.captureEvidence) options.captureEvidence(pageSample, finalUrl === originalUrl.href);
    let detailProof;
    const expected = options.expectedPosting;
    if (expected && reasonCode === "POSTING_ROUTE" && finalUrl === originalUrl.href &&
        response.status === 200 && expected.id && expected.title && expected.url === rawUrl &&
        postingMatches(pageSample, expected)) {
      detailProof = {id:expected.id, title:expected.title,
        sampleSha256:require("node:crypto").createHash("sha256").update(pageSample).digest("hex")};
    }
    return buildResult({
      detailProof,
      status: ["POSTING_ROUTE","PAGE_REACHED"].includes(reasonCode) ? "Good" : "Bad",
      reasonCode,
      issue,
      httpStatus: response.status,
      finalUrl,
      checkedAt,
      durationMs: Date.now() - started,
    });
  } catch (error) {
    return buildResult({
      status: error.name === "AbortError" ? "Timeout" : ({
        destination_policy: "Policy Rejected", resolution_failure: "DNS Failure",
        redirect_failure: "Redirect Failure", body_limit: "Response Limit",
      }[error.category] || "Fetch Error"),
      issue:
        error && error.name === "AbortError"
          ? `Timed out after ${timeoutMs}ms.`
          : error.category ? error.message : "Network request failed.",
      finalUrl: "",
      checkedAt,
      durationMs: Date.now() - started,
    });
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  checkJobUrl,
  jobPostings,
  classifyUrlIssue,
  classifyUrlResult,
  normalizeUrl,
  isAshbyEmptyJobShell,
};
