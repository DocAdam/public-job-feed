'use strict';
const { test } = require('node:test');
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  os = require('node:os');
const { rowsToCsv } = require('../lib/csv');
const { sha } = require('../lib/fixture-trend-contract');
const { identity, evaluate } = require('../lib/daily/policy');
const { scope } = require('../lib/daily/supervise');
const { collection, digest, windowMs } = require('../lib/daily/correction-evidence');
const { migrate, validateAudit, report, prior, format } = require('../lib/daily/corrections');
const asOf = '2030-01-02T15:00:00.000Z',
  now = Date.parse(asOf);
const url = 'https://fixture.icims.com/jobs/123/writer/job?hub=10';
const source = {
  Title: 'Technical Writer',
  Company: 'Fixture',
  CompanyKey: 'fixture',
  CatalogSlug: 'fixture',
  RawJobId: '123',
  ATS: 'icims',
  URL: url,
  Location: 'Town',
  RemoteStatus: 'Unknown',
  RawLocation: 'Town',
};
const row = {
  Title: source.Title,
  Company: source.Company,
  'Apply Link': url,
  'Additional Apply Links': '',
  Location: 'Town',
  'Work Arrangement': 'Unknown',
};
const good = (u = url) => ({
  status: 'Good',
  checkedAt: asOf,
  reasonCode: 'POSTING_ROUTE',
  httpStatus: 200,
  finalUrl: u,
});
const page = (obj = {}) =>
  '<title>Technical Writer | Example</title><h1>Technical Writer</h1>Job ID 2029-123 <dt>Worksite Arrangement</dt><dd>On-site</dd><script type="application/ld+json">' +
  JSON.stringify({
    '@type': 'JobPosting',
    title: source.Title,
    url,
    identifier: '123',
    hiringOrganization: { name: 'Fixture Inc' },
    jobLocation: { address: { addressLocality: 'Town', addressCountry: 'US' } },
    description: 'Write help.',
    ...obj,
  }) +
  '</script>';
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + '/gdj-evidence-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  function save(name, value) {
    const reference = dir + '/' + name,
      b = typeof value === 'string' ? value : JSON.stringify(value);
    fs.writeFileSync(reference, b, { flag: 'wx', mode: 0o600 });
    return { reference, sha256: sha(b) };
  }
  const proof = save('original', page());
  const rule = {
    action: 'display',
    identity: identity(source),
    title: source.Title,
    catalogs: [['fixture', 'fixture']],
    urls: [url],
    preferred: url,
    reason: 'Verified worksite',
    inputs: [['Town', 'Unknown']],
    output: ['Town', 'Onsite'],
    provenance: [proof],
    reviewedAt: '2029-11-01T00:00:00Z',
    expiresAt: '2029-11-02T00:00:00Z',
  };
  const old = { version: 1, records: [rule] },
    original = save('v1', old);
  const authority = save('authority', {
    scope: format,
    mode: 'evidence-required',
    originalSha256: original.sha256,
    decisions: [digest(rule)],
  });
  const arg = {
    original,
    authority,
    sourceCsv: save('source', rowsToCsv(Object.keys(source), [source])),
    documents: [[{ page: 0 }]],
  };
  const registry = migrate(arg);
  async function input(html = page()) {
    let requests = 0;
    const c = collection(
      registry,
      async (u, o) => {
        requests++;
        o.captureEvidence(html, true);
        return good(u);
      },
      () => now,
    );
    await c.primary(url);
    const context = await c.finish([row]);
    assert.equal(requests, 1);
    context.history = { parent: null, items: [] };
    const check = {
      ...row,
      UrlCheckStatus: 'Good',
      UrlCheckOutcome: 'passed',
      UrlCheckCheckedAt: asOf,
      UrlCheckHttpStatus: 200,
      UrlCheckReasonCode: 'POSTING_ROUTE',
    };
    return {
      asOf,
      policy: structuredClone(registry),
      checks: [check],
      rows: [{ ...row }],
      top: [{ ...source }],
      context,
    };
  }
  return { dir, save, registry, rule, old, proof, arg, input };
}
const item = (x) => x.audit.corrections.items[0];
const hold = (arg) => {
  const result = evaluate(arg);
  assert.equal(item(result).action, 'HOLD');
  assert.equal(result.audit.changes.length, 0);
  assert(result.audit.conflicts.length > 0);
  return result;
};
test('reuse requires explicit standing scope and fresh evidence. Input dates and unrelated HTML are immaterial', async (t) => {
  const { input, registry, arg, old } = setup(t);
  const data = await input(
    '<aside>Other changes</aside>' +
      page({ description: 'New benefits.', datePosted: '2029-12-30' }).replace('On-site', '  ON SITE  '),
  );
  data.top[0].FetchedAt = asOf;
  data.top[0].Title = ' Technical   Writer';
  const result = evaluate(data);
  assert.equal(item(result).action, 'REUSE');
  assert.equal(report(result.audit).repeatApprovalsAvoided, 1);
  assert.equal(result.rows[0]['Work Arrangement'], 'Onsite');
  assert.equal(data.rows[0]['Work Arrangement'], 'Unknown');
  validateAudit(registry, result.audit, data.context.history, now);
  assert.equal(evaluate({ ...data, policy: old }).audit.changes.length, 0);
  assert.throws(() => migrate({ ...arg, authority: arg.original }));
  assert.throws(() => migrate({ ...arg, sourceCsv: { ...arg.sourceCsv, sha256: '0'.repeat(64) } }));
});
test('changed identity, title, company, location, arrangement, route, duplicate, missing primary or conflicting checks fail closed', async (t) => {
  const { input } = setup(t);
  const base = await input();
  for (const change of [
    (x) => (x.top[0].RawJobId = '777'),
    (x) => (x.top[0].Title = 'Editor'),
    (x) => (x.top[0].Company = 'Other'),
    (x) => (x.top[0].RawLocation = 'Elsewhere'),
    (x) => (x.top[0].RemoteStatus = 'Remote'),
    (x) => (x.top[0].URL += '&changed=1'),
    (x) => (x.rows[0]['Additional Apply Links'] = 'https://other.invalid/'),
    (x) => (x.rows[0].Location = 'Texas'),
    (x) => x.top.push(x.top[0]),
    (x) => x.rows.push(x.rows[0]),
    (x) => x.checks.push(x.checks[0]),
    (x) => (x.checks = []),
    (x) => (x.checks[0].UrlCheckOutcome = 'confirmedInvalid'),
    (x) => (x.checks[0].UrlCheckStatus = 'Bad'),
    (x) => x.context.observations.clear(),
    (x) => (x.context.observations.get(url).checkedAt = '2029-12-15T00:00:00Z'),
    (x) => (x.policy.records[0].expiresAt = asOf),
    (x) => (x.policy.records[0].revoked = true),
  ]) {
    const x = structuredClone(base);
    change(x);
    hold(x);
  }
});
test('material page changes and contradictory, stale, missing or expired evidence cannot silently renew', async (t) => {
  const { input, proof } = setup(t);
  for (const body of [
    page({ hiringOrganization: { name: 'Other' } }),
    page({ jobLocationType: 'TELECOMMUTE' }),
    page({ description: 'Work from home.' }),
    page({ url: url + 'x' }),
    page({ title: 'Another' }),
    page({ validThrough: asOf }),
    page().replace('2029-123', '2029-124'),
    page().replace('On-site', 'Hybrid'),
    page() + page(),
    '',
  ]) {
    hold(await input(body));
  }
  fs.writeFileSync(proof.reference, 'changed');
  hold(await input());
});
test('retirement persists in the candidate chain and a reverted input requires review', async (t) => {
  const { input, dir, save, registry } = setup(t);
  const data = await input();
  data.top[0].RemoteStatus = 'Onsite';
  data.rows[0]['Work Arrangement'] = 'Onsite';
  const result = evaluate(data);
  assert.equal(item(result).action, 'RETIRE');
  assert.equal(report(result.audit).retired, 1);
  validateAudit(registry, result.audit, data.context.history, now);
  const day = '2030-01-02';
  fs.mkdirSync(dir + '/' + day, { mode: 0o700 });
  const req = save(day + '/request.json', { day }),
    candidate = save(day + '/candidate.json', { audit: result.audit });
  save(day + '/done.json', { request: req.sha256, candidate: candidate.sha256 });
  const history = prior({ state: dir });
  assert.equal(history.parent, candidate.sha256);
  data.context.history = history;
  assert.equal(item(evaluate(data)).action, 'RETIRED');
  const original = await input();
  original.context.history = history;
  hold(original);
  fs.appendFileSync(candidate.reference, ' ');
  assert.throws(() => prior({ state: dir }));
});
test('absent or closed posting cannot reopen on the same approval. A transient gap can recover', async (t) => {
  const { input } = setup(t);
  const x = await input();
  const absent = evaluate({ ...x, rows: [], checks: [], top: [] });
  assert.equal(item(absent).action, 'ABSENT');
  x.context.history.items = [item(absent)];
  assert(item(hold(x)).reasons.includes('reopened'));
  const closed = await input();
  closed.context.observations.set(url, { error: 'closed' });
  x.context.history.items = [item(hold(closed))];
  hold(x);
  const gap = await input();
  gap.context.observations.clear();
  x.context.history.items = [item(hold(gap))];
  assert.equal(item(evaluate(x)).action, 'REUSE');
});
test('a transient failure gets one bounded retry. Rate limits and redirects stay unresolved', async (t) => {
  const { registry } = setup(t);
  for (const status of ['Timeout', 'Rate Limited', 'Policy Rejected', 'Good']) {
    let n = 0;
    const c = collection(
      registry,
      async (u, o) => {
        n++;
        if (n === 1 && status !== 'Good') return { status, checkedAt: asOf };
        o.captureEvidence(page(), status !== 'Good');
        return good();
      },
      () => now,
      async () => {},
    );
    await Promise.all([c.primary(url), c.primary(url)]);
    const r = await c.finish([row]);
    assert.equal(n, status === 'Timeout' ? 2 : 1);
    assert.equal(Boolean(r.observations.get(url).facts), status === 'Timeout');
    assert.equal(r.metrics.retries, n - 1);
  }
});
test('an exact iframe supplies missing structured facts once. Diagnostic redaction never confirms a redirect', async (t) => {
  const { registry } = setup(t);
  const seen = [];
  const c = collection(
    registry,
    async (u, o) => {
      seen.push(u);
      o.captureEvidence(u === url ? '<iframe src="' + url + '&amp;in_iframe=1"></iframe>' : page(), true);
      return { ...good(u), finalUrl: 'https://fixture.icims.com/jobs/123/writer/job?[redacted]' };
    },
    () => now,
  );
  await c.primary(url);
  const obs = await c.finish([row]);
  assert.deepEqual(seen, [url, url + '&in_iframe=1']);
  assert.equal(obs.observations.get(url).facts, registry.records[0].routes[0].facts);
});
test('dispatch verifies the pin, full output, proof, history and age. No generated authority', async (t) => {
  const { input, registry, save, dir } = setup(t);
  const data = await input(),
    a = evaluate(data).audit;
  const check = (audit, time = now) => validateAudit(registry, audit, data.context.history, time);
  for (const change of [
    (x) => (x.changes[0].after[0] = 'Other'),
    (x) => (x.changes[0].routes = []),
    (x) => (x.corrections.items[0].evidence[0].facts = 'fake'),
    (x) => (x.corrections.parent = 'x'),
    (x) => (x.corrections.items = []),
    (x) => delete x.corrections,
    (x) => x.changes.push({ ...x.changes[0], action: 'withhold' }),
  ]) {
    const x = structuredClone(a);
    change(x);
    assert.throws(() => check(x));
  }
  assert.throws(() => check(a, now + windowMs + 1));
  const keys = { packageId: 'fixture', handoffId: 'id', manifestSha256: 'manifest' };
  const candidate = { ...keys, state: 'QUALITY_REVIEW_REQUIRED', audit: a };
  const plan = {
    ...keys,
    step: 'prepare',
    approvedBy: 'owner',
    state: 'approved',
    approvedAt: '2020-01-01T00:00:00Z',
    expiresAt: '2050-01-01T00:00:00Z',
    candidateSha256: 'hash',
    review: {
      quality: save('quality', {
        ...keys,
        recordType: 'publication-quality-decision',
        decidedBy: 'owner',
        decisionState: 'accepted-exceptions',
        scope: 'exact-package-and-handoff-only',
        exceptions: [],
      }),
    },
  };
  const config = { state: dir, policy: save('v2', registry) };
  t.mock.method(Date, 'now', () => now);
  scope(plan, 'prepare', candidate, 'hash', config);
  assert.throws(() => scope(plan, 'prepare', candidate, 'other', config));
  assert.throws(() => scope({ ...plan, expiresAt: asOf }, 'prepare', candidate, 'hash', config));
  assert.throws(() => scope(plan, 'prepare', candidate, 'hash'));
});
test('distinct grouped postings receive independent checks. A second ID cannot borrow the first result', async () => {
  const urls = ['101', '102'].map((id) => 'https://job-boards.eu.greenhouse.io/fixture/jobs/' + id);
  const reviewOnly = urls.map((u, i) => ({
    id: String(101 + i),
    ats: 'greenhouse',
    company: 'fixture',
    urls: [u],
  }));
  const seen = [];
  const capture = collection(
    { records: [], reviewOnly },
    async (u, o) => {
      seen.push(u);
      o.captureEvidence(page({ url: u, identifier: '101' }), true);
      return good(u);
    },
    () => now,
  );
  await capture.primary(urls[0]);
  const observations = (await capture.finish([{ 'Apply Link': urls[0], 'Additional Apply Links': urls[1] }]))
    .observations;
  assert.deepEqual(seen, urls);
  assert(observations.get(urls[0]).verified);
  assert(!observations.get(urls[1]).verified);
});
test('Workday evidence accepts the reviewed Canadian Solar and eStorage site spellings', async () => {
  for (const [site, posting] of [
    ['CanadianSolar', 'Writer_10001601-1'],
    ['eStorage', 'Writer_10001601'],
  ]) {
    const host = 'https://canadiansolar.wd5.myworkdayjobs.com';
    const board = site.toLowerCase();
    const path = '/job/Town/' + posting;
    const s = {
      ...source,
      ATS: 'workday',
      RawJobId: '10001601',
      CatalogSlug: 'canadiansolar|wd5|' + board,
      URL: host + '/' + board + path,
    };
    const detail = {
      title: s.Title,
      location: 'Town',
      externalUrl: host + '/' + site + path,
      remoteType: 'Hybrid',
      jobReqId: s.RawJobId,
      jobPostingSiteId: site,
      jobPostingId: posting,
    };
    async function observe(patch = {}) {
      const capture = collection(
        { records: [{ routes: [s] }], reviewOnly: [] },
        async (u, opts) => {
          const body = u === s.URL
            ? page({ identifier: { value: s.RawJobId }, url: s.URL })
            : JSON.stringify({ jobPostingInfo: { ...detail, ...patch } });
          opts.captureEvidence(body, true);
          return good(u);
        },
        () => now,
      );
      const { observations } = await capture.finish([{ ...row, 'Apply Link': s.URL }]);
      return observations.get(s.URL);
    }
    const exact = await observe({ externalUrl: s.URL });
    assert(exact.facts);
    const matched = await observe();
    assert.equal(matched.facts, exact.facts, site);
    assert.equal(matched.route, sha(s.URL));
    for (const patch of [
      { jobReqId: '10001602' },
      { jobPostingSiteId: board },
      { jobPostingSiteId: undefined },
      { jobPostingId: posting + '-2' },
      { jobPostingId: undefined },
      { externalUrl: detail.externalUrl.replace('wd5', 'wd2') },
      { externalUrl: detail.externalUrl.replace('canadiansolar.', 'other.') },
      { externalUrl: detail.externalUrl.replace('/Town/', '/town/') },
      { externalUrl: detail.externalUrl.replace(site, site.toUpperCase()) },
      { externalUrl: detail.externalUrl + '?source=test' },
      { externalUrl: detail.externalUrl + '#apply' },
      { externalUrl: detail.externalUrl + '-2', jobPostingId: posting + '-2' },
    ]) {
      assert((await observe(patch)).error, JSON.stringify(patch));
    }
  }
});

