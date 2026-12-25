const { decodeHtmlEntities, htmlToText: decodeHtml } = require("../html-entities");
const { collectPages, rejectPage } = require("../failure-diagnostics");
const { fetchText: requestText } = require("../http");
const fetchText = url => requestText(url, { timeoutMs: 30000, headers: { "user-agent": "public-job-feed-icims/1.0" } });

function cleanText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function getICIMSSlugFromUrl(value) {
  const text = cleanText(value);
  if (!text) return "";
  try {
    const host = new URL(text).hostname.split(".")[0] || "";
    return host.replace(/^careers-/i, "");
  } catch (error) {
    return "";
  }
}

function getHostLabel(slug) {
  const value = cleanText(slug).replace(/\.icims\.com.*$/i, "");
  if (!value) return "";
  if (/^careers-/i.test(value)) return value;
  if (/^-careers-/i.test(value)) return value.slice(1);
  return `careers-${value}`;
}

function getICIMSFetchUrl(slug, sourceUrl = "") {
  const directUrl = cleanText(sourceUrl);
  if (directUrl) {
    try {
      const url = new URL(directUrl);
      url.pathname = "/jobs/search";
      url.search = "?ss=1&searchRelation=keyword_all&in_iframe=1";
      return url.toString();
    } catch (error) {
      return directUrl;
    }
  }
  const hostLabel = getHostLabel(slug);
  return hostLabel
    ? `https://${hostLabel}.icims.com/jobs/search?ss=1&searchRelation=keyword_all&in_iframe=1`
    : "";
}

function getICIMSBoardUrl(slug, sourceUrl = "") {
  const fetchUrl = getICIMSFetchUrl(slug, sourceUrl);
  return fetchUrl ? fetchUrl.replace(/\?.*$/, "") : "";
}

