const outbound = require("../lib/outbound-http");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const execFile = require("node:util").promisify(require("node:child_process").execFile);
const { fetchOneAtsRow } = require("./fetch-batch-jobs");
const { filterSupersededBoardRows } = require("./merge-batches");
const { updateBoardState } = require("../lib/board-state");
const { failureBreakdown, summarize } = require("./report-board-freshness");
const { buildJobExportArtifacts } = require("../lib/job-export");
const { classifyResponse } = require("../lib/board-probe");
const { validateJobResponse } = require("../lib/failure-diagnostics");
const { fromRoot } = require("../lib/files");

const providers = { ashby: "AshbySlug", greenhouse: "GreenhouseSlug", lever: "LeverSlug" };
const acceptedAt = new Date(Date.now() - 14 * 86400000).toISOString();
const priorUrl = "https://example.test/accepted";
const record = { id: "accepted", title: "Writer", text: "Writer", jobUrl: priorUrl, absolute_url: priorUrl, hostedUrl: priorUrl };
const envelope = (ats, jobs) => ats === "lever" ? jobs : { jobs };
const board = (ats) => ({
  [providers[ats]]: "fixture", CompanyKey: "fixture", PreferredCompanyName: "Fixture",
  BestATS: ats, CrawlPriority: "HIGH", CrawlReady: true,
});

async function collect(ats, response) {
  const previous = outbound.request;
  outbound.request = response;
  try { return await fetchOneAtsRow(board(ats), ats, []); }
  finally { outbound.request = previous; }
}

