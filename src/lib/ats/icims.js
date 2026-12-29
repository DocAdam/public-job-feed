const { getAttribute, listingTokens } = require("./listing-markup");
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

function* headerTokens(tokens) {
  let depth = 0;
  for (const token of tokens) {
    if (!depth) {
      if (token.name !== "div") continue;
      const classes = getAttribute(token.tag, "class").toLowerCase().split(/\s+/);
      if (classes.includes("header") && classes.includes("left")) depth = 1;
      continue;
    }
    if (token.name === "div") depth++;
    if (token.name === "/div" && --depth === 0) return;
    yield token;
  }
}

function fieldText(text) {
  return decodeHtmlEntities(text).replace(/\s+/g, " ").trim();
}

function visibleText(token) {
  return token.text ?? (/^\/?(?:br|div|p|li|section|address|tr|td|ul|ol|h[1-6])$/.test(token.name) ? " " : "");
}

const locationLabel = /^(?:job )?location(?:s|\(s\))?(?:\s*:\s*locations?)?\s*:?$/i;

// Resolve only spacing before splitting a field. Decode the actual value once.
function fieldSpacing(text) {
  return text.replace(/&(?:nbsp|#\d+|#x[\da-f]+);/gi, entity => fieldText(entity) ? entity : " ");
}

function headerField(parts, label) {
  const text = parts.map(part => part.text ?? part).join("");
  const value = fieldText(text);
  const idLabel = /^(?:job )?id\s*:?$/i;
  const inlineId = /^(?:(?:job )?id\s*:\s*\S|job id\s+\S|id\s+(?:REQ-)?\d)/i;
  let field = label ? "other" : "";
  if (locationLabel.test(value)) field = "location";
  else if (idLabel.test(value)) field = "id";
  else if (inlineId.test(value)) field = "inlineId";
  return { value, field, label, text };
}

function hasText(part) {
  return typeof part === "string" && fieldText(part) !== "";
}

const requisitionNumber = /^(?:REQ-)?\d+(?:-\d+)*$/i;

function isHeaderBoundary(part, index, parts) {
  if (!part.field) return false;
  if (part.label || !/^id$/i.test(part.value)) return true;
  // A bare ID can end a place such as "Boise, ID". A following requisition
  // number distinguishes an ID field even in a wrapper with plain text.
  for (let i = index + 1; i < parts.length; i++) {
    const value = parts[i].value ?? fieldText(parts[i]);
    if (value) return requisitionNumber.test(value);
  }
  return false;
}

function appendValues(parts, target) {
  // Direct text can complete a formatted value. Sibling value spans
  // still start separate places, even after a suffix.
  let fragments = [];
  let hasSpan = false;
  let readingId = target.at(-1)?.field === "id";
  let idStarted = false;
  function flush() {
    if ((readingId && idStarted) || fragments.some(hasText)) target.push(headerField(fragments, false));
    else for (const part of fragments) if (typeof part !== "string") target.push(part);
    fragments = [];
    hasSpan = false;
  }
  // A requisition owns one value. Formatting can split its digits, and
  // a separator after the label is not itself a value.
  for (const part of parts) {
    const isField = typeof part !== "string";
    const value = isField ? part.value : fieldText(part);
    if (readingId && value === ":") continue;
    if (readingId && !idStarted && isField && !value) {
      target.push(part);
      continue;
    }
    if (readingId && idStarted && value && !/^[-0-9]+$/.test(value)) {
      flush();
      readingId = false;
    }
    if (!readingId && isField && hasSpan) flush();
    fragments.push(part);
    if (isField) hasSpan = true;
    if (readingId && value) idStarted = true;
  }
  flush();
}

function headerBoundary(parts) {
  return parts.some(hasText) ? isHeaderBoundary : part => part.field;
}

// Keep a marked label or one formatted value intact. In a field group,
// separate each label from its values, including text without a value span.
function appendHeaderSpan({ tag, parts }, target) {
  const marked = getAttribute(tag, "class").toLowerCase().split(/\s+/).includes("field-label");
  const boundary = headerBoundary(parts);
  if (marked || !parts.some(boundary)) {
    target.push(headerField(parts, marked));
    return;
  }
  // A wrapper around a location group is transparent. Keep the individual
  // fragments until the reader has seen the complete header.
  if (parts.some(part => part.field === "location")) target.push(...parts);
  else appendHeaderGroup(parts, boundary, target);
}

// An ID embedded in a value can be part of the text ("Boise ID 83702").
// Keep marked fields and separate number fields as requisitions.
function inlineIdEnd(pending, parts, index) {
  const part = parts[index];
  if (part.label || !/^id(?:\s|$)/i.test(part.value)) return -1;
  const prefix = headerField(pending, false);
  if (!prefix.value || /\bjob$/i.test(prefix.value)) return -1;
  let end = index;
  let text = fieldSpacing(part.text);
  if (/^id$/i.test(part.value)) {
    // The number can be plain text or have its own formatting.
    while (end + 1 < parts.length && !parts[end + 1].field) {
      const following = parts[++end];
      const fragment = fieldSpacing(following.text ?? following);
      text += fragment;
      if (fragment.trim()) break;
    }
  }
  const separated = /\s$/.test(fieldSpacing(prefix.text)) || /^\s/.test(text);
  if (!separated && !prefix.value.endsWith(",")) return -1;
  if (/^\s*id\s+\d{5}(?:-\d{4})?(?![\w-])/i.test(text)) return end;
  return prefix.value.endsWith(",") && /^id$/i.test(part.value) ? index : -1;
}

function appendHeaderGroup(parts, boundary, target) {
  let pending = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    const end = inlineIdEnd(pending, parts, index);
    if (end >= index) {
      for (const fragment of parts.slice(index, end + 1)) pending.push(fragment.text ?? fragment);
      // Keep the completed value distinct from the next sibling span.
      if (pending.every(fragment => typeof fragment === "string")) pending = [headerField(pending, false)];
      index = end;
      continue;
    }
    if (!boundary(part, index, parts)) {
      pending.push(part);
      continue;
    }
    // "Job" can have its own formatting inside a split field name.
    while (typeof pending.at(-1) === "string" && !hasText(pending.at(-1))) pending.pop();
    const prefix = pending.at(-1);
    const word = prefix?.value ?? fieldText(prefix);
    const split = !part.label && (/^job$/i.test(word) ||
      (/^id\b/i.test(part.value) && /\sjob$/i.test(word)));
    if (split) {
      pending.pop();
      const rest = fieldSpacing(prefix.text ?? prefix).replace(/\bjob\s*$/i, "");
      if (hasText(rest)) pending.push(typeof prefix === "string" ? rest : headerField([rest], false));
    }
    appendValues(pending, target);
    target.push(split ? headerField(["Job ", part], false) : part);
    pending = [];
  }
  appendValues(pending, target);
}

function headerFields(tokens) {
  const stack = [], parts = [];
  for (const token of headerTokens(tokens)) {
    if (token.name === "span") {
      stack.push({ tag: token.tag, parts: [] });
    } else if (stack.length && token.name === "/span") {
      const span = stack.pop();
      appendHeaderSpan(span, stack.at(-1)?.parts ?? parts);
    } else {
      (stack.at(-1)?.parts ?? parts).push(visibleText(token));
    }
  }
  // Direct text belongs to a labeled location in the same way as wrapped
  // text. Keep the span-only fallback for headers without a location label.
  const first = parts.findIndex(part => part.field === "location");
  const fields = [];
  const group = parts.flatMap((part, index) => {
    if (typeof part === "string" && (first < 0 || index < first)) return [];
    if (part.field) return [part];
    // Look for the same embedded ID fields in direct and formatted text.
    // Keep the first fragment of a value span separate from its siblings.
    const text = fieldSpacing(part.text ?? part);
    const pieces = text.split(/(\bjob\s+id\b\s*:?|\bid\s*:|\bid(?=\s+(?:REQ-)?\d|\s*$))/i);
    // A trailing ID may precede a number in the next formatted value.
    // Otherwise the whole fragment still belongs to the place.
    if (pieces.length === 3 && /^id$/i.test(pieces[1]) && !pieces[2].trim()) {
      const id = headerField([pieces[1]], false);
      const tail = [id, pieces[2], parts[index + 1], parts[index + 2]].filter(value => value !== undefined);
      const before = index ? [parts[index - 1], pieces[0]] : [pieces[0]];
      if (inlineIdEnd(before, tail, 0) < 0) return [part];
    }
    if (pieces.length === 1) return [part];
    return pieces.map((piece, i) => {
      if (i % 2 || (i === 0 && part.text !== undefined)) return headerField([piece], false);
      return piece;
    });
  });
  appendHeaderGroup(group, headerBoundary(group), fields);
  return fields;
}

function readHeaderLocations(tokens) {
  const spans = headerFields(tokens);
  const locations = [];
  let field = "unlabeled";
  let fallback = "";
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (span.field === "location" || span.field === "other") {
      field = span.field;
    } else if (span.field === "id") {
      // A requisition owns only its value. Locations can continue after it.
      let j = i + 1;
      while (spans[j]?.value === "" && !spans[j].field) j++;
      const next = spans[j];
      // Under a location label, bare ID is a value unless it owns a requisition.
      if (field === "location" && !isHeaderBoundary(span, i, spans)) {
        if (spans[i - 1]?.value) locations.push(span.value);
      } else if (next && !next.field && (j === i + 1 || requisitionNumber.test(next.value))) {
        i = j;
      }
    } else if (!span.field && span.value) {
      if (field === "location") locations.push(span.value);
      else if (field === "unlabeled") fallback = span.value;
    }
  }
  return locations.length || !fallback ? locations : [fallback];
}

