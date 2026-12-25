const perf = require("../lib/run-performance");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { iterateLargeJsonArrayFile, readCanonicalFeedSummary, fromRoot, writeJsonObjectFile } = require("../lib/files");
const { readJobTitles } = require("../lib/job-titles");
const { createJobFinderConsumerSelector, schemaVersion } = require("../lib/job-finder-consumer");

const defaultTitlesPath = path.resolve(fromRoot(".."), "job-finder", "job-titles.md");

async function assertFixtureOutputPath(file) {
  const root = await fs.realpath(fromRoot());
  const relative = path.relative(root, file);
  if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Consumer output leaves the fixture');
  let cursor = root;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) throw new Error('Consumer output contains a symlink');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      break;
    }
  }
}

async function main(selection) {
  const verified = selection && !selection.pending;
  if (selection) {
    const flags = new Set();
    for(let i=2;i<process.argv.length;i+=2) {
      const key = process.argv[i];
      if (selection.pending || flags.has(key) || !['--input','--titles','--output'].includes(key) ||
          !process.argv[i+1] || process.argv[i+1].startsWith('--')) throw Error('Invalid verified export arguments');
      flags.add(key);
    }
  }
  const root = selection?.root || fromRoot();
  const feed = path.join(selection?.daily ? selection.host : root,'data/jobs/public/public-job-feed-latest.json');
  const titles = selection?.titles || path.join(root,'data/config/job-titles.md');
  const titleInput = selection?.daily ? path.join(root,'data/config/job-titles.md') : null;
  const consumer = path.join(root,'data/jobs/consumers/job-finder/latest.json');
  const inputPath = path.resolve(argValue("--input", feed));
  const titlesPath = path.resolve(argValue("--titles", selection ? titles : process.env.JOB_FINDER_TITLES_PATH || defaultTitlesPath));
  const outputPath = path.resolve(argValue("--output", consumer));
  const acceptedOutput = selection?.daily && outputPath === path.join(selection.host,'data/jobs/consumers/job-finder/latest.json');
  if (selection && process.env.JOB_FINDER_TITLES_PATH && path.resolve(process.env.JOB_FINDER_TITLES_PATH)!==titles)
    throw Error('The supplied title policy differs from the selected release');
  if (selection && (feed!==inputPath || titles!==titlesPath)) throw Error('Input generation differs from selection');
  if (verified && !acceptedOutput && outputPath!==consumer && (path.basename(outputPath)!=='latest.json' ||
      path.dirname(path.dirname(outputPath))!==path.join(selection.exportsDir || path.join(selection.host,'.verified-releases','exports'),selection.op)))
    throw Error('Output generation differs from selection');
  const feedSummary = inputPath === feed
    ? await readCanonicalFeedSummary(selection?.daily ? path.join(root,'data/jobs/public/public-job-feed-latest.json') : inputPath) : null;
  const { titleRecords, titleText, selector } = await perf.measure("consumer.titlePolicy", async () => {
    const titleRecords = await readJobTitles(titleInput || titlesPath);
    const titleText = await fs.readFile(titleInput || titlesPath, "utf8");
    return { titleRecords, titleText, selector: createJobFinderConsumerSelector(titleRecords) };
  });
  let scannedRows = 0;

  console.log(`Reading public feed: ${inputPath}`);
  console.log(`Using personal title policy: ${titlesPath}`);
  for await (const row of iterateLargeJsonArrayFile(selection?.feedFile || inputPath, { expectedRows: feedSummary?.TotalRows })) {
    selector.add(row);
    scannedRows += 1;
    if (scannedRows % 50000 === 0) console.log(`Scanned ${scannedRows} rows...`);
  }

  const selected = perf.measure("consumer.deduplicate", () => selector.finish(), {}, value => ({ ...value.summary }));
  // A public re-export must reproduce the accepted payload, including its original time.
  const retained = verified ? JSON.parse(await fs.readFile(consumer,'utf8')) : null;
  const generatedAt = verified ? retained.generatedAt : new Date().toISOString();
  const payload = {
    schemaVersion,
    generatedAt,
    source: {
      name: "public-job-feed",
      feedGeneratedAt: feedSummary?.GeneratedAt || null,
      inputPath,
      titlePolicyPath: titlesPath,
      titlePolicySha256: crypto.createHash("sha256").update(titleText).digest("hex"),
      titleCount: titleRecords.length,
    },
    summary: {
      ...selected.summary,
      scannedRows,
    },
    jobs: selected.jobs,
  };

  if (verified) {
    require('node:assert/strict').deepEqual(JSON.parse(JSON.stringify(payload)),retained,'Export differs from accepted output');
    await selection.check();
    if (outputPath===consumer || acceptedOutput) {
      console.log('Verified Job Finder consumer:',consumer);
      return payload.summary;
    }
    require('../lib/verified-releases').derivative(selection,path.dirname(outputPath));
  }
  if (!selection && pilot.active()) { pilot.assertStageWrite('job-finder'); await assertFixtureOutputPath(outputPath); }
  await perf.measure("consumer.serialize", () => writeJsonObjectFile(outputPath, payload), { RecordsEmitted: selected.jobs.length });
  console.log(`Job Finder consumer slice written: ${outputPath}`);
  console.log(JSON.stringify(payload.summary, null, 2));
  return payload.summary;
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const pilot = require('../lib/board-cooperative-pilot');
(async () => {
  const selection = await require('../lib/verified-releases').forReader('job-finder');
  const active = !selection && pilot.active();
  if (active) {
    await pilot.enterStage('job-finder');
    if (process.argv.length !== 2 || !process.env.JOB_FINDER_TITLES_PATH) throw new Error('Job Finder fixture requires its fixed invocation and isolated title policy');
    const root = await fs.realpath(fromRoot());
    const titles = await fs.realpath(process.env.JOB_FINDER_TITLES_PATH);
    if (!titles.startsWith(root + path.sep)) throw new Error('Job Finder title policy must be inside the fixture');
    pilot.assertStageWrite('job-finder');
  } else if (!selection?.daily) require('../lib/cooperative-operation').assertOperationUse(fromRoot());
  await perf.measure("consumer.export", () => main(selection), {}, summary => ({ RecordsConsumed: summary.scannedRows, RecordsEmitted: summary.jobs }));
  if (active) await pilot.finishStage('job-finder');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => { if (process.env.PJF_STAGE_SCOPE === 'job-finder' && process.connected) process.disconnect(); });
