const knownCurrencyCodes = new Set([...Intl.supportedValuesOf("currency"), "RMB", "CNH"]);
const supportedCurrencyCodes = new Set(["USD", "CAD", "AUD", "NZD", "SGD", "HKD"]);
// Lowercase ordinary words are not sufficient evidence of an ISO code.
const ambiguousLowercaseCodes = new Set(["ALL", "BAM", "BOB", "COP", "CUP", "GEL", "KIP", "MAD", "MOP", "PEN", "RUB", "SOS", "TOP", "TRY"]);
function isUnsupportedCurrencyCode(token) {
  const code = token.toUpperCase();
  return knownCurrencyCodes.has(code) && !supportedCurrencyCodes.has(code) &&
    (token === code || !ambiguousLowercaseCodes.has(code));
}
const adjacentPeriod = String.raw`(?:(?:hourly|annual(?:ly)?|(?:weekly|monthly|daily)(?=\s*(?:[,.!?;]|$)))(?!\s+(?:(?:pay|salary|wage)\s+)?(?:range|rate)\b)|per hour|an hour|per year|per annum|a year|per week|a week|per month|a month|per day|a day(?!\s+in\s+the\s+life\b))`;
const suffixPeriodPattern = new RegExp(
  String.raw`^\s*(?:(?:gross|net)\s+)?\/?\s*${adjacentPeriod}\b(?:\s*(?:and|or|\/)\s*${adjacentPeriod}\b)*`,
  "i"
);

function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function visibleText(value) {
  return cleanText(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&ndash;|&#8211;/gi, "–")
    .replace(/&mdash;|&#8212;/gi, "—")
    .replace(/\s+/g, " ")
    .trim();
}

function parseMoneyValue(value, suffix) {
  const numeric = Number(String(value).replace(/,/g, ""));

  if (!Number.isFinite(numeric)) {
    return "";
  }

  if (suffix && suffix.toLowerCase() === "k") {
    return Math.round(numeric * 1000);
  }

  return numeric;
}

function getSalaryPeriod(min, max) {
  if ((Number(min) || 0) > 20000 || (Number(max) || 0) > 20000) {
    return "annual";
  }

  return "";
}

function findLegacySalaryMatch(text) {
  const patterns = [
    /(\$)\s*([0-9]{2,3}(?:,[0-9]{3})+|[0-9]{2,3})(k?)\s*(?:-|–|—|to)\s*\$?\s*([0-9]{2,3}(?:,[0-9]{3})+|[0-9]{2,3})(k?)/gi,
    /(\$)\s*([0-9]+)(k)\s*(?:-|–|—|to)\s*\$?\s*([0-9]+)(k)/gi,
  ];

  let rejected = false;
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (isClearlyNonCompensation(text, match)) {
        rejected = true;
        continue;
      }
      // A newly selected mixed-magnitude range does not establish its lower bound.
      if (rejected && !match[3] && Number(match[2].replace(/,/g, "")) < 1000 &&
          parseMoneyValue(match[4], match[5]) >= 10000) continue;
      match.afterRejectedRange = rejected;
      return match;
    }
  }

  return null;
}

// Match the saved decimal and per-bound currency formats without changing the
// priority of a previously selected complete range. New matches need local
// pay evidence unless they came from a structured salary field.
function findSalaryMatch(text, structuredEnd, sources) {
  const legacy = findLegacySalaryMatch(text);
  const legacyEnd = legacy && legacy.index + legacy[0].length;
  if (legacy && !/^\.\d/.test(text.slice(legacyEnd))) return legacy;

  const currency = String.raw`(?:USD|CAD|AUD|NZD|SGD|HKD)`;
  const amount = String.raw`(?:\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.\d{1,2})?`;
  const pattern = new RegExp(
    String.raw`(\$)\s*(${amount})(k?)(?:\.\s*(?=${currency}\b))?\s*(?:${currency}\b\s*)?(?:-|–|—|to)\s*(?:${currency}\b\s*)?\$?\s*(${amount})(k?)(?:\.\s*(?=${currency}\b))?(?:\s*${currency}\b)?(?![\d,]|\.\d|k)`,
    "gi"
  );
  for (const match of text.matchAll(pattern)) {
    if (!/\d\.\d|\b(?:USD|CAD|AUD|NZD|SGD|HKD)\s*(?:-|–|—|to)/i.test(match[0])) continue;
    if (legacy && (match.index !== legacy.index || match.index + match[0].length <= legacyEnd)) continue;
    let start = 0, bounds;
    for (const source of sources) {
      const end = start + source.length;
      if (match.index >= start && match.index + match[0].length <= end) { bounds = { start, end }; break; }
      start = end + 1;
    }
    if (!bounds) continue;
    const local = text.slice(bounds.start, bounds.end);
    if (isClearlyNonCompensation(local, { 0: match[0], index: match.index - bounds.start })) continue;
    const before = text.slice(Math.max(bounds.start, match.index - 160), match.index);
    const after = text.slice(match.index + match[0].length, Math.min(bounds.end, match.index + match[0].length + 60));
    // Unsupported magnitude suffixes cannot be converted to precise amounts.
    if (/^\s*(?:MM|million|mn|m(?!\s*[-–]\s*f\b))\b/i.test(after)) continue;
    if (match.index >= structuredEnd && !/\b(?:salary|pay|wages?|compensation|hourly|OTE|on[ -]target earnings|commission)\b/i.test(before + " " + after)) continue;
    match.extendedFormat = true;
    match.sourceStart = bounds.start;
    match.sourceEnd = bounds.end;
    return match;
  }
  return legacy;
}

