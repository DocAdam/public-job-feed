const assert = require("assert/strict");
const { parseJobTitlesMarkdown } = require("../lib/job-titles");
const { matchPersonalTitle, schemaVersion, selectJobFinderConsumerRows, createJobFinderConsumerSelector } = require("../lib/job-finder-consumer");
const { detectWorkArrangement } = require("../lib/work-arrangement");

const titles = parseJobTitlesMarkdown(`# IC Roles
- Technical Writer
- Content Manager

# Adjacent Management and Operations Roles
## Product operations
- Product Operations Manager
`);

assert.equal(schemaVersion, 1);
assert.equal(matchPersonalTitle("Senior Product Operations Manager, AI Platform", titles).label, "Product Operations Manager");
assert.equal(matchPersonalTitle("Marketing Content Manager", titles), null);

const selected = selectJobFinderConsumerRows([
  row({ Title: "Senior Product Operations Manager, AI Platform", RemoteStatus: "Remote", JobKey: "one" }),
  row({ Title: "Technical Writer", RemoteStatus: "Unknown", JobKey: "two" }),
  row({ Title: "Technical Writer", RemoteStatus: "Hybrid", JobKey: "three" }),
  row({ Title: "Account Executive", RemoteStatus: "Remote", JobKey: "four" }),
], titles);

assert.equal(selected.summary.scannedRows, 4);
assert.equal(selected.summary.titleMatches, 3);
assert.equal(selected.summary.excludedWorkArrangement, 1);
assert.deepEqual(selected.jobs.map((job) => job.title).sort(), [
  "Senior Product Operations Manager, AI Platform",
  "Technical Writer",
]);

const conditionalDescription = "Employees living within 50 miles of the Austin office work hybrid three days per week. Employees living outside that radius may work fully remote.";
const conditional = row({ JobKey: "conditional", Description: conditionalDescription, Location: "Remote - United States" });
Object.assign(conditional, detectWorkArrangement(conditional));
assert.equal(conditional.RemoteStatus, "Hybrid");
const conditionalResult = selectJobFinderConsumerRows([conditional], titles);
assert.equal(conditionalResult.jobs.length, 1);
assert.equal(conditionalResult.jobs[0].remoteStatus, "Hybrid");
assert.equal(conditionalResult.jobs[0].usRemoteEligible, "unknown");
assert.match(conditionalResult.jobs[0].locationReviewReason, /candidate eligibility requires review/);
assert.equal(conditionalResult.jobs[0].jobKey, "conditional");
const duplicateConditional = selectJobFinderConsumerRows([conditional, conditional], titles);
assert.equal(duplicateConditional.jobs.length, 1);
assert.equal(duplicateConditional.summary.duplicatesRemoved, 1);
const structuredRemote = { ...conditional, ...detectWorkArrangement(conditional, { workplaceType: "Remote" }) };
assert.equal(structuredRemote.RemoteStatus, "Remote");
const remoteReview = selectJobFinderConsumerRows([structuredRemote], titles).jobs[0];
assert.equal(remoteReview.remoteStatus, "Remote");
assert.equal(remoteReview.usRemoteEligible, "unknown");
assert.equal(remoteReview.remoteConfidence, structuredRemote.RemoteConfidence);
const incomplete = row({ JobKey: "incomplete", Description: "Employees near the Denver office must work onsite." });
Object.assign(incomplete, detectWorkArrangement(incomplete, { workplaceType: "Remote" }));
const incompleteReview = selectJobFinderConsumerRows([incomplete], titles).jobs[0];
assert.equal(incompleteReview.remoteStatus, "Remote");
assert.equal(incompleteReview.usRemoteEligible, "unknown");
assert.match(incompleteReview.locationReviewReason, /remote eligibility requires review/);
const restricted = row({ JobKey: "restricted", Description: "Remote work is available only in Texas and New York." });
Object.assign(restricted, detectWorkArrangement(restricted));
const restrictedReview = selectJobFinderConsumerRows([restricted], titles).jobs[0];
assert.equal(restrictedReview.remoteStatus, "Remote");
assert.equal(restrictedReview.usRemoteEligible, "unknown");
assert.match(restrictedReview.locationReviewReason, /geographic restrictions/);
const conflictingRestriction = row({ JobKey: "conflicting-restriction", Description:
  "Remote work is available only in Texas and New York. This role cannot work remotely." });
Object.assign(conflictingRestriction, detectWorkArrangement(conflictingRestriction, { workplaceType: "Remote" }));
assert.equal(conflictingRestriction.LocationMetadata.conditionalWorkPolicy.status, "conflicting");
const conflictingRestrictionReview = selectJobFinderConsumerRows([conflictingRestriction], titles).jobs[0];
assert.equal(conflictingRestrictionReview.remoteStatus, "Remote");
assert.equal(conflictingRestrictionReview.usRemoteEligible, "unknown");
assert.match(conflictingRestrictionReview.locationReviewReason, /geographic restrictions/);
const combined = row({ JobKey: "combined-policy", Location: "Remote - United States",
  Description: conditionalDescription + " Remote work is available only in Texas and New York. Employees cannot work remotely." });
