'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  os = require('node:os');
const { urlOutcome, shouldKeepReviewRow } = require('../lib/url-check-outcomes');
const { checkJobUrl, classifyUrlResult } = require('../lib/job-url-health');
const { identityFor } = require('../lib/publication-quality-review');
const { observe } = require('../lib/daily/alternates');
const { stage } = require('../lib/daily/stage');
const { rowsToCsv } = require('../lib/csv');
const { SIMPLE_PUBLIC_HEADERS: headers } = require('../lib/simple-public-export');
const outbound = require('../lib/outbound-http');
const primary = 'Apply Link',
  other = 'Additional Apply Links';
const at = '2026-12-16T12:16:10.000Z',
  policy = { version: 1, records: [] };
const title = 'Technical Writer';
function source(id, slug, loc = 'United Kingdom') {
  return {
    ATS: 'icims',
    CatalogSlug: 'example',
    RawJobId: id,
    URL: 'https://careers-example.icims.com/jobs/' + id + '/' + slug + '/job',
    CompanyKey: 'example',
    Company: 'Example',
    Title: title,
    Location: loc,
    RemoteStatus: 'Remote',
    DatePosted: '2026-12-10',
    FetchedAt: '2026-12-16T12:00:00Z',
    WriterFitScore: '88',
    EmploymentSchedule: 'Full-time',
  };
}
const a = source('12345', 'old', 'Canada'),
  b = source('12345', 'new');
const closed = {
  status: 'Bad',
  reasonCode: 'HTTP_CLOSED',
  httpStatus: 410,
  checkedAt: '2026-12-16T12:16:00Z',
};
const ok = {
  status: 'Good',
  reasonCode: 'POSTING_ROUTE',
  httpStatus: 200,
  checkedAt: closed.checkedAt,
  finalUrl: b.URL,
  detailProof: { title, id: b.RawJobId, sampleSha256: 'a'.repeat(64) },
};
function setup(t, top = [a, b], alternate = top[1]?.URL || b.URL) {
  const dir = fs.mkdtempSync(os.tmpdir() + '/routes-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (rows) =>
    fs.writeFileSync(dir + '/03_top_matches_full.csv', rowsToCsv(Object.keys(rows[0]), rows));
  save(top);
  const row = {
    ...Object.fromEntries(headers.map((h) => [h, ''])),
    Title: top[0].Title,
    Company: top[0].Company,
    [primary]: top[0].URL,
    [other]: alternate,
    Location: 'Multiple locations (2 postings): Canada; United Kingdom',
    UrlCheckStatus: 'Bad',
    UrlCheckReasonCode: 'HTTP_CLOSED',
    UrlCheckHttpStatus: 404,
    UrlCheckCheckedAt: '2026-12-16T12:15:00Z',
  };
  const checks = [Object.freeze(row)];
  return {
    dir,
    checks,
    save,
    run: async (result, changed) => {
      let count = 0;
      const observations = await observe(dir, checks, async () => {
        count++;
        return result;
      });
      if (changed) save(changed);
      return { ...stage(dir, headers, checks, policy, at, observations), count };
    },
  };
}
test('codes govern new rows even if wording changes. Old review rows retain legacy decisions', () => {
  for (const issue of ['HTTP 403', 'different language', '']) {
    assert.equal(urlOutcome({ ...closed, issue }), 'confirmedInvalid');
    assert.equal(shouldKeepReviewRow({ ...closed, reasonCode: 'REDIRECT', issue: 'HTTP 410' }, true), true);
  }
  assert.equal(urlOutcome({ UrlCheckStatus: 'Bad', UrlCheckIssue: 'HTTP 410' }), 'confirmedInvalid');
  for (const httpStatus of [403, 429, 200])
    assert.notEqual(urlOutcome({ ...closed, httpStatus }), 'confirmedInvalid');
  assert.equal(urlOutcome({ ...closed, reasonCode: 'new-code', issue: 'HTTP 410' }), 'otherInconclusive');
});
test('Unity generic 200, changed posting, EU board and an ordinary success are distinct', () => {
  const check = (src, dest) =>
    classifyUrlResult({ originalUrl: new URL(src), finalUrl: dest, ok: true, httpStatus: 200 });
  const src = 'https://unity.com/careers/positions?gh_jid=7963022';
  assert.equal(check(src, 'https://unity.com/careers/positions').reasonCode, 'GENERIC_DESTINATION');
  assert.equal(check(src, src.replace('7963022', '7921865')).reasonCode, 'CHANGED_POSTING');
  assert.equal(check(src, src).reasonCode, 'POSTING_ROUTE');
  const p = 'https://job-boards.eu.greenhouse.io/polyai/jobs/5042490101';
  assert.equal(check(p, p.replace('polyai', 'other')).reasonCode, 'CHANGED_POSTING');
  assert.equal(check(p, 'https://job-boards.eu.greenhouse.io/polyai').reasonCode, 'GENERIC_DESTINATION');
  assert.equal(check('https://example.test/a', 'https://example.test/a').reasonCode, 'PAGE_REACHED');
});
test('a 200 without both expected title and requisition cannot attest an alternate', async (t) => {
  const old = outbound.request;
  t.after(() => (outbound.request = old));
  const encode = (value) => '<script type="application/ld+json">' + JSON.stringify(value) + '</script>';
  const posting = { '@type': 'JobPosting', identifier: { value: b.RawJobId }, title, url: b.URL };
  const good = encode(posting);
  for (const sample of [
    'Jobs',
    title,
    '12345',
    title + ' 12345',
    encode([posting, posting]),
    encode({ ...posting, identifier: '123456' }),
    encode({ ...posting, url: a.URL }),
    encode({ ...posting, title: 'Other' }),
    encode({ ...posting, validThrough: '2000-01-01' }),
    good,
  ]) {
    outbound.request = async () =>
      Object.defineProperty(new Response(sample, { headers: { 'content-type': 'text/html' } }), 'url', {
        value: b.URL,
      });
    const r = await checkJobUrl(b.URL, { expectedPosting: { id: b.RawJobId, title, url: b.URL } });
    assert.equal(!!r.detailProof, sample === good);
  }
});
test('same identity uses alternate source fields, preserves original evidence and balances counts', async (t) => {
  const f = setup(t),
    r = await f.run(ok);
  assert.equal(r.count, 1);
  assert.equal(r.audit.alternates[0].action, 'KEEP_EQUIVALENT');
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].Location, b.Location);
  assert.equal(r.rows[0][primary], b.URL);
  assert.equal(r.rows[0]['Posted Date'], '2026-12-10');
  assert.equal(r.rows[0][other], '');
  assert.equal(f.checks[0][primary], a.URL);
  assert.equal(r.effective.length, 2);
  assert.equal(r.effective.filter((x) => urlOutcome(x) === 'confirmedInvalid').length, 1);
  assert.deepEqual(r.audit.conflicts, []);
});
test('a generic redirect on an alternate keeps the group in review and preserves the primary result', async t => {
  const f = setup(t);
  const original = structuredClone(f.checks);
  const response = new Response('Page not found', { status: 404 });
  Object.defineProperty(response, 'url', { value: 'https://careers-example.icims.com/jobs' });
  t.mock.method(outbound, 'request', async () => response);
  const check = await checkJobUrl(b.URL);
  const result = await f.run({ ...check, checkedAt: closed.checkedAt });
  const group = result.audit.alternates[0];
  assert.equal(group.action, 'REVIEW');
  assert.equal(result.audit.conflicts.length, 1);
  assert.equal(result.count, 1);
  assert.deepEqual(f.checks, original);
  assert.equal(group.evidence[0].outcome, 'otherInconclusive');
  assert.equal(group.evidence[0].http, 404);
});