// Keep an explicit component label when selecting a replacement range.
// The flat contract has no component field, and the label is needed by readers.
function selectedSalaryText(text, match) {
  if (match.extendedFormat) {
    const start = Math.max(match.sourceStart, match.index - 90);
    const before = text.slice(start, match.index);
    // Keep an explicit alternative basis or parenthetical OTE label intact.
    const basis = before.match(/\b(?:OTE\s*\(\s*on[ -]target\s+earnings?\s*\)|on[ -]target\s+earnings?\s+or\s+base\s+salary(?:\s+range)?(?:\s*\([^)]{0,60}\))?|(?:cash|total)\s+compensation\s*\(\s*(?:base|salary|base salary)\s*\+\s*(?:bonus|commission)(?:\s+if applicable)?\s*\)(?:\s+range(?:\s+for\s+this\s+role\s+is)?)?\s*:?)\s*$/i);
    if (basis) return text.slice(start + basis.index, match.index + match[0].length);
    const terms = [...before.matchAll(/\b(?:OTE|on[ -]target earnings|bonus|commission|equity|overtime)\b/gi)];
    const last = terms[terms.length - 1];
    if (last) {
      const tail = before.slice(last.index + last[0].length);
      if (/^\s*(?:(?:range|for|this|the|role|position|is|between|of|annual|annually|compensation|salary|target|estimated|expected)\s*)*[:=]?\s*$/i.test(tail)) {
        return text.slice(start + last.index, match.index + match[0].length);
      }
    }
    const suffix = text.slice(match.index + match[0].length, match.sourceEnd).match(/^\s*(?:OTE|on[ -]target earnings)\b(?!\s*:?\s*\$)/i);
    return suffix ? match[0] + suffix[0] : match[0];
  }
  if (!match.afterRejectedRange) return match[0];
  const start = Math.max(0, match.index - 90);
  const before = text.slice(start, match.index);
  const terms = [...before.matchAll(/\b(?:OTE|on[ -]target earnings|base|salary|bonus|commission|equity)\b/gi)];
  const last = terms[terms.length - 1];
  if (last && /^(?:OTE|on[ -]target earnings|bonus|commission|equity)$/i.test(last[0])) {
    const tail = before.slice(last.index + last[0].length);
    if (!/[.!?;$]/.test(tail)) return text.slice(start + last.index, match.index + match[0].length);
  }
  const after = text.slice(match.index + match[0].length);
  // "OTE $..." introduces a separate range rather than labeling this one.
  const suffix = after.match(/^\s*(?:USD\s*)?(?:OTE|on[ -]target earnings)\b(?!\s*:?\s*\$)/i);
  return suffix ? match[0] + suffix[0] : match[0];
}

// Associate clear non-pay cues with this range, not the whole description.
// A nearer explicit pay cue wins, so a nearby deal or benefit does not hide pay.
function isClearlyNonCompensation(text, match) {
  const following = text.slice(match.index + match[0].length, match.index + match[0].length + 40);
  if (/^\s*(?:base\b|(?:per|an?)\s+hour\b|\/\s*hr\b)/i.test(following)) return false;
  if (/^\s*(?:\+\s*)?(?:ACV|ARR|MRR|deals?)\b/i.test(following)) return true;
  const preceding = text.slice(Math.max(0, match.index - 160), match.index);
  const clause = preceding.slice(Math.max(preceding.lastIndexOf(". "), preceding.lastIndexOf(";"), preceding.lastIndexOf("!"), preceding.lastIndexOf("?")) + 1);
  const cues = /\b(?:student[ -]loan(?:s| repayment| assistance)?|529 college savings|tuition reimbursement|(?:equipment|technology|travel|wellness|education) reimbursement|(?:learning|equipment|travel|wellness) budget|deals?|customer contracts?|contract values?|transactions?|annual contract value|ACV|base salary|base pay|base|salary|compensation|hourly (?:pay|wage|rate)|wages?|pay|reward|OTE|on[ -]target earnings|commission|bonus(?:es)?)\b/gi;
  const found = [...clause.matchAll(cues)];
  if (!found.length) return false;
  const last = found[found.length - 1][0];
  return /^(?:student[ -]loan|529|tuition|(?:equipment|technology|travel|wellness|education) reimbursement|(?:learning|equipment|travel|wellness) budget|deals?|customer contracts?|contract values?|transactions?|annual contract value|ACV)\b/i.test(last);
}

