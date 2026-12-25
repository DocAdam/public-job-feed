const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DuckDBInstance } = require('@duckdb/node-api');
const { regular, exists, noWal, withLease, assertLease } = require('./job-history-access');
const { copyChecked, closed } = require('./job-history-migration');
const { syncDirectory } = require('./batch-maintenance');
const { fileHash, q } = require('./job-history-bounded-storage');
const { getCanonicalURLKey } = require('./job-dedupe');
const { query } = require('./jobs-history');
const { createContinuityState, auditContinuity, MAP_COLUMNS } = require('./job-history-continuity-state');
const { installLifecycleViews } = require('./job-history-lifecycle');
const { installPostingLifecycle } = require('./job-history-sql-compatibility');
const TOP = '03_top_matches_full.csv';
const GOOD = '01_good_documentation_jobs.csv';
const digest = value => createHash('sha256').update(value).digest('hex');

function check(ok, message) {
  if (!ok) throw new Error(message);
}

async function qualificationPaths(workspace, outputName, manifestName) {
  check(/^\/private\/tmp\/public-job-feed-continuity-qualification\.[A-Za-z0-9]+$/.test(workspace),
    'Only an isolated continuity qualification workspace is supported');
  check(await fs.realpath(workspace) === workspace, 'Unsafe qualification workspace');
  check(/^[a-z][a-z0-9-]*\.duckdb$/.test(outputName), 'Invalid staged file name');
  check(/^[a-z][a-z0-9-]*\.json$/.test(manifestName), 'Invalid manifest file name');
  const stage = path.join(workspace, 'output');
  const temporary = path.join(workspace, 'tmp');
  check(await fs.realpath(stage) === stage, 'Unsafe staging directory');
  check(await fs.realpath(temporary) === temporary, 'Unsafe temporary directory');
  return {
    accepted: path.join(workspace, 'inputs/accepted.duckdb'),
    operation: path.join(workspace, 'inputs/accepted-operation.json'),
    validation: path.join(workspace, 'inputs/accepted-validation.json'),
    manifest: path.join(workspace, 'inputs', manifestName),
    packages: path.join(workspace, 'inputs/packages'),
    temporary, stage, output: path.join(stage, outputName),
  };
}