async function checkProvider(ats) {
  const body = (data, status = 200, headers = {}) => () =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
  const accepted = await collect(ats, body(envelope(ats, [record])));
  const old = { ...accepted.jobRows[0], SourceBatch: "prior", FetchedAt: acceptedAt };
  const priorLog = { ...accepted.fetchLogRow, SourceBatch: "prior", FetchedAt: acceptedAt };
  assert.equal(priorLog.Status, "success");
  assert.equal(old.URL, priorUrl);
  const empty = envelope(ats, []);
  const invalid = "SCHEMA_VALIDATION_FAILURE", rejected = "APPLICATION_REJECTION", partial = "INCOMPLETE_COLLECTION";
  const cases = [
    ["sparse posting", body(envelope(ats, [{ id: 0 }])), "success"],
    ["title without ID", body(envelope(ats, [ats === "lever" ? { text: "Writer" } : { title: "Writer" }])), "success"],
    ["valid empty", body(empty), "empty"],
    ["missing list", body({ message: "fixture" }), invalid],
    ["wrong root", body(ats === "lever" ? { jobs: [] } : []), invalid],
    ["wrong type", body({ jobs: {} }), invalid],
    ["null field", body({ jobs: null }), invalid],
    ["null response", body(null), invalid],
    ["API rejection", body({ jobs: [], success: false }), rejected],
    ["error object", body({ jobs: [], error: { message: "rejected" } }), rejected],
    ["error list", body({ jobs: [], errors: ["rejected"] }), rejected],
    ["malformed JSON", () => new Response("{", { headers: { "content-type": "application/json" } }), "RESPONSE_PARSE_ERROR"],
    ["HTML", () => new Response("<html>Error</html>", { headers: { "content-type": "text/html" } }), "UNEXPECTED_HTML_RESPONSE"],
    ["pending HTTP", body(empty, 202), partial],
    ["partial HTTP", body(empty, 206), partial],
    ["continuation link", body(empty, 200, { Link: '<https://example.test/page2>; rel="other next"' }), partial],
    ["partial range", body(empty, 200, { "Content-Range": "bytes 0-9/20" }), partial],
    ["complete range", body(empty, 200, { "Content-Range": "bytes 0-9/10" }), "empty"],
    ["previous link", body(empty, 200, { Link: '<https://example.test/next>; rel="prev"' }), "empty"],
    ["quoted link title", body(empty, 200, { Link: '<https://example.test/>; title="example; rel=next"; rel="prev"' }), "empty"],
    ["invalid member", body(envelope(ats, [null])), invalid],
    ["empty record", body(envelope(ats, [{}])), invalid],
    ["mixed members", body(envelope(ats, [record, 1])), partial],
    ["provider error in list", body(envelope(ats, [record, { success: false, id: 12 }])), partial],
    ["rate limit", body({}, 429, { "Retry-After": "60" }), "RATE_LIMITED"],
    ["server error", body({}, 503), "UPSTREAM_SERVER_ERROR"],
    ["transport loss", () => { throw new Error("fetch failed"); }, "NETWORK_ERROR"],
  ];
  if (ats !== "lever") cases.push(
    ["explicit partial", body({ jobs: [], partial: true }), partial],
    ["more data available", body({ jobs: [], moreDataAvailable: true }), partial],
    ["more pages", body({ jobs: [record], hasMore: true }), partial],
    ["next cursor", body({ jobs: [record], nextCursor: "page-2" }), partial],
    ["empty errors", body({ jobs: [], errors: [], error: null }), "empty"]
  );
  if (ats === "greenhouse") cases.push(
    ["declared empty", body({ jobs: [], meta: { total: 0 } }), "empty"],
    ["declared full", body({ jobs: [record], meta: { total: 1 } }), "success"],
    ["numeric total string", body({ jobs: [record], meta: { total: "1" } }), "success"],
    ["declared more", body({ jobs: [], meta: { total: 1 } }), partial],
    ["invalid total", body({ jobs: [], meta: { total: null } }), invalid]
  );
  for (const [name, response, expected] of cases) {
    const result = await collect(ats, response);
    const log = { ...result.fetchLogRow, SourceBatch: "candidate" };
    const live = ["success", "empty"].includes(expected);
    const context = ats + " " + name;
    const state = { Boards: [{ ATS: ats, BoardKey: ats + "|fixture", Active: true, FetchEligible: true, LastSuccessAt: acceptedAt }] };
    updateBoardState(state, [log], result.jobRows);
    const current = result.jobRows.map(row => ({ ...row, SourceBatch: "candidate" }));
    const merged = filterSupersededBoardRows([old, ...current], [priorLog, log]);
    assert.equal(log.Status, live ? expected : "failed", context);
    assert.deepEqual(merged.rows, live ? current : [old], context);
    assert.equal(log.JobCount, expected === "success" ? 1 : 0, context);
    assert.equal(state.Boards[0].LastAttemptAt, log.FetchedAt, context);
    assert.equal(state.Boards[0].LastSuccessAt, live ? log.FetchedAt : acceptedAt, context);
    if (!live) {
      assert.equal(log.ErrorClass, expected, context);
      assert.equal(result.jobRows.length, 0, context);
      assert.equal(log.Diagnostic.error_class, state.Boards[0].LastDiagnostic.error_class, context);
      assert.equal(state.Boards[0].CoverageStatus, "FETCH_FAILED", context);
      if (expected === "RATE_LIMITED") assert.equal(log.Diagnostic.retry_after, "60");
      if (name === "mixed members") assert.deepEqual([log.Diagnostic.received_postings, log.Diagnostic.invalid_postings], [2, 1]);
      const now = Date.parse(log.FetchedAt);
      assert.equal(failureBreakdown(state.Boards, now)[0].LastSuccessOlder7Days, 1, context);
      assert.equal(summarize(ats, state.Boards, now).SuccessfulSnapshots7Days, 0, context);
      updateBoardState(state, [log], []);
      assert.equal(state.Boards[0].ConsecutiveFailures, 2, context);
      assert.equal(state.Boards[0].LastSuccessAt, acceptedAt, context);
      const recovered = { ...accepted.fetchLogRow, FetchedAt: new Date(now + 1000).toISOString() };
      updateBoardState(state, [recovered], accepted.jobRows);
      assert.equal(state.Boards[0].ConsecutiveFailures, 0, context);
      assert.equal(state.Boards[0].LastSuccessAt, recovered.FetchedAt, context);
    }
    const { summary } = buildJobExportArtifacts(current, [log], [], log.FetchedAt);
    assert.deepEqual([summary.BoardsSucceeded, summary.BoardsEmpty, summary.BoardsFailed, summary.BoardsPartial],
      [Number(expected === "success"), Number(expected === "empty"), Number(!live), Number(expected === partial)], context);
  }
  assert.equal(classifyResponse(ats, { http_status: 200 }, JSON.stringify(ats === "lever" ? { jobs: [] } : [])).specific_class, invalid);
  return cases.length;
}

