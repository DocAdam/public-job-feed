const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { parseCsvRecords } = require("../lib/csv");
const { getCompanyDisplayDecision, getReviewedCompanyEvidence } = require("../lib/company-display-name");
const { reviewPostingDetail } = require("../lib/posting-detail-review");
const { getStatedSalaryUnits } = require("../lib/salary-detect");

const fixtureRoot = path.join(__dirname, "fixtures", "employment-type");
const pilotCases = [
  ["10", "workday", "ghc|wd1|kaplan_careers", "JR249502", "10-workday-selected-source.json"],
  ["11", "workday", "harriscomputer|wd3|altera", "R0044842", "11-workday-selected-source.json"],
  ["12", "workday", "itw|wd5|external", "JR10355", "12-workday-selected-source.json"],
  ["18", "icims", "eastpennmanufacturing", "31328", "18-icims-detail-jsonld-0.json"],
];

async function reviewSavedPackage(packageDir) {
  const [packageText, fixtureIndex, provenanceText] = await Promise.all([
    fs.readFile(path.join(packageDir, "03_top_matches_full.csv"), "utf8"),
    fs.readFile(path.join(fixtureRoot, "employment-type-sample-review.csv"), "utf8"),
    fs.readFile(path.join(fixtureRoot, "provenance.json"), "utf8"),
  ]);
  const rows = parseCsvRecords(packageText).rows;
  const fixtureRecords = parseCsvRecords(fixtureIndex).rows;
  const checksums = new Map(JSON.parse(provenanceText).files.map(({ file, sha256 }) => [file, sha256]));
  const EmployerCoverage = {};
  const SalaryReview = [];
  for (const row of rows) {
    const byKind = EmployerCoverage[row.ATS] ||= { Reviewed: 0, Retained: 0, SlugFallback: 0, Missing: 0 };
    const decision = getCompanyDisplayDecision(row);
    const reviewed = getReviewedCompanyEvidence(row.ATS, row.CatalogSlug);
    if (reviewed?.Name === decision.Name) byKind.Reviewed++;
    else if (decision.SourceKind === "catalog_fallback") byKind.SlugFallback++;
    else if (decision.SourceKind === "missing") byKind.Missing++;
    else byKind.Retained++;
    const stated = getStatedSalaryUnits(row);
    if ((stated.Currency && stated.Currency !== row.SalaryCurrency) || (stated.Period && stated.Period !== row.SalaryPeriod)) {
      SalaryReview.push({ ATS: row.ATS, RawJobId: row.RawJobId, URL: row.URL, ObservedAt: row.FetchedAt,
        Stored: { Currency: row.SalaryCurrency, Period: row.SalaryPeriod }, Stated: stated });
    }
  }
  const DetailPilot = [];
  for (const [id, ATS, CatalogSlug, RawJobId, file] of pilotCases) {
    const saved = fixtureRecords.find(record => record.Sample === id);
    const bytes = await fs.readFile(path.join(fixtureRoot, file));
    if (createHash("sha256").update(bytes).digest("hex") !== checksums.get(file)) throw new Error(`Saved source checksum mismatch: ${file}`);
    const row = rows.find(record => record.ATS === ATS && record.CatalogSlug.toLowerCase() === CatalogSlug && record.RawJobId === RawJobId);
    if (!row) {
      DetailPilot.push({ ATS, CatalogSlug, RawJobId, SourceURL: saved.DataURL, Status: "absent_from_package" });
      continue;
    }
    DetailPilot.push(reviewPostingDetail(row, { ATS, CatalogSlug, SourceURL: saved.DataURL, ObservedAt: saved.CheckedAt, Payload: JSON.parse(bytes) }));
  }
  return {
    Type: "Offline evidence review of saved normalized rows and saved detail payloads",
    Package: path.basename(path.resolve(packageDir)), DetailedRows: rows.length, EmployerCoverage, DetailPilot, SalaryReview,
  };
}

if (require.main === module) {
  const packageDir = process.argv[2];
  if (!packageDir) {
    console.error("Use node src/scripts/review-ingestion-evidence.js <saved package directory>");
    process.exitCode = 1;
  } else {
    reviewSavedPackage(packageDir).then(result => console.log(JSON.stringify(result, null, 2)))
      .catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}

module.exports = { reviewSavedPackage };