async function verifiedInputs(paths, approval) {
  await closed(paths.accepted);
  for (const file of [paths.operation, paths.validation, paths.manifest]) await regular(file);
  const operationBytes = await fs.readFile(paths.operation);
  const operation = JSON.parse(operationBytes);
  check(operation.state === 'accepted' && operation.id === approval.generation, 'Accepted generation changed');
  check(digest(operationBytes) === approval.operationHash, 'Accepted operation checksum changed');
  check(digest(JSON.stringify(operation.sources)) === approval.sourceManifestHash, 'Accepted source manifest checksum changed');
  check(operation.newHash === approval.databaseHash && await fileHash(paths.accepted) === approval.databaseHash, 'Accepted database checksum changed');
  const validationBytes = await fs.readFile(paths.validation);
  const validation = JSON.parse(validationBytes);
  check(digest(validationBytes) === approval.validationHash && validation.status === 'passed' &&
    validation.generation === operation.id && validation.database_sha256 === operation.newHash &&
    validation.source_manifest_hash === approval.sourceManifestHash, 'Accepted audit record changed');
  const manifestBytes = await fs.readFile(paths.manifest);
  check(digest(manifestBytes) === approval.timelineHash, 'Continuity manifest checksum changed');
  const snapshots = operation.sources.ids;
  check(snapshots.length === approval.snapshots && new Set(snapshots).size === approval.snapshots &&
    snapshots.every(id => /^\d{8}-\d{4}$/.test(id)), 'Accepted snapshot inventory changed');
  for (const id of snapshots) for (const name of [TOP, GOOD]) {
    const relative = id + '/' + name;
    const file = await regular(path.join(paths.packages, relative));
    check(await fileHash(file) === operation.sources.files[relative], 'Accepted CSV checksum changed: ' + relative);
  }
  const rows = JSON.parse(manifestBytes);
  const locations = new Set(), targets = new Map(), owners = new Map();
  for (const row of rows) {
    const relative = row.snapshot_id + '/' + TOP;
    const location = JSON.stringify([row.snapshot_id, row.source_row]);
    const identity = JSON.stringify([row.ats_board, row.posting_id]);
    const ids = new Set(new URL(row.saved_url).searchParams.getAll('gh_jid'));
    check(snapshots.includes(row.snapshot_id) && Number.isSafeInteger(row.source_row) && row.source_row > 0 &&
      !locations.has(location) && row.source_file === 'data/jobs/gsheet-package/' + relative &&
      operation.sources.files[relative] === row.accepted_source_sha256 && row.accepted_observation_verified === true &&
      row.decision === 'verified_full_timeline' && row.ats_board.startsWith('greenhouse|') &&
      ids.size === 1 && ids.has(row.posting_id) && getCanonicalURLKey(row.saved_url) === row.proposed_key &&
      [row.proposed_key, row.proposed_key.split('?')[0]].includes(row.legacy_key),
    'Invalid continuity evidence: ' + location);
    check((targets.get(identity) ?? row.proposed_key) === row.proposed_key &&
      (owners.get(row.proposed_key) ?? identity) === identity, 'Ambiguous posting identity: ' + location);
    locations.add(location);
    targets.set(identity, row.proposed_key);
    owners.set(row.proposed_key, identity);
  }
  check(rows.length === approval.timelineRows && owners.size === approval.identities &&
    rows.filter(row => row.legacy_key !== row.proposed_key).length === approval.changes, 'Continuity plan count differs');
  return { snapshots, validation };
}

async function withDatabase(file, paths, readOnly, action) {
  const db = await DuckDBInstance.create(file, {
    access_mode: readOnly ? 'READ_ONLY' : 'READ_WRITE',
    threads: '4', memory_limit: '1GB', temp_directory: paths.temporary,
  });
  const connection = await db.connect();
  try { return await action(connection); }
  finally { connection.closeSync(); db.closeSync(); }
}

const mapRows = 'SELECT snapshot_id,source_row,legacy_key,proposed_key,ats_board,posting_id,saved_url,' +
  'accepted_source_raw_hash,accepted_source_sha256 FROM continuity_plan WHERE legacy_key<>proposed_key';
const receipt = approval => ({
  generation:approval.generation, database_sha256:approval.databaseHash,
  source_manifest_sha256:approval.sourceManifestHash, timeline_sha256:approval.timelineHash,
});

async function count(c, sql) {
  return Number((await query(c, 'SELECT count(*) n FROM (' + sql + ')'))[0].n);
}

async function sameRows(c, left, right, message) {
  check(await count(c, '('+left+') EXCEPT ALL ('+right+')') === 0 &&
    await count(c, '('+right+') EXCEPT ALL ('+left+')') === 0, message);
}

