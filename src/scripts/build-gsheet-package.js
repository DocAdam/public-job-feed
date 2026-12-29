const perf = require("../lib/run-performance");
const { employmentCoverage, sheetRange, employmentImportNotes } = require("../lib/employment-type-report");
const { packageEligibility } = require("../lib/public-package-eligibility");
const fs = require("fs/promises");
const path = require("path");
const { createHash } = require("node:crypto");
const { spawn } = require("child_process");
const { parseCsvRecords, rowsToCsv, writeLargeCsvFile } = require("../lib/csv");
const {
  SIMPLE_COMPANY_COVERAGE_HEADERS,
  SIMPLE_FORMULA_HEADERS,
  SIMPLE_PUBLIC_HEADERS,
  START_HERE_HEADERS,
  buildSimpleCompanyCoverageRow,
  buildSimpleFormulaRow,
  buildSimplePublicRow,
  buildStartHereRow,
  getLastCheckedRange,
} = require("../lib/simple-public-export");
const { ensureDir, fromRoot, readJsonFile, writeJsonFile, writeTextFile } = require("../lib/files");
const { manifestCsv } = require("../lib/package-manifest");
const { withMutablePackage } = require("../lib/package-history-guard");
const { promoteStaged: promotePackageDirectories } = require("../lib/staged-publication");
const { verifyRelease } = require("../lib/feed-release-evidence");
const { withRefreshLock } = require("../lib/feed-refresh-lock");
const { checkCandidateUrls } = require("./check-gsheet-url-health");
const { safeDirectory } = require("../lib/batch-maintenance");
const { regular, exists } = require("../lib/job-history-access");
const { packageIdentity, packageHash, previousPackage } = require("../lib/package-status");
const { readPackageTimestamp } = require("../lib/package-time");
const { spreadsheetRows } = require("../lib/export-validation");

const publicDir = fromRoot("data", "jobs", "public");
const reportsDir = fromRoot("data", "jobs", "reports");
const packageRoot = fromRoot("data", "jobs", "gsheet-package");
const topMatchesCsvPath = path.join(publicDir, "public-job-feed-deduped-top.csv");
const topMatchesJsonPath = path.join(publicDir, "public-job-feed-deduped-top.json");
const companyCoverageJsonPath = path.join(reportsDir, "company-coverage.json");
const crawlCoverageSummaryPath = path.join(reportsDir, "crawl-coverage-summary.json");

const packageFiles = [
  {
    sourcePath: topMatchesCsvPath,
    fileName: "03_top_matches_full.csv",
    tabName: "Top Matches",
    recommendedPrimary: false,
    recommendedUse: "Diagnostic/internal review",
    purpose: "Detailed high-signal deduped shortlist with diagnostic columns.",
    notes: "Use when you want scoring, dedupe, and source diagnostics. Start with the simple CSV for public-facing Sheets.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "public-job-feed-deduped-remote-writer-focus.csv"),
    fileName: "04_remote_writer_focus.csv",
    tabName: "Remote Writer Focus",
    recommendedPrimary: false,
    recommendedUse: "Optional remote-only tab",
    purpose: "Remote-friendly writer-focused review set.",
    notes: "Use when you want remote-only browsing.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "public-job-feed-deduped-writer-focus.csv"),
    fileName: "05_writer_focus.csv",
    tabName: "Writer Focus",
    recommendedPrimary: false,
    recommendedUse: "Broader exploration",
    purpose: "Broader deduped writer/docs/content review set.",
    notes: "Use when Top Matches is too narrow.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "public-job-feed-latest.csv"),
    fileName: "06_full_firehose.csv",
    tabName: "Full Firehose",
    recommendedPrimary: false,
    recommendedUse: "Internal/debug only",
    purpose: "Complete latest CSV with all rows preserved.",
    notes: "Large file. Avoid unless debugging or auditing the full firehose.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "public-job-feed-data-dictionary.csv"),
    fileName: "07_data_dictionary.csv",
    tabName: "Data Dictionary",
    recommendedPrimary: false,
    recommendedUse: "Reference tab",
    purpose: "Column reference for Sheet users and internal review.",
    notes: "Useful as a separate Google Sheets tab.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "slices", "public-job-feed-slice-summary.csv"),
    fileName: "08_slice_summary.csv",
    tabName: "Slice Summary",
    recommendedPrimary: false,
    recommendedUse: "Internal summary tab",
    purpose: "Counts and quick metrics for each generated slice.",
    notes: "Optional summary tab.",
    required: false,
  },
  {
    sourcePath: path.join(reportsDir, "ats-health-summary.csv"),
    fileName: "09_ats_health.csv",
    tabName: "ATS Health",
    recommendedPrimary: false,
    recommendedUse: "Internal health tab",
    purpose: "High-level ATS health and fetch status summary.",
    notes: "Optional operator context.",
    required: false,
  },
  {
    sourcePath: path.join(reportsDir, "ats-scale-recommendations.csv"),
    fileName: "10_ats_recommendations.csv",
    tabName: "ATS Recommendations",
    recommendedPrimary: false,
    recommendedUse: "Internal planning tab",
    purpose: "Current scale recommendations by ATS.",
    notes: "Optional operator context.",
    required: false,
  },
  {
    sourcePath: path.join(publicDir, "slices", "public-job-feed-demoted-high-score.csv"),
    fileName: "11_demoted_high_score.csv",
    tabName: "Demoted High Score",
    recommendedPrimary: false,
    recommendedUse: "Internal diagnostic tab",
    purpose: "Rows demoted by Writer Fit v3 penalties or A/B tier guardrails.",
    notes: "Optional diagnostic tab for reviewing false-positive score reductions.",
    required: false,
  },
  {
    sourcePath: path.join(publicDir, "public-job-feed-summary.md"),
    fileName: "SOURCE_SUMMARY.md",
    tabName: "",
    recommendedPrimary: false,
    recommendedUse: "Internal notes",
    purpose: "Internal release/source summary copied beside package CSVs.",
    notes: "Markdown file, not a Sheet tab.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "OPERATOR_NOTES.md"),
    fileName: "OPERATOR_NOTES.md",
    tabName: "",
    recommendedPrimary: false,
    recommendedUse: "Internal notes",
    purpose: "Internal operator notes for sanity checks and file choice.",
    notes: "Internal-only Markdown.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "PUBLISHING_PREP.md"),
    fileName: "PUBLISHING_PREP.md",
    tabName: "",
    recommendedPrimary: false,
    recommendedUse: "Internal notes",
    purpose: "Internal publishing prep notes for manual Google Sheets handoff.",
    notes: "Internal-only Markdown.",
    required: true,
  },
  {
    sourcePath: path.join(reportsDir, "project-status-dashboard.md"),
    fileName: "PROJECT_STATUS_DASHBOARD.md",
    tabName: "",
    recommendedPrimary: false,
    recommendedUse: "Internal status",
    purpose: "Internal project status dashboard at package time.",
    notes: "Optional Markdown status context.",
    required: false,
  },
];

const fullFirehoseFileName = "06_full_firehose.csv";
const fullFirehosePackageFile = packageFiles.find((fileConfig) => fileConfig.fileName === fullFirehoseFileName);
const timestampedPackageFiles = packageFiles.filter((fileConfig) => fileConfig.fileName !== fullFirehoseFileName);
const dailyPackageFileNames = new Set([
  "03_top_matches_full.csv",
  "07_data_dictionary.csv",
  "09_ats_health.csv",
  "10_ats_recommendations.csv",
  "SOURCE_SUMMARY.md",
  "OPERATOR_NOTES.md",
  "PUBLISHING_PREP.md",
  "PROJECT_STATUS_DASHBOARD.md",
]);
const dailyPackageFiles = packageFiles.filter((fileConfig) => dailyPackageFileNames.has(fileConfig.fileName));

function sortableNumber(value, fallback) {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : fallback;
}

function sortSimpleJobRowsForUpload(rows) {
  return [...rows].sort((left, right) => {
    const leftAge = sortableNumber(left["Age (Days)"], Number.POSITIVE_INFINITY);
    const rightAge = sortableNumber(right["Age (Days)"], Number.POSITIVE_INFINITY);
    const leftScore = sortableNumber(left["Writer Fit Score"], Number.NEGATIVE_INFINITY);
    const rightScore = sortableNumber(right["Writer Fit Score"], Number.NEGATIVE_INFINITY);

    return (
      leftAge - rightAge
      || rightScore - leftScore
      || String(left.Company || "").localeCompare(String(right.Company || ""))
      || String(left.Title || "").localeCompare(String(right.Title || ""))
      || String(left["Apply Link"] || left.Apply || "").localeCompare(String(right["Apply Link"] || right.Apply || ""))
    );
  });
}

function normalizedText(value) {
  return String(value || "").trim().toLowerCase();
}

function getApplyValue(row) {
  return row["Apply Link"] || row.Apply || "";
}

