'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {ensureDir,fromRoot,writeJsonFile,writeTextFile} = require('./files');
const us = require('./us-remote-daily-report');
const international = require('./international-remote-daily-report');

const regions = {
  us: {report:us, heading:'Confirmed US-remote daily report complete.',
    filter:'Remote postings with positive US eligibility from the shared location rules.'},
  international: {report:international, heading:'Explicit international-remote daily report complete.',
    filter:'Work Arrangement exactly Remote plus an explicit non-US country, region, or worldwide location marker. Multi-region listings can overlap with the US report.'}
};

function optionValue(argv,name) {
  const index = argv.indexOf(name);
  if (index === -1) return '';
  if (!argv[index+1]) throw Error(name+' requires a folder path.');
  return argv[index+1];
}

function render(region,selection,rows,utc) {
  const {report,filter,heading} = regions[region];
  const comparison = report.compareRows(rows.current,rows.previous,{details:rows.currentDetails,previousDetails:rows.previousDetails});
  const generatedAt = utc.replace('T',' ').replace(/\.\d{3}Z$/,' UTC');
  const csvPath = dir => path.relative(fromRoot(),path.join(dir,us.jobCsvName));
  const output = {
    GeneratedAt:generatedAt, CurrentSnapshot:path.basename(selection.current), PreviousSnapshot:path.basename(selection.previous),
    CurrentCsv:csvPath(selection.current), PreviousCsv:csvPath(selection.previous), Filter:filter,
    Counts:{Current:comparison.current.length, Previous:comparison.previous.length, Added:comparison.added.length,
      Removed:comparison.removed.length, Continuing:comparison.continuing.length},
    Added:comparison.added, Removed:comparison.removed, Current:comparison.current
  };
  const basename = region+'-remote-daily-report';
  const markdownPath = fromRoot('data/jobs/reports',basename+'.md');
  const markdown = report.buildMarkdown({generatedAt,currentSnapshot:output.CurrentSnapshot,previousSnapshot:output.PreviousSnapshot,
    comparison,currentPath:output.CurrentCsv,previousPath:output.PreviousCsv});
  const stdout = [heading,'Current package: '+output.CurrentSnapshot,'Previous package: '+output.PreviousSnapshot,
    'Current jobs: '+output.Counts.Current,'Added: '+output.Counts.Added,'Removed: '+output.Counts.Removed,'Report: '+markdownPath].join('\n')+'\n';
  return {output,markdown,stdout};
}

async function main(region) {
  const marked = process.env.PJF_R1BC_REGIONAL==='1' || process.env.PJF_REGIONAL_INVOCATION ||
    fs.lstatSync(fromRoot('data/jobs/.cooperative-refresh-pilot.json'),{throwIfNoEntry:false});
  const writer = marked ? await require('./fixture-regional-report-input').register(region) : null;
  if (!writer) require('./cooperative-operation').assertOperationUse(fromRoot());
  const argv = process.argv.slice(2);
  const previous = writer ? writer.plan.selection.previous : optionValue(argv,'--previous');
  const report = regions[region].report;
  const selection = await report.resolveSnapshots(fromRoot('data/jobs/gsheet-package'),optionValue(argv,'--current'),previous);
  if (writer) writer.checkSelection(selection);
  const [currentCsv,previousCsv,currentDetails,previousDetails] = await Promise.all([
    report.readJobCsv(selection.current),report.readJobCsv(selection.previous),
    us.readJobDetails(selection.current),us.readJobDetails(selection.previous)
  ]);
  const rows = {current:currentCsv.rows,previous:previousCsv.rows,currentDetails,previousDetails};
  if (writer) writer.checkReads(currentCsv.filePath,previousCsv.filePath,rows);
  const utc = new Date().toISOString();
  const {output,markdown,stdout} = render(region,selection,rows,utc);
  if (writer) {
    await writer.install('md',markdown);
    await writer.install('json',JSON.stringify(output,null,2)+'\n');
    writer.sync();
  } else {
    const reports = fromRoot('data/jobs/reports'), basename = region+'-remote-daily-report';
    await ensureDir(reports);
    await writeTextFile(path.join(reports,basename+'.md'),markdown);
    await writeJsonFile(path.join(reports,basename+'.json'),output);
  }
  process.stdout.write(stdout);
  if (writer) await writer.finish(utc);
}

function run(region) {
  main(region).catch(error=>{ console.error(error); process.exitCode=1; }).finally(()=>{
    if (process.env.PJF_REGIONAL_INVOCATION && process.connected) process.disconnect();
  });
}
module.exports = {run,render};
