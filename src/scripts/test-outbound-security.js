const test = require("node:test");
const assert = require("node:assert/strict");
const tls = require("node:tls");
const http = require("node:http");
const dns = require("node:dns");
const { Readable, PassThrough, duplexPair } = require("node:stream");
const { gzipSync } = require("node:zlib");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const outbound = require("../lib/outbound-http");
const { checkJobUrl } = require("../lib/job-url-health");
const { shouldKeepReviewRow } = require("./check-gsheet-url-health");
const { fetchOneAtsRow } = require("./fetch-batch-jobs");
const { filterSupersededBoardRows } = require("./merge-batches");
const { updateBoardState } = require("../lib/board-state");
const { refreshCatalogSources } = require("../lib/catalog-refresh");
const { loadCuratedSubmissionRows } = require("../lib/curated-submissions");
const { fetchTalentBrewBoard } = require("../lib/ats/talentbrew");

const employer = "https://jobs.example.com/role";
const publicIP = "93.184.216.34"; // Synthetic DNS answers only.
const publicV6 = "2606:4700::1111";
function response(status, bytes = "", headers = {}) {
  return Object.assign(Readable.from([Buffer.from(bytes)]), { statusCode: status, headers });
}
function fixture(reply, lookup = () => [publicIP]) {
  const calls = [], lookups = [];
  const request = outbound.createClient({
    resolve: async (host, signal) => { lookups.push(host); return lookup(host, signal); },
    open: async (url, address, options) => {
      calls.push({ url: url.href, address, ...options, headers: { ...options.headers } });
      return reply(calls.length, url, options);
    },
  });
  return { calls, lookups, request };
}

test("reject prohibited syntax, names, normalized literals and special-use ranges before DNS or transport", async () => {
  const f = fixture(() => assert.fail("unexpected connection"));
  const urls = ["bad", "ftp://jobs.example.com/a", "https://u:password@jobs.example.com/",
    "https://jobs.example.com:8443", "https://localhost", "https://host.local.", "https://intranet",
    "http://jobs.example.com", ...[
      "0x7f000001", "127.1", "0177.0.0.1", "2130706433", "0.0.0.0", "10.1.2.3", "100.64.0.1",
      "169.254.1.1", "172.31.1.1", "192.168.1.1", "168.63.129.16", "192.0.0.1", "192.0.2.1",
      "192.31.196.1", "192.52.193.1", "192.88.99.1", "192.175.48.1", "198.18.0.1", "198.51.100.1",
      "203.0.113.1", "224.1.2.3", "255.255.255.255", "[::]", "[::1]", "[::ffff:192.168.0.1]",
      "[::ffff:5db8:d822]", "[fe80::1]", "[fc00::1]", "[ff02::1]", "[64:ff9b::1]", "[2001::1]",
      "[2001:db8::1]", "[2002::1]", "[3fff::1]", "[2620:4f:8000::1]",
    ].map(host => "https://" + host)];
  for (const url of urls) await assert.rejects(f.request(url), { category: "destination_policy" });
  assert.deepEqual([f.lookups.length, f.calls.length], [0, 0]);
});

test("reject mixed, missing, malformed and failed DNS answers before transport", async () => {
  for (const answers of [[publicIP, "::1"], [publicV6, "bad"], ["10.0.0.1"], []]) {
    const f = fixture(() => assert.fail(), () => answers);
    await assert.rejects(f.request(employer), { category: answers.length ? "destination_policy" : "resolution_failure" });
    assert.equal(f.calls.length, 0);
  }
  const failed = fixture(() => assert.fail(), () => { throw Error("private resolver details"); });
  await assert.rejects(failed.request(employer), { category: "resolution_failure", message: "DNS resolution failed" });
});