function getPublicSheetGroupingKey(row) {
  return [row.Company, row.Title, row["Employment Type"] || "Not stated"].map(normalizedText).join("|");
}

function compareRepresentativeRows(left, right) {
  const leftAge = sortableNumber(left["Age (Days)"], Number.POSITIVE_INFINITY);
  const rightAge = sortableNumber(right["Age (Days)"], Number.POSITIVE_INFINITY);
  const leftScore = sortableNumber(left["Writer Fit Score"], Number.NEGATIVE_INFINITY);
  const rightScore = sortableNumber(right["Writer Fit Score"], Number.NEGATIVE_INFINITY);

  return (
    leftAge - rightAge
    || rightScore - leftScore
    || String(left.Location || "").localeCompare(String(right.Location || ""))
    || String(getApplyValue(left)).localeCompare(String(getApplyValue(right)))
  );
}

function buildGroupedLocationSummary(rows) {
  const locations = Array.from(
    new Set(rows.map((row) => String(row.Location || "").trim()).filter(Boolean))
  ).sort((left, right) => left.localeCompare(right));
  const visibleLocations = locations.slice(0, 8).join("; ");
  const hiddenCount = locations.length - 8;
  const suffix = hiddenCount > 0 ? `; +${hiddenCount} more` : "";

  return `Multiple locations (${rows.length} postings): ${visibleLocations}${suffix}`;
}

function getGroupedWorkArrangement(rows) {
  const arrangements = new Set(rows.map((row) => normalizedText(row["Work Arrangement"])));
  // A combined listing must stay discoverable in the existing remote filter if
  // at least one location-specific posting is remote.
  if (arrangements.has("remote")) return "Remote";
  if (arrangements.has("hybrid")) return "Hybrid";
  if (arrangements.has("onsite")) return "Onsite";
  return rows[0]["Work Arrangement"] || "";
}

function getGroupedRepresentative(rows) {
  const arrangement = getGroupedWorkArrangement(rows);
  const preferredRows = rows.filter(
    (row) => normalizedText(row["Work Arrangement"]) === normalizedText(arrangement)
  );
  return [...(preferredRows.length ? preferredRows : rows)].sort(compareRepresentativeRows)[0];
}

function getAdditionalApplyLinks(rows, representative) {
  return Array.from(
    new Set(rows.map((row) => String(getApplyValue(row) || "").trim()).filter(Boolean))
  )
    .filter((url) => url !== getApplyValue(representative))
    .join(" | ");
}

function getEarliestPostedDate(rows) {
  const dates = rows.map((row) => String(row["Posted Date"] || "").trim()).filter(Boolean).sort();
  return dates[0] || "";
}

function getLargestAgeDays(rows) {
  const ages = rows
    .map((row) => sortableNumber(row["Age (Days)"], null))
    .filter((age) => age !== null)
    .sort((left, right) => right - left);

  return ages.length ? ages[0] : "";
}

function parseSimpleUtcDateTime(value) {
  const text = String(value || "").trim();
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\s+UTC$/i);
  if (!match) {
    return 0;
  }

  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5])
  );
}

function getNewestLastChecked(rows) {
  return [...rows]
    .sort((left, right) => parseSimpleUtcDateTime(right["Last Checked"]) - parseSimpleUtcDateTime(left["Last Checked"]))
    .map((row) => row["Last Checked"] || "")
    .find(Boolean) || "";
}

function groupPublicSheetCountryPostings(rows) {
  const groupedRows = [];
  const groups = new Map();

  for (const row of rows) {
    const key = row["Employment Type"] === "Needs review" ? `review:${groups.size}` : getPublicSheetGroupingKey(row);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(row);
  }

  for (const groupRows of groups.values()) {
    const distinctLocations = new Set(groupRows.map((row) => normalizedText(row.Location)).filter(Boolean));
    if (groupRows.length === 1 || distinctLocations.size < 2) {
      // Different ATS records can represent separate openings at one location.
      // Consolidation is deliberately limited to exact-title location variants.
      groupedRows.push(...groupRows);
      continue;
    }

    const representative = getGroupedRepresentative(groupRows);
    groupedRows.push({
      ...representative,
      Location: buildGroupedLocationSummary(groupRows),
      "Additional Apply Links": getAdditionalApplyLinks(groupRows, representative),
      "Work Arrangement": getGroupedWorkArrangement(groupRows),
      "Posted Date": getEarliestPostedDate(groupRows),
      "Age (Days)": getLargestAgeDays(groupRows),
      "Last Checked": getNewestLastChecked(groupRows),
    });
  }

  return groupedRows;
}

const latestCleanFiles = [
  {
    sourcePath: topMatchesCsvPath,
    fileName: "03_top_matches_full.csv",
    tabName: "Top Matches",
    recommendedPrimary: false,
    recommendedUse: "Diagnostic/internal review",
    purpose: "Detailed high-signal deduped shortlist with diagnostic columns.",
    notes: "Use only when you want diagnostics beyond the simple public sheet.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "public-job-feed-data-dictionary.csv"),
    fileName: "04_data_dictionary.csv",
    tabName: "Data Dictionary",
    recommendedPrimary: false,
    recommendedUse: "Reference tab",
    purpose: "Column reference for Sheet users and internal review.",
    notes: "Useful as a separate Google Sheets tab.",
    required: true,
  },
  {
    sourcePath: path.join(reportsDir, "ats-health-summary.csv"),
    fileName: "05_ats_health.csv",
    tabName: "ATS Health",
    recommendedPrimary: false,
    recommendedUse: "Internal health tab",
    purpose: "High-level ATS health and fetch status summary.",
    notes: "Optional operator context.",
    required: false,
  },
  {
    sourcePath: path.join(reportsDir, "ats-scale-recommendations.csv"),
    fileName: "06_ats_recommendations.csv",
    tabName: "ATS Recommendations",
    recommendedPrimary: false,
    recommendedUse: "Internal planning tab",
    purpose: "Current scale recommendations by ATS.",
    notes: "Optional operator context.",
    required: false,
  },
  {
    sourcePath: path.join(publicDir, "slices", "public-job-feed-demoted-high-score.csv"),
    fileName: "09_demoted_high_score.csv",
    tabName: "Demoted High Score",
    recommendedPrimary: false,
    recommendedUse: "Internal diagnostic tab",
    purpose: "Rows demoted by Writer Fit v3 penalties or A/B tier guardrails.",
    notes: "Optional diagnostic tab for reviewing false-positive score reductions.",
    required: false,
  },
];

const topOnlyFiles = [
  {
    sourcePath: topMatchesCsvPath,
    fileName: "top_matches.csv",
    tabName: "Top Matches",
    recommendedPrimary: false,
    recommendedUse: "Diagnostic/internal review",
    purpose: "Detailed high-signal deduped shortlist with diagnostic columns.",
    notes: "Use only if you want scoring, duplicate, and source diagnostics.",
    required: true,
  },
  {
    sourcePath: path.join(publicDir, "public-job-feed-data-dictionary.csv"),
    fileName: "data_dictionary.csv",
    tabName: "Data Dictionary",
    recommendedPrimary: false,
    recommendedUse: "Reference tab",
    purpose: "Column reference for Sheet users and internal review.",
    notes: "Use as an optional Sheet tab.",
    required: true,
  },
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

function getArgValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1 || index + 1 >= process.argv.length) {
    return fallback;
  }

  return process.argv[index + 1];
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }

  return String(value).toLowerCase() !== "false";
}

function getProfile() {
  const profile = String(getArgValue("--profile", "full")).trim().toLowerCase();
  if (!["daily", "full"].includes(profile)) {
    throw new Error(`Unsupported --profile value: ${profile}. Use daily or full.`);
  }

  return profile;
}

async function fileStat(filePath) {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    return null;
  }
}

