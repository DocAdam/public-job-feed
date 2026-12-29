const fs = require("node:fs");
const {buildSnapshot,parseOptions,reportFilename,help} = require("../lib/jobs-snapshot");
const {buildSnapshotWithRemote,buildSubstackMarkdown} = require("../lib/all-remote-daily-report");
const {selectCombined,readCombined,reportInput,summary} = require("../lib/combined-report-snapshots");
const {execFileSync} = require("child_process");
const {fromRoot,writeTextFile} = require("../lib/files");
const {readPackageTimestamp} = require("../lib/package-time");

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) { console.log(help); return; }
  const site = require('../lib/verified-releases');
  const { release, writer, selection, utc, input, markdown } =
    await site.readFor('all-remote', view => prepare(view, options));
  const verified = release && !release.pending;
  const outputPath = verified ? require('node:path').join(site.derivative(release),reportFilename(options)) :
    fromRoot("data/jobs/reports",reportFilename(options));
  if (writer) {
    await writer.install('md',markdown);
    writer.sync();
  } else await writeTextFile(outputPath,markdown,"utf8");
  process.stdout.write(summary(input,markdown,outputPath));
  if (writer) await writer.finish(utc,selection);
  else if (options.open) execFileSync("code",["--reuse-window",outputPath]);
}

async function prepare(release, options) {
  const marked = process.env.PJF_R1BC_COMBINED==="1" || process.env.PJF_COMBINED_INVOCATION ||
    fs.lstatSync(fromRoot("data/jobs/.cooperative-refresh-pilot.json"),{throwIfNoEntry:false});
  const writer = !release && marked ? await require("../lib/fixture-combined-report").register() : null;
  if (!writer && !release?.daily) require("../lib/cooperative-operation").assertOperationUse(fromRoot());
  const selection = release ? require('../lib/combined-report-snapshots').verifiedCombined(release.releases) : await selectCombined(fromRoot("data/jobs/gsheet-package"),writer?.plan.selection.previous,writer?.plan.olderDirs);
  if (writer) writer.checkSelection(selection);
  const rows = await readCombined(selection);
  if (writer) writer.checkReads(rows);
  const utc = new Date().toISOString(), input = reportInput(selection,rows,utc);
  const markdown = options.substack
    ? buildSubstackMarkdown({...input,reportDate:release ? release.releases.at(-1).recordedUTC : (await readPackageTimestamp(selection.current)).toISOString()})
    : options.focused ? buildSnapshot(input,options) : buildSnapshotWithRemote(input);
  return { release, writer, selection, utc, input, markdown };
}
main().catch(error=>{ console.error(error); process.exitCode=1; }).finally(()=>{
  if (process.env.PJF_COMBINED_INVOCATION && process.connected) process.disconnect();
});