test('each Workday route needs the exact requisition, displayed location and arrangement', async () => {
  const s = {
    ...source,
    ATS: 'workday',
    RawJobId: '10001601',
    CatalogSlug: 'fixture|wd5|fixture',
    URL: 'https://fixture.wd5.myworkdayjobs.com/fixture/job/Town/Writer_10001601',
  };
  const board = page({ identifier: { value: s.RawJobId }, url: s.URL, jobLocationType: 'TELECOMMUTE' });
  const registry = { records: [{ routes: [s] }], reviewOnly: [] };
  async function run(patch = {}) {
    const seen = [];
    const c = collection(
      registry,
      async (u, o) => {
        seen.push(u);
        const jobPostingInfo = {
          title: s.Title,
          location: 'Town',
          externalUrl: s.URL,
          remoteType: 'Hybrid',
          jobReqId: s.RawJobId,
          ...patch,
        };
        o.captureEvidence(u === s.URL ? board : JSON.stringify({ jobPostingInfo }), true);
        return good(u);
      },
      () => now,
    );
    await c.primary(s.URL);
    const r = await c.finish([{ ...row, 'Apply Link': s.URL }]);
    assert.equal(r.metrics.additionalRequests, 1);
    assert.equal(
      seen[1],
      'https://fixture.wd5.myworkdayjobs.com/wday/cxs/fixture/fixture/job/Town/Writer_10001601',
    );
    return r.observations.get(s.URL);
  }
  const ok = await run();
  assert(ok.facts);
  assert.notEqual((await run({ remoteType: 'Remote' })).facts, ok.facts);
  for (const patch of [
    { location: 'Other' },
    { jobReqId: '123' },
    { externalUrl: url },
    {
      externalUrl: s.URL.replace('/fixture/', '/Fixture/'),
      jobPostingSiteId: 'Fixture',
      jobPostingId: 'Writer_10001601',
    },
  ]) assert((await run(patch)).error);
});
test('administrative qualifications are unrelated. Required office attendance changes a decision', async (t) => {
  const { input } = setup(t);
  assert.equal(
    item(evaluate(await input(page({ description: 'A diploma in office administration is preferred.' }))))
      .action,
    'REUSE',
  );
  hold(await input(page({ description: 'Office attendance is mandatory.' })));
});

