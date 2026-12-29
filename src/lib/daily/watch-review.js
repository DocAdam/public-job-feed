'use strict';
// A watch decision permits only the exact existing display. It cannot edit,
// withhold, change a route, or resolve an independent quality conflict.
const assert = require('node:assert/strict');
const { sha } = require('../fixture-trend-contract');
const { identity, fields, routes } = require('./policy');
const { norm, digest, windowMs } = require('./correction-evidence');
const { urlOutcome } = require('../url-check-outcomes');
const { pinned } = require('./settings');
const primary = 'Apply Link';
const hex = /^[a-f0-9]{64}$/;
const key = ({ id, ats, company, urls, reason }) => digest({ id, ats, company, urls, reason });
function resolution(rule) {
  if (!rule.resolution) return null;
  const decision = pinned(rule.resolution);
  assert.equal(decision.scope, 'retain-unchanged-watch/v1');
  assert.equal(decision.state, 'approved');
  assert.equal(decision.approvedBy, 'owner');
  assert.equal(decision.watch, key(rule));
  assert(rule.urls.includes(decision.url) && decision.reason?.trim());
  assert.match(decision.basis, hex);
  assert(Number.isFinite(Date.parse(decision.approvedAt)));
  if (decision.expiresAt !== undefined)
    assert(Date.parse(decision.expiresAt) > Date.parse(decision.approvedAt));
  return decision;
}
function validateWatches(registry) {
  const seen = new Set(),
    urls = new Set(registry.records.flatMap((r) => r.routes.map((s) => s.URL)));
  for (const r of registry.reviewOnly) {
    const id = JSON.stringify([r.ats, r.company, r.id]);
    assert(!seen.has(id) && r.urls.length && r.reason && r.company && /^\d+$/.test(r.id));
    seen.add(id);
    for (const u of r.urls) {
      assert(
        !urls.has(u) &&
          identity({
            ATS: r.ats,
            CatalogSlug: r.company,
            CompanyKey: r.company,
            RawJobId: r.id,
            URL: u,
            Title: 'watch',
          }),
      );
      urls.add(u);
    }
    resolution(r);
  }
}
function permitted(r, x, history, now) {
  const d = resolution(r),
    e = x.result;
  const previous = history.reviews?.find((y) => y.watch === key(r));
  if (
    !d ||
    !x.matches ||
    x.resolution !== r.resolution.sha256 ||
    x.route !== sha(d.url) ||
    d.basis !== digest([x.source, e?.facts]) ||
    !hex.test(x.source) ||
    !hex.test(e?.facts) ||
    !e?.verified ||
    e.route !== x.route ||
    e.outcome !== 'passed' ||
    !hex.test(e.sample) ||
    !x.basis ||
    d.basis !== x.basis ||
    !x.included ||
    x.blocked
  )
    return false;
  const checked = Date.parse(e.checkedAt);
  if (
    !(
      Date.parse(d.approvedAt) <= checked &&
      checked <= now &&
      now - checked <= windowMs &&
      (!d.expiresAt || now < Date.parse(d.expiresAt)) &&
      (!e.validThrough || now < Date.parse(e.validThrough))
    )
  )
    return false;
  return !previous || previous.resolution !== x.resolution || !previous.blocked;
}
function review(r, { top, rows, checks, observations, history, now }) {
  const found = top.filter(
    (s) => r.urls.includes(s.URL) || (s.ATS === r.ats && s.RawJobId === r.id && s.CompanyKey === r.company),
  );
  const hits = rows.filter((s) => routes(s).some((u) => r.urls.includes(u)));
  const checked = checks.filter((s) => routes(s).some((u) => r.urls.includes(u)));
  const previous = history.reviews?.find((y) => y.watch === key(r));
  const ref = r.resolution?.sha256 ?? null;
  const x = {
    watch: key(r),
    id: r.id,
    resolution: ref,
    action: 'HOLD',
    matches: false,
    blocked: Boolean(ref && previous?.resolution === ref && previous.blocked),
  };
  if (!found.length && !hits.length && !checked.length) {
    x.action = 'ABSENT';
    if (ref) x.blocked = true;
    return x;
  }
  const s = found[0],
    row = hits[0],
    url = s?.URL || r.urls[0];
  const obs = observations.get(url);
  x.route = sha(url);
  x.result = obs ?? null;
  x.included =
    found.length === 1 &&
    hits.length === 1 &&
    checked.length === 1 &&
    routes(row).filter((u) => r.urls.includes(u)).length === 1 &&
    routes(row).includes(url) &&
    routes(checked[0]).includes(url);
  const own = checked.find((v) => v[primary] === url);
  const exact =
    x.included &&
    identity(s) &&
    r.urls.includes(url) &&
    s.ATS === r.ats &&
    s.RawJobId === r.id &&
    s.CompanyKey === r.company &&
    norm(s.Company) === norm(row.Company) &&
    norm(s.Title) === norm(row.Title);
  if (exact) {
    x.source = digest([
      identity(s),
      s.CatalogSlug,
      s.CompanyKey,
      norm(s.Company),
      norm(s.Title),
      s.URL,
      s.RawJobURL || '',
      s.BoardURL || '',
      norm(s.Location),
      norm(s.RawLocation),
      norm(s.RemoteStatus),
      row[primary],
      routes(row).slice(1).sort(),
      fields(row).map(norm),
    ]);
    if (
      obs?.verified &&
      obs.title === norm(s.Title) &&
      obs.outcome === 'passed' &&
      obs.route === x.route &&
      hex.test(obs.facts) &&
      (!own ||
        (urlOutcome(own) === 'passed' &&
          (!own.UrlCheckOutcome || own.UrlCheckOutcome === 'passed') &&
          own.UrlCheckCheckedAt === obs.checkedAt))
    ) {
      x.matches = true;
      x.basis = digest([x.source, obs.facts]);
    }
  }
  if (permitted(r, x, history, now)) x.action = 'RESOLVED';
  else if (ref && (!exact || obs?.verified || obs?.outcome === 'confirmedInvalid' || obs?.error))
    x.blocked = true;
  return x;
}
function verifyReviews(registry, audit, history, dispatchTime, covered = false) {
  const list = audit.corrections.reviews;
  assert.equal(list.length, registry.reviewOnly.length);
  for (const [i, r] of registry.reviewOnly.entries()) {
    const x = list[i];
    assert.equal(x.watch, key(r));
    assert.equal(x.id, r.id);
    assert.equal(x.resolution, r.resolution?.sha256 ?? null);
    if (x.action === 'ABSENT') {
      assert(!x.route && !x.result);
      continue;
    }
    if (x.action === 'HOLD') {
      assert((dispatchTime === undefined || covered) && audit.conflicts.length);
      continue;
    }
    assert.equal(x.action, 'RESOLVED');
    assert(permitted(r, x, history, Date.parse(audit.asOf)), 'Unverified watch resolution');
    const d = resolution(r);
    if (dispatchTime !== undefined) {
      assert(!d.expiresAt || Date.parse(d.expiresAt) > dispatchTime);
      assert(!x.result.validThrough || Date.parse(x.result.validThrough) > dispatchTime);
    }
  }
}
module.exports = { key, review, verifyReviews, validateWatches };
