const perf = require("../lib/run-performance");
const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const { rowsToCsv } = require("../lib/csv");
const { ensureDir, fromRoot, readJsonFile, writeTextFile, writeJsonFile } = require("../lib/files");

const { randomUUID } = require("node:crypto");
const { withRefreshLock } = require("../lib/feed-refresh-lock");
const { withBatchMaintenance, assertHistoryIdle, safeDirectory } = require("../lib/batch-maintenance");
const { mergeBatches, verifyCanonicalOutputs } = require("./merge-batches");
const { indexBatches, writeIndexRows } = require("./index-batches");
const { readMaintenanceIndex } = require("../lib/maintenance-index-evidence");
const { loadCuratedSubmissionRows, submissionsPath } = require("../lib/curated-submissions");
const { batchFiles, hash, listFiles, shaFile, receiptName, requiredOutputs, regularFile } = require("../lib/feed-release-evidence");
const { promoteStaged } = require("../lib/staged-publication");

const latestFiles = [
  "public-job-feed-latest.csv",
  "public-job-feed-latest.json",
  "public-job-feed-latest-summary.csv",
  "public-job-feed-latest-summary.json",
  "public-job-feed-top.csv",
  "public-job-feed-top.json",
  "public-job-feed-deduped-top.csv",
  "public-job-feed-deduped-top.json",
  "public-job-feed-deduped-writer-focus.csv",
  "public-job-feed-deduped-writer-focus.json",
  "public-job-feed-deduped-remote-writer-focus.csv",
  "public-job-feed-deduped-remote-writer-focus.json",
  "OPERATOR_NOTES.md",
  "PUBLISHING_PREP.md",
  "public-job-feed-data-dictionary.csv",
  "public-job-feed-data-dictionary.md",
];

const sliceExplanations = [
  ["public-job-feed-latest.csv/json", "Complete latest feed. Nothing is filtered out."],
  ["public-job-feed-top.csv/json", "Sorted shortlist using the strong-match rows."],
  ["slices/public-job-feed-firehose.csv/json", "Full firehose copy of the latest feed."],
  ["slices/public-job-feed-writer-focus.csv/json", "Broad writer/docs/content review slice."],
  ["slices/public-job-feed-strong-matches.csv/json", "Smaller high-signal writer match slice."],
  ["slices/public-job-feed-remote-us-likely.csv/json", "Rows marked Remote and US remote eligible."],
  ["slices/public-job-feed-remote-writer-focus.csv/json", "Remote US likely rows with writer-focus signals."],
  ["slices/public-job-feed-salary-detected.csv/json", "Rows where salary detection found a range."],
  ["slices/public-job-feed-review-needed.csv/json", "Rows needing review because of quality or duplicate flags."],
  ["slices/public-job-feed-demoted-high-score.csv/json", "Rows demoted by Writer Fit v3 penalties or A/B guardrails."],
  ["slices/public-job-feed-slice-summary.csv/json", "Counts and quick metrics for each slice."],
  ["slices/deduped/public-job-feed-deduped-firehose.csv/json", "Firehose convenience view with one selected representative per duplicate group."],
  ["slices/deduped/public-job-feed-deduped-writer-focus.csv/json", "Deduped writer-focus review set."],
  ["slices/deduped/public-job-feed-deduped-strong-matches.csv/json", "Deduped strong-match shortlist."],
  ["slices/deduped/public-job-feed-deduped-remote-writer-focus.csv/json", "Deduped remote writer-focus set."],
  ["slices/deduped/public-job-feed-deduped-top.csv/json", "Deduped top shortlist."],
  ["slices/deduped/public-job-feed-dedupe-summary.csv/json", "Counts showing rows removed from each deduped convenience view."],
  ["slices/deduped/public-job-feed-dedupe-decisions.csv/json", "Duplicate group selection diagnostics."],
  ["OPERATOR_NOTES.md", "Internal operator notes for inspecting outputs and sanity-checking counts."],
  ["PUBLISHING_PREP.md", "Internal publishing prep notes for moving selected CSVs into Google Sheets."],
  ["public-job-feed-data-dictionary.csv/md", "Column definitions for internal review and future Sheet tabs."],
];

function getTimestampParts(date) {
  const pad = (value) => String(value).padStart(2, "0");

  return {
    folder: `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(
      date.getMinutes()
    )}`,
    iso: date.toISOString(),
  };
}

function releaseOptions() {
  const { values } = require("node:util").parseArgs({ options: {
    profile: { type: "string", default: "full" }, "archive-release": { type: "string", default: "false" },
  } });
  const profile = values.profile.toLowerCase();
  if (!["daily", "full"].includes(profile)) throw new Error("Use --profile daily or full");
  if (!["true", "false"].includes(values["archive-release"])) throw new Error("Use --archive-release true or false");
  return { profile, archive: values["archive-release"] === "true" };
}

