const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createBoundedRunner } = require('../lib/job-history-bounded-runner');
const { query } = require('../lib/jobs-history');
const { q, fileHash, createBoundedPrototype } = require('../lib/job-history-bounded-storage');
const { TOP } = require('../lib/job-history-storage');
const { installPostingLifecycle } = require('../lib/job-history-sql-compatibility');
const { installLifecycleViews, lifecycleEvents } = require('../lib/job-history-lifecycle');
const { createContinuityState, MAP_COLUMNS } = require('../lib/job-history-continuity-state');
const { inspect, runHistory } = require('../lib/job-history-runtime');
const { fixture, job, exported } = require('./test-job-history-lifecycle');

const ids = ['20260101-1200', '20260102-1200', '20260103-1200', '20260104-1200', '20260105-1200'];
const firstUrl = 'https://jobs.example.test/openings?gh_jid=101';
const firstLegacy = 'https://jobs.example.test/openings';
const newUrl = 'https://employer.example.test/jobs/writer?gh_jid=101';
const nativeUrl = 'https://job-boards.greenhouse.io/fixture/jobs/101';
const unresolvedUrl = 'https://employer.example.test/jobs/unknown?gh_jid=101';
const secondUrl = 'https://jobs.example.test/specialist?gh_jid=202';
const posting = (url, id, fields = {}) => ({
  ...job, ATS:'Greenhouse', CatalogSlug:'fixture', RawJobId:id, URL:url, CanonicalURLKey:url, ...fields,
});
const second = posting(secondUrl, '202');

async function seedContinuity(c, root) {
  const sourceHash = await fileHash(path.join(root, ids[0], TOP));
  await c.run(`CREATE TEMP TABLE continuity_plan AS
    SELECT o.snapshot_id, o.selected_raw_row_number source_row, o.canonical_url_key legacy_key,
      json_extract_string(r.field_values,'/URL') proposed_key, 'greenhouse|fixture' ats_board,
      json_extract_string(r.field_values,'/RawJobId') posting_id, proposed_key saved_url,
      r.raw_hash accepted_source_raw_hash, ${q(sourceHash)} accepted_source_sha256
    FROM history_v2_observations o JOIN history_decoded_raw r
    ON r.snapshot_id=o.snapshot_id AND r.raw_row_number=o.selected_raw_row_number AND r.file_name=${q(TOP)}`);
  await c.run('BEGIN');
  try {
    await createContinuityState(c, {
      generation:'fixture-generation', database_sha256:'fixture-db', source_manifest_sha256:'fixture-sources',
      timeline_sha256:'fixture-timeline',
    }, `SELECT ${MAP_COLUMNS} FROM continuity_plan WHERE legacy_key<>proposed_key`);
    await installLifecycleViews(c);
    await installPostingLifecycle(c);
    await c.run('COMMIT');
  } catch (error) {
    await c.run('ROLLBACK');
    throw error;
  }
  await c.run('DROP TABLE continuity_plan');
}

async function events(c) {
  const rows = [];
  for await (const event of lifecycleEvents(c, { stream:'shortlist', subject:firstUrl })) {
    rows.push([event.snapshot_id,event.event_type,event.fields]);
  }
  return rows;
}