function detectSalary(job, trace) {
  const structured = [job.Salary, job.Compensation, job.PayRange].map(visibleText).filter(Boolean);
  const sources = [...structured, visibleText(job.Description)].filter(Boolean);
  const text = sources.join(" ");
  const structuredEnd = structured.length ? structured.join(" ").length : 0;
  const match = findSalaryMatch(text, structuredEnd, sources);

  if (!match) {
    return {
      SalaryDetected: false,
      SalaryMin: "",
      SalaryMax: "",
      SalaryCurrency: "",
      SalaryPeriod: "",
      SalaryText: "",
      SalaryReviewReason: "No salary range detected",
    };
  }

  const min = parseMoneyValue(match[2], match[3]);
  const max = parseMoneyValue(match[4], match[5]);
  // Only associate units from the field that contains the selected range.
  let offset = 0;
  let stated = {};
  let sourceIndex = -1;
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index];
    if (match.index >= offset && match.index + match[0].length <= offset + source.length) {
      stated = getStatedSalaryUnits({ SalaryText: match[0] }, { source, index: match.index - offset });
      sourceIndex = index;
      break;
    }
    offset += source.length + 1;
  }

  if (trace) {
    const names = ["Salary", "Compensation", "PayRange", "Description"].filter(name => visibleText(job[name]));
    trace.SourceField = sourceIndex < 0 ? "undetermined" : `normalized.${names[sourceIndex]}`;
    trace.CurrencyBasis = stated.CurrencyConflict || stated.UnsupportedCurrency ? "conflicting_or_unsupported" : stated.Currency ? "stated" : match[1] === "$" ? "inferred" : "unknown";
    trace.PeriodBasis = stated.PeriodConflict || stated.UnsupportedPeriod ? "conflicting_or_unsupported" : stated.Period ? "stated" : !match.extendedFormat && getSalaryPeriod(min, max) ? "inferred" : "unknown";
  }

  return {
    SalaryDetected: true,
    SalaryMin: min,
    SalaryMax: max,
    SalaryCurrency: stated.CurrencyConflict || stated.UnsupportedCurrency ? "" : stated.Currency || (match[1] === "$" ? "USD" : ""),
    SalaryPeriod: stated.PeriodConflict || stated.UnsupportedPeriod ? "" : stated.Period || (match.extendedFormat ? "" : getSalaryPeriod(min, max)),
    SalaryText: selectedSalaryText(text, match),
    SalaryReviewReason: "Compensation range detected",
  };
}