function runCommand(command, args) {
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

async function runOptionalCommand(command, args, label) {
  if (process.env.PJF_STAGE_SCOPE === 'package' && require('../lib/board-cooperative-pilot').active()) {
    if (command !== 'npm' || args.join(' ') !== 'run jobs:crawl-coverage') throw new Error('Unsupported package child');
    if (process.env.PJF_R1BB_COVERAGE === 'disabled') return;
    return runRegisteredCoverage();
  }
  try {
    await runCommand(command, args);
  } catch (error) {
    console.warn(`Warning: ${label} failed: ${error.message}`);
  }
}

// The fixture starts the report directly. npm is not started in this path, so
// the refresh owner can register the actual writer as the builder's child.
async function runRegisteredCoverage() {
  const pilot=require('../lib/board-cooperative-pilot'),scope='crawl-coverage';
  const id=await pilot.planReleaseChild(scope,fromRoot('data/jobs/reports'));
  const source=`const pilot=require('./src/lib/board-cooperative-pilot');
    process.argv[1]=require('path').resolve('src/scripts/report-crawl-coverage.js');
    (async()=>{await pilot.enterReleaseChild();try{await require('./src/scripts/report-crawl-coverage').main();await pilot.finishReleaseChild('COMPLETED',null);}
    catch(error){await pilot.finishReleaseChild('FAILED',String(error.message));console.error(error);process.exitCode=1;}})()
    .catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{if(process.connected)process.disconnect();});`;
  const child=spawn(process.execPath,['-e',source],{cwd:fromRoot(),stdio:['ignore','ignore','pipe','ipc'],shell:false,
    env:{...process.env,PJF_RELEASE_CHILD_ID:id,PJF_RELEASE_CHILD_SCOPE:scope}});
  let registered=false,completion=null,failure=null,stderr='',sequence=Promise.resolve();
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});
  child.on('message',message=>{sequence=sequence.then(async()=>{
    if(message?.type==='release-child-register') {
      if(registered || message.id!==id || message.scope!==scope || message.pid!==child.pid)throw new Error('Unauthorized package child');
      const grant=await pilot.registerReleaseChild(id,scope,child.pid);registered=true;child.send(grant);
    } else if(message?.type==='release-child-complete') {
      if(!registered || completion || message.id!==id || message.scope!==scope || message.pid!==child.pid)throw new Error('Invalid package child result');
      completion=message;await pilot.completeReleaseChild(message);
    } else throw new Error('Unexpected package child message');
  }).catch(error=>{failure ||= error.message;if(child.connected)child.send({type:'board-deny'},()=>{});});});
  const exit=await new Promise(resolve=>{child.on('error',error=>{failure ||= error.message;});child.on('close',(code,signal)=>resolve({code,signal}));});
  await sequence;
  if(failure || !registered || !completion)throw new Error(failure||'Package child exited without completion evidence: '+stderr);
  await pilot.exitReleaseChild(id,child.pid,exit.code,exit.signal);
  if(exit.code!==0 || exit.signal)throw new Error(`Package child failed: code=${exit.code} signal=${exit.signal}`);
}

async function runRegisteredFirstValidator(directory,scope='first-validator') {
  const pilot=require('../lib/board-cooperative-pilot');
  pilot.assertCleanupBuilderWrite();
  const id=await pilot.planReleaseChild(scope,fromRoot('data/jobs/reports'));
  const source=`const pilot=require('./src/lib/board-cooperative-pilot'),candidate=process.argv[1];
    process.argv=[process.execPath,require('path').resolve('src/scripts/test-gsheet-package.js'),'--package-dir',candidate];
    (async()=>{await pilot.enterReleaseChild();try{await require('./src/scripts/test-gsheet-package').main();
      if(process.exitCode)await pilot.finishReleaseChild('FAILED','Validator returned nonzero');
      else await pilot.finishReleaseChild('COMPLETED',null);
    }catch(error){await pilot.finishReleaseChild('FAILED',String(error.message));console.error(error);process.exitCode=1;}})()
    .catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{if(process.connected)process.disconnect();});`;
  const child=spawn(process.execPath,['-e',source,path.resolve(directory)],{cwd:fromRoot(),stdio:['ignore','ignore','pipe','ipc'],shell:false,
    env:{...process.env,PJF_RELEASE_CHILD_ID:id,PJF_RELEASE_CHILD_SCOPE:scope}});
  let registered=false,completion=null,failure=null,sequence=Promise.resolve();
  child.stderr.pipe(process.stderr,{end:false});
  child.on('message',message=>{sequence=sequence.then(async()=>{
    if(message?.type==='release-child-register') {
      if(registered || message.id!==id || message.scope!==scope || message.pid!==child.pid)throw new Error('Unauthorized first validator');
      const grant=await pilot.registerReleaseChild(id,scope,child.pid);registered=true;child.send(grant);
    } else if(message?.type==='release-child-complete') {
      if(!registered || completion || message.id!==id || message.scope!==scope || message.pid!==child.pid)throw new Error('Invalid first validator result');
      completion=message;await pilot.completeReleaseChild(message);
    } else throw new Error('Unexpected first validator message');
  }).catch(error=>{failure ||= error.message;if(child.connected)child.send({type:'board-deny'},()=>{});});});
  const exit=await new Promise(resolve=>{child.on('error',error=>{failure ||= error.message;});child.on('close',(code,signal)=>resolve({code,signal}));});
  await sequence;
  if(failure || !registered || !completion)throw new Error(failure||'First validator exited without completion evidence');
  await pilot.exitReleaseChild(id,child.pid,exit.code,exit.signal);
  if(exit.code!==0 || exit.signal || completion.outcome!=='COMPLETED')throw new Error('First validator did not succeed');
}

async function copyPackageFile(fileConfig, outputDir) {
  const outputPath = path.join(outputDir, fileConfig.fileName);
  const stat = await fileStat(fileConfig.sourcePath);

  if (!stat || !stat.isFile()) {
    return {
      FileName: fileConfig.fileName,
      SourcePath: fileConfig.sourcePath,
      OutputPath: outputPath,
      Exists: false,
      SizeBytes: 0,
      RecommendedSheetTabName: fileConfig.tabName,
      RecommendedPrimary: Boolean(fileConfig.recommendedPrimary),
      RecommendedSecondary: Boolean(fileConfig.recommendedSecondary),
      RecommendedUse: fileConfig.recommendedUse || "",
      Purpose: fileConfig.purpose,
      Notes: `${fileConfig.required ? "Missing required source file." : "Missing optional source file."} ${
        fileConfig.notes
      }`.trim(),
    };
  }

  await ensureDir(path.dirname(outputPath));
  await fs.copyFile(fileConfig.sourcePath, outputPath);

  return {
    FileName: fileConfig.fileName,
    SourcePath: fileConfig.sourcePath,
    OutputPath: outputPath,
    Exists: true,
    SizeBytes: stat.size,
    RecommendedSheetTabName: fileConfig.tabName,
    RecommendedPrimary: Boolean(fileConfig.recommendedPrimary),
    RecommendedSecondary: Boolean(fileConfig.recommendedSecondary),
    RecommendedUse: fileConfig.recommendedUse || "",
    Purpose: fileConfig.purpose,
    Notes: fileConfig.notes,
  };
}

async function linkPackageFile(fileConfig, outputDir) {
  const outputPath = path.join(outputDir, fileConfig.fileName);
  const stat = await fileStat(fileConfig.sourcePath);

  if (!stat || !stat.isFile()) {
    return {
      FileName: fileConfig.fileName,
      SourcePath: fileConfig.sourcePath,
      OutputPath: outputPath,
      Exists: false,
      SizeBytes: 0,
      RecommendedSheetTabName: fileConfig.tabName,
      RecommendedPrimary: Boolean(fileConfig.recommendedPrimary),
      RecommendedSecondary: Boolean(fileConfig.recommendedSecondary),
      RecommendedUse: fileConfig.recommendedUse || "",
      Purpose: fileConfig.purpose,
      Notes: `${fileConfig.required ? "Missing required source file." : "Missing optional source file."} ${
        fileConfig.notes
      }`.trim(),
    };
  }

  await ensureDir(path.dirname(outputPath));
  await fs.rm(outputPath, { force: true });
  await fs.symlink(fileConfig.sourcePath, outputPath);

  return {
    FileName: fileConfig.fileName,
    SourcePath: fileConfig.sourcePath,
    OutputPath: outputPath,
    Exists: true,
    SizeBytes: stat.size,
    RecommendedSheetTabName: fileConfig.tabName,
    RecommendedPrimary: Boolean(fileConfig.recommendedPrimary),
    RecommendedSecondary: Boolean(fileConfig.recommendedSecondary),
    RecommendedUse: fileConfig.recommendedUse || "",
    Purpose: fileConfig.purpose,
    Notes: `${fileConfig.notes} Linked to the source firehose in daily mode to avoid duplicating multi-GB storage.`.trim(),
  };
}

function buildMissingGeneratedManifestRow(
  fileName,
  outputDir,
  sourcePath,
  tabName,
  recommendedPrimary,
  recommendedUse,
  purpose,
  notes,
  recommendedSecondary = false
) {
  return {
    FileName: fileName,
    SourcePath: sourcePath,
    OutputPath: path.join(outputDir, fileName),
    Exists: false,
    SizeBytes: 0,
    RecommendedSheetTabName: tabName,
    RecommendedPrimary: Boolean(recommendedPrimary),
    RecommendedSecondary: Boolean(recommendedSecondary),
    RecommendedUse: recommendedUse || "",
    Purpose: purpose,
    Notes: `Missing required source file. ${notes}`.trim(),
  };
}

