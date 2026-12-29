const { decodeHtmlEntities } = require("../html-entities");
const { getAttribute, listingTokens } = require("./listing-markup");
const outbound = require("../outbound-http");
const { safeUrl } = require("../failure-diagnostics");
function cleanText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function getTalentBrewSlugFromUrl(value) {
  try {
    return new URL(cleanText(value)).hostname;
  } catch (error) {
    return "";
  }
}

function getTalentBrewFetchUrl(slug, sourceUrl = "") {
  const source = cleanText(sourceUrl);
  if (source) {
    try {
      const url = new URL(source);
      return new URL("/search-jobs", url).href;
    } catch (error) {
      return "";
    }
  }

  const host = cleanText(slug).replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  return host ? `https://${host}/search-jobs` : "";
}

function getTalentBrewBoardUrl(slug, sourceUrl = "") {
  return getTalentBrewFetchUrl(slug, sourceUrl);
}

function listingCount(tag, name) {
  const value = getAttribute(tag, name);
  const count = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(count) ? count : undefined;
}

function readListingCounts(html) {
  let totalPages, totalResults;
  for (const { name, tag } of listingTokens(html)) {
    if (!tag || name.startsWith("/") || !/\sdata-total-/i.test(tag)) continue;
    totalPages ??= listingCount(tag, "data-total-pages");
    totalResults ??= listingCount(tag, "data-total-job-results");
    if (totalPages !== undefined && totalResults !== undefined) break;
  }
  return { totalPages: Math.max(totalPages ?? 1, 1), totalResults: totalResults ?? 0 };
}

// Only the /job/<place>/<role>/<board>/<posting> fixture supports a URL fallback.
function postingId(url) {
  const parts = url.pathname.match(/^\/job\/([^/]+)\/([^/]+)\/\d+\/(\d+)\/?$/);
  if (!parts || ![parts[1], parts[2]].every(slug => /^[a-z0-9-]+$/i.test(slug) && /[a-z]/i.test(slug))) return "";
  return parts[3];
}

function* listingAnchors(html) {
  let anchor;
  for (const token of listingTokens(html)) {
    if (token.name === "a") {
      const href = getAttribute(token.tag, "href");
      anchor = /\/job\//i.test(href) ? { href, tag: token.tag, body: [] } : undefined;
    } else if (token.name === "/a") {
      if (anchor) yield anchor;
      anchor = undefined;
    } else if (anchor) {
      anchor.body.push(token);
    }
  }
}

function* listingValues(body, element, className) {
  let depth = 0, text = "";
  for (const token of body) {
    if (token.name === element) {
      if (!depth && className && !getAttribute(token.tag, "class").toLowerCase().split(/\s+/).includes(className)) continue;
      depth++;
    } else if (depth && token.name === "/" + element) {
      depth--;
      if (!depth) {
        const value = decodeHtmlEntities(text).replace(/\s+/g, " ").trim();
        if (value) yield value;
        text = "";
      }
    }
    if (depth) text += token.name === "br" ? " " : token.text || "";
  }
}

function collectListings(html, baseUrl, { links, errors }) {
  for (const { tag, href, body } of listingAnchors(html)) {
    const [title] = listingValues(body, "h3");
    if (!title) continue;
    const locations = Array.from(listingValues(body, "span", "job-location"));
    const url = URL.parse(href, baseUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      errors.push({ url: safeUrl(href), error: "Invalid TalentBrew listing URL" });
      continue;
    }
    if (!links.has(url.href)) links.set(url.href, { url, title, locations, ids: new Set() });
    const entry = links.get(url.href);
    const explicit = getAttribute(tag, "data-job-id");
    if (explicit) entry.ids.add(explicit);
    // Compare the original spans. One value can contain the display separator.
    if (title !== entry.title || locations.length !== entry.locations.length ||
        locations.some((value, i) => value !== entry.locations[i])) entry.conflict = true;
  }
}

function resolveListings({ links, errors }) {
  // Reconcile all claims before selecting details. A later page can add an explicit ID.
  const owners = new Map();
  for (const entry of links.values()) {
    if (!entry.ids.size) {
      const fallback = postingId(entry.url);
      if (fallback) entry.ids.add(fallback);
    }
    for (const id of entry.ids) {
      const prior = owners.get(id);
      if (prior) {
        prior.conflict = true;
        entry.conflict = true;
      } else owners.set(id, entry);
    }
  }

  const jobs = [];
  for (const { ids, title, locations, url, conflict } of links.values()) {
    if (conflict || ids.size !== 1) {
      const error = ids.size ? "Conflicting TalentBrew listing identity" : "Unresolved TalentBrew listing identity";
      errors.push({ url: safeUrl(url.href), error });
    } else {
      const [id] = ids;
      jobs.push({
        id, title, location: locations.join(" | "), url: url.href,
        ...(locations.length > 1 ? { listingLocations: locations } : {}),
      });
    }
  }
  return { jobs, errors };
}

function getListingJobs(html, baseUrl) {
  const listingIndex = { links: new Map(), errors: [] };
  collectListings(html, baseUrl, listingIndex);
  const { jobs, errors } = resolveListings(listingIndex);
  if (errors.length) {
    const error = new Error(errors[0].error + ": " + errors[0].url);
    error.code = "TALENTBREW_LISTING_IDENTITY";
    error.listingErrors = errors;
    throw error;
  }
  return jobs;
}

