'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict'),
  fs = require('node:fs'),
  os = require('node:os');
const { execFileSync } = require('node:child_process');
const { record } = require('../lib/fixture-trend-contract');
const { proposal, readiness, readObservation, hostedOrigin } = require('../lib/daily/readiness');
const { plan, chicago } = require('../lib/daily/workflow');
const { resume } = require('../lib/daily/publication');
const { observations } = require('../lib/daily/supervise');
const hash = '1'.repeat(64),
  versionId = '22222222-1111-4444-8888-222222222222',
  candidateId = '2'.repeat(64);
const candidate = {
  packageId: '20300102-0615',
  handoffId: versionId,
  manifestSha256: hash,
  previousReceipt: hash,
  comparison: hash,
  state: 'QUALITY_REVIEW_REQUIRED',
  website: { receipts: [{ hashes: { x: hash } }] },
};
const prepared = { candidateId, hashes: { x: hash } },
  active = { candidateId, attemptId: versionId };
function tmp(t) {
  const p = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + '/readiness-'));
  t.after(() => fs.rmSync(p, { force: true, recursive: true }));
  return p;
}
test('status proposes one stage and carries the exact candidate, scope and version. Drafts never grant authority', (t) => {
  const last = {
    state: 'hosted-version-verified',
    candidateId,
    evidence: { versionId, passed: true, evidenceMode: 'live' },
  };
  for (const [inputs, step] of [
    [{}, 'prepare'],
    [{ prepared }, 'start'],
    [{ prepared, active, last: { ...last, state: 'candidate-build-qualified' } }, 'upload'],
    [{ prepared, active, last }, 'promote'],
    [{ prepared, active, last: { ...last, state: 'promotion-outcome-uncertain' } }, 'reconcile'],
  ]) {
    const next = proposal(candidate, hash, inputs);
    assert.equal(next.draft.step, step);
    assert.equal(next.authority, false);
    assert(!next.draft.approvedBy && !next.draft.state);
    assert.equal(next.draft.candidateSha256, hash);
    if (step === 'promote') assert.equal(next.draft.versionId, versionId);
  }
  const withFindings = { ...candidate, audit: { conflicts: [{}] } };
  const pending = proposal(withFindings, hash, { prepared, active, last });
  assert(pending.missing.includes('bound') && pending.missing.includes('intent'));
  assert(!pending.authority);
  assert(!proposal(candidate, hash, {}).missing.includes('bound'));
  const dir = tmp(t);
  const save = (n, v) => ({ reference: dir + '/' + n, sha256: record(dir + '/' + n, v).sha256 });
  const scope = {
    recordType: 'supervised-stage-scope',
    target: proposal(candidate, hash, { prepared, active, last }).draft,
    approvedBy: 'owner',
    state: 'approved',
    approvedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    references: { production: save('receipt', { sample: true }) },
  };
  const ref = save('scope', scope);
  const proposed = proposal(candidate, hash, { prepared, active, last }, ref);
  assert.deepEqual(proposed.draft.review.production, scope.references.production);
  assert(!proposed.draft.approvedAt);
  assert.throws(() =>
    proposal(
      candidate,
      hash,
      {
        prepared,
        active,
        last: { ...last, evidence: { ...last.evidence, versionId: '3' + versionId.slice(1) } },
      },
      ref,
    ),
  );
  assert.throws(() =>
    proposal(candidate, hash, { prepared, active, last: { ...last, candidateId: hash } }, ref),
  );
  assert.throws(() =>
    proposal(
      candidate,
      hash,
      { prepared, active, last },
      save('expired', { ...scope, expiresAt: scope.approvedAt }),
    ),
  );
  const completed = { state: 'publication-completed', candidateId };
  assert.equal(
    proposal(candidate, hash, { prepared, active, last: completed, completed }).next,
    'RECEIPT_AND_ARCHIVE_REQUIRED',
  );
  assert.throws(() => proposal(candidate, hash, { prepared, active, last, completed }));
});
test('a saved candidate needs two previews, eight verified files, matching receipt and accepted identity', async (t) => {
  const dir = tmp(t),
    work = dir + '/check',
    handoff = dir + '/delivery';
  const { sha } = require('../lib/fixture-trend-contract'),
    audit = { conflicts: [], changes: [], reviewSha256: hash };
  const files = [
    'index.html',
    'app.js',
    'style.css',
    'data.mjs',
    '_headers',
    'jobs.json',
    'manifest.json',
    'publication.json',
  ];
  const hashes = Object.fromEntries(files.map((n) => [n, sha(n)]));
  for (const label of ['a', 'b']) {
    fs.mkdirSync(work + '/preview-' + label, { recursive: true });
    for (const n of files) fs.writeFileSync(work + '/preview-' + label + '/' + n, n);
  }
  fs.mkdirSync(handoff + '/private', { recursive: true });
  record(handoff + '/private/url-check-summary.json', { DailyPolicy: audit });
  fs.writeFileSync(work + '/qa.json', 'qa');
  const receipt = { hashes };
  const saved = {
    ...candidate,
    work,
    audit,
    archive: {},
    generation: versionId,
    comparison: sha('qa'),
    current: { handoff, reviewSha256: hash },
    website: {
      receipts: [receipt, receipt],
      assets: files.map((name) => ({ name, changed: name === 'jobs.json' })),
    },
    quality: { counts: {} },
  };
  record(dir + '/done.json', { candidate: record(dir + '/candidate.json', saved).sha256 });
  record(dir + '/accepted.json', { current: { id: saved.packageId, generation: versionId }, audit });
  record(dir + '/backup.json', {});
  const c = {
    policy: {
      reference: dir + '/policy',
      sha256: record(dir + '/policy', { version: 1, records: [] }).sha256,
    },
  };
  const a = await readiness(c, { dir });
  assert.equal(a.reusedAssets, 7);
  assert.deepEqual(a.changed, ['jobs.json']);
  assert.equal(a.draft.step, 'prepare');
  assert.deepEqual(await readiness(c, { dir }), a);
  fs.appendFileSync(work + '/preview-b/jobs.json', 'stale');
  await assert.rejects(readiness(c, { dir }));
});
test('origin-only input accepts the single trailing slash. Preserve the exact worker and version', () => {
  const u = 'https://22222222-good-doc-jobs.fixture.workers.dev';
  const read = (url) => hostedOrigin(url, versionId, 'good-doc-jobs');
  assert.equal(read(u + '/'), u);
  assert.equal(read(u), u);
  for (const unsafe of [
    u + '/other',
    u + '/a/..',
    u + '//',
    u + '?k=1',
    u + '#',
    u + ':443',
    u.replace('2222', '3222'),
    u.replace('fixture', 'a.b'),
    u.replace('https', 'http'),
    u.replace('jobs', 'else'),
  ])
    assert.throws(() => read(unsafe));
});
test('one transport recheck at most and no retry of stale bytes, mismatches or unexpected responses', async () => {
  for (const [code, expected] of [
    ['ECONNRESET', 2],
    ['HASH_MISMATCH', 1],
    ['UNKNOWN', 1],
  ]) {
    let reads = 0;
    await assert.rejects(
      readObservation(
        async () => {
          reads++;
          throw Object.assign(Error(code), { code });
        },
        {},
        async () => {},
      ),
    );
    assert.equal(reads, expected);
  }
});
test('repeated reconciliation at each interrupted publication boundary never uploads or promotes', async () => {
  for (const start of [
    'version-upload-intended',
    'upload-outcome-uncertain',
    'uploaded-version-identified',
    'hosted-version-verified',
    'promotion-intended',
    'promotion-outcome-uncertain',
    'deployment-observed',
    'production-deployment-verified',
    'publication-completed',
  ]) {
    let state = start,
      mutations = 0,
      steps = 0;
    const next = (value) => async () => {
      steps++;
      state = value;
      return { state };
    };
    const api = observations({
      read: async () => [{ state }],
      upload: () => mutations++,
      promote: () => mutations++,
      reconcileUpload: next('uploaded-version-identified'),
      hosted: next('hosted-version-verified'),
      reconcilePromotion: next('deployment-observed'),
      verifyProduction: next('production-deployment-verified'),
      complete: next('publication-completed'),
    });
    await resume(api, 'id');
    const count = steps;
    await resume(api, 'id');
    assert.equal(mutations, 0);
    assert.equal(steps, count);
  }
});
test('a missed start needs no notice. A busy launcher blocks overlapping requests and maintenance', (t) => {
  assert.equal(chicago('2026-11-01T06:30:00Z'), chicago('2026-11-01T07:30:00Z'));
  assert.equal(
    plan({
      today: '2026-12-17',
      action: 'status',
      days: [],
      base: { id: '20261216-0716' },
      published: '20261216-0716',
    }),
    'COLLECT',
  );
  const dir = tmp(t);
  fs.mkdirSync(dir + '/launchers');
  fs.copyFileSync(__dirname + '/../../launchers/daily.py', dir + '/launchers/daily.py');
  fs.writeFileSync(dir + '/.gdj-daily.json', '{}');
  execFileSync(
    'python3',
    [
      '-c',
      [
        'import fcntl,os,subprocess,sys,json',
        "fd=os.open('.gdj-daily.lock',os.O_CREAT|os.O_RDWR,0o600)",
        'fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)',
        "for action in ('run','maintenance','recover','status'):",
        " r=subprocess.run([sys.executable,'launchers/daily.py',action],capture_output=True)",
        " assert r.returncode==75 and json.loads(r.stdout)['state']=='DEFERRED',r.stderr",
      ].join('\n'),
    ],
    { cwd: dir },
  );
});
