'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {promotionDirectory: directory, promotionFile: file, promotionInventory: inventory} = require('./fixture-package-inventory');
const {durableNew} = require('./cooperative-claim');

const names = [
  'weekly-trend-summary.md','weekly-trend-summary.csv','new-jobs.csv','removed-jobs.csv','continuing-jobs.csv',
  'weekly-new-jobs.csv','weekly-dropped-jobs.csv','weekly-persistent-jobs.csv','weekly-new-companies.csv',
  'weekly-company-movement.csv','weekly-title-category-movement.csv','market-history.csv','job-lifecycle.csv',
  'company-trends.csv','title-trends.csv','title-category-summary.csv','new-companies.csv','company-movers.csv',
  'repeat-hiring-companies.csv','freshness-trends.csv','outliers.csv','editor-insights.md','substack-notes.md',
  'weekly-substack-report.md','trend-manifest.json'
].sort();
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const present = p => Boolean(fs.lstatSync(p, {throwIfNoEntry:false}));
const json = p => JSON.parse(fs.readFileSync(p));
function match(actual, expected, what) {
  if (!isDeepStrictEqual(actual, expected)) throw Error('Trend checkpoint mismatch: ' + what);
}
function record(p, value) {
  const bytes = JSON.stringify(value) + '\n';
  durableNew(p, bytes);
  const observed = file(p);
  match(observed.sha256, sha(bytes), p);
  return observed;
}
function ownership(root, binding) {
  for (const [p, expected] of [['operation.lock',binding.claim],['data/jobs/state/feed-refresh.lock',binding.feedLock]]) {
    const {sha256, ...identity} = file(path.join(root,p));
    match({identity,sha256}, expected, p);
  }
}
function paths(root, binding) {
  const jobs = path.join(root,'data/jobs'), trends = path.join(jobs,'trends');
  const database = path.join(jobs,'history/jobs-history.duckdb');
  return {jobs,trends,trees:[path.join(trends,binding.current.id),path.join(trends,'latest')],database,lease:database+'.history-lock'};
}
function otherInputs(root, binding) {
  const inputs = {};
  for (const name of ['data/config/public-sheet.json','data/config/company-normalization.json',
    'src/lib/title-category.js','src/scripts/report-job-trends.js']) {
    const p = path.join(root,name);
    inputs[name] = present(p) ? file(p) : null;
  }
  for (const item of [binding.previous,binding.current]) {
    const p = path.join(path.dirname(item.path),'package-dispositions');
    inputs[p] = present(p) ? inventory(p,root) : null;
  }
  return inputs;
}
function pair(binding) {
  return [binding.previous,binding.current].map(({id,path,recordedUTC}) => ({id,path,recordedUTC}));
}
function treeInventory(tree, root) {
  const data = inventory(tree, root);
  match(Object.keys(data).filter(n => n !== '').sort(), names, 'report files in '+tree);
  for (const name of names) match(data[name].type, 'file', name);
  return data;
}
module.exports = {names,sha,present,json,match,record,ownership,paths,otherInputs,pair,treeInventory,file,directory,inventory};