function parseJobPosting(html) {
  const scripts = String(html || "").match(/<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const script of scripts) {
    const payload = script.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "").trim();
    try {
      const parsed = JSON.parse(payload);
      const candidates = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed["@graph"])
          ? parsed["@graph"]
          : [parsed];
      const job = candidates.find((candidate) => {
        const type = candidate && candidate["@type"];
        return type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"));
      });
      if (job) return job;
    } catch (error) {
      // A malformed JSON-LD block should not prevent parsing a later valid block.
    }
  }

  return null;
}

function getJobLocations(jobPosting) {
  const locations = Array.isArray(jobPosting && jobPosting.jobLocation)
    ? jobPosting.jobLocation
    : [jobPosting && jobPosting.jobLocation];
  return locations
    .map((location) => {
      const address = location && location.address;
      return [address && address.addressLocality, address && address.addressRegion, address && address.addressCountry]
        .map(cleanText)
        .filter(Boolean)
        .join(", ");
    })
    .filter(Boolean)
    .join(" | ");
}

function getApplyUrl(html, baseUrl) {
  const meta = String(html || "").match(/<meta\b[^>]*name="search-job-apply-url"[^>]*>/i);
  const content = meta ? getAttribute(meta[0], "content") : "";
  return content ? new URL(content, baseUrl).toString() : "";
}

function toTalentBrewJob(listingJob, jobPosting, html, detailUrl) {
  return {
    id: listingJob.id,
    title: cleanText(jobPosting.title) || listingJob.title,
    location: getJobLocations(jobPosting) || listingJob.location,
    ...(listingJob.location ? { listingLocation: listingJob.location } : {}),
    ...(listingJob.listingLocations ? { listingLocations: listingJob.listingLocations } : {}),
    ...(jobPosting.jobLocation !== undefined ? { jobLocation: jobPosting.jobLocation } : {}),
    description: cleanText(jobPosting.description),
    datePosted: cleanText(jobPosting.datePosted),
    url: cleanText(jobPosting.url) || detailUrl,
    applicationUrl: getApplyUrl(html, detailUrl),
    department: cleanText(jobPosting.occupationalCategory),
    salary: cleanText(jobPosting.baseSalary && jobPosting.baseSalary.value && jobPosting.baseSalary.value.value),
  };
}

async function fetchText(url, timeoutMs = 30000) {
  const response = await outbound.request(url, {
    headers: { accept: "text/html,application/xhtml+xml", "user-agent": "public-job-feed-talentbrew/0.1" },
    allowHttp: true, maxBytes: 8 * outbound.MiB, timeoutMs,
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return { status: response.status, text: await response.text() };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchTalentBrewBoard(slug, sourceUrl = "", options = {}) {
  const fetchUrl = getTalentBrewFetchUrl(slug, sourceUrl);
  if (!fetchUrl) {
    const error = new Error("No usable TalentBrew fetch URL");
    error.skip = true;
    throw error;
  }

  const maximumPages = Math.min(Math.max(Number(options.maxPages) || 100, 1), 100);
  const maximumJobs = Math.min(Math.max(Number(options.maxJobs) || 1000, 1), 1000);
  const detailDelayMs = Math.max(Number(options.detailDelayMs) || 0, 0);
  const firstPage = await fetchText(fetchUrl, options.timeoutMs);
  const { totalPages, totalResults } = readListingCounts(firstPage.text);
  const listingIndex = { links: new Map(), errors: [] };
  collectListings(firstPage.text, fetchUrl, listingIndex);
  let pagesFetched = 1;
  const pagesToFetch = Math.min(totalPages, maximumPages);
  let httpStatus = firstPage.status;

  for (let page = 2; page <= pagesToFetch && listingIndex.links.size < maximumJobs; page += 1) {
    const pageUrl = new URL(fetchUrl);
    pageUrl.searchParams.set("p", String(page));
    const result = await fetchText(pageUrl.toString(), options.timeoutMs);
    httpStatus = result.status;
    pagesFetched += 1;
    collectListings(result.text, fetchUrl, listingIndex);
  }

  const { jobs: resolved, errors: listingErrors } = resolveListings(listingIndex);
  const listings = resolved.slice(0, maximumJobs);
  const detailErrors = [];
  const jobs = [];
  for (let index = 0; index < listings.length; index += 1) {
    const listing = listings[index];
    try {
      const detail = await fetchText(listing.url, options.timeoutMs);
      httpStatus = detail.status;
      const jobPosting = parseJobPosting(detail.text);
      if (!jobPosting) {
        detailErrors.push({ id: listing.id, url: safeUrl(listing.url), error: "Missing JobPosting JSON-LD" });
      } else {
        jobs.push(toTalentBrewJob(listing, jobPosting, detail.text, listing.url));
      }
    } catch (error) {
      detailErrors.push({ id: listing.id, url: safeUrl(listing.url), error: error.message });
    }
    if (detailDelayMs > 0 && index < listings.length - 1) await sleep(detailDelayMs);
  }

  return {
    fetchUrl,
    httpStatus,
    jobs,
    raw: {
      totalResults,
      totalPages,
      listingPagesFetched: pagesFetched,
      listingErrors,
      detailPagesRequested: listings.length,
      detailPagesFetched: jobs.length,
      detailErrors,
      partial: listingErrors.length > 0 || pagesFetched < totalPages || resolved.length > maximumJobs || listings.length < totalResults,
    },
  };
}

module.exports = {
  fetchTalentBrewBoard,
  getListingJobs,
  getTalentBrewBoardUrl,
  getTalentBrewFetchUrl,
  getTalentBrewSlugFromUrl,
  parseJobPosting,
};
