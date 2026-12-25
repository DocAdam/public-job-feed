'use strict';
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  path = require('node:path');
const { archive, restored, recorded } = require('../replay/fixtures');
const { sha, json } = require('../../lib/fixture-trend-contract');
const { parseCsvRecords, rowsToCsv } = require('../../lib/csv');
const { fields, routes } = require('../../lib/daily/policy');
const { stage } = require('../../lib/daily/stage');
const { spreadsheetRows } = require('../../lib/export-validation');
const {
  SIMPLE_PUBLIC_HEADERS,
  SIMPLE_COMPANY_COVERAGE_HEADERS,
  buildSimpleCompanyCoverageRow,
} = require('../../lib/simple-public-export');
const { exception } = require('./edition');
const manager = require('../../lib/daily/corrections');
const { policyFor } = require('../../lib/daily/settings');
const top = '03_top_matches_full.csv',
  { csv, primary, original, cut } = archive('/');
const parse = (p) => parseCsvRecords(fs.readFileSync(p, 'utf8'));
const all = (rows) => rows.flatMap(routes).sort();
const byLink = (rows) => new Map(rows.map((r) => [r[primary], r]));
const watch = ['19066', '5042490101', '5042595101', '9449'];
const changes = [
  ['Axway', 'Location', '', 'US-Remote'],
  ['Axway', 'Work Arrangement', 'Unknown', 'Remote'],
  ['Usap', 'Location', '', 'US-Remote'],
  ['Usap', 'Work Arrangement', 'Unknown', 'Remote'],
];
function checkOriginal(first, expected, result, rules, registry, history) {
  const { rows, audit } = result;
  manager.validateAudit(registry, audit, history);
  const c = audit.corrections,
    logs = manager.report(audit),
    before = first.rows;
  assert.deepEqual(
    [before.length, expected.rows.length, rows.length, logs.reused, logs.unresolved],
    [802, 801, 801, 4, 4],
  );
  assert.deepEqual(c.reviews.map((x) => x.id).sort(), watch);
  const wanted = byLink(expected.rows);
  assert.equal(wanted.size, 801);
  assert.deepEqual(all(rows), all(expected.rows));
  assert.equal(new Set(all(rows)).size, 901);
  const differences = rows.flatMap((row) =>
    first.headers
      .filter((k) => row[k] !== wanted.get(row[primary])[k])
      .map((k) => [row.Company, k, row[k], wanted.get(row[primary])[k]]),
  );
  assert.deepEqual(differences.sort(), changes);
  const alarms = (input) =>
    rules.filter(
      (rule, i) =>
        exception(rule, input, expected.rows, registry.records[i].decision, c.items[i])?.flag ===
        'REUSED_APPROVAL_SECOND_EDITION',
    ).length;
  assert.deepEqual([alarms(before), alarms(rows)], [4, 0]);
  for (const rule of rules) {
    const hits = rows.filter((r) => routes(r).some((u) => rule.urls.includes(u)));
    assert.equal(hits.length, 1);
    assert.deepEqual(all(hits), [...rule.urls].sort());
    assert.deepEqual(fields(hits[0]), rule.output);
  }
  return {
    originalRows: before.length,
    historicalAlerts: 4,
    remainingAlerts: 0,
    decisionRequests: c.items.filter((i) => i.requiresDecision).length,
    reused: logs.reused,
    watch: c.reviews.map((x) => x.id).sort(),
    changes: differences,
  };
}
function altered(rules, registry, observations, run) {
  let tested = 0;
  for (const [i, rec] of registry.records.entries())
    for (const route of rec.routes) {
      const changed = structuredClone(observations);
      changed.get(route.URL).facts = sha('altered archived employer evidence');
      const bad = run(changed).audit.corrections.items;
      assert.equal(bad[i].requiresDecision, true);
      assert(bad[i].reasons.includes('employer-evidence'));
      assert.deepEqual(
        bad.map((x) => x.action),
        rules.map((_, k) => (k === i ? 'HOLD' : 'REUSE')),
      );
      tested++;
    }
  assert.equal(tested, 5);
  return tested;
}
async function prepare(dir, raw, time) {
  fs.mkdirSync(dir, { recursive: true });
  const manifest = await require('../build-gsheet-package').buildSimpleTopFiles(
    dir,
    time,
    { exists: true, rows: parseCsvRecords(raw.toString()).rows },
    { includeStartHere: true, simpleFileName: csv },
  );
  fs.writeFileSync(dir + '/gsheet-package-manifest.json', JSON.stringify(manifest), { flag: 'wx' });
  fs.writeFileSync(
    dir + '/preview-report.json',
    JSON.stringify({ derivedPreview: true, simulation: true, authority: false }),
    { flag: 'wx' },
  );
  return parse(dir + '/' + csv);
}
async function snapshot(c, dir, headers, rows, raw, time, checks) {
  const coverage = '02_company_coverage.csv';
  if (c.source) {
    await prepare(dir, raw, time);
    fs.copyFileSync(
      c.home + '/GitHub/public-job-feed/data/jobs/gsheet-package/' + c.source + '/' + coverage,
      dir + '/' + coverage,
      fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE,
    );
  } else {
    const company = buildSimpleCompanyCoverageRow({
      Company: 'Example',
      ATS: 'lever',
      JobsFound: checks.length,
      GoodMatchesFound: rows.length,
      LastChecked: time,
      LastFetchStatus: 'success',
      CoverageStatus: 'Synthetic',
    });
    fs.writeFileSync(dir + '/' + coverage, rowsToCsv(SIMPLE_COMPANY_COVERAGE_HEADERS, [company]), {
      flag: 'wx',
    });
  }
  assert.deepEqual(headers, SIMPLE_PUBLIC_HEADERS);
  assert(rows.length > 0);
  fs.mkdirSync(dir, { recursive: true });
  const checked = spreadsheetRows(headers, rows, csv, { encoded: true });
  const bytes = rowsToCsv(headers, checked);
  const applied = await require('../check-gsheet-url-health').applyPrune(
    dir + '/' + csv,
    headers,
    checks,
    { backupCsv: c.tmp + '/before.csv' },
    { applySafe: true, selection: { rows } },
  );
  assert.equal(applied.keptRows, rows.length);
  assert(applied.updatedStartHere && applied.updatedEmploymentMetadata);
  assert.equal(fs.readFileSync(dir + '/' + csv, 'utf8'), bytes);
  fs.writeFileSync(dir + '/' + top, raw, { flag: 'wx' });
  fs.writeFileSync(dir + '/README_GSHEET_PACKAGE.md', 'Isolated simulation only\nGenerated: ' + time + '\n', {
    flag: 'wx',
  });
  const round = parse(dir + '/' + csv);
  assert.deepEqual(round.rows, rows);
  const urls = all(rows);
  return {
    generatedAt: time,
    records: rows.length,
    links: new Set(urls).size,
    sheet: sha(bytes),
    groups: sha(JSON.stringify(rows.map(routes))),
    top: sha(raw),
  };
}
async function staging(c) {
  const { day, work, index, time, id, home, source, scenario } = c,
    dir = work + '/snapshots/' + id;
  if (!source) {
    const merged = json(day + '/merged/public-job-feed-merged.json');
    const headers = SIMPLE_PUBLIC_HEADERS;
    const raw = rowsToCsv(Object.keys(merged[0]), merged);
    const { rows: sheet } = await prepare(dir, raw, time);
    fs.writeFileSync(day + '/' + top, raw);
    const checks = parseCsvRecords(rowsToCsv(headers, sheet)).rows.map((r) => ({
      ...r,
      UrlCheckStatus: 'Good',
      UrlCheckReasonCode: 'POSTING_ROUTE',
      UrlCheckHttpStatus: '200',
      UrlCheckCheckedAt: time,
    }));
    const { rows, audit } = stage(day, headers, checks, { version: 1, records: [] }, time);
    assert.equal(rows.length, 25);
    assert.equal(
      rows.find((r) => r.Title === 'Technical Writer')[primary],
      'https://jobs.lever.co/example' + (index ? '-' + index : '') + '/fixture-1',
    );
    return {
      ...(await snapshot(c, dir, headers, rows, raw, time, checks)),
      checks: checks.length,
      conflicts: audit.conflicts.length,
      provider: 'synthetic',
      policy: 'empty test policy',
    };
  }
  const input = home + '/GitHub/public-job-feed/data/jobs/gsheet-package/',
    base = input + source;
  const first = parse(base + '/' + csv),
    raw = fs.readFileSync(base + '/' + top);
  const paired = restored(base, first.headers);
  if (source !== original) {
    const retained = paired.rows.filter((r) =>
      require('../../lib/url-check-outcomes').shouldKeepReviewRow(r, true),
    );
    const diff = require('../replay/comparison').compare(first, retained, parse(base + '/' + top).rows);
    assert.deepEqual(
      first.headers,
      SIMPLE_PUBLIC_HEADERS,
      'COVERAGE_GAP saved package needs the current public schema',
    );
    const out = await snapshot(c, dir, first.headers, first.rows, raw, time, paired.rows);
    return {
      ...out,
      checks: paired.rows.length,
      source,
      comparison: sha(JSON.stringify(diff)),
      compared: diff.compared,
      identityMatches: diff.identities,
      unknown: diff.unknown.length,
      ambiguous: diff.ambiguous.length,
      routeChanges: diff.routeChanges.length,
      gap: 'Saved edition. No contemporaneous correction observations for this package.',
    };
  }
  const { policyRef } = archive(home),
    registry = policyFor({
      state: home + '/Library/Application Support/Public Job Feed/daily-supervised',
      policy: policyRef,
    }),
    rules = manager.open(registry);
  const expected = parse(input + cut + '/' + csv),
    observations = recorded(registry, rules, time);
  const prior = index ? json(work + '/day-' + (index - 1) + '/decisions.json') : null;
  const history = prior?.next || { parent: null, items: [] };
  const checks = paired.rows.map((r) =>
    observations.has(r[primary]) ? { ...r, UrlCheckCheckedAt: time } : r,
  );
  assert.deepEqual([checks.length, observations.size], [863, 5]);
  const run = (obs, input = checks) =>
    stage(base, first.headers, structuredClone(input), registry, time, new Map(), {
      observations: obs,
      history,
      metrics: {},
      elapsedMs: 0,
    });
  const result = run(observations);
  const matched = checkOriginal(first, expected, result, rules, registry, history);
  // Mutations are qualification probes. Keep them out of timed workload samples.
  const negativeTests = c.mode === 'functional' && scenario === 'corrections';
  const tested = negativeTests ? altered(rules, registry, observations, run) : 0;
  if (negativeTests && !index) {
    const url = registry.records[0].routes[0].URL;
    const row = checks.find((r) => r[primary] === url);
    for (const [key, value] of [
      ['Title', 'Different job'],
      ['Location', 'Different city'],
      ['Work Arrangement', row['Work Arrangement'] === 'Hybrid' ? 'Onsite' : 'Hybrid'],
    ]) {
      const changed = checks.map((x) => (x === row ? { ...x, [key]: value } : x));
      const item = run(observations, changed).audit.corrections.items[0];
      assert(
        item.requiresDecision &&
          item.material &&
          item.action === 'HOLD' &&
          item.reasons.includes(key === 'Title' ? 'title' : 'display-input'),
        key,
      );
    }
    assert.throws(() => run(observations, [...checks, row]), /Duplicate primary links/);
    matched.fieldAndDuplicateTests = 4;
  }
  if (['missing', 'expired', 'material', 'contradictory'].includes(scenario)) {
    const [url, item] = observations.entries().next().value;
    if (scenario === 'missing') observations.delete(url);
    if (['expired', 'contradictory'].includes(scenario)) {
      item.checkedAt = new Date(Date.parse(time) - (scenario === 'expired' ? 3600001 : 1)).toISOString();
      if (scenario === 'expired') checks.find((r) => r[primary] === url).UrlCheckCheckedAt = item.checkedAt;
    }
    if (scenario === 'material') item.facts = sha('changed');
    const { audit } = run(observations);
    const held = audit.corrections.items.filter((x) => x.action === 'HOLD');
    assert.equal(held.length, 1);
    assert.equal(held[0].material, ['material', 'contradictory'].includes(scenario));
    assert.equal(held[0].requiresDecision, held[0].material);
    assert.deepEqual(held[0].reasons, [
      {
        material: 'employer-evidence',
        expired: 'stale-evidence',
        missing: 'missing-evidence',
        contradictory: 'conflicting-observation',
      }[scenario],
    ]);
    return {
      expectedHold: true,
      reason: held[0].reasons,
      requiresDecision: held[0].requiresDecision,
      records: checks.length,
      alteredCases: tested,
    };
  }
  const summary = await snapshot(c, dir, first.headers, result.rows, raw, time, checks);
  if (prior) assert.equal(prior.sheet, summary.sheet, 'Consecutive days produced different rows');
  const { audit } = result,
    { items, issues, reviews } = audit.corrections;
  const next = { parent: sha(JSON.stringify({ audit })), items, issues, reviews };
  fs.writeFileSync(day + '/decisions.json', JSON.stringify({ next, sheet: summary.sheet, audit }), {
    flag: 'wx',
  });
  return {
    ...matched,
    ...summary,
    source,
    checks: checks.length,
    alteredCases: tested,
    conflicts: audit.conflicts.length,
    priorMatched: prior ? true : null,
  };
}
module.exports = { staging, parse, top, csv };
