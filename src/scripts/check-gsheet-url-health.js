const perf = require("../lib/run-performance");
const { diagnosticRow } = require("../lib/url-review-links");
const { updateAfterPublicPrune } = require("../lib/employment-type-report");
const fs = require("fs/promises");
const path = require("path");
const { parseCsvRecords, rowsToCsv } = require("../lib/csv");
const { ensureDir, fromRoot, writeJsonFile, writeTextFile } = require("../lib/files");
const { countUrlOutcomes, isPrunableFailure, outcomeLines, reviewOutcomeFields, shouldKeepReviewRow, urlOutcome } = require("../lib/url-check-outcomes");
const { checkJobUrl } = require("../lib/job-url-health");
const { spreadsheetRows } = require("../lib/export-validation");
const { SIMPLE_PUBLIC_HEADERS, SIMPLE_FORMULA_HEADERS, START_HERE_HEADERS } = require("../lib/simple-public-export");
const { withRefreshLock } = require("../lib/feed-refresh-lock");
const { protectedEvidence, requireIndependentDirectory, writableFile } = require("../lib/package-history-guard");
const { regular, assertLease } = require("../lib/job-history-access");
const { createHash } = require("node:crypto");
const { packageIdentity, packageHash } = require("../lib/package-status");

const defaultInputPath = fromRoot(
  "data",
  "jobs",
  "gsheet-package",
  "latest",
  "01_good_documentation_jobs.csv"
);
const defaultConcurrency = 8;
const maxConcurrency = 32;
const defaultTimeoutMs = 15000;
const reviewColumns = [
  "UrlCheckOk",
  "UrlCheckStatus",
  "UrlCheckOutcome",
  "UrlCheckReasonCode",
  "UrlCheckIssue",
  "UrlCheckHttpStatus",
  "UrlCheckFinalUrl",
  "UrlCheckDurationMs",
  "UrlCheckCheckedAt",
];

function parseArgs(args) {
  const options = {
    input: "",
    packageDir: "",
    outputDir: "",
    urlColumn: "",
    concurrency: defaultConcurrency,
    timeoutMs: defaultTimeoutMs,
    apply: false,
    applySafe: false,
    strict: false,
    help: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--input" || arg === "-i") {
      options.input = path.resolve(fromRoot(), args[++index]);
    } else if (arg === "--package-dir") {
      options.packageDir = path.resolve(fromRoot(), args[++index]);
    } else if (arg === "--output-dir" || arg === "-o") {
      options.outputDir = path.resolve(fromRoot(), args[++index]);
    } else if (arg === "--url-column" || arg === "-c") {
      options.urlColumn = args[++index];
    } else if (arg === "--concurrency") {
      options.concurrency = positiveInteger(args[++index], "--concurrency");
      if (options.concurrency > maxConcurrency) throw new Error(`--concurrency must be at most ${maxConcurrency}`);
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = positiveInteger(args[++index], "--timeout-ms");
    } else if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--apply-safe") {
      options.applySafe = true;
    } else if (arg === "--strict") {
      options.strict = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.input && options.packageDir) {
    throw new Error("Use either --input or --package-dir, not both.");
  }

  if (options.packageDir) {
    options.input = path.join(options.packageDir, "01_good_documentation_jobs.csv");
  }

  if (!options.input) {
    options.input = defaultInputPath;
  }

  return options;
}

function positiveInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function normalizeHeader(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function resolveUrlColumn(headers, requestedColumn) {
  if (requestedColumn) {
    const normalized = normalizeHeader(requestedColumn);
    const index = headers.findIndex((header) => normalizeHeader(header) === normalized);
    if (index !== -1) {
      return headers[index];
    }
    throw new Error(`Could not find URL column "${requestedColumn}". Available columns: ${headers.join(", ")}`);
  }

  const preferred = new Set(["applylink", "url", "joburl", "applyurl", "applicationurl", "link"]);
  const detected = headers.find((header) => preferred.has(normalizeHeader(header)));
  if (!detected) {
    throw new Error("Could not auto-detect a URL column. Pass --url-column Apply Link or another URL column name.");
  }
  return detected;
}

function outputPathsFor(inputPath, outputDir) {
  const dir = outputDir || path.dirname(inputPath);
  const parsed = path.parse(inputPath);

  return {
    reviewCsv: path.join(dir, `${parsed.name}-url-review.csv`),
    failuresCsv: path.join(dir, `${parsed.name}-url-failures.csv`),
    summaryJson: path.join(dir, `${parsed.name}-url-check-summary.json`),
    summaryMarkdown: path.join(dir, `${parsed.name}-url-check-summary.md`),
    backupCsv: path.join(dir, `${parsed.name}-before-url-prune.csv`),
  };
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  });

  await Promise.all(workers);
  return results;
}