async function assertKeys(c, effective, source) {
  const saved = await query(c, 'SELECT snapshot_id,subject_key FROM history_presence WHERE stream=\'shortlist\' ORDER BY snapshot_id,subject_key');
  assert.deepEqual(saved.map(r => [r.snapshot_id,r.subject_key]), effective);
  const rows = await query(c, 'SELECT snapshot_id,canonical_url_key FROM posting_observations ORDER BY snapshot_id,canonical_url_key');
  assert.deepEqual(rows.map(r => [r.snapshot_id,r.canonical_url_key]), source);
  const counts = new Map();
  for (const [,key] of effective) counts.set(key, (counts.get(key) || 0) + 1);
  const postingLife = await query(c, 'SELECT canonical_url_key,snapshots_seen FROM posting_lifecycle ORDER BY canonical_url_key');
  assert.deepEqual(postingLife.map(r => [r.canonical_url_key,Number(r.snapshots_seen)]), [...counts].sort());
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'history-continuity-import-'));
  let p;
  try {
    const first = posting(firstUrl, '101', { CanonicalURLKey:firstLegacy });
    const changed = posting(newUrl, '101', { Description:'New responsibilities' });
    const native = posting(nativeUrl, '101', { Description:changed.Description });
    const unresolved = posting(unresolvedUrl, '');
    const reservedKey = posting(secondUrl, '');
    const write = (id, rows) => fixture(root, id, rows, rows.map(r => ({ ...exported, 'Apply Link':r.URL })));
    await write(ids[0], [first,second]);
    p = await createBoundedRunner();
    assert.equal((await p.importPackage(root,ids[0])).imported,true);
    await p.prepareQueries();
    let c = await p.openQueries();
    const sourceBefore = [[ids[0],firstLegacy],[ids[0],secondUrl]];
    await assertKeys(c,sourceBefore,sourceBefore);
    assert.equal((await query(c,"SELECT 1 FROM information_schema.tables WHERE table_name='history_continuity_receipt'")).length,0);
    await seedContinuity(c,root);
    await p.close();

    await p.prepareQueries(); // A new file worker opens the same database.
    c = await p.openQueries();
    const effectiveBefore = [[ids[0],firstUrl],[ids[0],secondUrl]];
    await assertKeys(c,effectiveBefore,sourceBefore);
    const firstEvent = [[ids[0],'first_observed',undefined]];
    assert.deepEqual(await events(c),firstEvent);
    const originalRows = await query(c,'SELECT * FROM history_v2_observations ORDER BY snapshot_id,canonical_url_key');
    await p.close();

    await write(ids[1],[changed,second]);
    assert.equal((await p.importPackage(root,ids[1])).imported,true);
    c = await p.openQueries(); // No prepare step is needed to see the new decisions.
    const effectiveChanged = [...effectiveBefore,[ids[1],firstUrl],[ids[1],secondUrl]];
    const sourceChanged = [...sourceBefore,[ids[1],newUrl],[ids[1],secondUrl]];
    await assertKeys(c,effectiveChanged,sourceChanged);
    const changedEvents = [...firstEvent,[ids[1],'content_changed',['Description']]];
    assert.deepEqual(await events(c),changedEvents);
    const mappingBefore = await query(c,'SELECT * FROM history_continuity_map ORDER BY snapshot_id,source_row');
    assert.deepEqual(mappingBefore.map(r => [r.snapshot_id,r.legacy_key,r.proposed_key,r.basis]), [
      [ids[0],firstLegacy,firstUrl,'manifest'],[ids[1],newUrl,firstUrl,'import'],[ids[1],secondUrl,secondUrl,'import'],
    ]);
    await p.close();

    assert.equal((await p.importPackage(root,ids[1])).imported,false);
    await p.prepareQueries();
    c = await p.openQueries();
    await assertKeys(c,effectiveChanged,sourceChanged);
    assert.deepEqual(await events(c),changedEvents);
    assert.deepEqual(await query(c,'SELECT * FROM history_continuity_map ORDER BY snapshot_id,source_row'),mappingBefore);
    await p.close();

    await write(ids[2],[native,unresolved,reservedKey]);
    const next = await p.importPackage(root,ids[2]);
    assert.equal(next.imported,true);
    assert.ok(next.warnings.some(w => w.includes('2 unresolved continuity rows')));
    await p.prepareQueries();
    c = await p.openQueries();
    const effectiveNext = [...effectiveChanged,[ids[2],unresolvedUrl],[ids[2],firstUrl]];
    const sourceNext = [...sourceChanged,[ids[2],unresolvedUrl],[ids[2],nativeUrl],[ids[2],secondUrl]];
    await assertKeys(c,effectiveNext,sourceNext);
    assert.deepEqual(await events(c),changedEvents);
    assert.deepEqual(await query(c,`SELECT * FROM history_v2_observations WHERE snapshot_id=${q(ids[0])} ORDER BY snapshot_id,canonical_url_key`),originalRows);
    assert.deepEqual((await query(c,'SELECT legacy_key,reason FROM history_continuity_unresolved ORDER BY legacy_key')).map(r => [r.legacy_key,r.reason]),
      [[unresolvedUrl,'identity_not_verified'],[secondUrl,'identity_not_verified']]);
    const retained = await query(c,`SELECT canonical_url_key,included_in_good_jobs FROM history_effective_observations
      WHERE snapshot_id=${q(ids[2])} ORDER BY canonical_url_key`);
    assert.ok(retained.every(r => r.included_in_good_jobs));
    assert.deepEqual(retained.map(r => r.canonical_url_key),[unresolvedUrl,firstUrl,secondUrl]);
    await p.close();

    const repeat = await p.importPackage(root,ids[2]);
    assert.equal(repeat.imported,false);
    assert.deepEqual(repeat.warnings,next.warnings);
    const audited = (await inspect(p.database,root)).result;
    assert.deepEqual(audited.continuity,{ version:1, base_generation:'fixture-generation', timeline_sha256:'fixture-timeline', mapped:4, unresolved:2 });
    assert.ok(audited.warnings.some(w => w.includes('2 unresolved continuity rows')));
    const acceptedHash = await fileHash(p.database);
    const noOp = await runHistory('update',{ root, database:p.database });
    assert.equal(noOp.imported,0);
    assert.deepEqual(noOp.continuity,audited.continuity);
    await assert.rejects(runHistory('build',{ root, database:p.database }),/would discard accepted history continuity state/);
    assert.equal(await fileHash(p.database),acceptedHash);

    const contradicted = posting('https://jobs.example.test/wrong?gh_jid=303','202');
    await write(ids[3],[changed,native,contradicted]);
    const { token } = JSON.parse(await fs.readFile(path.join(p.directory,'owner.json'),'utf8'));
    const writer = await createBoundedPrototype({ ownedDirectory:p.directory, ownerToken:token });
    try {
      await assert.rejects(writer.importPackage(root,ids[3],{
        beforeCommit() { throw new Error('Fixture failure after continuity decisions'); },
      }),/Fixture failure after continuity decisions/);
      for (const table of ['history_v2_snapshots','history_continuity_snapshots','history_continuity_map','history_continuity_unresolved']) {
        assert.deepEqual(await query(writer.connection,`SELECT * FROM ${table} WHERE snapshot_id=${q(ids[3])}`),[]);
      }
      await assertKeys(writer.connection,effectiveNext,sourceNext);
    } finally { await writer.close(); }
    const collision = await p.importPackage(root,ids[3]);
    assert.ok(collision.warnings.some(w => w.includes('2 unresolved continuity rows (multiple_observations_for_identity)')));
    assert.ok(collision.warnings.some(w => w.includes('1 unresolved continuity rows (url_does_not_corroborate_identity)')));
    await p.prepareQueries();
    c = await p.openQueries();
    const legacyRows = [newUrl,nativeUrl,contradicted.URL].sort().map(url => [ids[3],url]);
    await assertKeys(c,[...effectiveNext,...legacyRows],[...sourceNext,...legacyRows]);
    assert.deepEqual((await events(c)).filter(event => event[1]==='content_changed'),[changedEvents[1]]);
    await c.run('UPDATE history_continuity_receipt SET version=99');
    await p.close();
    await write(ids[4],[native]);
    const before = await fileHash(p.database);
    await assert.rejects(p.importPackage(root,ids[4]),/Unsupported history continuity version/);
    await assert.rejects(p.prepareQueries(),/Unsupported history continuity version/);
    assert.equal(await fileHash(p.database),before);
    console.log('PASS: legacy history, restart, changed URLs, real version change, no-op imports, unresolved rows, collision and URL evidence checks, audit warnings, transaction rollback, rebuild guard, and version guard');
  } finally {
    await p?.dispose();
    await fs.rm(root,{recursive:true,force:true});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