// Run the public CLI in a disposable project. Check persisted results, including the
// index used by merge, between attempts. The fixture transport never opens a socket.
async function withBatchFixture(queue, transport, check) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "pjf-response-"));
  try {
    await fs.cp(fromRoot("src"), path.join(temp, "src"), { recursive: true });
    await fs.symlink(fromRoot("node_modules"), path.join(temp, "node_modules"));
    await fs.copyFile(fromRoot("package.json"), path.join(temp, "package.json"));
    await fs.mkdir(path.join(temp, "data/config"), { recursive: true });
    for (const f of require("../lib/work-arrangement").referenceFiles) await fs.copyFile(fromRoot(f), path.join(temp, f));
    await fs.writeFile(path.join(temp, "data/config/job-titles.md"), "# IC Roles\n- Technical Writer\n");
    await fs.mkdir(path.join(temp, "data/catalogs/crawl"), { recursive: true });
    await fs.writeFile(path.join(temp, "data/catalogs/crawl/crawl-queue.json"), JSON.stringify(queue));
    const guard = path.join(temp, "transport.cjs");
    await fs.writeFile(guard, "const respond = " + transport.toString() +
      ';require("./src/lib/outbound-http").request = async (...args) => { require("node:fs").appendFileSync("requests", "1"); return respond(...args); };');
    const run = async (script, args = [], payload) => (await execFile(process.execPath, ["-r", guard, "src/scripts/" + script, ...args],
      { cwd: temp, env: { ...process.env, FIXTURE_BODY: JSON.stringify(payload) || "" } })).stdout;
    const read = async (...parts) => JSON.parse(await fs.readFile(path.join(temp, ...parts), "utf8"));
    const batch = async (ats, name, resume, payload) => {
      const output = await run("fetch-batch-jobs.js", ["--ats", ats, "--batch-name", name, "--resume", String(resume), "--delay-ms", "0"], payload);
      return path.basename(output.trim().split("\n").at(-1));
    };
    let replayNumber = 0;
    const merge = async () => {
      await run("index-batches.js");
      const dir = path.join(temp, "..", path.basename(temp) + "-candidates");
      await fs.mkdir(dir, { recursive: true });
      try {
        const output = path.join(dir, String(++replayNumber));
        await run("merge-batches.js", ["--ats", "all", "--index", "data/jobs/index/batch-index.json",
          "--batches-root", "data/jobs/batches", "--as-of", "2026-12-01T00:00:00.000Z", "--output-dir", output]);
        return JSON.parse(await fs.readFile(path.join(output, "public-job-feed-merged.json")));
      } finally { await fs.rm(dir, { recursive: true, force: true }); }
    };
    await check({ temp, batch, merge, read });
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}

async function checkBatchRecovery() {
  function respond() { return new Response(process.env.FIXTURE_BODY, { headers: { "content-type": "application/json" } }); }
  await withBatchFixture(Object.keys(providers).map(board), respond, async ({ temp, batch, merge, read }) => {
    const evidence = {}, failures = {};
    for (const ats of Object.keys(providers)) {
      assert.equal(await batch(ats, ats, false, envelope(ats, [record])), ats);
      evidence[ats] = await read("data/jobs/batches", ats, "ingestion-evidence-v1.json");
    }
    const prior = await merge();
    assert.equal(prior.length, 3);
    for (const ats of Object.keys(providers)) {
      failures[ats] = await batch(ats, ats, false, { message: "invalid" });
      const partial = await batch(ats, ats, false, envelope(ats, [record, null]));
      assert.notEqual(partial, failures[ats]);
      const [log] = await read("data/jobs/batches", partial, "jobs-batch-fetch-log.json");
      assert.deepEqual([log.Status, log.ErrorClass], ["failed", "INCOMPLETE_COLLECTION"]);
      assert.deepEqual(await read("data/jobs/batches", partial, "public-job-feed-batch.json"), []);
      assert.deepEqual(await read("data/jobs/batches", ats, "ingestion-evidence-v1.json"), evidence[ats]);
      const calls = await fs.readFile(path.join(temp, "requests"), "utf8");
      await batch(ats, failures[ats], true, envelope(ats, []));
      assert.equal(await fs.readFile(path.join(temp, "requests"), "utf8"), calls, "Resume must skip the saved failed attempt");
    }
    assert.deepEqual(await merge(), prior, "Failure must preserve complete accepted rows, times, keys and source batches");
    const index = await read("data/jobs/index/batch-index.json");
    assert.equal(index.reduce((sum, row) => sum + row.BoardsPartial, 0), 3);
    assert.equal(index.reduce((sum, row) => sum + row.BoardsFailed, 0), 6);
    assert.equal(index.reduce((sum, row) => sum + row.BoardsEmpty, 0), 0);
    for (const ats of Object.keys(providers)) await batch(ats, ats, false, envelope(ats, [{ ...record, id: "recovered" }]));
    const recovered = await merge();
    assert.equal(recovered.length, 3);
    assert.ok(recovered.every(row => row.RawJobId === "recovered"));
    for (const ats of Object.keys(providers)) await batch(ats, ats, false, envelope(ats, []));
    assert.deepEqual(await merge(), [], "A complete empty response supersedes the last accepted rows");
  });
}

async function main() {
  for (const ats of Object.keys(providers)) console.log(ats, await checkProvider(ats), "response-to-merge cases passed");
  for (const [keys, variants] of [
    [["jobPostings", "jobs", "data.jobPostings"], [[], { jobPostings: [] }, { jobs: [] }, { data: { jobPostings: [] } }]],
    [["result", "jobs", "jobOpenings", "openings"], [[], { result: [] }, { jobs: [] }, { jobOpenings: [] }, { openings: [] }]],
  ]) {
    for (const data of variants) assert.deepEqual(validateJobResponse({ data, status: 200 }, keys), []);
  }
  await checkBatchRecovery();
  console.log("All three boards retained accepted rows after two failed attempts, recovered on success, and cleared on a valid empty response.");
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { withBatchFixture };