function buildReviewRow(row, check) {
  return {
    ...row,
    ...reviewOutcomeFields(check),
    UrlCheckStatus: check.status,
    UrlCheckReasonCode: check.reasonCode,
    UrlCheckIssue: check.issue,
    UrlCheckHttpStatus: check.httpStatus,
    UrlCheckFinalUrl: check.finalUrl,
    UrlCheckDurationMs: check.durationMs,
    UrlCheckCheckedAt: check.checkedAt,
  };
}

function summarize(checks, inputPath, urlColumn, outputs, applyResult) {
  const counts = countUrlOutcomes(checks);
  const bad = checks.length - counts.passed;

  return {
    SummaryVersion: 2,
    OutcomeCounts: counts,
    InputPath: inputPath,
    UrlColumn: urlColumn,
    CheckedAt: new Date().toISOString(),
    TotalRows: checks.length,
    GoodRows: counts.passed,
    BadRows: bad,
    PrunableBadRows: counts.confirmedInvalid,
    AmbiguousBadRows: bad - counts.confirmedInvalid,
    MissingUrlRows: checks.filter((check) => check.status === "Missing URL").length,
    InvalidUrlRows: checks.filter((check) => check.status === "Invalid URL").length,
    TimedOutRows: checks.filter((check) => check.status === "Timeout").length,
    FetchErrorRows: checks.filter((check) => check.status === "Fetch Error").length,
    ReviewCsv: outputs.reviewCsv,
    FailuresCsv: outputs.failuresCsv,
    SummaryMarkdown: outputs.summaryMarkdown,
    Applied: Boolean(applyResult),
    ApplyMode: applyResult ? applyResult.applyMode : "",
    PrunedRows: applyResult ? applyResult.prunedRows : 0,
    KeptRows: applyResult ? applyResult.keptRows : checks.length,
    KeptAmbiguousFailureRows: applyResult ? applyResult.keptAmbiguousFailureRows : 0,
    BackupCsv: applyResult ? applyResult.backupCsv : "",
  };
}

function buildSummaryMarkdown(summary) {
  return [
    "# Google Sheets URL Check",
    "",
    `Checked: ${summary.CheckedAt}`,
    "",
    `- Input: \`${summary.InputPath}\``,
    `- URL column: \`${summary.UrlColumn}\``,
    `- Total rows: ${summary.TotalRows}`,
    ...outcomeLines(summary.OutcomeCounts).map(line => "- " + line),
    `- Retained rows: ${summary.KeptRows}`,
    ...(summary.DailyPolicy ? [
      ...(summary.DailyPolicy.corrections ?
        ["- Correction counts and cost (JSON) " + JSON.stringify(require("../lib/daily/corrections").report(summary.DailyPolicy))] : []),
      `- Original primary checks: ${summary.DailyPolicy.originalChecks}. The review CSV contains all original checks.`,
      `- Alternate groups evaluated: ${summary.DailyPolicy.alternates?.length ?? 0}.`,
      `- Rows combined or withheld under the reviewed policy: ${summary.DailyPolicy.input - summary.DailyPolicy.output}.`,
      `- Conflicts that require review: ${summary.DailyPolicy.conflicts.length}.`,
    ] : []),
    `- Missing URL rows: ${summary.MissingUrlRows}`,
    `- Invalid URL rows: ${summary.InvalidUrlRows}`,
    `- Timed out rows: ${summary.TimedOutRows}`,
    `- Fetch error rows: ${summary.FetchErrorRows}`,
    `- Review CSV: \`${summary.ReviewCsv}\``,
    `- Failures CSV: \`${summary.FailuresCsv}\``,
    "",
    summary.Applied
      ? `Applied ${summary.ApplyMode} pruning: removed ${summary.PrunedRows} rows after backing up the original CSV to \`${summary.BackupCsv}\`. Kept ${summary.KeptAmbiguousFailureRows} rows with an inconclusive or missing check for review.`
      : "No rows were removed. Review the failures CSV. For paired cleanup before history import, use jobs:gsheet-prune-latest-urls. Direct pruning requires an independent copy.",
    "",
  ].join("\n");
}

