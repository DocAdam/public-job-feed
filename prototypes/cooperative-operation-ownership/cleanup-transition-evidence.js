'use strict';

// Pure checks for cleanup inputs and URL-pruning evidence. The fixture owner
// uses the input check. Neither check grants cleanup write authority.
const crypto=require('node:crypto');
const upload='01_good_documentation_jobs.csv';
const mutable=new Set([upload,'00_start_here.csv','public-schema.json','employment-type-coverage.json',
  'EMPLOYMENT_TYPE_IMPORT.md','gsheet-package-manifest.json','gsheet-package-manifest.csv']);
const added=new Set(['01_good_documentation_jobs-before-url-prune.csv','01_good_documentation_jobs-url-review.csv',
  '01_good_documentation_jobs-url-failures.csv','01_good_documentation_jobs-url-check-summary.json',
  '01_good_documentation_jobs-url-check-summary.md']);

// Compare with the previously verified builder receipt, not a new baseline.
// This is an evidence check only; it cannot grant cleanup write authority.
function verifyCleanupInput(expected,current,packageId) {
  if(!/^\d{8}-\d{4}$/.test(packageId||''))throw new Error('Invalid cleanup candidate identity');
  for(const inventory of [expected,current]) {
    if(!inventory || typeof inventory!=='object' || Array.isArray(inventory))throw new Error('Invalid cleanup input inventory');
    for(const [name,value] of Object.entries(inventory)) {
      if(name===packageId+'/') {if(value!=='directory')throw new Error('Invalid cleanup candidate directory');continue;}
      const file=name==='candidate.json'?name:(name.startsWith(packageId+'/')?name.slice(packageId.length+1):'');
      if(!file || file==='.' || file==='..' || file.includes('/') || file.includes('\\') || !/^[a-f0-9]{64}$/.test(value))throw new Error('Invalid cleanup input entry');
    }
    if(!Object.hasOwn(inventory,'candidate.json') || inventory[packageId+'/']!=='directory' || !Object.hasOwn(inventory,packageId+'/01_good_documentation_jobs.csv'))throw new Error('Incomplete cleanup input inventory');
  }
  const a=Object.keys(expected).sort(),b=Object.keys(current).sort();
  if(JSON.stringify(a)!==JSON.stringify(b) || a.some(name=>expected[name]!==current[name]))throw new Error('Cleanup inputs differ from verified builder output');
  const candidate=Object.fromEntries(a.filter(name=>name.startsWith(packageId+'/') && name!==packageId+'/').map(name=>[name.slice(packageId.length+1),expected[name]]));
  return {StageSHA256:crypto.createHash('sha256').update(JSON.stringify(Object.entries(expected).sort())).digest('hex'),
    CandidateSHA256:crypto.createHash('sha256').update(JSON.stringify(Object.entries(candidate).sort())).digest('hex'),CandidateFiles:candidate};
}

function verifyUrlTransition(before,after) {
  for(const inventory of [before,after]) {
    if(!inventory || typeof inventory!=='object' || Array.isArray(inventory))throw new Error('Invalid cleanup inventory');
    for(const [name,hash] of Object.entries(inventory))if(!name || name==='.' || name==='..' || name.includes('/') || name.includes('\\') || !/^[a-f0-9]{64}$/.test(hash))throw new Error('Invalid cleanup inventory entry');
  }
  if(!Object.hasOwn(before,upload))throw new Error('Missing original upload');
  for(const name of added)if(Object.hasOwn(before,name) || !Object.hasOwn(after,name))throw new Error('URL evidence inventory differs: '+name);
  if(after['01_good_documentation_jobs-before-url-prune.csv']!==before[upload])throw new Error('URL backup differs from original upload');
  const changed=[],unchanged=[],created=[];
  for(const [name,hash] of Object.entries(before)) {
    if(!Object.hasOwn(after,name))throw new Error('Cleanup removed an input: '+name);
    if(after[name]!==hash) {if(!mutable.has(name))throw new Error('Cleanup changed an unauthorized file: '+name);changed.push(name);}
    else unchanged.push(name);
  }
  for(const name of Object.keys(after))if(!Object.hasOwn(before,name)) {if(!added.has(name))throw new Error('Cleanup created an unauthorized file: '+name);created.push(name);}
  return {beforeSHA256:crypto.createHash('sha256').update(JSON.stringify(Object.entries(before).sort())).digest('hex'),
    afterSHA256:crypto.createHash('sha256').update(JSON.stringify(Object.entries(after).sort())).digest('hex'),
    changed:changed.sort(),unchanged:unchanged.sort(),created:created.sort()};
}