async function writeGeneratedCsvFile(outputDir, fileName, sourcePath, headers, rows, manifestDetails) {
  const outputPath = path.join(outputDir, fileName);
  await writeLargeCsvFile(outputPath, rows, headers);
  const stat = await fs.stat(outputPath);

  return {
    FileName: fileName,
    SourcePath: sourcePath,
    OutputPath: outputPath,
    Exists: true,
    SizeBytes: stat.size,
    RecommendedSheetTabName: manifestDetails.tabName,
    RecommendedPrimary: Boolean(manifestDetails.recommendedPrimary),
    RecommendedSecondary: Boolean(manifestDetails.recommendedSecondary),
    RecommendedUse: manifestDetails.recommendedUse || "",
    Purpose: manifestDetails.purpose,
    Notes: manifestDetails.notes,
  };
}

async function loadTopMatchesRows() {
  const stat = await fileStat(topMatchesJsonPath);
  if (!stat || !stat.isFile()) {
    return {
      exists: false,
      rows: [],
      error: "Missing top matches JSON source.",
    };
  }

  const rows = await readJsonFile(topMatchesJsonPath);
  if (!Array.isArray(rows)) {
    return {
      exists: false,
      rows: [],
      error: "Top matches JSON source is not an array.",
    };
  }

  return {
    exists: true,
    rows,
    error: "",
  };
}

async function loadCompanyCoverageRows() {
  const stat = await fileStat(companyCoverageJsonPath);
  if (!stat || !stat.isFile()) {
    return {
      exists: false,
      rows: [],
      error: "Missing company coverage JSON source. Run npm run jobs:crawl-coverage.",
    };
  }

  const rows = await readJsonFile(companyCoverageJsonPath);
  if (!Array.isArray(rows)) {
    return {
      exists: false,
      rows: [],
      error: "Company coverage JSON source is not an array.",
    };
  }

  return {
    exists: true,
    rows,
    error: "",
  };
}

async function loadCoveragePercent() {
  const stat = await fileStat(crawlCoverageSummaryPath);
  if (!stat || !stat.isFile()) {
    return "";
  }

  const summary = await readJsonFile(crawlCoverageSummaryPath);
  return summary.CoveragePercentOverall === null || summary.CoveragePercentOverall === undefined
    ? ""
    : summary.CoveragePercentOverall;
}



async function buildSimpleCompanyCoverageFiles(outputDir, companyCoverageResult, options) {
  const sourcePath = companyCoverageJsonPath;

  if (!companyCoverageResult.exists) {
    return [
      buildMissingGeneratedManifestRow(
        options.fileName,
        outputDir,
        sourcePath,
        "Company Coverage",
        false,
        "Secondary transparency tab",
        "Simple company/ATS coverage export.",
        companyCoverageResult.error,
        true
      ),
    ];
  }

  return [
    await writeGeneratedCsvFile(
      outputDir,
      options.fileName,
      sourcePath,
      SIMPLE_COMPANY_COVERAGE_HEADERS,
      spreadsheetRows(SIMPLE_COMPANY_COVERAGE_HEADERS, companyCoverageResult.rows.map(buildSimpleCompanyCoverageRow), options.fileName),
      {
        tabName: "",
        recommendedPrimary: false,
        recommendedSecondary: false,
        recommendedUse: "Internal diagnostics",
        purpose: "Internal record of which companies/ATS sources were crawled, found jobs, failed, or remain catalog-only.",
        notes: "Keep locally for transparency and debugging; it is not part of the current public Google Sheet.",
      }
    ),
  ];
}

async function buildSimpleTopFiles(outputDir, generatedAt, topMatchesResult, options) {
  const manifestRows = [];
  const sourcePath = topMatchesJsonPath;

  if (!topMatchesResult.exists) {
    if (options.includeStartHere) {
      manifestRows.push(
        buildMissingGeneratedManifestRow(
          "00_start_here.csv",
          outputDir,
          sourcePath,
          "Start Here",
          false,
          "Package orientation",
          "One-row orientation file for the recommended upload path.",
          topMatchesResult.error
        )
      );
    }
    manifestRows.push(
      buildMissingGeneratedManifestRow(
        options.simpleFileName,
        outputDir,
        sourcePath,
        options.simpleTabName || "Top Matches",
        true,
        options.simpleRecommendedUse || "Simple public Sheet with freshness fields",
        "Minimal public-facing Top Matches export.",
        topMatchesResult.error
      )
    );
    if (options.formulaFileName) {
      manifestRows.push(
        buildMissingGeneratedManifestRow(
          options.formulaFileName,
          outputDir,
          sourcePath,
          `${options.simpleTabName || "Top Matches"} Formula`,
          false,
          "Optional Google Sheets formula version",
          "Minimal public-facing Top Matches export with HYPERLINK formulas.",
          topMatchesResult.error
        )
      );
    }
    return manifestRows;
  }

  const eligibility = packageEligibility(topMatchesResult.rows);
  const mapJobs = (project) => sortSimpleJobRowsForUpload(groupPublicSheetCountryPostings(
    eligibility.included.map((row) => ({
      ...project(row, generatedAt),
      "Writer Fit Score": row.WriterFitScore ?? "",
    })),
  ));
  const simpleRows = spreadsheetRows(SIMPLE_PUBLIC_HEADERS, mapJobs(buildSimplePublicRow), options.simpleFileName);
  const mappedFormulaRows = options.formulaFileName ? mapJobs(buildSimpleFormulaRow) : [];
  const formulaRows = spreadsheetRows(SIMPLE_FORMULA_HEADERS, mappedFormulaRows, options.formulaFileName, {
    formulaUrls: mappedFormulaRows.map((row) => row["Apply Link"]),
  });
  const startRows = options.includeStartHere ? spreadsheetRows(START_HERE_HEADERS, [
    buildStartHereRow(generatedAt, options.simpleFileName, simpleRows.length, options.coveragePercent,
      getLastCheckedRange(eligibility.included)),
  ], "00_start_here.csv") : [];

  const schema = { schemaVersion: 2, publicHeaders: SIMPLE_PUBLIC_HEADERS, formulaFileName: options.formulaFileName || "", rowCount: simpleRows.length, tableRange: sheetRange(SIMPLE_PUBLIC_HEADERS, simpleRows.length) };
  await writeJsonFile(path.join(outputDir, "public-schema.json"), schema);
  await writeJsonFile(path.join(outputDir, "employment-type-coverage.json"), {
    detailed: employmentCoverage(eligibility.included),
    public: employmentCoverage(simpleRows, true),
    tableRange: schema.tableRange,
  });
  await writeTextFile(path.join(outputDir, "EMPLOYMENT_TYPE_IMPORT.md"), employmentImportNotes(simpleRows.length));

  for (const fileName of ["public-schema.json", "employment-type-coverage.json", "EMPLOYMENT_TYPE_IMPORT.md"]) {
    manifestRows.push({ FileName: fileName, SourcePath: sourcePath, OutputPath: path.join(outputDir, fileName), Exists: true,
      SizeBytes: (await fs.stat(path.join(outputDir, fileName))).size, RecommendedPrimary: false,
      RecommendedUse: "Employment type reference", Purpose: "Public schema, coverage, or Sheet import instructions." });
  }

  manifestRows.push(await writeGeneratedCsvFile(
    outputDir, "public-package-exclusions.csv", sourcePath,
    ["Title", "Company", "URL", "ReviewedAt", "Reason"], eligibility.excluded,
    { recommendedUse: "Internal eligibility audit", purpose: "Exact-URL exclusions from public package rows.", notes: "Raw source records and scores are preserved." }
  ));
  if (options.includeStartHere) {
    manifestRows.push(
      await writeGeneratedCsvFile(
        outputDir,
        "00_start_here.csv",
        sourcePath,
        START_HERE_HEADERS,
        startRows,
        {
          tabName: "Start Here",
          recommendedPrimary: false,
          recommendedUse: "Package orientation",
          purpose: "One-row orientation file for the recommended upload path.",
          notes: "Freshness is based on Last Checked and Report Run Date. Always click Apply Link to confirm the job is still open.",
        }
      )
    );
  }

  manifestRows.push(
    await writeGeneratedCsvFile(
      outputDir,
      options.simpleFileName,
      sourcePath,
      SIMPLE_PUBLIC_HEADERS,
      simpleRows,
      {
        tabName: options.simpleTabName || "Top Matches",
        recommendedPrimary: true,
        recommendedUse: options.simpleRecommendedUse || "Simple public Sheet with freshness fields",
        purpose: "Minimal public-facing Top Matches export, sorted by newest jobs first and then highest Writer Fit Score.",
        notes: "Recommended public Google Sheet upload. Apply Link is a plain URL that Google Sheets usually auto-links. Known country-specific posting campaigns may be grouped for readability; full detail remains in Top Matches Full.",
      }
    )
  );

  if (options.formulaFileName) {
    manifestRows.push(
      await writeGeneratedCsvFile(
        outputDir,
        options.formulaFileName,
        sourcePath,
        SIMPLE_FORMULA_HEADERS,
        formulaRows,
        {
          tabName: `${options.simpleTabName || "Top Matches"} Formula`,
          recommendedPrimary: false,
          recommendedUse: "Optional Google Sheets formula version",
          purpose: "Minimal public-facing Top Matches export with HYPERLINK formulas, sorted like the plain URL file.",
          notes: "Use only if you want the Apply column prefilled with Google Sheets HYPERLINK formulas.",
        }
      )
    );
  }

  return manifestRows;
}