function getStatedSalaryUnits(job, selected = {}) {
  const range = visibleText(job.SalaryText);
  if (!range) return {};
  const text = selected.source === undefined
    ? [job.Salary, job.Compensation, job.PayRange, job.Description].map(visibleText).filter(Boolean).join(" ")
    : selected.source;
  const index = selected.index === undefined ? text.indexOf(range) : selected.index;
  if (index < 0 || text.slice(index, index + range.length) !== range ||
      (selected.index === undefined && text.indexOf(range, index + range.length) >= 0)) return {};
  const before = text.slice(Math.max(0, index - 60), index);
  const after = text.slice(index + range.length, index + range.length + 60);
  const prefixCurrencies = before.match(/(?:\b(?:USD|CAD|AUD|NZD|SGD|HKD)\s*)+$/i)?.[0] || "";
  const suffixCurrencies = after.match(/^\s*(?:(?:USD|CAD|AUD|NZD|SGD|HKD)\b\s*)+/i)?.[0] || "";
  // Do not apply the dollar fallback when an adjacent ISO currency is outside
  // the currencies this detector can normalize. Preserve the evidence as unknown.
  const adjacentCodes = [before.match(/\b([A-Za-z]{3})\s*$/)?.[1] || "", range,
    after.match(/^\s*([A-Za-z]{3})\b/)?.[1] || ""].join(" ").match(/\b[A-Za-z]{3}\b/g) || [];
  const UnsupportedCurrency = adjacentCodes.some(isUnsupportedCurrencyCode);
  const currencies = [...new Set((prefixCurrencies + " " + range + " " + suffixCurrencies).match(/\b(?:USD|CAD|AUD|NZD|SGD|HKD)\b/gi)?.map(value => value.toUpperCase()) || [])];
  const periodBefore = before.slice(0, before.length - prefixCurrencies.length);
  const unsupportedSuffix = after.match(/^\s*([A-Za-z]{3})\b\s*/);
  const skippedSuffix = suffixCurrencies.length || (unsupportedSuffix && isUnsupportedCurrencyCode(unsupportedSuffix[1]) ? unsupportedSuffix[0].length : 0);
  const periodAfter = after.slice(skippedSuffix);
  const prefixPeriod = periodBefore.match(/\b(hourly|annual(?:ly)?|per hour|per year|per annum)\s+(?:(?:base|salary|pay|wage|compensation|target|starting|estimated|for|this|the|position|role|is|range|rate|between|of)\s*)*[:=]?\s*$/i)?.[1]
    || periodBefore.match(/\b(weekly|monthly|daily)\s+(?=[^:]{0,100}\b(?:range|rate|salary)\b)(?:(?:base|salary|pay|wage|compensation|target|starting|estimated|for|this|the|position|role|is|range|rate|between|of)\s*)*[:=]?\s*$/i)?.[1]
    || periodBefore.match(/\b(per week|per month|per day)\s+(?:range|rate|salary)\s*:\s*$/i)?.[1] || "";
  // A following "Hourly Range" can introduce a different component. A
  // second unit belongs to this range only when joined to the first unit.
  const suffixPeriods = periodAfter.match(suffixPeriodPattern)?.[0] || "";
  const periodTerms = (prefixPeriod + " " + suffixPeriods).match(/\b(?:hourly|annual(?:ly)?|weekly|monthly|daily|per hour|an hour|per year|per annum|a year|per week|a week|per month|a month|per day|a day)\b/gi) || [];
  const shortPeriod = periodAfter.match(/^\s*\/\s*(hr|hour|yr|year|day|week|month)\b/i);
  if (shortPeriod) {
    periodTerms.push(/^(?:hr|hour)$/i.test(shortPeriod[1]) ? "per hour" : /^(?:yr|year)$/i.test(shortPeriod[1]) ? "per year" : shortPeriod[1]);
    const next = periodAfter.slice(shortPeriod[0].length).match(/^\s*(?:and|or|\/)\s*\/?\s*(?:per\s+)?(hr|hour|yr|year|day|week|month|hourly|annual(?:ly)?|daily|weekly|monthly)\b/i)?.[1];
    if (next) periodTerms.push(/^(?:hr|hour)$/i.test(next) ? "per hour" : /^(?:yr|year)$/i.test(next) ? "per year" : next);
  }
  const periods = [...new Set(periodTerms.map(term => /hour/i.test(term) ? "hourly" : /annual|year|annum/i.test(term) ? "annual" : "unsupported"))];
  const Currency = currencies.length === 1 && !UnsupportedCurrency ? currencies[0] : undefined;
  const Period = periods.length === 1 && periods[0] !== "unsupported" ? periods[0] : undefined;
  const CurrencyConflict = currencies.length > 1;
  const PeriodConflict = periods.length > 1 || /\bsalary\s*\/\s*hourly\s+(?:range|rate)\s*:\s*$/i.test(periodBefore);
  const durationPeriod = /^\s*(?:for\s+)?(?:the\s+)?(?:full\s+)?duration\s+of\s+(?:the\s+)?(?:program|course|contract|assignment)\b/i.test(periodAfter);
  const UnsupportedPeriod = periods.includes("unsupported") || durationPeriod;
  return {
    ...(Currency ? { Currency } : {}),
    ...(Period ? { Period } : {}),
    ...(CurrencyConflict ? { CurrencyConflict: true } : {}),
    ...(UnsupportedCurrency ? { UnsupportedCurrency: true } : {}),
    ...(PeriodConflict ? { PeriodConflict: true } : {}),
    ...(UnsupportedPeriod ? { UnsupportedPeriod: true } : {}),
    ...((Currency || Period || CurrencyConflict || UnsupportedCurrency || PeriodConflict || UnsupportedPeriod) ? { Evidence: `${before}${range}${after}`.trim() } : {}),
  };
}

module.exports = {
  detectSalary,
  getStatedSalaryUnits,
  visibleText,
};
