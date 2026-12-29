'use strict';
// Read-only expected mapping for the selected daily fixture. It grants no writes.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {manifestCsv}=require('../../src/lib/package-manifest');
const {parseRecordedTime}=require('../../src/lib/package-time');
const {buildPackageReadme,getFullFirehosePackageFile}=require('../../src/scripts/build-gsheet-package');
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const omitted=new Set(['01_good_documentation_jobs-url-review.csv','01_good_documentation_jobs-url-failures.csv','01_good_documentation_jobs-url-check-summary.json','01_good_documentation_jobs-url-check-summary.md','01_good_documentation_jobs-before-url-prune.csv']);
function expectedLatest(stage,id,input,expectedFirehoseHash) {
 const fullFirehosePackageFile=getFullFirehosePackageFile();
 const candidate=path.join(stage,id),latest=path.join(stage,'latest'),prefix=id+'/';
 if(!/^\d{8}-\d{4}$/.test(id)||input[prefix]!=='directory'||!input['candidate.json']||!input['cleanup-started'])throw Error('Invalid latest preparation input');
 const plan=JSON.parse(fs.readFileSync(path.join(stage,'candidate.json')));
 if(plan.id!==id||JSON.stringify(plan.firehose)!==JSON.stringify({mode:'link'}))throw Error('Unsupported latest preparation plan');
 const source=fullFirehosePackageFile.sourcePath,st=fs.lstatSync(source);
 if(!st.isFile()||st.isSymbolicLink()||fs.realpathSync(source)!==source||digest(fs.readFileSync(source))!==expectedFirehoseHash)throw Error('Firehose input differs');
 const manifest=JSON.parse(fs.readFileSync(path.join(candidate,'gsheet-package-manifest.json')));
 if(!Array.isArray(manifest)||manifest.some(x=>x.FileName==='06_full_firehose.csv'))throw Error('Unsupported latest manifest');
 const schema=JSON.parse(fs.readFileSync(path.join(candidate,'public-schema.json')));
 if(schema.schemaVersion!==2||schema.formulaFileName)throw Error('Unsupported latest fixture schema');
 const readme=fs.readFileSync(path.join(candidate,'README_GSHEET_PACKAGE.md'),'utf8'),date=parseRecordedTime(readme.match(/^Generated:\s*(.+)$/m)?.[1]);
 if(!date)throw Error('Unsupported latest timestamp');
 const entry={FileName:fullFirehosePackageFile.fileName,SourcePath:source,OutputPath:path.join(path.dirname(stage),'latest','06_full_firehose.csv'),Exists:true,SizeBytes:st.size,RecommendedSheetTabName:fullFirehosePackageFile.tabName,RecommendedPrimary:Boolean(fullFirehosePackageFile.recommendedPrimary),RecommendedSecondary:Boolean(fullFirehosePackageFile.recommendedSecondary),RecommendedUse:fullFirehosePackageFile.recommendedUse||'',Purpose:fullFirehosePackageFile.purpose,Notes:`${fullFirehosePackageFile.notes} Linked to the source firehose in daily mode to avoid duplicating multi-GB storage.`.trim()};
 const rows=[...manifest,entry],expected={...input,'latest/':'directory'},modes={'latest/':fs.lstatSync(candidate).mode&0o7777},candidateModes={[prefix]:fs.lstatSync(candidate).mode&0o7777};
 for(const [name,hash] of Object.entries(input))if(name.startsWith(prefix)&&name!==prefix){const leaf=name.slice(prefix.length);if(!leaf||leaf.includes('/')||leaf.includes('\\'))throw Error('Unsupported candidate entry');candidateModes[name]=fs.lstatSync(path.join(candidate,leaf)).mode&0o7777;if(!omitted.has(leaf)){expected['latest/'+leaf]=hash;modes['latest/'+leaf]=candidateModes[name];}}
 expected['latest/06_full_firehose.csv']='symlink:'+source+':sha256:'+expectedFirehoseHash;
 modes['latest/06_full_firehose.csv']=0o777&~process.umask();
 expected['latest/README_GSHEET_PACKAGE.md']=digest(Buffer.from(buildPackageReadme(date.toISOString(),rows)));
 expected['latest/gsheet-package-manifest.csv']=digest(Buffer.from(manifestCsv(rows)));
 expected['latest/gsheet-package-manifest.json']=digest(Buffer.from(JSON.stringify(rows,null,2)+'\n'));
 for(const name of ['README_GSHEET_PACKAGE.md','gsheet-package-manifest.csv','gsheet-package-manifest.json'])modes['latest/'+name]=0o666&~process.umask();
 return {StageSHA256:expected,LatestModes:modes,CandidateSHA256:input,CandidateModes:candidateModes,Destination:latest,FirehosePath:source,FirehoseSHA256:expectedFirehoseHash,GeneratedAt:date.toISOString(),Excluded:[...omitted].sort()};
}
module.exports={expectedLatest};
