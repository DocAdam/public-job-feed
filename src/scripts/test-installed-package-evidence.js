const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const { fixture, job, exported } = require("./test-job-history-lifecycle");
const { fromRoot } = require("../lib/files");
const { manifestCsv } = require("../lib/package-manifest");
const runtime = require("../lib/job-history-runtime");
const { withLease } = require("../lib/job-history-access");
const { withMutablePackage } = require("../lib/package-history-guard");
const refresh = require("../lib/feed-refresh-lock");

const upload = "01_good_documentation_jobs.csv";
const manifest = "gsheet-package-manifest.json";
const stem = upload.slice(0, -4);
const id = "20260101-1200";
const hash = async file => createHash("sha256").update(await fs.readFile(file)).digest("hex");

// Do not read through links. Include directory entries, even when their contents match.
async function tree(directory) {
  const result = {};
  async function visit(relative) {
    const file = path.join(directory, relative);
    const stat = await fs.lstat(file, { bigint: true });
    result[relative] = [String(stat.ino), String(stat.mtimeNs), String(stat.size), String(stat.mode)];
    if (stat.isFile()) result[relative].push(await hash(file));
    if (stat.isSymbolicLink()) result[relative].push(await fs.readlink(file));
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(file)).sort()) await visit(path.join(relative, name));
    }
  }
  await visit(".");
  return result;
}

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "installed-evidence-"));
  const project = path.join(temp, "project");
  const root = path.join(project, "data/jobs/gsheet-package");
  const database = path.join(project, "data/jobs/history/jobs-history.duckdb");
  const latest = path.join(root, "latest");
  const dated = path.join(root, id);
  const reports = path.join(temp, "review");
  const args = ["--package-dir", dated, "--output-dir", reports];
  const checker = "jobs:gsheet-check-urls";
  const env = { ...process.env };
  delete env.FEED_REFRESH_TOKEN;
  delete env.FEED_RUN_ID;
  env.NODE_OPTIONS = '--require="' + path.join(project, "fixture.cjs") + '"';
  const cli = (name, flags = [], extra = {}) => run("npm", ["run", name, "--", ...flags],
    { cwd: project, env: { ...env, ...extra }, timeout: 20000 });
  const pair = async () => ({ latest: await tree(latest), dated: await tree(dated) });
  async function rejected(name, flags, reason, extra) {
    const before = await pair();
    await assert.rejects(cli(name, flags, extra), error =>
      error.code === 1 && reason.test(error.stderr), name + " should report " + reason);
    assert.deepEqual(await pair(), before, name + " changed installed evidence");
  }
  try {
    await fs.mkdir(project);
    await fs.cp(fromRoot("src"), path.join(project, "src"), { recursive: true });
    for (const name of ["package.json", "package-lock.json"]) await fs.copyFile(fromRoot(name), path.join(project, name));
    await fs.mkdir(path.join(project, "data/config"), { recursive: true });
    for (const name of require("../lib/work-arrangement").referenceFiles) await fs.copyFile(fromRoot(name), path.join(project, name));
    await fs.symlink(fromRoot("node_modules"), path.join(project, "node_modules"));
    await fs.writeFile(path.join(project, "fixture.cjs"), [
      'const fs = require("node:fs/promises");',
      'require("./src/lib/outbound-http").request = () => { throw new Error("Network disabled in evidence fixture"); };',
      'require("./src/lib/job-url-health").checkJobUrl = async url => {',
      '  if (process.env.STOP_DURING_REVIEW) process.kill(process.pid, "SIGKILL");',
      '  return { ok: false, status: "Bad", issue: "HTTP 410", httpStatus: 410, finalUrl: url };',
      '};',
      'const link = fs.link;',
      'fs.link = async (source, target) => {',
      '  if (process.env.FAIL_REPORT_LINK && target.endsWith("-url-failures.csv")) throw new Error("Injected report publication failure");',
      '  return link(source, target);',
      '};',
    ].join("\n"));
    await fixture(root, id, [job], [exported]);
    const entry = { FileName: upload, OutputPath: path.join(dated, upload), Exists: true, SizeBytes: (await fs.stat(path.join(dated, upload))).size };
    const json = JSON.stringify([entry]);
    await fs.writeFile(path.join(dated, manifest), json);
    await fs.writeFile(path.join(dated, "gsheet-package-manifest.csv"), manifestCsv([entry]));
    await fs.cp(dated, latest, { recursive: true });

    for (const name of [checker, "jobs:gsheet-check-latest-urls", "jobs:gsheet-check-clean-urls"]) {
      await rejected(name, [], /--output-dir/);
    }
    for (const mode of ["--apply", "--apply-safe"]) await rejected(checker, [...args, mode], /paired cleanup/);
    const loose = path.join(temp, "jobs.csv");
    await fs.writeFile(loose, "URL,Title\nhttps://example.test/closed,Sample\n");
    for (const dir of [latest, path.join(dated, "nested"), path.join(root, ".candidate-fixture/previous")]) {
      await rejected(checker, ["--input", loose, "--output-dir", dir], /Protected package/);
      if (dir !== latest) await assert.rejects(fs.stat(dir), { code: "ENOENT" });
    }
    await rejected("jobs:test-gsheet-package", ["--report-dir", dated], /Protected package/);
    await rejected("jobs:review-package-evidence", ["--output-dir", dated], /Protected package/);
    await cli("jobs:review-package-evidence", ["--output-dir", path.join(temp, "derived-review")]);
    const alias = path.join(temp, "package-alias");
    await fs.symlink(dated, alias);
    await rejected(checker, ["--input", loose, "--output-dir", alias], /Unsafe directory/);
    await rejected(checker, ["--package-dir", alias, "--output-dir", reports], /symlink/);
    await rejected(checker, ["--input", loose, "--output-dir", latest + "/../" + id], /Protected package/);
    await fs.mkdir(reports);
    const target = path.join(reports, stem + "-url-review.csv");
    await fs.symlink(path.join(dated, upload), target);
    await rejected(checker, args, /symlink/);
    await fs.unlink(target);
    await fs.link(path.join(dated, upload), target);
    await rejected(checker, args, /collision|shared file/);
    await fs.unlink(target);
    const archive = path.join(temp, "saved-copy");
    await fs.cp(dated, archive, { recursive: true });
    await rejected(checker, ["--package-dir", archive, "--apply-safe"], /Protected package/);
    await rejected("jobs:employment-preview", ["--input", loose, "--output", path.join(archive, id)], /Protected package/);
    await fs.unlink(path.join(archive, manifest));
    await rejected(checker, ["--package-dir", archive, "--apply-safe"], /Protected package/);
    console.log("PASS installed defaults, direct apply modes, receipt destinations, aliases and relocated evidence.");

    const file = path.join(dated, manifest);
    await fs.unlink(file);
    await rejected(checker, args, /package run identity/);
    for (const body of ["{", "{}", JSON.stringify([entry, entry])]) {
      await fs.writeFile(file, body);
      await rejected(checker, args, /package run identity/);
    }
    await fs.writeFile(file, json.replaceAll(id, "20260102-1200"));
    await rejected(checker, args, /identities differ/);
    await rejected("jobs:gsheet-prune-clean-urls", [], /different identities/);
    await fs.writeFile(file, JSON.stringify([{ ...entry, OutputPath: path.join(temp, id, upload) }]));
    await rejected(checker, args, /package run identity/);
    await fs.writeFile(file, json);
    const latestFile = path.join(latest, upload);
    const original = await fs.readFile(latestFile, "utf8");
    await fs.writeFile(latestFile, original.replace("Technical Writer", "Technical Editor"));
    await rejected("jobs:gsheet-prune-latest-urls", [], /hashes differ/);
    await rejected("jobs:gsheet-check-latest-urls", ["--output-dir", reports], /packages differ/);
    await fs.writeFile(latestFile, original);
    await fs.writeFile(path.join(dated, stem + "-before-url-prune.csv"), original);
    await rejected("jobs:gsheet-prune-latest-urls", [], /already has URL evidence/);
    await rejected("jobs:gsheet-clean-url-artifacts", ["--apply"], /Protected package/);
    const token = await refresh.acquire(project);
    try { await rejected(checker, args, /refresh lock exists/); }
    finally { await refresh.release(project, token); }
    const disposition = path.join(root, "package-dispositions", id + ".json");
    await fs.mkdir(path.dirname(disposition));
    await fs.writeFile(disposition, "{}");
    await rejected("jobs:gsheet-prune-latest-urls", [], /has a snapshot disposition/);
    await fs.unlink(disposition);
    await withLease(database, () => rejected("jobs:gsheet-prune-latest-urls", [], /EEXIST/));
    await withMutablePackage(root, id, () => assert.rejects(withLease(database, () => {}), /EEXIST/));
    console.log("PASS missing, ambiguous and stale identity, different upload hashes, existing evidence and first-import exclusion.");

    await runtime.runHistory("build", { root, database, format: "v2" });
    const accepted = await pair();
    const history = await hash(database);
    const journal = database + ".history-operation.json";
    const journalDigest = await hash(journal);
    const operation = JSON.parse(await fs.readFile(journal));
    assert.equal(operation.state, "accepted");
    assert.ok(operation.id);
    const sources = await runtime.manifest(root);
    const snapshots = () => runtime.openRead(database, async c =>
      (await c.runAndReadAll("SELECT snapshot_id FROM snapshots ORDER BY snapshot_id")).getRowObjectsJson());
    assert.deepEqual(await snapshots(), [{ snapshot_id: id }]);
    await rejected("jobs:gsheet-prune-clean-urls", [], /already imported/);
    await rejected("jobs:gsheet-clean-url-artifacts", ["--package-dir", dated, "--apply"], /Protected package/);
    await cli("jobs:gsheet-clean-url-artifacts", ["--package-dir", dated]);
    await rejected(checker, args, /Injected report publication failure/, { FAIL_REPORT_LINK: "1" });
    assert.deepEqual(await fs.readdir(reports), []);
    await cli(checker, args);
    const summaryFile = stem + "-url-check-summary.json";
    const summary = JSON.parse(await fs.readFile(path.join(reports, summaryFile)));
    assert.deepEqual([summary.PackageRun, summary.InputSHA256, summary.TotalRows, summary.BadRows, summary.Applied],
      [id, await hash(path.join(dated, upload)), 1, 1, false]);
    assert.deepEqual((await fs.readdir(reports)).sort(), [summaryFile, stem + "-url-check-summary.md",
      stem + "-url-failures.csv", stem + "-url-review.csv"].sort());
    const firstReports = await tree(reports);
    await rejected(checker, args, /collision/);
    assert.deepEqual(await tree(reports), firstReports);
    await cli("jobs:gsheet-check-latest-urls", ["--output-dir", path.join(temp, "next-review")]);
    assert.deepEqual(await pair(), accepted);
    assert.equal(await hash(database), history);
    assert.equal(await hash(journal), journalDigest);
    assert.deepEqual(await runtime.manifest(root), sources);
    assert.deepEqual(await snapshots(), [{ snapshot_id: id }]);
    console.log("PASS imported pair, database bytes, source digests and snapshot ID preserved through separate reviews, collision and partial publication.");

    const isolated = path.join(temp, "isolated-output");
    await cli(checker, ["--input", loose, "--output-dir", isolated, "--apply-safe"]);
    assert.equal(await fs.readFile(loose, "utf8"), "URL,Title\n");
    assert.match(await fs.readFile(path.join(isolated, "jobs-before-url-prune.csv"), "utf8"), /Sample/);
    const interrupted = path.join(temp, "interrupted-review");
    await assert.rejects(cli(checker, ["--package-dir", dated, "--output-dir", interrupted], { STOP_DURING_REVIEW: "1" }));
    assert.deepEqual(await fs.readdir(interrupted), []);
    await rejected(checker, ["--package-dir", dated, "--output-dir", interrupted], /refresh lock exists/);
    assert.deepEqual(await pair(), accepted);
    assert.equal(await hash(database), history);
    assert.equal(await hash(journal), journalDigest);
    console.log("PASS isolated CSV and backup, interrupted review preserves installed evidence and retains the lock for review.");
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
