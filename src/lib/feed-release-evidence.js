const perf = require("./run-performance");
const fs = require("node:fs/promises");
const { createReadStream } = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const requestCommand = process.env.PJF_LEAF_COMMANDS === "1" ? require("./cooperative-command").requestCommand : null;
const { fromRoot } = require("./files");
const { safeDirectory } = require("./batch-maintenance");

const batchFiles = ["jobs-batch-summary.json", "jobs-batch-fetch-log.json", "public-job-feed-batch.json"];
const receiptName = "release-run-summary.json";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

const supportedAts = ["ashby", "greenhouse", "lever", "workday", "bamboohr", "icims"];

function selectBatches(index, ats) {
  if (ats !== "all" && !supportedAts.includes(ats)) throw new Error("Unsupported provider: " + ats);
  if (!Array.isArray(index) || index.some(row => !row || !["OK", "REVIEW"].includes(row.IndexStatus))) {
    throw new Error("Invalid batch index");
  }
  const rows = index.filter(row => row.IndexStatus === "OK" &&
    (ats === "all" ? supportedAts.includes(String(row.ATS).toLowerCase()) : String(row.ATS).toLowerCase() === ats));
  if (!rows.length) throw new Error("No OK batches for provider " + ats);
  return rows;
}

async function shaFile(file, onRead) {
  const digest = createHash("sha256");
  const stream = createReadStream(file);
  const endRead = perf.canonicalRead(file, stream, "verify digest");
  try {
    for await (const chunk of stream) digest.update(chunk);
    const value = digest.digest("hex");
    onRead?.(stream.bytesRead);
    endRead?.("complete");
    return value;
  } catch (error) {
    endRead?.("failed");
    throw error;
  }
}

async function regularFile(file) {
  await safeDirectory(path.dirname(file));
  if (!(await fs.lstat(file)).isFile()) throw new Error("Expected a regular input file: " + file);
}

async function readEvidence(file, expected) {
  await regularFile(file);
  const bytes = await fs.readFile(file);
  const digest = hash(bytes);
  if (expected !== undefined && digest !== expected) throw new Error("Input digest changed: " + file);
  return { bytes, digest };
}

async function processingRules(entry = "../scripts/merge-batches", onRead, readGit) {
  const modules = new Set();
  function visit(mod) {
    if (!mod || modules.has(mod.filename)) return;
    modules.add(mod.filename);
    for (const child of mod.children) visit(child);
  }
  visit(require.cache[require.resolve(entry)]);
  const files = Array.from(modules, file => path.relative(fromRoot(), file))
    .filter(file => /^(src\/|data\/config\/)/.test(file)).sort();
  const digests = {};
  for (const file of files) digests[file] = await shaFile(fromRoot(file), onRead);
  let revision = null;
  try {
    const args = ["rev-parse", "HEAD"];
    const delegated = requestCommand?.("git", args);
    if (delegated) {
      const result = await delegated;
      if (result.code === 0) revision = result.stdout.trim();
    } else if (readGit) revision = await readGit(args);
    else revision = execFileSync("git", args, { cwd: fromRoot(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (error) {
    if (error.code === "RECOVERY_REQUIRED") throw error;
    // Exported source trees have content hashes only.
  }
  return { Revision: revision, Files: digests, Node: process.version, ICU: process.versions.icu,
    TimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, Locale: Intl.DateTimeFormat().resolvedOptions().locale };
}

async function listFiles(dir, relative = "") {
  const files = [];
  for (const entry of await fs.readdir(path.join(dir, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(dir, name));
    else files.push(name);
  }
  return files.sort();
}

const requiredPublic = ["public-job-feed-latest.json", "public-job-feed-latest.csv",
  "public-job-feed-latest-summary.json", "public-job-feed-latest-summary.csv",
  "public-job-feed-deduped-top.json", "public-job-feed-deduped-top.csv",
  "public-job-feed-data-dictionary.csv", "public-job-feed-data-dictionary.md",
  "public-job-feed-summary.md", "slices/public-job-feed-slice-summary.json",
  "slices/public-job-feed-slice-summary.csv", "OPERATOR_NOTES.md", "PUBLISHING_PREP.md"];

function requiredOutputs(profile) {
  if (profile === "daily") return requiredPublic;
  if (profile !== "full") throw new Error("Invalid release profile");
  return [...requiredPublic, "public-job-feed-deduped-writer-focus.csv",
    "public-job-feed-deduped-remote-writer-focus.csv", "slices/public-job-feed-demoted-high-score.csv"];
}

function verifyRelease(jobs, runId) {
  return checkRelease(jobs, runId, false);
}

function verifyMaintainedRelease(jobs, runId) {
  return checkRelease(jobs, runId, true);
}

async function checkRelease(jobs, runId, maintained) {
  const file = path.join(jobs, "reports", receiptName);
  await regularFile(file);
  const receipt = JSON.parse(await fs.readFile(file));
  const dir = path.join(jobs, "public");
  if (receipt.State !== "VALIDATED" || !receipt.RunId || (runId && receipt.RunId !== runId) ||
      receipt.Destination !== dir || !receipt.Inputs?.Batches?.length ||
      !receipt.Inputs.IndexSHA256 || !Number.isSafeInteger(receipt.RowCount) || receipt.RowCount < 0) {
    throw new Error("Release run evidence is missing or mismatched. Run jobs:public-release for this run.");
  }
  const index = path.join(jobs, "index/batch-index.json");
  const source = await readEvidence(index);
  if (receipt.Inputs.Index !== index || (!maintained && source.digest !== receipt.Inputs.IndexSHA256)) {
    throw new Error("Release input index differs from the validated run");
  }
  const batches = maintained
    ? await require("./daily/maintenance-successor").verifyIndex(jobs, receipt, source)
    : selectBatches(JSON.parse(source.bytes), "all");
  if (batches.length !== receipt.Inputs.Batches.length || batches.some((batch, i) => {
    const saved = receipt.Inputs.Batches[i];
    return batch.BatchName !== saved?.BatchName || batch.ATS !== saved.ATS ||
      batchFiles.some(name => !/^[0-9a-f]{64}$/.test(saved.SHA256?.[name]) || saved.SHA256[name] !== batch.SourceSHA256?.[name]);
  })) throw new Error("Release batch inventory differs from the validated index");
  for (const name of requiredOutputs(receipt.Profile)) {
    if (!receipt.Outputs?.[name]) throw new Error("Missing release output evidence: " + name);
  }
  for (const [name, digest] of Object.entries(receipt.Outputs)) {
    if (path.normalize(name) !== name || path.isAbsolute(name) || name.startsWith("..")) throw new Error("Invalid release path");
    const target = path.join(dir, name);
    await regularFile(target);
    if (await shaFile(target) !== digest) throw new Error("Release output digest mismatch: " + name);
  }
  const summary = JSON.parse(await fs.readFile(path.join(dir, "public-job-feed-latest-summary.json")));
  if (summary.TotalRows !== receipt.RowCount || summary.GeneratedAt !== receipt.FeedGeneratedAt) {
    throw new Error("Release output count or timestamp mismatch");
  }
  return receipt;
}

module.exports = { supportedAts, selectBatches, batchFiles, receiptName, hash, shaFile, regularFile, readEvidence, processingRules, listFiles, requiredPublic, requiredOutputs, verifyRelease, verifyMaintainedRelease };
