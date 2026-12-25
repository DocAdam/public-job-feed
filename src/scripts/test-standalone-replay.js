const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { promisify } = require("node:util");
const exec = promisify(require("node:child_process").execFile);
const { fromRoot } = require("../lib/files");
const { listFiles, shaFile, receiptName } = require("../lib/feed-release-evidence");
const { acquire, release } = require("../lib/feed-refresh-lock");

// Exercise the production maintenance child, its run record and the release locks.
// A fresh catalog avoids downloads. Only board collection is replaced.
async function testConditionalRelease(project) {
  const jobs = path.join(project, "data/jobs");
  const batches = path.join(jobs, "batches");
  const index = path.join(jobs, "index");
  const reports = path.join(jobs, "reports");
  const read = async file => JSON.parse(await fs.readFile(file));
  async function write(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value));
  }
  const clock = path.join(project, "fixture-clock.cjs");
  await fs.writeFile(clock, [
    'if (process.env.RELEASE_CLOCK) {',
    '  const Clock = Date;',
    '  global.Date = class extends Clock {',
    '    constructor(...args) { super(...(args.length ? args : [process.env.RELEASE_CLOCK])); }',
    '    static now() { return Clock.parse(process.env.RELEASE_CLOCK); }',
    '  };',
    '}',
  ].join("\n"));
  const nodeOptions = [process.env.NODE_OPTIONS, `--require=${JSON.stringify(clock)}`].filter(Boolean).join(" ");
  const launch = async (script, args = [], env = {}) => {
    try {
      const result = await exec(process.execPath, ["-r", "./fixture-transport.cjs", "src/scripts/" + script + ".js", ...args],
        { cwd: project, env: { ...process.env, FEED_RUN_ID: "", FEED_REFRESH_TOKEN: "", PJF_TIMINGS_OFF: "0", NODE_OPTIONS: nodeOptions, ...env } });
      return result.stdout.trim();
    } catch (error) { throw Error(error.stdout + error.stderr, { cause: error }); }
  };
  await fs.writeFile(path.join(project, "src/scripts/maintain-board-index.js"), [
    'const fs = require("node:fs"), path = require("node:path");',
    'const arg = name => process.argv[process.argv.indexOf(name) + 1];',
    'const out = arg("--result-path"); fs.mkdirSync(path.dirname(out), { recursive: true });',
    'fs.writeFileSync(out, JSON.stringify({ RunId: arg("--run-id"), AttemptedBoardCount: 0, SelectedBoardCount: 0, Counts: require("../lib/index-run-status").countAttempts() }));',
  ].join("\n"));
  await write(path.join(project, "data/catalogs/crawl/board-catalog.json"), []);
  await write(path.join(project, "data/config/curated-submissions.json"), { Submissions: [] });
  await write(path.join(jobs, "state/board-state.json"), { ActiveBoardCount: 0, FetchEligibleBoardCount: 0, Boards: [] });
  await fs.mkdir(path.join(batches, "historical-empty"));
  await fs.cp(path.join(batches, "lever"), path.join(batches, "a-retired"), { recursive: true });
  const date = "2026-12-04T12:00:00.000Z";
  const { sha256 } = require("../lib/catalog-refresh");
  const sources = [];
  for (const { ats, filename } of require("../config/catalog-sources")) {
    const rows = [{ company_name: "Fixture", slug: "fixture" }];
    const text = JSON.stringify(rows);
    const rawFile = path.join(project, "data/catalogs/raw", filename);
    await write(rawFile, rows);
    sources.push({ ATS: ats, RawFile: filename, SHA256: sha256(text), RowCount: rows.length, Usable: true });
  }
  await write(path.join(project, "data/catalogs/catalog-manifest.json"), {
    PipelineStatus: "complete", PipelineCompletedAt: date, Sources: sources,
  });
  const log = path.join(batches, "lever/jobs-batch-fetch-log.json");
  const sourceTime = new Date("2026-12-01T10:00:00Z");
  await fs.utimes(log, sourceTime, sourceTime);
  let token = await acquire(project);
  const runId = await launch("record-refresh-run", ["start", "--launcher", "src/scripts/refresh-job-index.js"]);
  const env = { FEED_RUN_ID: runId, FEED_REFRESH_TOKEN: token, RELEASE_CLOCK: date };
  const timings = path.join(reports, "refresh-runs", runId, "timings");
  const receipt = path.join(reports, receiptName);
  const feed = path.join(jobs, "public/public-job-feed-latest.json");
  const consumer = path.join(jobs, "consumers/job-finder/latest.json");
  async function installed() {
    const hashes = {};
    for (const name of ["public", "merged", "index"]) {
      for (const file of await listFiles(path.join(jobs, name))) {
        hashes[path.join(name, file)] = await shaFile(path.join(jobs, name, file));
      }
    }
    hashes.receipt = await shaFile(receipt);
    hashes.consumer = await shaFile(consumer);
    return hashes;
  }
  async function runRelease(mode, failure, extra = {}) {
    const seen = new Set(await fs.readdir(timings));
    const run = launch("build-public-release", ["--profile", "daily"], { ...env, ...extra });
    if (failure) await assert.rejects(run, failure); else await run;
    const stages = [];
    for (const name of await fs.readdir(timings)) if (!seen.has(name)) {
      for (const line of (await fs.readFile(path.join(timings, name), "utf8")).trim().split("\n")) stages.push(JSON.parse(line));
    }
    assert.deepEqual(stages.filter(s => s.Name === "release.indexDecision").map(s => s.Metrics.Mode), mode ? [mode] : [], JSON.stringify(stages.filter(s => s.Name === "release.indexDecision")));
    if (mode === "reuse") assert.equal(stages.find(s => s.Name === "index.release")?.Status, "skipped");
    if (mode === "rebuild") assert.ok(stages.some(s => s.Name === "index.release" && ["failed", "complete"].includes(s.Status)));
  }
  try {
    await launch("refresh-job-index", ["--dry-run", "false"], env);
    const latest = await read(path.join(reports, "job-index-maintenance-run.json"));
    assert.equal(latest.Catalog.Outcome, "COMPLETED");
    const started = await read(latest.Catalog.StartReceiptPath);
    const receipt = await read(latest.Catalog.ReceiptPath);
    assert.deepEqual(started, {
      ParentRunId: latest.RunId, InvocationId: latest.Catalog.InvocationId,
      WriterPID: latest.Catalog.WriterPID, StartedAt: receipt.StartedAt,
    });
    assert.equal(receipt.Outcome, "COMPLETED");
    const runFile = path.join(reports, "index-runs", latest.RunId + ".json");
    const setRun = async record => {
      await write(runFile, record);
      await write(path.join(reports, "job-index-maintenance-run.json"), record);
    };
    assert.match(latest.Steps.find(s => s.Script === "index-batches.js").IndexOutputDigest, /^[a-f0-9]{64}$/);
    const savedIndex = path.join(project, "saved-index");
    await fs.cp(index, savedIndex, { recursive: true });
    const restore = () => fs.cp(savedIndex, index, { recursive: true });
    await runRelease("reuse");
    const exportConsumer = () => launch("export-job-finder-consumer", ["--titles", "data/config/job-titles.md"], env);
    await exportConsumer();
    const accepted = await installed();
    assert.ok((await read(path.join(index, "batch-index.json"))).every(row => row.IndexedAt === date));
    assert.ok((await read(path.join(index, "board-latest-fetch.json"))).Boards.every(row => row.FetchedAt === "2026-12-01T10:00:00.000Z"));
    await restore();
    await fs.rm(path.join(jobs, "state/curated-submissions-cache.json"), { force: true });
    await setRun({ ...latest, Status: "RUNNING", CompletedAt: null });
    await runRelease("rebuild");
    await exportConsumer();
    assert.deepEqual(await installed(), accepted);
    await setRun({ ...latest, ParentRunId: randomUUID() });
    await restore();
    await runRelease("rebuild");
    await setRun(latest);

    // A stale RUNNING record and its successful child cannot authorize a new lock.
    await release(project, token);
    const replacement = await acquire(project);
    await restore();
    try { await runRelease("rebuild", null, { FEED_REFRESH_TOKEN: replacement }); }
    finally { await release(project, replacement); }
    token = await acquire(project);
    env.FEED_REFRESH_TOKEN = token;
    await launch("refresh-job-index", ["--dry-run", "false"], env);
    await fs.cp(index, savedIndex, { recursive: true });

    const rule = path.join(project, "src/lib/csv.js");
    const ruleBytes = await fs.readFile(rule);
    await fs.appendFile(rule, "\n");
    await runRelease("rebuild");
    await fs.writeFile(rule, ruleBytes);
    await restore();
    await fs.appendFile(path.join(index, "batch-index.csv"), "changed");
    await runRelease("rebuild");
    await restore();
    const retired = path.join(batches, "a-retired/public-job-feed-batch.json");
    const retiredBytes = await fs.readFile(retired);
    await fs.appendFile(retired, " ");
    await runRelease("rebuild");
    await fs.writeFile(retired, retiredBytes);
    await restore();
    const recovery = path.join(jobs, ".release-fixture/previous/public/prior.json");
    await write(recovery, { saved: true });
    await runRelease("rebuild");
    assert.deepEqual(await read(recovery), { saved: true });
    await fs.unlink(recovery);
    await restore();
    const bytes = await fs.readFile(log);
    const stat = await fs.stat(log, { bigint: true });
    // Valid changed bytes with the same length, name and modification time.
    await fs.writeFile(log, bytes.toString().replace('"Company":"Example"', '"Company":"Changed"'));
    assert.notEqual(await shaFile(log), require("node:crypto").createHash("sha256").update(bytes).digest("hex"));
    await fs.utimes(log, sourceTime, sourceTime);
    const after = await fs.stat(log, { bigint: true });
    assert.equal(after.mtimeNs, stat.mtimeNs);
    assert.equal(after.size, stat.size);
    await runRelease("rebuild");
    await fs.writeFile(log, bytes);
    for (const damage of ["missing", "truncated", "alias"]) {
      await restore();
      const before = await installed();
      await fs.unlink(log);
      if (damage === "truncated") await fs.writeFile(log, "[{");
      if (damage === "alias") await fs.symlink(path.join(batches, "greenhouse/jobs-batch-fetch-log.json"), log);
      await runRelease("rebuild", /missing fetch log|invalid JSON/);
      assert.deepEqual(await installed(), before);
      if (damage !== "missing") await fs.unlink(log);
      await fs.writeFile(log, bytes);
    }
    const old = path.join(batches, "lever");
    const moved = path.join(project, "saved-lever");
    await fs.rename(old, moved);
    await restore();
    const beforeRemoval = await installed();
    await runRelease("rebuild", /Previously indexed source is missing/);
    assert.deepEqual(await installed(), beforeRemoval);
    await fs.rename(moved, old);
    await fs.cp(old, path.join(batches, "added"), { recursive: true });
    await runRelease("rebuild");
    assert.ok((await read(path.join(index, "batch-index.json"))).some(row => row.BatchName === "added"));
    await fs.rm(path.join(batches, "added"), { recursive: true });

    const month = path.join(index, "history/fetch-events/2026-12.jsonl.gz");
    const zlib = require("node:zlib");
    await restore();
    const plain = zlib.gunzipSync(await fs.readFile(month)).toString();
    const event = JSON.parse(plain.split("\n")[0]);
    event.EventId = event.EventId.replace(event.SourceBatch + "|", "retired|");
    event.SourceBatch = "retired";
    const edited = zlib.gzipSync(plain + JSON.stringify(event) + "\n");
    await fs.writeFile(month, edited);
    await runRelease("rebuild");
    assert.deepEqual(await fs.readFile(month), edited);
    await restore();
    await fs.writeFile(month, "truncated ledger");
    const broken = await installed();
    await runRelease("rebuild", /header|gzip|compressed/i);
    assert.deepEqual(await installed(), broken);
    await restore();
    const appeared = path.join(batches, "historical-empty/jobs-batch-fetch-log.json");
    await write(appeared, []);
    const partial = await installed();
    await runRelease("rebuild", /Incomplete batch historical-empty/);
    assert.deepEqual(await installed(), partial);
    await fs.unlink(appeared);
    const marker = path.join(index, ".fetch-history-recovery.lock");
    await fs.writeFile(marker, "pending");
    const blocked = await installed();
    await runRelease(null, /recovery is pending/);
    assert.deepEqual(await installed(), blocked);
    await fs.unlink(marker);

    const beforeFailure = await installed();
    await runRelease("reuse", /recovery is pending/, { LATE_RECOVERY: marker });
    assert.ok((await fs.lstat(marker)).isFile());
    await fs.unlink(marker);
    assert.deepEqual(await installed(), beforeFailure);
    await runRelease("reuse", /injected install failure.*restored/s, { FAIL_INSTALL: await fs.realpath(feed) });
    assert.deepEqual(await installed(), beforeFailure);
    await runRelease("reuse", error => error.cause.code === 23, { INTERRUPT: "1" });
    assert.deepEqual(await installed(), beforeFailure);
    await runRelease(null, /Batch maintenance lock exists/);
    console.log("PASS same-run index reuse, exact installed bytes, inventory and digest fallback, lock ownership, ledger preservation, interrupted release and promotion rollback.");
  } finally { await release(project, token); }
}