function runCommand(command, args) {
  if (command === process.execPath && process.env.PJF_STAGE_SCOPE === 'release' && require('../lib/board-cooperative-pilot').active()) {
    return runRegisteredReleaseChild(args);
  }
  const granted = require('../lib/cooperative-command').requestCommand(command, args);
  if (granted) return granted.then(({ code }) => {
    if (code !== 0) throw Error(`${command} ${args.join(" ")} exited with code ${code}`);
  });
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: fromRoot(),
      stdio: "inherit",
      shell: false,
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

async function runRegisteredReleaseChild(args) {
  const pilot=require('../lib/board-cooperative-pilot');
  const slice=args[1]==='-e';
  const script=slice?null:args[1];
  const scope=slice?'slices':script==='src/scripts/report-ats-health.js'?'ats-health':script==='src/scripts/report-crawl-coverage.js'?'crawl-coverage':null;
  if(!scope)throw new Error('Unsupported release child writer');
  const input=slice?JSON.parse(args[3]):null;
  const destination=slice?input[0]:fromRoot('data/jobs/reports');
  const id=await pilot.planReleaseChild(scope,destination);
  const source=`const pilot=require('./src/lib/board-cooperative-pilot'), spec=JSON.parse(process.argv[1]);
    if(spec.script)process.argv[1]=require('path').resolve(spec.script);
    (async()=>{await pilot.enterReleaseChild();try{
      if(spec.scope==='slices')await require('./src/scripts/export-public-slices').exportPublicSlices(...spec.input);
      else await require('./'+spec.script).main();
      await pilot.finishReleaseChild('COMPLETED',null);
    }catch(error){await pilot.finishReleaseChild('FAILED',String(error.message));console.error(error);process.exitCode=1;}})()
      .catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{if(process.connected)process.disconnect();});`;
  const child=spawn(process.execPath,[args[0],'-e',source,JSON.stringify({scope,script,input})],{
    cwd:fromRoot(),stdio:['inherit','inherit','inherit','ipc'],shell:false,
    env:{...process.env,PJF_RELEASE_CHILD_ID:id,PJF_RELEASE_CHILD_SCOPE:scope},
  });
  let registered=false,completion=null,failure=null,sequence=Promise.resolve();
  child.on('message',message=>{sequence=sequence.then(async()=>{
    if(message?.type==='release-child-register') {
      if(registered || message.id!==id || message.scope!==scope || message.pid!==child.pid)throw new Error('Unauthorized release child');
      const grant=await pilot.registerReleaseChild(id,scope,child.pid);
      registered=true;child.send(grant);
    } else if(message?.type==='release-child-complete') {
      if(!registered || completion || message.id!==id || message.scope!==scope || message.pid!==child.pid)throw new Error('Invalid release child result');
      completion=message;await pilot.completeReleaseChild(message);
    } else throw new Error('Unexpected release child message');
  }).catch(error=>{failure ||= error.message;if(child.connected)child.send({type:'board-deny'},()=>{});});});
  const exit=await new Promise(resolve=>{
    child.on('error',error=>{failure ||= error.message;});
    child.on('close',(code,signal)=>resolve({code,signal}));
  });
  await sequence;
  if(failure || !registered || !completion)throw new Error(failure||'Release child exited without completion evidence');
  await pilot.exitReleaseChild(id,child.pid,exit.code,exit.signal);
  if(exit.code!==0 || exit.signal)throw new Error(`Release child ${scope} failed: code=${exit.code} signal=${exit.signal}`);
}

function runNodeScript(scriptPath, args, heapMb = 16384) {
  return runCommand(process.execPath, [`--max-old-space-size=${heapMb}`, scriptPath, ...args]);
}

async function runOptionalNodeScript(scriptPath, args, label, heapMb = 12288) {
  try {
    await runNodeScript(scriptPath, args, heapMb);
  } catch (error) {
    console.warn(`Warning: ${label} failed: ${error.message}`);
  }
}

async function copyArchive(publicDir, releaseDir, outputs) {
  for (const name of Object.keys(outputs)) {
    if (!latestFiles.includes(name) && !name.startsWith("slices/") && name !== "public-job-feed-summary.md") continue;
    const dest = path.join(releaseDir, name);
    await ensureDir(path.dirname(dest));
    await fs.copyFile(path.join(publicDir, name), dest);
  }
}

function getSliceCount(sliceSummaryRows, sliceName) {
  const row = sliceSummaryRows.find((item) => item.SliceName === sliceName);
  return row ? row.Rows : 0;
}

function getDedupeCount(dedupeSummaryRows, sliceName) {
  const row = dedupeSummaryRows.find((item) => item.SliceName === sliceName);
  return row ? row.OutputRows : 0;
}

function getDataDictionaryRows(headers) {
  const descriptions = {
    "Employment Type": "Stated schedule and employment terms. Schedule comes first. Not stated means no supported value. Needs review means a conflict.",
    EmploymentSchedule: "Full-time, Part-time, Full-time or Part-time, Variable, or Not stated. Full-time does not establish Permanent.",
    EmploymentTerms: "Ordered terms array: Contract, Temporary, Freelance, Internship, Permanent, Regular, Fixed-term, Apprenticeship, Seasonal. CSV uses compact JSON.",
    EmploymentTypeStatus: "stated, not_stated, or conflict. Unknown source labels remain evidence.",
    EmploymentTypeEvidence: "Source field or passage, raw and normalized values, source URL, and original observation date. CSV uses compact JSON. Internal only.",
    SourceBatch: "Batch folder that produced this row.",
    SourceATSCount: "Distinct ATS sources involved in this row's duplicate key group.",
    CrossATSDuplicate: "True when the duplicate group contains more than one ATS.",
    CrossATSDuplicateATSList: "Pipe-separated ATS list for cross-ATS duplicate groups.",
    Source: "Fetcher or API source label.",
    ATS: "Applicant tracking system source.",
    Company: "Normalized display company name.",
    CompanyKey: "Compact normalized company key used for grouping.",
    Title: "Job title from the ATS posting.",
    ExportQualityFlag: "Export quality status: OK, REVIEW, or BAD_ROW.",
    ExportQualityIssues: "Pipe-separated quality issues for review.",
    PossibleDuplicate: "True when another row shares a likely duplicate key.",
    DuplicateReason: "Reason a row was flagged as a possible duplicate.",
    JobKey: "Primary job key, preferring ATS and raw job id.",
    CompanyTitleLocationKey: "Fallback duplicate key based on company, title, and location.",
    CanonicalURLKey: "Job URL normalized with identity-bearing query values and without tracking parameters or fragments.",
    DuplicateGroupKey: "Duplicate grouping key used by dedupe diagnostics.",
    TitleReviewBucket: "Excel-review title bucket, not final scoring.",
    TitleReviewPriority: "Numeric title review priority; lower is stronger.",
    TitleReviewReason: "Human-readable title bucket reason.",
    "Role Type": "Broad role family for filtering core documentation, content, developer relations, knowledge, leadership, and adjacent transferable opportunities.",
    TitleDomainSignal: "Domain terms found in the title.",
    TitleSenioritySignal: "Seniority terms found in the title.",
    TitleLeadershipSignal: "True when title includes leadership terms.",
    TitleICSignal: "True when title includes individual-contributor role terms.",
    WriterFitScore: "Transparent writer-fit score for spreadsheet filtering. Remote/location fields are filters only.",
    WriterFitVersion: "Writer Fit scoring version used for this row.",
    WriterFitBaseScore: "Writer Fit score before v3 penalties, title-match floors, and A/B guardrails.",
    WriterFitTier: "Writer-fit tier A through F.",
    WriterFitReasons: "Pipe-separated score reasons.",
    WriterFitPositiveSignals: "Positive writer-fit signals.",
    WriterFitNegativeSignals: "Negative writer-fit signals.",
    WriterFitPenaltySignals: "Writer Fit v3 penalty reasons applied to obvious non-writer roles.",
    WriterFitDemotionReason: "Reason a high base score was capped or demoted.",
    WriterFitGuardrailApplied: "True when A/B tier was capped because strong writer/docs evidence was missing.",
    TitleMatchType: "Strict watchlist match type: exact, contains, token, or none.",
    TitleMatchCategory: "Watchlist category for the matched title.",
    MatchedWatchlistTitle: "Watchlist title that matched.",
    TitleMatchScore: "Strict title match score.",
    TitleConfidence: "Strict title match confidence.",
    Location: "Employer location text used for display.",
    LocationCountrySignal: "Country and macro-region labels used as location evidence.",
    LocationMetadata: "Versioned geographic evidence with location clauses, scope, and codes. CSV stores the object as JSON text.",
    RemoteStatus: "Heuristic remote status: Remote, Hybrid, Onsite, or Unknown.",
    RemoteSignal: "Remote/location text signal found by heuristics.",
    RemoteConfidence: "Confidence for remote status heuristic.",
    USRemoteEligible: "Heuristic US remote eligibility: true, false, or unknown.",
    LocationRisk: "Heuristic location risk for review.",
    LocationReviewReason: "Human-readable location heuristic reason.",
    SalaryDetected: "True when salary detection found a range.",
    SalaryMin: "Detected minimum salary.",
    SalaryMax: "Detected maximum salary.",
    SalaryCurrency: "Detected salary currency.",
    SalaryPeriod: "Detected salary period.",
    SalaryText: "Raw detected salary text.",
    Department: "Department/team from the ATS posting.",
    DatePosted: "Posting date if available.",
    "Posted Date": "Display-friendly posting date supplied by the ATS if available, formatted YYYY-MM-DD in simple public exports.",
    "Age (Days)": "Integer number of days between Posted Date and the report generation date in simple public exports.",
    URL: "Primary job URL.",
    ApplyURL: "Direct application URL when a curated employer posting exposes one; otherwise use URL.",
    Description: "Raw or lightly normalized job description.",
    CatalogSlug: "Catalog slug used for board fetching.",
    BoardURL: "Likely public board URL.",
    FetchURL: "Endpoint or URL attempted by the fetcher.",
    FetchedAt: "Timestamp when the job was fetched.",
    "Last Checked": "Display-friendly time when the system last saw the job in the ATS, formatted YYYY-MM-DD HH:MM UTC in simple public exports.",
    "Report Run Date":
      "Package/report generation time. In simple Google Sheets packages this is stored in 00_start_here.csv instead of repeated on every job row.",
    RawJobId: "Raw ATS job id.",
    RawJobURL: "Raw ATS job URL.",
    RawLocation: "Raw ATS location value.",
    RawDepartment: "Raw ATS department value.",
    DedupeSelected: "True for selected representative rows in deduped exports.",
    DedupeSelectionReason: "Reason the representative row was selected.",
    DedupeGroupSize: "Number of rows in the dedupe group.",
  };

  function getCategory(field) {
    if (field.startsWith("Dedupe")) return "Dedupe";
    if (field.startsWith("WriterFit")) return "Writer Fit";
    if (field.startsWith("Title")) return "Title Review";
    if (field.includes("Remote") || field.includes("Location") || field === "USRemoteEligible") return "Location";
    if (field.startsWith("Salary")) return "Salary";
    if (field.includes("Duplicate") || field.includes("Key") || field.includes("Quality")) return "Quality/Dedupe";
    if (field.startsWith("Raw")) return "Raw ATS";
    if (field.includes("URL") || field.includes("Fetch") || field.includes("Catalog") || field === "BoardURL") return "Source";
    return "Core";
  }

  return headers.map((field) => ({
    Field: field,
    Category: getCategory(field),
    Description: descriptions[field] || "Generated export field.",
    SharingNote:
      field === "Description"
        ? "Useful but can make Sheets heavy; consider hiding after import."
        : "Safe for internal review; decide final public presentation in Google Sheets.",
  }));
}

function buildDataDictionaryMarkdown(rows) {
  const lines = [
    "# Public Job Feed Data Dictionary",
    "",
    "Internal reference for repo-generated CSV columns. This is useful for operator review and for a future Google Sheets data dictionary tab.",
    "",
    "| Field | Category | Description | Sharing Note |",
    "| --- | --- | --- | --- |",
  ];

  for (const row of rows) {
    lines.push(`| ${row.Field} | ${row.Category} | ${row.Description} | ${row.SharingNote} |`);
  }

  lines.push("");
  return lines.join("\n");
}

function buildOperatorNotes(releaseTimestamp, latestSummary, sliceSummaryRows, dedupeSummaryRows) {
  return [
    "# Operator Notes",
    "",
    `Generated: ${releaseTimestamp}`,
    "",
    "These notes are internal operator/publisher notes for this repo. They are not the final public presentation layer.",
    "",
    "## What Each Generated File Is For",
    "",
    "- `public-job-feed-latest.csv/json`: complete latest feed. Do not delete rows from this firehose.",
    "- `slices/public-job-feed-firehose.csv/json`: complete firehose copy for slice workflows.",
    "- `public-job-feed-top.csv/json`: non-deduped strong-match/top shortlist.",
    "- `public-job-feed-deduped-top.csv/json`: shortest cleaner shortlist for quick inspection.",
    "- `public-job-feed-deduped-remote-writer-focus.csv/json`: best first candidate for a remote-writer Google Sheet.",
    "- `public-job-feed-deduped-writer-focus.csv/json`: broader deduped writer/docs/content review set.",
    "- `slices/deduped/public-job-feed-dedupe-summary.csv/json`: row-reduction counts by deduped slice.",
    "- `slices/deduped/public-job-feed-dedupe-decisions.csv/json`: internal diagnostics showing selected and rejected duplicate rows.",
    "- `slices/public-job-feed-demoted-high-score.csv/json`: internal diagnostics for roles demoted by Writer Fit v3.",
    "- `public-job-feed-data-dictionary.csv/md`: column reference for internal review or a future Sheet tab.",
    "- `public-job-feed-summary.md`: internal release summary generated by the release command.",
    "",
    "## Inspect First",
    "",
    "Start with `public-job-feed-deduped-remote-writer-focus.csv`. It is the best balance of writer focus, remote usefulness, and duplicate reduction.",
    "",
    "Then inspect `public-job-feed-deduped-writer-focus.csv` for breadth and `public-job-feed-deduped-top.csv` for a shorter high-signal shortlist.",
    "",
    "Use `public-job-feed-latest.csv` only when you intentionally want the complete firehose.",
    "",
    "## Best Candidates For Google Sheets",
    "",
    "- `public-job-feed-deduped-remote-writer-focus.csv`",
    "- `public-job-feed-deduped-writer-focus.csv`",
    "- `public-job-feed-deduped-top.csv`",
    "- `public-job-feed-latest.csv` only for a full firehose sheet",
    "- `public-job-feed-data-dictionary.csv` for a Data Dictionary tab",
    "",
    "## Internal-Only Files",
    "",
    "Keep JSON files, fetch logs, batch indexes, ATS health reports, dedupe decision diagnostics, catalog analysis files, `OPERATOR_NOTES.md`, `PUBLISHING_PREP.md`, and `public-job-feed-summary.md` internal unless you intentionally decide otherwise.",
    "",
    "## Count Sanity Checks Before Sharing",
    "",
    `- Latest firehose rows: ${latestSummary.TotalRows}`,
    `- Writer focus rows: ${getSliceCount(sliceSummaryRows, "writer-focus")}`,
    `- Strong matches/top rows: ${getSliceCount(sliceSummaryRows, "strong-matches")}`,
    `- Remote writer focus rows: ${getSliceCount(sliceSummaryRows, "remote-writer-focus")}`,
    `- Review needed rows: ${getSliceCount(sliceSummaryRows, "review-needed")}`,
    `- Demoted high-score rows: ${getSliceCount(sliceSummaryRows, "demoted-high-score")}`,
    `- Deduped writer focus rows: ${getDedupeCount(dedupeSummaryRows, "deduped-writer-focus")}`,
    `- Deduped remote writer focus rows: ${getDedupeCount(dedupeSummaryRows, "deduped-remote-writer-focus")}`,
    `- Deduped top rows: ${getDedupeCount(dedupeSummaryRows, "deduped-top")}`,
    "",
    "Before sharing anything, confirm the selected CSV row count matches the release summary and that the full firehose row count did not unexpectedly shrink.",
    "",
    "## Important Warning",
    "",
    "This repo output is a data-prep layer, not the final public presentation layer. The CSV may eventually be copied into Google Sheets and shared from there, but these generated Markdown notes are for internal operation and publishing prep.",
    "",
  ].join("\n");
}

function buildPublishingPrep(releaseTimestamp) {
  return [
    "# Publishing Prep",
    "",
    `Generated: ${releaseTimestamp}`,
    "",
    "These are internal publishing prep notes. They are not public-facing documentation.",
    "",
    "## Recommended Sharing Path",
    "",
    "1. Generate a release with `npm run jobs:public-release`.",
    "2. Inspect the deduped CSVs in `data/jobs/public/` and the release folder.",
    "3. Upload the selected CSV to Google Sheets.",
    "4. Apply filters, freeze the header row, and add conditional formatting.",
    "5. Share the Google Sheet link in Substack.",
    "",
    "## Recommended Google Sheets Source Files",
    "",
    "- `data/jobs/gsheet-package/latest/01_good_documentation_jobs.csv` as the main tab after running `npm run jobs:gsheet-package`",
    "- `data/jobs/gsheet-package/latest/02_company_coverage.csv` for internal coverage diagnostics only",
    "- `data/jobs/gsheet-package/latest/03_top_matches_full.csv` only if diagnostic columns are needed",
    "- `public-job-feed-deduped-remote-writer-focus.csv`",
    "- `public-job-feed-deduped-writer-focus.csv`",
    "- `public-job-feed-deduped-top.csv`",
    "- `public-job-feed-latest.csv` only if sharing the full firehose",
    "",
    "## Suggested Sheet Tabs",
    "",
    "- `01_good_documentation_jobs`",
    "- `remote_jobs_pivot` (preserve this derived remote view when replacing the main data)",
    "",
    "## Suggested Sheet Setup",
    "",
    "- Freeze the first row.",
    "- Turn on filters.",
    "- Hide or collapse `Description` if the sheet feels too heavy.",
    "- Consider conditional formatting for `WriterFitTier`, `RemoteStatus`, `USRemoteEligible`, `ExportQualityFlag`, and `PossibleDuplicate`.",
    "- Keep the repo Markdown docs internal; write any public-facing explanatory text separately in Substack or in a curated Sheet `Start Here` tab.",
    "",
  ].join("\n");
}

async function readCsvHeaders(filePath) {
  const handle = await fs.open(filePath, "r");

  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstChunk = buffer.subarray(0, bytesRead).toString("utf8");
    const firstLine = firstChunk.split(/\r?\n/)[0] || "";

    return firstLine.split(",");
  } finally {
    await handle.close();
  }
}

