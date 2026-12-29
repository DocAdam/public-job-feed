const outbound = require("../lib/outbound-http");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { gunzipSync } = require("node:zlib");
const { fetchOneAtsRow } = require("./fetch-batch-jobs");
const { filterSupersededBoardRows } = require("./merge-batches");
const { updateBoardState } = require("../lib/board-state");
const { buildJobExportArtifacts } = require("../lib/job-export");
const { toHistoryEvent } = require("../lib/batch-history");
const { summarize } = require("./report-board-freshness");
const f5 = require("./fixtures/workday-requisition-identity.json");
const kaplan = require("./fixtures/workday-offset-totals.json");
const savedCard = fs.readFileSync(path.join(__dirname, "fixtures/employment-type/17-icims-selected-card.html"), "utf8");

const boards = {
  workday: { BestATS: "workday", WorkdaySlug: f5.common.CatalogSlug },
  icims: { BestATS: "icims", ICIMSSlug: "fixture", ICIMSURL: "https://careers-fixture.icims.com/jobs/search" },
};
const job = n => ({ title: "Technical Writer " + n, externalPath: "/job/Remote/Writer_R" + n, bulletFields: ["0"] });
const range = (start, count) => Array.from({ length: count }, (_, i) => job(start + i));
const wd = (total, jobPostings) => ({ total, jobPostings });
// Synthetic first and second pages for failures after a populated zero-total page.
const thirdPage = last => off => {
  if (off === 0) return wd(41, range(1, 20));
  if (off === 20) return wd(0, range(21, 20));
  return last();
};
const card = n => '<li class="iCIMS_JobCardItem"><a href="https://careers-fixture.icims.com/jobs/' + n + '/writer/job"><h3>Technical Writer</h3></a></li>';
const listing = (cards, page, pages) => '<html><body><ul>' + cards + '</ul>' +
  (page ? '<div class="iCIMS_Paging"><span>Page ' + page + ' of ' + pages + '</span></div>' : '') + '</body></html>';
const observedControls = Object.fromEntries(["first", "last", "single"].map(name =>
  [name, fs.readFileSync(path.join(__dirname, "fixtures/icims-pagination", name + ".html"), "utf8")]));
