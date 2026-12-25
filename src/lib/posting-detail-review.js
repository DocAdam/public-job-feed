const { boardKey } = require("./board-registry");
const { extractEmploymentType, mergeEmploymentEvidence } = require("./employment-type");
const { collectIngestionEvidence, evidenceURL } = require("./ingestion-evidence");
const { detectWorkArrangement } = require("./work-arrangement");

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

function icimsId(url) {
  return url?.pathname.match(/^\/jobs\/(\d+)(?:\/|$)/i)?.[1];
}

function matchDetail(row, sample, sourceUrl) {
  const listingUrl = httpUrl(row.URL);
  const board = boardKey(row.ATS, row.CatalogSlug);
  if (!board || board !== boardKey(sample.ATS, sample.CatalogSlug) || !listingUrl || !sourceUrl ||
      sourceUrl.hostname !== listingUrl.hostname || !row.RawJobId) return null;
  if (row.ATS === "workday") {
    const info = sample.Payload?.jobPostingInfo;
    const [tenant, , site] = row.CatalogSlug.toLowerCase().split("|");
    const listingPath = listingUrl.pathname.toLowerCase().replace(/\/+$/, "");
    if (!tenant || !site || !listingPath.startsWith(`/${site}/job/`) ||
        sourceUrl.pathname.toLowerCase().replace(/\/+$/, "") !== `/wday/cxs/${tenant}${listingPath}` ||
        String(info?.jobReqId) !== String(row.RawJobId)) return null;
    const detailListing = httpUrl(info.externalUrl);
    if (detailListing && (detailListing.hostname !== listingUrl.hostname ||
        detailListing.pathname.toLowerCase().replace(/\/+$/, "") !== listingPath)) return null;
    return { ...info, hiringOrganization: sample.Payload.hiringOrganization, description: info.jobDescription };
  }
  if (row.ATS === "icims") {
    const data = sample.Payload;
    const detailListing = httpUrl(data?.url);
    if (data?.["@type"] !== "JobPosting" || icimsId(sourceUrl) !== String(row.RawJobId) ||
        icimsId(listingUrl) !== String(row.RawJobId) || !detailListing || detailListing.hostname !== listingUrl.hostname ||
        icimsId(detailListing) !== String(row.RawJobId)) return null;
    return data;
  }
  return null;
}

function reviewPostingDetail(row, sample) {
  const sourceUrl = httpUrl(sample.SourceURL);
  const SourceURL = evidenceURL(sample.SourceURL);
  const ObservedAt = sample.ObservedAt;
  const result = { ATS: row.ATS, BoardKey: boardKey(row.ATS, row.CatalogSlug), RawJobId: row.RawJobId, SourceURL, ObservedAt };
  const detail = matchDetail(row, sample, sourceUrl);
  if (!detail || typeof ObservedAt !== "string" || !Number.isFinite(Date.parse(ObservedAt))) {
    return { ...result, Status: "unmatched", Reason: "Posting identity or observation date could not be verified" };
  }

  const originalDescription = String(row.Description || "").trim();
  const detailDescription = typeof detail.description === "string" ? detail.description.trim() : "";
  const hasDetailDescription = Boolean(detailDescription && detailDescription !== row.Title);
  const descriptionCandidate = hasDetailDescription && (!originalDescription || originalDescription === row.Title);
  const preview = { ...row, FetchURL: SourceURL, FetchedAt: ObservedAt };
  const detailEvidence = collectIngestionEvidence(detail, preview, { company: row.Company });
  const employment = extractEmploymentType(detail, { ...preview, Description: detailDescription },
    { ats: row.ATS, fetchUrl: SourceURL, fetchedAt: ObservedAt });
  const locations = Array.isArray(detail.jobLocation) ? detail.jobLocation : [detail.jobLocation].filter(Boolean);
  const countries = locations.map(location => location.address?.addressCountry).filter(Boolean);
  const applyArrangement = detectWorkArrangement({ ...row, Description: descriptionCandidate ? detailDescription : row.Description },
    { addressCountries: countries }, { ats: row.ATS });
  const compensation = detail.baseSalary;
  return { ...result, Status: "matched", DetailPredatesListing: Date.parse(ObservedAt) < Date.parse(row.FetchedAt),
    Employer: detailEvidence.Employer,
    PostedDateEvidence: detailEvidence.Dates,
    Description: { Status: descriptionCandidate ? "available_for_review" : hasDetailDescription ? "listing_has_description" : "missing",
      Characters: detailDescription.length },
    Title: { Listing: row.Title, Detail: detail.title || "" },
    Division: detailEvidence.Division,
    Employment: mergeEmploymentEvidence([row, employment]),
    Geography: { RawListingLocation: row.RawLocation ?? row.Location, DetailLocation: detail.location ?? locations,
      CandidateArrangement: applyArrangement.WorkArrangement, CandidateUSEligibility: applyArrangement.USRemoteEligible },
    SalaryEvidence: compensation?.currency || compensation?.value?.unitText ? compensation : null };
}

module.exports = { reviewPostingDetail };