async function updateStartHereCount(inputPath, goodRows) {
  const startHerePath = path.join(path.dirname(inputPath), "00_start_here.csv");

  try {
    const parsed = parseCsvRecords(await fs.readFile(startHerePath, "utf8"));
    if (!parsed.headers.includes("Good Documentation Jobs Count") || parsed.rows.length === 0) {
      return false;
    }

    parsed.rows[0]["Good Documentation Jobs Count"] = goodRows;
    await fs.writeFile(startHerePath, rowsToCsv(parsed.headers, parsed.rows), "utf8");
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function applyPrune(inputPath, headers, reviewRows, outputs, options) {
  await requireIndependentDirectory(path.dirname(inputPath));
  await requireIndependentDirectory(path.dirname(outputs.backupCsv));
  return pruneRows(inputPath, headers, reviewRows, outputs, options);
}

async function pruneRows(inputPath, headers, reviewRows, outputs, options) {
  await writableFile(inputPath);
  await writableFile(outputs.backupCsv);
  const safeMode = Boolean(options.applySafe);
  const keepRows = options.selection?.rows ?? reviewRows
    .filter((row) => shouldKeepReviewRow(row, safeMode))
    .map((row) => Object.fromEntries(headers.map((header) => [header, row[header]])));

  const name = path.basename(inputPath);
  const directory = path.dirname(inputPath);
  const upload = ["01_good_documentation_jobs.csv", "top_matches_simple.csv"].includes(name);
  if (upload) spreadsheetRows(headers, keepRows, name, { encoded: true });

  // Prepare CSV and metadata together before touching the published files.
  // The launcher has a separate directory-level recovery boundary.
  const staged = await fs.mkdtemp(path.join(directory, ".prune-"));
  let updatedStartHere;
  let updatedEmploymentMetadata;
  try {
    const candidate = path.join(staged, name);
    const metadata = [
      "00_start_here.csv", "public-schema.json", "employment-type-coverage.json",
      "EMPLOYMENT_TYPE_IMPORT.md", "gsheet-package-manifest.json", "gsheet-package-manifest.csv",
    ];
    const schema = await fs.readFile(path.join(directory, "public-schema.json"), "utf8")
      .then(JSON.parse).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
    const formulaFile = schema?.formulaFileName;
    if (formulaFile) {
      if (!["top_matches_simple_with_formula.csv", "good_documentation_jobs_formula.csv"].includes(formulaFile)) {
        throw new Error("Unexpected legacy or preview spreadsheet file name");
      }
      metadata.push(formulaFile);
    }
    for (const file of metadata) {
      await writableFile(path.join(directory, file));
      await fs.copyFile(path.join(directory, file), path.join(staged, file)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    const csv = rowsToCsv(headers, keepRows);
    if (upload) {
      const parsed = parseCsvRecords(csv);
      if (JSON.stringify(parsed) !== JSON.stringify({ headers, rows: keepRows })) {
        throw new Error(`${name}: URL cleanup would change a retained cell or row`);
      }
    }
    await fs.writeFile(candidate, csv, "utf8");
    updatedStartHere = await updateStartHereCount(candidate, keepRows.length);
    updatedEmploymentMetadata = await updateAfterPublicPrune(candidate, headers, keepRows);
    if (upload && updatedStartHere) {
      const start = parseCsvRecords(await fs.readFile(path.join(staged, "00_start_here.csv"), "utf8"));
      spreadsheetRows(START_HERE_HEADERS.filter((field) => start.headers.includes(field)),
        start.rows, "00_start_here.csv", { encoded: true });
    }
    if (updatedEmploymentMetadata && formulaFile) {
      const parsed = parseCsvRecords(await fs.readFile(path.join(staged, formulaFile), "utf8"));
      const formulaUrls = keepRows.map((row) => row["Apply Link"]);
      if (JSON.stringify(parsed.headers) !== JSON.stringify(SIMPLE_FORMULA_HEADERS)) {
        throw new Error(`${formulaFile}: unexpected formula headers`);
      }
      spreadsheetRows(SIMPLE_FORMULA_HEADERS, parsed.rows, formulaFile, { encoded: true, formulaUrls });
    }
    await fs.copyFile(inputPath, outputs.backupCsv);
    await fs.rename(candidate, inputPath);
    const changed = [
      ...(updatedStartHere ? ["00_start_here.csv"] : []),
      ...(updatedEmploymentMetadata ? metadata.slice(1) : []),
    ];
    for (const file of changed) {
      await fs.rename(path.join(staged, file), path.join(directory, file)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  } finally {
    await fs.rm(staged, { recursive: true, force: true });
  }

  return {
    applyMode: safeMode ? "safe" : "all-failures",
    prunedRows: reviewRows.length - keepRows.length,
    keptRows: keepRows.length,
    keptAmbiguousFailureRows: reviewRows.filter(row => urlOutcome(row) !== "passed" && shouldKeepReviewRow(row, safeMode)).length,
    backupCsv: outputs.backupCsv,
    updatedStartHere,
    updatedEmploymentMetadata,
  };
}

function printUsage() {
  console.log(`Usage:
  npm run jobs:gsheet-check-urls -- --output-dir /path/to/new-review
  npm run jobs:gsheet-check-urls -- --package-dir data/jobs/gsheet-package/20260605-0620 --output-dir /path/to/dated-review
  npm run jobs:gsheet-check-urls -- --input /path/to/isolated.csv --apply-safe
  npm run jobs:gsheet-prune-latest-urls

Options:
  --input, -i       CSV to check. Defaults to data/jobs/gsheet-package/latest/01_good_documentation_jobs.csv.
  --package-dir     Package folder to check; uses 01_good_documentation_jobs.csv inside that folder.
  --url-column, -c  URL column name. Defaults to Apply Link/URL auto-detection.
  --output-dir, -o  Where review files are written. Required outside installed evidence. Isolated CSV checks default beside the input.
  --apply           After writing review files, back up the input CSV and remove confirmed invalid and other failed checks. Keep rate limits, policy rejections and unchecked links.
  --apply-safe      Back up the input CSV and remove deterministic failures only; keep timeouts/fetch errors.
  --strict          Exit with code 1 when any row lacks a passed page check.
  --concurrency     Parallel URL checks. Default: ${defaultConcurrency}. Maximum: ${maxConcurrency}.
  --timeout-ms      Per-URL timeout. Default: ${defaultTimeoutMs}.`);
}

async function main() {
  if (require("../lib/board-cooperative-pilot").active()) {
    throw new Error("RECOVERY_REQUIRED: fixture URL cleanup ownership is not implemented");
  }
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  const inputPath = path.resolve(options.input);
  await regular(inputPath);
  const directory = path.dirname(inputPath);
  const outputDir = options.outputDir || directory;
  await requireIndependentDirectory(outputDir);
  if (await protectedEvidence(directory)) {
    if (options.apply || options.applySafe || !options.outputDir) {
      throw new Error("Installed package evidence is read-only here. Use --output-dir for reports or jobs:gsheet-prune-latest-urls for paired cleanup before import.");
    }
    return withRefreshLock(fromRoot(), async () => {
      await requireIndependentDirectory(outputDir);
      await regular(inputPath);
      const packageRoot = path.dirname(path.dirname(defaultInputPath));
      const source = await fs.realpath(directory);
      const root = await fs.realpath(packageRoot).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      const name = path.basename(source);
      let id;
      if (path.dirname(source) === root && (name === "latest" || /^\d{8}-\d{4}$/.test(name))) {
        id = await packageIdentity(source, { packageRoot: root });
        if (name !== "latest" && name !== id) throw new Error("Dated package and manifest identities differ.");
        if (name === "latest") {
          const dated = path.join(root, id);
          await regular(path.join(dated, path.basename(defaultInputPath)));
          if (await packageIdentity(dated, { packageRoot: root }) !== id || await packageHash(dated) !== await packageHash(source)) {
            throw new Error("Latest and dated packages differ. Preserve both packages for review.");
          }
        }
      }
      return checkAndPrune(inputPath, options, { detached: true, id });
    });
  }
  return checkAndPrune(inputPath, options);
}

// Only the lifecycle owner calls this after it validates its private candidate,
// under the refresh lock and history lease. The public CLI cannot select this path.
async function checkCandidateUrls(directory, lease) {
  if (require("../lib/board-cooperative-pilot").active()) {
    if(process.env.PJF_R1BB_URL_VALIDATOR!=='1')throw new Error("RECOVERY_REQUIRED: fixture URL cleanup ownership is not implemented");
    require("../lib/board-cooperative-pilot").assertCleanupUrlWrite(directory,{checkInput:true});
  }
  const root = path.dirname(path.dirname(defaultInputPath));
  await assertLease(lease, path.resolve(root, "../history/jobs-history.duckdb"));
  const stage = path.dirname(directory);
  if (path.dirname(stage) !== root || !path.basename(stage).startsWith(".candidate-") ||
      path.basename(directory) !== await packageIdentity(directory)) {
    throw new Error("URL cleanup requires the validated dated candidate in the active stage.");
  }
  const daily = process.env.PJF_DAILY_POLICY === "1"
    ? require("../lib/daily/settings").grant(fromRoot(), "package-cleanup") : null;
  return checkAndPrune(path.join(directory, "01_good_documentation_jobs.csv"), {
    daily,
    applySafe: true, concurrency: defaultConcurrency, timeoutMs: defaultTimeoutMs,
  });
}

async function publishDetachedReports(outputs, documents) {
  const directory = path.dirname(outputs.reviewCsv);
  const stage = await fs.mkdtemp(path.join(directory, ".url-review-"));
  const published = [];
  try {
    for (const [target, text] of documents) {
      await fs.writeFile(path.join(stage, path.basename(target)), text, { flag: "wx" });
    }
    for (const [target] of documents) {
      await fs.link(path.join(stage, path.basename(target)), target);
      published.push(target);
    }
  } catch (error) {
    for (const target of published) await fs.unlink(target);
    throw error;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

async function checkAndPrune(inputPath, options, { detached = false, id } = {}) {
  await regular(inputPath);
  const outputs = outputPathsFor(inputPath, options.outputDir);
  for (const [key, file] of Object.entries(outputs)) {
    if (key !== "backupCsv" || options.apply || options.applySafe) await writableFile(file, { exclusive: detached });
  }
  const input = await fs.readFile(inputPath);
  const bytes = input.toString("utf8");
  const parsed = parseCsvRecords(bytes);
  if (parsed.rows.length === 0) {
    throw new Error(`No rows found in ${inputPath}`);
  }
  if ((options.apply || options.applySafe) && path.basename(inputPath) === "01_good_documentation_jobs.csv" &&
      parsed.headers.includes("Employment Type") &&
      (JSON.stringify(parsed.headers) !== JSON.stringify(SIMPLE_PUBLIC_HEADERS) ||
        rowsToCsv(parsed.headers, parsed.rows) !== bytes)) {
    throw new Error("01_good_documentation_jobs.csv: unexpected headers or CSV structure. Rebuild the package before pruning.");
  }

  const urlColumn = resolveUrlColumn(parsed.headers, options.urlColumn);
  await ensureDir(path.dirname(outputs.reviewCsv));

  const policy = options.daily ? require("../lib/daily/settings").policyFor(options.daily) : null;
  const collector = policy?.version === 2 ? require("../lib/daily/correction-evidence").collection(policy) : null;
  let checked = 0;
  const checkedRows = await perf.measure("urls.check", () => mapWithConcurrency(parsed.rows, options.concurrency, async (row) => {
    const check = await (collector?.primary ?? checkJobUrl)(row[urlColumn], options);
    checked += 1;
    process.stderr.write(`\rChecked ${checked}/${parsed.rows.length}`);
    return {
      row,
      check,
    };
  }), { Rows: parsed.rows.length, Concurrency: options.concurrency }, rows => ({ Checked: rows.length }));
  process.stderr.write("\n");

  const reviewHeaders = [...parsed.headers, ...reviewColumns];
  const reviewRows = checkedRows.map(({ row, check }) => buildReviewRow(row, check));
  const reportRows = reviewRows.map(row => diagnosticRow(row, urlColumn));
  const failureRows = reportRows.filter((row) => row.UrlCheckOk !== "Yes");

  const documents = [
    [outputs.reviewCsv, rowsToCsv(reviewHeaders, reportRows)],
    [outputs.failuresCsv, rowsToCsv(reviewHeaders, failureRows)],
  ];
  if (!detached) for (const [file, text] of documents) await writeTextFile(file, text);

  // Keep every original URL observation and the complete pre-prune table.
  // Count only retained primary routes and ordinary URL failures in the
  // public summary. Grouping and review holds are separate decisions.
  if (options.daily) {
    const alternates = await require("../lib/daily/alternates").observe(path.dirname(inputPath), reviewRows,
      (url, expectedPosting) => (collector?.alternate ?? checkJobUrl)(url, { ...options, expectedPosting }));
    const context = collector ? await collector.finish(reviewRows) : undefined;
    if (context) context.history = require("../lib/daily/corrections").prior(options.daily);
    options.selection = require("../lib/daily/stage").stage(path.dirname(inputPath), parsed.headers,
      reviewRows, policy, new Date().toISOString(), alternates, context);
    options.selection.audit.reviewSha256 = createHash("sha256").update(documents[0][1]).digest("hex");
  }
  const effective = options.selection?.effective ?? reviewRows;
  const applyResult =
    options.apply || options.applySafe ? await perf.measure("urls.prune", () => pruneRows(inputPath, parsed.headers, effective, outputs, options),
      { RecordsConsumed: reviewRows.length }, result => ({ RecordsRemoved: result.prunedRows })) : null;
  const original = new Map(reviewRows.map((row, i) => [row, checkedRows[i].check]));
  const summary = summarize(
    effective.map(row => original.get(row) ?? options.selection.live.get(row)),
    inputPath,
    urlColumn,
    outputs,
    applyResult
  );
  if (options.selection) summary.DailyPolicy = options.selection.audit;
  if (detached) {
    summary.InputSHA256 = createHash("sha256").update(input).digest("hex");
    if (id) summary.PackageRun = id;
    documents.push([outputs.summaryJson, JSON.stringify(summary, null, 2) + "\n"],
      [outputs.summaryMarkdown, buildSummaryMarkdown(summary)]);
    await publishDetachedReports(outputs, documents);
  } else {
    await writeJsonFile(outputs.summaryJson, summary);
    await writeTextFile(outputs.summaryMarkdown, buildSummaryMarkdown(summary));
  }

  console.log("Google Sheets URL check complete.");
  console.log(`Input: ${inputPath}`);
  console.log(`Primary URL rows: ${summary.TotalRows}`);
  for (const line of outcomeLines(summary.OutcomeCounts)) console.log(line);
  console.log(`Retained rows: ${summary.KeptRows}`);
  console.log(`Failures CSV: ${outputs.failuresCsv}`);
  console.log(`Review CSV: ${outputs.reviewCsv}`);
  if (applyResult) {
    console.log(`Pruned rows: ${applyResult.prunedRows}`);
    console.log(`Retained rows without a passed check: ${applyResult.keptAmbiguousFailureRows}`);
    console.log(`Backup CSV: ${applyResult.backupCsv}`);
    console.log(`Updated 00_start_here.csv count: ${applyResult.updatedStartHere ? "yes" : "no"}`);
  } else {
    console.log("No rows removed. Review the failures CSV.");
  }

  if (options.strict && summary.BadRows > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  checkCandidateUrls,
  buildSummaryMarkdown,
  applyPrune,
  isPrunableFailure,
  shouldKeepReviewRow,
};