async function preparePlan(c, paths, inputs, approval) {
  check((await query(c, 'SELECT version FROM history_v2_layout'))[0]?.version === 3, 'Unsupported history layout');
  check(JSON.stringify((await query(c, 'SELECT snapshot_id FROM history_v2_snapshots ORDER BY snapshot_id')).map(row => row.snapshot_id)) ===
    JSON.stringify([...inputs.snapshots].sort()), 'Database snapshot inventory differs from accepted inputs');
  check(await fileHash(paths.manifest) === approval.timelineHash, 'Continuity manifest checksum changed');
  const columns = {
    snapshot_id:'VARCHAR', source_row:'INTEGER', legacy_key:'VARCHAR', proposed_key:'VARCHAR',
    ats_board:'VARCHAR', posting_id:'VARCHAR', saved_url:'VARCHAR', accepted_source_raw_hash:'VARCHAR',
    accepted_source_sha256:'VARCHAR', included_in_good_jobs:'BOOLEAN', content_hash:'VARCHAR',
  };
  await c.run('CREATE TEMP TABLE continuity_plan AS SELECT * FROM read_json(' + q(paths.manifest) +
    ", format='array', columns={" + Object.entries(columns).map(([name,type]) => q(name) + ':' + q(type)).join(',') + '})');
  check(await fileHash(paths.manifest) === approval.timelineHash, 'Continuity manifest checksum changed');
  const mismatches = await count(c, `
    SELECT p.snapshot_id
    FROM continuity_plan p
    LEFT JOIN history_v2_observations o ON o.snapshot_id=p.snapshot_id AND o.selected_raw_row_number=p.source_row
    LEFT JOIN history_decoded_raw r ON r.snapshot_id=p.snapshot_id AND r.file_name='${TOP}' AND r.raw_row_number=p.source_row
    LEFT JOIN history_v2_content_versions v ON v.content_id=o.content_id
    WHERE o.canonical_url_key IS DISTINCT FROM p.legacy_key
      OR o.included_in_good_jobs IS DISTINCT FROM p.included_in_good_jobs
      OR v.content_hash IS DISTINCT FROM p.content_hash
      OR r.raw_hash IS DISTINCT FROM p.accepted_source_raw_hash
      OR (lower(json_extract_string(r.field_values,'/ATS')) || '|' ||
          lower(json_extract_string(r.field_values,'/CatalogSlug'))) IS DISTINCT FROM p.ats_board
      OR json_extract_string(r.field_values,'/RawJobId') IS DISTINCT FROM p.posting_id
      OR json_extract_string(r.field_values,'/URL') IS DISTINCT FROM p.saved_url`);
  check(mismatches === 0, 'Manifest does not match the selected accepted source rows');
}

async function auditProjection(c, approval, inputs) {
  const state = await auditContinuity(c);
  check(state && state.unresolved === 0, 'Staged continuity state differs from the manifest');
  await sameRows(c, `SELECT ${MAP_COLUMNS} FROM history_continuity_map WHERE basis='manifest'`, mapRows,
    'Stored continuity mapping differs from the manifest');
  check(state.mapped === approval.changes, 'Staged continuity mapping count differs');
  await sameRows(c, 'SELECT ats_board,posting_id,effective_key FROM history_continuity_identities',
    'SELECT DISTINCT ats_board,posting_id,proposed_key FROM continuity_plan',
    'Stored continuity identities differ from the manifest');
  const saved = await query(c,'SELECT * FROM history_continuity_receipt');
  check(saved.length === 1 && Object.entries(receipt(approval)).every(([key,value]) => saved[0][key] === value),
    'Staged generation or checksum does not match its receipt');
  const shape = 'SELECT snapshot_id,selected_raw_row_number,canonical_group_row_count,included_in_good_jobs FROM ';
  await sameRows(c, shape+'history_v2_observations', shape+'history_effective_observations',
    'Effective observations changed source rows, duplicates, or Good Jobs membership');
  check(await count(c,'SELECT snapshot_id,canonical_url_key FROM history_effective_observations GROUP BY ALL HAVING count(*)>1') === 0,
    'Duplicate effective observation key');
  await sameRows(c, `
    SELECT o.snapshot_id,o.selected_raw_row_number,coalesce(m.proposed_key,o.canonical_url_key) canonical_url_key
    FROM history_v2_observations o LEFT JOIN history_continuity_map m ON m.snapshot_id=o.snapshot_id AND m.source_row=o.selected_raw_row_number
  `, 'SELECT snapshot_id,selected_raw_row_number,canonical_url_key FROM history_effective_observations',
  'Effective key differs outside the approved mapping');
  await sameRows(c, 'SELECT snapshot_id,subject_key,raw_row_number,content_id FROM history_presence WHERE stream=\'shortlist\'',
    'SELECT snapshot_id,canonical_url_key,selected_raw_row_number,content_id FROM history_effective_observations',
    'Shortlist lifecycle is not bound to the effective observations');
  check(await count(c, `
    SELECT e.snapshot_id FROM history_effective_observations e
    JOIN history_v2_observations o ON o.snapshot_id=e.snapshot_id AND o.canonical_url_key=e.legacy_canonical_url_key
    JOIN history_v2_content_versions b ON b.content_id=o.content_id
    LEFT JOIN history_effective_content_versions a ON a.content_id=e.content_id
    LEFT JOIN history_lifecycle_content_versions l ON l.content_id=e.content_id
    WHERE a.posting_id IS DISTINCT FROM e.posting_id OR a.projection IS DISTINCT FROM b.projection OR a.content_hash IS DISTINCT FROM b.content_hash
      OR l.encoding IS DISTINCT FROM b.encoding
  `) === 0, 'Effective posting or version reference differs');
  await sameRows(c, `
    SELECT g.snapshot_id,g.raw_row_number,o.selected_raw_row_number
    FROM raw_good_job_rows g LEFT JOIN history_v2_observations o
    ON o.snapshot_id=g.snapshot_id AND o.canonical_url_key=g.matched_canonical_url_key
  `, `
    SELECT g.snapshot_id,g.raw_row_number,o.selected_raw_row_number
    FROM history_effective_good_job_rows g LEFT JOIN history_effective_observations o
    ON o.snapshot_id=g.snapshot_id AND o.canonical_url_key=g.matched_canonical_url_key
  `, 'Effective Good Jobs links changed their source observations');
  check(await count(c,'SELECT * FROM history_effective_observations') === Number(inputs.validation.observations), 'Effective observation count differs');
}