test("native HTTPS agent dials approved IP only and authenticates DNS names and IP literals", async t => {
  const options = [];
  t.mock.method(tls, "connect", input => { options.push(input); throw Error("end at TLS socket boundary"); });
  t.mock.method(dns, "lookup", () => assert.fail("second resolution"));
  const prior = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://proxy.invalid:8080";
  let count = 0;
  try {
    const request = outbound.createClient({ resolve: async () => ++count === 1 ? [publicIP, publicV6] : ["127.0.0.1"] });
    await assert.rejects(request(employer), { category: "transport_failure" });
    await assert.rejects(request(employer), { category: "destination_policy" });
    await assert.rejects(request("https://[" + publicV6 + "]/"), { category: "transport_failure" });
    assert.equal(options.length, 2);
    assert.equal(options[0].host, publicIP);
    assert.equal(options[1].host, publicV6);
    for (const input of options) {
      assert.equal(input.port, 443);
      assert.equal(input.rejectUnauthorized, true);
      assert.equal(input.keepAlive, false);
      assert.deepEqual(input.proxyEnv, {});
    }
    assert.equal(options[0].servername, "jobs.example.com");
    assert.equal(options[1].servername, "");
    const cert = { subjectaltname: "DNS:jobs.example.com" };
    assert.equal(options[0].checkServerIdentity(publicIP, cert), undefined);
    assert.ok(options[0].checkServerIdentity(publicIP, { subjectaltname: "DNS:other.example.com" }));
    assert.ok(options[1].checkServerIdentity(publicV6, cert));
    assert.equal(dns.lookup.mock.callCount(), 0);
  } finally {
    if (prior === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prior;
  }
});

test("native HTTP sends the original Host and path over a fresh address-bound connection", async t => {
  const dials = [], requests = [];
  t.mock.method(http.Agent.prototype, "createConnection", function (input) {
    dials.push({ host: input.host, port: input.port, agent: this });
    const [client, peer] = duplexPair();
    peer.once("data", bytes => {
      requests.push(bytes.toString());
      peer.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    });
    return client;
  });
  const request = outbound.createClient({ resolve: async () => [publicIP, publicV6] });
  for (let i = 0; i < 2; i++) {
    const res = await request("http://jobs.example.com/role?id=1", { allowHttp: true });
    assert.equal(await res.text(), "ok");
  }
  assert.notEqual(dials[0].agent, dials[1].agent);
  for (const dial of dials) assert.deepEqual([dial.host, dial.port], [publicIP, 80]);
  for (const text of requests) {
    assert.match(text, /^GET \/role\?id=1 HTTP\/1.1/);
    assert.match(text, /\r\nhost: jobs\.example\.com\r\n/i);
  }
});

test("validate each public redirect and strip credentials, validators and rewritten body headers", async () => {
  const f = fixture(n => n === 1 ? response(303, "", { location: "https://jobs.ashbyhq.com/role?token=SECRET" })
    : n === 2 ? response(302, "", { location: "/new" }) : response(200, "ok"));
  const res = await f.request(employer, { method: "POST", body: "{}", headers: {
    authorization: "SECRET", cookie: "SECRET", "proxy-authorization": "SECRET", host: "wrong",
    "if-none-match": "etag", "content-type": "application/json",
  } });
  assert.equal(res.redirectChain.length, 2);
  assert.equal(JSON.stringify(res.redirectChain).includes("SECRET"), false);
  assert.deepEqual(f.lookups, ["jobs.example.com", "jobs.ashbyhq.com", "jobs.ashbyhq.com"]);
  assert.deepEqual(f.calls.map(c => c.method), ["POST", "GET", "GET"]);
  assert.equal(f.calls[0].headers["if-none-match"], "etag");
  for (const c of f.calls) assert.ok(!c.headers.authorization && !c.headers.cookie && !c.headers.host && !c.headers["proxy-authorization"]);
  assert.deepEqual(f.calls[1].headers, {});
  assert.equal(f.calls[1].body, undefined);
  assert.equal(res.url, "https://jobs.ashbyhq.com/new");
});

test("deny prohibited or unverified redirect hops, insecure downgrade, forwarded POST, loops and exhaustion", async () => {
  for (const [location, config, category] of [
    ["https://[::1]/", {}, "destination_policy"], ["https://secret:SECRET@jobs.example.com", {}, "destination_policy"],
    ["http://jobs.example.com/", {allowHttp:true}, "destination_policy"], ["https://other.example.com/", {allowedHost:"jobs.example.com"}, "destination_policy"],
    ["https://other.example.com/", {method:"POST",body:"payload"}, "destination_policy"],
    [employer + "#fragment", {}, "redirect_failure"], ["/next", {maxRedirects:0}, "redirect_failure"],
    ["", {}, "redirect_failure"], ["https://[", {}, "redirect_failure"],
  ]) {
    const f = fixture(() => response(307, "", { location }));
    await assert.rejects(f.request(employer, config), { category });
    assert.equal(f.calls.length, 1);
  }
  const mixed = fixture(() => response(302, "", {location:"https://other.example.com/"}), host =>
    host === "jobs.example.com" ? [publicIP] : [publicV6, "::1"]);
  await assert.rejects(mixed.request(employer), {category:"destination_policy",redirectCount:1});
  assert.equal(mixed.calls.length, 1);
});

test("bound wire and decoded bytes, cancel samples, and reject incomplete compressed content", async () => {
  const zipped = gzipSync(Buffer.alloc(2048, 65));
  for (const [body, headers] of [[Buffer.alloc(129), {}], [zipped, {"content-encoding":"gzip"}]]) {
    const f = fixture(() => response(200, body, headers));
    await assert.rejects(f.request(employer, {maxBytes:128}), {category:"body_limit"});
  }
  let stream;
  const sample = fixture(() => (stream = response(200, zipped, {"content-encoding":"gzip"})));
  const res = await sample.request(employer, {maxBytes:1024, prefixBytes:64});
  assert.equal((await res.text()).length, 64);
  assert.deepEqual([res.bytesRead, res.wireBytes, res.complete, stream.destroyed], [64,zipped.length,false,true]);
  const exact = await fixture(() => response(200, "1234")).request(employer, {maxBytes:4});
  assert.equal(exact.complete, true);
  await assert.rejects(fixture(() => response(200, zipped.subarray(0, 10), {"content-encoding":"gzip"})).request(employer),
    {category:"transport_failure"});
});

test("one deadline covers DNS, redirects and a stalled response body", async () => {
  const duringDns = fixture(() => assert.fail(), (_, signal) => new Promise(resolve =>
    signal.addEventListener("abort", () => resolve([publicIP]), {once:true})));
  await assert.rejects(duringDns.request(employer, {timeoutMs:20}), {category:"timeout"});
  assert.equal(duringDns.calls.length, 0);
  const stream = Object.assign(new PassThrough(), {statusCode:200,headers:{}});
  const stalled = fixture(n => n === 1 ? response(302,"",{location:"/second"}) : stream);
  await assert.rejects(stalled.request(employer, {timeoutMs:40}), {category:"timeout",redirectCount:1});
  assert.equal(stream.destroyed, true);
});

test("policy rejection stays unverified in health, pruning, board state and accepted merge", async t => {
  const f = fixture(() => assert.fail(), () => [publicIP, "::1"]);
  t.mock.method(outbound, "request", f.request);
  const health = await checkJobUrl("https://user:SECRET@jobs.example.com/SECRET?q=SECRET");
  assert.deepEqual([health.status, health.ok, health.finalUrl], ["Policy Rejected", false, ""]);
  assert.ok(!JSON.stringify(health).includes("SECRET"));
  for (const safe of [true,false]) assert.equal(shouldKeepReviewRow({UrlCheckOk:"No",UrlCheckStatus:health.status},safe),true);
  const {fetchLogRow,jobRows} = await fetchOneAtsRow({BambooHRSlug:"fixture", BambooHRURL:employer}, "bamboohr", []);
  const prior = {ATS:"bamboohr",CatalogSlug:"fixture",SourceBatch:"accepted",FetchedAt:"2026-01-01T00:00:00Z"};
  const state = {Boards:[{...prior, BoardKey:"bamboohr|fixture", LastSuccessAt:prior.FetchedAt}]};
  updateBoardState(state,[fetchLogRow],jobRows);
  assert.equal(fetchLogRow.ErrorClass,"DESTINATION_POLICY");
  assert.equal(fetchLogRow.Status,"failed");
  assert.equal(state.Boards[0].LastSuccessAt,prior.FetchedAt);
  assert.deepEqual(filterSupersededBoardRows([prior],[{...prior,Status:"success"},{...fetchLogRow,SourceBatch:"attempt"}]).rows,[prior]);
  assert.equal(f.calls.length,0);
});

test("application link, direct employer and Greenhouse fallback use verified responses", async t => {
  const f = fixture((n, url) => {
    if (url.hostname === "boards-api.greenhouse.io") return response(200, JSON.stringify({jobs:[{id:"42",absolute_url:"https://user:SECRET@jobs.example.com"}]}));
    if (url.hostname === "boards.greenhouse.io") return response(406);
    return n === 1 ? response(301, "", {location:employer}) : response(200,"Role",{"content-type":"text/html"});
  });
  t.mock.method(outbound, "request", f.request);
  const { urlOutcome, isPrunableFailure } = require("../lib/url-check-outcomes");
  // A successful redirect alone cannot establish the identity of the posting.
  const redirected = await checkJobUrl("http://careers.example.com/job");
  assert.deepEqual([redirected.ok,redirected.status,redirected.httpStatus,redirected.finalUrl],
    [false,"Bad",200,employer]);
  assert.deepEqual([redirected.reasonCode,urlOutcome(redirected),isPrunableFailure(redirected)],
    ["UNKNOWN_DESTINATION","otherInconclusive",false]);
  const direct = await checkJobUrl(employer);
  assert.deepEqual([direct.ok,direct.status,direct.reasonCode,direct.finalUrl],
    [true,"Good","PAGE_REACHED",employer]);
  const review = await checkJobUrl("https://boards.greenhouse.io/acme/jobs/42");
  assert.equal(review.status,"Greenhouse Detail 406");
  assert.ok(!JSON.stringify(review).includes("SECRET"));
  await fetchTalentBrewBoard("fixture", employer, {maxPages:1,maxJobs:1});
  assert.equal(f.calls.at(-1).url, "https://jobs.example.com/search-jobs");
});

test("catalog 304 retry, cache provenance and approved employer fallback survive denial", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "outbound-cache-"));
  try {
    let mode = "seed", count = 0;
    const f = fixture((_,url) => {
      if (url.hostname === "raw.githubusercontent.com") return ++count === 2 ? response(200,'[{"slug":"one"}]',{etag:"v1"}) : response(304);
      return response(200, '<script type="application/ld+json">{"@type":"JobPosting","title":"Writer"}</script>');
    }, () => mode === "seed" ? [publicIP] : ["::1"]);
    t.mock.method(outbound,"request",f.request);
    const catalog = {rawDir:path.join(dir,"raw"),manifestPath:path.join(dir,"manifest.json"),timeoutMs:500,
      maximumDropRatio:0.2,sources:[{ats:"fixture",url:"https://raw.githubusercontent.com/example/catalog",filename:"fixture.json"}]};
    const initial = (await refreshCatalogSources(catalog)).Sources[0];
    assert.equal(initial.Status,"updated");
    const existing = (await refreshCatalogSources(catalog)).Sources[0];
    assert.equal(existing.Status,"not_modified");
    assert.equal(f.calls[2].headers["if-none-match"],"v1");
    const options = {submissionsPath:path.join(dir,"input.json"),cachePath:path.join(dir,"cache.json"),reportPath:path.join(dir,"health.json")};
    await fs.writeFile(options.submissionsPath,JSON.stringify({Submissions:[{Id:"fixture",Company:"Example",URL:employer,Status:"APPROVED"}]}));
    const accepted = await loadCuratedSubmissionRows([], "2026-01-01T00:00:00Z", options);
    assert.equal(accepted.rows.length,1);
    mode = "denied";
    const before = f.calls.length;
    const fallback = (await refreshCatalogSources(catalog)).Sources[0];
    assert.deepEqual([fallback.Status,fallback.SHA256,fallback.LastSuccessfulAt],["fallback",initial.SHA256,initial.LastSuccessfulAt]);
    const retained = await loadCuratedSubmissionRows([], "2026-01-02T00:00:00Z", options);
    assert.deepEqual(retained.rows,accepted.rows);
    assert.equal(retained.health.Entries[0].UsedLastVerifiedRecord,true);
    assert.equal(f.calls.length,before);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test("reject the host and attached IPv4 and IPv6 networks, including mixed DNS and literal IPs", async () => {
  let calls = 0;
  const interfaces = () => ({ fixture: [
    {address:"93.184.216.34",cidr:"93.184.216.34/24"},
    {address:"2606:4700::42",cidr:"2606:4700::42/64"},
  ] });
  for (const ip of ["93.184.216.34","93.184.216.150","2606:4700::42","2606:4700::77"]) {
    const request = outbound.createClient({ interfaces, resolve: async () => ["8.8.8.8",ip], open: async () => { calls++; } });
    await assert.rejects(request(employer), {category:"destination_policy"});
    await assert.rejects(request("https://" + (ip.includes(":") ? "[" + ip + "]" : ip)), {category:"destination_policy"});
  }
  const unknown = outbound.createClient({ interfaces: () => { throw Error("interface enumeration failed"); }, open: async () => { calls++; } });
  await assert.rejects(unknown("https://8.8.8.8"), {category:"destination_policy"});
  assert.equal(calls,0);
});

test("the production resolver requests absolute A and AAAA names and rejects partial resolution", async t => {
  const { Resolver } = require("node:dns/promises");
  const calls = [];
  t.mock.method(Resolver.prototype,"resolve4", async name => { calls.push(name); return [publicIP]; });
  const six = t.mock.method(Resolver.prototype,"resolve6", async name => { calls.push(name); return [publicV6]; });
  const peers = [];
  const request = outbound.createClient({ interfaces: () => ({lo:[{address:"127.0.0.1",cidr:"127.0.0.1/8"}]}), open: async (_,ip) => {
    peers.push(ip); return response(200,"ok");
  } });
  assert.equal(await (await request(employer)).text(),"ok");
  assert.deepEqual(calls,["jobs.example.com.","jobs.example.com."]);
  six.mock.mockImplementation(async () => { throw Object.assign(Error(), {code:"ESERVFAIL"}); });
  await assert.rejects(request(employer), {category:"resolution_failure"});
  six.mock.mockImplementation(async () => { throw Object.assign(Error(), {code:"ENODATA"}); });
  assert.equal(await (await request(employer)).text(),"ok");
  assert.deepEqual(peers,[publicIP,publicIP]);
});

test("saved review files redact original URL cells and still join to the exact source row", async () => {
  const { execFile } = require("node:child_process");
  const run = require("node:util").promisify(execFile);
  const { rowsToCsv, parseCsvRecords } = require("../lib/csv");
  const { reviewQueue, submissionStatus } = require("./review-package-evidence");
  const { reviewLink } = require("../lib/url-review-links");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "outbound-review-"));
  try {
    const url = "https://user:SECRET@jobs.example.com/?signature=SECRET";
    const row = {Title:"Writer", "Apply Link":url,"Additional Apply Links":employer+"?access=SECRET",
      "Career Site / ATS URL":"data:text/plain,SECRET"};
    const csv = rowsToCsv(Object.keys(row),[row]);
    const file = path.join(dir,"input.csv");
    const preload = path.join(dir,"offline.cjs");
    await fs.writeFile(preload, 'const o = require('+JSON.stringify(require.resolve("../lib/outbound-http"))+');\n' +
      'o.request = o.createClient({resolve: async () => [], open: async () => { throw Error("fixture"); }});');
    await fs.writeFile(file,csv);
    await run(process.execPath,["-r",preload,require.resolve("./check-gsheet-url-health"),"--input",file,"--apply","--concurrency","1"]);
    const read = suffix => fs.readFile(path.join(dir,"input"+suffix),"utf8");
    assert.equal(await read(".csv"),csv);
    assert.equal(await read("-before-url-prune.csv"),csv);
    const summary = JSON.parse(await read("-url-check-summary.json"));
    assert.deepEqual([summary.GoodRows,summary.PrunedRows,summary.KeptAmbiguousFailureRows],[0,0,1]);
    for (const suffix of ["-url-review.csv","-url-failures.csv"]) {
      const report = await read(suffix);
      assert.ok(!report.includes("SECRET"));
      const saved = parseCsvRecords(report).rows;
      assert.equal(saved[0].UrlCheckStatus,"Policy Rejected");
      assert.equal(reviewQueue([row],saved)[0].PreviousUrlStatus,"Policy Rejected");
    }
    const signed = employer+"?signed=SECRET";
    const health = {GeneratedAt:"now",Entries:[{VerifiedURL:reviewLink(signed),Included:true,HTTPStatus:200}]};
    const enriched = submissionStatus({URL:signed},[],health,{},health.GeneratedAt);
    assert.equal(enriched.SourceStatus,"VERIFIED");
    assert.ok(!JSON.stringify(enriched).includes("SECRET"));
    assert.notEqual(reviewLink(signed),reviewLink(employer+"?signed=OTHER"));
    assert.equal(reviewQueue([row],[{...row,UrlCheckStatus:"Legacy"}])[0].PreviousUrlStatus,"Legacy");
    const legacy = {...row,UrlCheckStatus:"Invalid URL",UrlCheckIssue:"Could not parse URL: SECRET"};
    assert.equal(reviewQueue([row],[legacy])[0].UrlIssue,"Could not parse URL.");
    assert.ok(!JSON.stringify(require("../lib/url-review-links").diagnosticRow(legacy,"Apply Link")).includes("SECRET"));
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test("unsupported URL payload is absent from board diagnostics and saved batch log fields", async () => {
  const {fetchLogRow} = await fetchOneAtsRow({BambooHRSlug:"fixture",BambooHRURL:"data:text/plain,SECRET"},"bamboohr",[]);
  assert.equal(fetchLogRow.ErrorClass,"DESTINATION_POLICY");
  assert.ok(!JSON.stringify(fetchLogRow).includes("SECRET"));
  const {safeUrl} = require("../lib/failure-diagnostics");
  assert.equal(safeUrl("https://"+"a".repeat(4096)+".com/"),"[invalid URL]");
  assert.ok(safeUrl("https://jobs.example.com/"+("key/a/").repeat(320)).length <= 2048);
});

const { fetchGreenhouseBoard } = require("../lib/ats/greenhouse");
const { fetchLeverBoard } = require("../lib/ats/lever");

function paddedListing(rows, bytes) {
  const json = Buffer.from(JSON.stringify(rows));
  const space = Buffer.alloc(64 * 1024, 32);
  function* chunks() {
    yield json;
    for (let left = bytes - json.length; left > 0; left -= space.length) {
      yield space.subarray(0, Math.min(left, space.length));
    }
  }
  return Object.assign(Readable.from(chunks()), { statusCode: 200, headers: { "content-type": "application/json" } });
}

test("complete Greenhouse and Lever lists use a bounded full-board profile", async t => {
  const limit = 64 * outbound.MiB;
  const listings = { jobs: [{ id: 1, title: "Writer" }], meta: { total: 1 } };
  const replies = [
    () => paddedListing(listings, limit),
    () => paddedListing([{id: "abc", text: "Writer"}], 33 * outbound.MiB),
    () => paddedListing(listings, limit + 1),
    () => response(200, gzipSync(Buffer.alloc(limit + 1, 32)), {"content-encoding":"gzip"}),
    () => Object.assign(Readable.from((async function* () {
      yield Buffer.from('[{"id":"partial"}');
      throw Error("interrupted fixture stream");
    })()), { statusCode: 200, headers: {} }),
    () => paddedListing([], 32 * outbound.MiB + 1),
  ];
  const f = fixture(() => replies.shift()());
  t.mock.method(outbound, "request", f.request);
  assert.equal((await fetchGreenhouseBoard("fixture")).jobs.length, 1);
  assert.equal((await fetchLeverBoard("fixture")).jobs[0].id, "abc");
  const prior = {ATS:"greenhouse",CatalogSlug:"fixture",SourceBatch:"accepted",FetchedAt:"2026-12-01T00:00:00Z"};
  const {fetchLogRow, jobRows} = await fetchOneAtsRow({GreenhouseSlug:"fixture"}, "greenhouse", []);
  assert.equal(fetchLogRow.ErrorClass, "RESPONSE_LIMIT");
  assert.deepEqual(jobRows, []);
  const state = {Boards:[{...prior, BoardKey:"greenhouse|fixture", LastSuccessAt:prior.FetchedAt}]};
  updateBoardState(state,[fetchLogRow],jobRows);
  assert.equal(state.Boards[0].LastSuccessAt, prior.FetchedAt);
  assert.deepEqual(filterSupersededBoardRows([prior],[{...prior,Status:"success"},{...fetchLogRow,SourceBatch:"attempt"}]).rows,[prior]);
  await assert.rejects(fetchLeverBoard("fixture"), {category:"body_limit"});
  await assert.rejects(fetchLeverBoard("fixture"), {category:"transport_failure"});
  await assert.rejects(require("../lib/http").fetchJson("https://api.lever.co/v0/postings/fixture"), {category:"body_limit"});
  assert.equal(replies.length, 0);
});

test("Greenhouse and Lever share two active full-list slots, including on failure", async t => {
  let active = 0, peak = 0, received = 0;
  t.mock.method(outbound, "request", async url => {
    const number = ++received;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (number === 1) throw Error("fixture interruption");
    return Response.json(url.includes("greenhouse") ? {jobs:[]} : []);
  });
  const outcomes = await Promise.allSettled([fetchGreenhouseBoard("one"),fetchLeverBoard("two"),fetchLeverBoard("three"),fetchGreenhouseBoard("four")]);
  assert.equal(peak, 2);
  assert.deepEqual(outcomes.map(r=>r.status), ["rejected","fulfilled","fulfilled","fulfilled"]);
});
