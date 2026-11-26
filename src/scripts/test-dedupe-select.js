const assert = require("assert/strict");
const legacyDedupe = require("../lib/dedupe-select");
const exportDedupe = require("../adapters/exports/export-dedupe");
const { addDedupeFields, getCanonicalURLKey } = require("../lib/job-dedupe");
const queryIdentityFixture = require("./fixtures/greenhouse-query-posting-identity.json");

function row(overrides = {}) {
  return {
    ATS: "icims",
    Company: "Example",
    Title: "Technical Writer",
    URL: "https://careers.example.com/jobs/123/technical-writer/job",
    CanonicalURLKey: "https://careers.example.com/jobs/123/technical-writer/job",
    DuplicateGroupKey: "https://careers.example.com/jobs/123/technical-writer/job | example:technicalwriter",
    WriterFitScore: 85,
    WriterFitTier: "A",
    ExportQualityFlag: "REVIEW",
    RemoteStatus: "Unknown",
    DatePosted: "2026-07-15",
    ...overrides,
  };
}

function assertDedupeParity(rows, sliceName) {
  assert.deepEqual(
    exportDedupe.selectDedupedRows(rows, sliceName),
    legacyDedupe.selectDedupedRows(rows, sliceName),
    "Export dedupe adapter must preserve legacy selection behavior"
  );
}

const aliasRows = [
  row({ Company: "Careers Chenega" }),
  row({
    Company: "Chenega",
    DuplicateGroupKey: "https://careers.example.com/jobs/123/technical-writer/job | chenega:technicalwriter",
  }),
];
assertDedupeParity(aliasRows, "canonical-alias-fixture");
const aliasResult = exportDedupe.selectDedupedRows(
  aliasRows,
  "canonical-alias-fixture"
);

assert.equal(aliasResult.rows.length, 1);
assert.equal(aliasResult.rows[0].Company, "Chenega");
assert.equal(aliasResult.summary.RemovedDuplicateRows, 1);

const roleRows = [
  row({ URL: "https://example.com/jobs/a", CanonicalURLKey: "https://example.com/jobs/a", DuplicateGroupKey: "same-role" }),
  row({ URL: "https://example.com/jobs/b", CanonicalURLKey: "https://example.com/jobs/b", DuplicateGroupKey: "same-role" }),
];
assertDedupeParity(roleRows, "duplicate-group-fixture");
const roleResult = exportDedupe.selectDedupedRows(
  roleRows,
  "duplicate-group-fixture"
);

assert.equal(roleResult.rows.length, 1);
assert.equal(roleResult.summary.RemovedDuplicateRows, 1);

const distinctSameSourceRows = [
  row({
    ATS: "direct-employer",
    Company: "NetApp",
    CompanyKey: "netapp",
    CatalogSlug: "netapp-technical-writer-1448139200",
    RawJobId: "1448139200",
    URL: "https://jobs.netapp.com/job/Morrisville-Technical-Writer-NC-27560/1448139200/",
    CanonicalURLKey: "https://jobs.netapp.com/job/Morrisville-Technical-Writer-NC-27560/1448139200",
    DuplicateGroupKey: "netapp:technicalwriter:morrisvillencus",
  }),
  row({
    ATS: "direct-employer",
    Company: "NetApp",
    CompanyKey: "netapp",
    CatalogSlug: "netapp-technical-writer-1450475000",
    RawJobId: "1450475000",
    URL: "https://jobs.netapp.com/job/Morrisville-Technical-Writer-NC-27560/1450475000/",
    CanonicalURLKey: "https://jobs.netapp.com/job/Morrisville-Technical-Writer-NC-27560/1450475000",
    DuplicateGroupKey: "netapp:technicalwriter:morrisvillencus",
  }),
];
assertDedupeParity(distinctSameSourceRows, "distinct-same-source-fixture");
const distinctSameSourceResult = exportDedupe.selectDedupedRows(
  distinctSameSourceRows,
  "distinct-same-source-fixture"
);
assert.equal(distinctSameSourceResult.rows.length, 2, "Different stable job IDs from one source must remain separate");
assert.equal(distinctSameSourceResult.summary.RemovedDuplicateRows, 0);

const samePostingRows = [
  row({ ATS: "ashby", CompanyKey: "example", RawJobId: "posting-123", URL: "https://example.com/jobs/a", CanonicalURLKey: "https://example.com/jobs/a", DuplicateGroupKey: "same-role" }),
  row({ ATS: "ashby", CompanyKey: "example", RawJobId: "posting-123", URL: "https://example.com/jobs/b", CanonicalURLKey: "https://example.com/jobs/b", DuplicateGroupKey: "same-role" }),
];
assertDedupeParity(samePostingRows, "same-posting-fixture");
assert.equal(exportDedupe.selectDedupedRows(samePostingRows, "same-posting-fixture").rows.length, 1);

const crossSourceRows = [
  row({ ATS: "ashby", CompanyKey: "example", RawJobId: "ashby-123", URL: "https://example.com/jobs/a", CanonicalURLKey: "https://example.com/jobs/a", DuplicateGroupKey: "same-role" }),
  row({ ATS: "greenhouse", CompanyKey: "example", RawJobId: "greenhouse-456", URL: "https://example.com/jobs/b", CanonicalURLKey: "https://example.com/jobs/b", DuplicateGroupKey: "same-role" }),
];
assertDedupeParity(crossSourceRows, "cross-source-fixture");
assert.equal(exportDedupe.selectDedupedRows(crossSourceRows, "cross-source-fixture").rows.length, 1);

assert.equal(queryIdentityFixture.groups.length, 10);
for (const { CatalogSlug, canonicalPath, postings } of queryIdentityFixture.groups) {
  const savedRows = postings.map(posting => row({ ...posting, ATS: "greenhouse", CatalogSlug,
    CompanyKey: CatalogSlug, CanonicalURLKey: canonicalPath, DuplicateGroupKey: canonicalPath }));
  const expectedIds = postings.map(posting => posting.RawJobId);
  for (const input of [savedRows, addDedupeFields(savedRows)]) {
    const result = exportDedupe.selectDedupedRows(input, "query-posting-identity");
    assert.deepEqual(result.rows.map(posting => posting.RawJobId), expectedIds, CatalogSlug);
  }
}
assert.equal(getCanonicalURLKey("https://example.com/jobs/?utm_source=x&gh_jid=42&gh_jid=42#apply"), "https://example.com/jobs?gh_jid=42");
assert.equal(getCanonicalURLKey("https://example.com/jobs/?utm_source=x#apply"), "https://example.com/jobs");
const conflict = [
  row({ ATS: "greenhouse", CatalogSlug: "north", RawJobId: "101", CanonicalURLKey: "https://example.test/apply", DuplicateGroupKey: "left" }),
  row({ ATS: "greenhouse", CatalogSlug: "north", RawJobId: "102", CanonicalURLKey: "https://example.test/102", DuplicateGroupKey: "bridge" }),
  row({ ATS: "lever", CatalogSlug: "north", RawJobId: "a", CanonicalURLKey: "https://example.test/apply", DuplicateGroupKey: "bridge" }),
];
assert.equal(exportDedupe.selectDedupedRows(conflict, "conflicting-id-bridge").rows.length, 2);
const sharedPath = conflict.slice(0, 2).map(posting => ({ ...posting, CanonicalURLKey: "https://example.test/apply" }));
assert.equal(exportDedupe.selectDedupedRows(sharedPath, "conflicting-canonical-id").rows.length, 2);

console.log("Dedupe selection tests passed.");
