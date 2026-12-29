const fs = require("fs/promises");
const path = require("path");
const { parseCsvRecords } = require("./csv");
const { hasExplicitUsLocation, isUsRemote, reportMatchesLocation } = require("./work-arrangement");

const timestampPattern = /^\d{8}-\d{4}$/;
const jobCsvName = "01_good_documentation_jobs.csv";
const requiredHeaders = ["Title", "Company", "Location", "Apply Link", "Work Arrangement"];

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeUrl(value) {
  return cleanText(value).toLowerCase().replace(/\/+$/, "");
}

function jobKey(row) {
  const url = normalizeUrl(row["Apply Link"]);
  return url || [row.Company, row.Title, row.Location].map(cleanText).join("|").toLowerCase();
}

function filterConfirmedUsRemote(rows, details = []) {
  return rows.filter(reportMatchesLocation(details, isUsRemote));
}

function missingRequiredHeaders(headers) {
  const actual = new Set(headers);
  return requiredHeaders.filter((header) => !actual.has(header));
}

async function readJobCsv(packageDir) {
  const filePath = path.join(packageDir, jobCsvName);
  const parsed = parseCsvRecords(await fs.readFile(filePath, "utf8"));
  const missing = missingRequiredHeaders(parsed.headers);
  if (missing.length) {
    throw new Error(`${filePath} is missing required columns: ${missing.join(", ")}`);
  }
  return { filePath, rows: parsed.rows };
}

async function readJobDetails(packageDir) {
  try {
    return parseCsvRecords(await fs.readFile(path.join(packageDir, "03_top_matches_full.csv"), "utf8")).rows;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function listTimestampedPackageDirs(packageRoot) {
  const entries = await fs.readdir(packageRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && timestampPattern.test(entry.name))
    .map((entry) => path.join(packageRoot, entry.name))
    .sort((left, right) => path.basename(right).localeCompare(path.basename(left)));
}

async function resolveSnapshots(packageRoot, currentDir = "", previousDir = "") {
  const snapshots = await listTimestampedPackageDirs(packageRoot);
  const current = currentDir ? path.resolve(currentDir) : snapshots[0];
  if (!current) throw new Error(`No timestamped package folders found in ${packageRoot}.`);

  const previous = previousDir
    ? path.resolve(previousDir)
    : snapshots.find((snapshot) => path.resolve(snapshot) !== path.resolve(current));
  if (!previous) throw new Error("At least two timestamped package folders are required.");

  return { current, previous };
}

function compareRows(currentRows, previousRows, { details, previousDetails } = {}) {
  const current = filterConfirmedUsRemote(currentRows, details);
  const previous = filterConfirmedUsRemote(previousRows, previousDetails);
  const currentByKey = new Map(current.map((row) => [jobKey(row), row]));
  const previousByKey = new Map(previous.map((row) => [jobKey(row), row]));
  const added = current.filter((row) => !previousByKey.has(jobKey(row)));
  const removed = previous.filter((row) => !currentByKey.has(jobKey(row)));
  const continuing = current.filter((row) => previousByKey.has(jobKey(row)));

  return { current, previous, added, removed, continuing };
}

function markdownLink(row) {
  const title = cleanText(row.Title) || "Untitled role";
  const company = cleanText(row.Company);
  const location = cleanText(row.Location);
  const label = [title, company].filter(Boolean).join(" — ").replace(/[\[\]]/g, "");
  const url = cleanText(row["Apply Link"]);
  return `- [${label}](${url})${location ? ` — ${location}` : ""}`;
}

function buildMarkdown({ generatedAt, currentSnapshot, previousSnapshot, comparison, currentPath, previousPath }) {
  const section = (heading, rows, emptyText) => [
    `## ${heading}`,
    "",
    ...(rows.length ? rows.map(markdownLink) : [emptyText]),
    "",
  ];
  return [
    "# Confirmed US Remote Jobs — Daily Comparison",
    "",
    `Generated: ${generatedAt}`,
    "",
    `Current package: \`${currentSnapshot}\``,
    `Previous package: \`${previousSnapshot}\``,
    `Source CSVs: \`${currentPath}\` and \`${previousPath}\``,
    "",
    "## Filter",
    "",
    "Includes Remote postings with positive US eligibility from posting-specific geography. The report checks linked detailed records when available. An older US eligibility flag alone does not qualify a posting.",
    "",
    "## Summary",
    "",
    `- Current confirmed US-remote jobs: ${comparison.current.length}`,
    `- Added since previous package: ${comparison.added.length}`,
    `- Removed since previous package: ${comparison.removed.length}`,
    `- Continuing: ${comparison.continuing.length}`,
    `- Net change: ${comparison.current.length - comparison.previous.length >= 0 ? "+" : ""}${comparison.current.length - comparison.previous.length}`,
    "",
    ...section("Added", comparison.added, "None."),
    ...section("Removed", comparison.removed, "None."),
    ...section("Current jobs", comparison.current, "None."),
  ].join("\n");
}

module.exports = {
  buildMarkdown,
  compareRows,
  filterConfirmedUsRemote,
  hasExplicitUsLocation,
  jobKey,
  jobCsvName,
  readJobCsv,
  readJobDetails,
  resolveSnapshots,
};
