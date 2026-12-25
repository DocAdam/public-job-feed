const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const runProcess = require('node:util').promisify(execFile);
const { DuckDBInstance } = require('@duckdb/node-api');
const { stageContinuity } = require('../lib/job-history-continuity');
const { query } = require('../lib/jobs-history');
const { q, fileHash } = require('../lib/job-history-bounded-storage');
const { copyChecked, writeAtomic } = require('../lib/job-history-migration');
const { syncDirectory } = require('../lib/batch-maintenance');
const { validate } = require('../lib/job-history-prototype-files');
const { lifecycleEvents } = require('../lib/job-history-lifecycle');
const { renderReport } = require('../lib/jobs-history-report');
// Run with an explicit isolated workspace containing the frozen dry-run inputs.
const [root, mode, faultOutput, faultKind] = process.argv.slice(2);
const input = name => path.join(root, 'inputs', name);
const output = name => path.join(root, 'output', name);
let pins;
let options;
const read=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const hash=value=>createHash('sha256').update(value).digest('hex');
const save=(file,obj)=>fs.writeFile(file,JSON.stringify(obj,null,2)+'\n');
const exists=async file=>fs.lstat(file).then(()=>true,e=>e.code==='ENOENT'?false:Promise.reject(e));
const signature = e => JSON.stringify([e.stream,e.subject_key,e.event_type,e.snapshot_id,e.raw_row_number,e.previous_snapshot,e.previous_raw_row]);
const accepted = () => input('accepted.duckdb');

async function withRead(file, action) {
  const instance=await DuckDBInstance.create(file,{access_mode:'READ_ONLY',memory_limit:'1GB',
    threads:'4',temp_directory:path.join(root,'tmp')});
  const connection=await instance.connect();
  try { return await action(connection); }
  finally { connection.closeSync(); instance.closeSync(); }
}
async function unchangedSource() {
  assert.equal(await fileHash(accepted()),pins.databaseHash);
  assert.equal(await fileHash(input('accepted-operation.json')),pins.operationHash);
  assert.equal(await fileHash(input('accepted-validation.json')),pins.validationHash);
  assert.equal(await exists(accepted()+'.wal'),false);
  assert.equal(await exists(accepted()+'.history-lock'),false);
}
async function staleTests() {
  const evidence={};
  const cases=[
    ['stale-generation',{generation:'00000000-0000-0000-0000-000000000000'},/Accepted generation changed/],
    ['stale-source-manifest',{sourceManifestHash:'0'.repeat(64)},/Accepted source manifest checksum changed/],
    ['stale-database-pin',{databaseHash:'0'.repeat(64)},/Accepted database checksum changed/],
    ['stale-operation',{operationHash:'0'.repeat(64)},/Accepted operation checksum changed/],
  ];
  for (const [name,overrides,error] of cases) {
    const outputName=name+'.duckdb';
    await assert.rejects(stageContinuity({...options,outputName,approval:{...pins,...overrides}}),error);
    assert.equal(await exists(output(outputName)),false);
    assert.equal(await exists(output(outputName+'.history-lock')),false);
    evidence[name]=error.source;
  }
  await fs.writeFile(input('changed-manifest.json'),await fs.readFile(input('full-timeline-manifest.json'),'utf8')+'\n');
  await assert.rejects(stageContinuity({...options,outputName:'changed-manifest.duckdb',manifestName:'changed-manifest.json'}),/Continuity manifest checksum changed/);
  assert.equal(await exists(output('changed-manifest.duckdb')),false);
  assert.equal(await exists(output('changed-manifest.duckdb.history-lock')),false);
  evidence['changed-manifest-bytes']='Continuity manifest checksum changed';
  return evidence;
}
async function faultTests() {
  const evidence={};
  const attempt=Date.now();
  for (const [name,fault] of [['injected-failure','fail'],['interrupted','interrupt']]) {
    const outputName=name+'-'+attempt+'.duckdb';
    let error;
    try { await runProcess(process.execPath,[__filename,root,'--fault',outputName,fault]); }
    catch (caught) { error=caught; }
    assert(error);
    if (fault==='interrupt') assert.equal(error.signal,'SIGKILL');
    else assert.match(error.stderr,/Injected staged transaction failure/);
    const record=await read(output(outputName+'.'+fault+'-phase.json'));
    assert.equal(record.phase,'before_commit');
    assert.equal(await exists(output(outputName)),false);
    await unchangedSource();
    if (fault==='fail') await withRead(record.candidate,async c=>{
      assert.deepEqual(await query(c,"SELECT name FROM sqlite_master WHERE name='history_continuity_map'"),[]);
    });
    evidence[name]={signal:error.signal??null,error: fault==='fail'?'Injected staged transaction failure':null,
      phase:record.phase,pendingFile:record.candidate,sourceSha256:pins.databaseHash,publishedCandidate:false};
  }
  return evidence;
}

