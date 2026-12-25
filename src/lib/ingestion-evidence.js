const { boardKey } = require("./board-registry");
const { collectCompensationEvidence } = require("./compensation-evidence");
const { getCompanyDisplayDecision, getEmployerField, getReviewedCompanyEvidence } = require("./company-display-name");
const { getCanonicalURLKey, getStablePostingIdentity, isWorkdayPosting } = require("./job-dedupe");
const { safeUrl } = require("./failure-diagnostics");

const dateFields = {
  ashby: { publishedAt: "publication" },
  greenhouse: { first_published: "publication", published_at: "publication", created_at: "creation", updated_at: "edit" },
  lever: { createdAt: "creation" },
  workday: { postedOn: "publication", datePosted: "publication", startDate: "start", updated: "edit" },
  bamboohr: { postedDate: "publication", datePosted: "publication", createdDate: "creation" },
  icims: { datePosted: "publication", postedDate: "publication", createdDate: "creation" },
};

function evidenceURL(value) {
  const sanitized = safeUrl(value);
  const canonical = getCanonicalURLKey(value);
  if (!canonical.includes("?gh_jid=")) return sanitized;
  const url = new URL(sanitized);
  url.searchParams.delete("gh_jid");
  for (const [key, id] of new URL(canonical).searchParams) url.searchParams.append(key, id);
  return url.toString();
}

function interpretDate(value, field) {
  const text = String(value).trim();
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(text);
  if (iso && Number.isFinite(Date.parse(iso[1])) && new Date(iso[1]).toISOString().startsWith(iso[1]) && Number.isFinite(Date.parse(text))) {
    return { Precision: text === iso[1] ? "day" : "instant", Value: text };
  }
  if (field === "createdAt" && /^\d{13}$/.test(text)) {
    return { Precision: "instant", Value: new Date(Number(text)).toISOString() };
  }
  const relative = /^Posted (\d{1,6})(\+)? Days? Ago$/i.exec(text);
  if (relative) return { Precision: "relative", MinDaysAgo: Number(relative[1]), MaxDaysAgo: relative[2] ? null : Number(relative[1]) };
  if (/^Posted (Today|Yesterday)$/i.test(text)) {
    const days = /Yesterday$/i.test(text) ? 1 : 0;
    return { Precision: "relative", MinDaysAgo: days, MaxDaysAgo: days };
  }
  const german = /^Vor mehr als (\d{1,6}) Tagen ausgeschrieben$/i.exec(text);
  if (german) return { Precision: "relative", MinDaysAgo: Number(german[1]) + 1, MaxDaysAgo: null };
  return { Precision: "unrecognized" };
}

function collectDateEvidence(raw, ats, SourceURL, ObservedAt) {
  return Object.entries(dateFields[ats] || { datePosted: "publication" }).flatMap(([SourceField, Meaning]) => {
    const RawValue = raw[SourceField];
    if (!["string", "number"].includes(typeof RawValue) || !String(RawValue).trim()) return [];
    return [{ SourceField, RawValue, Meaning, SourceURL, ObservedAt, ...interpretDate(RawValue, SourceField) }];
  });
}

// Link the flat display value to existing source evidence only when it is
// unambiguous. Do not derive a publication date or alter the flat value.
const canonicalDateSources = {
  ashby: ["publishedAt"],
  greenhouse: ["first_published", "published_at", "created_at", "updated_at"],
  lever: ["createdAt"],
  workday: ["postedOn", "startDate", "updated"],
  bamboohr: ["postedDate", "datePosted", "createdDate"],
  icims: ["datePosted", "postedDate", "createdDate"],
};

function linkCanonicalDateEvidence(row, dates) {
  const allowed = canonicalDateSources[row.ATS];
  if (!allowed || !Array.isArray(dates) || !dates.length) return undefined;
  const value = row.DatePosted === null || row.DatePosted === undefined ? "" : String(row.DatePosted).trim();
  if (!value) return { Status: "not_selected", Meaning: "unknown", Precision: "unknown", EvidenceIndexes: [] };
  const indexes = dates.flatMap((item, index) => {
    if (!allowed.includes(item.SourceField)) return [];
    const raw = item.RawValue === null || item.RawValue === undefined ? "" : String(item.RawValue).trim();
    const interpreted = item.Value === null || item.Value === undefined ? "" : String(item.Value).trim();
    return raw === value || interpreted === value ? [index] : [];
  });
  if (!indexes.length) return { Status: "unresolved", Meaning: "unknown", Precision: "unknown", EvidenceIndexes: [] };
  if (indexes.length > 1) return { Status: "ambiguous", Meaning: "unknown", Precision: "unknown", EvidenceIndexes: indexes };
  const item = dates[indexes[0]];
  const relativeValid = item.Precision !== "relative" || (Number.isSafeInteger(item.MinDaysAgo) && item.MinDaysAgo >= 0 &&
    (item.MaxDaysAgo === null || (Number.isSafeInteger(item.MaxDaysAgo) && item.MaxDaysAgo >= item.MinDaysAgo)));
  if (!["day", "instant", "relative"].includes(item.Precision) || !relativeValid) {
    return { Status: "unrecognized", Meaning: "unknown", Precision: "unknown", EvidenceIndexes: indexes };
  }
  const precision = item.Precision === "day" ? "date" : item.Precision === "instant" ? "timestamp"
    : item.Precision === "relative" ? (item.MaxDaysAgo === null ? "lower_bound_age" : "relative_age") : "unknown";
  return { Status: "linked", Meaning: item.Meaning, Precision: precision, EvidenceIndexes: indexes };
}

