'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {file,directory,inventory,sha,json} = require('./fixture-trend-contract');
const {observeInputs,boundReader} = require('./fixture-report-inputs');
const {registerReport,destinations} = require('./fixture-registered-report');
const {runVerifiedReport} = require('./fixture-verified-report');
const {selectCombined,reportInput,summary} = require('./combined-report-snapshots');
const {buildSnapshotWithRemote} = require('./all-remote-daily-report');
const {parseCsvRecords} = require('./csv');
const {jobCsvName} = require('./us-remote-daily-report');

const stage = 'combined-remote', basename = 'all-remote-daily-report', formats = ['md'];
const timestampFiles = ['README_GSHEET_PACKAGE.md','00_start_here.csv'];
function check(actual,expected,label) {
  if (!isDeepStrictEqual(actual,expected)) throw Error('Combined report mismatch: '+label);
}
function sources(selection) {
  const paths = {};
  for (const [role,jobs,details] of [['current','currentRows','details'],['previous','previousRows','previousDetails'],['baseline','baselineRows','baselineDetails']]) {
    paths[jobs] = path.join(selection[role],jobCsvName);
    paths[details] = path.join(selection[role],'03_top_matches_full.csv');
  }
  for (const item of selection.dated)
    for (const n of timestampFiles) paths[item.id+'/'+n] = path.join(item.path,n);
  return paths;
}
function boundRows(input) {
  const read = boundReader(input,check);
  const rows = {};
  for (const key of ['currentRows','previousRows','baselineRows','details','previousDetails','baselineDetails']) {
    rows[key] = input[key].identity ? parseCsvRecords(read(input[key].path)).rows : [];
  }
  return rows;
}
function readSeed(root,binding,expectedHash) {
  const p = path.join(root,'combined-baseline-seed.json'), base = path.join(root,'combined-baseline-packages');
  const identity = file(p), bytes = fs.readFileSync(p);
  check([identity.sha256,sha(bytes),identity.mode & 0o222],[expectedHash,expectedHash,0],'independent seed record');
  const seed = JSON.parse(bytes);
  check([seed.version,seed.currentId,seed.previousId],[1,binding.current.id,binding.previous.id],'seed scope');
  const extras = seed.candidates.map(({id,recordedUTC})=>{
    if (!/^\d{8}-\d{4}$/.test(id) || id>=binding.previous.id || new Date(recordedUTC).toISOString()!==recordedUTC)
      throw Error('Invalid older comparison candidate');
    return {id,recordedUTC,path:path.join(base,id)};
  });
  function verify() {
    check(file(p),identity,'seed record identity');
    directory(base);
    check(fs.readdirSync(base).sort(),extras.map(v=>v.id).sort(),'older candidate set');
    check(inventory(base,root),seed.inventory,'baseline inventory');
    if (Object.values(seed.inventory).some(v=>v.type==='symlink' || (v.mode & 0o222))) throw Error('Expected read-only baseline');
    for (const item of extras) check({type:'directory',...directory(item.path)},seed.inventory[item.id],'baseline directory');
  }
  verify();
  return {record:{path:p,identity},extras,seed,verify};
}
async function runCombined({root,evidence,comparison,regional,seedHash,notify}) {
  regional.verify();
  const {binding} = comparison, seed = readSeed(root,binding,seedHash);
  const {current,previous} = binding;
  const olderDirs = seed.extras.map(v=>v.path);
  const selection = await selectCombined(path.dirname(current.path),previous.path,olderDirs);
  const dated = [current,previous,...seed.extras].map(({id,path,recordedUTC})=>({id,path,recordedUTC}))
    .sort((a,b)=>Date.parse(a.recordedUTC)-Date.parse(b.recordedUTC) || a.id.localeCompare(b.id));
  const cutoffUTC = new Date(Date.parse(current.recordedUTC)-7*86400000).toISOString();
  const baseline = (dated.find(v=>v.recordedUTC>=cutoffUTC) || dated[0]).path;
  check(selection,{current:current.path,previous:previous.path,baseline,cutoffUTC,dated},'selection from verified UTC records');
  const paths = sources(selection), input = observeInputs(paths);
  for (const [key,item] of Object.entries(input)) {
    const dir = path.dirname(item.path), n = path.basename(item.path), id = path.basename(dir);
    const verified = dir===current.path ? current.inventory[n] : dir===previous.path ? previous.inventory[n] : seed.seed.inventory[id+'/'+n];
    check(item.identity && {type:'file',...item.identity},verified || null,'verified '+key);
    if (n===jobCsvName && !item.identity) throw Error('Missing selected jobs CSV');
  }
  const reports = path.join(root,'data/jobs/reports');
  const runnerPath = {result:path.join(reports,'test-all-results.json')}, runner = observeInputs(runnerPath);
  const invocation = crypto.randomBytes(24).toString('hex'), dir = path.join(evidence,stage+'-'+invocation);
  const plan = {scope:basename,operation:binding.operation,ownerPid:process.pid,invocation,argv:[],
    script:path.join(root,'src/scripts/report-all-remote-daily.js'),predecessor:regional.checkpoint,comparison:comparison.record,
    ownership:{claim:binding.claim,feedLock:binding.feedLock},olderDirs,seed:seed.record,selection,input,runner,
    reportDirectory:directory(reports),destinations:destinations(reports,basename,formats),receipt:path.join(dir,'writer-receipt.json'),
    capturedPipes:{stdout:path.join(dir,'stdout.log'),stderr:path.join(dir,'stderr.log')}};
  return runVerifiedReport({root,evidence,stage,envKey:'PJF_COMBINED_INVOCATION',plan,formats,notify,check,
    verifyBefore(...ledgers) {
      regional.verify(...ledgers); seed.verify();
      check(observeInputs(paths),input,'bound input set');
      check(observeInputs(runnerPath),runner,'retained runner state');
    },
    derive(utc,receipt) {
      check(receipt.selection,selection,'writer selection receipt');
      const rows = boundRows(input), data = reportInput(selection,rows,utc);
      const md = buildSnapshotWithRemote(data);
      return {content:{md},stdout:summary(data,md,plan.destinations.md),details:{predecessor:regional.checkpoint,
        selection,seed:seed.record,rowCounts:Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,v.length])),runner}};
    }
  });
}
async function register() {
  const writer = await registerReport({stage,scope:basename,basename,formats,check,
    selected:process.env.PJF_R1BC_COMBINED==='1',invocation:process.env.PJF_COMBINED_INVOCATION,
    verifyInputs({root,dir,plan}) {
      const op = path.dirname(dir), prior = plan.predecessor;
      check(prior.Path,path.join(op,'international-remote-'+prior.InvocationId,'complete.json'),'regional predecessor');
      check(file(prior.Path).sha256,prior.SHA256,'regional completion');
      const regional = json(prior.Path);
      check(regional.selection,{current:plan.selection.current,previous:plan.selection.previous},'regional pair');
      check(regional.comparison,plan.comparison,'regional binding');
      check(path.dirname(plan.comparison.Path),op,'comparison ledger');
      check(file(plan.comparison.Path).sha256,plan.comparison.SHA256,'regional comparison inputs');
      check(plan.seed.path,path.join(root,'combined-baseline-seed.json'),'baseline seed path');
      check(file(plan.seed.path),plan.seed.identity,'baseline record');
      check(observeInputs(sources(plan.selection)),plan.input,'snapshot inputs');
    }
  });
  return {...writer,
    checkSelection(selection) { writer.verify(); check(selection,writer.plan.selection,'actual snapshot selection'); },
    checkReads(rows) { writer.verify(); check(rows,boundRows(writer.plan.input),'rows read from selected snapshots'); }
  };
}
module.exports = {runCombined,register};
