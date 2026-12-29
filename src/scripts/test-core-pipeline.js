const assert = require("assert/strict");
const { buildJobFeed, processCatalog } = require("../index.js");
const { cleanDisplayTitle } = require("../lib/job-titles");
const { buildJobExportArtifacts } = require("../lib/job-export");
const { normalizeAshbyJob, normalizeGreenhouseJob, normalizeLeverJob, normalizeWorkdayJob, normalizeBambooHRJob, normalizeICIMSJob, normalizeTalentBrewJob } = require("../lib/jobs-normalize");

const rawJobs = [
  {
    RawJobId: "writer-001",
    Company: "Example Co",
    Title: "Technical Writer",
    Location: "Remote, United States",
    Description: "Remote US role. Compensation range: $100,000 - $120,000.",
    URL: "https://careers.example.com/jobs/writer-001",
    DatePosted: "2026-08-13",
  },
  {
    RawJobId: "writer-001",
    Company: "Example Co",
    Title: "Technical Writer",
    Location: "Remote, United States",
    Description: "Remote US role.",
    URL: "https://careers.example.com/jobs/writer-001",
  },
];

async function main() {
  for (const [input, expected] of [
    ["(782) Technical Writer", "Technical Writer"],
    ["[WEBTOON] Social Media Script Writer/Video Editor (Freelancer)", "Social Media Script Writer/Video Editor (Freelancer)"],
    ["*Technical Writer III*", "Technical Writer III"], ["**Technical Writer III**", "Technical Writer III"],
    ["Academy Content Specialist (Technical Writer)", "Academy Content Specialist (Technical Writer)"],
    ["[Remote] Technical Writer", "[Remote] Technical Writer"], ["[Contract] Documentation Specialist", "[Contract] Documentation Specialist"],
    ["Senior Writer (Contract)", "Senior Writer (Contract)"], ["C++ Documentation Engineer", "C++ Documentation Engineer"],
    ["Technical Writer * Developer Experience", "Technical Writer * Developer Experience"], ["*Technical Writer", "*Technical Writer"],
    ["Writer &amp; Editor", "Writer & Editor"], ["&amp;amp; Writer", "&amp;amp; Writer"], ["&#38;amp; Writer", "&#38;amp; Writer"], [null, ""],
  ]) {
    assert.equal(cleanDisplayTitle(input), expected);
    assert.equal(cleanDisplayTitle(expected), expected);
  }
  assert.equal(cleanDisplayTitle("&amp; Writer", { decodeEntities: false }), "&amp; Writer");
  for (const title of [null, undefined, 42]) {
    const input = { ...rawJobs[0], Title: title };
    const output = buildJobExportArtifacts([input], [], [], "2026-12-04T12:00:00Z", { cleanDisplayTitles: true });
    assert.equal(output.jobRows[0].Title, title);
  }
  for (const [ats, expected] of [["greenhouse", "Writer & Editor"], ["icims", "Writer &amp; Editor"], ["talentbrew", "Writer &amp; Editor"]]) {
    const source = { ...rawJobs[0], ATS: ats, Title: "Writer &amp; Editor" };
    const output = buildJobExportArtifacts([source], [], [], "2026-12-04T12:00:00Z", { cleanDisplayTitles: true });
    assert.equal(output.jobRows[0].Title, expected);
    assert.equal(Object.hasOwn(output.jobRows[0], "TitleMatchType"), false);
    assert.equal(source.Title, "Writer &amp; Editor");
  }
  const context = { company: "Example Co", companyKey: "example", catalogSlug: "example",
    boardUrl: "https://example.com", fetchUrl: "https://example.com", fetchedAt: "2026-12-01T10:00:00.000Z" };
  for (const [normalize, job] of [
    [normalizeAshbyJob, {title:"(782) Technical Writer"}], [normalizeGreenhouseJob, {title:"(782) Technical Writer"}],
    [normalizeLeverJob, {text:"(782) Technical Writer"}], [normalizeWorkdayJob, {title:"(782) Technical Writer"}],
    [normalizeBambooHRJob, {jobOpeningName:"(782) Technical Writer"}], [normalizeICIMSJob, {title:"(782) Technical Writer"}],
    [normalizeTalentBrewJob, {title:"(782) Technical Writer"}],
  ]) {
    const source = normalize(job, context, []);
    assert.equal(source.Title, "(782) Technical Writer");
    const original = buildJobExportArtifacts([source], [], [], context.fetchedAt);
    const display = buildJobExportArtifacts([source], [], [], context.fetchedAt, { cleanDisplayTitles: true });
    assert.equal(display.jobRows[0].Title, "Technical Writer");
    for (const field of ["JobKey", "CompanyTitleLocationKey", "CanonicalURLKey", "DuplicateGroupKey"])
      assert.equal(display.jobRows[0][field], original.jobRows[0][field]);
    assert.equal(source.Title, "(782) Technical Writer");
  }
  // This exercises the documented default options path, including an omitted
  // options.context.
  const defaultResult = buildJobFeed(rawJobs);
  assert.equal(defaultResult.length, 1);

  const [defaultJob] = defaultResult;
  assert.equal(defaultJob.Source, "public-job-feed");
  assert.equal(defaultJob.Company, "Example Co");
  assert.equal(defaultJob.ATS, "");
  assert.equal(defaultJob.RemoteStatus, "Remote");
  assert.equal(defaultJob.USRemoteEligible, true);
  assert.equal(defaultJob.SalaryDetected, true);
  assert.equal(defaultJob.SalaryMin, "100000");
  assert.equal(defaultJob.SalaryMax, "120000");
  assert.ok(defaultJob.DuplicateGroupKey);

  const contextualResult = await processCatalog(rawJobs, {
    context: {
      ats: "greenhouse",
      catalogSlug: "example-co",
      boardUrl: "https://boards.greenhouse.io/example",
      fetchUrl: "https://boards-api.greenhouse.io/v1/boards/example/jobs",
    },
    loadWatchlist: false,
  });
  assert.equal(contextualResult.length, 1);
  assert.equal(contextualResult[0].ATS, "greenhouse");
  assert.equal(contextualResult[0].CatalogSlug, "example-co");
  assert.equal(contextualResult[0].BoardURL, "https://boards.greenhouse.io/example");

  console.log("Core pipeline regression tests passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
