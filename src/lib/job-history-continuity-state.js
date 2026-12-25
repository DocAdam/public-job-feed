const { query } = require('./jobs-history');
const { TOP, GOOD } = require('./job-history-storage');
const { getCanonicalURLKey } = require('./job-dedupe');

const VERSION = 1;
const TABLES = ['receipt', 'identities', 'map', 'unresolved', 'snapshots'];
const q = value => value == null ? 'NULL' : "'" + String(value).replaceAll("'", "''") + "'";
const identity = (board, id) => JSON.stringify([board, id]);

async function installProjection(c) {
  // Retain unresolved rows in the effective observations. A reserved key
  // must not let an unresolved row count as presence for an accepted identity.
  await c.run(`
    CREATE VIEW history_effective_observations AS
      WITH keys AS (
        SELECT o.*, o.canonical_url_key legacy_canonical_url_key, m.proposed_key, v.projection, v.content_hash
        FROM history_v2_observations o JOIN history_v2_content_versions v USING(content_id)
        LEFT JOIN history_continuity_map m ON m.snapshot_id=o.snapshot_id AND m.source_row=o.selected_raw_row_number
      ), identities AS (
        SELECT *, coalesce(proposed_key,canonical_url_key) effective_key,
          CASE WHEN proposed_key IS NULL THEN posting_id
            ELSE sha256(to_json(list_value('saved-canonical-1',proposed_key))) END effective_posting
        FROM keys
      )
      SELECT * EXCLUDE(proposed_key,projection,content_hash,effective_key,effective_posting)
      REPLACE (effective_key AS canonical_url_key, effective_posting AS posting_id,
        CASE WHEN proposed_key IS NULL THEN content_id
          ELSE sha256(to_json(list_value(effective_posting,projection,content_hash))) END AS content_id)
      FROM identities;
    CREATE VIEW history_effective_content_versions AS
      SELECT content_id,posting_id,projection,content_hash,encoding FROM history_v2_content_versions
      UNION
      SELECT e.content_id,e.posting_id,v.projection,v.content_hash,v.encoding
      FROM history_effective_observations e JOIN history_continuity_map m ON m.snapshot_id=e.snapshot_id AND m.source_row=e.selected_raw_row_number
      JOIN history_v2_observations o ON o.snapshot_id=m.snapshot_id AND o.canonical_url_key=m.legacy_key
      JOIN history_v2_content_versions v ON v.content_id=o.content_id;
    CREATE VIEW history_effective_good_job_rows AS
      WITH links AS (
        SELECT r.snapshot_id,r.raw_row_number,e.subject_key,
          json_extract_string(r.metadata,'/matched_canonical_url_key') legacy_matched_key
        FROM history_v2_raw_rows r JOIN history_v2_export_rows e USING(snapshot_id,raw_row_number)
        WHERE r.file_name='${GOOD}'
      )
      SELECT l.*,coalesce(m.proposed_key,l.legacy_matched_key) matched_canonical_url_key
      FROM links l LEFT JOIN history_continuity_map m ON m.snapshot_id=l.snapshot_id AND m.legacy_key=l.legacy_matched_key;
    CREATE VIEW history_continuity_lifecycle_observations AS
      SELECT e.* FROM history_effective_observations e
      WHERE NOT EXISTS (
        SELECT 1 FROM history_continuity_unresolved u JOIN history_continuity_identities i ON i.effective_key=u.legacy_key
        WHERE u.snapshot_id=e.snapshot_id AND u.source_row=e.selected_raw_row_number
      );
  `);
}

const MAP_COLUMNS = 'snapshot_id,source_row,legacy_key,proposed_key,ats_board,posting_id,saved_url,accepted_source_raw_hash,accepted_source_sha256';

