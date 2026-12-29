const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { fromRoot } = require('../lib/files');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(file) {
  for (let i = 0; i < 500; i++) {
    try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${file}`);
}
async function fixture(base, name) {
  const root = path.join(base, name);
  await fs.mkdir(root);
  await fs.cp(fromRoot('src'), path.join(root, 'src'), { recursive: true });
  for (const dir of ['data/jobs/state', 'data/catalogs/crawl']) await fs.mkdir(path.join(root, dir), { recursive: true });
  await fs.writeFile(path.join(root, 'data/jobs/state/board-state.json'), JSON.stringify({ Boards: [] }));
  const board = [{ ATS:'ashby', BoardKey:'ashby|fixture', CatalogSlug:'fixture', Company:'Fixture', FetchEligible:true }];
  await fs.writeFile(path.join(root, 'data/catalogs/crawl/board-catalog.json'), JSON.stringify(board));
  await fs.writeFile(path.join(root, 'data/catalogs/crawl/crawl-queue.json'), '[{}]');
  await fs.writeFile(path.join(root, 'src/config/catalog-sources.js'), `module.exports=[{ats:'ashby',filename:'fixture.json',url:'https://example.test/fixture'}];`);
  if (name.endsWith('-fallback')) {
    await fs.mkdir(path.join(root,'data/catalogs/raw'),{recursive:true});
    await fs.writeFile(path.join(root,'data/catalogs/raw/fixture.json'), JSON.stringify([{slug:'fixture'}]));
  }
  await fs.writeFile(path.join(root, 'src/scripts/maintain-board-index.js'), `const fs=require('fs'),p=require('path'),a=process.argv,get=n=>a[a.indexOf(n)+1]; const f=get('--result-path');fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify({RunId:get('--run-id'),Scope:'due',SelectedBoardCount:0,AttemptedBoardCount:0,Counts:{Unit:'attempts',Total:0,Successful:0,Empty:0,Failed:0,Skipped:0,Unknown:0},Batches:[]}));`);
  for (const name of ['index-batches.js', 'report-ats-anomalies.js']) await fs.writeFile(path.join(root, 'src/scripts', name), `require('fs').appendFileSync('steps.log',${JSON.stringify(name)}+'\\n');`);
  const fresh = path.join(root, 'src/scripts/report-board-freshness.js');
  await fs.writeFile(fresh, (await fs.readFile(fresh, 'utf8')).replace('if (require.main === module)', 'if (false)'));
  if (!['actual-pipeline', 'output-fail'].includes(name)) for (const name of ['normalize-catalogs', 'analyze-catalogs', 'build-crawl-queue']) await fs.writeFile(path.join(root, 'src/scripts', name + '.js'), `module.exports.main=async()=>{require('fs').appendFileSync('steps.log',${JSON.stringify(name)}+'\\n');if(process.env.SCENARIO==='mismatch'&&${JSON.stringify(name)}==='normalize-catalogs')require('fs').writeFileSync('data/catalogs/raw/fixture.json','[{"slug":"changed"}]')};`);
  const preload = path.join(root, 'preload.cjs');
  await fs.writeFile(preload, `const fs=require('fs'),fsp=require('fs/promises'),path=require('path');
    const root=${JSON.stringify(root)};const scenario=process.env.SCENARIO;
    require('./src/lib/outbound-http').request=async()=>{
      fs.writeFileSync(path.join(root,'writer-ready'),JSON.stringify({pid:process.pid,ppid:process.ppid,lock:fs.readFileSync(path.join(root,'data/jobs/state/maintenance.lock'),'utf8')}));
      if(scenario==='wait') while(!fs.existsSync(path.join(root,'continue'))) await new Promise(r=>setTimeout(r,20));
      return {status:scenario.startsWith('http')?503:200,ok:!scenario.startsWith('http'),statusText:'fixture',headers:{get:()=>null},text:async()=>scenario.startsWith('malformed')?'broken':JSON.stringify([{slug:'fixture'}])};
    };
    const write=fsp.writeFile.bind(fsp);fsp.writeFile=async(file,...args)=>{if((scenario==='manifest-fail' && String(file).includes('.catalog-manifest.json.')) || (scenario==='output-fail' && String(file).includes('.ats-catalog-normalized.json.')))throw Object.assign(new Error('fixture publication failure'),{code:'EIO'});return write(file,...args)};
  `);
  return { root, env: { ...process.env, SCENARIO: name, NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, PJF_TIMINGS_OFF:'1' } };
}
function start(f) {
  const p = spawn(process.execPath, [path.join(f.root,'src/scripts/refresh-job-index.js'),'--dry-run','false','--force-catalog','true'], { cwd:f.root, env:f.env, stdio:'ignore' });
  p.result = new Promise((resolve,reject) => { p.once('error',reject); p.once('exit',(code,signal)=>resolve({code,signal})); });
  return p;
}
async function report(f) { return JSON.parse(await fs.readFile(path.join(f.root,'data/jobs/reports/job-index-maintenance-run.json'),'utf8')); }
async function main() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'catalog-lifecycle-')); const active = new Set(); const orphaned = new Set();
  try {
    for (const scenario of ['success','actual-pipeline','http','malformed','http-fallback','malformed-fallback','manifest-fail','output-fail','mismatch']) {
      const f=await fixture(base,scenario), p=start(f); active.add(p); const result=await p.result; active.delete(p); const r=await report(f);
      if(scenario==='success' || scenario==='actual-pipeline' || scenario.endsWith('-fallback')) { assert.equal(result.code,0,JSON.stringify(r.Warnings));assert.equal(r.Catalog.Outcome,'COMPLETED');assert.equal(r.Catalog.WriterPID,JSON.parse(await waitFor(path.join(f.root,'writer-ready'))).pid);assert.equal(JSON.parse(await fs.readFile(path.join(f.root,'data/catalogs/raw/fixture.json')))[0].slug,'fixture'); }
      else if(['manifest-fail','output-fail','mismatch'].includes(scenario)) {
        assert.equal(result.code,1);assert.equal(r.Catalog.Outcome,'RECOVERY_REQUIRED');assert.equal(r.LockDisposition,'RETAINED_RECOVERY_REQUIRED');
        const ready=JSON.parse(await waitFor(path.join(f.root,'writer-ready')));
        assert.equal(await fs.readFile(path.join(f.root,'data/jobs/state/maintenance.lock'),'utf8'),ready.lock);
        assert.doesNotMatch(await fs.readFile(path.join(f.root,'steps.log'),'utf8').catch(()=>''),/index-batches/);
      }
      else {assert.equal(result.code,0);assert.equal(r.Catalog.Outcome,'FAILED_CLEANLY');assert.equal(r.CatalogStatus,'failed_using_last_known_good');}
      if (!['manifest-fail'].includes(scenario)) {
        const receipt=JSON.parse(await fs.readFile(r.Catalog.ReceiptPath,'utf8'));
        if (r.Catalog.Outcome==='COMPLETED') assert.equal(receipt.Error,null);
        if (r.Catalog.Outcome==='FAILED_CLEANLY') assert.match(receipt.Error,/^Catalog refresh has 1 unusable source\(s\): ashby$/);
      }
      assert.equal(await fs.access(path.join(f.root,'data/jobs/state/maintenance.lock')).then(()=>true,()=>false),['manifest-fail','output-fail','mismatch'].includes(scenario));
      if (!['manifest-fail','output-fail','mismatch'].includes(scenario)) assert.equal(r.LockDisposition,'RELEASED');
      if (scenario === 'output-fail') {
        assert.ok(await fs.access(path.join(f.root,'data/catalogs/normalized/ats-catalog-normalized.csv')).then(()=>true,()=>false));
        assert.doesNotMatch(await fs.readFile(path.join(f.root,'steps.log'),'utf8').catch(()=>''),/index-batches/);
      }
      console.log('PASS',scenario,r.Catalog.Outcome);
    }
    for (const signal of ['SIGKILL','SIGTERM']) {
      const f=await fixture(base,'wait-'+signal); f.env.SCENARIO='wait'; const p=start(f);active.add(p);
      const writer=JSON.parse(await waitFor(path.join(f.root,'writer-ready')));const lock=path.join(f.root,'data/jobs/state/maintenance.lock');const original=await fs.readFile(lock);
      if(signal==='SIGKILL') process.kill(writer.pid,signal); else {p.kill(signal);await sleep(100);await fs.writeFile(path.join(f.root,'continue'),'go');}
      const result=await p.result;active.delete(p);const r=await report(f);
      assert.equal(result.code,signal==='SIGTERM'?143:1);assert.equal(r.Catalog.Outcome,'RECOVERY_REQUIRED');assert.equal(r.ExitReason,'recovery_required');assert.equal(r.LockDisposition,'RETAINED_RECOVERY_REQUIRED');assert.deepEqual(await fs.readFile(lock),original);
      const steps=await fs.readFile(path.join(f.root,'steps.log'),'utf8').catch(()=> '');assert.doesNotMatch(steps,/index-batches/);
      const duplicate=start(f);active.add(duplicate);const dup=await duplicate.result;active.delete(duplicate);assert.equal(dup.code,1);assert.deepEqual(await fs.readFile(lock),original);
      console.log('PASS',signal,'writer',writer.pid,'maintenance',p.pid,'lock retained');
    }
    {
      const f=await fixture(base,'parent-killed');f.env.SCENARIO='wait';const p=start(f);active.add(p);
      const writer=JSON.parse(await waitFor(path.join(f.root,'writer-ready')));orphaned.add(writer.pid);const lock=path.join(f.root,'data/jobs/state/maintenance.lock');const original=await fs.readFile(lock);
      const run=JSON.parse(await fs.readFile(path.join(f.root,'data/jobs/reports/job-index-maintenance-run.json')));
      const startRecord=JSON.parse(await waitFor(run.Catalog.StartReceiptPath));assert.equal(startRecord.WriterPID,writer.pid);
      p.kill('SIGKILL');assert.equal((await p.result).signal,'SIGKILL');active.delete(p);process.kill(writer.pid,0);
      const duplicate=start(f);active.add(duplicate);assert.equal((await duplicate.result).code,1);active.delete(duplicate);assert.deepEqual(await fs.readFile(lock),original);
      await fs.writeFile(path.join(f.root,'continue'),'go');
      await waitFor(run.Catalog.ReceiptPath);assert.deepEqual(await fs.readFile(lock),original);
      for(let i=0;i<100;i++){try{process.kill(writer.pid,0)}catch(error){if(error.code==='ESRCH'){orphaned.delete(writer.pid);break}throw error}await sleep(20)}
      console.log('PASS parent SIGKILL; writer survived and stale lock blocked duplicate');
    }
    const modes = ['missing-start','altered-start','truncated-start','missing-terminal','altered-terminal','truncated-terminal','stale-terminal',
      'altered-terminal-error','invalid-error-type','empty-error','clean-wrong-error','clean-null-error','clean-exit-zero',
      'completed-nonzero','completed-signal','invalid-start-time','invalid-end-time','end-before-start','different-start-time',
      ...['ParentRunId','InvocationId','WriterPID','StartedAt','CompletedAt','Outcome','Error'].map(field=>'missing-field-'+field)];
    for(const mode of modes) {
      const f=await fixture(base,mode);
      await fs.writeFile(path.join(f.root,'src/scripts/refresh-catalogs.js'), `
        const fs=require('fs'),path=require('path');const parent=process.env.PJF_CATALOG_PARENT,id=process.env.PJF_CATALOG_INVOCATION;
        const file=path.join(__dirname,'../../data/jobs/reports/index-runs',parent,'catalog-'+id+'.json');fs.mkdirSync(path.dirname(file),{recursive:true});
        const mode=${JSON.stringify(mode)},started=new Date().toISOString();
        fs.writeFileSync(path.join(__dirname,'../../lock-original'),fs.readFileSync(path.join(__dirname,'../../data/jobs/state/maintenance.lock')));
        const start={ParentRunId:parent,InvocationId:id,WriterPID:process.pid,StartedAt:started};
        const terminal={...start,CompletedAt:new Date().toISOString(),Outcome:'COMPLETED',Error:null};
        if(mode==='altered-start') start.WriterPID++;
        if(mode==='altered-terminal') terminal.InvocationId='other';
        if(mode==='altered-terminal-error') terminal.Error='unexpected altered error';
        if(mode==='invalid-error-type') terminal.Error={message:'unexpected'};
        if(mode==='empty-error') { terminal.Outcome='FAILED_CLEANLY'; terminal.Error=''; }
        if(mode==='clean-wrong-error') { terminal.Outcome='FAILED_CLEANLY'; terminal.Error='I/O failure'; }
        if(mode==='clean-null-error') { terminal.Outcome='FAILED_CLEANLY'; terminal.Error=null; }
        if(mode==='clean-exit-zero') { terminal.Outcome='FAILED_CLEANLY'; terminal.Error='Catalog refresh has 1 unusable source(s): ashby'; }
        if(mode==='invalid-start-time') { start.StartedAt='not a date'; terminal.StartedAt=start.StartedAt; }
        if(mode==='invalid-end-time') terminal.CompletedAt='not a date';
        if(mode==='end-before-start') terminal.CompletedAt='2000-01-01T00:00:00.000Z';
        if(mode==='different-start-time') terminal.StartedAt='2000-01-01T00:00:00.000Z';
        if(mode.startsWith('missing-field-')) delete terminal[mode.slice('missing-field-'.length)];
        if(mode!=='missing-start') { fs.writeFileSync(file+'.start',mode==='truncated-start'?'{':JSON.stringify(start)); fs.writeFileSync(path.join(__dirname,'../../start-original'),fs.readFileSync(file+'.start')); }
        if(mode==='stale-terminal') { terminal.InvocationId='00000000-0000-4000-8000-000000000000'; const stale=path.join(path.dirname(file),'catalog-'+terminal.InvocationId+'.json'); fs.writeFileSync(stale,JSON.stringify(terminal)); fs.writeFileSync(path.join(__dirname,'../../stale-original'),fs.readFileSync(stale)); }
        else if(mode!=='missing-terminal') fs.writeFileSync(file,mode==='truncated-terminal'?'{':JSON.stringify(terminal));
        if(fs.existsSync(file)) fs.writeFileSync(path.join(__dirname,'../../receipt-original'),fs.readFileSync(file));
        if(mode==='completed-signal') process.kill(process.pid,'SIGTERM');
        if(['completed-nonzero','empty-error','clean-wrong-error','clean-null-error'].includes(mode)) process.exitCode=1;
      `);
      const p=start(f);active.add(p);assert.equal((await p.result).code,1);active.delete(p);const r=await report(f);
      assert.equal(r.Catalog.Outcome,'RECOVERY_REQUIRED');assert.equal(r.ExitReason,'recovery_required');assert.equal(r.LockDisposition,'RETAINED_RECOVERY_REQUIRED');
      const lock=path.join(f.root,'data/jobs/state/maintenance.lock'), original=await fs.readFile(path.join(f.root,'lock-original'));
      assert.deepEqual(await fs.readFile(lock),original);
      if (await fs.access(path.join(f.root,'start-original')).then(()=>true,()=>false)) assert.deepEqual(await fs.readFile(r.Catalog.StartReceiptPath),await fs.readFile(path.join(f.root,'start-original')));
      if (await fs.access(path.join(f.root,'receipt-original')).then(()=>true,()=>false)) assert.deepEqual(await fs.readFile(r.Catalog.ReceiptPath),await fs.readFile(path.join(f.root,'receipt-original')));
      if (mode==='stale-terminal') assert.deepEqual(await fs.readFile(path.join(path.dirname(r.Catalog.ReceiptPath),'catalog-00000000-0000-4000-8000-000000000000.json')),await fs.readFile(path.join(f.root,'stale-original')));
      const duplicate=start(f);active.add(duplicate);assert.equal((await duplicate.result).code,1);active.delete(duplicate);assert.deepEqual(await fs.readFile(lock),original);
      assert.doesNotMatch(await fs.readFile(path.join(f.root,'steps.log'),'utf8').catch(()=>''),/index-batches/);
      console.log('PASS',mode,'completion receipt rejected');
    }
  } finally {for(const p of active)try{p.kill('SIGKILL')}catch{} for(const pid of orphaned)try{process.kill(pid,'SIGKILL')}catch{} await fs.rm(base,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1});
