'use strict';
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {parseCsvRecords} = require('./csv');
const {file,json} = require('./fixture-trend-contract');
const {jobCsvName} = require('./us-remote-daily-report');
const {registerReport} = require('./fixture-registered-report');
const {observeInputs,boundReader} = require('./fixture-report-inputs');

const formats = ['md','json'];
const detailsName = '03_top_matches_full.csv';
function check(actual,expected,label) {
  if (!isDeepStrictEqual(actual,expected)) throw Error('Regional report mismatch: '+label);
}
function sources({current,previous}) {
  return {current:path.join(current,jobCsvName), previous:path.join(previous,jobCsvName),
    currentDetails:path.join(current,detailsName), previousDetails:path.join(previous,detailsName)};
}
function boundRows(inputs) {
  const read = boundReader(inputs,check);
  function rows(item) {
    return item.identity ? parseCsvRecords(read(item.path)).rows : [];
  }
  return Object.fromEntries(Object.entries(inputs).map(([key,item])=>[key,rows(item)]));
}
async function register(region) {
  const stage = region+'-remote', basename = stage+'-daily-report';
  const writer = await registerReport({stage,scope:basename,basename,formats,selected:process.env.PJF_R1BC_REGIONAL==='1',
    invocation:process.env.PJF_REGIONAL_INVOCATION,check,
    verifyInputs({root,dir,plan}) {
      const op = path.dirname(dir), previousStage = region==='us' ? 'package-review' : 'us-remote';
      check(plan.predecessor.Path,path.join(op,previousStage+'-'+plan.predecessor.InvocationId,'complete.json'),'preceding ledger');
      check(file(plan.predecessor.Path).sha256,plan.predecessor.SHA256,'preceding completion');
      const binding = plan.comparison;
      check(path.dirname(binding.Path),op,'comparison ledger');
      check(file(binding.Path).sha256,binding.SHA256,'comparison binding');
      const {current,previous} = plan.ids, evidence = json(binding.Path);
      check([evidence.authority,evidence.operation,evidence.ownerPid],['NONE',plan.operation,process.ppid],'comparison provenance');
      check([evidence.current.id,evidence.previous.id],[current,previous],'comparison IDs');
      check(plan.selection,{current:evidence.current.path,previous:evidence.previous.path},'comparison paths');
      check(plan.selection,{current:path.join(root,'data/jobs/gsheet-package',current),previous:path.join(root,'comparison-packages',previous)},'dated roots');
      check(observeInputs(sources(plan.selection)),plan.input,'report inputs');
    }
  });
  return {...writer,
    checkSelection(selected) {
      writer.verify();
      check(selected,writer.plan.selection,'actual snapshot selection');
    },
    checkReads(current,previous,rows) {
      writer.verify();
      check([current,previous],[writer.plan.input.current.path,writer.plan.input.previous.path],'jobs read paths');
      check(rows,boundRows(writer.plan.input),'rows read from jobs and detail files');
    }
  };
}
module.exports = {formats,detailsName,check,sources,boundRows,register};