function watched(id = '900') {
  const u = 'https://fixture.icims.com/jobs/' + id + '/analyst/job';
  const r = { id, ats: 'icims', company: 'fixture', urls: [u], reason: 'Check title and arrangement' };
  const s = { ...source, RawJobId: id, URL: u };
  const view = { ...row, 'Apply Link': u };
  const html = (fields = {}) => page({ identifier: id, url: u, ...fields }).replace('2029-123', '2029-' + id);
  return { r, s, u, view, html };
}
async function observeWatch(data, w, body = w.html()) {
  const watcher = collection(
    data.policy,
    async (u, o) => {
      assert.equal(u, w.u);
      o.captureEvidence(body, true);
      return good(u);
    },
    () => now,
  );
  const observed = (await watcher.finish([w.view])).observations.get(w.u);
  data.context.observations.set(w.u, observed);
}
async function includeWatch(data, w) {
  data.policy.reviewOnly.push(w.r);
  data.rows.push(w.view);
  data.top.push(w.s);
  data.checks.push({ ...data.checks[0], ...w.view });
  await observeWatch(data, w);
}
function decide(save, data, index) {
  const r = data.policy.reviewOnly[index];
  const x = evaluate(data).audit.corrections.reviews[index];
  assert.equal(x.action, 'HOLD');
  assert(x.matches && x.basis);
  r.resolution = save('resolution-' + r.id, {
    scope: 'retain-unchanged-watch/v1',
    state: 'approved',
    approvedBy: 'owner',
    approvedAt: new Date(now - 10000).toISOString(),
    reason: 'Explicit synthetic decision for this exact posting',
    watch: x.watch,
    basis: x.basis,
    url: r.urls[0],
  });
}
test('an exact resolution survives unchanged editions without suppressing a second posting', async (t) => {
  const { input, save } = setup(t);
  const data = await input(),
    a = watched(),
    b = watched('901');
  await includeWatch(data, a);
  await includeWatch(data, b);
  assert.equal(report(evaluate(data).audit).unresolved, 2);
  decide(save, data, 0);
  let result = evaluate(data);
  assert.deepEqual(
    result.audit.corrections.reviews.map((r) => r.action),
    ['RESOLVED', 'HOLD'],
  );
  assert.equal(result.audit.conflicts.length, 1);
  assert.equal(result.audit.conflicts[0].url, b.u);
  assert.throws(() => validateAudit(data.policy, result.audit, data.context.history, now));
  decide(save, data, 1);
  result = evaluate(data);
  assert.equal(report(result.audit).resolvedWatches, 2);
  assert.equal(result.audit.conflicts.length, 0);
  assert.deepEqual(result.rows.slice(1), [a.view, b.view]);
  for (let day = 1; day <= 3; day++) {
    data.context.history = {
      parent: digest(result.audit),
      ...Object.fromEntries(['items', 'reviews', 'issues'].map((k) => [k, result.audit.corrections[k]])),
    };
    data.asOf = new Date(now + day * 86400000).toISOString();
    data.top[1].FetchedAt = data.asOf;
    await observeWatch(
      data,
      a,
      '<aside>changed benefits</aside>' + a.html({ description: 'More benefits.' }),
    );
    for (const s of data.context.observations.values()) s.checkedAt = data.asOf;
    for (const s of data.checks) s.UrlCheckCheckedAt = data.asOf;
    result = evaluate(data);
    assert.equal(result.audit.conflicts.length, 0);
    assert.equal(report(result.audit).newDecisions, 0);
    validateAudit(data.policy, result.audit, data.context.history, Date.parse(data.asOf));
  }
});
test('resolution cannot cover changed employer, work, alias, group, duplicate, stale, absent or contradictory evidence', async (t) => {
  const { input, save } = setup(t),
    data = await input(),
    w = watched();
  await includeWatch(data, w);
  decide(save, data, 0);
  const check = (x) => {
    const result = evaluate(x);
    assert.equal(result.audit.corrections.reviews[0].action, 'HOLD');
    assert.throws(() => validateAudit(x.policy, result.audit, x.context.history, now));
    return result.audit.corrections.reviews;
  };
  for (const edit of [
    (x) => (x.top[1].Company = 'Other'),
    (x) => (x.top[1].RawJobId = '888'),
    (x) => (x.top[1].Location = 'Changed'),
    (x) => x.top.push(x.top[1]),
    (x) => (x.rows[1]['Additional Apply Links'] = url),
    (x) => (x.top[1].URL += '?changed'),
    (x) => x.context.observations.delete(w.u),
    (x) => (x.context.observations.get(w.u).checkedAt = '2029-01-01'),
    (x) => (x.checks[1].UrlCheckStatus = 'Bad'),
    (x) => (x.rows[1]['Work Arrangement'] = 'Hybrid'),
  ]) {
    const x = structuredClone(data);
    edit(x);
    check(x);
  }
  for (const html of [
    w.html({ hiringOrganization: { name: 'Other' } }),
    w.html({ description: 'Must work onsite.' }),
    w.html().replace('<h1>Technical Writer', '<h1>Other'),
    w.html({ url: 'https://example.invalid/' }),
    w.html({ identifier: '999' }),
  ]) {
    const x = structuredClone(data);
    await observeWatch(x, w, html);
    const reviews = check(x);
    const back = structuredClone(data);
    back.context.history.reviews = reviews;
    check(back);
  }
  const gone = structuredClone(data);
  gone.top.pop();
  gone.rows.pop();
  gone.checks.pop();
  const absent = evaluate(gone).audit.corrections.reviews;
  assert.equal(absent[0].action, 'ABSENT');
  data.context.history.reviews = absent;
  check(data);
  fs.appendFileSync(w.r.resolution.reference, ' ');
  assert.throws(() => evaluate(data));
});
test('the profile rejects missing, substituted, public and misplaced dependencies before a request', (t) => {
  const { dir, registry, save, proof } = setup(t);
  const { policyFor } = require('../lib/daily/settings');
  const c = { state: dir, policy: save('enrolled', registry) };
  assert.deepEqual(policyFor(c), registry);
  for (const r of [c.policy, registry.original, registry.sourceCsv, registry.authority, proof]) {
    const p = r.reference;
    fs.renameSync(p, p + '.aside');
    assert.throws(() => policyFor(c));
    fs.renameSync(p + '.aside', p);
    fs.chmodSync(p, 0o644);
    assert.throws(() => policyFor(c));
    fs.chmodSync(p, 0o600);
    const bytes = fs.readFileSync(p);
    fs.appendFileSync(p, ' ');
    assert.throws(() => policyFor(c));
    fs.writeFileSync(p, bytes);
  }
  fs.mkdirSync(dir + '/unrelated', { mode: 0o700 });
  assert.throws(() => policyFor({ ...c, state: dir + '/unrelated' }));
  assert.deepEqual(policyFor(c), registry);
});
async function delayed(t, age = 0) {
  const { dir, save, input } = setup(t);
  const data = await input(),
    w = watched();
  await includeWatch(data, w);
  decide(save, data, 0);
  const first = new Date(now - age).toISOString();
  data.context.observations.get(url).checkedAt = first;
  data.checks[0].UrlCheckCheckedAt = first;
  const { audit } = evaluate(data);
  const root = dir + '/feed',
    site = dir + '/site',
    state = dir,
    day = state + '/2030-01-02';
  const { sha, file } = require('../lib/fixture-trend-contract');
  const mkdir = (name) => fs.mkdirSync(name, { mode: 0o700, recursive: true });
  mkdir(root + '/data/jobs/history');
  mkdir(site);
  mkdir(day + '/view');
  const settings = require('../lib/daily/settings');
  const receipt = save('receipt', { packageId: '20300101-0600' });
  const c = {
    root,
    state,
    site,
    mode: 'supervised',
    version: 1,
    feedRevision: 'p',
    siteRevision: 's',
    policy: save('registry', data.policy),
    baseline: save('baseline', { production: { receipt: receipt.reference, sha256: receipt.sha256 } }),
  };
  save('feed/verified-readers.json', { format: 'gdj-local-readers/v1' });
  save('feed/.gdj-daily.json', c);
  const journal = save('feed/data/jobs/history/jobs-history.duckdb.history-operation.json', { test: true });
  const current = {
    id: '20300102-0600',
    generation: 'fixture',
    journal: journal.sha256,
    upload: sha('upload'),
  };
  const member = (name, obj) => save('2030-01-02/' + name + '.json', obj);
  member('policy', { version: 2, registry: c.policy, parent: null });
  const req = member('request', {
    profileId: file(settings.profile(root)),
    revision: 'p',
    siteRevision: 's',
  });
  member('launch', { request: req.sha256, at: asOf });
  const archive = { generation: current.generation, proof: sha('backup') };
  member('backup', archive);
  member('accepted', { current, audit, run: 'fixture' });
  const view = member('view/view', { ...current, host: root, view: day + '/view', slot: 0, run: 'fixture' });
  const candidate = {
    state: 'QUALITY_REVIEW_REQUIRED',
    archive,
    generation: current.generation,
    packageId: current.id,
    previousReceipt: receipt.sha256,
    manifestSha256: sha('manifest'),
    handoffId: 'fixture',
    audit,
  };
  const sourceRef = member('candidate', candidate),
    hash = sourceRef.sha256;
  member('done', { request: req.sha256, candidate: hash, readers: view });
  const requestLog = [];
  const workflow = require('../lib/daily/workflow');
  t.mock.method(workflow, 'version', (p) => (p === root ? 'p' : 's'));
  const at = { ms: now, mode: 'ok' };
  t.mock.method(Date, 'now', () => at.ms);
  t.mock.method(require('../lib/daily/correction-evidence'), 'collection', (registry) =>
    collection(
      registry,
      async (u, opts) => {
        requestLog.push(u);
        if (at.mode === 'timeout') return { status: 'Timeout', checkedAt: new Date(at.ms).toISOString() };
        if (at.mode === 'rate')
          return { status: 'Rate Limited', httpStatus: 429, checkedAt: new Date(at.ms).toISOString() };
        const extra = at.mode === 'changed' ? { hiringOrganization: { name: 'Other' } } : {};
        opts.captureEvidence(u === url ? page(extra) : w.html(extra), true);
        return { ...good(u), checkedAt: new Date(at.ms).toISOString() };
      },
      () => at.ms,
      async () => {},
    ),
  );
  for (const [module, key] of [
    ['../lib/ordinary-refresh', 'runOrdinary'],
    ['../lib/daily/admission', 'backup'],
    ['../lib/daily/admission', 'accepted'],
    ['../lib/daily/website', 'preview'],
    ['../lib/publication-handoff', 'captureHandoff'],
  ])
    t.mock.method(require(module), key, () => assert.fail('Unrelated operation ' + key));
  const run = () => require('../lib/daily/revalidation').revalidate(c, hash);
  const dispatch = () => validateAudit(data.policy, audit, data.context.history, at.ms, { dir: day, hash });
  return { run, at, dispatch, requestLog, c, hash, day, candidate, w, sourceRef, file };
}
test('delayed dispatch checks only stale routes and cannot change the candidate, approval or import history', async (t) => {
  const x = await delayed(t);
  x.at.ms += windowMs;
  x.dispatch();
  assert.equal((await x.run()).checked, 0);
  assert.deepEqual(x.requestLog, []);
  x.at.ms += 1;
  assert.throws(x.dispatch, /Stale correction evidence/);
  await assert.rejects(require('../lib/daily/revalidation').revalidate(x.c, 'a'.repeat(64)));
  assert.deepEqual(x.requestLog, []);
  const outcome = await x.run();
  assert.equal(outcome.checked, 2);
  assert.deepEqual(x.requestLog, [url, x.w.u]);
  x.dispatch();
  assert.equal((await x.run()).checked, 0);
  x.at.ms += windowMs + 1;
  assert.equal((await x.run()).checked, 2);
  x.dispatch();
  assert.equal(x.requestLog.length, 4);
  assert.equal(x.file(x.sourceRef.reference).sha256, x.hash);
  const folder = x.day + '/correction-checks',
    names = fs.readdirSync(folder).sort();
  assert.equal(names.length, 2);
  fs.appendFileSync(folder + '/' + names[0], ' ');
  assert.throws(x.dispatch);
  await assert.rejects(x.run());
  assert.equal(x.requestLog.length, 4);
});
test('a changed employer blocks later dispatch and cannot be silently replaced', async (t) => {
  const x = await delayed(t);
  x.at.ms += windowMs + 1;
  x.at.mode = 'changed';
  await assert.rejects(x.run(), /Changed posting/);
  x.at.mode = 'ok';
  await assert.rejects(x.run(), /Changed posting/);
  const earlier = prior(x.c);
  assert(earlier.items[0].requiresDecision && earlier.reviews[0].blocked);
  assert.throws(x.dispatch, /Changed posting/);
  assert.equal(x.requestLog.length, 2);
});
test('bounded transient recovery keeps a hold until proof is complete and rate limits get no retry', async (t) => {
  const x = await delayed(t);
  x.at.ms += windowMs + 1;
  x.at.mode = 'timeout';
  await assert.rejects(x.run(), /Stale/);
  assert.equal(x.requestLog.length, 4);
  x.at.mode = 'rate';
  await assert.rejects(x.run(), /Stale/);
  assert.equal(x.requestLog.length, 6);
  x.at.mode = 'ok';
  assert.equal((await x.run()).checked, 2);
  x.dispatch();
});
test('different observation times trigger checks of only the stale correction or watch', async (t) => {
  const x = await delayed(t, 10000);
  x.at.ms += windowMs - 5000;
  assert.equal((await x.run()).checked, 1);
  assert.deepEqual(x.requestLog, [url]);
  x.dispatch();
  x.at.ms += 6000;
  assert.equal((await x.run()).checked, 1);
  assert.deepEqual(x.requestLog, [url, x.w.u]);
  x.dispatch();
});
test('missing registry input or changed capture cannot trigger a fallback refresh', async (t) => {
  const x = await delayed(t);
  x.at.ms += windowMs + 1;
  const r = JSON.parse(fs.readFileSync(x.c.policy.reference));
  fs.renameSync(r.authority.reference, r.authority.reference + '.removed');
  await assert.rejects(x.run());
  assert.equal(x.requestLog.length, 0);
  fs.renameSync(r.authority.reference + '.removed', r.authority.reference);
  fs.appendFileSync(x.sourceRef.reference, ' ');
  await assert.rejects(x.run());
  assert.equal(x.requestLog.length, 0);
});
test('a refreshed observation never extends the owner plan or changes the candidate digest', async (t) => {
  const x = await delayed(t);
  const { sha } = require('../lib/fixture-trend-contract');
  const { packageId, handoffId, manifestSha256, previousReceipt } = x.candidate;
  const quality = x.c.state + '/quality.json';
  const bytes = JSON.stringify({
    packageId,
    handoffId,
    manifestSha256,
    recordType: 'publication-quality-decision',
    decidedBy: 'owner',
    decisionState: 'accepted-exceptions',
    scope: 'exact-package-and-handoff-only',
    exceptions: [],
  });
  fs.writeFileSync(quality, bytes, { mode: 0o600, flag: 'wx' });
  const plan = {
    packageId,
    handoffId,
    manifestSha256,
    approvedBy: 'owner',
    state: 'approved',
    step: 'prepare',
    candidateSha256: x.hash,
    approvedAt: asOf,
    expiresAt: new Date(now + windowMs + 15000).toISOString(),
    review: { previousReceipt, quality: { reference: quality, sha256: sha(bytes) } },
  };
  const admit = () => scope(plan, 'prepare', x.candidate, x.hash, x.c, x.day);
  x.at.ms += windowMs + 1;
  assert.throws(admit, /Stale correction evidence/);
  await x.run();
  admit();
  assert.throws(() => scope(plan, 'prepare', x.candidate, sha('other candidate'), x.c, x.day));
  x.at.ms += 16000;
  x.dispatch();
  assert.throws(admit);
});
test('two grouped Greenhouse locations require two independent resolution records and observations', async (t) => {
  const { input, save } = setup(t),
    data = await input();
  const ids = ['5042490101', '5042595101'];
  const urls = ids.map((id) => 'https://job-boards.eu.greenhouse.io/fixture/jobs/' + id);
  const grouped = {
    ...row,
    'Apply Link': urls[0],
    'Additional Apply Links': urls[1],
    Location: 'Multiple locations',
  };
  data.rows.push(grouped);
  data.checks.push({ ...data.checks[0], ...grouped });
  for (const [i, id] of ids.entries()) {
    const u = urls[i],
      location = ['Canada', 'United Kingdom'][i];
    data.top.push({ ...source, ATS: 'greenhouse', RawJobId: id, URL: u, Location: location });
    data.policy.reviewOnly.push({
      id,
      company: 'fixture',
      ats: 'greenhouse',
      urls: [u],
      reason: 'Conflicting location',
    });
  }
  const observer = collection(
    data.policy,
    async (u, o) => {
      const i = urls.indexOf(u);
      o.captureEvidence(
        page({
          identifier: ids[i],
          url: u,
          jobLocation: {
            address: { addressLocality: ['Toronto', 'London'][i], addressCountry: ['CA', 'GB'][i] },
          },
        }),
        true,
      );
      return good(u);
    },
    () => now,
  );
  const { observations } = await observer.finish([grouped]);
  for (const [u, s] of observations) data.context.observations.set(u, s);
  decide(save, data, 0);
  const first = evaluate(data);
  assert.deepEqual(
    first.audit.conflicts.map((c) => c.url),
    [urls[1]],
  );
  decide(save, data, 1);
  const ok = evaluate(data);
  assert.deepEqual(ok.audit.conflicts, []);
  validateAudit(data.policy, ok.audit, data.context.history, now);
  data.context.observations.set(urls[1], observations.get(urls[0]));
  const held = evaluate(data);
  assert.deepEqual(
    held.audit.conflicts.map((c) => c.url),
    [urls[1]],
  );
  assert.deepEqual(held.rows[1], grouped);
});

