'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {resolveSnapshots,readJobCsv,readJobDetails} = require('./us-remote-daily-report');
const {readPackageTimestamp} = require('./package-time');

// Ordinary discovery uses a single package root. The fixture supplies its
// independently verified previous directory and older candidates separately.
async function selectCombined(packageRoot, previousDir='', olderDirs=[]) {
  const {current,previous} = await resolveSnapshots(packageRoot,'',previousDir);
  const entries = await fs.readdir(packageRoot,{withFileTypes:true});
  const dirs = entries.filter(e=>e.isDirectory() && /^\d{8}-\d{4}$/.test(e.name)).map(e=>path.join(packageRoot,e.name));
  const candidates = [...new Set([...dirs,previous,...olderDirs])]
    .filter(p=>path.basename(p)<=path.basename(current))
    .sort((a,b)=>path.basename(a).localeCompare(path.basename(b)));
  const dated = await Promise.all(candidates.map(async p=>({id:path.basename(p),path:p,recordedUTC:(await readPackageTimestamp(p)).toISOString()})));
  return choose(current,previous,dated);
}

// No directory enumeration, clock lookup or eligibility refresh after selection.
function verifiedCombined(releases) {
  // A verified later exclusion can only narrow the selected set.
  const excluded = new Set(releases.flatMap(r=>r.excluded || []));
  if (excluded.has(releases.at(-1)?.id)) throw Error('Current release is excluded');
  releases = releases.filter(r=>!excluded.has(r.id));
  if (releases.length<2) throw Error('Two accepted packages are required for comparison');
  const dated = releases.map(({root,id,recordedUTC,op,dispositions}) => Object.freeze({
    id,path:path.join(root,'data/jobs/gsheet-package',id),recordedUTC,op,dispositions
  }));
  const result = choose(dated.at(-1).path,dated.at(-2).path,dated);
  Object.freeze(result.dated);
  return Object.freeze(result);
}

function choose(current,previous,dated) {
  dated.sort((a,b)=>Date.parse(a.recordedUTC)-Date.parse(b.recordedUTC));
  const cutoff = Date.parse(dated.find(item=>item.path===current).recordedUTC)-7*86400000;
  const baseline = dated.find(item=>Date.parse(item.recordedUTC)>=cutoff) || dated[0];
  return {current,previous,baseline:baseline.path,cutoffUTC:new Date(cutoff).toISOString(),dated};
}
async function readCombined(selection) {
  const {current,previous,baseline} = selection;
  const [a,b,c,details,previousDetails,baselineDetails] = await Promise.all([
    readJobCsv(current),readJobCsv(previous),readJobCsv(baseline),
    readJobDetails(current),readJobDetails(previous),readJobDetails(baseline)
  ]);
  return {currentRows:a.rows,previousRows:b.rows,baselineRows:c.rows,details,previousDetails,baselineDetails};
}
function reportInput(selection,rows,utc) {
  return {...rows,generatedAt:utc.replace('T',' ').replace(/\.\d{3}Z$/,' UTC'),
    currentSnapshot:path.basename(selection.current),previousSnapshot:path.basename(selection.previous),baselineSnapshot:path.basename(selection.baseline)};
}
function summary(input,markdown,outputPath) {
  return ['Daily Jobs Review complete.','Current package: '+input.currentSnapshot,'Full current package rows: '+input.currentRows.length,
    'Lines: '+markdown.split('\n').length,'Report: '+outputPath].join('\n')+'\n';
}
module.exports = {verifiedCombined,selectCombined,readCombined,reportInput,summary};
