const { titleCaseCompany } = require("./company-key");
const boardDisplayNames = require("../config/company-display-names.json");

function cleanName(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function spellingKey(value) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function getReviewedCompanyEvidence(ats, slug) {
  return boardDisplayNames[`${cleanName(ats).toLowerCase()}:${cleanName(slug).toLowerCase()}`];
}

function getEmployerField(raw, ats) {
  if (cleanName(ats).toLowerCase() === "greenhouse" && cleanName(raw.company_name)) {
    return { SourceField: "company_name", RawValue: raw.company_name };
  }
  if (cleanName(raw.hiringOrganization?.name)) {
    return { SourceField: "hiringOrganization.name", RawValue: raw.hiringOrganization.name };
  }
  return null;
}

function getCompanyDisplayDecision(row, sourceCompanyName) {
  const name = cleanName(row.Company);
  const ats = cleanName(row.ATS || row.Source).toLowerCase();
  const slug = cleanName(row.CatalogSlug).toLowerCase();
  const reviewed = getReviewedCompanyEvidence(ats, slug);
  const sourceName = cleanName(sourceCompanyName);

  const seed = slug.split("|")[0];
  // A catalog label with its own spelling takes precedence over a board fallback.
  if (name && name.toLowerCase() !== seed && name !== titleCaseCompany(seed)) return { Name: name, SourceKind: "catalog_label" };
  if (reviewed) return { Name: reviewed.Name, SourceKind: "reviewed_board" };

  // Use the structured employer field when it agrees with the board identity.
  const sourceKey = spellingKey(sourceName);
  const boardKey = spellingKey(seed);
  if (sourceKey && (!boardKey || boardKey === sourceKey || boardKey === `${sourceKey}careers`)) {
    return { Name: sourceName, SourceKind: "structured_field" };
  }
  return { Name: name, SourceKind: name ? "catalog_fallback" : "missing" };
}

function resolveCompanyDisplayName(row, sourceCompanyName) {
  return getCompanyDisplayDecision(row, sourceCompanyName).Name;
}

module.exports = { getCompanyDisplayDecision, getEmployerField, getReviewedCompanyEvidence, resolveCompanyDisplayName };