// Qualification only. There is no live database path or production promotion command.
async function stageContinuity({ workspace, outputName, manifestName = 'full-timeline-manifest.json', approval, onPhase = async () => {} }) {
  const paths = await qualificationPaths(workspace, outputName, manifestName);
  const inputs = await verifiedInputs(paths, approval);
  return withLease(paths.output, async lease => {
    if (await exists(paths.output)) {
      await closed(paths.output);
      const hashBefore = await fileHash(paths.output);
      await withDatabase(paths.output, paths, true, async c => {
        await preparePlan(c, paths, inputs, approval);
        await auditProjection(c, approval, inputs);
      });
      check(await fileHash(paths.output) === hashBefore, 'Idempotent pass changed the candidate file');
      return { path:paths.output, changes:0, sha256:hashBefore };
    }
    const pending = await fs.mkdtemp(path.join(paths.stage, '.pending-'));
    const candidate = path.join(pending, 'candidate.duckdb');
    check(await copyChecked(paths.accepted, candidate) === approval.databaseHash, 'Failed to copy the accepted database');
    await withDatabase(candidate, paths, false, async c => {
      await preparePlan(c, paths, inputs, approval);
      await c.run('BEGIN TRANSACTION');
      try {
        await createContinuityState(c, receipt(approval), mapRows);
        await installLifecycleViews(c);
        await installPostingLifecycle(c);
        await onPhase('before_commit', candidate);
        await auditProjection(c, approval, inputs);
        await c.run('COMMIT');
      } catch (error) {
        await c.run('ROLLBACK');
        throw error;
      }
      await c.run('CHECKPOINT');
    });
    await noWal(candidate);
    await withDatabase(candidate, paths, true, async c => {
      await preparePlan(c, paths, inputs, approval);
      await auditProjection(c, approval, inputs);
    });
    await verifiedInputs(paths, approval);
    await assertLease(lease, paths.output);
    const hash = await fileHash(candidate);
    const handle = await fs.open(candidate, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
    await fs.rename(candidate, paths.output);
    await syncDirectory(paths.stage);
    check(await fileHash(paths.output) === hash, 'Staged file checksum changed');
    return { path:paths.output, changes:approval.changes, sha256:hash };
  });
}

module.exports = { stageContinuity };