function buildPackageReadme(generatedAt, manifestRows) {
  const copiedCsvRows = manifestRows.filter((row) => row.Exists && row.FileName.endsWith(".csv"));
  const includesFullFirehose = copiedCsvRows.some((row) => row.FileName === fullFirehoseFileName);

  return [
    "# Google Sheets Handoff Package",
    "",
    `Generated: ${generatedAt}`,
    "See EMPLOYMENT_TYPE_IMPORT.md for Employment Type and the actual table and pivot source range.",
    "",
    "This folder is a local handoff package for manually uploading selected CSVs to Google Sheets. It does not upload anything, publish anything, or replace the source exports.",
    "",
    "## Current Public Google Sheet",
    "",
    "1. `01_good_documentation_jobs`: the main public jobs table, replaced from `01_good_documentation_jobs.csv`.",
    "2. `remote_jobs_pivot`: the existing filtered remote-jobs view derived from the main jobs table. Preserve this tab when replacing main-tab data.",
    "",
    "## Main Public File",
    "",
    "`01_good_documentation_jobs.csv` is the main tab for normal users. It is small, deduped, high-signal, and intentionally minimal.",
    "",
    "`02_company_coverage.csv` is retained locally for internal transparency and debugging. It is not part of the current public Sheet.",
    "",
    "The data is generated from ATS/company catalogs and may not be exhaustive for every employer.",
    "",
    "Use `03_top_matches_full.csv` only for internal diagnostic columns. The public remote tab is maintained in Google Sheets as a filtered view of the main table.",
    "",
    "`11_demoted_high_score.csv` is optional diagnostic evidence for roles that previously looked high-scoring but were demoted by Writer Fit v3.",
    "",
    "## Full Firehose Warning",
    "",
    includesFullFirehose
      ? "`06_full_firehose.csv` may be large. It is kept only in the `latest` package for debugging or auditing the full firehose."
      : "Timestamped packages intentionally omit `06_full_firehose.csv` to avoid duplicating multi-GB processing files. The firehose remains available in `data/jobs/gsheet-package/latest/`.",
    "",
    "## Freshness Fields",
    "",
    "- `Posted Date` = parsed source date; it can be a publication, creation, update, or start date, not a verified original posting date.",
    "- `Age (Days)` = days between Posted Date and the report generation date. A blank can mean the source date is missing or cannot be parsed, including relative dates.",
    "- `Last Checked` = when the system last saw the job in the ATS.",
    "- `Report Run Date` = package generation time, stored in `00_start_here.csv` instead of repeated on every job row.",
    "- A recently checked job is more likely to still be open, but users should always click through to verify.",
    "",
    "## Links",
    "",
    "The simple jobs CSV keeps `Apply Link` as a plain URL. Google Sheets usually auto-links URLs, or you can use Insert > Link if needed.",
    "When exact company/title postings are consolidated across locations, `Additional Apply Links` preserves the other location-specific application URLs.",
    "",
    "## Suggested First Filter",
    "",
    "- `01_good_documentation_jobs.csv` is sorted by `Age (Days)` ascending, then `Writer Fit Score` descending.",
    "- Use `Work Arrangement` as a filter, not a score.",
    "- Preserve the existing `remote_jobs_pivot` tab when replacing the main tab's values.",
    "",
    "## CSV Files Included",
    "",
    ...copiedCsvRows.map((row) => `- \`${row.FileName}\` -> ${row.RecommendedSheetTabName || "No tab"}`),
    "",
    "## Internal Notes",
    "",
    "`OPERATOR_NOTES.md`, `PUBLISHING_PREP.md`, `SOURCE_SUMMARY.md`, and `PROJECT_STATUS_DASHBOARD.md` are internal operator/publisher notes. They are not the final public presentation layer.",
    "",
  ].join("\n");
}

function buildTopMatchesReadme(generatedAt) {
  return [
    "# Top Matches Package",
    "",
    `Generated: ${generatedAt}`,
    "See EMPLOYMENT_TYPE_IMPORT.md for Employment Type and the actual table and pivot source range.",
    "",
    "`top_matches_simple.csv` is the recommended upload file for the Google Sheets / Substack workflow.",
    "",
    "It is deduped, high-signal, and intentionally minimal. Use `top_matches.csv` only if you want diagnostic/internal review columns.",
    "",
    "The full firehose still exists internally under `data/jobs/public/public-job-feed-latest.csv` and in the broader package, but it is not part of this small top-only package.",
    "",
    "The score is a ranking aid, not a guarantee. Location and remote fields are filters, not part of Writer Fit v3 scoring.",
    "",
    "## Freshness Fields",
    "",
    "- `Posted Date` = parsed source date; it can be a publication, creation, update, or start date, not a verified original posting date.",
    "- `Age (Days)` = days between Posted Date and the report generation date. A blank can mean the source date is missing or cannot be parsed, including relative dates.",
    "- `Last Checked` = when the system last saw the job in the ATS.",
    "- `Report Run Date` = package generation time, stored in the package's Start Here file instead of repeated on every job row.",
    "- A recently checked job is more likely to still be open, but users should always click through to verify.",
    "",
    "## Links",
    "",
    "`top_matches_simple.csv` keeps Apply Link as a plain URL. Google Sheets usually auto-links URLs, or you can use Insert > Link if needed. `top_matches_simple_with_formula.csv` is also included if you want a prebuilt `Apply` hyperlink formula column.",
    "",
    "See `EMPLOYMENT_TYPE_IMPORT.md` for Employment Type labels and the actual table and pivot source range.",
    "",
    "## Recommended Google Sheets Filters",
    "",
    "- `ExportQualityFlag` = `OK`",
    "- `PossibleDuplicate` = `FALSE` if you want a stricter first pass",
    "- Sort by newest jobs first, then highest writer-fit score",
    "- Use `RemoteStatus` and `USRemoteEligible` as filters, not score",
    "",
    "## Files",
    "",
    "- `top_matches_simple.csv`: primary clean public Sheet upload file",
    "- `top_matches_simple_with_formula.csv`: optional formula version with an `Apply` hyperlink column",
    "- `top_matches.csv`: detailed diagnostics/internal review file",
    "- `data_dictionary.csv`: optional reference tab",
    "",
  ].join("\n");
}

function buildCleanPackageReadme(generatedAt, manifestRows) {
  const copiedCsvRows = manifestRows.filter((row) => row.Exists && row.FileName.endsWith(".csv"));

  return [
    "# Clean Google Sheets Handoff Package",
    "",
    `Generated: ${generatedAt}`,
    "See EMPLOYMENT_TYPE_IMPORT.md for Employment Type and the actual table and pivot source range.",
    "",
    "This is the clean package for manual Google Sheets upload. It prioritizes Good Documentation Jobs, preserves the public remote-jobs view, and intentionally keeps Company Coverage and the full firehose internal by default.",
    "",
    "See `EMPLOYMENT_TYPE_IMPORT.md` for Employment Type labels and the actual table and pivot source range.",
    "",
    "## Recommended Google Sheets Tab Order",
    "",
    "1. `01_good_documentation_jobs`",
    "2. `remote_jobs_pivot` (preserve the existing derived view)",
    "",
    "## Main Tabs",
    "",
    "`01_good_documentation_jobs.csv` is the main tab for normal users. It is small, deduped, high-signal, and intentionally minimal.",
    "",
    "`02_company_coverage.csv` is an internal diagnostic file. It shows which companies were crawled, which found jobs, which failed, and which are catalog-only; it does not need a public Sheet tab.",
    "",
    "The data is generated from ATS/company catalogs and may not be exhaustive for every employer.",
    "",
    "Use `03_top_matches_full.csv` only if you want diagnostics.",
    "",
    "Avoid the full firehose unless debugging. It remains available in `data/jobs/public/public-job-feed-latest.csv` and the broader `data/jobs/gsheet-package/latest/` package.",
    "",
    "## Freshness Fields",
    "",
    "- `Posted Date` = parsed source date; it can be a publication, creation, update, or start date, not a verified original posting date.",
    "- `Age (Days)` = days between Posted Date and the report generation date. A blank can mean the source date is missing or cannot be parsed, including relative dates.",
    "- `Last Checked` = when the system last saw the job in the ATS.",
    "- `Report Run Date` = package generation time, stored in `00_start_here.csv` instead of repeated on every job row.",
    "- A recently checked job is more likely to still be open, but users should always click through to verify.",
    "",
    "## Links",
    "",
    "The simple jobs CSV keeps `Apply Link` as a plain URL. Google Sheets usually auto-links URLs, or you can use Insert > Link if needed.",
    "",
    "## Suggested First Filter",
    "",
    "- `01_good_documentation_jobs.csv` is sorted by `Age (Days)` ascending, then `Writer Fit Score` descending.",
    "- Use `Work Arrangement` as a filter, not a score.",
    "- Preserve `remote_jobs_pivot` as the user-facing remote filter when replacing the main tab data.",
    "",
    "## CSV Files Included",
    "",
    ...copiedCsvRows.map((row) => `- \`${row.FileName}\` -> ${row.RecommendedSheetTabName || "No tab"}`),
    "",
  ].join("\n");
}

