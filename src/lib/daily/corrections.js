'use strict';
// The profile pins one registry. Original decisions and completed daily records
// are immutable evidence. No mutable parallel "last good" database is needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isDeepStrictEqual: equal } = require('node:util');
const { file, json, sha } = require('../fixture-trend-contract');
const { identity, validate, fields, routes } = require('./policy');
const { norm, project, digest, windowMs } = require('./correction-evidence');
const { urlOutcome } = require('../url-check-outcomes');
const primary = 'Apply Link';
const sorted = (x) => [...x].sort();
const pair = (x) => x.map(norm);
const format = 'reuse-unchanged-display/v1';
function checked(ref) {
  assert(ref?.reference && fs.realpathSync(ref.reference) === ref.reference);
  const bytes = fs.readFileSync(ref.reference);
  assert.equal(sha(bytes), ref.sha256, 'Changed correction evidence');
  return bytes;
}
function approved(original, authority) {
  const source = JSON.parse(checked(original)),
    grant = JSON.parse(checked(authority));
  validate(source);
  assert.equal(grant.scope, format);
  assert.equal(grant.originalSha256, original.sha256);
  assert.deepEqual(
    grant.decisions,
    source.records.map((r) => digest(r)),
  );
  assert(
    source.records.length && source.records.every((r) => r.action === 'display'),
    'Display decisions only',
  );
  assert.equal(grant.mode, 'evidence-required');
  return source;
}
const input = (s) => [s.Location, s.RemoteStatus].map(norm);
const who = (s) => [
  s.ATS,
  s.RawJobId,
  s.CatalogSlug,
  s.CompanyKey,
  norm(s.Company),
  norm(s.Title),
  s.URL,
  s.RawJobURL || '',
  s.BoardURL || '',
];
function migrate({ original, authority, sourceCsv, documents, reviewOnly = [] }) {
  const source = approved(original, authority);
  const rows = require('../csv').parseCsvRecords(checked(sourceCsv).toString()).rows;
  const records = source.records.map((rule, index) => {
    const evidence = documents[index];
    assert.equal(evidence.length, rule.urls.length);
    const selected = rule.urls.map((url, i) => {
      const matches = rows.filter((s) => s.URL === url);
      assert.equal(matches.length, 1);
      const s = matches[0];
      assert.equal(identity(s), rule.identity);
      assert(
        norm(s.Title) === norm(rule.title) &&
          s.Company &&
          rule.catalogs.some((c) => equal(c, [s.CatalogSlug, s.CompanyKey])),
      );
      assert(
        rule.inputs.some((p) => equal(pair(p), input(s))) ||
          rule.inputs.some((p) => equal(pair(p), pair(["'" + s.Location, s.RemoteStatus]))),
      );
      const { page, render } = evidence[i];
      const read = (n) => checked(rule.provenance[n]).toString();
      const facts = project(s, read(page), render == null ? '' : read(render), Date.parse(rule.reviewedAt));
      assert.equal(facts.work.explicit.split(':')[0], norm(rule.output[1]));
      return {
        URL: url,
        ATS: s.ATS,
        Title: s.Title,
        CompanyKey: s.CompanyKey,
        CatalogSlug: s.CatalogSlug,
        RawJobId: s.RawJobId,
        source: digest(who(s)),
        input: input(s),
        rawLocation: norm(s.RawLocation),
        facts: digest(facts),
        documents: evidence[i],
      };
    });
    return { identity: rule.identity, decision: digest(rule), routes: selected };
  });
  const result = { version: 2, original, authority, sourceCsv, records, reviewOnly };
  open(result);
  return result;
}
function open(registry) {
  assert.equal(registry.version, 2);
  const { records } = approved(registry.original, registry.authority);
  assert.equal(records.length, registry.records.length);
  for (const [i, r] of records.entries()) {
    const x = registry.records[i];
    assert.equal(x.identity, r.identity);
    assert.equal(x.decision, digest(r));
    assert.deepEqual(
      x.routes.map((t) => t.URL),
      r.urls,
    );
    for (const s of x.routes) {
      assert.equal(identity(s), r.identity);
      assert.match(s.facts, /^[a-f0-9]{64}$/);
      assert.match(s.source, /^[a-f0-9]{64}$/);
    }
  }
  require('./watch-review').validateWatches(registry);
  return records;
}
function prior(c, skip = 0) {
  const day = require('./workflow')
    .days(c.state, { verifyChain: true })
    .filter((x) => x.done)
    .at(-1 - skip);
  if (!day) return { parent: null, items: [] };
  const candidate = day.dir + '/candidate.json',
    parent = file(candidate).sha256;
  const prev = json(candidate);
  assert.equal(json(day.dir + '/done.json').candidate, parent);
  const history = {
    parent,
    items: prev.audit?.corrections?.items || [],
    issues: prev.audit?.corrections?.issues || [],
    reviews: prev.audit?.corrections?.reviews || [],
  };
  if (prev.audit?.corrections) require('./revalidation').carryChanges(day.dir, parent, prev.audit, history);
  return history;
}
function provenance(records) {
  const cache = new Map();
  return records.map((rule) =>
    rule.provenance.every((ref) => {
      if (!cache.has(ref.reference)) {
        try {
          cache.set(ref.reference, file(ref.reference).sha256);
        } catch {
          cache.set(ref.reference, null);
        }
      }
      return cache.get(ref.reference) === ref.sha256;
    }),
  );
}
function sourceIntact(registry) {
  try {
    return file(registry.sourceCsv.reference).sha256 === registry.sourceCsv.sha256;
  } catch {
    return false;
  }
}
function index(list, key) {
  const result = new Map();
  for (const item of list) {
    const id = key(item);
    if (!result.has(id)) result.set(id, []);
    result.get(id).push(item);
  }
  return result;
}
function evaluate({ registry, rows, top, checks, asOf, context }) {
  const start = performance.now(),
    now = Date.parse(asOf);
  assert(Number.isFinite(now));
  const rules = open(registry),
    proof = provenance(rules);
  const originalSource = sourceIntact(registry);
  const { observations, history, metrics, elapsedMs } = context;
  const bySource = index(top, (s) => s.URL),
    byIdentity = index(top, identity);
  const published = index(
    rows.flatMap((row) => routes(row).map((url) => ({ row, url }))),
    (v) => v.url,
  );
  const checkedRows = index(checks, (r) => r[primary]);
  const items = [],
    eligible = [],
    conflicts = [];
  const issue = (url, reason) => conflicts.push({ url, reason });
  for (const [i, rule] of rules.entries()) {
    const rec = registry.records[i];
    const older = history.items.find((x) => x.identity === rec.identity);
    const prior = older?.decision === rec.decision ? older : null;
    const evidence = [],
      reasons = new Set();
    const mark = (x) => reasons.add(x);
    const target = pair(rule.output);
    const matching = byIdentity.get(rec.identity) || [];
    const changedId = top.some(
      (s) =>
        s.RawJobId !== rec.routes[0].RawJobId &&
        norm(s.Title) === norm(rule.title) &&
        rec.routes.some(
          (t) => s.ATS === t.ATS && s.CompanyKey === t.CompanyKey && s.CatalogSlug === t.CatalogSlug,
        ),
    );
    const related = top.filter(
      (s) =>
        rule.urls.includes(s.URL) ||
        rec.routes.some(
          (t) =>
            s.ATS === t.ATS &&
            s.RawJobId === t.RawJobId &&
            (s.CompanyKey === t.CompanyKey || s.CatalogSlug === t.CatalogSlug),
        ),
    );
    const present =
      rule.urls.some((u) => published.has(u) || checkedRows.has(u)) ||
      Boolean(matching.length || related.length || changedId);
    if (changedId && !matching.length) mark('changed-id');
    if (!proof[i] || !originalSource) mark('missing-provenance');
    if (rec.revoked || (rec.expiresAt !== undefined && !(now < Date.parse(rec.expiresAt))))
      mark('expired-or-revoked');
    if (now < Date.parse(rule.reviewedAt)) mark('future-review');
    if (!present) mark('absent');
    else {
      if (prior?.absent || prior?.closed) mark('reopened');
      if (prior?.requiresDecision) mark('pending-review');
      if (
        !equal(sorted(matching.map((s) => s.URL)), sorted(rule.urls)) ||
        !equal(sorted(related.map((s) => s.URL)), sorted(rule.urls))
      )
        mark('source-routes');
      const group = [...new Set(rule.urls.flatMap((u) => (published.get(u) || []).map((v) => v.row)))];
      if (
        !group.some((r) => r[primary] === rule.preferred) ||
        !equal(sorted(group.flatMap(routes)), sorted(rule.urls))
      )
        mark('application-routes');
      let corrected = true;
      for (const row of group) {
        if (checkedRows.get(row[primary])?.length !== 1) mark('missing-check');
        if (norm(row.Title) !== norm(rule.title)) mark('title');
        const s = bySource.get(row[primary])?.[0];
        if (!s || norm(row.Company) !== norm(s.Company)) mark('employer');
        if (!equal(pair(fields(row)), target)) corrected = false;
        if (![...rule.inputs, rule.output].some((p) => equal(pair(p), pair(fields(row)))))
          mark('display-input');
      }
      for (const source of rec.routes) {
        const url = source.URL,
          hit = bySource.get(url) || [],
          review = checkedRows.get(url) || [];
        const obs = observations.get(url);
        if (review.length > 1 || hit.length > 1 || (published.get(url) || []).length > 1) mark('duplicate');
        if (review.some((r) => urlOutcome(r) === 'confirmedInvalid') || obs?.error === 'closed')
          mark('closed');
        if (hit.length !== 1 || identity(hit[0]) !== rule.identity || source.source !== digest(who(hit[0])))
          mark('source-identity');
        else {
          const s = hit[0],
            same = equal(input(s), source.input) && norm(s.RawLocation) === source.rawLocation;
          const fixed =
            equal(input(s), target) && [target[0], source.rawLocation].includes(norm(s.RawLocation));
          if (!same && !fixed) mark('workplace');
          if (!fixed) corrected = false;
        }
        if (!obs || obs.error) {
          mark(obs?.error || 'missing-evidence');
          evidence.push({
            route: sha(url),
            error: obs?.error || 'missing-evidence',
            checkedAt: obs?.checkedAt ?? null,
          });
          continue;
        }
        const when = Date.parse(obs.checkedAt);
        if (!(when <= now && now - when <= windowMs && when >= Date.parse(rule.reviewedAt)))
          mark('stale-evidence');
        if (obs.validThrough && !(Date.parse(obs.validThrough) > now)) mark('expired-posting');
        if (obs.route !== sha(url) || obs.facts !== source.facts || !/^[a-f0-9]{64}$/.test(obs.sample))
          mark('employer-evidence');
        if (
          review.length &&
          (urlOutcome(review[0]) !== 'passed' ||
            (review[0].UrlCheckOutcome && review[0].UrlCheckOutcome !== 'passed') ||
            review[0].UrlCheckCheckedAt !== obs.checkedAt)
        )
          mark('conflicting-observation');
        evidence.push(obs);
      }
      // A merge is still required if a corrected source exports multiple primary rows.
      corrected = corrected && group.length === 1 && group[0][primary] === rule.preferred;
      if (prior?.retired && !corrected) mark('retired-input-returned');
      if (!reasons.size && !corrected) eligible.push(rule);
    }
    const changes = [
      'changed-id',
      'title',
      'employer',
      'source-identity',
      'source-routes',
      'display-input',
      'application-routes',
      'workplace',
      'employer-evidence',
      'contradictory',
      'expired-posting',
      'retired-input-returned',
      'reopened',
      'duplicate',
      'conflicting-observation',
    ];
    const material = [...reasons].some((x) => changes.includes(x));
    const action = !present
      ? 'ABSENT'
      : reasons.size
        ? 'HOLD'
        : eligible.includes(rule)
          ? 'REUSE'
          : prior?.retired
            ? 'RETIRED'
            : 'RETIRE';
    const item = {
      identity: rec.identity,
      decision: rec.decision,
      action,
      material,
      absent: !present,
      newDecision: !prior?.requiresDecision && (material || reasons.has('closed')),
      closed: reasons.has('closed'),
      retired: Boolean(prior?.retired || action === 'RETIRE'),
      requiresDecision: Boolean(prior?.requiresDecision || material || reasons.has('closed')),
      reasons: [...reasons],
      evidence,
    };
    if (action === 'HOLD') issue(rule.preferred, holdReason(item));
    items.push(item);
  }
  const reviews = registry.reviewOnly.map((r) => {
    const x = require('./watch-review').review(r, { top, rows, checks, observations, history, now });
    if (x.action === 'HOLD') {
      const url = top.find((s) => sha(s.URL) === x.route)?.URL || r.urls[0];
      issue(url, r.reason);
    }
    return x;
  });
  const corrections = {
    format,
    registry: digest(registry),
    parent: history.parent,
    items,
    reviews,
    metrics: { ...metrics, processingMs: performance.now() - start + elapsedMs },
  };
  return { eligible, corrections, conflicts };
}
function summarizeIssues(corrections, conflicts, history, registry) {
  const covered = new Set(
    registry.records
      .filter((r, i) => corrections.items[i].action === 'HOLD')
      .flatMap((r) => r.routes.map((s) => s.URL)),
  );
  const issues = [...new Set(conflicts.filter((x) => !covered.has(x.url)).map((x) => sha(x.url)))].sort();
  corrections.issues = issues;
  corrections.newReview = issues.filter((id) => !history.issues?.includes(id)).length;
}
function report(audit) {
  const a = audit?.corrections;
  if (!a) return null;
  const count = (action) => a.items.filter((x) => x.action === action).length;
  const reused = count('REUSE');
  const covered = new Set(a.items.filter((x) => x.action === 'HOLD').map((x) => x.identity));
  const other = new Set(a.issues);
  return {
    reused,
    resolvedWatches: a.reviews.filter((x) => x.action === 'RESOLVED').length,
    retired: count('RETIRE'),
    newReview: a.newReview,
    materialChanges: a.items.filter((x) => x.material).length,
    unresolved: covered.size + other.size,
    judgmentRequired: a.items.filter((x) => x.action === 'HOLD' && x.requiresDecision).length + other.size,
    newDecisions: a.items.filter((x) => x.newDecision).length + a.newReview,
    repeatApprovalsAvoided: reused + a.reviews.filter((x) => x.action === 'RESOLVED').length,
    ...a.metrics,
    auditBytes: Buffer.byteLength(JSON.stringify(a)),
  };
}
// Recheck the decision and its evidence at admission and again before dispatch.
// Reconciliation of an existing attempt never authorizes a fresh dispatch.
// Unapplied display advice can remain pending. A new or unknown provider
// error, a material change or absent evidence needs its own investigation.
function editorialHold(item) {
  return (
    item.action === 'HOLD' &&
    !item.material &&
    item.reasons.length > 0 &&
    item.reasons.every((reason) => ['inconclusive', 'pending-review'].includes(reason))
  );
}
const holdReason = (item) => 'Correction requires review: ' + item.reasons.join(', ');
function validateAudit(registry, audit, history, dispatchTime, binding) {
  const rules = open(registry),
    a = audit.corrections,
    now = Date.parse(audit.asOf);
  assert(Number.isFinite(now));
  assert.equal(audit.policySha256, digest(registry));
  assert.equal(a?.format, format);
  assert.equal(a.registry, audit.policySha256);
  assert.equal(a.parent, history.parent);
  const covered =
    dispatchTime !== undefined &&
    audit.conflicts.length > 0 &&
    require('./exceptions').covers(binding, audit, dispatchTime);
  require('./watch-review').verifyReviews(registry, audit, history, dispatchTime, covered);
  assert.equal(a.items.length, rules.length);
  const dispatch = dispatchTime !== undefined;
  if (dispatch) {
    assert(now <= dispatchTime);
    assert(!audit.conflicts.length || covered, 'Unresolved policy conflicts');
  }
  const proof = provenance(rules),
    originalSource = sourceIntact(registry);
  let changes = 0;
  for (const [i, rule] of rules.entries()) {
    const item = a.items[i],
      rec = registry.records[i];
    assert.equal(item.identity, rule.identity);
    assert.equal(item.decision, digest(rule));
    const before = history.items.find((x) => x.identity === item.identity && x.decision === item.decision);
    if (before?.retired) assert(item.retired);
    if (before?.requiresDecision) assert(item.requiresDecision);
    if (item.action === 'ABSENT') {
      assert(item.absent && item.reasons.includes('absent') && !item.evidence.length);
      continue;
    }
    if (item.action === 'HOLD') {
      assert((!dispatch || covered) && audit.conflicts.length && item.reasons.length);
      continue;
    }
    assert(['RETIRE', 'RETIRED', 'REUSE'].includes(item.action));
    assert(originalSource && proof[i] && !rec.revoked && !item.requiresDecision && !item.reasons.length);
    assert(!before?.requiresDecision && !before?.absent && !before?.closed);
    assert.equal(Boolean(before?.retired), item.action === 'RETIRED');
    assert.equal(item.retired, item.action !== 'REUSE');
    assert(!rec.expiresAt || Date.parse(rec.expiresAt) > (dispatchTime ?? now));
    assert.equal(item.evidence.length, rec.routes.length);
    for (const [j, s] of rec.routes.entries()) {
      const e = item.evidence[j],
        when = Date.parse(e.checkedAt);
      assert.equal(e.route, sha(s.URL));
      assert.equal(e.facts, s.facts);
      assert.match(e.sample, /^[a-f0-9]{64}$/);
      assert(
        when >= Date.parse(rule.reviewedAt) && when <= now && now - when <= windowMs,
        'Stale correction evidence',
      );
      assert(!e.validThrough || Date.parse(e.validThrough) > (dispatchTime ?? now));
    }
    if (item.action === 'REUSE') {
      const change = audit.changes.find((x) => x.identity === item.identity);
      assert.equal(change?.action, 'display');
      assert.equal(change.decision, item.decision);
      assert.equal(change.url, rule.preferred);
      assert.deepEqual(change.after, rule.output);
      assert.deepEqual(change.routes, sorted(rule.urls));
      assert([...rule.inputs, rule.output].some((p) => equal(pair(p), pair(change.before))));
      changes++;
    }
  }
  assert.equal(audit.changes.length, changes);
  if (dispatch) require('./revalidation').requireFresh(registry, audit, dispatchTime, binding);
}
module.exports = {
  editorialHold,
  holdReason,
  summarizeIssues,
  migrate,
  open,
  prior,
  evaluate,
  report,
  provenance,
  format,
  validateAudit,
};