for (const loss of [
  'final proof',
  'directory',
  'middle proof',
  'witness',
  'launch',
  'backup',
  'policy',
  'accepted',
]) {
  test('incomplete daily evidence stops before any retry after loss of ' + loss, async (t) => {
    const x = await delayed(t);
    for (let i = 0; i < 3; i++) {
      x.at.ms += windowMs + 1;
      if (i === 2) x.at.mode = 'changed';
      if (i < 2) assert.equal((await x.run()).checked, 2);
      else await assert.rejects(x.run(), /Changed posting/);
    }
    const folder = x.day + '/correction-checks';
    const names = fs.readdirSync(folder).sort();
    const witness = fs
      .readdirSync(x.day)
      .filter((n) => n.startsWith('correction-proof-'))
      .sort()
      .at(-1);
    const target =
      {
        'final proof': folder + '/' + names[2],
        directory: folder,
        'middle proof': folder + '/' + names[1],
        witness: x.day + '/' + witness,
      }[loss] || x.day + '/' + loss + '.json';
    fs.renameSync(target, x.c.state + '/omitted');
    x.at.mode = 'ok';
    x.at.ms += windowMs + 1;
    await assert.rejects(x.run(), /correction proof|ENOENT|recovery chain/);
    assert.equal(x.requestLog.length, 6);
    if (['final proof', 'directory', 'middle proof', 'witness'].includes(loss)) {
      assert.throws(x.dispatch, /correction proof/);
      assert.throws(() => prior(x.c), /correction proof/);
    }
    fs.renameSync(x.c.state + '/omitted', target);
    await assert.rejects(x.run(), /Changed posting/);
    assert.equal(x.file(x.sourceRef.reference).sha256, x.hash);
    assert.equal(x.requestLog.length, 6);
  });
}

