'use strict';
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');
const { sha } = require('../lib/fixture-trend-contract');
const { parseCsvRecords, rowsToCsv } = require('../lib/csv');
const { buildReport, saveReport, readEvidence, readTracker } = require('../lib/daily/exception-report');

const first = 'https://job-boards.greenhouse.io/sample/jobs/100';
const second = 'https://job-boards.greenhouse.io/sample/jobs/101';
const other = first + '?alternate=1';
const date = '2025-04-05T15:00:00.000Z';
const top = (url, id) => ({
  URL: url,
  ATS: 'greenhouse',
  CatalogSlug: 'sample',
  RawJobId: id,
  Company: 'Example',
  Title: 'Writer',
  FetchedAt: date,
});
const check = (url) => ({
  'Apply Link': url,
  UrlCheckStatus: 'Rate Limited',
  UrlCheckHttpStatus: '429',
  UrlCheckCheckedAt: date,
});
const track = (url) => ({
  'Application URL': url,
  'URL SHA-256': sha(url),
  'Review status': 'Recorded',
  Notes: ' "Check", again\nwith owner ',
  Edition: '20250405-1000',
});
function fixture() {
  const post = {
    'Apply Link': first,
    'Additional Apply Links': other,
    Company: 'Example',
    Title: 'Writer',
    'Last Checked': date,
  };
  return {
    previous: { packageId: '20250404-1000', finalRows: [], topRows: [], reviewRows: [] },
    current: {
      packageId: '20250405-1000',
      finalRows: [post],
      reviewRows: [check(first)],
      topRows: [top(first, '100'), top(second, '101'), top(other, '100')],
    },
    receipt: { packageId: '20250405-1000' },
    comparison: { events: [] },
    asOf: date,
    omissions: [],
    audit: { conflicts: [first, second, other].map((url) => ({ url, reason: 'Verify independently' })) },
    ref: { sha256: sha('r'), reference: '/receipt' },
    comparisonRef: { sha256: sha('q'), reference: '/qa' },
  };
}
function tmp(t) {
  const dir = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/gdj-report-');
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('group aliases, retain all findings, and keep similar excluded IDs separate', () => {
  const data = fixture();
  const { rows, summary } = buildReport(data, [track(other)]);
  assert.deepEqual(
    [
      summary.findings,
      summary.affected,
      summary.affectedPublished,
      summary.affectedExcluded,
      summary.rateLimited,
    ],
    [3, 2, 1, 1, 1],
  );
  assert.equal(rows[0]['Application URL'], first);
  assert.equal(rows[0]['Additional URLs'], other);
  assert.deepEqual(
    JSON.parse(rows[0]['Audit findings']).map((f) => f.url),
    [first, other],
  );
  assert.equal(rows[0].Notes, track(other).Notes);
  assert.equal(rows[0]['Review status'], 'Recorded');
  assert.equal(rows[1]['Application URL'], second);
  assert.equal(rows[1]['Current outcome'], 'unchecked');
  assert.deepEqual(buildReport(data, rows).rows, rows);
  assert.throws(
    () => buildReport(data, [track(other), { ...track(first), Notes: 'different' }]),
    /reconciliation/,
  );
});

test('unverified alternate stays attached to its unique parent, shared route fails closed', () => {
  const data = fixture();
  data.current.topRows.pop();
  data.audit.conflicts = [data.audit.conflicts.at(-1)];
  data.current.reviewRows = [{ ...check(first), UrlCheckStatus: 'Good', UrlCheckHttpStatus: '200' }];
  const { rows } = buildReport(data);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]['Application URL'], first);
  assert.equal(JSON.parse(rows[0]['Related routes'])[0].url, other);
  data.current.finalRows.push({ ...data.current.finalRows[0], 'Apply Link': second });
  assert.throws(() => buildReport(data), /Ambiguous finding/);
});

