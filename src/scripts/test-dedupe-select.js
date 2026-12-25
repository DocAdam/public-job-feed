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

const workday = require("./fixtures/workday-requisition-identity.json");
const workdayRows = addDedupeFields(workday.postings.map(posting => row({
  ...workday.common, ...posting, Company: "Fixture", Location: "Same place", DatePosted: "Posted 30+ Days Ago",
})));
const [first, second] = workdayRows;
const identity = exportDedupe.getStablePostingIdentity;
const select = rows => exportDedupe.selectDedupedRows(rows, "workday-identity");
const source = "workday:ffive|wd5|f5jobs";
assert.deepEqual(workdayRows.map(identity), [
  { source, rawJobId: "0", postingId: "RP1037989-1" }, { source, rawJobId: "0", postingId: "RP1036504" },
]);
for (const pair of [workdayRows, [second, first]]) {
  const result = select([...pair, ...pair]);
  assert.deepEqual(result.rows.map(r => r.URL), pair.map(r => r.URL));
  assert.deepEqual(result.rows.map(r => r.DedupeGroupSize), [2, 2]);
  for (const [i, selected] of result.rows.entries()) {
    for (const key of ["ATS", "CatalogSlug", "RawJobId", "JobKey", "CanonicalURLKey", "URL", "DatePosted", "FetchedAt", "RemoteStatus"])
      assert.equal(selected[key], pair[i][key], key);
  }
}
const moved = { ...first, URL: first.URL.replace("/Addlestone/", "/Elsewhere/"), RawJobId: "RP1037989-1", WriterFitScore: 100 };
for (const observations of [[first, moved], [moved, first]]) {
  const result = select(observations);
  assert.deepEqual(result.rows.map(r => r.URL), [moved.URL]);
  assert.equal(result.decisions.length, 1);
  assert.match(result.decisions[0].RejectedRowsSummary, /Addlestone/);
}
assert.deepEqual(identity({ ...first, RawJobId: 0 }), identity(first));
assert.deepEqual(identity({ ...first, RawJobId: "" }), { source, rawJobId: "", postingId: "RP1037989-1" });
assert.deepEqual(identity({ ...moved, URL: moved.URL.replace("/f5jobs/", "/en-US/f5jobs/") + "/?utm_source=fixture" }), identity(moved));
const other = { ...first, CatalogSlug: "other|wd5|f5jobs", URL: first.URL.replace("ffive.", "other.") };
assert.notDeepEqual(identity(other), identity(first));
const sameTitle = [first, second, other].map(r => ({ ...r, Title: first.Title, DuplicateGroupKey: "shared", CanonicalURLKey: first.URL }));
assert.deepEqual(select(sameTitle).rows.map(r => r.URL), sameTitle.map(r => r.URL));
const bridge = { ...first, ATS: "lever", RawJobId: "bridge", DuplicateGroupKey: "shared", CanonicalURLKey: first.URL, WriterFitScore: 1 };
assert.deepEqual(select([...sameTitle, bridge]).rows.map(r => r.URL), sameTitle.map(r => r.URL));
// Two corroborated URL links and a repeated third-party ID form an indirect bridge.
for (const neighbor of [second, other]) {
  const links = [first, neighbor].map(r => ({ ...bridge, URL: r.URL, CanonicalURLKey: r.URL }));
  const bridged = [first, neighbor, ...links];
  for (const input of [bridged, [...bridged].reverse()]) {
    assert.deepEqual(select(input).rows.map(r => r.URL).sort(), [first.URL, neighbor.URL].sort());
  }
}
const ambiguous = [
  { ...first, RawJobId: "Regular", URL: "" }, { ...first, RawJobId: "External Posting", URL: "" },
  { ...first, URL: first.URL.split("/job/")[0] }, { ...first, CatalogSlug: "" },
  { ...first, CatalogSlug: other.CatalogSlug }, { ...first, URL: first.URL + "?jobId=one" },
  { ...first, URL: first.URL + "?jobId=two" },
  { ...first, URL: first.URL + "#job=two" }, { ...first, URL: first.URL + "_v2" },
];
assert.ok(ambiguous.every(r => identity(r) === null));
assert.deepEqual(select([...ambiguous, first, second]).rows.map(r => r.URL), [...ambiguous, first, second].map(r => r.URL));
assert.deepEqual(identity({ ...first, ATS: "ashby", RawJobId: 0 }), { source: "ashby:ffive|wd5|f5jobs", rawJobId: "0", postingId: "0" });
console.log("Dedupe selection tests passed.");
