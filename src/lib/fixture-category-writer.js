'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {file,directory,sha,json} = require('./fixture-trend-contract');
const common = require('./fixture-registered-report');

function check(actual,expected,label) {
  if (!isDeepStrictEqual(actual,expected)) throw Error('Category checkpoint mismatch: '+label);
}
const {extensions} = common;
const basename = 'unknown-title-category-analysis';
const destinations = reports => common.destinations(reports,basename);
const temporaries = (reports,pid,invocation) => common.temporaries(reports,pid,invocation,basename);

async function register() {
  const {verify,plan,install,finish,sync} = await common.registerReport({
    stage:'category',scope:'unknown-title-category',basename,selected:process.env.PJF_R1BC_CATEGORY==='1',
    invocation:process.env.PJF_CATEGORY_INVOCATION,
    check,
    verifyInputs({root,dir,plan}) {
      check(plan.input.path,path.join(root,'data/jobs/gsheet-package/latest/01_good_documentation_jobs.csv'),'input path');
      check(plan.trend.Path,path.join(path.dirname(dir),'trend-'+plan.trend.InvocationId,'complete.json'),'trend ledger path');
      check(json(plan.trend.Path).comparison,plan.comparison,'trend input binding');
      check(directory(path.dirname(plan.input.path)),plan.latestDirectory,'installed latest directory');
      check(file(plan.input.path),plan.input.identity,'installed latest jobs');
      check(file(plan.comparison.Path).sha256,plan.comparison.SHA256,'comparison hash');
      check(file(plan.trend.Path).sha256,plan.trend.SHA256,'verified trend completion');
    }
  });
  function readInput(target) {
    verify();
    check(target,plan.input.path,'report input path');
    const bytes = fs.readFileSync(target);
    check(sha(bytes),plan.input.identity.sha256,'bytes read');
    return bytes;
  }
  async function publish(contents) {
    check(Object.keys(contents).sort(),[...extensions].sort(),'output formats');
    const results = await Promise.allSettled(extensions.map(ext => install(ext,contents[ext])));
    for (const result of results) if (result.status==='rejected') throw result.reason;
    sync();
  }
  return {readInput,publish,finish};
}
module.exports = {register,check,extensions,destinations,temporaries};