async function main() {
  // An ordinary npm launch has no enclosing refresh. Run only this entry
  // under the registered owner. A supplied grant must validate on its own.
  if (process.env.PJF_SUITE_GRANT === undefined) {
    const { standaloneReplay } = require("./simulation/registered");
    return standaloneReplay();
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "feed-replay-"));
  const project = path.join(tmp, "project");
  const jobs = path.join(project, "data/jobs");
  const batches = path.join(jobs, "batches");
  const index = path.join(jobs, "index/batch-index.json");
  const receipt = path.join(jobs, "reports", receiptName);
  const current = path.join(jobs, "public/public-job-feed-latest.json");
  const date = "2026-12-01T10:00:00.000Z";
  const titles = path.join(project, "data/config/job-titles.md");
  const saved = path.join(jobs, "reports/curated-submissions-included.json");
  const json = async file => JSON.parse(await fs.readFile(file));
  const write = async (file, value) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value));
  };
  const cli = async (script, args = [], env = {}) => {
    try {
      await exec(process.execPath, ["-r", "./fixture-transport.cjs", "src/scripts/" + script + ".js", ...args],
        { cwd: project, env: { ...process.env, FEED_REFRESH_TOKEN: "", FEED_RUN_ID: "", ...env }, maxBuffer: 8 * 1024 * 1024 });
    } catch (error) { throw new Error(error.stdout + error.stderr); }
  };
  const rebuild = env => cli("build-public-release", ["--profile", "daily"], env);
  const replay = (out, opts = [], env = {}) => cli("merge-batches", ["--index", index, "--batches-root", batches,
    "--output-dir", out, "--ats", "all", "--as-of", date, ...opts], env);
  const merged = dir => json(path.join(dir, "public-job-feed-merged.json"));
  const proof = dir => json(path.join(dir, receiptName));
  async function operationalFiles() {
    const result = {};
    for (const name of await listFiles(jobs)) {
      if (!/^(public|reports|index|merged|state|gsheet-package)\//.test(name) || name.endsWith(".lock")) continue;
      result[name] = await shaFile(path.join(jobs, name));
    }
    return result;
  }
  try {
    const { isPrivateSuiteProject } = require("../lib/fixture-suite-process");
    assert.ok(isPrivateSuiteProject(tmp), "Invalid or expired replay grant");
    const grant = await json(process.env.PJF_SUITE_GRANT);
    assert.equal(grant.position, 45);
    assert.equal(grant.name, "jobs:test-standalone-replay");
    assert.equal(grant.input, fromRoot());
    assert.equal(grant.tmp, path.dirname(tmp));
    await fs.mkdir(project);
    await fs.cp(fromRoot("src"), path.join(project, "src"), { recursive: true });
    await fs.copyFile(fromRoot("package.json"), path.join(project, "package.json"));
    await fs.symlink(fromRoot("node_modules"), path.join(project, "node_modules"));
    await fs.mkdir(path.dirname(titles), { recursive: true });
    for (const file of require("../lib/work-arrangement").referenceFiles) await fs.copyFile(fromRoot(file), path.join(project, file));
    await fs.writeFile(titles, "# IC Roles\n- Technical Writer\n");
    await write(path.join(project, "data/config/curated-submissions.json"), {
      Submissions: [{ Id: "saved", Company: "Fixture", URL: "https://fixture.test/job/100", Status: "APPROVED" }],
    });
    await fs.writeFile(path.join(project, "fixture-transport.cjs"), [
      'const fs = require("node:fs/promises");',
      'const readFile = fs.readFile;',
      'fs.readFile = async (file, ...args) => {',
      '  if (process.env.COUNT_FETCH_LOGS && String(file).endsWith("/jobs-batch-fetch-log.json")) await fs.appendFile(process.env.COUNT_FETCH_LOGS, file + "\\n");',
      '  return readFile(file, ...args);',
      '};',
      'require("./src/lib/outbound-http").request = async url => {',
      '  await fs.appendFile("requests", "1");',
      '  return { url, ok: true, status: 200, text: async () => \'<script type="application/ld+json">{"@type":"JobPosting","title":"Technical Writer","description":"Prepare guides."}</script>\' };',
      '};',
      'const rename = fs.rename;',
      'fs.rename = async (source, dest) => {',
      '  if (source === process.env.KILL_AFTER_SAVE && dest.includes("/previous/")) { await rename(source, dest); process.kill(process.pid, "SIGKILL"); }',
      '  if (process.env.INTERRUPT && dest.endsWith("public-job-feed-merged-summary.json")) process.exit(23);',
      '  if (process.env.FAIL_INSTALL && source.includes("/.release-") && !source.includes("/previous/") && dest === process.env.FAIL_INSTALL) throw Error("injected install failure");',
      '  await rename(source, dest);',
      '  if (process.env.LATE_RECOVERY && dest.endsWith("/reports/release-run-summary.json") && dest.includes("/.release-")) await fs.writeFile(process.env.LATE_RECOVERY, "pending");',
      '  if (process.env.DAMAGE_FILE && dest.endsWith("/" + process.env.DAMAGE_FILE) && source.endsWith(".tmp")) {',
      '    await fs.appendFile(dest, process.env.DAMAGE_FILE.endsWith(".json") ? "]" : "short");',
      '  }',
      '};',
    ].join("\n"));
    for (const ats of ["greenhouse", "lever"]) {
      const dir = path.join(batches, ats);
      const job = { ATS: ats, CatalogSlug: "fixture", Company: "Example", Title: "Technical Writer",
        FetchedAt: date, URL: "https://fixture.test/" + ats + "/1", RawJobId: "1", ExportQualityFlag: "OK" };
      await write(path.join(dir, "public-job-feed-batch.json"), [job]);
      await write(path.join(dir, "jobs-batch-fetch-log.json"), [{ ...job, Status: "success", JobCount: 1 }]);
      await write(path.join(dir, "jobs-batch-summary.json"), { ATS: ats, GeneratedAt: date, JobsFetched: 1 });
    }
    const conditional = path.join(tmp, "conditional");
    await fs.cp(project, conditional, { recursive: true, verbatimSymlinks: true });
    await testConditionalRelease(conditional);
    const counted = path.join(tmp, "fetch-log-reads");
    await cli("index-batches", [], { COUNT_FETCH_LOGS: counted });
    const observedLogs = (await fs.readFile(counted, "utf8")).trim().split("\n");
    const expectedLogs = ["greenhouse", "lever"].map(ats => path.join(batches, ats, "jobs-batch-fetch-log.json"));
    // Compare existing physical files: macOS may spell the same temp root
    // as either /var or /private/var. Keep the count and distinct files strict.
    const physicalPaths = async files => (await Promise.all(files.map(file => fs.realpath(file)))).sort();
    assert.deepEqual(await physicalPaths(observedLogs), await physicalPaths(expectedLogs));
    assert.notEqual(await fs.realpath(expectedLogs[0]), await fs.realpath(expectedLogs[1]));
    if (process.platform === "darwin" && (await fs.realpath(expectedLogs[0])).startsWith("/private/var/")) {
      const physical = await physicalPaths(expectedLogs);
      const aliases = physical.map(file => file.replace(/^\/private\/var\//, "/var/"));
      assert.deepEqual(await physicalPaths(aliases), physical);
      assert.notDeepEqual(await physicalPaths([aliases[0], aliases[0]]), physical);
    }
    const initialBoards = await json(path.join(jobs, "index/board-latest-fetch.json"));
    assert.deepEqual(initialBoards.Boards.map(row => [row.BoardKey, row.SourceBatch, row.FetchedAt]),
      ["greenhouse", "lever"].map(ats => [ats + "|fixture", ats, date]));
    await rebuild();
    const accepted = await json(receipt);
    assert.equal(accepted.State, "VALIDATED");
    assert.equal(accepted.RowCount, 3);
    assert.equal(await shaFile(current), accepted.Outputs[path.basename(current)]);
    const before = await operationalFiles();
    const out = path.join(tmp, "first"), other = path.join(tmp, "repeat");
    const options = ["--curated-rows", saved, "--as-of", accepted.FeedGeneratedAt];
    await replay(tmp, ["--output-name", "first", ...options]);
    await replay(other, options);
    assert.deepEqual(await merged(out), await json(current));
    const first = await proof(out), second = await proof(other);
    assert.equal(first.State, "CANDIDATE");
    assert.equal(first.Destination, await fs.realpath(out));
    assert.equal(second.Destination, await fs.realpath(other));
    assert.notEqual(first.Destination, second.Destination);
    assert.notEqual(first.RunId, second.RunId);
    assert.deepEqual(first.Inputs, second.Inputs);
    assert.deepEqual(first.Rules, second.Rules);
    assert.deepEqual(first.Outputs, second.Outputs);
    assert.equal(first.FeedGeneratedAt, accepted.FeedGeneratedAt);
    assert.equal(first.Inputs.Batches.length, 2);
    assert.deepEqual(first.Inputs.Batches, accepted.Inputs.Batches);
    assert.equal(first.Inputs.Curated.SHA256, accepted.Inputs.Curated.SHA256);
    const subset = path.join(tmp, "lever");
    await replay(subset, ["--ats", "lever"]);
    assert.deepEqual((await merged(subset)).map(row => row.ATS), ["lever"]);
    assert.equal((await proof(subset)).Inputs.Curated.Mode, "omitted");
    const alternate = path.join(tmp, "alternate.md");
    await fs.writeFile(alternate, "# IC Roles\n- Software Developer\n");
    const changed = path.join(tmp, "changed");
    await replay(changed, ["--titles", alternate]);
    assert.notEqual((await proof(changed)).Inputs.Titles.SHA256, first.Inputs.Titles.SHA256);
    const rulesPath = "src/config/public-feed-board-exclusions.json";
    const originalRules = await fs.readFile(path.join(project, rulesPath));
    await write(path.join(project, rulesPath), { ExcludedBoards: [{ BoardKey: "greenhouse|fixture" }] });
    const filtered = path.join(tmp, "rule-change");
    await replay(filtered);
    assert.deepEqual((await merged(filtered)).map(row => row.ATS), ["lever"]);
    assert.notEqual((await proof(filtered)).Rules.Files[rulesPath], first.Rules.Files[rulesPath]);
    await fs.writeFile(path.join(project, rulesPath), originalRules);
    const boardState = path.join(jobs, "index/board-latest-fetch.json");
    const derived = await fs.readFile(boardState);
    await fs.unlink(boardState);
    const legacy = path.join(tmp, "legacy-index.json");
    const entries = await json(index);
    await write(legacy, entries.map(({ SourceSHA256, ...entry }) => ({ ...entry, BatchFolder: "/unavailable/original" })));
    const recovered = path.join(tmp, "from-logs");
    await replay(recovered, ["--index", legacy, ...options]);
    assert.deepEqual(await merged(recovered), await json(current));
    assert.ok((await proof(recovered)).Inputs.Batches.every(row => !row.PreviouslyHashed));
    await fs.writeFile(boardState, derived);
    await write(legacy, []);
    await assert.rejects(replay(path.join(tmp, "no-input"), ["--index", legacy]), /No OK batches/);
    const backup = path.join(tmp, "relocated");
    await write(path.join(backup, "VERIFIED.json"), {});
    await assert.rejects(replay(path.join(backup, "inside")), /Protected package/);
    await assert.rejects(replay(out), /EEXIST/);
    await assert.rejects(replay(path.join(jobs, "public/new")), /Protected/);
    await assert.rejects(replay(path.join(batches, "new")), /Protected/);
    await fs.symlink(path.join(jobs, "public"), path.join(tmp, "alias"));
    await assert.rejects(replay(path.join(tmp, "alias/new")), /Unsafe/);
    await assert.rejects(replay(tmp + "/unsaved/../escape"), /traversal/);
    await assert.rejects(replay(tmp, ["--output-name", "../escape"]), /single directory/);
    await assert.rejects(replay(path.join(tmp, "bad-clock"), ["--as-of", "today"]), /UTC timestamp/);
    await assert.rejects(cli("merge-batches", ["--ats", "all", "--output-name", "public-feed-release"]), /requires --index/);
    const interrupted = path.join(tmp, "partial");
    await assert.rejects(replay(interrupted, [], { INTERRUPT: "true" }));
    assert.ok((await fs.readdir(interrupted)).length);
    await assert.rejects(proof(interrupted), { code: "ENOENT" });
    assert.deepEqual(await operationalFiles(), before);
    assert.equal(await fs.readFile(path.join(project, "requests"), "utf8"), "1");
    const feed = path.join(batches, "lever/public-job-feed-batch.json");
    const original = await fs.readFile(feed);
    await fs.appendFile(feed, "\n");
    await assert.rejects(replay(path.join(tmp, "tampered")), /digest changed/);
    await fs.unlink(feed);
    await assert.rejects(replay(path.join(tmp, "missing")), /ENOENT/);
    await assert.rejects(rebuild(), /missing feed/);
    assert.deepEqual(await operationalFiles(), before);
    await fs.writeFile(feed, original);
    const canonicalMembers = ["public-job-feed-latest.json", "public-job-feed-latest.csv",
      "public-job-feed-latest-summary.json", "public-job-feed-latest-summary.csv"];
    for (const name of canonicalMembers) {
      await assert.rejects(rebuild({ DAMAGE_FILE: name }), /framing|JSON|Canonical output differs/);
      assert.deepEqual(await operationalFiles(), before);
    }
    const damagedReplay = path.join(tmp, "damaged-replay");
    await assert.rejects(replay(damagedReplay, [], { DAMAGE_FILE: "public-job-feed-merged.json" }), /framing/);
    await assert.rejects(proof(damagedReplay), { code: "ENOENT" });
    for (const file of [...canonicalMembers.map(name => path.join(path.dirname(current), name)), receipt]) {
      await assert.rejects(rebuild({ FAIL_INSTALL: await fs.realpath(file) }), /injected install failure.*restored/s);
      assert.deepEqual(await operationalFiles(), before);
    }
    const consumer = path.join(tmp, "consumer.json");
    const consumerRun = () => cli("export-job-finder-consumer", ["--titles", titles, "--output", consumer]);
    await consumerRun();
    const acceptedConsumer = await fs.readFile(consumer);
    const acceptedFeed = await fs.readFile(current);
    for (const invalid of ["[]", "[{}", "[{}] []"]) {
      await fs.writeFile(current, invalid);
      await assert.rejects(consumerRun(), /row count|Incomplete JSON|framing/);
      assert.deepEqual(await fs.readFile(consumer), acceptedConsumer);
    }
    await fs.writeFile(current, acceptedFeed);
    for (const ext of ["csv", "json"]) {
      const link = await fs.readlink(path.join(jobs, "merged/public-feed-release/public-job-feed-merged." + ext));
      assert.equal(path.isAbsolute(link), false);
      assert.equal(path.resolve(jobs, "merged/public-feed-release", link), path.join(path.dirname(current), "public-job-feed-latest." + ext));
    }
    const token = await acquire(project);
    const env = { FEED_REFRESH_TOKEN: token, FEED_RUN_ID: randomUUID() };
    const stage = path.join(jobs, "gsheet-package/.candidate-" + env.FEED_RUN_ID);
    const packageRun = () => cli("build-gsheet-package", ["--profile", "daily", "--stage-for-refresh"], env);
    try {
      await assert.rejects(packageRun(), /run evidence/);
      await rebuild(env);
      assert.equal((await json(receipt)).RunId, env.FEED_RUN_ID);
      const sourceIndex = await fs.readFile(index);
      await fs.appendFile(index, " ");
      await assert.rejects(packageRun(), /input index differs/);
      await fs.writeFile(index, sourceIndex);
      const content = await fs.readFile(current);
      await fs.appendFile(current, " ");
      await assert.rejects(packageRun(), /digest mismatch/);
      await fs.writeFile(current, content);
      await assert.rejects(fs.stat(stage), { code: "ENOENT" });
    } finally { await release(project, token); }
    const previous = await operationalFiles();
    const logs = ["greenhouse", "lever"].map(ats => path.join(batches, ats, "jobs-batch-fetch-log.json"));
    for (const log of logs) await write(log, [{ ...(await json(log))[0], Status: "failed" }]);
    await assert.rejects(rebuild(), /No successful or confirmed empty/);
    assert.deepEqual(await operationalFiles(), previous);
    await write(logs[0], {});
    await assert.rejects(rebuild(), /invalid rows/);
    assert.deepEqual(await operationalFiles(), previous);
    for (const ats of ["greenhouse", "lever"]) {
      const dir = path.join(batches, ats);
      await write(path.join(dir, "public-job-feed-batch.json"), []);
      await write(path.join(dir, "jobs-batch-summary.json"), { ATS: ats, JobsFetched: 0 });
      await write(path.join(dir, "jobs-batch-fetch-log.json"), [{ ATS: ats, CatalogSlug: "fixture", FetchedAt: date, Status: "empty" }]);
    }
    await write(path.join(project, "data/config/curated-submissions.json"), { Submissions: [] });
    await rebuild();
    assert.deepEqual(await json(current), []);
    assert.equal((await json(receipt)).RowCount, 0);
    const finalReceipt = await fs.readFile(receipt);
    const priorFeed = await fs.readFile(current);
    await assert.rejects(rebuild({ KILL_AFTER_SAVE: await fs.realpath(current) }));
    await assert.rejects(fs.stat(current), { code: "ENOENT" });
    assert.deepEqual(await fs.readFile(receipt), finalReceipt);
    const stages = (await fs.readdir(jobs)).filter(name => name.startsWith(".release-"));
    const savedFeeds = await Promise.all(stages.map(name => fs.readFile(path.join(jobs, name, "previous/public", path.basename(current)))
      .catch(error => { if (error.code !== "ENOENT") throw error; return null; })));
    assert.ok(savedFeeds.some(bytes => bytes?.equals(priorFeed)));
    await assert.rejects(rebuild(), /feed refresh lock exists/);
    assert.ok((await fs.lstat(path.join(batches, ".batch-maintenance.lock"))).isFile());
    console.log("PASS saved all-provider and scoped replay, deterministic content, curated isolation, path and input checks, interruption, accepted rebuild, rollback, run binding and confirmed empty.");
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