Object.assign(combined, detectWorkArrangement(combined, { workplaceType: "Remote" }));
const savedCombined = structuredClone(combined);
const combinedResult = selectJobFinderConsumerRows([combined, combined], titles);
assert.deepEqual(combined, savedCombined);
assert.equal(combinedResult.summary.duplicatesRemoved, 1);
const combinedReview = combinedResult.jobs[0];
assert.deepEqual(Object.keys(combinedReview), Object.keys(remoteReview));
assert.equal(combinedReview.remoteStatus, "Remote");
assert.equal(combinedReview.jobKey, combined.JobKey);
assert.equal(combinedReview.usRemoteEligible, "unknown");
assert.equal(combinedReview.locationReviewReason, [
  combined.LocationReviewReason,
  "Conflicting conditional work arrangement; candidate eligibility requires review",
  "Employer states remote geographic restrictions; candidate eligibility requires review",
].join("; "));
const fabricatedPolicy = row({ JobKey: "fabricated", RemoteStatus: "Hybrid", LocationMetadata: {
  ...conditional.LocationMetadata, conditionalWorkPolicy: { ...conditional.LocationMetadata.conditionalWorkPolicy,
    remoteOptions: [{ relation: "outside_office_area", sourceText: "not present" }] },
} });
assert.equal(selectJobFinderConsumerRows([fabricatedPolicy], titles).jobs.length, 0);

const repeated = [
  { Title: "Technical Writer", Category: "first" },
  { Title: "technical-writer", Category: "second" },
  { Title: "Senior Technical Writer", Category: "senior" },
];
assert.equal(matchPersonalTitle("TECHNICAL / WRITER", repeated).category, "first");
assert.equal(matchPersonalTitle("Sr. Tech Writer", repeated).category, "senior");
assert.equal(matchPersonalTitle("Lead Technical Writer", repeated).category, "first");
assert.equal(matchPersonalTitle("Marketing Content Manager", [{ Title: "Content Manager", Category: "blocked" }]), null);
assert.equal(matchPersonalTitle("Marketing Content Manager", [{ Title: "Marketing Content Manager", Category: "exact" }]).category, "exact");
assert.equal(matchPersonalTitle("RÉDACTEUR / TECHNIQUE", [{ Title: "Rédacteur technique", Category: "fr" }]).category, "fr");
assert.equal(matchPersonalTitle(null, repeated), null);
const malformedTitle = JSON.parse('{"toString":"invalid"}');
assert.equal(matchPersonalTitle(malformedTitle, repeated), null);
assert.equal(matchPersonalTitle("Technical Writer", [{ Title: malformedTitle }, repeated[0]]).category, "first");
assert.equal(matchPersonalTitle("", [null, {}, { Title: null }]), null);
assert.equal(matchPersonalTitle("Technical Writer", null), null);
assert.equal(matchPersonalTitle("Technical Writer", [null, {}, { Title: "Technical Writer", Category: "valid" }]).category, "valid");
const policy = [{ Title: "Technical Writer", Category: "original" }];
const initial = createJobFinderConsumerSelector(policy);
initial.add(row({ Title: "Technical Writer", JobKey: "initial" }));
assert.equal(initial.finish().jobs[0].titleMatchCategory, "original");
policy[0] = { Title: "Documentation Engineer", Category: "updated" };
const updated = createJobFinderConsumerSelector(policy);
updated.add(row({ Title: "Technical Writer", JobKey: "old" }));
updated.add(row({ Title: "Documentation Engineer", JobKey: "new" }));
assert.deepEqual(updated.finish().jobs.map(job => job.title), ["Documentation Engineer"]);
assert.equal(matchPersonalTitle("Technical Writer", policy), null);

const workday = require("./fixtures/workday-requisition-identity.json");
// Both postings pass the personal watchlist and arrangement filters in this derived case.
const eligible = workday.postings.map(posting => row({ ...workday.common, ...posting, Title: "Technical Writer", JobKey: "workday:0" }));
const personal = selectJobFinderConsumerRows([...eligible, eligible[0]], titles);
assert.deepEqual(personal.jobs.map(job => job.url), eligible.map(posting => posting.URL));
assert.equal(personal.summary.duplicatesRemoved, 1);
assert.ok(personal.jobs.every(job => job.rawJobId === "0" && job.jobKey === "workday:0" && job.fetchedAt === workday.common.FetchedAt));
console.log("Job Finder consumer export tests passed.");

function row(overrides) {
  return {
    Source: "public-job-feed",
    ATS: "greenhouse",
    Company: "Example",
    CompanyKey: "example",
    Title: "Technical Writer",
    Location: "Remote",
    Description: "Write documentation.",
    URL: `https://example.com/${overrides.JobKey}`,
    DatePosted: "2026-07-12",
    RemoteStatus: "Remote",
    ExportQualityFlag: "OK",
    WriterFitScore: 80,
    WriterFitTier: "A",
    ...overrides,
  };
}