async function createContinuityState(c, receipt, mapRows) {
  await c.run(`
    CREATE TABLE history_continuity_receipt AS SELECT ${VERSION} AS version,
      ${Object.entries(receipt).map(([key, value]) => q(value) + ' AS ' + key).join(',')};
    CREATE TABLE history_continuity_identities (
      ats_board VARCHAR NOT NULL, posting_id VARCHAR NOT NULL, effective_key VARCHAR NOT NULL UNIQUE,
      PRIMARY KEY(ats_board,posting_id)
    );
    INSERT INTO history_continuity_identities SELECT DISTINCT ats_board,posting_id,proposed_key FROM continuity_plan;
    CREATE TABLE history_continuity_map (
      snapshot_id VARCHAR, source_row INTEGER, legacy_key VARCHAR NOT NULL, proposed_key VARCHAR NOT NULL,
      ats_board VARCHAR NOT NULL, posting_id VARCHAR NOT NULL, saved_url VARCHAR NOT NULL,
      accepted_source_raw_hash VARCHAR NOT NULL, accepted_source_sha256 VARCHAR NOT NULL,
      basis VARCHAR NOT NULL CHECK(basis IN ('manifest','import')),
      PRIMARY KEY(snapshot_id,source_row), UNIQUE(snapshot_id,legacy_key), UNIQUE(snapshot_id,proposed_key),
      CHECK(basis='import' OR legacy_key<>proposed_key)
    );
    INSERT INTO history_continuity_map SELECT *, 'manifest' FROM (${mapRows});
    CREATE TABLE history_continuity_unresolved (
      snapshot_id VARCHAR, source_row INTEGER, legacy_key VARCHAR NOT NULL, ats_board VARCHAR, posting_id VARCHAR,
      saved_url VARCHAR, candidate_key VARCHAR, reason VARCHAR NOT NULL, PRIMARY KEY(snapshot_id,source_row)
    );
    CREATE TABLE history_continuity_snapshots (
      snapshot_id VARCHAR PRIMARY KEY, basis VARCHAR NOT NULL CHECK(basis IN ('manifest','import'))
    );
    INSERT INTO history_continuity_snapshots SELECT snapshot_id,'manifest' FROM history_v2_snapshots;
  `);
  await installProjection(c);
}

async function continuityMode(c) {
  const objects = await query(c, `SELECT table_name,table_type FROM information_schema.tables
    WHERE table_catalog=current_database() AND table_schema='main'
      AND starts_with(table_name,'history_continuity_')`);
  if (!objects.length) return null;
  if (!TABLES.every(name => objects.some(o => o.table_name === 'history_continuity_' + name && o.table_type === 'BASE TABLE'))) {
    throw new Error('Incomplete continuity state. Restage from the approved manifest.');
  }
  const saved = await query(c, 'SELECT * FROM history_continuity_receipt');
  if (saved.length !== 1 || saved[0].version !== VERSION) throw new Error('Unsupported history continuity version');
  return saved[0];
}

async function checkCoverage(c) {
  const missing = await query(c, `SELECT 1 FROM history_v2_snapshots s FULL JOIN history_continuity_snapshots m USING(snapshot_id)
    WHERE s.snapshot_id IS NULL OR m.snapshot_id IS NULL LIMIT 1`);
  if (missing.length) throw new Error('History continuity snapshot inventory differs from source history');
}

function urlEvidence(url, board) {
  let parsed;
  try { parsed = new URL(url); } catch { return { ids: [], verified: false }; }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return { ids: [], verified: false };
  const ids = new Set(parsed.searchParams.getAll('gh_jid'));
  const native = ['boards.greenhouse.io', 'job-boards.greenhouse.io', 'boards.eu.greenhouse.io',
    'job-boards.eu.greenhouse.io'].includes(parsed.hostname);
  if (native) {
    const match = /^\/([^/]+)\/jobs\/(\d+)\/?$/.exec(parsed.pathname);
    if (!match) return { ids: [...ids], verified: false };
    ids.add(match[2]);
    if (board !== 'greenhouse|' + match[1].toLowerCase()) return { ids: [...ids], verified: false };
  }
  return { ids: [...ids], verified: ids.size === 1 && /^\d+$/.test([...ids][0]) };
}

