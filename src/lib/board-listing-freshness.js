const fs = require("fs/promises");
const path = require("path");
const { boardKey } = require("./board-registry");
const { parseCsvRecords } = require("./csv");
const { parseRecordedTime, readPackageTimestamp } = require("./package-time");
const { packageIdentity } = require("./package-status");

const DAY = 86400000;

function observe(byBoard, key, url, date, source, generated) {
  if (!key || !url || !date || date > generated) return false;
  if (!byBoard.has(key)) byBoard.set(key, new Map());
  const listings = byBoard.get(key);
  const listing = listings.get(url) || {};
  listing[source] = Math.max(listing[source] || 0, date.getTime());
  listings.set(url, listing);
  return true;
}

async function readCsv(dir, name, required) {
  const { headers, rows } = parseCsvRecords(await fs.readFile(path.join(dir, name), "utf8"));
  if (!required.every(field => headers.includes(field))) throw new Error("Invalid listing evidence headers in " + name);
  return rows;
}

async function readPublic(byBoard, packageDir, now) {
  const generated = await readPackageTimestamp(packageDir);
  if (generated > now) return { Status: "future" };
  const [upload, details] = await Promise.all([
    readCsv(packageDir, "01_good_documentation_jobs.csv", ["Apply Link", "Last Checked"]),
    readCsv(packageDir, "03_top_matches_full.csv", ["URL", "ATS", "CatalogSlug", "FetchedAt"]),
  ]);
  const byUrl = new Map();
  for (const row of details) {
    const key = boardKey(row.ATS, row.CatalogSlug);
    const date = parseRecordedTime(row.FetchedAt);
    const prior = byUrl.get(row.URL);
    // A URL with conflicting board or observation evidence cannot identify a listing.
    if (prior === null) continue;
    if (prior && (prior.key !== key || +prior.date !== +date)) {
      byUrl.set(row.URL, null);
      continue;
    }
    byUrl.set(row.URL, { key, date });
  }
  let mapped = 0;
  for (const row of upload) {
    const url = row["Apply Link"];
    const detail = byUrl.get(url);
    const checked = parseRecordedTime(row["Last Checked"]);
    if (checked && detail?.date && Math.floor(+detail.date / 60000) === Math.floor(+checked / 60000) &&
        observe(byBoard, detail.key, url, detail.date, "public", generated)) mapped++;
  }
  return { Status: "available", Package: path.basename(packageDir), GeneratedAt: generated.toISOString(), Rows: upload.length, Mapped: mapped };
}

async function readConsumer(byBoard, consumerFile, now) {
  const data = JSON.parse(await fs.readFile(consumerFile, "utf8"));
  const generated = parseRecordedTime(data.generatedAt);
  const feed = parseRecordedTime(data.source?.feedGeneratedAt);
  if (data.schemaVersion !== 1 || !generated || !feed || feed > generated || !Array.isArray(data.jobs)) {
    throw new Error("Invalid Job Finder export");
  }
  if (generated > now) return { Status: "future" };
  let mapped = 0;
  for (const row of data.jobs) {
    if (row && observe(byBoard, boardKey(row.ats, row.catalogSlug), row.url, parseRecordedTime(row.fetchedAt), "finder", feed)) mapped++;
  }
  return { Status: "available", GeneratedAt: generated.toISOString(), Rows: data.jobs.length, Mapped: mapped };
}

async function readListingEvidence({ packageRoot, packageDir, consumerFile, now }) {
  const byBoard = new Map();
  const asOf = new Date(now);
  if (!Number.isFinite(+asOf)) throw new Error("Invalid selection time");
  async function optional(read) {
    try { return await read(); }
    catch (error) {
      return { Status: (error.cause || error).code === "ENOENT" ? "missing" : "unavailable", Detail: error.message };
    }
  }
  const GoodDocJobs = await optional(async () => {
    const dir = packageDir || path.join(packageRoot, await packageIdentity(path.join(packageRoot, "latest"), { packageRoot }));
    return readPublic(byBoard, dir, asOf);
  });
  const JobFinder = await optional(() => readConsumer(byBoard, consumerFile, asOf));
  return { byBoard, sources: { GoodDocJobs, JobFinder } };
}

function boardListingCounts(listings, lastSuccess, now, staleDays) {
  const counts = { Relevant: 0, Stale: 0, Older7: 0, Older14: 0, StalePublic: 0, StaleFinder: 0, Oldest: Infinity };
  for (const listing of listings?.values() || []) {
    // A later accepted board success supersedes the saved export. Failed retries do not.
    const checked = Math.max(listing.public || 0, listing.finder || 0);
    if (checked < lastSuccess || checked > now) continue;
    counts.Relevant++;
    const age = (now - checked) / DAY;
    if (age > 7) counts.Older7++;
    if (age > 14) counts.Older14++;
    if (age <= staleDays) continue;
    counts.Stale++;
    if (listing.public && listing.public >= lastSuccess) counts.StalePublic++;
    if (listing.finder && listing.finder >= lastSuccess) counts.StaleFinder++;
    counts.Oldest = Math.min(counts.Oldest, checked);
  }
  return counts;
}

module.exports = { readListingEvidence, boardListingCounts, DAY };