async function writeManifestFiles(outputDir, manifestRows) {
  const csvPath = path.join(outputDir, "gsheet-package-manifest.csv");
  const jsonPath = path.join(outputDir, "gsheet-package-manifest.json");

  await writeTextFile(csvPath, manifestCsv(manifestRows));
  await writeJsonFile(jsonPath, manifestRows);
}

async function buildPackageFromConfig(outputDir, files, readmeName, readmeText, generatedRows = []) {
  await fs.rm(outputDir, { recursive: true, force: true });
  await ensureDir(outputDir);

  const manifestRows = typeof generatedRows === "function" ? await generatedRows(outputDir) : [...generatedRows];
  for (const fileConfig of files) {
    manifestRows.push(await copyPackageFile(fileConfig, outputDir));
  }

  if (readmeName && readmeText) {
    await writeTextFile(path.join(outputDir, readmeName), readmeText);
  }

  await writeManifestFiles(outputDir, manifestRows);
  return manifestRows;
}

const mainUpload = "01_good_documentation_jobs.csv";
const urlArtifacts = new Set([
  "01_good_documentation_jobs-url-review.csv", "01_good_documentation_jobs-url-failures.csv",
  "01_good_documentation_jobs-url-check-summary.json", "01_good_documentation_jobs-url-check-summary.md",
  "01_good_documentation_jobs-before-url-prune.csv",
]);

function refreshStage(root, runId) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId || "")) {
    throw new Error("Staged package requires a valid refresh run ID");
  }
  return path.join(root, `.candidate-${runId}`);
}

async function readManifest(directory) {
  return readJsonFile(path.join(directory, "gsheet-package-manifest.json"));
}

async function readSheet(directory, file, expectedHeaders, formulaUrls) {
  const bytes = await fs.readFile(path.join(directory, file), "utf8");
  const { headers, rows } = parseCsvRecords(bytes);
  if (JSON.stringify(headers) !== JSON.stringify(expectedHeaders) || rowsToCsv(headers, rows) !== bytes) {
    throw new Error(`${file}: unexpected headers or CSV structure`);
  }
  return spreadsheetRows(headers, rows, file, { encoded: true, formulaUrls });
}

function validateCandidatePackage(directory, upload = mainUpload) {
  return perf.measure("package.validateCandidate", () => checkCandidatePackage(directory, upload), { Directory: path.basename(directory) });
}

async function checkCandidatePackage(directory, upload) {
  await regular(path.join(directory, "gsheet-package-manifest.json"));
  await regular(path.join(directory, "gsheet-package-manifest.csv"));
  const manifest = await readManifest(directory);
  const names = new Set();
  for (const entry of manifest) {
    if (!entry.FileName || path.basename(entry.FileName) !== entry.FileName || names.has(entry.FileName)) {
      throw new Error("Package manifest has an invalid or duplicate file name");
    }
    names.add(entry.FileName);
    if (!entry.Exists) continue;
    const file = path.join(directory, entry.FileName);
    if (entry.FileName !== fullFirehoseFileName) await regular(file);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size !== entry.SizeBytes) throw new Error(`Package manifest size mismatch: ${entry.FileName}`);
  }
  const csv = await fs.readFile(path.join(directory, "gsheet-package-manifest.csv"), "utf8");
  if (csv !== manifestCsv(manifest, parseCsvRecords(csv).headers)) throw new Error("Package manifests differ");
  for (const file of [upload, "00_start_here.csv", "public-schema.json", "employment-type-coverage.json", "EMPLOYMENT_TYPE_IMPORT.md"]) {
    if (!manifest.some((entry) => entry.FileName === file && entry.Exists === true)) {
      throw new Error(`Package manifest is missing a generated file: ${file}`);
    }
  }

  const rows = await readSheet(directory, upload, SIMPLE_PUBLIC_HEADERS);
  const start = await readSheet(directory, "00_start_here.csv", START_HERE_HEADERS);
  const schema = await readJsonFile(path.join(directory, "public-schema.json"));
  const coverage = await readJsonFile(path.join(directory, "employment-type-coverage.json"));
  const range = sheetRange(SIMPLE_PUBLIC_HEADERS, rows.length);
  if (start.length !== 1 || Number(start[0]["Good Documentation Jobs Count"]) !== rows.length ||
      start[0]["Recommended File"] !== upload || schema.schemaVersion !== 2 || schema.rowCount !== rows.length ||
      JSON.stringify(schema.publicHeaders) !== JSON.stringify(SIMPLE_PUBLIC_HEADERS) || schema.tableRange !== range ||
      coverage.tableRange !== range || JSON.stringify(coverage.public) !== JSON.stringify(employmentCoverage(rows, true)) ||
      await fs.readFile(path.join(directory, "EMPLOYMENT_TYPE_IMPORT.md"), "utf8") !== employmentImportNotes(rows.length)) {
    throw new Error(`${upload}: package metadata does not match the spreadsheet rows`);
  }
  if (manifest.some((entry) => entry.Exists && entry.FileName === "02_company_coverage.csv")) {
    await readSheet(directory, "02_company_coverage.csv", SIMPLE_COMPANY_COVERAGE_HEADERS);
  }
  if (schema.formulaFileName) {
    const file = "top_matches_simple_with_formula.csv";
    if (schema.formulaFileName !== file || !manifest.some((row) => row.Exists && row.FileName === file)) {
      throw new Error("Invalid legacy formula file reference");
    }
    const formulas = await readSheet(directory, file, SIMPLE_FORMULA_HEADERS, rows.map((row) => row["Apply Link"]));
    if (formulas.length !== rows.length || formulas.some((row, index) =>
      SIMPLE_FORMULA_HEADERS.some((field) => field !== "Apply" && row[field] !== rows[index][field]))) {
      throw new Error(`${file}: rows do not match the plain upload`);
    }
  } else if (upload === "top_matches_simple.csv") {
    throw new Error("Legacy package is missing its formula export");
  }
}

async function rebaseManifest(directory, destination) {
  const manifest = await readManifest(directory);
  for (const row of manifest) {
    row.OutputPath = path.join(destination, row.FileName);
  }
  await writeManifestFiles(directory, manifest);
}

async function prepareLatest(packageDir, latestDir, manifestRows, generatedAt, firehose) {
  await fs.cp(packageDir, latestDir, {
    recursive: true,
    filter: (file) => !urlArtifacts.has(path.basename(file)),
  });
  if (firehose) {
    if (firehose.entry) {
      if (firehose.entry.Exists) await fs.cp(firehose.source, path.join(latestDir, fullFirehoseFileName));
      manifestRows = [...manifestRows, firehose.entry];
    } else {
      const writer = firehose.mode === "link" ? linkPackageFile : copyPackageFile;
      const entry = await writer(fullFirehosePackageFile, latestDir);
      entry.OutputPath = path.join(packageRoot, "latest", fullFirehoseFileName);
      manifestRows = [...manifestRows, entry];
    }
  }
  await writeTextFile(path.join(latestDir, "README_GSHEET_PACKAGE.md"), buildPackageReadme(generatedAt, manifestRows));
  await writeManifestFiles(latestDir, manifestRows);
}

async function getDirectorySize(dirPath) {
  let total = 0;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await getDirectorySize(entryPath);
    } else if (entry.isFile()) {
      const stat = await fs.stat(entryPath);
      total += stat.size;
    }
  }

  return total;
}