test('independent closures clear the group while unclear, expired or mismatched evidence holds it', async (t) => {
  const f = setup(t);
  const dead = await f.run(closed);
  assert.equal(dead.rows.length, 0);
  assert.equal(dead.audit.alternates[0].action, 'ALL_INVALID');
  assert.deepEqual(dead.audit.conflicts, []);
  for (const change of [
    { detailProof: null },
    { finalUrl: a.URL },
    { checkedAt: '2026-12-16T09:00:00Z' },
    { checkedAt: '2026-12-17T12:00:00Z' },
    { httpStatus: 403 },
    { httpStatus: 429 },
    { reasonCode: 'PAGE_REACHED' },
    { reasonCode: 'CHANGED_POSTING' },
    { detailProof: { ...ok.detailProof, id: '9000' } },
    { detailProof: { ...ok.detailProof, title: 'Manager' } },
  ]) {
    const r = await f.run({ ...ok, ...change });
    assert.equal(r.audit.conflicts.length, 1);
    assert.equal(r.rows.length, 0);
  }
  const changed = await f.run(ok, [a, { ...b, Location: 'Other' }]);
  assert.equal(changed.audit.conflicts.length, 1);
});
test('PolyAI different country and ID cannot be consolidated as interchangeable aliases', async (t) => {
  const eu = (id, Location) => ({
    ...a,
    Location,
    ATS: 'greenhouse',
    Title: 'Senior Content Manager',
    Company: 'PolyAI',
    CompanyKey: 'polyai',
    RawJobId: id,
    CatalogSlug: 'polyai',
    URL: 'https://job-boards.eu.greenhouse.io/polyai/jobs/' + id,
  });
  const ca = eu('5042490101', 'Canada'),
    uk = eu('5042595101', 'United Kingdom');
  assert.notDeepEqual(identityFor(ca), identityFor(uk));
  const f = setup(t, [ca, uk]);
  for (const evidence of [
    new Map(),
    await observe(f.dir, f.checks, async () => ({
      ...ok,
      finalUrl: uk.URL,
      detailProof: { ...ok.detailProof, title: uk.Title, id: uk.RawJobId },
    })),
  ]) {
    const result = stage(f.dir, headers, f.checks, policy, at, evidence);
    assert.equal(result.audit.alternates[0].action, 'REVIEW');
    assert.equal(result.audit.conflicts.length, 1);
  }
});
test('missing or ambiguous target and duplicate observations cannot authorize route transfer', async (t) => {
  for (const top of [[a], [a, b, b], [a, { ...b, Title: 'Changed' }]]) {
    const f = setup(t, top);
    const r = await f.run(ok);
    assert.equal(r.count, 0);
    assert.equal(r.audit.conflicts.length, 1);
  }
  const f = setup(t, [a, b], b.URL + ' | ' + b.URL);
  const r = await f.run(ok);
  assert.equal(r.count, 1);
  assert.equal(r.audit.conflicts.length, 1);
});
test('no extra requests for rate limited primary or a primary without secondary links', async (t) => {
  const f = setup(t);
  const calls = await observe(
    f.dir,
    [
      { ...f.checks[0], UrlCheckHttpStatus: 429 },
      { ...f.checks[0], [other]: '' },
    ],
    async () => assert.fail('unnecessary request'),
  );
  assert.equal(calls.size, 0);
});

