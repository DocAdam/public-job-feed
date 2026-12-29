const { reviewIssue, reviewLink, savedReview } = require("../lib/url-review-links");
const fs = require("fs/promises");
const path = require("path");
const { parseCsvRecords, rowsToCsv } = require("../lib/csv");
const { fromRoot, writeJsonFile, writeTextFile } = require("../lib/files");
const { requireIndependentDirectory, writableFile } = require("../lib/package-history-guard");
const { packageIdentity } = require("../lib/package-status");
const { checkJobUrl } = require("../lib/job-url-health");
const { urlOutcome } = require("../lib/url-check-outcomes");

function submissionStatus(role, rows, health, intake, feedGeneratedAt) {
  if (!role) return null;
  const submission = intake?.Submissions?.find(item => item.URL === role.URL);
  const entry = health?.Entries?.find(item => (submission && item.Id === submission.Id) || item.VerifiedURL === role.URL || item.VerifiedURL === reviewLink(role.URL));
  const sourceStatus = !entry ? "NOT_CHECKED" : !health.GeneratedAt || !feedGeneratedAt || health.GeneratedAt !== feedGeneratedAt ? "PREVIOUS_CHECK"
    : entry.UsedLastVerifiedRecord ? "CACHED_FALLBACK" : entry.Included && entry.HTTPStatus === 200 ? "VERIFIED"
    : entry.Status !== "APPROVED" ? "NOT_APPROVED" : "FAILED";
  return { URL: reviewLink(role.URL), Title: role.Title, Company: role.Company, SourceStatus: sourceStatus, SourceCheckedAt: health?.GeneratedAt || null,
    PackageStatus: rows.some(row => row["Apply Link"] === role.URL) ? "INCLUDED" : "NOT_INCLUDED" };
}

function reviewQueue(rows, checks, now = Date.now()) {
  const byUrl = new Map(checks.map((row) => [row["Apply Link"], row]));
  return rows.flatMap((row) => {
    const previous = savedReview(byUrl, row["Apply Link"]);
    const lastChecked = Date.parse(String(row["Last Checked"] || "").replace(" UTC", "Z").replace(" ", "T"));
    const age = Number.isFinite(lastChecked) ? (now - lastChecked) / 86400000 : null;
    const ageBand = age === null ? "UNKNOWN" : age > 14 ? "OVER_14_DAYS" : age > 7 ? "OVER_7_DAYS" : "CURRENT";
    const stale = ageBand !== "CURRENT";
    const outcome = urlOutcome(previous);
    const uncertain = outcome !== "passed";
    if (!stale && !uncertain) return [];
    return [{
      Title: row.Title, Company: row.Company, Source: row.Source,
      ApplyLink: row["Apply Link"], BoardLastChecked: row["Last Checked"], BoardAgeBand: ageBand,
      ReviewReason: [stale ? "BOARD_CHECK_OLD_OR_UNKNOWN" : "", uncertain ? "URL_CHECK_UNCERTAIN" : ""].filter(Boolean).join("|"),
      UrlCheckOutcome: outcome, PreviousUrlCheckedAt: previous?.UrlCheckCheckedAt || "",
      PreviousUrlStatus: previous?.UrlCheckStatus || "NOT_RECORDED",
      PreviousUrlIssue: reviewIssue(previous),
      UrlCheckedAt: previous?.UrlCheckCheckedAt || "", UrlStatus: previous?.UrlCheckStatus || "NOT_CHECKED",
      HttpStatus: previous?.UrlCheckHttpStatus || "", UrlIssue: reviewIssue(previous),
      JobOpenStatus: "UNVERIFIED", Action: "Review source job details; preserve the saved board check date.",
    }];
  });
}

function applyCheck(row, check) {
  const outcome = urlOutcome(check);
  return { ...row, UrlCheckOutcome: outcome, UrlCheckedAt: check.checkedAt, UrlStatus: check.status, HttpStatus: check.httpStatus,
    UrlIssue: check.issue, FinalUrl: check.finalUrl,
    // URL health does not establish exact role identity or a working application.
    JobOpenStatus: "UNVERIFIED",
    Action: outcome === "confirmedInvalid" ? "Review confirmed invalid-link evidence before the next package cleanup."
      : outcome === "passed" ? "URL check passed; inspect role identity and application evidence."
      : "Access or URL evidence remains uncertain; retain for review.",
  };
}