function parseCards(html) {
  const jobs = [];
  let cardCount = 0;
  const markup = String(html || "").replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, "");
  const starts = [...markup.matchAll(/<li\b[^>]*>/gi)].filter(([tag]) => {
    const classes = /\sclass\s*=\s*(["'])(.*?)\1/i.exec(tag);
    return classes && classes[2].toLowerCase().split(/\s+/).includes("icims_jobcarditem");
  });
  const endTag = /<\/li\s*>/gi;
  let outside = "", previousEnd = 0;
  for (const [index, start] of starts.entries()) {
    cardCount++;
    outside += markup.slice(previousEnd, start.index);
    endTag.lastIndex = start.index + start[0].length;
    const end = endTag.exec(markup);
    const next = starts[index + 1]?.index ?? markup.length;
    if (!end || end.index >= next) { previousEnd = next; continue; }
    previousEnd = endTag.lastIndex;
    const card = markup.slice(start.index, previousEnd);
    const linkMatch = card.match(/<a\b[^>]*\shref=["']([^"']*\/jobs\/(\d+)\/[^"']+)["'][^>]*>[\s\S]*?<h3\b[^>]*>([\s\S]*?)<\/h3>/i);
    if (!linkMatch || !decodeHtml(linkMatch[3])) continue;
    const locationBlock = card.match(/class="[^"]*header left[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const descriptionBlock = card.match(/class="[^"]*description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const locationSpans = locationBlock
      ? Array.from(locationBlock[1].matchAll(/<span[^>]*>([\s\S]*?)<\/span>/gi)).map((match) => decodeHtml(match[1]))
      : [];
    const fields = [...card.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)]
      .map(([, label, value]) => [decodeHtml(label), decodeHtml(value)]);
    const labeledLocations = fields.filter(([label]) => /^location\b/i.test(label))
      .map(([, value]) => value).filter(Boolean);
    const telecommute = fields.find(([label]) => /^telecommute$/i.test(label))?.[1];
    const headerLocation = /^id$/i.test(locationSpans[0]) && locationSpans.length <= 2
      ? "" : locationSpans.filter(Boolean).at(-1) || "";
    jobs.push({
      id: linkMatch[2],
      title: decodeHtml(linkMatch[3]),
      url: decodeHtmlEntities(linkMatch[1]).replace(/([?&])in_iframe=1(&|$)/, "$1").replace(/[?&]$/, ""),
      location: labeledLocations.join(" | ") || headerLocation,
      ...(telecommute ? { telecommute } : {}),
      description: descriptionBlock ? decodeHtml(descriptionBlock[1]) : "",
    });
  }
  return { jobs, cardCount, outside: outside + markup.slice(previousEnd) };
}

function parseICIMSJobs(html) {
  return parseCards(html).jobs;
}

// A hidden no-results template can coexist with a populated search page.
function visibleControls(html) {
  const tags = /<(\/?)([a-z][\w:-]*)\b([^>]*)>/gi;
  let hiddenTag = "", depth = 0, start = 0, visible = "";
  for (const tag of html.matchAll(tags)) {
    const [, closing, name, attrs] = tag;
    const type = name.toLowerCase();
    if (depth) {
      if (type === hiddenTag) depth += closing ? -1 : 1;
      if (!depth) start = tag.index + tag[0].length;
    } else if (!closing && /\s(?:hidden(?:\s|=|$)|aria-hidden\s*=\s*["']true["']|style\s*=\s*["'][^"']*display\s*:\s*none\b)/i.test(attrs)) {
      visible += html.slice(start, tag.index);
      start = tag.index + tag[0].length;
      if (!/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(type)) {
        hiddenTag = type;
        depth = 1;
      }
    }
  }
  return visible + (depth ? "" : html.slice(start));
}

// Only recognized search controls outside posting cards supply page evidence.
function attribute(attrs, name) {
  return new RegExp("\\s" + name + "\\s*=\\s*([\"'])(.*?)\\1", "i").exec(attrs)?.[2] || "";
}

function readSearchControls(html, requestUrl) {
  const labels = [], linkedPages = [], linkedTotals = [];
  let empty = false, invalid = false, next = false;

  function readPager(content) {
    const plain = content.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_, attrs, body) => {
      const text = decodeHtml(body);
      const number = /^Page\s+(\d+)\s+of\s+(\d+)(\s*,\s*Current Page)?$/i.exec(text);
      const classes = attribute(attrs, "class").split(/\s+/);
      const href = attribute(attrs, "href").replace(/&amp;/gi, "&");
      const link = href && URL.parse(href, requestUrl);
      if (!link || link.origin !== requestUrl.origin || link.pathname !== requestUrl.pathname) {
        invalid = true;
        return " ";
      }
      const values = link.searchParams.getAll("pr");
      if (classes.includes("invisible") && !number && values.length === 1 && values[0] === "") return " ";
      if (values.length !== 1 || !/^\d+$/.test(values[0])) {
        invalid = true;
        return " ";
      }
      const index = Number(values[0]);
      linkedPages.push(index);
      if (number) {
        const page = Number(number[1]), last = Number(number[2]);
        linkedTotals.push(last);
        if (page !== index + 1 || page > last || !Number.isSafeInteger(last)) invalid = true;
        if (classes.includes("selected") || number[3]) labels.push([page, last]);
      } else if (classes.includes("selected")) invalid = true;
      if (!classes.includes("invisible") && /^next\b/i.test(text)) next = true;
      return " ";
    });
    if (/<a\b/i.test(plain)) invalid = true;
    for (const [, page, last] of decodeHtml(plain).matchAll(/\bpage\s+(\d+)\s+of\s+(\d+)\b/gi)) {
      labels.push([Number(page), Number(last)]);
    }
  }

  const visible = visibleControls(html);
  // Match the complete control, including nested divs in the page selector.
  let section, depth = 0;
  for (const tag of visible.matchAll(/<(\/?)(div|span|nav|p|h2)\b([^>]*)>/gi)) {
    const [, closing, name, attrs] = tag;
    const type = name.toLowerCase();
    if (section) {
      if (type !== section.tag) continue;
      depth += closing ? -1 : 1;
      if (depth) continue;
      const content = visible.slice(section.start, tag.index);
      const text = decodeHtml(content);
      if (section.kind === "heading") {
        const match = /^Search Results\s+Page\s+(\d+)\s+of\s+(\d+)$/i.exec(text);
        if (match) labels.push([Number(match[1]), Number(match[2])]);
        else if (/\bpage\b/i.test(text)) invalid = true;
      } else if (section.kind === "status") {
        if (/^(?:there are currently no job openings|no jobs (?:were )?found|no results found)[.!]?$/i.test(text)) empty = true;
      } else readPager(content);
      section = undefined;
    } else if (!closing) {
      const classes = attribute(attrs, "class").toLowerCase().split(/\s+/);
      let kind;
      if (type === "h2" && classes.includes("icims_subheader_jobs")) kind = "heading";
      else if (classes.includes("icims_infomsg") || attribute(attrs, "role").toLowerCase() === "status") kind = "status";
      else if (classes.some(c => /^icims_paging\w*$/.test(c)) || attribute(attrs, "aria-label").toLowerCase() === "pagination") kind = "pager";
      if (kind) {
        depth = 1;
        section = { tag: type, start: tag.index + tag[0].length, kind };
      }
    }
  }
  return { labels, empty, linkedPages, linkedTotals, next, invalid: invalid || Boolean(section) };
}

async function fetchICIMSBoard(slug, sourceUrl = "") {
  const fetchUrl = getICIMSFetchUrl(slug, sourceUrl);
  if (!fetchUrl) {
    const error = new Error("No usable iCIMS fetch URL");
    error.skip = true;
    throw error;
  }
  const maximumPages = 20;
  return collectPages(async (progress, requestPage) => {
    const jobsById = new Map();
    for (let page = 0; page < maximumPages; page++) {
      const url = new URL(fetchUrl);
      url.searchParams.set("pr", String(page));
      const result = await requestPage(() => fetchText(url.toString()));
      if (result.diagnostics.response_detail === "access_challenge") rejectPage(result, "access_challenge", "unexpected_content_type");
      if (result.diagnostics.redirected) {
        const final = new URL(result.diagnostics.final_url);
        if (final.origin !== url.origin || final.pathname !== url.pathname) rejectPage(result, "search_redirect");
      }
      const { jobs, cardCount, outside } = parseCards(result.text);
      progress.retrieved_records += cardCount;
      progress.distinct_postings = null;
      if (jobs.length !== cardCount || /<a\b[^>]*\shref=["'][^"']*\/jobs\/\d+\/[^"']*\/job\b/i.test(outside)) {
        rejectPage(result, "invalid_card", jobs.length ? "incomplete_collection" : "schema_validation_failure");
      }
      const overlap = jobs.some(job => jobsById.has(job.id));
      for (const job of jobs) jobsById.set(job.id, job);
      progress.distinct_postings = jobsById.size;
      if (overlap) rejectPage(result, "page_overlap");
      const { labels, empty, linkedPages, linkedTotals, next, invalid } = readSearchControls(outside, url);
      if (invalid) rejectPage(result, "invalid_page_controls");
      let atEnd = false;
      for (const [current, last] of labels) {
        if (current !== page + 1 || last < current || !Number.isSafeInteger(last)) rejectPage(result, "page_number_mismatch");
        if (progress.expected_pages !== undefined && progress.expected_pages !== last) rejectPage(result, "page_count_changed");
        progress.expected_pages = last;
        atEnd = current === last;
      }
      if (linkedTotals.some(total => progress.expected_pages !== undefined && total !== progress.expected_pages)) {
        rejectPage(result, "page_count_changed");
      }
      if (empty && (jobs.length || page > 0 || progress.expected_pages > 1)) rejectPage(result, "unexpected_empty_page");
      if (!jobs.length && !empty) rejectPage(result, "unrecognized_page", "schema_validation_failure");
      if (empty || atEnd) {
        const nextLink = /<(?:a|link)\b[^>]*\srel=["'][^"']*\bnext\b[^"']*["']/i.test(outside);
        if (next || nextLink || linkedPages.some(pr => pr > page) || !/<\/html\s*>\s*$/i.test(outside)) {
          rejectPage(result, "unverified_end");
        }
        return {
          fetchUrl, httpStatus: result.status, jobs: [...jobsById.values()],
          raw: { parsedFromHtml: true, jobCount: jobsById.size },
          stopReason: empty ? "explicit_empty" : "last_page",
        };
      }
      if (page + 1 === maximumPages) rejectPage(result, "collection_limit");
    }
  });
}

module.exports = {
  fetchICIMSBoard,
  getICIMSBoardUrl,
  getICIMSFetchUrl,
  getICIMSSlugFromUrl,
  parseICIMSJobs,
};
