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
const { advice, checkPromotion } = require('../lib/daily/attempt-advice');
function promotionFixture() {
  const target = { accountId: 'a'.repeat(32), worker: 'good-doc-jobs' };
  const context = { ...active, target, versionId };
  const deploymentId = '33333333-1111-4444-8888-222222222222';
  const versions = [{ version_id: versionId, percentage: 100 }];
  const intent = { state: 'promotion-intended', evidence: { ...target, versionId } };
  const seen = {
    state: 'deployment-observed',
    evidence: { state: 'deployment-observed', relation: 'expected', deploymentId, versions },
  };
  return { context, target, deploymentId, intent, seen, versions };
}
test('publication advice checks the prior deployment before suggesting an upload', () => {
  const { target, deploymentId } = promotionFixture();
  const old = '44444444-1111-4444-8888-222222222222';
  const scope = { published: [{ deploymentId, versionId: old }] };
  const read = (previousDeployment) => advice([
    { state: 'accepted-handoff-verified', evidence: {} },
    { state: 'candidate-build-qualified', evidence: { ...target, previousDeployment } },
  ], { target, ...active }, scope);
  const previous = { id: deploymentId, versions: [{ version_id: old, percentage: 100 }] };
  assert.match(read(previous).next, /separate upload authority/);
  assert.deepEqual(read(undefined), read(previous));
  assert.throws(() => read({ ...previous, id: versionId }));
  assert.throws(() => read({ ...previous, versions: [{ version_id: versionId, percentage: 100 }] }));
  assert.throws(() => read({ ...previous, versions: [{ version_id: old, percentage: 50 }] }));
});
test('publication advice keeps the same attempt and candidate through hosted verification', (t) => {
  const { target, deploymentId } = promotionFixture();
  const store = tmp(t);
  fs.mkdirSync(store + '/recovery');
  const outputReference = store + '/recovery/wrangler-upload-' + active.attemptId + '.ndjson';
  const previewUrl = 'https://22222222-good-doc-jobs.fixture.workers.dev';
  const { sha256: outputSha256 } = record(outputReference, {
    type: 'version-upload', worker_name: target.worker, version_id: versionId, preview_url: previewUrl,
  });
  const scope = { store, candidate: { packageId: candidate.packageId, listingCount: 1, hashes: prepared.hashes } };
  const events = [
    { state: 'accepted-handoff-verified', evidence: {} },
    { state: 'candidate-build-qualified', evidence: target },
    { state: 'version-upload-intended', evidence: target },
    { state: 'upload-outcome-uncertain', evidence: { state: 'unresolved' } },
    { state: 'uploaded-version-identified', evidence: {
      ...target, state: 'uploaded-version-identified', versionId, previewUrl, outputReference, outputSha256,
    } },
    { state: 'hosted-version-verified', evidence: {
      ...scope.candidate, versionId, passed: true, evidenceMode: 'live', url: previewUrl + '/',
    } },
  ];
  const read = (chain) => advice(chain, { target, ...active }, scope);
  const expected = read(events);
  assert.equal(expected.versionId, versionId);
  assert.match(expected.next, /separate promotion authority/);
  for (const [i, event] of events.entries()) {
    const change = (claims) => events.with(i, { ...event, evidence: { ...event.evidence, ...claims } });
    assert.deepEqual(read(change({ ...target, ...active })), expected);
    for (const conflict of [
      { worker: 'wrong' }, { accountId: 'b'.repeat(32) }, { attemptId: deploymentId }, { candidateId: hash },
    ]) assert.throws(() => read(change(conflict)), event.state);
  }
});
test('a deployment observation can only explain the same promotion', () => {
  const { context, deploymentId, intent, seen } = promotionFixture();
  const read = (claims) => checkPromotion([intent, {
    state: 'deployment-observed', evidence: { ...seen.evidence, ...claims },
  }], context, {});
  assert.equal(read({}).deploymentId, deploymentId);
  assert.equal(read(context.target).deploymentId, deploymentId);
  for (const conflict of [
    { worker: 'another' }, { accountId: 'b'.repeat(32) }, { versionId: deploymentId },
    { attemptId: deploymentId }, { candidateId: hash }, { structuredConflict: true },
    { versions: [{ version_id: versionId, percentage: 50 }] },
  ]) assert.throws(() => read(conflict));
});
test('promotion output must belong to this attempt and agree with the observation', (t) => {
  const { context, target, deploymentId, intent, seen } = promotionFixture();
  const store = tmp(t);
  const state = 'promotion-outcome-uncertain';
  const read = (claims, observed = true) => checkPromotion([
    intent, { state, evidence: { state, versionId, ...claims } }, ...(observed ? [seen] : []),
  ], context, { store });
  assert.equal(read({}, false).versionId, versionId);
  assert.equal(read({ structured: null, structuredConflict: false }).deploymentId, deploymentId);
  const outputReference = store + '/recovery/wrangler-promotion-' + active.attemptId + '.ndjson';
  fs.mkdirSync(store + '/recovery');
  const { sha256: outputSha256 } = record(outputReference, {
    type: 'version-deploy', deployment_id: deploymentId, worker_name: target.worker,
    versions: seen.evidence.versions,
  });
  const exact = { outputReference, outputSha256, structured: { deploymentId }, structuredConflict: false };
  assert.equal(read(exact).deploymentId, deploymentId);
  const different = {
    state: 'reconciliation-required', relation: 'unexpected', deploymentId,
    versions: [{ version_id: deploymentId, percentage: 100 }],
  };
  assert.throws(() => checkPromotion([
    intent, { state, evidence: { state, versionId, ...exact } }, { state, evidence: different },
  ], context, { store, deploymentRelation: () => 'unexpected' }));
  for (const conflict of [
    { outputReference: store + '/other' }, { outputSha256: hash }, { outputReference: null },
    { structured: null }, { structured: { deploymentId: versionId } }, { structuredConflict: true },
  ]) {
    assert.throws(() => read({ ...exact, ...conflict }));
    assert.throws(() => read({ ...exact, ...conflict }, false));
  }
  for (const partial of [{ outputReference }, { outputSha256 }, { structured: { deploymentId } }])
    assert.throws(() => read(partial));
});
test('conflicting promotion records cannot be repaired by a later event', () => {
  const { context, deploymentId, intent, seen, versions } = promotionFixture();
  const scope = {
    deploymentRelation(deployment) {
      assert.deepEqual(deployment, { id: deploymentId, versions });
      return 'expected';
    },
  };
  const read = (...events) => checkPromotion([intent, ...events, seen], context, scope);
  const pending = (e) => ({
    state: 'promotion-outcome-uncertain', evidence: { state: 'reconciliation-required', ...e },
  });
  assert.equal(read(pending({ relation: 'unverifiable' })).deploymentId, deploymentId);
  for (const evidence of [
    { relation: 'unverifiable', worker: 'wrong' }, { relation: 'deployment-id-conflict' },
    { relation: 'split', deploymentId, versions }, { relation: 'unexpected', deploymentId, versions: 'bad' },
  ]) assert.throws(() => read(pending(evidence)));
  assert.throws(() => read({ ...intent, evidence: { ...intent.evidence, deploymentId } }));
  assert.throws(() => checkPromotion([
    { ...intent, evidence: { ...intent.evidence, deploymentId } }, seen,
  ], context, {}));
});
test('a deployment cannot carry different traffic or belong to a previous publication', () => {
  const { context, deploymentId, intent, seen } = promotionFixture();
  const other = '44444444-1111-4444-8888-222222222222';
  const scope = { deploymentRelation: () => 'split' };
  const split = (id) => ({
    state: 'promotion-outcome-uncertain',
    evidence: {
      state: 'reconciliation-required', relation: 'split', deploymentId: id,
      versions: [{ version_id: versionId, percentage: 50 }, { version_id: other, percentage: 50 }],
    },
  });
  assert.equal(checkPromotion([intent, split(other), seen], context, scope).deploymentId, deploymentId);
  assert.throws(() => checkPromotion([intent, split(deploymentId), seen], context, scope));
  const published = [{ deploymentId, versionId: other }];
  assert.throws(() => checkPromotion([intent, seen], context, { ...scope, published }));
});
test('a promotion draft requires the version destination from the same upload', () => {
  const upload = { worker: 'good-doc-jobs', versionId, previewUrl: 'https://22222222-good-doc-jobs.fixture.workers.dev' };
  const evidence = { versionId, passed: true, evidenceMode: 'live', url: upload.previewUrl + '/' };
  const check = (proof, url) => proposal(candidate, hash, {
    prepared, active, upload: proof,
    last: { state: 'hosted-version-verified', candidateId, evidence: { ...evidence, url } },
  });
  assert.equal(check(upload, evidence.url).draft.step, 'promote');
  assert.throws(() => check(undefined, evidence.url));
  assert.throws(() => check({ ...upload, versionId: '3' + versionId.slice(1) }, evidence.url));
  assert.throws(() => check({ ...upload, previewUrl: undefined }, evidence.url));
  for (const url of [undefined, null, '', upload.previewUrl + '/other',
    upload.previewUrl.replace('fixture', 'different'), upload.previewUrl.replace('2222', '3333')]) {
    assert.throws(() => check(upload, url));
  }
});
test('status proposes one stage and carries the exact candidate, scope and version. Drafts never grant authority', (t) => {
  const upload = { worker: 'good-doc-jobs', versionId, previewUrl: 'https://22222222-good-doc-jobs.fixture.workers.dev' };
  const last = {
    state: 'hosted-version-verified',
    candidateId,
    evidence: { versionId, url: upload.previewUrl + '/', passed: true, evidenceMode: 'live' },
  };
  for (const [inputs, step] of [
    [{}, 'prepare'],
    [{ prepared }, 'start'],
    [{ prepared, active, upload, last: { ...last, state: 'candidate-build-qualified' } }, 'upload'],
    [{ prepared, active, upload, last }, 'promote'],
    [{ prepared, active, upload, last: { ...last, state: 'promotion-outcome-uncertain' } }, 'reconcile'],
  ]) {
    const next = proposal(candidate, hash, inputs);
    assert.equal(next.draft.step, step);
    assert.equal(next.authority, false);
    assert(!next.draft.approvedBy && !next.draft.state);
    assert.equal(next.draft.candidateSha256, hash);
    if (step === 'promote') assert.equal(next.draft.versionId, versionId);
  }
  const withFindings = { ...candidate, audit: { conflicts: [{}] } };
  const pending = proposal(withFindings, hash, { prepared, active, upload, last });
  assert(pending.missing.includes('bound') && pending.missing.includes('intent'));
  assert(!pending.authority);
  assert(!proposal(candidate, hash, {}).missing.includes('bound'));
  const dir = tmp(t);
  const save = (n, v) => ({ reference: dir + '/' + n, sha256: record(dir + '/' + n, v).sha256 });
  const scope = {
    recordType: 'supervised-stage-scope',
    target: proposal(candidate, hash, { prepared, active, upload, last }).draft,
    approvedBy: 'owner',
    state: 'approved',
    approvedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    references: { production: save('receipt', { sample: true }) },
  };
  const ref = save('scope', scope);
  const proposed = proposal(candidate, hash, { prepared, active, upload, last }, ref);
  assert.deepEqual(proposed.draft.review.production, scope.references.production);
  assert(!proposed.draft.approvedAt);
  assert.throws(() =>
    proposal(
      candidate,
      hash,
      {
        prepared,
        active,
        upload,
        last: { ...last, evidence: { ...last.evidence, versionId: '3' + versionId.slice(1) } },
      },
      ref,
    ),
  );
  assert.throws(() =>
    proposal(candidate, hash, { prepared, active, upload, last: { ...last, candidateId: hash } }, ref),
  );
  assert.throws(() =>
    proposal(
      candidate,
      hash,
      { prepared, active, upload, last },
      save('expired', { ...scope, expiresAt: scope.approvedAt }),
    ),
  );
  const completed = { state: 'publication-completed', candidateId };
  assert.equal(
    proposal(candidate, hash, { prepared, active, upload, last: completed, completed }).next,
    'RECEIPT_AND_ARCHIVE_REQUIRED',
  );
  assert.throws(() => proposal(candidate, hash, { prepared, active, upload, last, completed }));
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
    u.replace('fixture', '-invalid'),
    u.replace('fixture', 'invalid-'),
    u.replace('fixture', 'a'.repeat(64)),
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