async function updateDataDictionaryFreshnessNotes(publicDir) {
  const dataDictionaryCsvPath = path.join(publicDir, "public-job-feed-data-dictionary.csv");
  const dataDictionaryMarkdownPath = path.join(publicDir, "public-job-feed-data-dictionary.md");
  const rows = [
    { Field: "Employment Type", Category: "Employment", Description: "Stated schedule, then employment terms. Not stated means no supported value. Needs review means conflicting evidence.", SharingNote: "Public column P. Use text contains Contract or Internship for combined labels. See EMPLOYMENT_TYPE_IMPORT.md for the actual table range." },
    { Field: "EmploymentSchedule", Category: "Employment", Description: "Full-time, Part-time, Full-time or Part-time, Variable, or Not stated.", SharingNote: "Detailed export. Full-time does not establish Permanent." },
    { Field: "EmploymentTerms", Category: "Employment", Description: "Ordered employment terms. JSON array; compact JSON string in CSV.", SharingNote: "Detailed export." },
    { Field: "EmploymentTypeStatus", Category: "Employment", Description: "stated, not_stated, or conflict.", SharingNote: "Detailed export." },
    { Field: "EmploymentTypeEvidence", Category: "Employment", Description: "Source values, fields or passages, URLs, and original observation dates. Compact JSON in CSV.", SharingNote: "Internal evidence. Excluded from the simple public CSV." },
    {
      Field: "Posted Date",
      Category: "Freshness",
      Description: "Date supplied by the ATS if available. In simple public exports this is formatted YYYY-MM-DD.",
      SharingNote: "Public-friendly display field for Google Sheets.",
    },
    {
      Field: "Age (Days)",
      Category: "Freshness",
      Description: "Integer number of days between Posted Date and the report generation date.",
      SharingNote: "Blank when Posted Date is unavailable.",
    },
    {
      Field: "Last Checked",
      Category: "Freshness",
      Description: "When the system last saw the job in the ATS. In simple public exports this is formatted YYYY-MM-DD HH:MM UTC.",
      SharingNote: "A recently checked job is more likely to still be open, but users should always click through to verify.",
    },
    {
      Field: "Report Run Date",
      Category: "Freshness",
      Description: "Package/report generation time. Stored in 00_start_here.csv rather than repeated on every simple job row.",
      SharingNote: "Use this to understand when the Google Sheets package was generated.",
    },
    {
      Field: "Additional Apply Links",
      Category: "Display consolidation",
      Description: "Other application URLs for an exact company/title role grouped across multiple locations in the simple public export.",
      SharingNote: "The primary Apply Link remains a plain URL. This field is populated only for grouped multi-location listings.",
    },
  ];

  {
    const current = await fs.readFile(dataDictionaryCsvPath, "utf8");
    const missingRows = rows.filter((row) => !current.includes(`\n${row.Field},`) && !current.startsWith(`${row.Field},`));
    if (missingRows.length > 0) {
      const csv = rowsToCsv(["Field", "Category", "Description", "SharingNote"], missingRows)
        .split("\n")
        .slice(1)
        .join("\n");
      await fs.appendFile(dataDictionaryCsvPath, `${current.endsWith("\n") ? "" : "\n"}${csv}`, "utf8");
    }
  }

  {
    const current = await fs.readFile(dataDictionaryMarkdownPath, "utf8");
    const marker = "## Simple Export Freshness Fields";
    const section = [
      marker,
      "",
      "- `Posted Date`: Date supplied by the ATS if available, formatted `YYYY-MM-DD` in simple public exports.",
      "- `Age (Days)`: Integer number of days between Posted Date and the report generation date. Blank when Posted Date is unavailable.",
      "- `Last Checked`: When the system last saw the job in the ATS, formatted `YYYY-MM-DD HH:MM UTC` in simple public exports.",
      "- `Report Run Date`: Package/report generation time. Stored in `00_start_here.csv` rather than repeated on every simple job row.",
      "",
    ].join("\n");

    if (!current.includes(marker)) {
      await writeTextFile(dataDictionaryMarkdownPath, `${current.trim()}\n\n${section}`);
    }
  }
}