async function buildPackage(timestamp, stage, deferred, receipt) {
  const profile = getProfile();
  const legacyPackages = parseBoolean(getArgValue("--legacy-packages", profile === "full" ? "true" : "false"), profile === "full");
  const includeFirehose = parseBoolean(getArgValue("--include-firehose", "true"), true);
  const firehoseMode = String(getArgValue("--firehose-mode", profile === "daily" ? "link" : "copy")).trim().toLowerCase();
  if (deferred && (profile !== "daily" || legacyPackages)) {
    throw new Error("Refresh staging requires the daily profile without legacy packages");
  }
  const packageDir = path.join(stage, timestamp.folder);
  const latestDir = path.join(stage, "latest");
  const latestCleanDir = path.join(stage, "latest-clean");
  const topOnlyDir = path.join(stage, "top-matches-only");
  const activePackageFiles = profile === "daily" ? dailyPackageFiles : timestampedPackageFiles;

  if (!["copy", "link"].includes(firehoseMode)) {
    throw new Error(`Unsupported --firehose-mode value: ${firehoseMode}. Use copy or link.`);
  }

  await runOptionalCommand("npm", ["run", "jobs:crawl-coverage"], "crawl coverage report");

  const topMatchesResult = await loadTopMatchesRows();
  const companyCoverageResult = await loadCompanyCoverageRows();
  const coveragePercent = await loadCoveragePercent();


  const manifestRows = await buildPackageFromConfig(
    packageDir,
    activePackageFiles,
    "",
    "",
    (outputDir) =>
      Promise.all([
        buildSimpleTopFiles(outputDir, timestamp.iso, topMatchesResult, {
        includeStartHere: true,
          simpleFileName: "01_good_documentation_jobs.csv",
          formulaFileName: "",
          simpleTabName: "Good Documentation Jobs",
          simpleRecommendedUse: "Main public Google Sheet tab",
          coveragePercent,
        }),
        buildSimpleCompanyCoverageFiles(outputDir, companyCoverageResult, {
          fileName: "02_company_coverage.csv",
        }),
      ]).then((rows) => rows.flat())
  );
  await writeTextFile(path.join(packageDir, "README_GSHEET_PACKAGE.md"), buildPackageReadme(timestamp.iso, manifestRows));
  await writeManifestFiles(packageDir, manifestRows);
  await rebaseManifest(packageDir, path.join(packageRoot, timestamp.folder));
  await validateCandidatePackage(packageDir);
  if (deferred) {
    await writeJsonFile(path.join(stage, "candidate.json"), {
      id: timestamp.folder,
      releaseRunId: receipt.RunId, feedSHA256: receipt.Outputs["public-job-feed-latest.json"],
      owner: createHash("sha256").update(process.env.FEED_REFRESH_TOKEN).digest("hex"),
      firehose: includeFirehose ? { mode: firehoseMode } : null,
    });
    console.log(`Staged Google Sheets package: ${packageDir}`);
    return manifestRows;
  }
  await prepareLatest(packageDir, latestDir, await readManifest(packageDir), timestamp.iso,
    includeFirehose ? { mode: firehoseMode } : null);
  await validateCandidatePackage(latestDir);
  let latestCleanRows = [];
  let topOnlyRows = [];
  if (legacyPackages) {
    latestCleanRows = await buildPackageFromConfig(
      latestCleanDir,
      latestCleanFiles,
      "",
      "",
      (outputDir) =>
        Promise.all([
          buildSimpleTopFiles(outputDir, timestamp.iso, topMatchesResult, {
          includeStartHere: true,
            simpleFileName: "01_good_documentation_jobs.csv",
            formulaFileName: "",
            simpleTabName: "Good Documentation Jobs",
            simpleRecommendedUse: "Main public Google Sheet tab",
            coveragePercent,
          }),
          buildSimpleCompanyCoverageFiles(outputDir, companyCoverageResult, {
            fileName: "02_company_coverage.csv",
          }),
        ]).then((rows) => rows.flat())
    );
    await writeTextFile(
      path.join(latestCleanDir, "README_GSHEET_PACKAGE.md"),
      buildCleanPackageReadme(timestamp.iso, latestCleanRows)
    );
    topOnlyRows = await buildPackageFromConfig(
      topOnlyDir,
      topOnlyFiles,
      "README_TOP_MATCHES.md",
      buildTopMatchesReadme(timestamp.iso),
      (outputDir) =>
        buildSimpleTopFiles(outputDir, timestamp.iso, topMatchesResult, {
          includeStartHere: true,
          simpleFileName: "top_matches_simple.csv",
          formulaFileName: "top_matches_simple_with_formula.csv",
          coveragePercent,
        })
    );
    await rebaseManifest(latestCleanDir, path.join(packageRoot, "latest-clean"));
    await rebaseManifest(topOnlyDir, path.join(packageRoot, "top-matches-only"));
    await validateCandidatePackage(latestCleanDir);
    await validateCandidatePackage(topOnlyDir, "top_matches_simple.csv");
  }

  const filesCopied = manifestRows.filter((row) => row.Exists).length;
  const missingOptionalFiles = manifestRows.filter((row) => {
    if (row.Exists) {
      return false;
    }

    const fileConfig = packageFiles.find((file) => file.fileName === row.FileName);
    return !fileConfig || !fileConfig.required;
  });
  const packageSize = await getDirectorySize(packageDir);
  const latestCleanSize = legacyPackages ? await getDirectorySize(latestCleanDir) : 0;
  const topOnlySize = legacyPackages ? await getDirectorySize(topOnlyDir) : 0;
  await promotePackageDirectories(packageRoot, stage, legacyPackages
    ? [timestamp.folder, "latest-clean", "top-matches-only", "latest"]
    : [timestamp.folder, "latest"]);

  console.log("Google Sheets handoff package complete.");
  console.log(`Profile: ${profile}`);
  console.log("Package folder:");
  console.log(path.join(packageRoot, timestamp.folder));
  console.log("Latest folder:");
  console.log(path.join(packageRoot, "latest"));
  if (legacyPackages) {
    console.log("Latest clean folder:");
    console.log(path.join(packageRoot, "latest-clean"));
    console.log("Top matches only folder:");
    console.log(path.join(packageRoot, "top-matches-only"));
  } else {
    console.log("Legacy latest-clean/top-matches-only packages skipped. Use --legacy-packages true to rebuild them.");
  }
  console.log(`Latest full firehose included: ${includeFirehose}`);
  if (includeFirehose) {
    console.log(`Latest full firehose mode: ${firehoseMode}`);
  }
  console.log(`Files copied/created: ${filesCopied}`);
  if (legacyPackages) {
    console.log(`Latest clean files copied: ${latestCleanRows.filter((row) => row.Exists).length}`);
    console.log(`Top matches only files copied: ${topOnlyRows.filter((row) => row.Exists).length}`);
  }
  console.log(`Missing optional files: ${missingOptionalFiles.length}`);
  for (const row of missingOptionalFiles) {
    console.log(`- ${row.FileName}`);
  }
  console.log(`Total package size bytes: ${packageSize}`);
  if (legacyPackages) {
    console.log(`Latest clean package size bytes: ${latestCleanSize}`);
    console.log(`Top matches only package size bytes: ${topOnlySize}`);
  }
  return manifestRows;
}

async function main() {
  // Only the registered construction stage may write in a marked fixture.
  if (require("../lib/board-cooperative-pilot").active()) {
    const pilot=require("../lib/board-cooperative-pilot");
    if(process.env.PJF_STAGE_SCOPE==='cleanup-first') {
      pilot.assertCleanupBuilderWrite();
      if(process.env.PJF_R1BB_FIRST_VALIDATOR!=='1' || process.argv.slice(2).join(' ')!=='--clean-and-promote --stage-for-refresh')throw new Error('Fixture cleanup arguments differ');
    } else {
      pilot.assertStageWrite('package');
      if (process.env.PJF_R1BB_BUILD !== '1' || process.argv.slice(2).join(' ') !== '--profile daily --stage-for-refresh' ||
          !['enabled','disabled'].includes(process.env.PJF_R1BB_COVERAGE)) throw new Error('Fixture package construction arguments differ');
    }
    await safeDirectory(fromRoot('data/jobs'));
  }
  const deferred = process.argv.includes("--stage-for-refresh");
  const token = process.env.FEED_REFRESH_TOKEN;
  if (deferred && !token) throw new Error("Staged package requires the refresh lock");
  return withRefreshLock(fromRoot(), async () => {
    if (process.env.PJF_STAGE_SCOPE === 'package' && require('../lib/board-cooperative-pilot').active()) {
      require('../lib/board-cooperative-pilot').assertStageWrite('package');
      await safeDirectory(packageRoot, true);
    }
    if (process.argv.includes("--clean-and-promote")) {
      if (process.argv.slice(2).some(arg => !["--clean-and-promote", "--stage-for-refresh"].includes(arg))) {
        throw new Error("Paired cleanup accepts only the current installed pair or the active refresh candidate. Use jobs:gsheet-check-urls with --output-dir for a separate review.");
      }
      return cleanAndPromote(deferred);
    }
    if (deferred) refreshStage(packageRoot, process.env.FEED_RUN_ID);
    const receipt = await verifyRelease(fromRoot("data/jobs"), deferred ? process.env.FEED_RUN_ID : undefined);
    if (receipt.Profile !== "full" && (getProfile() === "full" || parseBoolean(getArgValue("--legacy-packages", "false"), false))) {
      throw new Error("Full and legacy packages require a full public release");
    }
    const timestamp = getTimestampParts(new Date());
    return withMutablePackage(packageRoot, timestamp.folder, async () => {
      await ensureDir(packageRoot);
      const stage = deferred
        ? refreshStage(packageRoot, process.env.FEED_RUN_ID)
        : await fs.mkdtemp(path.join(packageRoot, ".candidate-build-"));
      if (deferred) await fs.mkdir(stage);
      try {
        await perf.measure("package.construct", () => buildPackage(timestamp, stage, deferred, receipt),
          { Profile: getProfile() }, manifest => ({ CandidateManifestFilesPresent: manifest.filter(row => row.Exists).length }));
      } catch (error) {
        throw new Error(`Package build failed. Candidate: ${stage}. ${error.message}`, { cause: error });
      }
    });
  }, token);
}

