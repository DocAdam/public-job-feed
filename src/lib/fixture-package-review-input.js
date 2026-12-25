'use strict';
const {observeInputs,boundReader} = require('./fixture-report-inputs');
const path = require('node:path');
const {file} = require('./fixture-trend-contract');
const {registerReport} = require('./fixture-registered-report');
const {reviewSources} = require('../scripts/review-package-evidence');
const {isDeepStrictEqual} = require('node:util');

const stage = 'package-review', basename = 'package-evidence-review';
function check(actual,expected,label) {
  if (!isDeepStrictEqual(actual,expected)) throw Error('Package evidence review mismatch: '+label);
}

const reader = inputs => boundReader(inputs,check);
async function register() {
  const writer = await registerReport({stage,scope:basename,basename,selected:process.env.PJF_R1BC_PACKAGE_REVIEW==='1',
    invocation:process.env.PJF_REVIEW_INVOCATION,
    check,
    verifyInputs({root,dir,plan}) {
      const sources = reviewSources(root,plan.packageRun);
      check(plan.argv,[],'ordinary arguments');
      check(plan.sources,sources,'resolved sources');
      check(observeInputs(sources),plan.input,'bound input set');
      check(plan.category.Path,path.join(path.dirname(dir),'category-'+plan.category.InvocationId,'complete.json'),'C1 ledger');
      check(file(plan.category.Path).sha256,plan.category.SHA256,'C1 completion');
    }
  });
  const read = reader(writer.plan.input);
  function checkSelection(id,sources) {
    writer.verify();
    check(id,writer.plan.packageRun,'manifest package run');
    check(sources,writer.plan.sources,'actual writer source paths');
  }
  return {...writer,readText:read,checkSelection};
}
module.exports = {stage,basename,check,observeInputs,reader,register};