// This is a content check, not a grant. Review files redact some links, so
// compare their cells with the same diagnostic projection as the URL writer.
// The backup and the retained upload are compared as exact bytes.
function verifyUrlRows(original, backup, cleaned, reviewCsv, failuresCsv, summaryBytes) {
  const {parseCsvRecords,rowsToCsv}=require('../../src/lib/csv');
  const {diagnosticRow}=require('../../src/lib/url-review-links');
  const {urlOutcome,shouldKeepReviewRow,countUrlOutcomes}=require('../../src/lib/url-check-outcomes');
  for(const bytes of [original,backup,cleaned,reviewCsv,failuresCsv,summaryBytes]) {
    if(!Buffer.isBuffer(bytes))throw new Error('URL row evidence must be bytes');
  }
  if(!original.equals(backup))throw new Error('URL backup differs from original bytes');
  const source=parseCsvRecords(original.toString('utf8'));
  const review=parseCsvRecords(reviewCsv.toString('utf8'));
  const failures=parseCsvRecords(failuresCsv.toString('utf8'));
  const extra=['UrlCheckOk','UrlCheckStatus','UrlCheckOutcome','UrlCheckIssue','UrlCheckHttpStatus','UrlCheckFinalUrl','UrlCheckDurationMs','UrlCheckCheckedAt'];
  if(review.headers.includes('UrlCheckReasonCode')) extra.splice(3,0,'UrlCheckReasonCode');
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  if(!source.headers.includes('Apply Link') || !same(review.headers,[...source.headers,...extra]) || !same(failures.headers,review.headers) || review.rows.length!==source.rows.length)throw new Error('URL review shape differs from original');
  for(let i=0;i<source.rows.length;i++) {
    const row=review.rows[i],originalRow=source.rows[i],outcome=urlOutcome(row);
    const projected=diagnosticRow({...originalRow,...Object.fromEntries(extra.map(k=>[k,row[k]]))},'Apply Link');
    if(review.headers.some(k=>row[k]!==projected[k]) || row.UrlCheckOutcome!==outcome || row.UrlCheckOk!==(outcome==='passed'?'Yes':'No'))throw new Error('URL review row differs from input or outcome');
  }
  if(!reviewCsv.equals(Buffer.from(rowsToCsv(review.headers,review.rows))))throw new Error('URL review bytes differ');
  const kept=source.rows.filter((row,i)=>shouldKeepReviewRow(review.rows[i],true));
  if(!cleaned.equals(Buffer.from(rowsToCsv(source.headers,kept))))throw new Error('Cleaned upload differs from safe URL outcomes');
  if(!failuresCsv.equals(Buffer.from(rowsToCsv(review.headers,review.rows.filter(row=>row.UrlCheckOk!=='Yes')))))throw new Error('URL failures report differs from review');
  const summary=JSON.parse(summaryBytes.toString('utf8')),counts=countUrlOutcomes(review.rows);
  const summaryKeys=['SummaryVersion','OutcomeCounts','InputPath','UrlColumn','CheckedAt','TotalRows','GoodRows','BadRows','PrunableBadRows','AmbiguousBadRows','MissingUrlRows','InvalidUrlRows','TimedOutRows','FetchErrorRows','ReviewCsv','FailuresCsv','SummaryMarkdown','Applied','ApplyMode','PrunedRows','KeptRows','KeptAmbiguousFailureRows','BackupCsv'];
  if(!same(Object.keys(summary),summaryKeys) || !summaryBytes.equals(Buffer.from(JSON.stringify(summary,null,2)+'\n')))throw new Error('URL summary shape or bytes differ');
  if(summary.SummaryVersion!==2 || summary.UrlColumn!=='Apply Link' || summary.Applied!==true || summary.ApplyMode!=='safe' ||
      !same(summary.OutcomeCounts,counts) || summary.TotalRows!==source.rows.length || summary.GoodRows!==counts.passed ||
      summary.BadRows!==source.rows.length-counts.passed || summary.PrunableBadRows!==counts.confirmedInvalid ||
      summary.AmbiguousBadRows!==source.rows.length-counts.passed-counts.confirmedInvalid ||
      summary.PrunedRows!==source.rows.length-kept.length || summary.KeptRows!==kept.length ||
      summary.KeptAmbiguousFailureRows!==review.rows.filter(row=>urlOutcome(row)!=='passed'&&shouldKeepReviewRow(row,true)).length ||
      summary.MissingUrlRows!==review.rows.filter(row=>row.UrlCheckStatus==='Missing URL').length ||
      summary.InvalidUrlRows!==review.rows.filter(row=>row.UrlCheckStatus==='Invalid URL').length ||
      summary.TimedOutRows!==review.rows.filter(row=>row.UrlCheckStatus==='Timeout').length ||
      summary.FetchErrorRows!==review.rows.filter(row=>row.UrlCheckStatus==='Fetch Error').length)throw new Error('URL summary differs from review');
  return {InputRows:source.rows.length,KeptRows:kept.length,PrunedRows:source.rows.length-kept.length,OutcomeCounts:counts};
}