async function writeInternalDocs(publicDir, releaseTimestamp) {
  const slicesDir = path.join(publicDir, "slices");
  const latestSummary = await readJsonFile(path.join(publicDir, "public-job-feed-latest-summary.json"));
  const sliceSummaryRows = await readJsonFile(path.join(slicesDir, "public-job-feed-slice-summary.json"));
  const dedupeSummaryRows = await readJsonFile(
    path.join(slicesDir, "deduped", "public-job-feed-dedupe-summary.json")
  );
  const headers = await readCsvHeaders(path.join(publicDir, "public-job-feed-latest.csv"));
  const dataDictionaryRows = getDataDictionaryRows([
    ...headers,
    "DedupeSelected",
    "DedupeSelectionReason",
    "DedupeGroupSize",
    "Employment Type",
  ]);

  await writeTextFile(
    path.join(publicDir, "public-job-feed-data-dictionary.csv"),
    rowsToCsv(["Field", "Category", "Description", "SharingNote"], dataDictionaryRows)
  );
  await writeTextFile(path.join(publicDir, "public-job-feed-data-dictionary.md"), buildDataDictionaryMarkdown(dataDictionaryRows));
  await writeTextFile(
    path.join(publicDir, "OPERATOR_NOTES.md"),
    buildOperatorNotes(releaseTimestamp, latestSummary, sliceSummaryRows, dedupeSummaryRows)
  );
  await writeTextFile(path.join(publicDir, "PUBLISHING_PREP.md"), buildPublishingPrep(releaseTimestamp));
}