async function cleanAndPromote(deferred) {
  const latest = path.join(packageRoot, "latest");
  const refreshDirectory = deferred ? refreshStage(packageRoot, process.env.FEED_RUN_ID) : null;
  await safeDirectory(packageRoot);
  if (deferred) {
    await regular(path.join(refreshDirectory, "candidate.json"));
    if (await exists(path.join(refreshDirectory, "previous")) || await exists(path.join(refreshDirectory, "latest"))) {
      throw new Error("A prior promotion used this candidate. Preserve it for recovery and start a new refresh.");
    }
  } else {
    await safeDirectory(latest);
    await regular(path.join(latest, "gsheet-package-manifest.json"));
  }
  const plan = deferred ? await readJsonFile(path.join(refreshDirectory, "candidate.json")) : {
    id: await packageIdentity(latest, { packageRoot }),
  };
  if (deferred) {
    const receipt = await verifyRelease(fromRoot("data/jobs"), process.env.FEED_RUN_ID);
    if (plan.releaseRunId !== receipt.RunId || plan.feedSHA256 !== receipt.Outputs["public-job-feed-latest.json"]) {
      throw new Error("Refresh candidate differs from the validated release");
    }
  }
  if (deferred && (plan.owner !== createHash("sha256").update(process.env.FEED_REFRESH_TOKEN).digest("hex") ||
      (plan.firehose !== null && (!plan.firehose || Object.keys(plan.firehose).length !== 1 ||
        !["copy", "link"].includes(plan.firehose.mode))))) {
    throw new Error("Cannot verify the active refresh candidate. Preserve the candidate and start a new refresh.");
  }
  return withMutablePackage(packageRoot, plan.id, async lease => {
    const stage = refreshDirectory || await fs.mkdtemp(path.join(packageRoot, ".candidate-cleanup-"));
    try {
      const packageDir = path.join(stage, plan.id);
      if (deferred) {
        await fs.writeFile(path.join(stage, "cleanup-started"), plan.id, { flag: "wx" }).catch(error => {
          if (error.code === "EEXIST") throw new Error("This candidate already started cleanup. Preserve it and start a new refresh.");
          throw error;
        });
      }
      if (!deferred) {
        const installed = path.join(packageRoot, plan.id);
        await safeDirectory(installed);
        await regular(path.join(installed, "gsheet-package-manifest.json"));
        if (await packageIdentity(installed, { packageRoot }) !== plan.id || await packageIdentity(latest, { packageRoot }) !== plan.id) {
          throw new Error("Accepted package copies have different identities");
        }
        await regular(path.join(installed, mainUpload));
        await regular(path.join(latest, mainUpload));
        if (await packageHash(installed) !== await packageHash(latest)) throw new Error("Installed upload hashes differ. Preserve both packages for review.");
        for (const name of urlArtifacts) {
          if (await exists(path.join(installed, name)) || await exists(path.join(latest, name))) {
            throw new Error("This pair already has URL evidence. Preserve it and use jobs:gsheet-check-urls with --output-dir for another review.");
          }
        }
        await validateCandidatePackage(latest);
        await fs.cp(installed, packageDir, { recursive: true, errorOnExist: true, force: false });
        const entry = (await readManifest(latest)).find((item) => item.FileName === fullFirehoseFileName);
        if (entry) plan.firehose = { entry, source: path.join(latest, fullFirehoseFileName) };
      }
      await safeDirectory(packageDir);
      const stagedLatest = path.join(stage, "latest");
      const previous = await previousPackage(packageDir, packageRoot);
      const firstOnly=process.env.PJF_STAGE_SCOPE==='cleanup-first' && require('../lib/board-cooperative-pilot').active();
      if(firstOnly && previous)throw new Error('Fixture first validator requires no previous package');
      const testArgs = ["run", "jobs:test-gsheet-package", "--"];
      if (previous) testArgs.push("--previous-package-dir", previous);
      const testPackage = directory => perf.measure("package.testCandidate",
        () => firstOnly ? runRegisteredFirstValidator(directory) : runCommand("npm", [...testArgs, "--package-dir", directory]), { Directory: path.basename(directory) });

      await validateCandidatePackage(packageDir);
      if (await packageIdentity(packageDir, { packageRoot }) !== plan.id) throw new Error("Candidate package identity differs from the build plan");
      await testPackage(packageDir);
      if(firstOnly && process.env.PJF_R1BB_URL_VALIDATOR!=='1') return;
      if(firstOnly)await require('../lib/board-cooperative-pilot').enterCleanupUrl(packageDir);
      await perf.measure("package.cleanUrls", () => checkCandidateUrls(packageDir, lease));
      await validateCandidatePackage(packageDir);
      // URL summaries are retained in the timestamped copy. Bind their paths to
      // the directory the refresh and its later reports will actually use.
      await rebaseUrlSummary(packageDir, path.join(packageRoot, plan.id));
      if(firstOnly) {
        await require('../lib/board-cooperative-pilot').finishCleanupUrl(packageDir);
        await runRegisteredFirstValidator(packageDir,'second-validator');
        if(process.env.PJF_R1BB_LATEST_VALIDATOR!=='1')return;
        await require('../lib/board-cooperative-pilot').enterCleanupLatest(stagedLatest);
        const generatedAt=(await readPackageTimestamp(packageDir)).toISOString();
        await prepareLatest(packageDir,stagedLatest,await readManifest(packageDir),generatedAt,plan.firehose);
        await validateCandidatePackage(stagedLatest);
        await require('../lib/board-cooperative-pilot').finishCleanupLatest(stagedLatest);
        await runRegisteredFirstValidator(stagedLatest,'third-validator');
        return;
      }
      await testPackage(packageDir);
      const generatedAt = (await readPackageTimestamp(packageDir)).toISOString();
      await prepareLatest(packageDir, stagedLatest, await readManifest(packageDir), generatedAt, plan.firehose);
      await validateCandidatePackage(stagedLatest);
      await testPackage(stagedLatest);
      await perf.measure("package.promote", () => promotePackageDirectories(packageRoot, stage, [plan.id, "latest"]));
      console.log(`Validated and promoted package: ${plan.id}`);
    } catch (error) {
      throw new Error(`Package cleanup or promotion failed. Candidate: ${stage}. ${error.message}`, { cause: error });
    }
  });
}

async function rebaseUrlSummary(directory, destination) {
  const stem = "01_good_documentation_jobs-url-check-summary";
  for (const extension of ["json", "md"]) {
    const file = path.join(directory, `${stem}.${extension}`);
    const body = await fs.readFile(file, "utf8");
    const oldPath = extension === "json" ? JSON.stringify(directory).slice(1, -1) : directory;
    const newPath = extension === "json" ? JSON.stringify(destination).slice(1, -1) : destination;
    await writeTextFile(file, body.replaceAll(oldPath, () => newPath));
  }
}

if (require.main === module) {
  (async()=>{
    const pilot=require('../lib/board-cooperative-pilot'),active=pilot.active();
    const scope=process.env.PJF_STAGE_SCOPE==='cleanup-first'?'cleanup-first':'package';
    if(active)await pilot.enterStage(scope);
    if(active && scope==='cleanup-first') {
      pilot.assertStageWrite(scope);
      await safeDirectory(reportsDir);
      const now=new Date().toISOString().slice(0,16).replace('T',' ')+' UTC';
      await fs.writeFile(path.join(reportsDir,'clean-broken-links-status.md'),`# Clean Broken Links Status\n\nStarted: ${now}\n\n- Latest package destination: ${path.join(packageRoot,'latest')}\n`,{flag:'wx'});
      const stage=refreshStage(packageRoot,process.env.FEED_RUN_ID);
      await pilot.enterCleanupBuilder(stage,process.env.PJF_CLEANUP_BINDING_SHA256);
    }
    await main();
    if(active && scope==='cleanup-first')await pilot.finishCleanupBuilder();
    if(active)await pilot.finishStage(scope);
  })().catch((error) => {
    if (error instanceof RangeError || /invalid string length/i.test(error.message || "")) {
      console.error("Large CSV output failed. Use streaming CSV support or rerun with --skip-csv true.");
    }
    console.error(error);
    process.exitCode = 1;
  }).finally(()=>{if(['package','cleanup-first'].includes(process.env.PJF_STAGE_SCOPE) && process.connected)process.disconnect();});
}

module.exports = {
  groupPublicSheetCountryPostings,
  buildSimpleTopFiles,
  buildPackageReadme,
  getFullFirehosePackageFile: () => ({ ...fullFirehosePackageFile }),
};
