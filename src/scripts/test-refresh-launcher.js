const assert = require("assert/strict");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { randomUUID } = require("crypto");
const { promisify } = require("util");
const { fromRoot } = require("../lib/files");
const { parseCsvRecords } = require("../lib/csv");
const { checkReportedOutputs, reportedFiles, urlFailurePath } = require("../lib/refresh-output-paths");
const exec = promisify(execFile);

// The regression runner already restricts this test in a sandbox. Connect the
// real controller protocol to a private stand-in without nesting sandboxes.
async function runControllerFixture(launcher, args, stageNames) {
  const fs = require("node:fs");
  const { spawn } = require("node:child_process");
  const { runShellController } = require("./cooperative-shell");
  const log = process.env.TEST_COMMAND_LOG;
  fs.writeFileSync(process.env.TEST_ARGUMENTS, JSON.stringify(args));
  const stages = stageNames.map(name => ({
    name,
    run() {
      fs.appendFileSync(log, name + "\n");
      return name === process.env.TEST_FAIL_STAGE ? 7 : 0;
    },
  }));
  const owner = {
    verify() {},
    fail(error) { return error; },
    cancelActive() {},
    leaf({ command, args, pipes, attach, stdout, stderr, env }) {
      return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
          env, stdio: ["ignore", "pipe", "pipe", ...pipes], timeout: 5000,
        });
        let fault;
        attach(child, error => { fault ||= error; child.kill(); });
        child.stdout.on("data", stdout);
        child.stderr.on("data", stderr);
        child.once("error", reject);
        child.once("close", (code, signal) => {
          if (fault || signal) reject(fault || new Error(signal));
          else resolve({ exit: { code } });
        });
      });
    },
  };
  const code = await runShellController(owner, launcher, stages, { PATH: "/usr/bin:/bin" });
  fs.appendFileSync(log, "controller closed\n");
  return code;
}

async function checkLauncher() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "feed launcher test-"));
  const stageNames = [
    "start", "maintain", "release", "consumer", "package", "cleanup", "regional",
    "regression", "validate", "dashboard-sync", "history", "finalize",
  ];
  try {
    for (const dir of ["bin", "src/scripts", "src/lib", "launchers"]) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
    }
    for (const file of ["src/scripts/refresh-ownership-pilot.js", "src/lib/cooperative-shell.js"]) {
      await fs.copyFile(fromRoot(file), path.join(root, file));
    }
    await fs.writeFile(path.join(root, "src/lib/ordinary-refresh.js"), `
      const run = ${runControllerFixture};
      exports.runOrdinary = (launcher, args) => run(launcher, args, ${JSON.stringify(stageNames)});
    `);
    const source = await fs.readFile(fromRoot("launchers", "Refresh Job Feed.command"), "utf8");
    const fixture = source.replace(/^PROJECT_DIR=.*$/m, `PROJECT_DIR="${root}"`)
      .replace(/^export PATH=.*$/m, `export PATH="${root}/bin:$PATH"`);
    const launcher = path.join(root, "launchers", "Refresh Job Feed.command");
    await fs.writeFile(launcher, fixture);
    await fs.writeFile(path.join(root, "bin", "open"), [
      "#!/bin/bash", 'printf "open\t%s\n" "$1" >> "$TEST_COMMAND_LOG"', "",
    ].join("\n"), { mode: 0o755 });
    const log = path.join(root, "commands.log");
    const invocation = path.join(root, "arguments.json");
    const env = { ...process.env, TEST_COMMAND_LOG: log, TEST_ARGUMENTS: invocation };
    const argumentsWithSpaces = ["test argument with spaces"];
    const launch = (failure = "") => exec("/bin/bash", [launcher, ...argumentsWithSpaces], {
      env: { ...env, TEST_FAIL_STAGE: failure }, timeout: 15000,
    });
    const calls = async () => (await fs.readFile(log, "utf8")).trimEnd().split("\n");
    const latest = path.join(root, "data/jobs/gsheet-package/latest");
    const complete = await launch();
    assert.deepEqual(JSON.parse(await fs.readFile(invocation, "utf8")), argumentsWithSpaces);
    assert.deepEqual(await calls(), [...stageNames, "controller closed", "open\t" + latest]);
    assert.match(complete.stdout, /Public Job Feed Refresh/);
    assert.ok(complete.stdout.includes(`Google Sheets package: ${latest}`));
    assert.match(complete.stdout, /Refresh complete\.[\s\S]*Done\./);
    for (const failure of ["release", "cleanup", "validate", "dashboard-sync"]) {
      await fs.writeFile(log, "");
      await assert.rejects(launch(failure), error => {
        assert.equal(error.code, 7);
        assert.match(error.stderr, /Refresh stopped\. Review .*refresh-job-feed-status\.md/);
        assert.doesNotMatch(error.stdout, /Refresh complete/);
        return true;
      });
      assert.deepEqual(await calls(), [...stageNames.slice(0, stageNames.indexOf(failure) + 1), "controller closed"]);
    }
    await assert.rejects(exec("/bin/bash", [launcher, "--ordinary-controller"], { env, timeout: 5000 }),
      error => error.code === 70);
    const wrapperPath = fromRoot("launchers", "Refresh Job Feed.desktop-wrapper.sh");
    const wrapper = await fs.readFile(wrapperPath, "utf8");
    const configuredProject = source.match(/^PROJECT_DIR="([^"]+)"$/m)?.[1];
    assert.ok(configuredProject && path.isAbsolute(configuredProject));
    const configuredLauncher = path.join(configuredProject, "launchers", "Refresh Job Feed.command");
    assert.ok(wrapper.includes(`exec /bin/bash "${configuredLauncher}" "$@"`));
    await exec("/bin/bash", ["-n", wrapperPath]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  await checkLauncher();
  await checkPackagePublication();
  await checkPackagePublication({ interrupt: true });
  console.log("Refresh controller and package publication tests passed; no live refresh ran.");
}

