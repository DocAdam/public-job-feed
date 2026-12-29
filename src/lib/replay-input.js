const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { parseArgs } = require("node:util");
const { fromRoot } = require("./files");
const { safeDirectory } = require("./batch-maintenance");
const { requireIndependentDirectory } = require("./package-history-guard");
const { readEvidence, hash } = require("./feed-release-evidence");

function leaf(name) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_.-]*$/i.test(name)) throw new Error("Expected a single directory name: " + name);
  return name;
}

async function replayContext(args) {
  const keys = ["ats", "index", "batches-root", "output-dir", "output-name", "as-of", "titles",
    "include-review", "skip-json", "skip-csv", "curated-rows"];
  const { values } = parseArgs({ args, options: Object.fromEntries(keys.map(key => [key, { type: "string" }])) });
  for (const name of ["ats", "index", "batches-root", "output-dir", "as-of"]) {
    if (!values[name]) throw new Error("Replay requires --" + name + ". See README.md for the saved-input command.");
  }
  const generatedAt = values["as-of"];
  if (!Number.isFinite(Date.parse(generatedAt)) || new Date(generatedAt).toISOString() !== generatedAt) {
    throw new Error("--as-of requires a UTC timestamp such as 2026-12-01T00:00:00.000Z");
  }
  function flag(name, fallback) {
    if (!Object.hasOwn(values, name)) return fallback;
    if (!["true", "false"].includes(values[name])) throw new Error("Expected true or false for --" + name);
    return values[name] === "true";
  }
  const batchesRoot = path.resolve(values["batches-root"]);
  await safeDirectory(batchesRoot);
  const inputRoot = await fs.realpath(batchesRoot);
  const requested = values["output-dir"];
  if (requested.split(path.sep).includes("..")) throw new Error("Replay output cannot contain a parent traversal");
  const target = path.resolve(requested, ...(values["output-name"] ? [leaf(values["output-name"])] : []));
  await safeDirectory(path.dirname(target));
  const outputDir = path.join(await fs.realpath(path.dirname(target)), path.basename(target));
  await requireIndependentDirectory(outputDir);
  const checkout = await fs.realpath(fromRoot());
  for (let dir = outputDir; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (dir === checkout || dir === inputRoot || /[/\\]data[/\\](jobs|catalogs|config)$/i.test(dir) ||
        await fs.lstat(path.join(dir, ".git")).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; })) {
      throw new Error("Protected replay destination: " + outputDir);
    }
  }
  const context = { ats: values.ats.toLowerCase(), batchIndexPath: path.resolve(values.index), batchesRoot,
    outputDir, generatedAt, titlesPath: path.resolve(values.titles || fromRoot("data/config/job-titles.md")),
    runId: randomUUID(), includeReview: flag("include-review", true), skipJson: flag("skip-json", false),
    skipCsv: flag("skip-csv", false) };
  if (context.skipJson && context.skipCsv) throw new Error("Replay requires at least one output format");
  context.curated = async () => {
    if (!values["curated-rows"]) return { rows: [], evidence: { Mode: "omitted" } };
    if (context.ats !== "all") throw new Error("--curated-rows requires --ats all");
    const file = path.resolve(values["curated-rows"]);
    const { bytes, digest } = await readEvidence(file);
    const rows = JSON.parse(bytes);
    if (!Array.isArray(rows) || rows.some(row => row?.SourceBatch !== "curated-submission" ||
        row.ATS !== "direct-employer" || !row.CuratedSubmissionId || !row.URL || !Number.isFinite(Date.parse(row.FetchedAt))) ||
        new Set(rows.map(row => row.CuratedSubmissionId)).size !== rows.length) throw new Error("Invalid saved curated rows: " + file);
    return { rows, evidence: { Mode: "saved", File: file, SHA256: digest, RowsSHA256: hash(JSON.stringify(rows)) } };
  };
  return context;
}

module.exports = { leaf, replayContext };
