'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { randomUUID } = require('node:crypto');
const { evaluate, identity, routes } = require('../lib/daily/policy');
const { plan, chicago, days } = require('../lib/daily/workflow');
const { link, continuity, idle } = require('../lib/daily/admission');
const { scope } = require('../lib/daily/supervise');
const { promote, upload } = require('../lib/daily/publication');
const { requisitionLocation, detectWorkArrangement } = require('../lib/work-arrangement');
const { record } = require('../lib/fixture-trend-contract');
const at = '2026-12-15T19:00:00Z',
  url = 'https://careers-usap.icims.com/jobs/19066/information-security-architect/job';
const alias = 'https://careers-usap.icims.com/jobs/19066/consultant---information-technology/job';
const source = {
  URL: url,
  ATS: 'icims',
  RawJobId: '19066',
  Title: 'Information Security Architect',
  CatalogSlug: 'careers-usap',
  CompanyKey: 'careersusap',
};
const other = { ...source, URL: alias, CatalogSlug: 'usap', CompanyKey: 'usap' };
const publicRow = (s) => ({
  Title: s.Title,
  'Apply Link': s.URL,
  'Additional Apply Links': '',
  Location: "'2026-19066",
  'Work Arrangement': 'Unknown',
});
const display = {
  identity: identity(source),
  title: source.Title,
  action: 'display',
  urls: [url, alias],
  preferred: url,
  catalogs: [
    [source.CatalogSlug, source.CompanyKey],
    [other.CatalogSlug, other.CompanyKey],
  ],
  reason: 'Reviewed alias',
  inputs: [["'2026-19066", 'Unknown']],
  output: ['US-Remote', 'Remote'],
  reviewedAt: '2026-12-13T20:00:00Z',
  expiresAt: '2026-12-18T20:00:00Z',
  provenance: [{ reference: 'test', sha256: '1'.repeat(64) }],
};
function apply(top, rule = display, overrides = {}) {
  const rows = top.map(publicRow);
  return evaluate({
    top,
    rows,
    checks: rows.map((row) => ({
      ...row,
      UrlCheckStatus: 'Bad',
      UrlCheckIssue: 'HTTP 403',
      UrlCheckCheckedAt: at,
    })),
    policy: { version: 1, records: [rule] },
    asOf: at,
    ...overrides,
  });
}
test('reviewed aliases survive catalog swaps and a single remaining route', () => {
  for (const top of [
    [source, other],
    [
      { ...source, URL: alias },
      { ...other, URL: url },
    ],
    [other],
  ]) {
    const result = apply(top);
    assert.deepEqual(result.audit.conflicts, []);
    assert.equal(result.rows.length, 1);
    assert.deepEqual(routes(result.rows[0]).sort(), top.map((s) => s.URL).sort());
    assert.equal(result.rows[0].Location, 'US-Remote');
  }
});
test('expired, conflicting, ambiguous and changed evidence cannot authorize a merge', () => {
  for (const patch of [
    { Title: 'Changed' },
    { RawJobId: '123' },
    { CompanyKey: 'wrong' },
    { CatalogSlug: 'other' },
    { URL: alias + '?unreviewed=1' },
  ]) {
    const result = apply([source, { ...other, ...patch }]);
    assert.equal(result.rows.length, 2);
    assert(result.audit.conflicts.length);
  }
  assert(apply([source], display, { asOf: display.expiresAt }).audit.conflicts.length);
  assert(
    apply([source], display, { rows: [{ ...publicRow(source), Location: 'Oregon' }] }).audit.conflicts.length,
  );
  assert(apply([source, source]).audit.conflicts.length);
  assert.throws(() => apply([source], display, { policy: { version: 1, records: [display, display] } }));
});
test('a saved invalid route stays withheld on 403 or 429. A generic 200 needs review', () => {
  const s = {
    URL: 'https://job-boards.greenhouse.io/radixark/jobs/4087910009',
    ATS: 'greenhouse',
    CompanyKey: 'radixark',
    CatalogSlug: 'radixark',
    RawJobId: '4087910009',
    Title: 'API Engineer',
  };
  const rule = {
    ...display,
    identity: identity(s),
    preferred: s.URL,
    urls: [s.URL],
    title: s.Title,
    action: 'invalid-route',
    catalogs: [[s.CatalogSlug, s.CompanyKey]],
  };
  for (const http of [403, 429, 200]) {
    const checks = [
      {
        ...publicRow(s),
        UrlCheckStatus: http === 200 ? 'Good' : 'Bad',
        UrlCheckHttpStatus: http,
        UrlCheckCheckedAt: at,
      },
    ];
    const result = apply([s], rule, { checks });
    if (http === 200) assert(result.audit.conflicts.length);
    else assert.equal(result.rows.length, 0);
    assert(!result.audit.changes.some((x) => x.action === 'closed'));
  }
  const grouped = { ...publicRow(s), 'Additional Apply Links': alias };
  assert(apply([s], rule, { rows: [grouped] }).audit.conflicts.length);
});
test('Workday requires the posting suffix and matching catalog', () => {
  const s = {
    ATS: 'workday',
    CompanyKey: 'canadiansolar',
    CatalogSlug: 'canadiansolar|wd5|estorage',
    Title: 'Technical Writer Intern',
    RawJobId: '10001601',
    URL: 'https://canadiansolar.wd5.myworkdayjobs.com/estorage/job/Kitchener-ON/Technical-Writer-Intern_10001601',
  };
  assert(identity(s));
  assert.equal(identity({ ...s, RawJobId: 'Kitchener' }), null);
  assert.equal(identity({ ...s, CatalogSlug: 'other' }), null);
});
test('requisition display guard leaves real location labels and source fields intact', () => {
  const providers = {
    ashby: 'Canada | United States',
    greenhouse: 'Remote, Canada; Remote, Poland; Remote, United Kingdom; Remote, United States',
    lever: 'Massachusetts - Boston',
    workday: 'Remote/Nationwide, USA',
    bamboohr: 'Atlanta, Georgia',
    icims: 'US-IL-Chicago',
  };
  for (const [ATS, Location] of Object.entries(providers)) assert(!requisitionLocation(Location, { ATS }));
  assert(requisitionLocation('2026-16272', { ATS: 'icims' }));
  const row = Object.freeze(publicRow(source));
  const result = apply([source], display, { rows: [row], policy: { version: 1, records: [] } });
  assert.equal(result.rows[0].Location, '');
  assert.equal(result.audit.conflicts.length, 1);
  assert.equal(row.Location, "'2026-19066");
  for (const Location of ['Remote (US)', 'Remote - United States'])
    assert.equal(detectWorkArrangement({ Location }).USRemoteEligible, true);
  assert.equal(detectWorkArrangement({ Location: 'Hybrid (City, ST)' }).WorkArrangement, 'Hybrid');
  assert.notEqual(detectWorkArrangement({ Location: 'EMEA' }).USRemoteEligible, true);
});
test('calendar, duplicate and interrupted requests fail closed', () => {
  const p = {
    today: '2026-12-15',
    action: 'run',
    days: [],
    base: { id: '20261214-0605' },
    published: '20261214-0605',
  };
  assert.equal(chicago('2026-12-16T05:59:59Z'), p.today);
  assert.equal(plan(p), 'COLLECT');
  assert.equal(plan({ ...p, base: { id: '20261215-0809' }, published: '20261215-0809' }), 'DUPLICATE');
  const active = { ...p, days: [{ day: p.today, done: false }] };
  assert.equal(plan(active), 'RECOVERY_REQUIRED');
  assert.equal(plan({ ...active, action: 'recover' }), 'RESUME');
  assert.throws(() => plan({ ...p, published: '20261215-1206' }));
  assert.throws(() => plan({ ...active, today: '2026-12-14' }));
});
test('owner locks, incomplete records and damaged receipts are preserved', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gdj-test-'));
  for (const n of ['operation.release', 'operation.lock']) {
    record(root + '/' + n, {});
    assert.throws(() => idle(root));
    assert(fs.existsSync(root + '/' + n));
  }
  const d = root + '/2026-12-14';
  fs.mkdirSync(d);
  assert(!days(root)[0].done);
  record(d + '/done.json', {});
  assert.throws(() => days(root));
});
test('backup-only must match and cannot import or substitute a local proof', () => {
  const current = { database: 'abc', generation: randomUUID(), id: '20261215-0809' };
  const daily = {
    History: 'PASS',
    RunId: randomUUID(),
    Backup: 'FAILED',
    LatestSnapshot: current.id,
    GeneratedAt: '2000-01-01T00:00:00Z',
  };
  const recovery = {
    ...daily,
    Mode: 'BACKUP_ONLY',
    GeneratedAt: '2000-01-01T00:00:00.001Z',
    Warnings: [],
    RunId: randomUUID(),
    Imported: 0,
    Generation: current.generation,
    DatabaseHash: current.database,
    Backup: 'PASS',
    LastVerified: {
      status: 'PASS',
      generation: current.generation,
      databaseHash: current.database,
      snapshot: current.id,
      verifiedAt: daily.GeneratedAt,
    },
  };
  assert.equal(link(current, daily, recovery), recovery.LastVerified);
  for (const patch of [
    { GeneratedAt: daily.GeneratedAt },
    { Imported: 1 },
    { scope: 'LOCAL_ONLY' },
    { Generation: 'other' },
    { LastVerified: { ...recovery.LastVerified, snapshot: '20261214-0605' } },
    { Simulation: true },
  ])
    assert.throws(() => link(current, daily, { ...recovery, ...patch }));
});
test('reject lost or unresolved continuity', () => {
  const c = {
    version: 1,
    base_generation: randomUUID(),
    timeline_sha256: '0'.repeat(64),
    mapped: 9681,
    unresolved: 0,
  };
  const v = { status: 'passed', format: 'v2', errors: [], pending_snapshots: [], continuity: c };
  assert.deepEqual(continuity(v, c), c);
  for (const patch of [{ unresolved: 1 }, { mapped: 9680 }, { timeline_sha256: '1'.repeat(64) }])
    assert.throws(() => continuity({ ...v, continuity: { ...c, ...patch } }, c));
  assert.throws(() => continuity({ ...v, continuity: null }));
});
test('no live operations without scoped owner decision, no blind retry', async () => {
  assert.throws(() => scope({}, 'upload', { audit: { conflicts: [] } }, 'x'));
  const calls = [];
  const api = {
    upload: async () => {
      calls.push('upload');
      return { state: 'upload-outcome-uncertain' };
    },
    promote: async () => {
      calls.push('promote');
      return { state: 'promotion-outcome-uncertain' };
    },
    reconcilePromotion: async () => {
      calls.push('reconcile');
      return { state: 'promotion-outcome-uncertain' };
    },
  };
  await assert.rejects(upload(api, 'id'));
  await assert.rejects(promote(api, 'id'));
  assert.deepEqual(calls, ['upload', 'promote', 'reconcile']);
});
test('an unknown accepted generation blocks collection and recovery even on the next day', () => {
  const base = { id: '20261215-0809', generation: randomUUID() };
  for (const action of ['run', 'status', 'recover'])
    for (const today of ['2026-12-15', '2026-12-16']) {
      const request = { action, today, base, published: '20261213-2200' };
      for (const days of [
        [],
        [{ day: '2026-12-14', done: true, packageId: '20261214-0605' }],
        [{ day: '2026-12-15', done: true, packageId: base.id, generation: randomUUID() }],
      ])
        assert.equal(plan({ ...request, days }), 'RECOVERY_REQUIRED');
    }
});
test('recover successful external steps without repeating a mutation', async () => {
  const { resume } = require('../lib/daily/publication');
  for (const [state, expected] of Object.entries({
    'version-upload-intended': ['identify', 'hosted'],
    'upload-outcome-uncertain': ['identify', 'hosted'],
    'uploaded-version-identified': ['hosted'],
    'hosted-version-verified': [],
    'promotion-intended': ['observe', 'verify', 'finish'],
    'promotion-outcome-uncertain': ['observe', 'verify', 'finish'],
    'deployment-observed': ['verify', 'finish'],
    'production-deployment-verified': ['finish'],
    'publication-completed': [],
  })) {
    const calls = [];
    const next = (name, state) => async () => {
      calls.push(name);
      return { state };
    };
    await resume(
      {
        read: async () => [{ state }],
        reconcileUpload: next('identify', 'uploaded-version-identified'),
        hosted: next('hosted', 'hosted-version-verified'),
        reconcilePromotion: next('observe', 'deployment-observed'),
        verifyProduction: next('verify', 'production-deployment-verified'),
        complete: next('finish', 'publication-completed'),
      },
      'id',
    );
    assert.deepEqual(calls, expected);
  }
  await assert.rejects(resume({ read: async () => [{ state: 'failed-and-requires-reconciliation' }] }, 'id'));
});
test('reject a changed candidate or a conflict removed from the audit', () => {
  const { checkCandidate } = require('../lib/daily/website');
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gdj-audit-')),
    work = dir + '/preview';
  fs.mkdirSync(work);
  fs.mkdirSync(dir + '/private');
  const audit = { conflicts: [{ reason: 'needs review' }], reviewSha256: 'abc' };
  record(dir + '/private/url-check-summary.json', { DailyPolicy: audit });
  const comparison = record(work + '/qa.json', {}).sha256;
  const fresh = {
    current: { handoff: dir, reviewSha256: 'abc' },
    comparison,
    website: { receipts: [{ hashes: {} }] },
  };
  const saved = { ...fresh, work, audit, archive: {} };
  checkCandidate(dir, saved, fresh, audit, {});
  const altered = { ...audit, conflicts: [] };
  assert.throws(() => checkCandidate(dir, { ...saved, audit: altered }, fresh, audit, {}));
  assert.throws(() => checkCandidate(dir, { ...saved, audit: altered }, fresh, altered, {}));
  assert.throws(() => checkCandidate(dir, { ...saved, generation: 'other' }, fresh, audit, {}));
});
test('a failed runtime check stops before loading website code', async () => {
  const { perform } = require('../lib/daily/workflow');
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gdj-revision-'));
  const site = root + '/site';
  fs.mkdirSync(site + '/scripts/publication', { recursive: true });
  fs.writeFileSync(site + '/scripts/publication/shadow.mjs', 'throw Error("site loaded too soon");');
  fs.writeFileSync(root + '/.git', 'invalid repository');
  await assert.rejects(perform({ root, site, state: root }, 'status'), /git.*status/);
});
test('editorial expiry permits only separately authorized reconciliation', (t) => {
  const expires = Date.parse('2026-12-29T18:06:49.777Z');
  let clock = expires - 1;
  t.mock.method(Date, 'now', () => clock);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-expiry-'));
  const identity = { packageId: '20261215-1206', handoffId: randomUUID(), manifestSha256: 'a'.repeat(64) };
  const decision = {
    ...identity,
    recordType: 'publication-quality-decision',
    decidedBy: 'owner',
    decisionState: 'accepted-exceptions',
    scope: 'exact-package-and-handoff-only',
    exceptions: [],
  };
  const reference = dir + '/quality.json';
  const quality = { reference, sha256: record(reference, decision).sha256 };
  const review = { quality, comparison: 'comparison', previousReceipt: 'previous' };
  const audit = { conflicts: [], changes: [{ expiresAt: new Date(expires).toISOString() }] };
  const candidate = { ...identity, ...review, state: 'QUALITY_REVIEW_REQUIRED', audit };
  const plan = {
    ...identity,
    review,
    approvedBy: 'owner',
    state: 'approved',
    candidateSha256: 'candidate',
    approvedAt: new Date(expires - 1000).toISOString(),
    expiresAt: new Date(expires + 1000).toISOString(),
  };
  const check = (step, patch = {}) => scope({ ...plan, step, ...patch }, step, candidate, 'candidate');
  for (const step of ['prepare', 'start', 'upload', 'promote', 'reconcile']) check(step);
  for (clock of [expires, expires + 1]) {
    for (const step of ['prepare', 'start', 'upload', 'promote'])
      assert.throws(() => check(step), /Expired corrections/);
    check('reconcile');
    for (const patch of [
      { step: 'upload' },
      { approvedBy: 'other' },
      { candidateSha256: 'changed' },
      { handoffId: randomUUID() },
    ])
      assert.throws(() => check('reconcile', patch));
  }
  clock = expires + 1000;
  assert.throws(() => check('reconcile'));
});
test('reconciliation has no dispatch capability, including when observation remains uncertain', async () => {
  const { observations } = require('../lib/daily/supervise');
  const { resume } = require('../lib/daily/publication');
  const calls = [];
  const dispatch = () => {
    throw Error('External mutation');
  };
  const api = observations({
    start: dispatch,
    upload: dispatch,
    promote: dispatch,
    read: async () => [{ state: 'promotion-outcome-uncertain' }],
    reconcileUpload: dispatch,
    hosted: dispatch,
    verifyProduction: dispatch,
    complete: dispatch,
    reconcilePromotion: async () => {
      calls.push('observe');
      return { state: 'promotion-outcome-uncertain' };
    },
  });
  assert(Object.isFrozen(api));
  for (const k of ['start', 'upload', 'promote']) assert.equal(api[k], undefined);
  await assert.rejects(resume(api, 'existing'), /Never repeat/);
  assert.deepEqual(calls, ['observe']);
});
test('persistent readers ignore pending requests and reject an altered completed view', async () => {
  const { head, commitMarker, pinInputs } = require('../lib/daily/readers');
  const state = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-reader-'));
  const c = { root: state + '/host', state };
  const view = state + '/view-seed';
  fs.mkdirSync(view);
  const reference = view + '/view.json';
  const slot = state + '/reader-cache-0/';
  fs.mkdirSync(slot);
  const feed = record(slot + 'public-job-feed-latest.json', []).sha256;
  const fire = record(slot + 'public-job-feed-latest.csv', 'Title').sha256;
  const jobs = c.root + '/data/jobs/';
  for (const part of ['consumers/job-finder', 'history', 'public', 'gsheet-package/latest', 'reports'])
    fs.mkdirSync(jobs + part, { recursive: true });
  record(jobs + 'consumers/job-finder/latest.json', {});
  record(jobs + 'reports/release-run-summary.json', {});
  const journal = record(jobs + 'history/jobs-history.duckdb.history-operation.json', {}).sha256;
  for (const name of ['public-job-feed-latest.json', 'public-job-feed-latest.csv'])
    fs.copyFileSync(slot + name, jobs + 'public/' + name);
  fs.symlinkSync(jobs + 'public/public-job-feed-latest.csv', jobs + 'gsheet-package/latest/06_full_firehose.csv');
  const pins = pinInputs(c.root);
  const m = { id: '20261215-1206', generation: randomUUID(), host: c.root, slot: 0, view, files: {}, feed, fire, journal };
  const readers = { reference, sha256: record(reference, m).sha256 };
  const damaged = { ...m, fire: feed };
  const other = state + '/view-damaged';
  fs.mkdirSync(other);
  const bad = other + '/view.json';
  const invalid = { reference: bad, sha256: record(bad, { ...damaged, view: other }).sha256 };
  const initialize = ref => commitMarker(c, state + '/initial-readers.json', { readers: ref }, undefined, pins);
  await assert.rejects(initialize(invalid), /Changed before selection/);
  await initialize(readers);
  const dir = state + '/2026-12-16';
  fs.mkdirSync(dir);
  const next = { packageId: '20261216-0700', generation: randomUUID() };
  const request = record(dir + '/request.json', {}).sha256;
  const candidate = record(dir + '/candidate.json', next).sha256;
  record(dir + '/done.json.incomplete', { request, candidate, readers });
  assert.deepEqual(head(c).m, m);
  await assert.rejects(commitMarker(c, dir + '/done.json', { request, candidate, readers }));
  assert.deepEqual(head(c).m, m);
  // Inject a corrupt historical marker independently of the guarded writer.
  record(dir + '/done.json', { request, candidate, readers });
  assert.throws(() => head(c));
  await assert.rejects(commitMarker(c, dir + '/done.json', {}));
});
test('a completed unpublished edition stays available after Chicago midnight', () => {
  const base = { id: '20261216-0716', generation: randomUUID() };
  const day = '2026-12-16';
  const days = [{ day, done: true, packageId: base.id, generation: base.generation }];
  const next = chicago('2026-12-17T06:00:00Z');
  assert.equal(next, '2026-12-17');
  const pending = { today: next, action: 'run', base, days, published: '20261215-1206' };
  assert.equal(plan(pending), 'QUALITY_REVIEW_REQUIRED');
  for (const today of [day, next, '2026-12-19']) {
    for (const action of ['run', 'status', 'recover']) {
      assert.equal(plan({ ...pending, action, today }), 'QUALITY_REVIEW_REQUIRED');
    }
  }
  const released = { ...pending, published: base.id };
  assert.equal(plan(released), 'COLLECT');
  assert.equal(plan({ ...released, today: day }), 'DUPLICATE');
  assert.equal(plan({ ...released, action: 'recover' }), 'NOTHING_PENDING');
});
test('pending review cannot mask an interrupted request or an unknown generation', () => {
  const base = { id: '20261216-0716', generation: randomUUID() };
  const d = { day: '2026-12-16', done: true, packageId: base.id, generation: base.generation };
  const p = { today: '2026-12-17', base, published: '20261215-1206', action: 'run' };
  const interrupted = { ...p, days: [d, { day: p.today, done: false }] };
  assert.equal(plan(interrupted), 'RECOVERY_REQUIRED');
  assert.equal(plan({ ...interrupted, action: 'recover' }), 'RESUME');
  assert.equal(plan({ ...p, days: [{ ...d, generation: randomUUID() }] }), 'RECOVERY_REQUIRED');
  assert.throws(() => plan({ ...p, days: [d], today: '2026-12-15' }));
});

test('a verified decline closes review without granting collection after midnight', () => {
  const base = { id: '20261216-0716', generation: randomUUID() };
  const day = '2026-12-16';
  const last = { day, done: true, packageId: base.id, generation: base.generation };
  const pending = { base, days: [last], published: '20261215-1206', declined: true };
  for (const today of [day, '2026-12-17']) {
    for (const action of ['status', 'run', 'recover', 'supersede'])
      assert.equal(plan({ ...pending, today, action }), 'PUBLICATION_DECLINED');
    assert.throws(() => plan({ ...pending, today, published: base.id }));
    assert.equal(plan({ ...pending, today, base: { ...base, generation: randomUUID() } }), 'RECOVERY_REQUIRED');
  }
});