function buildMarkdown(releaseTimestamp, latestSummary, sliceSummaryRows, dedupeSummaryRows) {
  const lines = [
    "# Public Job Feed Internal Release Summary",
    "",
    `Generated: ${releaseTimestamp}`,
    "",
    "## Counts",
    "",
    `- Total rows: ${latestSummary.TotalRows}`,
    `- ATS included: ${latestSummary.ATSIncluded || ""}`,
    `- Writer focus: ${getSliceCount(sliceSummaryRows, "writer-focus")}`,
    `- Strong matches / top: ${getSliceCount(sliceSummaryRows, "strong-matches")}`,
    `- Remote US likely: ${getSliceCount(sliceSummaryRows, "remote-us-likely")}`,
    `- Remote writer focus: ${getSliceCount(sliceSummaryRows, "remote-writer-focus")}`,
    `- Salary detected: ${getSliceCount(sliceSummaryRows, "salary-detected")}`,
    `- Review needed: ${getSliceCount(sliceSummaryRows, "review-needed")}`,
    `- Demoted high-score: ${getSliceCount(sliceSummaryRows, "demoted-high-score")}`,
    `- Deduped firehose: ${getDedupeCount(dedupeSummaryRows, "deduped-firehose")}`,
    `- Deduped writer focus: ${getDedupeCount(dedupeSummaryRows, "deduped-writer-focus")}`,
    `- Deduped strong/top: ${getDedupeCount(dedupeSummaryRows, "deduped-top")}`,
    `- Deduped remote writer focus: ${getDedupeCount(dedupeSummaryRows, "deduped-remote-writer-focus")}`,
    "",
    "## Recommended Google Sheets Source",
    "",
    "`data/jobs/gsheet-package/latest/01_good_documentation_jobs.csv`",
    "",
    "Use Good Documentation Jobs as the primary upload and preserve the existing `remote_jobs_pivot` derived view. `02_company_coverage.csv` and `03_top_matches_full.csv` remain available for internal diagnostics. The full firehose remains available internally for debugging and audit work.",
    "",
    "## Files",
    "",
    ...sliceExplanations.map(([file, explanation]) => `- \`${file}\`: ${explanation}`),
    "",
    "## Internal Docs",
    "",
    "- `OPERATOR_NOTES.md`: internal operator notes for file selection and sanity checks.",
    "- `PUBLISHING_PREP.md`: internal prep notes for moving selected CSVs into Google Sheets and sharing the Sheet link.",
    "- `public-job-feed-data-dictionary.csv/md`: internal column reference for review and future Sheet tabs.",
    "",
    "## Notes",
    "",
    "Rows are preserved in the main latest feed and firehose export. Quality issues, possible duplicates, and cross-ATS duplicates are flagged for review instead of being deleted.",
    "",
    "Deduped exports are convenience views for sharing and review. They select one representative row per duplicate group, but the complete firehose remains available unchanged.",
    "",
    "This release does not publish to Substack automatically. The repo Markdown docs are internal operator/publisher notes, not the final public presentation layer.",
    "",
  ];

  return lines.join("\n");
}