const observedPage = (cards, controls) => "<html><body>" + cards + controls + "</body></html>";
const noJobs = '<html><body><div class="iCIMS_InfoMsg">There are currently no job openings.</div></body></html>';
const http = status => new Response("upstream", { status, headers: { "Retry-After": "60" } });
const drop = () => { throw new TypeError("fetch failed"); };
const invalid = () => new Response("{", { headers: { "Content-Type": "application/json" } });
const f5jobs = f5.postings.map(row => ({ title: row.Title, externalPath: row.URL, bulletFields: ["0"] }));
// The HTML status and page labels below are explicit synthetic signals. The saved card and Workday bodies have separate provenance.
const cases = {
  workday: [
    ["single", () => wd(1, [job(1)]), "success", "declared_total", 1],
    ["empty", () => wd(0, []), "empty", "declared_total", 1],
    ["multiple", off => off ? wd(21, [job(21)]) : wd(21, range(1, 20)), "success", "declared_total", 2],
    ["short then complete", off => off ? wd(3, [job(3)]) : wd(3, range(1, 2)), "success", "declared_total", 2],
    ["total only on first page", off => off ? {jobs: [job(21)]} : wd(21, range(1, 20)), "success", "declared_total", 2],
    ["short then empty", off => off ? wd(3, []) : wd(3, range(1, 2)), "failed", "unexpected_empty_page", 2],
    ["first empty inconsistent", () => wd(2, []), "failed", "unexpected_empty_page", 1],
    ["missing total", () => ({ jobPostings: [job(1)] }), "failed", "missing_total", 1],
    ["null total", () => wd(null, []), "failed", "invalid_total", 1],
    ["changing total", off => off ? wd(21, [job(21)]) : wd(22, range(1, 20)), "failed", "total_changed", 2],
    ["first zero with postings", () => wd(0, [job(1)]), "failed", "total_exceeded", 1],
    ["later zero without postings", off => off ? wd(0, []) : wd(21, range(1, 20)), "failed", "total_changed", 2],
    ["later zero without first total", off => off ? wd(0, [job(21)]) : wd(undefined, range(1, 20)), "failed", "total_exceeded", 2],
    ["zero in alternative envelope", off => off ? {total: 0, jobs: [job(21)]} : wd(21, range(1, 20)), "failed", "total_changed", 2],
    ["string zero on later page", off => off ? wd("0", [job(21)]) : wd(21, range(1, 20)), "failed", "total_changed", 2],
    ["first total exceeds collection limit", off => off ? http(429) : wd(2048, range(1, 20)), "failed", "collection_limit", 1],
    ["first declared total is on page two and exceeds limit", off => wd(off ? 2001 : undefined, range(off + 1, 20)), "failed", "collection_limit", 2],
    ["later positive total cannot authorize zero", off => wd(off === 0 ? undefined : off === 20 ? 41 : 0,
      range(off + 1, off === 40 ? 1 : 20)), "failed", "total_changed", 3],
    ["zero repeats earlier page", off => wd(off ? 0 : 40, range(1, 20)), "failed", "page_overlap", 2],
    ["duplicate before offset zero", off => off ? wd(0, [job(2)]) : wd(3, [job(1), job(1)]), "failed", "duplicate_listing_key", 2],
    ["duplicate on offset zero", off => off ? wd(0, [job(2), job(2)]) : wd(3, [job(1)]), "failed", "duplicate_listing_key", 2],
    ["zero contradicts earlier end", off => off ? wd(0, [job(2)]) : {...wd(2, [job(1)]), hasMore: false}, "failed", "total_changed", 2],
    ["zero declares end too soon", off => off ? {...wd(0, [job(2)]), hasMore: false} : wd(3, [job(1)]), "failed", "continuation_conflict", 2],
    ["zero declares more at exact count", thirdPage(() => ({...wd(0, [job(41)]), moreDataAvailable: true})), "failed", "continuation_conflict", 3],
    ["zero with unidentified posting", thirdPage(() => wd(0, [{title: "Writer"}])), "failed", "unverified_page_identity", 3],
    ["zero overshoots first total", thirdPage(() => wd(0, range(41, 2))), "failed", "total_exceeded", 3],
    ["changed positive after zero", thirdPage(() => wd(42, [job(41)])), "failed", "total_changed", 3],
    ["missing last page after zero", thirdPage(drop), "failed", "transport_failure", 3],
    ["HTML after zero", thirdPage(() => new Response("<html>Unavailable</html>", {headers: {"content-type": "text/html"}})), "failed", "unexpected_content_type", 3],
    ["malformed JSON after zero", thirdPage(invalid), "failed", "parse_failure", 3],
    ["429 after zero", thirdPage(() => http(429)), "failed", "http_failure", 3],
    ["count exceeded", () => wd(1, range(1, 2)), "failed", "total_exceeded", 1],
    ["repeated page", () => wd(40, range(1, 20)), "failed", "page_overlap", 2],
    ["overlap with new jobs", off => wd(40, range(off ? 20 : 1, 20)), "failed", "page_overlap", 2],
    ["request limit", off => wd(2000, [job(off + 1)]), "failed", "collection_limit", 100],
    ["exact limit", off => wd(2000, range(off + 1, 20)), "success", "declared_total", 100],
    ["exact limit with later zero totals", off => wd(off ? 0 : 2000, range(off + 1, 20)), "success", "declared_total", 100],
    ["bad first envelope", () => ({}), "failed", "schema_validation_failure", 1],
    ["later malformed", off => off ? invalid() : wd(21, range(1, 20)), "failed", "parse_failure", 2],
    ["invalid member", () => wd(2, [job(1), {}]), "failed", "invalid_posting", 1],
    ["rate limited at end", off => off ? http(429) : wd(21, range(1, 20)), "failed", "http_failure", 2],
    ["lost intermediate", off => off ? drop() : wd(55, range(1, 20)), "failed", "transport_failure", 2],
    ["shared raw ID", () => wd(2, f5jobs), "success", "declared_total", 1],
    ["duplicate raw observations", () => wd(2, [job(1), job(1)]), "success", "declared_total", 1],
    ["separate F5 pages", off => wd(2, [f5jobs[off] || f5jobs[1]]), "success", "declared_total", 2],
    ["same requisition at another location", off => wd(2, [{...f5jobs[0], externalPath: f5jobs[0].externalPath.replace("Addlestone", off ? "Other" : "Addlestone")}]), "failed", "page_overlap", 2],
    ["missing final total evidence", off => ({jobs: off ? [] : range(1, 20)}), "failed", "missing_total", 2],
    ["cursor cannot be consumed", () => ({...wd(0, []), nextCursor: "unused"}), "failed", "unsupported_continuation", 1],
    ["total with more data", () => ({...wd(0, []), hasMore: true}), "failed", "continuation_conflict", 1],
    ["numeric string and alternative list", () => ({total: "1", jobs: [job(1)]}), "success", "declared_total", 1],
    ["nested list", () => ({total: 2, data: {jobPostings: [job(1), job(2)]}}), "success", "declared_total", 1],
    ["no reliable page identity", () => wd(2, [{title: "Writer", id: 0}]), "failed", "unverified_page_identity", 1],
    ["all members invalid", () => wd(1, [null]), "failed", "invalid_posting", 1],
    ["record reports errors", () => wd(1, [{title: "Writer", errors: ["unavailable"]}]), "failed", "invalid_posting", 1],
    ...["10", "11", "12"].map(id => ["saved search " + id, () => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/employment-type/" + id + "-workday-search.body"), "utf8")), "success", "declared_total", 1]),
    ["partial HTTP", () => new Response(JSON.stringify(wd(0, [])), {status: 206}), "failed", "partial_response", 1],
    ["overlarge page", () => wd(21, range(1, 21)), "failed", "page_size_exceeded", 1],
  ],
  icims: [
    ["captured pager and selected item", pr => observedPage(card(pr + 1), pr ? observedControls.last : observedControls.first), "success", "last_page", 2],
    ["captured single-page heading", () => observedPage(card(1), observedControls.single), "success", "last_page", 1],
    ["relative navigation", pr => observedPage(card(pr + 1), (pr ? observedControls.last : observedControls.first)
      .replaceAll("https://careers-fixture.icims.com/jobs/search", "")), "success", "last_page", 2],
    ["unrelated search host in pager", () => observedPage(card(1), observedControls.first.replaceAll("careers-fixture.", "other.")), "failed", "invalid_page_controls", 1],
    ["selected page contradicts request", () => observedPage(card(1), observedControls.last), "failed", "page_number_mismatch", 1],
    ["visible next on claimed final page", () => observedPage(card(1), observedControls.single +
      '<div class="iCIMS_Paging"><div class="iCIMS_PagingBatch"></div><a href="?pr=0">Next page of results</a></div>'), "failed", "unverified_end", 1],
    ["truncated pager", () => observedPage(card(1), observedControls.first.replace(/<\/div>\s*$/, "")), "failed", "invalid_page_controls", 1],
    ["unknown second page after recognized first", pr => pr ? "<html>Search</html>" : observedPage(card(1), observedControls.first), "failed", "unrecognized_page", 2],
    ["single", pr => pr ? noJobs : listing(savedCard, 1, 1), "success", "last_page", 1],
    ["empty", () => noJobs, "empty", "explicit_empty", 1],
    ["multiple", pr => pr < 2 ? listing(card(pr + 1), pr + 1, 2) : noJobs, "success", "last_page", 2],
    ["unrecognized first HTML", () => "<html>Welcome!</html>", "failed", "unrecognized_page", 1],
    ["unrecognized later HTML", pr => pr ? "<html>Welcome!</html>" : listing(card(1), 1, 2), "failed", "unrecognized_page", 2],
    ["unexpected intermediate empty", pr => pr ? noJobs : listing(card(1), 1, 3), "failed", "unexpected_empty_page", 2],
    ["card without end evidence", pr => pr ? noJobs : listing(card(1)), "failed", "unexpected_empty_page", 2],
    ["repeated page", () => listing(card(1)), "failed", "page_overlap", 2],
    ["overlap with new jobs", pr => listing(pr ? card(1) + card(2) : card(1), pr + 1, 2), "failed", "page_overlap", 2],
    ["nonadvancing page label", pr => listing(card(pr + 1), 1, 2), "failed", "page_number_mismatch", 2],
    ["changing page count", pr => listing(card(pr + 1), pr + 1, pr ? 3 : 2), "failed", "page_count_changed", 2],
    ["page limit", pr => listing(card(pr + 1), pr + 1, 21), "failed", "collection_limit", 20],
    ["exact limit", pr => listing(card(pr + 1), pr + 1, 20), "success", "last_page", 20],
    ["invalid card", () => listing(card(1) + '<li class="iCIMS_JobCardItem">missing link</li>', 1, 1), "failed", "invalid_card", 1],
    ["truncated card", () => listing(card(1) + '<li class="iCIMS_JobCardItem">', 1, 1), "failed", "invalid_card", 1],
    ["repeated within page", pr => pr ? noJobs : listing(card(1) + card(1), 1, 1), "success", "last_page", 1],
    ["malformed later card", pr => pr ? listing('<li class="iCIMS_JobCardItem">x</li>', 2, 2) : listing(card(1), 1, 2), "failed", "invalid_card", 2],
    ["last page rate limited", pr => pr ? http(429) : listing(card(1), 1, 2), "failed", "http_failure", 2],
    ["lost intermediate", pr => pr ? drop() : listing(card(1), 1, 3), "failed", "transport_failure", 2],
    ["page link contradicts last", () => listing(card(1), 1, 1).replace("</span>", '</span><a href="?pr=1">Next</a>'), "failed", "unverified_end", 1],
    ["HTTP-style link in HTML", () => listing(card(1), 1, 1).replace("</body>", '<link rel="next" href="?pr=1"></body>'), "failed", "unverified_end", 1],
    ["truncated document", () => listing(card(1), 1, 1).replace("</html>", ""), "failed", "unverified_end", 1],
    ["mismatched cards and empty notice", () => noJobs.replace("</body>", card(1) + "</body>"), "failed", "unexpected_empty_page", 1],
    ["end label inside card", pr => pr ? noJobs : listing(card(1).replace("</li>", '<div class="iCIMS_Paging">Page 1 of 1</div></li>')), "failed", "unexpected_empty_page", 2],
    ["script contains empty notice", () => "<html><script>" + noJobs + "</script></html>", "failed", "unrecognized_page", 1],
    ["unparsed job link", () => listing(card(1) + '<a href="/jobs/42/writer/job">Writer</a>', 1, 1), "failed", "invalid_card", 1],
    ["hidden empty template", () => '<html><div hidden><div>Other</div><div class="iCIMS_InfoMsg">No jobs found.</div></div></html>', "failed", "unrecognized_page", 1],
    ["search status empty", () => '<html><main><p role="status">No jobs found.</p></main></html>', "empty", "explicit_empty", 1],
    ["navigation label", pr => pr ? noJobs : listing(card(1), 1, 1).replace('class="iCIMS_Paging"', 'aria-label="Pagination"'), "success", "last_page", 1],
    ["redirected search", () => {
      const response = new Response(noJobs, { headers: { "content-type": "text/html" } });
      Object.defineProperties(response, { redirected: {value: true}, url: {value: "https://careers-other.icims.com/jobs/search"} });
      return response;
    }, "failed", "search_redirect", 1],
    ["empty text outside results", () => "<html><article>No jobs found.</article></html>", "failed", "unrecognized_page", 1],
    ["challenge", () => '<html><title>Access Denied</title>' + noJobs + '</html>', "failed", "access_challenge", 1],
    ["partial HTTP", () => new Response(noJobs, {status: 206}), "failed", "partial_response", 1],
  ],
};

async function collect(ats, fixture, board = boards[ats]) {
  const original = outbound.request;
  const requests = [];
  const declaredTotals = [];
  outbound.request = async (url, options) => {
    const number = ats === "workday" ? JSON.parse(options.body).offset : Number(new URL(url).searchParams.get("pr"));
    requests.push(number);
    const output = fixture(number);
    if (ats === "workday" && output && Object.hasOwn(output, "total")) declaredTotals.push(output.total);
    if (output instanceof Response) return output;
    return new Response(ats === "workday" ? JSON.stringify(output) : output, {
      headers: { "content-type": ats === "workday" ? "application/json" : "text/html" },
    });
  };
  try {
    const result = await fetchOneAtsRow({ ...board, CompanyKey: "fixture", PreferredCompanyName: "Fixture" }, ats, []);
    return {result, requests, declaredTotals};
  } finally { outbound.request = original; }
}

async function exercise(ats, test) {
  const [name, fixture] = test;
  const previous = await collect(ats, ats === "workday" ? () => wd(1, [job(9999)]) : pr => pr ? noJobs : listing(card(9999), 1, 1));
  const date = "2025-01-01T00:00:00.000Z";
  const prior = previous.result.jobRows.map(row => ({ ...row, SourceBatch: "original", FetchedAt: date }));
  assert.equal(prior.length, 1);
  const priorLog = { ...previous.result.fetchLogRow, FetchedAt: date, SourceBatch: "original" };
  const { result, requests, declaredTotals } = await collect(ats, fixture);
  const log = { ...result.fetchLogRow, SourceBatch: "retry" };
  const rows = result.jobRows.map(row => ({ ...row, SourceBatch: "retry" }));
  const state = {Boards: [{BoardKey: ats + "|" + log.CatalogSlug.toLowerCase(), ATS: ats, Active: true, FetchEligible: true}]};
  updateBoardState(state, [priorLog], prior);
  updateBoardState(state, [log], rows);
  const merged = filterSupersededBoardRows([...prior, ...rows], [priorLog, log]).rows;
  return {name, prior, log, state, rows, requests, declaredTotals, merged, evidence: result.ingestionEvidence || []};
}

async function checkKaplanPages() {
  // The fixture retains the offsets, totals and every posting path from the capture.
  const {result, requests, declaredTotals} = await collect("workday", offset => {
    const {total, externalPaths} = kaplan.pages.find(page => page.offset === offset);
    return wd(total, externalPaths.map(externalPath => ({externalPath})));
  }, {BestATS: "workday", WorkdaySlug: kaplan.catalogSlug});
  const log = result.fetchLogRow;
  assert.equal(log.FetchURL, kaplan.sourceUrl);
  assert.deepEqual(requests, [0, 20, 40]);
  assert.deepEqual(declaredTotals, [41, 0, 0]);
  assert.equal(log.Status, "success");
  assert.equal(log.Pagination.expected_records, 41);
  assert.equal(log.Pagination.distinct_listing_keys, 41);
  const urls = kaplan.pages.flatMap(page => page.externalPaths.map(path => log.BoardURL + path));
  assert.deepEqual(result.jobRows.map(row => row.URL), urls);
  assert.deepEqual(result.ingestionEvidence.map(row => row.ListingURL), urls);
  assert.ok(result.jobRows.every(row => row.FetchedAt === log.FetchedAt));
  assert.ok(result.ingestionEvidence.every(row => row.ObservedAt === log.FetchedAt));
}

async function checkBatchRecovery() {
  const { withBatchFixture } = require("./test-provider-response-integrity");
  const queue = Object.values(boards).map(board => ({...board, CompanyKey: "fixture", PreferredCompanyName: "Fixture", CrawlPriority: "HIGH", CrawlReady: true}));
  function respond(url, options) {
    const isJson = options.method === "POST";
    const offset = isJson ? JSON.parse(options.body).offset : new URL(url).searchParams.get("pr");
    const page = JSON.parse(process.env.FIXTURE_BODY)[offset];
    if (page === undefined) throw new Error("Unexpected fixture request");
    return new Response(isJson ? JSON.stringify(page) : page, { headers: { "content-type": isJson ? "application/json" : "text/html" } });
  }
  await withBatchFixture(queue, respond, async ({temp, batch, merge, read}) => {
    const initial = {workday: {0: wd(2, f5jobs)}, icims: {0: listing(savedCard, 1, 1)}};
    const partial = {workday: {0: wd(2, [job(12)]), 1: wd(0, [])}, icims: {0: listing(card(12), 1, 2), 1: "<html>Unexpected</html>"}};
    const complete = {workday: {0: wd(2, [job(15)]), 1: wd(0, [job(16)])}, icims: {0: observedPage(card(15), observedControls.first), 1: observedPage(card(16), observedControls.last)}};
    const empty = {workday: {0: wd(0, [])}, icims: {0: noJobs}};
    const evidence = {}, failed = {};
    for (const ats of Object.keys(boards)) {
      assert.equal(await batch(ats, ats, false, initial[ats]), ats);
      evidence[ats] = await read("data/jobs/batches", ats, "ingestion-evidence-v1.json");
      assert.equal(evidence[ats].length, ats === "workday" ? 2 : 1);
    }
    const prior = await merge();
    assert.equal(prior.length, 3);
    const state = async () => (await read("data/jobs/index/board-latest-fetch.json")).Boards;
    const originalState = await state();
    for (const ats of Object.keys(boards)) {
      failed[ats] = await batch(ats, ats, false, partial[ats]);
      assert.notEqual(failed[ats], ats);
      const calls = fs.readFileSync(path.join(temp, "requests"), "utf8");
      await batch(ats, failed[ats], true, empty[ats]);
      assert.equal(fs.readFileSync(path.join(temp, "requests"), "utf8"), calls);
      const [log] = await read("data/jobs/batches", failed[ats], "jobs-batch-fetch-log.json");
      assert.deepEqual([log.Status, log.JobCount, log.Diagnostic.pagination.pages_attempted], ["failed", 0, 2]);
      assert.deepEqual(await read("data/jobs/batches", failed[ats], "ingestion-evidence-v1.json"), []);
      assert.deepEqual(await read("data/jobs/batches", ats, "ingestion-evidence-v1.json"), evidence[ats]);
    }
    assert.deepEqual(await merge(), prior);
    assert.deepEqual(await state(), originalState);
    const index = await read("data/jobs/index/batch-index.json");
    for (const name of Object.values(failed)) {
      const row = index.find(item => item.BatchName === name);
      assert.deepEqual([row.BoardsFailed, row.BoardsPartial, row.BoardsEmpty, row.BoardsSucceeded], [1, 1, 0, 0]);
    }
    function savedEvents() {
      const dir = path.join(temp, "data/jobs/index/history/fetch-events");
      return fs.readdirSync(dir).filter(file => file.endsWith(".jsonl.gz")).sort().flatMap(file =>
        gunzipSync(fs.readFileSync(path.join(dir, file))).toString("utf8").trim().split("\n").map(line => JSON.parse(line)));
    }
    const events = savedEvents();
    assert.equal(events.length, 4);
    for (const event of events) {
      const complete = event.Status === "success";
      const coverage = complete ? event.Pagination : event.Diagnostic.pagination;
      assert.equal(coverage.complete, complete);
      assert.equal(coverage.pages_attempted, complete ? 1 : 2);
    }
    assert.deepEqual(await merge(), prior, "Repeated indexing and merge preserve membership");
    assert.deepEqual(savedEvents(), events, "Reindexing preserves the same four events and their evidence");
    for (const ats of Object.keys(boards)) await batch(ats, ats, false, complete[ats]);
    const recovered = await merge();
    assert.equal(recovered.length, 4);
    assert.ok(recovered.every(row => !prior.some(old => old.URL === row.URL)));
    assert.ok((await state()).every(row => row.Status === "success" && row.SourceBatch !== row.ATS));
    for (const ats of Object.keys(boards)) await batch(ats, ats, false, empty[ats]);
    assert.deepEqual(await merge(), []);
    assert.ok((await state()).every(row => row.Status === "empty"));
  });
}

async function main() {
  for (const [ats, tests] of Object.entries(cases)) {
    for (const test of tests) {
      const [name, , status, reason, attempts] = test;
      const {prior, log, state, rows, requests, merged, evidence} = await exercise(ats, test);
      const context = ats + " " + name;
      assert.equal(log.Status, status, context);
      const pagination = log.Pagination || log.Diagnostic?.pagination;
      assert.equal(pagination.stop_reason, reason, context);
      assert.equal(pagination.complete, status !== "failed", context);
      assert.equal(pagination.pages_attempted, attempts, context);
      assert.equal(requests.length, attempts, context);
      assert.ok(requests.every((n, i) => i ? n > requests[i-1] : n === 0), context);
      if (status === "failed") {
        assert.deepEqual(merged, prior, context);
        assert.equal(state.Boards[0].LastSuccessAt, prior[0].FetchedAt, context);
        assert.equal(rows.length, 0, context);
        assert.equal(evidence.length, 0, context);
        assert.equal(summarize(ats, state.Boards, Date.parse(log.FetchedAt)).SuccessfulSnapshots7Days, 0, context);
        assert.equal(log.Diagnostic.pagination.complete, false, context);
        assert.equal(toHistoryEvent(log).Diagnostic.pagination.stop_reason, reason, context);
      } else {
        assert.deepEqual(merged, rows, context);
        assert.equal(state.Boards[0].LastSuccessAt, log.FetchedAt, context);
        assert.equal(toHistoryEvent(log).Pagination.stop_reason, reason, context);
        assert.equal(evidence.length, rows.length, context);
      }
      const {summary} = buildJobExportArtifacts([], [log], [], log.FetchedAt);
      assert.equal(summary.BoardsFailed, Number(status === "failed"), context);
      assert.equal(summary.BoardsEmpty, Number(status === "empty"), context);
      assert.equal(summary.BoardsSucceeded, Number(status === "success"), context);
      assert.equal(summary.BoardsPartial, Number(status === "failed" &&
        (pagination.pages_attempted > 1 || log.ErrorClass === "INCOMPLETE_COLLECTION")), context);
      if (name.includes("rate limited") || name === "429 after zero") {
        assert.equal(log.ErrorClass, "RATE_LIMITED");
        assert.equal(log.Diagnostic.retry_after, "60");
        assert.equal(pagination.pages_received, attempts - 1);
      }
      if (name === "all members invalid") assert.deepEqual([log.ErrorClass, summary.BoardsPartial], ["SCHEMA_VALIDATION_FAILURE", 0]);
      if (["invalid member", "lost intermediate", "invalid card"].includes(name)) assert.equal(summary.BoardsPartial, 1, context);
      if (name === "short then empty") assert.deepEqual([pagination.expected_records, pagination.retrieved_records, requests], [3, 2, [0, 2]]);
      if (name === "overlap with new jobs") {
        assert.deepEqual(ats === "workday" ? [pagination.retrieved_records, pagination.distinct_listing_keys] :
          [pagination.retrieved_records, pagination.distinct_postings], ats === "workday" ? [40, 39] : [3, 2]);
      }
      if (name === "multiple") assert.equal(rows.length, ats === "workday" ? 21 : 2);
      if (name === "shared raw ID" || name === "separate F5 pages") {
        assert.deepEqual(rows.map(row => [row.RawJobId, row.URL]), f5.postings.map(row => ["0", row.URL]));
        assert.equal(new Set(evidence.map(row => row.ListingURL)).size, 2);
        assert.equal(pagination.distinct_listing_keys, 2);
      }
      if (name === "repeated within page") assert.deepEqual([pagination.retrieved_records, rows.length], [2, 1]);
      if (name === "duplicate raw observations") assert.deepEqual([pagination.expected_records, pagination.retrieved_records, rows.length], [2, 2, 2]);
    }
    console.log(ats, tests.length, "pagination-to-merge cases passed");
  }
  await checkKaplanPages();
  await checkBatchRecovery();
  console.log("Both persisted boards retained all three original rows and evidence, recovered four new postings and then cleared on confirmed empties.");
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
module.exports = { cases, exercise, main };