async function checkPackagePublication({ interrupt = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "feed-package-test-"));
  const packageRoot = path.join(root, "data/jobs/gsheet-package");
  const latest = path.join(packageRoot, "latest");
  const shortlist = path.join(root, "data/jobs/public/public-job-feed-deduped-top.json");
  const upload = "01_good_documentation_jobs.csv";
  const log = path.join(root, "commands.log");
  const file = (name) => path.join(root, name);
  async function create(name, body, mode) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), body, { mode });
  }
  const exists = (filename) => fs.access(filename).then(() => true, () => false);
  const manifest = async (directory) => JSON.parse(await fs.readFile(path.join(directory, "gsheet-package-manifest.json"), "utf8"));
  const packageId = async () => path.basename(path.dirname((await manifest(latest)).find((row) => row.FileName === upload).OutputPath));
  const snapshot = async (directory = latest) => Object.fromEntries(await Promise.all(
    (await fs.readdir(directory)).sort().map(async (name) => [name, await fs.readFile(path.join(directory, name))]),
  ));
  const job = (number) => ({
    Title: number === 0 ? "=1+1, résumé\nSecond line" : `Synthetic writer ${number}`,
    Company: "Example", ATS: "greenhouse", Location: "Remote", RemoteStatus: "Remote",
    DatePosted: "2026-06-10", FetchedAt: new Date().toISOString(),
    WriterFitScore: number === 0 ? -7 : 80, URL: `https://example.test/job-${number}`,
  });
  const rows = Array.from({ length: 27 }, (_, index) => job(index));
  const preload = file("fixture-preload.js");
  const env = { ...process.env, PATH: `${file("bin")}:${process.env.PATH}`,
    TEST_COMMAND_LOG: log, TEST_FAILURE: "",
    NODE_OPTIONS: `--require=${preload}` };
  delete env.FEED_REFRESH_TOKEN;
  delete env.FEED_RUN_ID;
  const run = (program, args, overrides = {}) => exec(program, args, {
    cwd: root, env: { ...env, ...overrides }, timeout: 20000, maxBuffer: 1024 * 1024,
  });
  const packageScript = "src/scripts/build-gsheet-package.js";
  const buildAndCleanCandidate = async (runId, failure = "") => {
    const lock = require("../lib/feed-refresh-lock");
    const token = await lock.acquire(root);
    const identity = { FEED_RUN_ID: runId, FEED_REFRESH_TOKEN: token, TEST_FAILURE: failure };
    try {
      await run(process.execPath, ["fixture-release.cjs"], identity);
      await run(process.execPath, [packageScript, "--profile", "daily", "--stage-for-refresh"], identity);
      await run(process.execPath, [packageScript, "--clean-and-promote", "--stage-for-refresh"], identity);
    } finally {
      await lock.release(root, token);
    }
  };
  try {
    await create("package.json", await fs.readFile(fromRoot("package.json")));
    for (const directory of ["src/lib", "src/config"]) {
      await fs.cp(fromRoot(directory), file(directory), { recursive: true });
    }
    if (await exists(fromRoot("data/config"))) {
      await fs.mkdir(file("data/config"), { recursive: true });
      for (const reference of require("../lib/work-arrangement").referenceFiles) {
        await fs.copyFile(fromRoot(reference), file(reference));
      }
    }
    for (const name of ["build-gsheet-package", "check-gsheet-url-health", "test-gsheet-package", "validate-refresh-output"]) {
      await create(`src/scripts/${name}.js`, await fs.readFile(fromRoot(`src/scripts/${name}.js`)));
    }
    await create("bin/npm", [
      "#!/bin/bash", "set -e",
      'printf "%s\\n" "$*" >> "$TEST_COMMAND_LOG"',
      'case "$2" in',
      'jobs:crawl-coverage) exit 0 ;;',
      'jobs:test-gsheet-package) shift 3; exec node src/scripts/test-gsheet-package.js "$@" ;;',
      '*) printf "Unexpected package subprocess: %s\\n" "$*" >&2; exit 2 ;;',
      'esac', "",
    ].join("\n"), 0o755);
    // Supply matching producer evidence for each independent package control.
    await create("fixture-release.cjs", `
      const fs = require("node:fs/promises"), path = require("node:path");
      const { randomUUID } = require("node:crypto");
      const { batchFiles, hash, listFiles, requiredPublic, shaFile } = require("./src/lib/feed-release-evidence");
      async function main() {
        const jobs = path.resolve("data/jobs"), dir = path.join(jobs, "public");
        const date = new Date().toISOString();
        for (const name of [...requiredPublic, "slices/public-job-feed-demoted-high-score.csv"]) {
          const target = path.join(dir, name);
          await fs.mkdir(path.dirname(target), { recursive: true });
          try { await fs.writeFile(target, "Synthetic source fixture", { flag: "wx" }); }
          catch (e) { if (e.code !== "EEXIST") throw e; }
        }
        await fs.writeFile(path.join(dir, "public-job-feed-latest-summary.json"), JSON.stringify({ GeneratedAt: date, TotalRows: 27 }));
        const index = path.join(jobs, "index/batch-index.json");
        await fs.mkdir(path.dirname(index), { recursive: true });
        const evidence = { ATS: "greenhouse", BatchName: "fixture", SHA256: Object.fromEntries(batchFiles.map(name => [name, hash(name)])) };
        await fs.writeFile(index, JSON.stringify([{ ATS: evidence.ATS, BatchName: evidence.BatchName, IndexStatus: "OK", SourceSHA256: evidence.SHA256 }]));
        const outputs = {};
        for (const name of await listFiles(dir)) outputs[name] = await shaFile(path.join(dir, name));
        await fs.writeFile(path.join(jobs, "reports/release-run-summary.json"), JSON.stringify({
          RunId: process.env.FEED_RUN_ID || randomUUID(), State: "VALIDATED", Destination: dir,
          Inputs: { Index: index, IndexSHA256: await shaFile(index), Batches: [evidence] },
          Profile: "full", FeedGeneratedAt: date, RowCount: 27, Outputs: outputs }));
      }
      main().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    await create("fixture-preload.js", [
      'const fs = require("node:fs/promises"), path = require("node:path");',
      'const originalRename = fs.rename;',
      'const failure = process.env.TEST_FAILURE;',
      'const clean = process.argv.includes("--clean-and-promote");',
      'require("./src/lib/outbound-http").request = () => { throw new Error("Network disabled in publication fixture"); };',
      'if (clean || process.argv[1]?.endsWith("check-gsheet-url-health.js")) {',
      '  require("./src/lib/job-url-health").checkJobUrl = async (url) => {',
      '    if (failure === "cleanup") throw new Error("Injected URL cleanup failure");',
      '    const closed = url.endsWith("/job-26");',
      '    return { ok: !closed, status: closed ? "Bad" : "Good", issue: closed ? "HTTP 410" : "", finalUrl: url };',
      '  };',
      '  const originalWrite = fs.writeFile;',
      '  fs.writeFile = async (target, ...args) => {',
      '    await originalWrite(target, ...args);',
      '    if (!path.basename(String(target)).startsWith(".01_good_documentation_jobs-url-check-summary.md.")) return;',
      '    const directory = path.dirname(target);',
      '    if (failure === "spreadsheet") {',
      '      const file = path.join(directory, "01_good_documentation_jobs.csv");',
      '      const body = await fs.readFile(file, "utf8");',
      "      await originalWrite(file, body.replace(\"'=1+1\", \" =1+1\"));",
      '    }',
      '    if (failure === "metadata") await originalWrite(path.join(directory, "public-schema.json"), "{}");',
      '  };',
      '}',
      'if (clean) fs.rename = async (source, dest) => {',
      '  const latest = path.join(process.cwd(), "data/jobs/gsheet-package/latest");',
      '  if (failure === "interrupt" && source === latest) {',
      '    await originalRename(source, dest); process.kill(process.pid, "SIGKILL");',
      '  }',
      '  if (failure === "before-move" && source === latest) throw new Error("Injected move failure");',
      '  if (dest === latest && source !== latest) {',
      '    const restore = path.basename(path.dirname(source)) === "previous";',
      '    if (!restore && ["install", "restore"].includes(failure)) throw new Error("Injected install failure");',
      '    if (restore && failure === "restore") throw new Error("Injected restore failure");',
      '  }',
      '  return originalRename(source, dest);',
      '};',
    ].join("\n"));
    for (const name of reportedFiles) {
      if (!name.includes("/gsheet-package/")) await create(name, "fixture\n");
    }
    for (const name of ["public-job-feed-latest.csv", "public-job-feed-deduped-top.csv", "public-job-feed-deduped-remote-writer-focus.csv",
      "public-job-feed-deduped-writer-focus.csv", "public-job-feed-summary.md", "OPERATOR_NOTES.md", "PUBLISHING_PREP.md"]) {
      await create(`data/jobs/public/${name}`, "Synthetic source\n");
    }
    await fs.writeFile(shortlist, JSON.stringify(rows));
    await create("data/jobs/reports/company-coverage.json", JSON.stringify([{
      Company: "Example", ATS: "greenhouse", LastChecked: rows[0].FetchedAt,
      JobsFound: 27, LastFetchError: "=1+1",
    }]));
    await run(process.execPath, ["fixture-release.cjs"]);
    await run(process.execPath, [packageScript]);
    let priorId = await packageId();
    let prior = await snapshot();
    if (interrupt) {
      const datedBefore = await snapshot(path.join(packageRoot, priorId));
      const clean = () => run(process.execPath, [packageScript, "--clean-and-promote"], { TEST_FAILURE: "interrupt" });
      await assert.rejects(clean(), error => error.signal === "SIGKILL");
      const names = (await fs.readdir(packageRoot)).filter(name => name.startsWith(".candidate-cleanup-"));
      assert.equal(names.length, 1);
      const recovery = path.join(packageRoot, names[0]);
      assert.equal(await exists(latest), false);
      assert.deepEqual(await snapshot(path.join(recovery, "previous/latest")), prior);
      assert.deepEqual(await snapshot(path.join(recovery, "previous", priorId)), datedBefore);
      const cleaned = await fs.readFile(path.join(packageRoot, priorId, upload));
      assert.equal(parseCsvRecords(cleaned.toString()).rows.length, 26);
      assert.deepEqual(await fs.readFile(path.join(recovery, "latest", upload)), cleaned);
      assert.ok(await exists(file("data/jobs/history/jobs-history.duckdb.history-lock")));
      await assert.rejects(clean(), /refresh lock exists/);
      console.log("PASS process killed between package renames: both prior copies, staged latest and locks preserved.");
      return;
    }
    assert.ok(await exists(path.join(packageRoot, "latest-clean")));
    assert.ok(await exists(path.join(packageRoot, "top-matches-only/top_matches_simple_with_formula.csv")));
    assert.equal((await fs.lstat(path.join(latest, "06_full_firehose.csv"))).isSymbolicLink(), false);
    assert.equal(parseCsvRecords(prior[upload].toString()).rows.length, 27);
    const checkReport = file("package-test-reports");
    const checkLatest = () => run(process.execPath, ["src/scripts/test-gsheet-package.js",
      "--package-dir", latest, "--report-dir", checkReport]);
    await checkLatest();
    await run(process.execPath, [packageScript, "--clean-and-promote"]);
    prior = await snapshot();
    assert.equal(parseCsvRecords(prior[upload].toString()).rows.length, 26);
    const priorTimestamped = await snapshot(path.join(packageRoot, priorId));
    assert.equal(JSON.parse(prior["public-schema.json"]).tableRange, "A1:P27");
    for (const [failure, diagnostic] of [
      ["builder", /expected a finite number/],
      ["cleanup", /Injected URL cleanup failure/],
      ["spreadsheet", /invalid literal-text representation/],
      ["metadata", /Package manifest size mismatch/],
      ["before-move", /Injected move failure.*Prior package restored or untouched/s],
      ["install", /Injected install failure.*Prior package restored or untouched/s],
    ]) {
      await fs.writeFile(log, "");
      await fs.writeFile(shortlist, JSON.stringify(failure === "builder" ? [{ ...rows[0], WriterFitScore: "=1+1" }] : rows));
      const runId = randomUUID();
      await assert.rejects(buildAndCleanCandidate(runId, failure),
        error => error.code === 1 && diagnostic.test(error.stderr + error.stdout));
      assert.equal(await packageId(), priorId);
      assert.deepEqual(await snapshot(), prior);
      assert.deepEqual(await snapshot(path.join(packageRoot, priorId)), priorTimestamped);
      const stage = path.join(packageRoot, `.candidate-${runId}`);
      assert.equal(await exists(stage), true);
      assert.equal(await exists(path.join(stage, "cleanup-started")), failure !== "builder");
    }
    await fs.writeFile(log, "");
    await buildAndCleanCandidate(randomUUID());
    const accepted = await snapshot();
    const acceptedRows = parseCsvRecords(accepted[upload].toString()).rows;
    assert.equal(acceptedRows.length, 26);
    assert.equal(acceptedRows.find((row) => row["Apply Link"].endsWith("/job-0")).Title, "'=1+1, résumé\nSecond line");
    assert.equal(JSON.parse(accepted["public-schema.json"]).tableRange, "A1:P27");
    assert.equal(JSON.parse(accepted["employment-type-coverage.json"]).public.denominator, 26);
    assert.equal(parseCsvRecords(accepted["02_company_coverage.csv"].toString()).rows[0]["Fetch Notes"], "'=1+1");
    const acceptedId = await packageId();
    assert.deepEqual(accepted[upload], await fs.readFile(path.join(packageRoot, acceptedId, upload)));
    assert.equal((await fs.lstat(path.join(latest, "06_full_firehose.csv"))).isSymbolicLink(), true);
    const validators = (await fs.readFile(log, "utf8")).split("\n").filter(line => line.startsWith("run jobs:test-gsheet-package "));
    assert.equal(validators.length, 3);
    await checkLatest();
    const reportTime = new Date().toISOString();
    const remoteReport = JSON.stringify({ CurrentSnapshot: acceptedId, GeneratedAt: reportTime });
    await create("data/jobs/reports/us-remote-daily-report.json", remoteReport);
    await create("data/jobs/reports/international-remote-daily-report.json", remoteReport);
    await create("data/jobs/trends/latest/trend-manifest.json", remoteReport);
    await create("data/jobs/reports/all-remote-daily-report.md", `Generated: ${reportTime}\nPackages: ${acceptedId} (current)\n`);
    await create("data/jobs/public/public-job-feed-latest-summary.json", JSON.stringify({ GeneratedAt: reportTime, TotalRows: 27 }));
    await create("data/jobs/consumers/job-finder/latest.json", JSON.stringify({
      source: { feedGeneratedAt: reportTime }, summary: { scannedRows: 27 },
    }));
    await run(process.execPath, ["src/scripts/validate-refresh-output.js"]);
    const outputValidation = JSON.parse(await fs.readFile(file("data/jobs/reports/refresh-output-validation.json"), "utf8"));
    assert.equal(outputValidation.Status, "PASS");
    assert.equal(outputValidation.PackageRun, acceptedId);
    await checkReportedOutputs(root);
    const urlReport = path.join(packageRoot, acceptedId, "01_good_documentation_jobs-url-failures.csv");
    await fs.mkdir(path.join(packageRoot, "20990101-0000"));
    assert.equal(await urlFailurePath(packageRoot), urlReport);
    const regionalReport = file("data/jobs/reports/us-remote-daily-report.md");
    for (const [target, check] of [[regionalReport, () => checkReportedOutputs(root)],
      [urlReport, () => urlFailurePath(packageRoot)]]) {
      await fs.rename(target, target + ".held");
      try { await assert.rejects(check, { code: "ENOENT", path: target }); }
      finally { await fs.rename(target + ".held", target); }
    }
    await fs.writeFile(log, "");
    const runId = randomUUID();
    await assert.rejects(buildAndCleanCandidate(runId, "restore"),
      error => error.code === 1 && /Recovery incomplete/.test(error.stderr));
    const stage = path.join(packageRoot, `.candidate-${runId}`);
    assert.equal(await exists(latest), false);
    assert.deepEqual(await snapshot(path.join(stage, "previous/latest")), accepted);
    assert.ok(await exists(path.join(stage, "latest", upload)));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
