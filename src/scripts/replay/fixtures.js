'use strict';
const fs = require('node:fs'),
  { join } = require('node:path'),
  assert = require('node:assert/strict');
const { parseCsvRecords } = require('../../lib/csv'),
  { diagnosticRow } = require('../../lib/url-review-links');
const { sha } = require('../../lib/fixture-trend-contract'),
  bytes = (p) => fs.readFileSync(p);
function archive(home) {
  const A = join(home, 'Library/Application Support/Public Job Feed'),
    evidence = join(A, 'operational-evidence');
  const cut = '20261216-0716',
    original = '20261216-0615',
    primary = 'Apply Link';
  const stem = '01_good_documentation_jobs',
    csv = stem + '.csv',
    review = stem + '-url-review.csv',
    pre = stem + '-before-url-prune.csv';
  const policyRef = {
    reference: join(A, 'daily-supervised/correction-inputs-20261216/registry.json'),
    sha256: '0d1712b193d1d456be839695c3eb39bf1a62adda8a1c5018263acad6e755ab2e',
  };
  const baselineRef = {
    reference: join(evidence, 'supervised-release-20261216-0716-2HZgt8/completed-shadow-config.json'),
    sha256: '77659b4ae52a5f6ed338187a561613f85bf92dbceceafb5577dd0cd6523cc3b0',
  };

  return { cut, original, primary, stem, csv, review, pre, policyRef, baselineRef };
}
const { pre, review, primary } = archive('/');
const restored = (dir, headers) => {
  const rawBytes = bytes(join(dir, pre)),
    reviewBytes = bytes(join(dir, review));
  const raw = parseCsvRecords(rawBytes.toString()),
    saved = parseCsvRecords(reviewBytes.toString());
  assert.deepEqual(raw.headers, headers);
  assert.equal(raw.rows.length, saved.rows.length);
  const rows = saved.rows.map((check, i) => {
    const r = { ...check, ...raw.rows[i] };
    const equals = (x) => headers.every((k) => x[k] === check[k]);
    if (!equals(r) && !equals(diagnosticRow(r, primary)))
      throw Error('Unpaired saved review at row ' + (i + 1));
    return r;
  });
  return { rows, fingerprint: sha(rawBytes) + sha(reviewBytes) };
};
function recorded(registry, rules, time, replayPages) {
  const clock = Date.parse(time);
  const { project: extract, digest } = require('../../lib/daily/correction-evidence');
  const observations = new Map();
  for (const [i, rec] of registry.records.entries()) {
    const rule = rules[i];
    const body = (n) => {
      const ref = rule.provenance[n],
        buf = bytes(ref.reference);
      assert.equal(sha(buf), ref.sha256);
      return buf.toString();
    };
    for (const s of rec.routes) {
      const page = body(s.documents.page),
        render = s.documents.render === undefined ? '' : body(s.documents.render);
      replayPages?.set(s.URL, page + (render ? '<div>' + render + '</div>' : ''));
      const facts = digest(extract(s, page, render, clock));
      assert.equal(facts, s.facts);
      observations.set(s.URL, { route: sha(s.URL), facts, sample: sha(page), checkedAt: time });
    }
  }
  assert.equal(observations.size, 5);
  return observations;
}

module.exports = { archive, restored, recorded };
