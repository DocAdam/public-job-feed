const { titleCaseCompany } = require("./company-key");
const boardDisplayNames = require("../config/company-display-names.json");

function cleanName(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function spellingKey(value) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function resolveCompanyDisplayName(row, sourceCompanyName) {
  const name = cleanName(row.Company);
  const ats = cleanName(row.ATS || row.Source).toLowerCase();
  const slug = cleanName(row.CatalogSlug).toLowerCase();
  const reviewedName = boardDisplayNames[`${ats}:${slug}`];
  const sourceName = cleanName(sourceCompanyName);
  if (!reviewedName && !sourceName) return name;

  const seed = slug.split("|")[0];
  // A catalog label with its own spelling takes precedence over a board fallback.
  if (name && name.toLowerCase() !== seed && name !== titleCaseCompany(seed)) return name;
  if (reviewedName) return reviewedName;

  // Use the structured employer field when it agrees with the board identity.
  const sourceKey = spellingKey(sourceName);
  const boardKey = spellingKey(seed);
  if (sourceKey && (!boardKey || boardKey === sourceKey || boardKey === `${sourceKey}careers`)) return sourceName;
  return name;
}

module.exports = { resolveCompanyDisplayName };