async function extendContinuity(c, snapshotId, sourceHash) {
  const registry = await query(c, 'SELECT * FROM history_continuity_identities');
  const targets = new Map(registry.map(r => [identity(r.ats_board, r.posting_id), r.effective_key]));
  const owners = new Map(registry.map(r => [r.effective_key, identity(r.ats_board, r.posting_id)]));
  const knownIds = new Set(registry.map(r => r.posting_id));
  const snapshot = q(snapshotId);
  const aliases = new Set((await query(c, `SELECT DISTINCT m.legacy_key FROM history_continuity_map m
    SEMI JOIN history_v2_observations o ON o.canonical_url_key=m.legacy_key AND o.snapshot_id=${snapshot}`)).map(r => r.legacy_key));
  await c.run(`CREATE TEMP TABLE continuity_import_plan (
    source_row INTEGER PRIMARY KEY, legacy_key VARCHAR, ats_board VARCHAR, posting_id VARCHAR, saved_url VARCHAR,
    raw_hash VARCHAR, proposed_key VARCHAR, reason VARCHAR
  )`);
  try {
    let after = 0;
    for (;;) {
      const rows = await query(c, `SELECT o.selected_raw_row_number source_row, o.canonical_url_key legacy_key,
        o.canonical_group_row_count group_size, r.raw_hash,
        nullif(lower(trim(json_extract_string(r.field_values,'/ATS'))),'') ats,
        nullif(lower(trim(json_extract_string(r.field_values,'/CatalogSlug'))),'') slug,
        nullif(trim(json_extract_string(r.field_values,'/RawJobId')),'') posting_id,
        json_extract_string(r.field_values,'/URL') saved_url
        FROM history_v2_observations o JOIN history_decoded_raw r ON r.snapshot_id=o.snapshot_id
          AND r.raw_row_number=o.selected_raw_row_number AND r.file_name=${q(TOP)}
        WHERE o.snapshot_id=${snapshot} AND o.selected_raw_row_number>${after}
        ORDER BY o.selected_raw_row_number LIMIT 256`);
      if (!rows.length) break;
      const plan = [];
      for (const row of rows) {
        const { ats, slug, posting_id: id, saved_url: url, legacy_key: key } = row;
        const board = ats && slug ? ats + '|' + slug : null;
        const pair = identity(board, id);
        const target = targets.get(pair);
        const evidence = urlEvidence(url, board);
        const urlKey = getCanonicalURLKey(url);
        const possible = target || aliases.has(key) || owners.has(key) || owners.has(urlKey) ||
          evidence.ids.some(urlId => targets.has(identity(board, urlId))) ||
          ((!ats || (ats === 'greenhouse' && !slug)) && [id, ...evidence.ids].some(value => knownIds.has(value)));
        if (!possible) continue;
        let reason = null;
        if (row.group_size !== 1) reason = 'duplicate_source_key';
        else if (!target) reason = 'identity_not_verified';
        else if (!evidence.verified || evidence.ids[0] !== id ||
          ![urlKey, urlKey.split('?')[0]].includes(key)) reason = 'url_does_not_corroborate_identity';
        else if (owners.has(key) && owners.get(key) !== pair) reason = 'source_key_owned_by_another_identity';
        plan.push([row.source_row, key, board, id, url, row.raw_hash, target || null, reason]);
      }
      if (plan.length) await c.run('INSERT INTO continuity_import_plan VALUES ' + plan.map(row => '(' + row.map(q).join(',') + ')').join(','));
      after = rows.at(-1).source_row;
    }
    // Keep every row in the source tables. A target can only represent one row in this snapshot.
    await c.run(`
      UPDATE continuity_import_plan SET reason='multiple_observations_for_identity'
      WHERE reason IS NULL AND proposed_key IN (
        SELECT proposed_key FROM continuity_import_plan GROUP BY proposed_key HAVING count(*)>1
      );
      UPDATE continuity_import_plan p SET reason='target_key_already_present'
      WHERE p.reason IS NULL AND EXISTS (
        SELECT 1 FROM history_v2_observations o WHERE o.snapshot_id=${snapshot}
          AND o.canonical_url_key=p.proposed_key AND o.selected_raw_row_number<>p.source_row
      );
      INSERT INTO history_continuity_map
        SELECT ${snapshot},source_row,legacy_key,proposed_key,ats_board,posting_id,saved_url,raw_hash,${q(sourceHash)},'import'
        FROM continuity_import_plan WHERE reason IS NULL;
      INSERT INTO history_continuity_unresolved
        SELECT ${snapshot},source_row,legacy_key,ats_board,posting_id,saved_url,proposed_key,reason
        FROM continuity_import_plan WHERE reason IS NOT NULL;
      INSERT INTO history_continuity_snapshots VALUES (${snapshot},'import');
    `);
    return continuityWarnings(c, snapshotId);
  } finally { await c.run('DROP TABLE continuity_import_plan'); }
}

async function continuityWarnings(c, snapshotId) {
  const where = snapshotId ? `WHERE snapshot_id=${q(snapshotId)}` : '';
  const rows = await query(c, `SELECT snapshot_id, reason, count(*) n FROM history_continuity_unresolved
    ${where} GROUP BY snapshot_id,reason ORDER BY snapshot_id,reason`);
  return rows.map(r => `${r.snapshot_id}: ${r.n} unresolved continuity rows (${r.reason}). See history_continuity_unresolved.`);
}