async function stagedAudit(staged, expected, stagedHash) {
  const expectedCounts=await read(input('snapshot-counts.json'));
  const expectedDelta=await read(input('lifecycle-event-evidence.json'));
  const expectedAirbnb=await read(input('preserved-airbnb-version.json'));
  const deltaSignatures = (items,change) => items.filter(row=>row.change===change).map(row=>signature({
    stream:'shortlist',subject_key:row.subject_key,event_type:row.event_type,snapshot_id:row.snapshot_id,
    raw_row_number:row.current_source?.source_row??null,previous_snapshot:row.previous_source?.snapshot_id??null,
    previous_raw_row:row.previous_source?.source_row??null,
  })).sort();
  const compared = await withRead(staged,async c=>{
    await c.run('ATTACH '+q(accepted())+' AS original (READ_ONLY)');
    const original='original.main.';
    async function checkRows(left,right,label) {
      for (const [a,b] of [[left,right],[right,left]]) {
        assert.equal(Number((await query(c,'SELECT count(*) n FROM (('+a+') EXCEPT ALL ('+b+'))'))[0].n),0,label);
      }
    }
    const oldTables=['history_v2_observations','history_v2_observation_attributes','history_v2_postings',
      'history_v2_snapshots','history_v2_runs','history_v2_raw_rows','history_v2_good_job_exceptions',
      'history_v2_export_rows','historical_content_metrics','historical_role_metrics'];
    for (const table of oldTables) await checkRows('SELECT * FROM '+original+table,'SELECT * FROM '+table,table);
    const versions='SELECT content_id,posting_id,projection,content_hash FROM ';
    await checkRows(versions+original+'history_v2_content_versions',versions+'history_v2_content_versions','original versions');
    const counts = await query(c, `
      WITH o AS (SELECT snapshot_id,count(*)::INTEGER observations,count_if(included_in_good_jobs)::INTEGER good_members,
        sum(canonical_group_row_count-1)::INTEGER duplicate_excess FROM history_effective_observations GROUP BY snapshot_id),
      g AS (SELECT snapshot_id,count(*)::INTEGER good_source_rows,count_if(matched_canonical_url_key IS NULL)::INTEGER unmatched
        FROM history_effective_good_job_rows GROUP BY snapshot_id)
      SELECT o.*,g.good_source_rows,g.unmatched FROM o JOIN g USING(snapshot_id) ORDER BY snapshot_id`);
    assert.deepEqual(counts,expectedCounts.after);
    const keyChanges=await query(c, `SELECT snapshot_id,selected_raw_row_number source_row,
      legacy_canonical_url_key legacy_key,canonical_url_key proposed_key
      FROM history_effective_observations WHERE canonical_url_key<>legacy_canonical_url_key`);
    const manifest=(await read(input('full-timeline-manifest.json'))).filter(row=>row.legacy_key!==row.proposed_key)
      .map(({snapshot_id,source_row,legacy_key,proposed_key})=>({snapshot_id,source_row,legacy_key,proposed_key}));
    assert.deepEqual(keyChanges.map(row=>JSON.stringify(row)).sort(),manifest.map(row=>JSON.stringify(row)).sort());
    const eventTotals = await query(c, 'SELECT stream,event_type,count(*)::INTEGER n FROM history_event_boundaries GROUP BY ALL ORDER BY stream,event_type');
    assert.deepEqual(eventTotals,expected.event_totals.pass1);
    assert.equal(Number((await query(c,'SELECT count(DISTINCT posting_id) n FROM history_effective_observations'))[0].n),expected.distinct_posting_ids.pass1);
    const baseline=await query(c, 'SELECT * FROM '+original+'history_event_boundaries');
    const current=await query(c, 'SELECT * FROM history_event_boundaries');
    const old = new Set(baseline.map(signature)), next = new Set(current.map(signature));
    assert.equal(old.size,baseline.length);
    assert.equal(next.size,current.length);
    const removed=[...old].filter(key=>!next.has(key)).sort();
    const added=[...next].filter(key=>!old.has(key)).sort();
    assert.deepEqual(removed,deltaSignatures(expectedDelta,'removed_or_relabelled'));
    assert.deepEqual(added,deltaSignatures(expectedDelta,'added_or_relabelled'));
    const airbnb=[];
    for await (const event of lifecycleEvents(c,{stream:'shortlist',subject:expectedAirbnb.subject_key})) {
      if (event.snapshot_id===expectedAirbnb.snapshot_id && event.event_type==='content_changed') airbnb.push(event);
    }
    assert.equal(airbnb.length,1);
    assert.equal(airbnb[0].raw_row_number,expectedAirbnb.raw_row_number);
    assert.equal(airbnb[0].previous_raw_row,expectedAirbnb.previous_raw_row);
    assert.equal(airbnb[0].previous_snapshot,expectedAirbnb.previous_snapshot);
    assert.deepEqual(airbnb[0].fields,expectedAirbnb.content_comparison.changed_fields);
    await c.run('DETACH original');
    await validate(c);
    return {verified_snapshots:counts.length,archived_tables_unchanged:oldTables,
      rows:expected.archive_counts_before_and_after,version_reference_audit:'PASS',native_source_integrity:'PASS',
      event_totals:eventTotals,events_added_or_relabelled:added.length,events_removed_or_relabelled:removed.length,
      verified_version_boundary:airbnb[0],exact_key_changes:keyChanges.length};
  });
  assert.equal(await fileHash(staged),stagedHash);
  return compared;
}

