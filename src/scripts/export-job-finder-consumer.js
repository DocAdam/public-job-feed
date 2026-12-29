const perf = require("../lib/run-performance");
const fs = require("fs/promises");
const path = require("path");
const { readCanonicalFeedSummary, fromRoot, writeJsonObjectFile } = require("../lib/files");
const { buildJobFinderConsumer } = require("../lib/job-finder-consumer");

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

async function prepare(selection) {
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
  if (!selection?.daily) {
    console.log(`Reading public feed: ${inputPath}`);
    console.log(`Using personal title policy: ${titlesPath}`);
  }
  const payload = await buildJobFinderConsumer({
    inputPath, titlesPath, feedSummary,
    feedFile: selection?.feedFile || inputPath,
    titleFile: titleInput || titlesPath,
    retained: verified ? JSON.parse(await fs.readFile(consumer, 'utf8')) : undefined,
    onProgress: selection?.daily ? undefined : count => console.log(`Scanned ${count} rows...`),
  });
  return { selection, verified, payload, outputPath, consumer, acceptedOutput };
}

async function writeConsumer({ selection, verified, payload, outputPath, consumer, acceptedOutput }) {
  if (verified) {
    if (outputPath===consumer || acceptedOutput) {
      console.log('Verified Job Finder consumer:',consumer);
      return payload.summary;
    }
    require('../lib/verified-releases').derivative(selection,path.dirname(outputPath));
  }
  if (!selection && pilot.active()) { pilot.assertStageWrite('job-finder'); await assertFixtureOutputPath(outputPath); }
  await perf.measure("consumer.serialize", () => writeJsonObjectFile(outputPath, payload), { RecordsEmitted: payload.jobs.length });
  console.log(`Job Finder consumer slice written: ${outputPath}`);
  console.log(JSON.stringify(payload.summary, null, 2));
  return payload.summary;
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const pilot = require('../lib/board-cooperative-pilot');
async function readConsumer(selection) {
  const active = !selection && pilot.active();
  if (active) {
    await pilot.enterStage('job-finder');
    if (process.argv.length !== 2 || !process.env.JOB_FINDER_TITLES_PATH) throw new Error('Job Finder fixture requires its fixed invocation and isolated title policy');
    const root = await fs.realpath(fromRoot());
    const titles = await fs.realpath(process.env.JOB_FINDER_TITLES_PATH);
    if (!titles.startsWith(root + path.sep)) throw new Error('Job Finder title policy must be inside the fixture');
    pilot.assertStageWrite('job-finder');
  } else if (!selection?.daily) require('../lib/cooperative-operation').assertOperationUse(fromRoot());
  return { ...await prepare(selection), active };
}

async function main() {
  const result = await require('../lib/verified-releases').readFor('job-finder', readConsumer);
  const summary = await writeConsumer(result);
  if (result.active) await pilot.finishStage('job-finder');
  return summary;
}

perf.measure("consumer.export", main, {}, summary => ({
  RecordsConsumed: summary.scannedRows, RecordsEmitted: summary.jobs,
})).catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => { if (process.env.PJF_STAGE_SCOPE === 'job-finder' && process.connected) process.disconnect(); });
