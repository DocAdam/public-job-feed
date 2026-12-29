const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { exportPublicSlices } = require("./export-public-slices");
const { mergedPublicFeedHeaders, formatCsvValue } = require("../lib/job-export");
const { writeLargeCsvFile } = require("../lib/csv");
const { ensureEmploymentType } = require("../lib/employment-type");

function run(script, ...args) {
  const result = spawnSync(process.execPath, [path.join(__dirname, script), ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

async function outputPaths(dir, extension) {
  return (await fs.readdir(dir, { recursive: true })).filter(file => file.endsWith(extension)).sort();
}

async function compare(profile, label, rows, expectedCompanies = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "slice-parity-"));
  try {
    const published = path.join(root, "published");
    await fs.mkdir(published);
    const input = path.join(published, "public-job-feed-latest.json");
    await fs.writeFile(input, "[\n" + rows.map(r => JSON.stringify(r)).join(",\n") + "\n]\n");
    await writeLargeCsvFile(path.join(published, "public-job-feed-latest.csv"), rows, mergedPublicFeedHeaders, formatCsvValue);
    const staging = path.join(root, "staging");
    run("export-public-slices-streaming-dry-run.js", "--input", input, "--staging-root", staging, "--profile", profile, "--batch-size", "1");
    const dir = path.join(staging, (await fs.readdir(staging))[0]);
    const manifest = JSON.parse(await fs.readFile(path.join(dir, "manifest.json"), "utf8"));
    for (const [slice, expected] of Object.entries(expectedCompanies)) {
      const metric = manifest.Summary.metrics.find(row => row.slice_name === slice);
      assert.equal(metric?.unique_companies, expected, [profile, label, slice].join(" "));
    }
    const top = "public-job-feed-top.csv";
    await exportPublicSlices(published, { profile, writeFullSlices: profile === "full" }, manifest.StartedAt, rows.length);
    const header = (await fs.readFile(path.join(published, top), "utf8")).split("\n")[0].split(",");
    assert.deepEqual(manifest.Headers, header);
    for (const key of ["LocationMetadata", "LocationCountrySignal", "ApplyURL"]) assert.ok(!header.includes(key));
    // A stale first-row header list must not control either CSV writer.
    if (label === "later") {
      await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({ ...manifest, Headers: ["LocationMetadata"] }));
    }
    run("export-public-slices-streaming-stage-outputs.js", "--run-dir", dir);
    const staged = path.join(dir, "outputs");
    const files = (await outputPaths(published, ".csv")).filter(name => name !== "public-job-feed-latest.csv");
    assert.equal(files.length, profile === "full" ? 20 : 6);
    assert.deepEqual(await outputPaths(staged, ".csv"), files, profile + " filenames");
    for (const file of files) {
      const actual = await fs.readFile(path.join(staged, file), "utf8");
      const expected = await fs.readFile(path.join(published, file), "utf8");
      assert.equal(actual, expected, profile + " " + label + " " + file);
    }
    // Compare JSON values in row order, independent of formatting and object key order.
    const json = (await outputPaths(published, ".json")).filter(name => name !== "public-job-feed-latest.json");
    const stagedJson = (await outputPaths(staged, ".json")).filter(name => name !== "output-manifest.json");
    assert.deepEqual(stagedJson, json, profile + " JSON filenames");
    for (const file of json) {
      const actual = JSON.parse(await fs.readFile(path.join(staged, file), "utf8"));
      const expected = JSON.parse(await fs.readFile(path.join(published, file), "utf8"));
      assert.deepEqual(actual, expected, profile + " " + label + " " + file);
    }
    console.log("JSON parity", profile, label, json.length);
    const baseline = path.join(root, "baseline");
    run("export-public-slices-legacy-dedupe-baseline.js", "--run-dir", dir, "--output-dir", baseline);
    const deduped = await outputPaths(baseline, ".csv");
    assert.equal(deduped.length, profile === "full" ? 10 : 3);
    for (const file of deduped) {
      const target = profile === "full" ? file : path.join("slices", "deduped", file);
      assert.equal(await fs.readFile(path.join(baseline, file), "utf8"),
        await fs.readFile(path.join(published, target), "utf8"), "baseline " + file);
    }
    console.log("CSV parity", profile, label, files.length, deduped.length);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testCsvParity() {
  const [a, b, other] = require("../../test/streaming-public-feed.json");
  const first = { ...a, ...ensureEmploymentType(a),
    Location: "Remote - United States", WriterFitGuardrailApplied: true, WriterFitBaseScore: 92, Title: 'Writer, "API"\nTools' };
  const second = { ...b, ...ensureEmploymentType(b) };
  const optional = { ApplyURL: "https://example.test/apply", LocationCountrySignal: "US", LocationMetadata: { example: true } };
  for (const profile of ["full", "daily"]) {
    await compare(profile, "first", [{ ...optional, ...first }, second]);
    await compare(profile, "later", [first, { ...second, ...optional }]);
    await compare(profile, "absent", [first, second]);
    const unkeyed = { ...second, Company: first.Company };
    delete unkeyed.CompanyKey;
    await compare(profile, "mixed-keys", [first, unkeyed], { firehose: 1, top: 1 });
    await compare(profile, "distinct-keys", [first, { ...second, CompanyKey: "second-key" }],
      { firehose: 2, top: 2 });
    const blank = { ...first, CompanyKey: "  ", Company: "Another Co" };
    await compare(profile, "no-keys", [blank, unkeyed], { firehose: 2, top: 2 });
    // A later key changes the firehose count only. Neither top row has a key.
    await compare(profile, "late-key", [blank, unkeyed, other], { firehose: 1, top: 2 });
    await compare(profile, "empty", []);
    await compare(profile, "legacy", [a]);
    await compare(profile, "filtered-duplicate", [a, other, a]);
  }
}

if (require.main === module) testCsvParity().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { testCsvParity };