test('a missing early day cannot be hidden by later matching candidate links', async (t) => {
  const { dir, save } = setup(t);
  let parent = null;
  for (const day of ['2030-01-02', '2030-01-03', '2030-01-04', '2030-01-05']) {
    fs.mkdirSync(dir + '/' + day, { mode: 0o700 });
    const request = save(day + '/request.json', { day });
    const candidate = save(day + '/candidate.json', { audit: { corrections: { parent, items: [] } } });
    save(day + '/done.json', { request: request.sha256, candidate: candidate.sha256 });
    parent = candidate.sha256;
  }
  assert.equal(prior({ state: dir }).parent, parent);
  fs.renameSync(dir + '/2030-01-02', dir + '/omitted');
  assert.throws(() => prior({ state: dir }), /Broken correction recovery chain/);
  fs.renameSync(dir + '/omitted', dir + '/2030-01-02');
  assert.equal(prior({ state: dir }).parent, parent);
});

test('renaming a changed last observation to its new digest cannot replace the recorded proof', async (t) => {
  const x = await delayed(t);
  x.at.ms += windowMs + 1;
  await x.run();
  const folder = x.day + '/correction-checks';
  const [name] = fs.readdirSync(folder);
  const entry = JSON.parse(fs.readFileSync(folder + '/' + name));
  entry.metrics.retries = 17;
  const replacement = JSON.stringify(entry) + '\n';
  const newName = '000001-' + sha(replacement) + '.json';
  fs.renameSync(folder + '/' + name, x.c.state + '/retained-proof');
  fs.writeFileSync(folder + '/' + newName, replacement, { mode: 0o600, flag: 'wx' });
  assert.throws(x.dispatch, /Changed correction proof receipt/);
  await assert.rejects(x.run(), /Changed correction proof receipt/);
  assert.equal(x.requestLog.length, 2);
});
test('unknown, material or missing evidence cannot be accepted as held display advice', () => {
  const { editorialHold } = require('../lib/daily/corrections');
  const item = { action: 'HOLD', material: false, reasons: ['inconclusive'] };
  assert(editorialHold(item));
  assert(!editorialHold({ ...item, material: true }));
  for (const reason of [
    'missing',
    'missing-check',
    'insufficient-or-conflicting',
    'future-unknown',
    'closed',
  ])
    assert(!editorialHold({ ...item, reasons: ['inconclusive', reason] }));
});
test('a held watch never waives the one-hour window for an applied correction', async (t) => {
  const data = await setup(t).input();
  await includeWatch(data, watched());
  const { audit } = evaluate(data);
  assert.equal(audit.corrections.items[0].action, 'REUSE');
  assert.equal(audit.corrections.reviews[0].action, 'HOLD');
  const { requireFresh } = require('../lib/daily/revalidation');
  const at = Date.parse(audit.corrections.items[0].evidence[0].checkedAt);
  requireFresh(data.policy, audit, at + windowMs);
  assert.throws(
    () => requireFresh(data.policy, audit, at + windowMs + 1),
    (e) =>
      e.code === 'STALE_CORRECTIONS' &&
      e.routes.length === 1 &&
      e.routes[0] === audit.corrections.items[0].evidence[0].route,
  );
  const forged = {
    hash: 'fixture',
    coverage: { hash: 'fixture', auditDigest: digest(audit), until: Infinity },
  };
  assert.throws(() => validateAudit(data.policy, audit, data.context.history, now, forged));
});