async function auditContinuity(c) {
  const mode = await continuityMode(c);
  if (!mode) return null;
  await checkCoverage(c);
  const checks = [
    ['mapping evidence', `SELECT 1 FROM history_continuity_map m
      LEFT JOIN history_continuity_identities i USING(ats_board,posting_id)
      LEFT JOIN history_continuity_snapshots s USING(snapshot_id)
      LEFT JOIN history_v2_observations o ON o.snapshot_id=m.snapshot_id AND o.selected_raw_row_number=m.source_row
      LEFT JOIN history_v2_raw_rows r ON r.snapshot_id=m.snapshot_id AND r.raw_row_number=m.source_row AND r.file_name=${q(TOP)}
      LEFT JOIN snapshot_files f ON f.snapshot_id=m.snapshot_id AND f.file_name=${q(TOP)}
      WHERE m.proposed_key IS DISTINCT FROM i.effective_key OR m.basis IS DISTINCT FROM s.basis
        OR m.legacy_key IS DISTINCT FROM o.canonical_url_key OR m.accepted_source_raw_hash IS DISTINCT FROM r.raw_hash
        OR m.accepted_source_sha256 IS DISTINCT FROM f.sha256`],
    ['unresolved evidence', `SELECT 1 FROM history_continuity_unresolved u
      LEFT JOIN history_continuity_map m USING(snapshot_id,source_row)
      LEFT JOIN history_continuity_snapshots s USING(snapshot_id)
      LEFT JOIN history_v2_observations o ON o.snapshot_id=u.snapshot_id AND o.selected_raw_row_number=u.source_row
      WHERE m.source_row IS NOT NULL OR s.basis IS DISTINCT FROM 'import' OR u.legacy_key IS DISTINCT FROM o.canonical_url_key`],
    ['unique effective keys', 'SELECT 1 FROM history_effective_observations GROUP BY snapshot_id,canonical_url_key HAVING count(*)>1'],
    ['effective lifecycle binding', `(SELECT snapshot_id,subject_key,raw_row_number,content_id FROM history_presence WHERE stream='shortlist')
      EXCEPT ALL (SELECT snapshot_id,canonical_url_key,selected_raw_row_number,content_id FROM history_continuity_lifecycle_observations)`],
    ['complete lifecycle binding', `(SELECT snapshot_id,canonical_url_key,selected_raw_row_number,content_id FROM history_continuity_lifecycle_observations)
      EXCEPT ALL (SELECT snapshot_id,subject_key,raw_row_number,content_id FROM history_presence WHERE stream='shortlist')`],
    ['effective content binding', `SELECT 1 FROM history_continuity_lifecycle_observations o
      WHERE NOT EXISTS (SELECT 1 FROM history_lifecycle_content_versions v WHERE v.content_id=o.content_id)`],
    ['posting lifecycle binding', `WITH expected AS (
      SELECT canonical_url_key,count(*) snapshots_seen,
        strptime(min(snapshot_id),'%Y%m%d-%H%M') first_seen,strptime(max(snapshot_id),'%Y%m%d-%H%M') last_seen
      FROM history_continuity_lifecycle_observations GROUP BY canonical_url_key
    ) SELECT 1 FROM expected e FULL JOIN posting_lifecycle l USING(canonical_url_key)
      WHERE e.snapshots_seen IS DISTINCT FROM l.snapshots_seen OR e.first_seen IS DISTINCT FROM l.first_seen
      OR e.last_seen IS DISTINCT FROM l.last_seen`],
  ];
  for (const [label, sql] of checks) {
    if ((await query(c, `SELECT 1 FROM (${sql}) LIMIT 1`)).length) throw new Error('History continuity audit failed: ' + label);
  }
  const counts = (await query(c, `SELECT (SELECT count(*) FROM history_continuity_map) mapped,
    (SELECT count(*) FROM history_continuity_unresolved) unresolved`))[0];
  return { version:mode.version, base_generation:mode.generation, timeline_sha256:mode.timeline_sha256,
    mapped:Number(counts.mapped), unresolved:Number(counts.unresolved) };
}

module.exports = { MAP_COLUMNS, createContinuityState, continuityMode, checkCoverage, extendContinuity, continuityWarnings, auditContinuity };