function collectIngestionEvidence(raw, row, context) {
  const { ATS, CatalogSlug, RawJobId, FetchedAt: ObservedAt } = row;
  const SourceURL = evidenceURL(row.FetchURL || row.URL);
  const structured = getEmployerField(raw, ATS);
  const reviewed = getReviewedCompanyEvidence(ATS, CatalogSlug);
  const employer = getCompanyDisplayDecision({ ...row, Company: context.company }, structured?.RawValue);
  const employerEvidence = [];
  if (context.company) employerEvidence.push({ SourceKind: "catalog", SourceField: "PreferredCompanyName", RawValue: context.company,
    SourceURL: evidenceURL(row.BoardURL), ObservedAt });
  if (reviewed) employerEvidence.push({ SourceKind: "reviewed_board", SourceField: reviewed.SourceField, RawValue: reviewed.Name,
    SourceURL: evidenceURL(reviewed.SourceURL), ObservedAt: reviewed.ObservedAt });
  if (structured) employerEvidence.push({ SourceKind: "structured_field", ...structured, SourceURL, ObservedAt });

  const applyLinks = ["applyUrl", "applicationUrl"].flatMap(SourceField => {
    const value = raw[SourceField];
    if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return [];
    const URL = evidenceURL(value);
    return URL === "[invalid URL]" ? [] : [{ SourceField, URL, SourceURL, ObservedAt }];
  });
  const division = ["jobFamily", "jobFamilyGroup", "department", "departmentLabel", "departmentName", "team"]
    .flatMap(SourceField => typeof raw[SourceField] === "string" && raw[SourceField].trim() ? [{ SourceField, RawValue: raw[SourceField] }] : []);
  if (typeof raw.categories?.team === "string") division.push({ SourceField: "categories.team", RawValue: raw.categories.team });
  if (Array.isArray(raw.departments)) division.push(...raw.departments.filter(item => typeof item?.name === "string")
    .map(item => ({ SourceField: "departments.name", RawValue: item.name })));

  const compensation = collectCompensationEvidence(raw, row);
  const dates = collectDateEvidence(raw, ATS, SourceURL, ObservedAt);
  const dateSelection = linkCanonicalDateEvidence(row, dates);
  const differentSourceName = structured && structured.RawValue.trim().toLowerCase() !== employer.Name.toLowerCase();
  return { ATS, BoardKey: boardKey(ATS, CatalogSlug), CatalogSlug, RawJobId,
    ListingURL: evidenceURL(row.URL), ObservedAt, Employer: { ...employer, Evidence: employerEvidence,
      ...(differentSourceName ? { ReviewReason: "Structured employer differs from the selected label" } : {}) },
    ApplyLinks: applyLinks, Dates: dates,
    ...(dateSelection ? { DateSelection: dateSelection } : {}),
    ...(compensation ? { Compensation: { ...compensation, SourceURL } } : {}),
    DescriptionStatus: !row.Description ? "missing" : row.Description === row.Title ? "title_only" : "present",
    Division: division.map(item => ({ ...item, SourceURL, ObservedAt })) };
}

function mergeIngestionEvidence(existing, incoming, currentRows) {
  function postingKey(row) {
    if (isWorkdayPosting(row)) {
      const identity = getStablePostingIdentity(row);
      return identity ? JSON.stringify([identity.source, identity.postingId]) : null;
    }
    return JSON.stringify([boardKey(row.ATS, row.CatalogSlug), row.RawJobId || row.ListingURL || evidenceURL(row.URL)]);
  }
  // Sidecars redact parts of a URL. Match the saved observation before reading its posting ID.
  function observationRef(row, time) {
    return JSON.stringify([boardKey(row.ATS, row.CatalogSlug), String(row.RawJobId ?? "").trim(),
      row.ListingURL || evidenceURL(row.URL), time]);
  }
  const selected = new Map();
  const workdayObservations = new Map();
  for (const row of currentRows) {
    const key = postingKey(row);
    if (isWorkdayPosting(row)) {
      const reference = observationRef(row, row.FetchedAt);
      // If redaction makes two postings indistinguishable, keep every matching sidecar.
      if (workdayObservations.has(reference) && workdayObservations.get(reference) !== key) {
        workdayObservations.set(reference, null);
      } else {
        workdayObservations.set(reference, key);
      }
    }
    if (key !== null) selected.set(key, row.FetchedAt);
  }
  const combined = new Map();
  for (const evidence of [...existing, ...incoming]) {
    const reference = isWorkdayPosting(evidence) ? observationRef(evidence, evidence.ObservedAt) : null;
    const key = workdayObservations.has(reference) ? workdayObservations.get(reference) : postingKey(evidence);
    if (key === null && workdayObservations.has(reference)) combined.set(Symbol(), evidence);
    else if (selected.has(key) && selected.get(key) === evidence.ObservedAt) combined.set(key, evidence);
  }
  return [...combined.values()];
}

module.exports = { collectDateEvidence, collectIngestionEvidence, evidenceURL, linkCanonicalDateEvidence, mergeIngestionEvidence };
