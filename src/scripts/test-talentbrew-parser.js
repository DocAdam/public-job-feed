const strict = require("node:assert/strict");
const outbound = require("../lib/outbound-http");
const { fetchTalentBrewBoard, getListingJobs, parseJobPosting } = require("../lib/ats/talentbrew");
const { normalizeTalentBrewJob } = require("../lib/jobs-normalize");

const html = `
  <section data-total-pages="2" data-total-job-results="1">
    <a href="/job/remote/technical-writer/27600/123" data-job-id="123">
      <h3>Technical Writer</h3>
      <span class="job-location job-default">Remote, United States</span>
    </a>
  </section>
  <script type="application/ld+json">{
    "@context":"https://schema.org",
    "@type":"JobPosting",
    "title":"Technical Writer",
    "datePosted":"2026-08-01",
    "description":"<p>Write documentation for customers.</p>",
    "url":"https://careers.example.com/job/remote/technical-writer/27600/123",
    "jobLocation":{"@type":"Place","address":{"addressLocality":"Remote","addressCountry":"United States"}}
  }</script>`;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function testListingPages() {
  const base = "https://careers.example.com";
  const listing = (suffix, attributes = "") =>
    `<a href="/job/remote/technical-writer/27600/${suffix}" ${attributes}><h3>Technical Writer</h3></a>`;
  const pages = [
    '<section data-total-pages="2">' + listing("123") + listing("124") + listing("125") + "</section>",
    listing("123") + listing("124", 'data-job-id="REQ-124"') +
      listing("126", 'data-job-id="125"') + listing("unknown?source=private"),
  ];
  const details = [];
  const original = outbound.request;
  try {
    outbound.request = async value => {
      const url = new URL(value);
      strict.equal(url.origin, base);
      if (url.pathname === "/search-jobs") {
        return { ok: true, status: 200, text: async () => pages[Number(url.searchParams.get("p") || 1) - 1] };
      }
      details.push(url.pathname);
      return { ok: true, status: 200, text: async () =>
        '<script type="application/ld+json">{"@type":"JobPosting","title":"Technical Writer"}</script>' };
    };
    const result = await fetchTalentBrewBoard("careers.example.com", base);
    strict.deepEqual(result.jobs.map(row => row.id), ["123", "REQ-124"]);
    strict.deepEqual(details, ["/job/remote/technical-writer/27600/123", "/job/remote/technical-writer/27600/124"]);
    strict.equal(result.raw.partial, true);
    strict.equal(result.raw.listingErrors.length, 3);
    strict.equal(result.raw.detailErrors.length, 0);
    strict.ok(!JSON.stringify(result.raw.listingErrors).includes("private"));
    console.log("TalentBrew cross-page listing identity: PASS");
  } finally {
    outbound.request = original;
  }
}

async function readListings(attributes, first, second, options, prefix = "") {
  const base = "https://careers.example.com";
  const route = "/job/remote/technical-writer/27600/";
  const listing = (id, place) =>
    `<a href="${route}${id}"><h3>Technical Writer</h3><span class="job-location">${place}</span></a>`;
  const pages = [
    `${prefix}<section ${attributes}>${listing("123", first)}${listing("124", "Canada")}</section>`,
    listing("123", second),
  ];
  const requests = [];
  const original = outbound.request;
  try {
    outbound.request = async value => {
      const url = new URL(value);
      strict.equal(url.origin, base);
      requests.push(url.pathname + url.search);
      if (url.pathname === "/search-jobs") return new Response(pages[Number(url.searchParams.get("p") || 1) - 1]);
      return new Response('<script type="application/ld+json">{"@type":"JobPosting","title":"Technical Writer"}</script>');
    };
    const result = await fetchTalentBrewBoard("careers.example.com", base, options);
    return { ...result, requests };
  } finally {
    outbound.request = original;
  }
}

async function testListingCounts() {
  const conflict = await readListings(`data-total-pages='2' data-total-job-results="2"`, "US", "Canada");
  strict.deepEqual(conflict.requests, ["/search-jobs", "/search-jobs?p=2", "/job/remote/technical-writer/27600/124"]);
  strict.deepEqual(conflict.jobs.map(job => job.id), ["124"]);
  strict.equal(conflict.raw.listingPagesFetched, 2);
  strict.equal(conflict.raw.listingErrors.length, 1);
  strict.equal(conflict.raw.partial, true);

  const short = await readListings(`data-total-pages="2" data-total-job-results='3'`, "US", "US");
  strict.equal(short.raw.totalResults, 3);
  strict.equal(short.raw.listingPagesFetched, 2);
  strict.equal(short.raw.partial, true);
  strict.deepEqual(short.raw.listingErrors, []);

  const counts = `title="Jobs > All" other-data-total-pages="1" DATA-TOTAL-PAGES = '2' data-total-job-results=2`;
  const complete = await readListings(counts, "US", "US");
  strict.equal(complete.raw.totalPages, 2);
  strict.equal(complete.raw.totalResults, 2);
  strict.equal(complete.raw.partial, false);
  strict.deepEqual(complete.jobs.map(job => job.id), ["123", "124"]);

  const limited = await readListings(counts, "US", "Canada", { maxPages: 1 });
  strict.equal(limited.raw.listingPagesFetched, 1);
  strict.equal(limited.raw.partial, true);

  const example = "<div data-total-pages='1' data-total-job-results='9'></div>";
  const inactive = `<!-- ${example} --><script>const sample = "${example}";</script>`;
  const visible = await readListings(counts, "US", "Canada", {}, inactive);
  strict.equal(visible.raw.listingPagesFetched, 2);
  strict.equal(visible.raw.totalResults, 2);
  strict.deepEqual(visible.jobs.map(job => job.id), ["124"]);
}