async function rollbackTest(staged, stageHash) {
  const slot=await fs.mkdtemp(output('rollback-slot-'));
  const db=path.join(slot,'history.duckdb'), receipt=path.join(slot,'validation.json');
  const journal=path.join(slot,'history-operation.json'), reportFile=path.join(slot,'jobs-history-report.md');
  const priorJournal=await fs.readFile(input('accepted-operation.json'));
  const priorValidation=await fs.readFile(input('accepted-validation.json'));
  const operation=JSON.parse(priorJournal);
  const before=await withRead(accepted(),async c=>{
    const metrics=await query(c,'SELECT * FROM historical_content_metrics');
    const roles=await query(c,'SELECT * FROM historical_role_metrics');
    const report=renderReport({metrics,roles,generatedAt:operation.created_at}).markdown+
      '\n<!-- history-generation: '+operation.id+'; database-sha256: '+operation.newHash+' -->\n';
    assert.equal(hash(report),operation.companions.report.newHash);
    return {report,events:(await query(c,'SELECT * FROM history_event_boundaries')).map(signature).sort()};
  });
  assert.equal(await copyChecked(accepted(),path.join(slot,'before.duckdb')),pins.databaseHash);
  assert.equal(await copyChecked(path.join(slot,'before.duckdb'),db),pins.databaseHash);
  await writeAtomic(receipt,priorValidation);
  await writeAtomic(journal,priorJournal);
  await writeAtomic(reportFile,before.report);

  // Swap the isolated slot so the rollback test has an actual installed file to restore.
  const next=path.join(slot,'stage-next.duckdb');
  assert.equal(await copyChecked(staged,next),stageHash);
  await fs.rename(next,db);
  await syncDirectory(slot);
  assert.equal(await fileHash(db),stageHash);
  await writeAtomic(receipt,JSON.stringify({status:'isolated_candidate',database_sha256:stageHash}));
  await writeAtomic(journal,JSON.stringify({state:'replaced_for_test',newHash:stageHash,oldHash:pins.databaseHash}));
  await writeAtomic(reportFile,'Isolated candidate fixture\n');

  assert.equal(await copyChecked(db,path.join(slot,'failed-candidate.duckdb')),stageHash);
  const restore=path.join(slot,'restore.duckdb');
  assert.equal(await copyChecked(path.join(slot,'before.duckdb'),restore),pins.databaseHash);
  await fs.rename(restore,db);
  await syncDirectory(slot);
  await writeAtomic(receipt,priorValidation);
  await writeAtomic(journal,priorJournal);
  await writeAtomic(reportFile,before.report);
  assert.equal(await fileHash(db),pins.databaseHash);
  assert.equal(await fileHash(receipt),pins.validationHash);
  assert.equal(await fileHash(journal),pins.operationHash);
  assert.equal(await fileHash(reportFile),operation.companions.report.newHash);
  await withRead(db,async c=>{
    assert.deepEqual((await query(c,'SELECT * FROM history_event_boundaries')).map(signature).sort(),before.events);
    await validate(c);
  });
  return {slot,database_sha256:pins.databaseHash,validation_sha256:pins.validationHash,operation_sha256:pins.operationHash,
    restored_report_sha256:operation.companions.report.newHash,baseline_events:before.events.length,native_source_integrity:'PASS'};
}