async function writeSummaryMarkdown(publicDir, releaseTimestamp) {
  const slicesDir = path.join(publicDir, "slices");
  const latestSummaryMarkdownPath = path.join(publicDir, "public-job-feed-summary.md");
  const latestSummary = await readJsonFile(path.join(publicDir, "public-job-feed-latest-summary.json"));
  const sliceSummaryRows = await readJsonFile(path.join(slicesDir, "public-job-feed-slice-summary.json"));
  const dedupeSummaryRows = await readJsonFile(
    path.join(slicesDir, "deduped", "public-job-feed-dedupe-summary.json")
  );
  const markdown = buildMarkdown(releaseTimestamp, latestSummary, sliceSummaryRows, dedupeSummaryRows);

  await writeTextFile(latestSummaryMarkdownPath, markdown);
}

async function optionalStat(file) {
  return fs.lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
}

async function buildRelease(jobs, batchesRoot, stage, runId, { profile, archive }) {
  const timestamp = getTimestampParts(new Date());
  const publicDir = path.join(stage, "public");
  const archiveName = path.join("public/releases", timestamp.folder);
  const releaseDir = archive ? path.join(stage, archiveName) : null;
  const index = path.join(jobs, "index");
  const stagedIndex = path.join(stage, "index");
  const ledger = "history/fetch-events";
  await assertHistoryIdle(index);
  let unexpectedLedgerEntry = false;
  // Seed the private ledger with saved events. Only install months the ledger changed.
  if (await optionalStat(path.join(index, ledger))) {
    await safeDirectory(path.join(index, ledger));
    await ensureDir(path.join(stagedIndex, ledger));
    for (const name of await fs.readdir(path.join(index, ledger))) {
      const file = path.join(index, ledger, name);
      await regularFile(file);
      if (name.endsWith(".jsonl.gz")) await fs.copyFile(file, path.join(stagedIndex, ledger, name), fs.constants.COPYFILE_FICLONE);
      else unexpectedLedgerEntry = true;
    }
  }
  const indexName = "batch-index.json";
  const cache = "state/curated-submissions-cache.json";
  const savedCurated = "reports/curated-submissions-included.json";
  const indexedAt = new Date().toISOString();
  const decision = (Mode, Reason) => perf.begin("release.indexDecision", { Mode, Reason })?.("complete");
  async function mergeIndex(rows, onInputsVerified) {
    const comparison = {};
    await perf.measure("release.validateIndex", async () => {
      const invalid = rows.find(row => row.IndexStatus !== "OK" &&
        row.IndexIssue !== "missing summary | missing fetch log | missing feed");
      if (invalid) throw new Error("Incomplete batch " + invalid.BatchName + ": " + invalid.IndexIssue);
      if (await optionalStat(path.join(index, indexName))) {
        const prior = await readJsonFile(path.join(index, indexName));
        if (perf.currentDirectory()) perf.optional(() => {
          const current = new Map(rows.map(row => [row.BatchName, row]));
          let same = 0, changed = 0, unknown = 0, missing = 0;
          for (const row of prior) {
            const other = current.get(row.BatchName);
            if (!other) { missing++; continue; }
            if (batchFiles.some(file => !row.SourceSHA256?.[file] || !other.SourceSHA256?.[file])) unknown++;
            else if (batchFiles.every(file => row.SourceSHA256[file] === other.SourceSHA256[file])) same++;
            else changed++;
          }
          Object.assign(comparison, { SameSourceTriples: same, ChangedSourceTriples: changed, Unknown: unknown, Missing: missing, Added: rows.length - (prior.length - missing) });
        });
        const ok = new Set(rows.filter(row => row.IndexStatus === "OK").map(row => row.BatchName));
        for (const row of prior) if (row.IndexStatus === "OK" && !ok.has(row.BatchName)) {
          throw new Error("Previously indexed source is missing or invalid: " + row.BatchName);
        }
      }
    }, comparison);
    return perf.measure("release.merge", () => mergeBatches({ ats: "all", onInputsVerified, runId, generatedAt: timestamp.iso, batchesRoot,
      batchIndexPath: path.join(stagedIndex, indexName), titlesPath: fromRoot("data/config/job-titles.md"),
      outputDir: path.join(stage, "merged/public-feed-release"), publicRoot: publicDir,
      includeReview: true, skipCsv: false, skipJson: false,
      curated: async (titles, generatedAt) => {
        const evidence = { Mode: "operational", ConfigSHA256: null, PriorCacheSHA256: null, SavedRows: path.join(jobs, savedCurated) };
        if (await optionalStat(submissionsPath)) {
          evidence.ConfigSHA256 = await shaFile(submissionsPath);
          if (await optionalStat(path.join(jobs, cache))) {
            await regularFile(path.join(jobs, cache));
            await ensureDir(path.join(stage, "state"));
            await fs.copyFile(path.join(jobs, cache), path.join(stage, cache));
            evidence.PriorCacheSHA256 = await shaFile(path.join(stage, cache));
          }
        }
        const { rows } = await loadCuratedSubmissionRows(titles, generatedAt, { cachePath: path.join(stage, cache),
          reportPath: path.join(stage, "reports/curated-submissions-health.json") });
        if (evidence.ConfigSHA256 && await shaFile(submissionsPath) !== evidence.ConfigSHA256) {
          throw new Error("Curated submission configuration changed during this release");
        }
        await writeJsonFile(path.join(stage, savedCurated), rows);
        return { rows, evidence: { ...evidence, RowsSHA256: hash(JSON.stringify(rows)), SHA256: await shaFile(path.join(stage, savedCurated)) } };
      } }), {}, result => ({ RecordsEmitted: result.RowCount }));
  }

  let result;
  let changedMonths = [];
  let reason = "Standalone release";
  if (process.env.FEED_REFRESH_TOKEN) {
    const metrics = { ProofFilesRead: 0, ProofBytesRead: 0 };
    let verified = false;
    try {
      const rows = await perf.measure("index.reuseCheck", async () => {
        if (unexpectedLedgerEntry) throw Error("Unexpected ledger entry");
        const candidate = await readMaintenanceIndex(jobs, stagedIndex, runId, metrics);
        // Only these generation times change in an equivalent fresh index.
        for (const row of candidate.rows) row.IndexedAt = indexedAt;
        await writeIndexRows(stagedIndex, candidate.rows);
        candidate.state.GeneratedAt = indexedAt;
        await writeJsonFile(path.join(stagedIndex, "board-latest-fetch.json"), candidate.state);
        return candidate.rows;
      }, metrics);
      result = await mergeIndex(rows, () => {
        verified = true;
        decision("reuse", "Same-run outputs, inventory, ledger and source digests verified");
        perf.skipped("index.release", "Verified maintenance index");
      });
    } catch (error) {
      // Merge checks every participating source before curated collection or output writes.
      // Once those checks pass, a subsequent failure is an ordinary release failure.
      if (verified) throw error;
      reason = error.message;
    }
  }
  if (!result) {
    decision("rebuild", reason);
    const rebuilt = await indexBatches(stagedIndex, indexedAt);
    changedMonths = rebuilt.changedMonths;
    result = await mergeIndex(rebuilt.rows);
  }
  const { canonicalDigests, ...merged } = result;
  merged.Inputs.Index = path.join(index, indexName);
  // Use a separate heap for slice export, as in the previous release pipeline.
  await perf.measure("shortlist", () => runCommand(process.execPath, ["--max-old-space-size=16384", "-e",
    'require("./src/scripts/export-public-slices").exportPublicSlices(...JSON.parse(process.argv[1])).catch(error => { console.error(error); process.exitCode = 1; })',
    JSON.stringify([publicDir, { profile, writeFullSlices: profile === "full" }, timestamp.iso, merged.RowCount])]), { RecordsExpected: merged.RowCount, Profile: profile });
  await writeInternalDocs(publicDir, timestamp.iso);
  await updateDataDictionaryFreshnessNotes(publicDir);
  await writeSummaryMarkdown(publicDir, timestamp.iso);
  const outputs = {};
  for (const name of await listFiles(publicDir)) {
    const file = path.join(publicDir, name);
    if ((await fs.lstat(file)).isFile()) outputs[name] = await shaFile(file);
  }
  verifyCanonicalOutputs(canonicalDigests, outputs);
  for (const name of requiredOutputs(profile)) if (!outputs[name]) throw new Error("Missing release output: " + name);
  if (releaseDir) await copyArchive(publicDir, releaseDir, outputs);
  const receipt = path.join("reports", receiptName);
  await writeJsonFile(path.join(stage, receipt), { ...merged, State: "VALIDATED", GeneratedAt: timestamp.iso,
    Destination: path.join(jobs, "public"), Outputs: outputs, Profile: profile, ArchiveEnabled: archive,
    ReleaseFolder: archive ? path.join(jobs, archiveName) : null });
  const names = [];
  for (const name of await listFiles(stage)) {
    if (name === receipt || name.startsWith(archiveName + path.sep)) continue;
    if (name.startsWith("index/" + ledger + "/") && !changedMonths.includes(path.basename(name, ".jsonl.gz"))) continue;
    names.push(name);
  }
  if (archive) names.push(archiveName);
  await assertHistoryIdle(index);
  await promoteStaged(jobs, stage, [...names, receipt], { files: true, exclusive: [archiveName] });
  console.log("Public release complete.", runId, "Rows:", merged.RowCount);
}