async function main() {
  const base = "https://careers.example.com";
  const listing = id => `<a href="/job/remote/technical-writer/27600/${id}"><h3>Technical Writer</h3></a>`;
  const pair = getListingJobs(listing("123") + listing("124"), base);
  assert(pair.length === 2, `Two postings shared a board number. Received IDs: ${pair.map(job => job.id)}`);
  assert(pair[0].id === "123" && pair[1].id === "124", "Expected each posting number in source order");
  const link = (href, attrs = "") => `<a href="${href}" ${attrs}><h3>Writer</h3></a>`;
  const path = "/job/remote/technical-writer/27600/123";
  const explicit = link(path, 'data-job-id="REQ-009"');
  assert(getListingJobs(explicit, base)[0].id === "REQ-009", "The explicit listing ID takes precedence");
  assert(getListingJobs(link(path, "data-job-id='REQ-012'"), base)[0].id === "REQ-012", "Respect a single-quoted ID");
  assert(getListingJobs(link(path, 'other-data-job-id="other"'), base)[0].id === "123", "Use only the listing ID attribute");
  assert(getListingJobs(link("/job/unknown/128", 'data-job-id="REQ-128"'), base)[0].id === "REQ-128", "Prefer explicit ID on other paths");
  assert(getListingJobs(link(path, "data-job-id=REQ-013"), base)[0].id === "REQ-013", "Respect an unquoted ID");
  const withQuery = getListingJobs(link(path + "/?ref=/555#321"), base)[0];
  assert(withQuery.id === "123" && withQuery.url.endsWith("/123/?ref=/555#321"), "Keep the URL intact");
  assert(getListingJobs(listing("00123"), base)[0].id === "00123", "Preserve leading zeroes");
  assert(getListingJobs(explicit + explicit, base).length === 1, "Collapse identical repeats");
  strict.throws(() => getListingJobs(link("/job/unknown/27600?next=/888"), base),
    { code: "TALENTBREW_LISTING_IDENTITY" }, "An unsupported URL needs identity review");
  for (const markup of [explicit + link(path), link(path) + explicit]) {
    strict.deepEqual(getListingJobs(markup, base).map(row => row.id), ["REQ-009"], "The same link has one explicit identity");
  }
  for (const markup of [
    explicit + link(path + "4", 'data-job-id="REQ-009"'),
    explicit + link(path, 'data-job-id="REQ-010"'),
    link(path) + link(path.replace("27600", "45678")),
    link("https://[/job/remote/technical-writer/27600/123"),
    link("/job/123/456/789/101"),
    link(path + "/more"),
    link("/job/other?next=" + path),
  ]) strict.throws(() => getListingJobs(markup, base), { code: "TALENTBREW_LISTING_IDENTITY" });
  const conflict = link(path, 'data-job-id="REQ-010"');
  const second = link(path + "4", 'data-job-id="REQ-010"');
  for (const markup of [explicit + conflict + second, second + conflict + explicit]) {
    strict.throws(() => getListingJobs(markup, base), error =>
      error.code === "TALENTBREW_LISTING_IDENTITY" && error.listingErrors.length === 2,
    "Report every conflicting URL in either order");
  }
  const listingJobs = getListingJobs(html, "https://careers.example.com/search-jobs");
  const jobPosting = parseJobPosting(html);
  const encoded = getListingJobs('<a href="/job/remote/*writer*/27600/123?x=1&amp;y=2" data-job-id="123"><h3>Writer &amp; Editor</h3></a>', "https://careers.example.com");
  assert(encoded[0].url === "https://careers.example.com/job/remote/*writer*/27600/123?x=1&y=2", "URL attributes must retain literal characters");
  assert(encoded[0].title === "Writer & Editor", "title entities must decode once");
  assert(listingJobs.length === 1, `expected one listing, got ${listingJobs.length}`);
  assert(listingJobs[0].id === "123", `expected listing ID 123, got ${listingJobs[0].id}`);
  assert(
    listingJobs[0].url === "https://careers.example.com/job/remote/technical-writer/27600/123",
    `unexpected listing URL: ${listingJobs[0].url}`
  );
  assert(jobPosting && jobPosting.title === "Technical Writer", "JobPosting JSON-LD was not parsed");

  const normalized = normalizeTalentBrewJob(
    {
      id: listingJobs[0].id,
      title: jobPosting.title,
      location: "Remote, United States",
      description: jobPosting.description,
      datePosted: jobPosting.datePosted,
      url: jobPosting.url,
    },
    {
      company: "Example Company",
      companyKey: "example-company",
      catalogSlug: "careers.example.com",
      boardUrl: "https://careers.example.com/search-jobs",
      fetchUrl: "https://careers.example.com/search-jobs",
      fetchedAt: "2026-08-21T12:00:00.000Z",
    },
    []
  );
  assert(normalized.ATS === "talentbrew", `unexpected ATS: ${normalized.ATS}`);
  assert(normalized.RawJobId === "123", `unexpected raw job ID: ${normalized.RawJobId}`);
  assert(normalized.Description === "Write documentation for customers.", "HTML description was not normalized");

  await testListingPages();
  await testListingCounts();
  console.log("TalentBrew parser and normalization fixture: PASS");
}

main().catch(error => {
  console.error(`TalentBrew parser and normalization fixture: FAIL: ${error.message}`);
  process.exitCode = 1;
});
