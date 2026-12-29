const assert = require("assert");
const { getBoardUrl } = require("../lib/normalize-catalog");
const outbound = require("../lib/outbound-http");
const { checkJobUrl, classifyUrlIssue } = require("../lib/job-url-health");
const { shouldKeepReviewRow, urlOutcome } = require("../lib/url-check-outcomes");

function issueFor(url, pageSample) {
  return classifyUrlIssue({
    originalUrl: new URL(url),
    finalUrl: url,
    httpStatus: 200,
    ok: true,
    pageSample,
  });
}

async function main() {
  const ashbyShellIssue = "Ashby job URL returned an empty generic Jobs page.";
  const cases = [
    {
      name: "Ashby generic Jobs title",
      url: "https://jobs.ashbyhq.com/vultr/37d274f6-43c6-44d1-90b1-e3706d82b176",
      pageSample: "<!doctype html><html><head><title>Jobs </title></head><body></body></html>",
      expected: ashbyShellIssue,
    },
    {
      name: "Ashby generic title with markup and mixed case",
      url: "https://jobs.ashbyhq.com/example/123",
      pageSample: "<title data-page=\"job\">  jObS  </title>",
      expected: ashbyShellIssue,
    },
    {
      name: "live Ashby role",
      url: "https://jobs.ashbyhq.com/percona/60e9cd47-cebb-47d2-b1c1-811f3fb4889e",
      pageSample: "<!doctype html><html><head><title>Technical Writer - PostgreSQL @ Percona</title></head></html>",
      expected: "",
    },
    {
      name: "generic title on another host",
      url: "https://example.com/jobs/1",
      pageSample: "<title>Jobs</title>",
      expected: "",
    },
  ];

  for (const testCase of cases) {
    assert.strictEqual(issueFor(testCase.url, testCase.pageSample), testCase.expected, testCase.name);
  }

  const request = outbound.request;
  try {
    const posting = "https://example.test/jobs/123";
    async function observe(finalUrl, status, body = "", original = posting) {
      outbound.request = async () => Object.defineProperty(
        new Response(body, { status, headers: { "content-type": "text/html" } }), "url", { value: finalUrl }
      );
      return checkJobUrl(original);
    }

    const boards = [
      ...["ashby", "lever", "greenhouse"].map(ats => getBoardUrl(ats, "example")),
      "https://example.wd5.myworkdayjobs.com/external",
      "https://example.wd5.myworkdayjobs.com/en-US/example_careers/",
      "https://example.wd5.myworkdayjobs.com/example_careers",
      "https://example.bamboohr.com/careers/list",
      "https://careers-example.icims.com/jobs/search",
      "https://jobs.ashbyhq.com/example?gh_jid=123",
      "https://jobs.lever.co/example/jobs",
      "https://example.test/search-jobs",
      "https://example.test/en/Jobs/",
      "https://example.test/careers",
      "https://example.test/careers//",
      "https://example.test/careers/index.html",
      "https://example.test/careers/index.aspx",
      "https://example.test/careers/all-jobs",
      "https://example.test/careers/job-opportunities",
      "https://example.test/jobs/search/results",
      "https://careers-example.icims.com/jobs/search.aspx",
      "https://example.test/en/Careers/ALL_JOBS.aspx/",
      "https://example.test/jobs/search/results/?department=writing",
      "https://example.test/careers.html",
      "https://example.test/open-positions",
      "https://example.test/search-results",
      "https://example.test/careers/open-positions",
      "https://example.test/careers/open%2Dpositions",
      "https://example.test/%63areers/%69ndex%2ehtml",
      "https://boards.greenhouse.io/embed/job%5Fboard?for=example",
      "https://example.test/careers/open-roles",
      "https://example.test/en/OPEN_ROLES.htm//",
      "https://example.test/jobs/search-results/?department=writing",
      "https://example.test/careers/current-openings",
      "https://example.test/job-listings",
      "https://example.test/job-search-results",
      "https://jobs.lever.co/example//",
      "https://boards.greenhouse.io/embed/job_board?for=example",
      "https://job-boards.eu.greenhouse.io/embed/job_board//",
      "https://job-boards.greenhouse.io/example/index.html",
      "https://example.bamboohr.com/careers/list/index.html",
      "https://example.wd5.myworkdayjobs.com/en-US/example_careers/index.html",
    ];
    for (const url of boards) {
      for (const [status, body] of [[404, ""], [410, ""], [200, "Page not found"], [200, "Careers"]]) {
        for (const original of [url, posting]) {
          const check = await observe(url, status, body, original);
          assert.strictEqual(shouldKeepReviewRow(check, true), true, `Keep ${original} after ${status} at ${url}`);
          assert.deepStrictEqual([check.httpStatus, check.reasonCode, urlOutcome(check)],
            [status, "GENERIC_DESTINATION", "otherInconclusive"]);
          if (!url.includes("?")) assert.strictEqual(check.finalUrl, url);
        }
      }
    }

    const flagged = "https://example.test/positions?error=true";
    assert.strictEqual(urlOutcome(await observe(flagged, 200, "", flagged)), "otherInconclusive");
    const errorUrl = "https://example.test/404";
    const redirected = await observe(errorUrl, 200);
    assert.strictEqual(shouldKeepReviewRow(redirected, true), true);
    assert.deepStrictEqual([redirected.httpStatus, redirected.finalUrl, redirected.reasonCode, urlOutcome(redirected)],
      [200, errorUrl, "UNKNOWN_DESTINATION", "otherInconclusive"]);

    const id = "6127cc24-be45-42fc-b1cb-929d88e9b3ac";
    for (const url of [
      `https://jobs.ashbyhq.com/example/${id}`,
      `https://jobs.lever.co/example/${id}`,
      "https://example.wd5.myworkdayjobs.com/en-US/example_careers/job/City/Writer_R123",
      "https://example.bamboohr.com/careers/123",
      "https://job-boards.greenhouse.io/example/jobs/123",
      "https://example.test/careers/positions?gh_jid=123",
      "https://example.test/careers.html?gh_jid=123",
      "https://example.test/open-positions/123",
      "https://example.test/careers/all-jobs/123",
      "https://example.test/jobs/search/results/123",
      "https://example.test/careers/job-opportunities/writer-123.aspx",
      "https://careers-example.icims.com/jobs/123/technical-writer/job",
      "https://example.test/jobs/123%2Fcareers",
      "https://example.test/careers/open-roles/123/index.html",
      "https://example.test/jobs/technical-writer-123.html",
    ]) {
      assert.strictEqual(urlOutcome(await observe(url, 410, "", url)), "confirmedInvalid", url);
    }

    for (const [status, body, code] of [
      [404, "", "HTTP_CLOSED"],
      [410, "", "HTTP_CLOSED"],
      [200, "This job is closed", "CLOSED_PAGE"],
    ]) {
      const exact = await observe(posting, status, body);
      assert.deepStrictEqual([exact.reasonCode, urlOutcome(exact), shouldKeepReviewRow(exact, true)],
        [code, "confirmedInvalid", false]);
    }

    const role = "https://careers-example.icims.com/jobs/123/writer/job";
    const changed = await observe(role.replace("123", "456"), 410, "", role);
    assert.strictEqual(changed.reasonCode, "CHANGED_POSTING");
    assert.strictEqual(shouldKeepReviewRow(changed, true), true);

    const sameId = role.replace("/writer/", "/other/");
    const alternate = await observe(sameId, 404, "", role);
    assert.strictEqual(shouldKeepReviewRow(alternate, true), true, "A matching ID alone cannot close the original route");

    const errorPage = await observe(sameId, 200, "Job not found", role);
    assert.strictEqual(urlOutcome(errorPage), "otherInconclusive");
    const reached = await observe(sameId, 200, "", role);
    assert.strictEqual(reached.reasonCode, "POSTING_ROUTE");

    outbound.request = async () => ({ status: 429, url: "https://example.test/job" });
    const result = await checkJobUrl("https://example.test/job");
    assert.strictEqual(result.status, "Rate Limited");
    assert.strictEqual(result.ok, false);
  } finally {
    outbound.request = request;
  }

  console.log("Job URL health regression: PASS");
}

main().catch((error) => {
  console.error(`Job URL health regression: FAIL\n${error.stack || error}`);
  process.exitCode = 1;
});