// Independently reproduce the package metadata changes from saved input bytes
// and the review outcomes. This rejects a modified file even when its name is
// in the permitted write set.
function verifyUrlMetadata(before,after) {
  const {parseCsvRecords,rowsToCsv}=require('../../src/lib/csv');
  const {shouldKeepReviewRow}=require('../../src/lib/url-check-outcomes');
  const {sheetRange,employmentCoverage,employmentImportNotes}=require('../../src/lib/employment-type-report');
  const {manifestCsv}=require('../../src/lib/package-manifest');
  const required=['01_good_documentation_jobs.csv','00_start_here.csv','public-schema.json','employment-type-coverage.json','EMPLOYMENT_TYPE_IMPORT.md','gsheet-package-manifest.json','gsheet-package-manifest.csv'];
  for(const name of required)if(!Buffer.isBuffer(before[name]) || !Buffer.isBuffer(after[name]))throw new Error('Missing URL metadata bytes: '+name);
  if(!Buffer.isBuffer(after['01_good_documentation_jobs-url-review.csv']))throw new Error('Missing URL review bytes');
  const source=parseCsvRecords(before[upload].toString('utf8'));
  const review=parseCsvRecords(after['01_good_documentation_jobs-url-review.csv'].toString('utf8'));
  if(review.rows.length!==source.rows.length)throw new Error('URL metadata review length differs');
  const kept=source.rows.filter((row,i)=>shouldKeepReviewRow(review.rows[i],true));
  const start=parseCsvRecords(before['00_start_here.csv'].toString('utf8'));
  if(!start.headers.includes('Good Documentation Jobs Count') || !start.rows.length)throw new Error('Unsupported start sheet for URL metadata check');
  start.rows[0]['Good Documentation Jobs Count']=kept.length;
  const schema=JSON.parse(before['public-schema.json']);
  if(schema.schemaVersion!==2 || schema.formulaFileName)throw new Error('Unsupported URL metadata schema');
  schema.rowCount=kept.length;schema.tableRange=sheetRange(source.headers,kept.length);
  const coverage=JSON.parse(before['employment-type-coverage.json']);
  coverage.public=employmentCoverage(kept,true);coverage.tableRange=schema.tableRange;coverage.publicAfterURLPruning=true;
  const expected={
    [upload]:Buffer.from(rowsToCsv(source.headers,kept)),
    '00_start_here.csv':Buffer.from(rowsToCsv(start.headers,start.rows)),
    'public-schema.json':Buffer.from(JSON.stringify(schema,null,2)+'\n'),
    'employment-type-coverage.json':Buffer.from(JSON.stringify(coverage,null,2)+'\n'),
    'EMPLOYMENT_TYPE_IMPORT.md':Buffer.from(employmentImportNotes(kept.length))
  };
  const manifest=JSON.parse(before['gsheet-package-manifest.json']);
  if(!Array.isArray(manifest))throw new Error('URL metadata manifest differs');
  for(const entry of manifest)if(Object.hasOwn(expected,entry.FileName))entry.SizeBytes=expected[entry.FileName].length;
  expected['gsheet-package-manifest.json']=Buffer.from(JSON.stringify(manifest,null,2)+'\n');
  expected['gsheet-package-manifest.csv']=Buffer.from(manifestCsv(manifest,parseCsvRecords(before['gsheet-package-manifest.csv'].toString('utf8')).headers));
  for(const [name,bytes] of Object.entries(expected))if(!bytes.equals(after[name]))throw new Error('URL metadata differs: '+name);
  return {VerifiedFiles:Object.keys(expected).sort(),KeptRows:kept.length};
}
module.exports={verifyCleanupInput,verifyUrlTransition,verifyUrlRows,verifyUrlMetadata};