// A label owns the run of adjacent definitions up to the next field or element.
function readDetailFields(tokens) {
  const fields = [];
  let active = "", label = "", text = "";
  for (const token of tokens) {
    const { name } = token;
    if (name === "dt" || name === "dd") {
      if (name === "dt" || active) label = "";
      active = name;
      text = "";
    } else if (active && name === "/" + active) {
      if (active === "dt") label = fieldText(text);
      else if (label) fields.push([label, fieldText(text)]);
      active = "";
    } else if (active === "dd" && locationLabel.test(label) && (name === "li" || name === "/li")) {
      // Keep each listed location separate, just like adjacent definitions.
      const value = fieldText(text);
      if (value) fields.push([label, value]);
      text = "";
    } else if (active) {
      text += visibleText(token);
    } else if (name !== "#text" || fieldText(token.text)) {
      label = "";
    }
  }
  return fields;
}

function cardRanges(markup) {
  const ranges = [];
  let depth = 0;
  for (const { name, tag, index } of listingTokens(markup)) {
    if (name === "li") {
      if (getAttribute(tag, "class").toLowerCase().split(/\s+/).includes("icims_jobcarditem")) {
        // A new card leaves any incomplete predecessor without an end.
        ranges.push({ start: index });
        depth = 1;
      } else if (depth) {
        depth++;
      }
    } else if (name === "/li" && depth) {
      depth--;
      if (!depth) ranges.at(-1).end = index + tag.length;
    }
  }
  return ranges;
}

