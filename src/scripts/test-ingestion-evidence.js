const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { collectDateEvidence, collectIngestionEvidence, mergeIngestionEvidence } = require("../lib/ingestion-evidence");
const { reviewPostingDetail } = require("../lib/posting-detail-review");
const { buildJobExportArtifacts } = require("../lib/job-export");
const { normalizeLeverJob } = require("../lib/jobs-normalize");
const { getStatedSalaryUnits } = require("../lib/salary-detect");
const { fetchOneAtsRow, getOutputPaths, writeBatchOutputs, mergeJobs } = require("./fetch-batch-jobs");

async function main() {
  const observedAt = "2026-11-26T13:11:40Z";
  const dateEvidence = collectDateEvidence({ postedOn: "Posted 30+ Days Ago", startDate: "2026-10-15", updated: "Tempe, AZ" }, "workday", "https://example.test/job", observedAt);
  assert.deepEqual(dateEvidence.map(({ Meaning, Precision }) => [Meaning, Precision]), [["publication", "relative"], ["start", "day"], ["edit", "unrecognized"]]);
  assert.equal(dateEvidence[0].MaxDaysAgo, null);
  assert.equal(dateEvidence[0].ObservedAt, observedAt);
  assert.equal(collectDateEvidence({ postedOn: "Vor mehr als 30 Tagen ausgeschrieben" }, "workday", "", observedAt)[0].MinDaysAgo, 31);
  assert.equal(collectDateEvidence({ postedOn: "2026-02-31" }, "workday", "", observedAt)[0].Precision, "unrecognized");
  assert.deepEqual(collectDateEvidence({}, "workday", "", observedAt), []);
  const cadPay = getStatedSalaryUnits({ SalaryText: "$100,000- $120,000", Description: "The typical base salary range for this position is CAD $100,000- $120,000 annually." });
  assert.deepEqual([cadPay.Currency, cadPay.Period], ["CAD", "annual"]);
  assert.equal(getStatedSalaryUnits({ SalaryText: "$80-100", Description: "This position is paid on an hourly basis, at a rate of $80-100 per hour." }).Period, "hourly");
  assert.deepEqual(getStatedSalaryUnits({ SalaryText: "$20-30", Description: "Interviews in CA. Range $20-30." }), {});

  const queryUrl = "https://example.com/careers?gh_jid=45&token=private";
  const rawPosting = { id: 45, title: "Technical Writer", absolute_url: queryUrl, company_name: "Northstar Docs",
    location: { name: "Remote (US)" }, first_published: "2026-11-01" };
  const originalFetch = globalThis.fetch;
  let batch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ jobs: [rawPosting] }), { headers: { "content-type": "application/json" } });
    batch = await fetchOneAtsRow({ GreenhouseSlug: "northstardocs", PreferredCompanyName: "Northstardocs", CompanyKey: "northstardocs" }, "greenhouse", []);
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(batch.fetchLogRow.Status, "success");
  const [job] = batch.jobRows;
  const [observation] = batch.ingestionEvidence;
  assert.equal(job.URL, queryUrl);
  assert.equal(job.Company, "Northstar Docs");
  assert.equal(observation.Employer.SourceKind, "structured_field");
  assert.equal(observation.Employer.Evidence.at(-1).SourceField, "company_name");
  assert.equal(observation.BoardKey, "greenhouse|northstardocs");
  assert.match(observation.ListingURL, /gh_jid=45/);
  assert.ok(!observation.ListingURL.includes("private"));
  const updatedObservation = { ...observation, ObservedAt: observedAt };
  assert.deepEqual(mergeIngestionEvidence([observation], [updatedObservation], [{ ...job, FetchedAt: observedAt }]), [updatedObservation]);
  assert.equal(mergeJobs([job], [{ ...job, CatalogSlug: "another" }]).length, 2);

  const context = { company: "Feldinc", companyKey: "feldinc", catalogSlug: "feldinc", fetchedAt: observedAt,
    fetchUrl: "https://api.lever.co/v0/postings/feldinc", boardUrl: "https://jobs.lever.co/feldinc" };
  const feldRaw = { id: "2b53eb78-f78e-408f-977f-7d67621a4595", text: "Multimedia Content Manager",
    hostedUrl: "https://jobs.lever.co/feldinc/2b53eb78-f78e-408f-977f-7d67621a4595", applyUrl: "https://jobs.lever.co/feldinc/example/apply" };
  const feld = normalizeLeverJob(feldRaw, context, []);
  const feldEvidence = collectIngestionEvidence(feldRaw, feld, context);
  assert.equal(feldEvidence.Employer.Name, "Feld Entertainment");
  assert.equal(feldEvidence.Employer.Evidence.at(-1).SourceKind, "reviewed_board");
  assert.match(feldEvidence.Employer.Evidence.at(-1).SourceURL, /jobs\.lever\.co\/feldinc/);
  assert.equal(feldEvidence.ApplyLinks[0].URL, feldRaw.applyUrl);

  const workdayDetail = require("./fixtures/employment-type/11-workday-selected-source.json");
  const listing = { ATS: "workday", CatalogSlug: "harriscomputer|wd3|altera", RawJobId: "R0044842",
    Company: "Harriscomputer", URL: workdayDetail.jobPostingInfo.externalUrl, FetchedAt: observedAt,
    Title: workdayDetail.jobPostingInfo.title, Description: workdayDetail.jobPostingInfo.title, Location: "Louisiana, United States" };
  const sample = { ATS: listing.ATS, CatalogSlug: listing.CatalogSlug, ObservedAt: "2026-10-23T14:36:48.867Z",
    SourceURL: "https://harriscomputer.wd3.myworkdayjobs.com/wday/cxs/harriscomputer/altera/job/Louisiana-United-States/Associate-Technical-Writer_R0044842", Payload: workdayDetail };
  const detail = reviewPostingDetail(listing, sample);
  assert.equal(detail.Status, "matched");
  assert.equal(detail.DetailPredatesListing, true);
  assert.equal(detail.Description.Status, "available_for_review");
  assert.equal(detail.Employment.EmploymentSchedule, "Full-time");
  assert.match(detail.Employer.ReviewReason, /differs/);
  assert.equal(reviewPostingDetail({ ...listing, RawJobId: "other" }, sample).Status, "unmatched");
  assert.equal(reviewPostingDetail(listing, { ...sample, SourceURL: sample.SourceURL.replace("/altera/job", "/other/job") }).Status, "unmatched");

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "ingestion-evidence-test-"));
  try {
    const output = getOutputPaths(temp);
    const artifacts = buildJobExportArtifacts(batch.jobRows, [batch.fetchLogRow], [], observedAt);
    artifacts.fetchLogRows = [batch.fetchLogRow];
    artifacts.ingestionEvidence = batch.ingestionEvidence;
    await writeBatchOutputs(output, artifacts);
    const persisted = JSON.parse(await fs.readFile(output.ingestionEvidenceJson, "utf8"));
    const feed = JSON.parse(await fs.readFile(output.publicFeedJson, "utf8"));
    assert.deepEqual(persisted, batch.ingestionEvidence);
    assert.ok(!Object.hasOwn(feed[0], "Employer"));
    assert.equal(feed[0].CanonicalURLKey, "https://example.com/careers?gh_jid=45");
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
  console.log("Ingestion evidence tests passed.");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