async function stageFault() {
  assert(['fail','interrupt'].includes(faultKind));
  await stageContinuity({...options,outputName:faultOutput,onPhase:async(phase,candidate)=>{
    await save(output(faultOutput+'.'+faultKind+'-phase.json'),{phase,candidate});
    if (faultKind==='interrupt') process.kill(process.pid,'SIGKILL');
    throw new Error('Injected staged transaction failure');
  }});
}

async function verifyLifecycleBinding(staged) {
  const filename = 'legacy-mode-'+Date.now()+'.duckdb';
  const file = output(filename);
  await copyChecked(staged,file);
  const db = await DuckDBInstance.create(file,{threads:'4',memory_limit:'1GB',temp_directory:path.join(root,'tmp')});
  const c=await db.connect();
  try { await c.run('DROP VIEW history_lifecycle_content_versions'); }
  finally { c.closeSync(); db.closeSync(); }
  await assert.rejects(stageContinuity({...options,outputName:filename}),/history_lifecycle_content_versions/);
}

async function main() {
  assert(/^\/private\/tmp\/public-job-feed-continuity-qualification\.[A-Za-z0-9]+$/.test(root ?? ''),
    'Use an explicit isolated continuity qualification workspace');
  for (const directory of [root, input(''), output(''), path.join(root,'tmp')]) {
    assert.equal(await fs.realpath(directory),directory,'Unsafe qualification path');
  }
  pins=await read(input('qualification-pins.json'));
  options={workspace:root,approval:pins};
  if (mode==='--fault') return stageFault();
  assert.equal(mode,undefined,'Unexpected test arguments');
  const expected=await read(input('full-history-dry-run-results.json'));
  const outputName='staged-'+Date.now()+'.duckdb';
  const first=await stageContinuity({...options,outputName});
  const staged=first.path;
  assert.equal(first.changes,8030);
  assert.equal(await fileHash(staged),first.sha256);
  const second=await stageContinuity({...options,outputName});
  assert.equal(second.changes,0);
  assert.equal(second.sha256,first.sha256);
  console.log('Second pass returned zero and kept the staged file byte-for-byte.');
  const stale=await staleTests();
  console.log('Stale generation and checksum checks passed.');
  const faults=await faultTests();
  console.log('Throw and SIGKILL left the isolated source intact.');
  const staged_audit=await stagedAudit(staged,expected,first.sha256);
  console.log('Staged source integrity and exact dry-run parity passed.');
  await verifyLifecycleBinding(staged);
  const rollback=await rollbackTest(staged,first.sha256);
  await unchangedSource();
  const sources=(await read(input('accepted-operation.json'))).sources;
  for (const id of sources.ids) {
    for (const name of ['03_top_matches_full.csv','01_good_documentation_jobs.csv']) {
      const rel=id+'/'+name;
      assert.equal(await fileHash(input('packages/'+rel)),sources.files[rel]);
    }
  }
  const result={status:'PASSED_ISOLATED_QUALIFICATION',first,second,stale,faults,staged_audit,rollback,
    lost_lifecycle_binding_rejected:true,accepted_source_unchanged:true,hash_verified_package_csvs:384};
  await save(output('qualification-results.json'),result);
  console.log(JSON.stringify(result,null,2));
}
main().catch(error=>{console.error(error);process.exitCode=1});
