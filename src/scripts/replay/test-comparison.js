'use strict';
// Small offline controls for failures that aggregate counts do not reveal.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compare, requireStable } = require('./comparison');
const link = 'Apply Link',
  other = 'Additional Apply Links';
const top = ['41', '42', '43', '44'].map((id) => ({
  URL: 'https://fixture.icims.com/jobs/' + id + '/writer/job',
  ATS: 'icims',
  RawJobId: id,
  Company: 'Example',
  Title: 'Writer',
  CompanyKey: 'example',
  CatalogSlug: 'example',
}));
const rows = [0, 2].map((i) => ({
  Company: 'Example',
  Title: 'Writer',
  Location: 'Remote',
  [link]: top[i].URL,
  [other]: top[i + 1].URL,
}));
const result = (actual, source = top) =>
  compare({ headers: Object.keys(rows[0]), rows: actual }, rows, source);

test('an unchanged link set cannot conceal a moved alternate or a changed display', () => {
  requireStable(result(rows), rows, top);
  const swapped = rows.map((r, i) => ({ ...r, [other]: rows[1 - i][other] }));
  assert.equal(result(swapped).routeChanges.length, 2);
  assert.throws(() => requireStable(result(swapped), swapped, top));
  const edited = [{ ...rows[0], Location: 'Hybrid' }, rows[1]];
  assert.deepEqual(result(edited).fields, { Location: 1 });
  assert.throws(() => requireStable(result(edited), edited, top));
});

test('a new posting ID, repeated primary or extra published row remains visible', () => {
  const changed = structuredClone(top);
  changed[0].RawJobId = '99';
  assert.notEqual(result(rows, changed).identityHash, result(rows).identityHash);
  for (const extra of [rows[0], { ...rows[1], [link]: 'https://example.org/unreviewed' }]) {
    const actual = [...rows, extra];
    assert.equal(result(actual).added.length, 1);
    assert.throws(() => requireStable(result(actual), actual, top));
  }
  const duplicate = [...top, top[0]];
  assert.throws(() => requireStable(result(rows, duplicate), rows, duplicate), /ambiguous/);
  assert.throws(() => requireStable(result(rows, top.slice(0, -1)), rows, top.slice(0, -1)), /unknown/);
});
test('the audited projection explains only exact requisition masks on the matching routes', () => {
  const { reviewedProjection } = require('./comparison');
  const { locationFinding } = require('../../lib/daily/policy');
  const kept = rows.map((row) => ({ ...row, 'Work Arrangement': 'Onsite' }));
  kept[0].Location = "'2030-41";
  const output = { headers: Object.keys(kept[0]), rows: structuredClone(kept) };
  Object.assign(output.rows[0], { Location: '', 'Work Arrangement': 'Unknown' });
  const audit = { asOf: '2030-01-01T03:00:00Z', conflicts: [{ url: top[0].URL, reason: locationFinding }] };
  const check = () => reviewedProjection(output, kept, top, audit);
  assert.equal(check(), 1);
  assert.throws(() => reviewedProjection({ ...output, rows: output.rows.toReversed() }, kept, top, audit),
    /order/);
  assert.throws(() => reviewedProjection({ ...output, rows: kept }, kept, top, audit),
    /Unexpected public field/);
  audit.conflicts[0].url = top[1].URL;
  assert.throws(check);
  audit.conflicts[0].url = top[0].URL;
  output.rows[1].Location = '';
  assert.throws(check, /Unexpected public field/);
});

test('an editorial grouping must reproduce the approved display and preserve every route', () => {
  const { reviewedEditorial } = require('./comparison');
  const sources = ['one', 'two'].map((board) => ({
    ...top[0], ATS: 'workday', RawJobId: '10001601',
    URL: 'https://example.wd5.myworkdayjobs.com/' + board + '/job/Town/Writer_10001601',
    CatalogSlug: 'example|wd5|' + board,
  }));
  const parent = sources.map((s) => ({
    ...rows[0], Location: 'Town', 'Work Arrangement': 'Onsite', [link]: s.URL, [other]: '',
  }));
  const choice = {
    sources: sources.map((s, i) => ({
      row: i + 2, url: s.URL, title: s.Title, company: s.Company,
      identity: '["workday","example.wd5.myworkdayjobs.com","10001601"]',
    })),
    grouped: true, location: 'Town', work: 'Hybrid',
  };
  const merged = { ...parent[0], [other]: sources[1].URL, 'Work Arrangement': 'Hybrid' };
  const run = (row = merged, decision = choice, matches = sources) =>
    reviewedEditorial({ rows: [row], headers: Object.keys(row) }, parent, matches, [decision]);
  assert.equal(run(), 1);
  assert.throws(() => run({ ...merged, [other]: '' }));
  assert.throws(() => run({ ...merged, Title: 'Other' }));
  assert.throws(() => run(merged, { ...choice, work: 'Remote' }));
  assert.throws(() => run(merged, { ...choice, sources: choice.sources.toReversed() }));
  assert.throws(() => run(merged, choice, [sources[0], { ...sources[1], RawJobId: '99' }]));
  assert.equal(parent[0]['Work Arrangement'], 'Onsite');
});