test('missing, rate-limited, confirmed and conflicting outcomes remain separate', () => {
  const data = fixture();
  data.previous.finalRows = [
    { ...data.current.finalRows[0], 'Apply Link': second, 'Additional Apply Links': '' },
  ];
  data.comparison.events = [{ type: 'removed', previous: data.previous.finalRows[0] }];
  data.audit.conflicts = [];
  assert.match(buildReport(data).rows[1].Issues, /without current check/);
  data.current.reviewRows.push(check(second));
  assert.match(buildReport(data).rows[1].Issues, /rateLimited/);
  Object.assign(data.current.reviewRows[1], {
    UrlCheckStatus: 'Bad',
    UrlCheckHttpStatus: '404',
    UrlCheckReasonCode: 'HTTP_CLOSED',
  });
  assert.equal(buildReport(data).summary.confirmedRemovals[0].url, second);
  data.current.reviewRows[1].UrlCheckOutcome = 'passed';
  assert.equal(buildReport(data).rows[1]['Current outcome'], 'conflicting');
});

test('report-only retry preserves literal notes, resolution history and bytes', (t) => {
  const data = fixture(),
    dir = tmp(t),
    seed = dir + '/tracker.csv';
  const item = track(other);
  fs.writeFileSync(seed, rowsToCsv(Object.keys(item), [item]), { mode: 0o600 });
  const initial = saveReport(data, dir, seed);
  const { output } = initial;
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assert.equal(saveReport(data, dir).status, 'UNCHANGED');
  const { headers, rows } = parseCsvRecords(fs.readFileSync(output, 'utf8'));
  rows[0].Notes = '=literal "example",\ntext';
  rows[0]['Review status'] = 'Resolved';
  fs.writeFileSync(output, rowsToCsv(headers, rows));
  const result = saveReport(data, dir, seed);
  const [record] = readTracker(fs.readFileSync(output), true);
  assert.equal(record.Notes, rows[0].Notes);
  assert.equal(record['Review status'], 'Resolved');
  assert.equal(JSON.parse(record['Resolution history']).at(-2).notes, item.Notes);
  assert.equal(saveReport(data, dir).sha256, result.sha256);
  assert.equal(parseCsvRecords(fs.readFileSync(seed, 'utf8')).rows[0].Notes, item.Notes);
  fs.writeFileSync(output, rowsToCsv(headers, rows.slice(1)));
  assert.throws(() => saveReport(data, dir), /row set/);
  fs.writeFileSync(output, rowsToCsv(headers, []));
  assert.throws(() => saveReport(data, dir), /row count/);
});

test('reject duplicates, wrong edition, changed URL, second writer and symlink targets', (t) => {
  const data = fixture(),
    dir = tmp(t),
    item = track(first);
  assert.throws(() => buildReport(data, [item, item]), /Duplicate/);
  assert.throws(() => buildReport(data, [{ ...item, Edition: 'another' }]), /edition/);
  assert.throws(() => buildReport(data, [{ ...item, 'Application URL': second }]), /URL changed/);
  const name = dir + '/GDJ-' + data.receipt.packageId + '-review.csv';
  fs.symlinkSync('missing', name);
  assert.throws(() => saveReport(data, dir));
  fs.writeFileSync(name + '.lock', 'busy');
  assert.throws(() => saveReport(data, dir), /EEXIST/);
});

test('changed or incomplete receipt cannot produce a report', async (t) => {
  const dir = tmp(t),
    reference = dir + '/receipt.json';
  const bytes = JSON.stringify({
    schemaVersion: 1,
    recordType: 'observed-production-publication-receipt',
    state: 'promotion-outcome-uncertain',
  });
  fs.writeFileSync(reference, bytes);
  await assert.rejects(readEvidence({ reference, sha256: sha('old') }), /Evidence changed/);
  await assert.rejects(readEvidence({ reference, sha256: sha(bytes) }), /publication-completed/);
});

