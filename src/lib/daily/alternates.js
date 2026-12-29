'use strict';
// Only grouped rows whose primary just failed need additional requests.
// Keep those observations separate from the original primary CSV.
const fs = require('node:fs');
const { parseCsvRecords } = require('../csv');
const { sha } = require('../fixture-trend-contract');
const { getWorkdayPostingIdentity } = require('../ats/workday');
const { routes, identity } = require('./policy');
const { urlOutcome } = require('../url-check-outcomes');
const { buildSimplePublicRow } = require('../simple-public-export');
const { spreadsheetRows } = require('../export-validation');
const primary = 'Apply Link',
  other = 'Additional Apply Links';
function index(top) {
  const sources = new Map();
  for (const row of top) sources.set(row.URL, sources.has(row.URL) ? null : row);
  return sources;
}
function failed(checks) {
  return checks.filter((row) => row[other] && urlOutcome(row) === 'confirmedInvalid');
}
async function observe(directory, checks, run) {
  const groups = failed(checks);
  if (!groups.length) return new Map();
  const top = fs.readFileSync(directory + '/03_top_matches_full.csv');
  const sources = index(parseCsvRecords(top.toString()).rows);
  const seen = new Set(checks.map((r) => r[primary])),
    results = new Map();
  for (const row of groups) {
    for (const url of routes(row).slice(1)) {
      if (seen.has(url)) continue;
      seen.add(url);
      const s = sources.get(url);
      if (!s || !identity(s) || s.Title !== row.Title) continue;
      const check = await run(url, { url, id: s.RawJobId, title: s.Title });
      results.set(url, { check, sourceSha256: sha(JSON.stringify(s)) });
    }
  }
  return results;
}
// Workday can reuse a raw ID across boards and suffixed requisitions.
function sameWorkdayPosting(first, source) {
  const a = getWorkdayPostingIdentity(first);
  const b = getWorkdayPostingIdentity(source);
  return a && b && a.source === b.source && a.postingId === b.postingId;
}
function reconcile(top, headers, checks, observations, asOf) {
  const sources = index(top),
    decisions = [],
    extra = [],
    resolved = new Set(),
    live = new Map();
  const counts = new Map();
  for (const r of checks) for (const u of routes(r)) counts.set(u, (counts.get(u) || 0) + 1);
  for (const row of failed(checks)) {
    const first = sources.get(row[primary]),
      candidates = [],
      evidence = [];
    const primaryTime = Date.parse(row.UrlCheckCheckedAt);
    let uncertain = !(
      first &&
      identity(first) &&
      first.Title === row.Title &&
      counts.get(row[primary]) === 1
    );
    for (const url of routes(row).slice(1)) {
      const source = sources.get(url),
        result = observations.get(url),
        check = result?.check;
      const when = Date.parse(check?.checkedAt);
      const valid =
        source &&
        identity(source) &&
        source.Title === row.Title &&
        counts.get(url) === 1 &&
        result?.sourceSha256 === sha(JSON.stringify(source)) &&
        when >= primaryTime &&
        when <= Date.parse(asOf) &&
        // The ordinary package stage has a one-hour execution budget.
        Date.parse(asOf) - primaryTime <= 3600000;
      const outcome = valid ? urlOutcome(check) : 'unchecked';
      evidence.push({
        route: sha(url),
        identity: source ? identity(source) : null,
        sourceSha256: result?.sourceSha256 ?? null,
        outcome,
        reasonCode: check?.reasonCode ?? null,
        http: check?.httpStatus ?? null,
        at: check?.checkedAt ?? null,
        sampleSha256: check?.detailProof?.sampleSha256 ?? null,
      });
      if (!valid) {
        uncertain = true;
        continue;
      }
      if (
        outcome === 'confirmedInvalid' &&
        ['HTTP_CLOSED', 'EXPIRED_DESTINATION', 'CLOSED_PAGE', 'REVIEWED_DEAD'].includes(check.reasonCode)
      )
        continue;
      // Never transfer a title, country or posting across requisitions.
      if (
        outcome === 'passed' &&
        check.reasonCode === 'POSTING_ROUTE' &&
        check.httpStatus === 200 &&
        check.finalUrl === source.URL &&
        check.detailProof?.id === source.RawJobId &&
        check.detailProof.title === source.Title &&
        /^[0-9a-f]{64}$/.test(check.detailProof.sampleSha256) &&
        first &&
        identity(first) === identity(source) &&
        first.CompanyKey === source.CompanyKey &&
        (source.ATS !== 'workday' || sameWorkdayPosting(first, source)) &&
        (source.ATS !== 'greenhouse' || first.CatalogSlug === source.CatalogSlug)
      ) {
        candidates.push({ source, check });
      } else uncertain = true;
    }
    let action = 'REVIEW';
    if (evidence.length && !uncertain && !candidates.length) action = 'ALL_INVALID';
    if (evidence.length && !uncertain && candidates.length === 1) {
      const { source, check } = candidates[0];
      const [out] = spreadsheetRows(
        headers,
        [buildSimplePublicRow(source, asOf)],
        '01_good_documentation_jobs.csv',
      );
      if (out[primary] === source.URL && out.Title === row.Title && out.Location && !out[other]) {
        action = 'KEEP_EQUIVALENT';
        const observed = {
          ...out,
          UrlCheckReasonCode: check.reasonCode,
          UrlCheckStatus: check.status,
          UrlCheckHttpStatus: check.httpStatus,
          UrlCheckCheckedAt: check.checkedAt,
          UrlCheckOk: 'Yes',
        };
        extra.push(observed);
        live.set(observed, check);
      }
    }
    if (action !== 'REVIEW') resolved.add(row);
    decisions.push({
      primary: sha(row[primary]),
      identity: first ? identity(first) : null,
      action,
      evidence,
    });
  }
  return { extra, live, resolved, decisions };
}
module.exports = { observe, reconcile };
