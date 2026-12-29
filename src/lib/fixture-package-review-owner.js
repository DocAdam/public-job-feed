'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const {packageIdentity} = require('./package-status');
const {urlFailurePath} = require('./refresh-output-paths');
const {reviewSources,loadReview,buildReview,renderReview} = require('../scripts/review-package-evidence');
const {file,directory,json} = require('./fixture-trend-contract');
const {stage,basename,check,observeInputs,reader} = require('./fixture-package-review-input');
const {extensions,destinations} = require('./fixture-registered-report');
const {runVerifiedReport} = require('./fixture-verified-report');

function installedFile(item,p) {
  check(path.dirname(p),item.destination,'installed source directory');
  const actual = file(p);
  check({type:'file',...actual},item.inventory[path.basename(p)],'installed '+p);
  return actual;
}

async function runReview({root,evidence,category,comparison,installed,notify}) {
  category.verify();
  const base = path.join(root,'data/jobs/gsheet-package');
  const latest = installed.find(item=>item.name==='latest');
  const id = await packageIdentity(latest.destination,{packageRoot:base});
  check(id,comparison.binding.current.id,'verified dated ID');
  const dated = installed.find(item=>item.name===id);
  check([latest.destination,dated.destination],[path.join(base,'latest'),path.join(base,id)],'installed package paths');
  const sources = reviewSources(root,id);
  const inputs = observeInputs(sources);
  check(inputs.manifest.identity,installedFile(latest,sources.manifest),'manifest');
  check(inputs.jobs.identity,installedFile(latest,sources.jobs),'latest jobs');
  const manifestJobs = json(sources.manifest).filter(x=>x.FileName===path.basename(sources.jobs));
  check(manifestJobs.map(x=>x.OutputPath),[path.join(dated.destination,path.basename(sources.jobs))],'manifest job path');
  check(inputs.urlReview.identity,installedFile(dated,sources.urlReview),'dated URL review');
  const failures = await urlFailurePath(base);
  const packagePaths = {latest:latest.destination,dated:dated.destination,urlReview:sources.urlReview,
    urlFailures:{path:failures,identity:installedFile(dated,failures)}};
  const invocation = crypto.randomBytes(24).toString('hex'), name = stage+'-'+invocation;
  const reports = path.join(root,'data/jobs/reports'), dir = path.join(evidence,name);
  const plan = {scope:basename,operation:comparison.binding.operation,ownerPid:process.pid,invocation,
    script:path.join(root,'src/scripts/review-package-evidence.js'),argv:[],packageRun:id,packagePaths,
    sources,input:inputs,category:category.checkpoint,ownership:{claim:comparison.binding.claim,feedLock:comparison.binding.feedLock},
    reportDirectory:directory(reports),destinations:destinations(reports,basename),receipt:path.join(dir,'writer-receipt.json'),
    capturedPipes:{stdout:path.join(dir,'stdout.log'),stderr:path.join(dir,'stderr.log')}};
  return runVerifiedReport({root,evidence,stage,envKey:'PJF_REVIEW_INVOCATION',plan,formats:extensions,notify,check,
    verifyBefore(...ledgers) {
      category.verify(...ledgers);
      check(observeInputs(sources),inputs,'bound review inputs');
    },
    async derive(utc) {
      const expected = await buildReview(await loadReview(sources,reader(inputs)),sources,id,false,utc);
      return {content:renderReview(expected),stdout:`Evidence review: ${expected.ReviewRows} retained rows; live checks false.\n`,
        details:{category:category.checkpoint,packageRun:id,packagePaths,sources,liveChecks:false,inputRows:expected.InputRows,
          reviewRows:expected.ReviewRows,writingReviewRows:expected.WritingReviewRows}};
    }
  });
}
module.exports = {runReview};