test('report retry keeps a tracker-only alias and its checks in a grouped posting', (t) => {
  const data = fixture(), dir = tmp(t);
  data.audit.conflicts = [];
  const item = { ...track(other), Issues: 'Alias issue', Evidence: 'Tracker proof' };
  data.current.reviewRows.push({ ...check(other), UrlCheckHttpStatus: '503' });
  const seed = dir + '/tracker.csv';
  fs.writeFileSync(seed, rowsToCsv(Object.keys(item), [item]), { mode: 0o600 });
  const firstRun = saveReport(data, dir, seed);
  const secondRun = saveReport(data, dir);
  assert.equal(secondRun.status, 'UNCHANGED');
  assert.equal(secondRun.sha256, firstRun.sha256);
  const [row] = readTracker(fs.readFileSync(firstRun.output), true);
  assert.equal(row['Application URL'], first);
  const alias = JSON.parse(row['Related routes'])[0];
  assert.equal(alias.url, other);
  assert.equal(alias.current.http, '503');
  assert.equal(row.Notes, item.Notes);
  assert.equal(row['Tracker evidence'], item.Evidence);
});

test('grouped omissions keep the route-specific observation and proof', () => {
  const data = fixture();
  data.current.finalRows[0]['Additional Apply Links'] = '';
  const proof = { route: other, id: '100', observed: date, country: 'US', evidence: sha(other) };
  data.omissions = [proof];
  const [row] = buildReport(data).rows;
  assert.equal(row.Publication, 'Published');
  const alias = JSON.parse(row['Related routes'])[0];
  assert.equal(alias.publication, 'Excluded');
  assert.deepEqual(alias.omission, proof);
});

test('reject ambiguous, duplicated, or retargeted review aliases on retry', () => {
  const data = fixture();
  data.audit.conflicts = [];
  const { rows } = buildReport(data, [track(other)]);
  const alias = JSON.parse(rows[0]['Related routes'])[0];
  const altered = (...routes) => [{ ...rows[0], 'Related routes': JSON.stringify(routes) }];
  assert.throws(() => buildReport(data, altered(alias, alias)), /Duplicate or invalid/);
  assert.throws(() => buildReport(data, altered({ url: first })), /Duplicate or invalid/);
  assert.throws(() => buildReport(data, altered({ url: second })), /absent from release evidence/);
  data.current.finalRows[0]['Additional Apply Links'] = second;
  assert.throws(() => buildReport(data, altered({ url: second })), /Grouped route identity changed/);
  data.current.finalRows[0]['Additional Apply Links'] = other;
  data.current.finalRows.push({ ...data.current.finalRows[0], 'Apply Link': second });
  assert.throws(() => buildReport(data, [track(other)]), /Ambiguous review on shared route/);
});

test('multiple tracker routes retain independent advisories while owner edits append once', () => {
  const data = fixture();
  const seed = [
    { ...track(first), Issues: 'Primary issue', Evidence: 'Primary note', HTTP: '429' },
    { ...track(other), Issues: 'Alias issue', Evidence: 'Alias note', HTTP: '503' },
  ];
  const { rows } = buildReport(data, seed);
  const before = JSON.parse(rows[0]['Resolution history']);
  rows[0].Notes = 'Reviewed together';
  rows[0]['Review status'] = 'Resolved';
  const saved = buildReport(data, rows).rows;
  assert.equal(JSON.parse(saved[0]['Resolution history']).length, before.length + 1);
  assert.equal(saved[0]['Tracker evidence'], 'Primary note');
  assert.equal(JSON.parse(saved[0]['Tracker check']).HTTP, '429');
  const [alias] = JSON.parse(saved[0]['Related routes']);
  assert.equal(alias.tracker.evidence, 'Alias note');
  assert.equal(JSON.parse(alias.tracker.check).HTTP, '503');
  assert.match(saved[0].Issues, /Alias issue/);
  assert.deepEqual(buildReport(data, saved).rows, saved);
});