test('hosted Greenhouse job paths and selectors must agree', () => {
  for (const host of ['job-boards.eu.greenhouse.io', 'job-boards.greenhouse.io', 'boards.greenhouse.io']) {
    const board = 'https://' + host + '/example';
    const route = board + '/jobs/12345';
    const row = { ...a, ATS: 'greenhouse', BoardURL: board, URL: route };
    for (const suffix of ['', '/', '?gh_jid=12345']) {
      assert.equal(identityFor({ ...row, URL: route + suffix }).postingId, '12345');
    }
    for (const URLText of [
      board + '/jobs/54321?gh_jid=12345', board + '/jobs?gh_jid=12345',
      route + '?gh_jid=54321', route + '?gh_jid=12345&gh_jid=12345',
      route + '/other?gh_jid=12345',
    ]) {
      assert.equal(identityFor({ ...row, URL: URLText }), null);
      const outcome = classifyUrlResult({
        originalUrl: new URL(route), finalUrl: URLText, ok: true, httpStatus: 200,
      });
      assert.equal(outcome.reasonCode, 'UNKNOWN_DESTINATION');
      assert.equal(urlOutcome({ ...outcome, status: 'Bad', httpStatus: 200 }), 'otherInconclusive');
    }
  }
});

test('Workday equivalents require the board and full posting ID even with a verified raw ID', async (t) => {
  const old = outbound.request;
  t.after(() => (outbound.request = old));
  const workday = (board, location, suffix) => ({
    ...a,
    ATS: 'workday',
    BoardURL: 'https://example.wd5.myworkdayjobs.com/' + board,
    CatalogSlug: 'example|wd5|' + board,
    RawJobId: 'REQ123',
    Location: location,
    URL: 'https://example.wd5.myworkdayjobs.com/' + board + '/job/' + location +
      '/Technical-Writer_REQ123' + suffix,
  });
  const first = workday('careers', 'London', '-1');
  for (const [alternate, expected] of [
    [workday('careers', 'London', '-2'), 'REVIEW'],
    [workday('careers', 'London', ''), 'REVIEW'],
    [workday('careers', 'London', '-1-2'), 'REVIEW'],
    [workday('other', 'London', '-1'), 'REVIEW'],
    [workday('other', 'London', '-2'), 'REVIEW'],
    [workday('careers', 'Liverpool', '-1'), 'KEEP_EQUIVALENT'],
  ]) {
    const f = setup(t, [first, alternate]);
    const sample = '<script type="application/ld+json">' + JSON.stringify({
      '@type': 'JobPosting', identifier: alternate.RawJobId, title, url: alternate.URL,
    }) + '</script>';
    outbound.request = async (url) => {
      assert.equal(url.href, alternate.URL);
      return Object.defineProperty(new Response(sample, { headers: { 'content-type': 'text/html' } }),
        'url', { value: alternate.URL });
    };
    const seen = await observe(f.dir, f.checks, async (url, expectedPosting) => {
      const result = await checkJobUrl(url, { expectedPosting });
      assert.equal(result.detailProof?.id, first.RawJobId);
      return { ...result, checkedAt: closed.checkedAt };
    });
    assert.equal(seen.size, 1);
    const r = stage(f.dir, headers, f.checks, policy, at, seen);
    assert.equal(r.audit.alternates[0].action, expected, alternate.URL);
    assert.equal(r.audit.alternates[0].evidence[0].outcome, 'passed');
    assert.equal(f.checks[0][primary], first.URL);
    assert.equal(f.checks[0][other], alternate.URL);
    if (expected === 'REVIEW') {
      assert.equal(r.rows.length, 0);
      assert.equal(r.audit.conflicts.length, 1);
    } else {
      assert.deepEqual(r.audit.conflicts, []);
      assert.equal(r.rows[0][primary], alternate.URL);
      assert.equal(r.rows[0].Location, alternate.Location);
    }
  }
});