function applyUserReview(row, reviews, packageRun) {
  const matches = reviews.filter(item => item.ApplyLink === row.ApplyLink)
    .sort((a, b) => (Date.parse(b.ReviewedAt) || 0) - (Date.parse(a.ReviewedAt) || 0));
  const current = matches.find(item => item.PackageRun === packageRun);
  const review = current || matches[0];
  if (!review) return { ...row, UserReviewStatus: "NOT_REVIEWED", UserReviewedAt: "", UserReviewNote: "", FlagForWritingReview: false };
  const flag = Boolean(matches.find(item => typeof item.FlagForWritingReview === "boolean")?.FlagForWritingReview);
  const closed = review.Status === "USER_CONFIRMED_CLOSED" && (!review.PackageRun || current);
  const action = flag ? "Flag role fit: loan-documentation review, not writing."
    : closed ? "User confirmed this role is inactive; exclude at the next safe URL cleanup."
    : !current ? `Previously reviewed on ${review.ReviewedAt || "unknown date"}; current status unverified.`
    : review.Status === "USER_REPORTED_OUTAGE" ? "Temporary outage reported by user; keep for a later check."
    : "User opened the job posting; no link issue flagged for this package.";
  return { ...row, UserReviewStatus: current || closed ? review.Status : "PREVIOUS_REVIEW",
    PreviousUserReviewStatus: review.Status, UserReviewPackage: review.PackageRun || "",
    UserReviewedAt: review.ReviewedAt, UserReviewNote: review.Note, FlagForWritingReview: flag,
    JobOpenStatus: closed ? "USER_CONFIRMED_CLOSED"
      : current && review.Status === "USER_CONFIRMED_OPEN" ? review.Status : row.JobOpenStatus,
    Action: action };
}

function reviewSources(project, id) {
  const base = path.join(project, "data/jobs/gsheet-package");
  return {
    manifest: path.join(base, "latest/gsheet-package-manifest.json"),
    jobs: path.join(base, "latest/01_good_documentation_jobs.csv"),
    urlReview: path.join(base, id, "01_good_documentation_jobs-url-review.csv"),
    userReview: path.join(project, "data/config/package-user-reviews.json"),
    health: path.join(project, "data/jobs/reports/curated-submissions-health.json"),
    intake: path.join(project, "data/config/curated-submissions.json"),
    feed: path.join(project, "data/jobs/public/public-job-feed-latest-summary.json"),
  };
}

async function loadReview(sources, read) {
  async function optional(key, parse, fallback) {
    try { return parse(await read(sources[key])); }
    catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
  }
  const csvRows = text => parseCsvRecords(text).rows;
  const userReview = await optional("userReview", JSON.parse, { Reviews: [] });
  const rows = csvRows(await read(sources.jobs));
  const checks = await optional("urlReview", csvRows, []);
  const [health, intake, feed] = await Promise.all(["health","intake","feed"].map(key => optional(key, JSON.parse, null)));
  return {rows,checks,userReview,health,intake,feed};
}

async function buildReview({rows,checks,userReview,health,intake,feed}, sources, id, live, generatedAt) {
  const now = generatedAt ? Date.parse(generatedAt) : undefined;
  const submittedRole = submissionStatus(userReview.NewRole, rows, health, intake, feed?.GeneratedAt);
  const queue = reviewQueue(rows, checks, now);
  const queuedUrls = new Set(queue.map((row) => row.ApplyLink));
  for (const row of rows) {
    const manual = userReview.Reviews.find((item) => item.ApplyLink === row["Apply Link"] &&
      (item.FlagForWritingReview || ((!item.PackageRun || item.PackageRun === id) && item.Status === "USER_CONFIRMED_CLOSED")));
    if (manual && !queuedUrls.has(row["Apply Link"])) {
      queue.push({ ...reviewQueue([row], [], now)[0], ReviewReason: "USER_REVIEW" });
      queuedUrls.add(row["Apply Link"]);
    }
  }
  const results = [];
  // Bound this diagnostic check. It never changes package rows or board state.
  if (live && queue.length > 50) throw new Error(`Review has ${queue.length} rows; split it before live checks (limit 50).`);
  for (let index = 0; index < queue.length; index += 4) {
    results.push(...await Promise.all(queue.slice(index, index + 4).map(async (row) =>
      live ? applyCheck(row, await checkJobUrl(row.ApplyLink, { timeoutMs: 15000 })) : row)));
  }
  for (let index = 0; index < results.length; index += 1) {
    const row = applyUserReview(results[index], userReview.Reviews, id);
    const blocked = [row.UrlStatus, row.PreviousUrlStatus].some(status => ["Policy Rejected", "Invalid URL"].includes(status));
    results[index] = { ...row, ApplyLink: reviewLink(row.ApplyLink, blocked) };
  }
  return { GeneratedAt: generatedAt ?? new Date().toISOString(), PackageRun: id, LiveChecks: live,
    SubmittedRole: submittedRole,
    SourceReview: sources.urlReview, UserReviewSource: sources.userReview,
    WritingReviewRows: results.filter((row) => row.FlagForWritingReview).length,
    InputRows: rows.length, ReviewRows: results.length, Rows: results };
}