function parseCards(html) {
  const jobs = [];
  let cardCount = 0;
  const markup = String(html || "").replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, "");
  const ranges = cardRanges(markup);
  let outside = "", previousEnd = 0;
  for (const [index, { start, end }] of ranges.entries()) {
    cardCount++;
    outside += markup.slice(previousEnd, start);
    previousEnd = end ?? ranges[index + 1]?.start ?? markup.length;
    if (!end) continue;
    const card = markup.slice(start, end);
    const linkMatch = card.match(/<a\b[^>]*\shref=["']([^"']*\/jobs\/(\d+)\/[^"']+)["'][^>]*>[\s\S]*?<h3\b[^>]*>([\s\S]*?)<\/h3>/i);
    if (!linkMatch || !decodeHtml(linkMatch[3])) continue;
    const descriptionBlock = card.match(/class="[^"]*description[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const tokens = [...listingTokens(card)];
    const headerLocations = readHeaderLocations(tokens);
    const headerLocation = headerLocations.join(" | ");
    const fields = readDetailFields(tokens);
    const labeledLocations = fields.filter(([label]) => locationLabel.test(label))
      .map(([, value]) => value).filter(Boolean);
    const telecommute = fields.find(([label]) => /^telecommute$/i.test(label))?.[1];
    jobs.push({
      id: linkMatch[2],
      title: decodeHtml(linkMatch[3]),
      url: decodeHtmlEntities(linkMatch[1]).replace(/([?&])in_iframe=1(&|$)/, "$1").replace(/[?&]$/, ""),
      location: labeledLocations.join(" | ") || headerLocation,
      ...(headerLocation ? { headerLocation } : {}),
      ...(headerLocations.length > 1 ? { headerLocations } : {}),
      ...(labeledLocations.length ? { labeledLocations } : {}),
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