async function main() {
  const options = releaseOptions();
  const jobs = fromRoot("data/jobs");
  const batchesRoot = path.join(jobs, "batches");
  const token = process.env.FEED_REFRESH_TOKEN;
  const runId = token ? process.env.FEED_RUN_ID : randomUUID();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId || "")) throw new Error("Invalid release run ID");
  await withRefreshLock(fromRoot(), async () => {
    await runCommand("npm", ["run", "jobs:check-local-files"]);
    await withBatchMaintenance(batchesRoot, "release", async () => {
      let stage;
      if (process.env.PJF_LEAF_COMMANDS === "1") {
        stage = path.join(jobs, ".release-" + runId);
        await fs.mkdir(stage, { mode: 0o700 });
      } else stage = await fs.mkdtemp(path.join(jobs, ".release-"));
      if (require('../lib/board-cooperative-pilot').active()) require('../lib/board-cooperative-pilot').bindReleaseStage(stage);
      try { await buildRelease(jobs, batchesRoot, stage, runId, options); }
      catch (error) { throw new Error("Release failed. Review " + stage + ". " + error.message, { cause: error }); }
    });
    await runOptionalNodeScript("src/scripts/report-ats-health.js", [], "ATS health report");
    await runOptionalNodeScript("src/scripts/report-crawl-coverage.js", [], "crawl coverage report");
  }, token);
}

if (require.main === module) (async () => {
  const pilot = require('../lib/board-cooperative-pilot');
  const active = pilot.active();
  if (active) await pilot.enterStage('release');
  await perf.measure("release", main);
  if (active) await pilot.finishStage('release');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { if (process.env.PJF_STAGE_SCOPE === 'release' && process.connected) process.disconnect(); });
