'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const {directory} = require('./fixture-trend-contract');
const {resolveSnapshots,jobCsvName} = require('./us-remote-daily-report');
const {destinations} = require('./fixture-registered-report');
const {observeInputs} = require('./fixture-report-inputs');
const {check,sources,boundRows,formats,detailsName} = require('./fixture-regional-report-input');
const {render} = require('./regional-daily-report');
const {runVerifiedReport} = require('./fixture-verified-report');

async function runRegionalReport(region,{root,evidence,comparison,previousStage,notify}) {
  previousStage.verify();
  const {current,previous,operation,claim,feedLock} = comparison.binding;
  const selection = await resolveSnapshots(path.join(root,'data/jobs/gsheet-package'),'',previous.path);
  check(selection,{current:current.path,previous:previous.path},'selected dated pair');
  const paths = sources(selection), input = observeInputs(paths);
  for (const [key,item] of Object.entries({current,previous})) {
    const jobs = input[key], details = input[key+'Details'];
    check({type:'directory',...jobs.parent},item.inventory[''],key+' package identity');
    check({type:'file',...jobs.identity},item.inventory[jobCsvName],key+' jobs inventory');
    check(details.identity && {type:'file',...details.identity},item.inventory[detailsName] || null,key+' details inventory');
  }
  const invocation = crypto.randomBytes(24).toString('hex'), stage = region+'-remote', basename = stage+'-daily-report';
  const reports = path.join(root,'data/jobs/reports'), dir = path.join(evidence,stage+'-'+invocation);
  const ids = {current:current.id,previous:previous.id};
  const plan = {scope:basename,operation,invocation,ownerPid:process.pid,script:path.join(root,'src/scripts/report-'+stage+'-daily.js'),
    argv:[],selection,ids,comparison:comparison.record,predecessor:previousStage.checkpoint,input,ownership:{claim,feedLock},
    reportDirectory:directory(reports),destinations:destinations(reports,basename,formats),receipt:path.join(dir,'writer-receipt.json'),
    capturedPipes:{stdout:path.join(dir,'stdout.log'),stderr:path.join(dir,'stderr.log')}};
  return runVerifiedReport({root,evidence,stage,envKey:'PJF_REGIONAL_INVOCATION',plan,formats,notify,check,
    verifyBefore(...ledgers) {
      previousStage.verify(...ledgers);
      check(observeInputs(paths),input,'bound input set');
    },
    derive(utc) {
      const {output,markdown,stdout} = render(region,selection,boundRows(input),utc);
      return {content:{md:markdown,json:JSON.stringify(output,null,2)+'\n'},stdout,
        details:{predecessor:plan.predecessor,comparison:plan.comparison,ids,selection,counts:output.Counts}};
    }
  });
}
module.exports = {runRegionalReport};