function renderReview(report) {
  const {Rows:results, PackageRun:id, SubmittedRole:submittedRole, LiveChecks:live} = report;
  const csv = rowsToCsv(Object.keys(results[0] || { Title: "", ApplyLink: "" }), results);
  const md = [
    "# Package evidence review", "", `Generated: ${report.GeneratedAt}`, `Package run: ${id}`, "",
    "Derived review. Board check dates are unchanged. URL results do not confirm that a job is open.", "",
    "User browser observations are recorded separately from automated URL checks. Open-page observations apply to the named package; outage reports do not establish closure.", "",
    `- Input rows: ${report.InputRows}`, `- Review rows: ${results.length}`, `- Live URL checks: ${live}`, "",
    `- Roles flagged for writing review: ${report.WritingReviewRows}`, "",
    ...(submittedRole ? [`Submitted role: [${submittedRole.Title} — ${submittedRole.Company}](${submittedRole.URL}). Source: ${submittedRole.SourceStatus} (checked ${submittedRole.SourceCheckedAt || "unknown"}). Package ${id}: ${submittedRole.PackageStatus}.`, ""] : []),
    "## Board freshness review", "",
    "Age bands are exclusive. A row can also have uncertain URL evidence; it is counted once in the review total.", "",
    ...["OVER_7_DAYS", "OVER_14_DAYS", "UNKNOWN"].map(band => `- ${band}: ${results.filter(row => row.BoardAgeBand === band).length}`), "",
    ...results.filter(row => row.BoardAgeBand !== "CURRENT").map(row => `- ${row.BoardAgeBand}: [${row.Title}](${row.ApplyLink}) — ${row.Company}; board check ${row.BoardLastChecked || "unknown"}.`), "",
    "## All review rows", "",
    "| Company | Title | Board last checked | Automated URL status | HTTP | User review | Action |", "| --- | --- | --- | --- | --- | --- | --- |",
    ...results.map((row) => `| ${row.Company} | [${row.Title.replace(/\|/g, "/")}](${row.ApplyLink}) | ${row.BoardLastChecked} | ${row.UrlStatus} | ${row.HttpStatus || "Unknown"} | ${row.UserReviewStatus}${row.UserReviewedAt ? ` (${row.UserReviewedAt}; ${row.PreviousUserReviewStatus})` : ""} | ${row.Action} |`), "",
  ].join("\n");
  return {json:JSON.stringify(report,null,2)+"\n", csv, md};
}

async function checkDirectory(dir) {
  await requireIndependentDirectory(dir);
  for (const extension of ["json", "csv", "md"]) {
    await writableFile(path.join(dir, "package-evidence-review." + extension));
  }
}

async function prepare(selection) {
  const verified = selection && !selection.pending;
  if (selection && (process.argv.includes('--check-urls') || process.argv.slice(2).length &&
      (selection.pending || process.argv.length!==4 || process.argv[2]!=='--output-dir'))) {
    throw Error('Verified package review uses saved inputs and an optional separate output directory');
  }
  const marked = process.env.PJF_R1BC_PACKAGE_REVIEW === "1" || process.env.PJF_REVIEW_INVOCATION ||
    require("node:fs").lstatSync(fromRoot("data/jobs/.cooperative-refresh-pilot.json"), {throwIfNoEntry:false});
  const writer = !selection && marked ? await require("../lib/fixture-package-review-input").register() : null;
  if (!writer && !selection?.daily) require("../lib/cooperative-operation").assertOperationUse(fromRoot());
  const outputIndex = process.argv.indexOf("--output-dir");
  if (outputIndex >= 0 && (!process.argv[outputIndex + 1] || process.argv[outputIndex + 1].startsWith("--"))) throw new Error("--output-dir requires a path");
  const requested = outputIndex >= 0 ? path.resolve(process.argv[outputIndex+1]) : null;
  const dir = verified ? null : requested || fromRoot("data","jobs","reports");
  if (dir) await checkDirectory(dir);
  const root = selection?.root || fromRoot();
  const latest = path.join(root,"data/jobs/gsheet-package/latest");
  const id = selection?.id || await packageIdentity(latest);
  const sources = reviewSources(root, id);
  if (writer) writer.checkSelection(id, sources);
  const inputs = await loadReview(sources, writer ? writer.readText : p => fs.readFile(p, "utf8"));
  const live = !writer && process.argv.includes("--check-urls");
  const report = await buildReview(inputs, sources, id, live, writer ? new Date().toISOString() : undefined);
  const content = renderReview(report);
  return { selection, requested, dir, writer, report, content, live };
}

async function main() {
  const site = require('../lib/verified-releases');
  const { selection, requested, dir: local, writer, report, content, live } =
    await site.readFor('package-review', prepare);
  const dir = local || site.derivative(selection, requested);
  if (!local) {
    await checkDirectory(dir);
    console.log('Review directory:',dir);
  }
  if (writer) {
    for (const ext of ["json","csv","md"]) await writer.install(ext, content[ext]);
    writer.sync();
  } else {
    await writeJsonFile(path.join(dir, "package-evidence-review.json"), report);
    await writeTextFile(path.join(dir, "package-evidence-review.csv"), content.csv);
    await writeTextFile(path.join(dir, "package-evidence-review.md"), content.md);
  }
  console.log(`Evidence review: ${report.ReviewRows} retained rows; live checks ${live}.`);
  if (writer) await writer.finish(report.GeneratedAt);
}

module.exports = { reviewQueue, applyCheck, applyUserReview, submissionStatus, reviewSources, loadReview, buildReview, renderReview };

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => { if (process.env.PJF_REVIEW_INVOCATION && process.connected) process.disconnect(); });
