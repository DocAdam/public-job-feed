'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { routes, identity } = require('../../lib/daily/policy');
const { sha } = require('../../lib/fixture-trend-contract');
const primary = 'Apply Link';
const links = (row) => routes({ ...row, 'Additional Apply Links': row['Additional Apply Links'] || '' });
const hash = (value) => sha(JSON.stringify(value));
const columns = [
  'title',
  'company',
  'location',
  'url',
  'additional',
  'score',
  'tier',
  'why',
  'role',
  'arrangement',
  'salary',
  'posted',
  'age',
  'checked',
  'source',
  'employment',
];
const defaults = {
  company: 'Company not listed',
  location: 'Location not stated',
  role: 'Not classified',
  arrangement: 'Unknown',
  employment: 'Not stated',
};

// Compare every field and the ordered routes within the posting. A set of all
// URLs would miss a swapped alternate or a job attached to the wrong employer.
function website(site, output, jobs) {
  assert.equal(jobs.length, output.rows.length);
  assert.equal(output.headers.length, columns.length);
  for (const [index, row] of output.rows.entries()) {
    const job = jobs[index];
    for (const [i, field] of columns.entries()) {
      const raw = row[output.headers[i]];
      const decoded = ['url', 'additional', 'score', 'posted', 'age', 'checked'].includes(field)
        ? raw
        : site.decodeProtectedText(raw);
      assert.equal(
        job[field],
        decoded.trim() || defaults[field] || '',
        'Site field differs at row ' + (index + 1) + ' for ' + field,
      );
    }
    assert.equal(job.id, row[primary]);
    assert.deepEqual(
      [job.url, ...site.additionalLinks(job.additional)],
      links(row),
      'Application group changed at row ' + (index + 1),
    );
  }
}

function compare(output, kept, top) {
  const sources = new Map();
  for (const row of top) {
    if (!sources.has(row.URL)) sources.set(row.URL, []);
    sources.get(row.URL).push(row);
  }
  const queue = new Map();
  for (const row of kept) {
    if (!queue.has(row[primary])) queue.set(row[primary], []);
    queue.get(row[primary]).push(row);
  }
  const fields = {},
    routeChanges = [],
    missing = [],
    added = [],
    unknown = [],
    ambiguous = [];
  const trace = createHash('sha256');
  let compared = 0,
    identities = 0;
  for (const row of output.rows) {
    const key = row[primary],
      old = queue.get(key)?.shift();
    if (!old) added.push(sha(key));
    else {
      for (const field of output.headers) {
        if (old[field] !== row[field]) fields[field] = (fields[field] || 0) + 1;
        compared++;
      }
      if (hash(links(row)) !== hash(links(old))) routeChanges.push(sha(key));
    }
    for (const u of links(row)) {
      const group = sources.get(u) || [];
      if (!group.length) unknown.push(sha(u));
      if (group.length > 1) ambiguous.push(sha(u));
      for (const s of group) {
        identities++;
        // Keep the provider's raw ID even if this ATS has no special identity parser.
        trace.update(
          JSON.stringify([
            key,
            u,
            identity(s),
            s.ATS,
            s.RawJobId,
            s.JobKey,
            s.CompanyKey,
            s.CatalogSlug,
            s.Title,
            s.Company,
          ]),
        );
      }
    }
  }
  for (const [u, rest] of queue) for (const unused of rest) missing.push(sha(u));
  return {
    compared,
    identities,
    identityHash: trace.digest('hex'),
    fields,
    routeChanges,
    missing,
    added,
    unknown,
    ambiguous,
  };
}
function requireStable(result, rows, top) {
  const { norm } = require('../../lib/daily/correction-evidence');
  const sources = new Map(top.map((t) => [t.URL, t]));
  for (const row of rows) {
    const source = sources.get(row[primary]);
    assert(source, 'Missing primary source');
    for (const k of ['Title', 'Company'])
      assert.equal(norm(row[k]), norm(source[k]), 'Posting ' + k + ' changed');
  }
  assert.deepEqual(result.fields, {}, 'Unexpected public field differences');
  for (const k of ['routeChanges', 'missing', 'added', 'unknown', 'ambiguous'])
    assert.equal(result[k].length, 0, 'Review new posting differences in ' + k);
}
module.exports = { website, compare, requireStable };

// Reconstruct the public projection from the saved pre-prune fields. Never
// infer a permitted difference from the observed output or the field count.
function reviewedProjection(output, kept, top, audit) {
  const { evaluate, locationFinding } = require('../../lib/daily/policy');
  const expected = evaluate({
    rows: kept,
    checks: [],
    top,
    asOf: audit.asOf,
    policy: { version: 1, records: [] },
  });
  const findings = audit.conflicts.filter((f) => f.reason === locationFinding);
  assert(findings.length > 0);
  assert.deepEqual(expected.audit.conflicts, findings);
  const result = compare(output, expected.rows, top);
  requireStable(result, output.rows, top);
  assert.deepEqual(
    output.rows.map((r) => r[primary]),
    expected.rows.map((r) => r[primary]),
    'Reviewed posting order changed',
  );
  return findings.length;
}
module.exports.reviewedProjection = reviewedProjection;

// Editorial source positions include the header. Resolve all positions against
// the original table before removing any grouped rows.
function reviewedEditorial(output, parent, top, changes) {
  const expected = parent.map((row) => ({ ...row }));
  const sources = new Map(top.map((s) => [s.URL, s]));
  const used = new Set(), removed = new Set();
  for (const change of changes) {
    assert.equal(change.sources.length, change.grouped ? 2 : 1);
    const [first, second] = change.sources.map((s) => {
      const row = expected[s.row - 2];
      assert(row && !used.has(row), 'Missing or repeated editorial row');
      used.add(row);
      assert.deepEqual([row[primary], row.Title, row.Company], [s.url, s.title, s.company]);
      assert(s.identity && identity(sources.get(s.url)) === s.identity, 'Editorial identity changed');
      return row;
    });
    first.Location = change.location;
    first['Work Arrangement'] = change.work;
    if (second) {
      assert.equal(change.sources[0].identity, change.sources[1].identity);
      assert(!first['Additional Apply Links'] && !second['Additional Apply Links']);
      first['Additional Apply Links'] = second[primary];
      removed.add(second);
    }
  }
  const projected = expected.filter((row) => !removed.has(row));
  requireStable(compare(output, projected, top), output.rows, top);
  assert.deepEqual(output.rows, projected, 'Editorial projection changed');
  assert.deepEqual(output.rows.flatMap(links).sort(), parent.flatMap(links).sort());
  return removed.size;
}
module.exports.reviewedEditorial = reviewedEditorial;
