'use strict';
// Apply reviewed decisions to the staged public table only. Source and URL
// observations stay intact. A catalog name is never sufficient identity.
const assert = require('node:assert/strict');
const { identityFor } = require('../publication-quality-review');
const { getWorkdayPostingIdentity } = require('../ats/workday');
const { requisitionLocation } = require('../work-arrangement');
const { urlOutcome } = require('../url-check-outcomes');
const { sha } = require('../fixture-trend-contract');
const locationFinding = 'Requisition cannot be displayed as a location';
const primary = 'Apply Link',
  other = 'Additional Apply Links',
  arrangement = 'Work Arrangement';
const routes = (r) => [r[primary], ...r[other].split(' | ').filter(Boolean)];
const fields = (r) => [r.Location, r[arrangement]];
const key = (s) => JSON.stringify([s.ATS, new URL(s.URL).hostname, s.RawJobId]);
const unique = (rows) => [...new Set(rows)].sort();
const digest = /^[a-f0-9]{64}$/;
function identity(s) {
  if (!s?.Title || !s.RawJobId || !s.CompanyKey || !s.CatalogSlug || !URL.canParse(s.URL)) return null;
  const u = new URL(s.URL);
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  if (s.ATS === 'icims') {
    // Some iCIMS board URLs use a separate host. Only reviewed job hosts qualify.
    if (
      !u.hostname.endsWith('.icims.com') ||
      !/^\/jobs\/\d+\//.test(u.pathname) ||
      u.pathname.split('/')[2] !== s.RawJobId
    )
      return null;
  } else if (s.ATS === 'workday') {
    const id = getWorkdayPostingIdentity(s)?.postingId;
    if (
      !id ||
      !u.hostname.endsWith('.myworkdayjobs.com') ||
      !(id === s.RawJobId || id.startsWith(s.RawJobId + '-'))
    )
      return null;
  } else if (s.ATS !== 'greenhouse' || !identityFor(s)) return null;
  return key(s);
}
function index(rows, field) {
  const found = new Map();
  for (const row of rows) found.set(row[field], found.has(row[field]) ? null : row);
  return found;
}
function validate(policy) {
  assert.equal(policy.version, 1);
  const ids = new Map(),
    urls = new Set();
  for (const r of policy.records) {
    assert(['invalid-route', 'display'].includes(r.action));
    assert(!ids.has(r.identity), 'Conflicting posting decisions');
    assert(r.provenance.length && r.provenance.every((e) => e.reference && digest.test(e.sha256)));
    const [ats, host, raw] = JSON.parse(r.identity);
    assert(['icims', 'workday', 'greenhouse'].includes(ats) && host && raw);
    assert(r.identity === JSON.stringify([ats, host, raw]));
    assert(r.title && r.catalogs.length && r.urls.length && r.reason);
    assert(
      r.catalogs.every(
        (c) => Array.isArray(c) && c.length === 2 && c.every((x) => typeof x === 'string' && x),
      ),
    );
    assert(r.urls.every((u) => new URL(u).hostname === host));
    assert(Date.parse(r.reviewedAt) < Date.parse(r.expiresAt));
    assert(r.urls.includes(r.preferred));
    for (const u of r.urls) {
      assert(!urls.has(u), 'Conflicting route decisions');
      urls.add(u);
    }
    if (r.action === 'display') {
      assert(
        r.inputs.length &&
          [...r.inputs, r.output].every(
            (pair) =>
              pair.length === 2 &&
              typeof pair[0] === 'string' &&
              ['Onsite', 'Remote', 'Hybrid', 'Unknown'].includes(pair[1]),
          ),
      );
    } else assert.equal(r.urls.length, 1);
    ids.set(r.identity, r);
  }
  return ids;
}
function evaluate({ rows, top, checks, policy, asOf, resolved = new Set(), context }) {
  const managed =
    policy.version === 2
      ? require('./corrections').evaluate({ registry: policy, rows, top, checks, asOf, context })
      : null;
  const selected = managed ? { version: 1, records: managed.eligible } : policy;
  const same = managed ? require('./correction-evidence').norm : (value) => value;
  const rules = validate(selected),
    sources = index(top, 'URL'),
    reviews = index(checks, primary);
  const now = Date.parse(asOf),
    changes = [],
    conflicts = [...(managed?.conflicts || [])],
    groups = new Map(),
    held = new Set();
  assert(Number.isFinite(now));
  const candidates = rows.map((r) => ({ ...r }));
  const byURL = new Map(selected.records.flatMap((r) => r.urls.map((u) => [u, r])));
  const issue = (url, reason) => conflicts.push({ url, reason });
  for (const check of checks) {
    if (urlOutcome(check) === 'confirmedInvalid' && check[other] && !resolved.has(check))
      issue(check[primary], 'Verify alternate routes before dropping a failed primary');
  }
  for (const row of candidates) {
    const url = row[primary],
      s = sources.get(url);
    for (const u of routes(row).slice(1))
      if (byURL.get(u)?.action === 'invalid-route') issue(u, 'Previously invalid secondary route');
    const possible = s && URL.canParse(s.URL) && rules.get(key(s));
    const r = byURL.get(url) || possible;
    if (!r) continue;
    if (
      !s ||
      identity(s) !== r.identity ||
      same(s.Title) !== same(r.title) ||
      same(row.Title) !== same(r.title) ||
      !r.catalogs.some(([slug, company]) => slug === s.CatalogSlug && company === s.CompanyKey) ||
      !r.urls.includes(url) ||
      !reviews.get(url) ||
      now < Date.parse(r.reviewedAt) ||
      (!managed && now >= Date.parse(r.expiresAt))
    ) {
      issue(url, 'Expired, ambiguous or changed posting evidence');
      continue;
    }
    if (r.action === 'invalid-route') {
      const observation = reviews.get(url);
      if (
        routes(row).length !== 1 ||
        urlOutcome(observation) === 'passed' ||
        !(Date.parse(observation.UrlCheckCheckedAt) <= now)
      ) {
        issue(url, 'Recheck posting identity, application routes and availability');
        continue;
      }
      held.add(row);
      changes.push({
        url,
        identity: r.identity,
        expiresAt: r.expiresAt,
        action: 'withhold',
        observation: urlOutcome(observation),
        reason: r.reason,
      });
      continue;
    }
    if (
      ![...r.inputs, r.output].some(
        (pair) => JSON.stringify(pair.map(same)) === JSON.stringify(fields(row).map(same)),
      )
    ) {
      issue(url, 'Location or arrangement differs from the reviewed evidence');
      continue;
    }
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(row);
  }
  for (const [rule, group] of groups) {
    if (
      unique(group.map((r) => r[primary])).length !== group.length ||
      group.some((r) => routes(r).some((u) => !rule.urls.includes(u)))
    ) {
      issue(rule.preferred, 'Duplicate or unreviewed route');
      continue;
    }
    const keep = group.find((r) => r[primary] === rule.preferred) || group[0];
    const before = fields(keep);
    [keep.Location, keep[arrangement]] = rule.output;
    const all = unique(group.flatMap(routes));
    keep[other] = all.filter((u) => u !== keep[primary]).join(' | ');
    for (const row of group) if (row !== keep) held.add(row);
    changes.push({
      url: keep[primary],
      identity: rule.identity,
      ...(managed ? { decision: sha(JSON.stringify(rule)) } : { expiresAt: rule.expiresAt }),
      action: 'display',
      before,
      after: fields(keep),
      routes: all,
      reason: rule.reason,
    });
  }
  const output = candidates.filter((row) => !held.has(row));
  for (const row of output) {
    if (requisitionLocation(row.Location, sources.get(row[primary]))) {
      issue(row[primary], locationFinding);
      row.Location = '';
      row[arrangement] = 'Unknown';
    }
  }
  if (managed) {
    require('./corrections').summarizeIssues(managed.corrections, conflicts, context.history, policy);
  }
  const removed = changes.filter((c) => c.action === 'withhold').map((c) => c.url);
  assert.deepEqual(unique([...output.flatMap(routes), ...removed]), unique(rows.flatMap(routes)));
  return {
    rows: output,
    audit: {
      asOf,
      policySha256: sha(JSON.stringify(policy)),
      input: rows.length,
      output: output.length,
      changes,
      conflicts,
      ...(managed ? { corrections: managed.corrections } : {}),
    },
  };
}
module.exports = { locationFinding, evaluate, identity, routes, fields, validate };
