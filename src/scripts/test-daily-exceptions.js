'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { file, json, sha } = require('../lib/fixture-trend-contract');
const { pinned } = require('../lib/daily/settings');
const { scope } = require('../lib/daily/supervise');
const { checkFindings, covers } = require('../lib/daily/exceptions');

function fixture(count) {
  const id = { packageId: 'fixture', handoffId: 'handoff', manifestSha256: sha('manifest') };
  const conflicts = Array.from({ length: count }, (_, i) => ({
    url: 'https://example.org/jobs/' + Math.floor(i / 2),
    reason: 'Inconclusive check ' + i,
  }));
  const audit = { conflicts, changes: [], corrections: { items: [], reviews: [] } };
  const comparison = sha('comparison'),
    previousReceipt = sha('receipt'),
    source = { reference: 'candidate', sha256: sha('candidate') },
    review = { reference: 'review', sha256: sha('review') },
    auditDigest = sha(JSON.stringify(audit)),
    routeHash = sha('routes');
  const candidate = {
    ...id,
    state: 'QUALITY_REVIEW_REQUIRED',
    comparison,
    previousReceipt,
    audit,
    listingCount: 16,
    generation: 'generation',
  };
  const approved = {
    ...id,
    historyGeneration: candidate.generation,
    listingCount: candidate.listingCount,
    recordType: 'private-owner-exception-review',
    applicationRoutes: 20,
    source,
    auditDigest,
    routeHash,
    qa: { sha256: comparison },
    previousReceipt: { sha256: previousReceipt },
    exceptions: conflicts.map((f, i) => ({
      ...f,
      number: i + 1,
      disposition: 'Review after publication',
      routeInAcceptedPackage: true,
    })),
  };
  const quality = {
    ...id,
    recordType: 'publication-quality-decision',
    decidedBy: 'owner',
    scope: 'exact-package-and-handoff-only',
    decisionState: 'accepted-exceptions',
    review: { ...review },
    source: { ...source },
    comparison,
    previousReceipt,
    auditDigest,
    routeHash,
    exceptions: approved.exceptions.map((e) => ({ name: 'Finding ' + e.number, ...e })),
  };
  return { candidate, quality, approved, review };
}

test('clean publication needs no exception binding and still requires its quality decision', (t) => {
  const { candidate, quality } = fixture(0);
  delete candidate.audit.corrections;
  quality.auditDigest = sha(JSON.stringify(candidate.audit));
  const dir = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/gdj-clean-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reference = dir + '/quality.json';
  fs.writeFileSync(reference, JSON.stringify(quality), { mode: 0o600, flag: 'wx' });
  const { packageId, handoffId, manifestSha256, comparison, previousReceipt } = candidate;
  const plan = {
    packageId,
    handoffId,
    manifestSha256,
    step: 'prepare',
    state: 'approved',
    approvedBy: 'owner',
    candidateSha256: sha('clean'),
    approvedAt: '2020-01-01T00:00:00Z',
    expiresAt: '2050-01-01T00:00:00Z',
    review: {
      comparison,
      previousReceipt,
      quality: { reference, sha256: file(reference).sha256 },
    },
  };
  let now = Date.parse('2030-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const check = () => scope(plan, 'prepare', candidate, plan.candidateSha256);
  check();
  plan.review.quality.sha256 = sha('changed');
  assert.throws(check, /Evidence changed/);
  plan.review.quality.sha256 = file(reference).sha256;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    const data = read(...args);
    if (args[0] === reference) now = Date.parse(plan.expiresAt);
    return data;
  });
  assert.throws(check, /Stage approval expired during verification/);
});

const verify = ({ candidate, quality, approved, review }) =>
  checkFindings(candidate, quality, approved, review);
test('coverage follows the complete ordered audit, including multiple reasons on one URL', () => {
  for (const n of [1, 2, 13]) {
    const x = fixture(n),
      original = structuredClone(x);
    verify(x);
    verify(x);
    assert.deepEqual(x, original);
  }
});
test('partial or substituted findings and changed material facts are rejected', () => {
  const changes = {
    partial: (x) => x.quality.exceptions.pop(),
    missing: (x) => {
      x.quality.exceptions = [];
      x.approved.exceptions = [];
    },
    swapped: (x) => x.quality.exceptions.reverse(),
    duplicate: (x) => (x.quality.exceptions[1] = x.quality.exceptions[0]),
    status: (x) => (x.quality.exceptions[0].routeInAcceptedPackage = false),
    disposition: (x) => (x.approved.exceptions[1].disposition = x.quality.exceptions[1].disposition = ' '),
    untyped: (x) =>
      (x.approved.exceptions[1].routeInAcceptedPackage = x.quality.exceptions[1].routeInAcceptedPackage =
        'yes'),
    reason: (x) => (x.candidate.audit.conflicts[0].reason = 'different'),
    original: (x) => (x.quality.source.sha256 = sha('replacement')),
    review: (x) => (x.quality.review.sha256 = sha('replacement')),
    digest: (x) => (x.approved.auditDigest = x.quality.auditDigest = sha('replacement')),
    history: (x) => (x.approved.historyGeneration = 'earlier'),
    edition: (x) => (x.approved.packageId = 'other'),
    manifest: (x) => (x.approved.manifestSha256 = sha('changed')),
    handoff: (x) => (x.approved.handoffId = 'other'),
    baseline: (x) => (x.quality.previousReceipt = sha('changed')),
    count: (x) => x.approved.listingCount++,
    routes: (x) => (x.quality.routeHash = sha('changed')),
  };
  for (const [label, mutate] of Object.entries(changes)) {
    const x = fixture(2);
    mutate(x);
    assert.throws(() => verify(x), { code: 'ERR_ASSERTION' }, label);
  }
});

// The historical operator script enforced a deadline outside the authorization.
// Move the already-pinned plan deadline into scratch copies of the approval chain.
// Never enroll these test files or alter the production references.
function fixturePlans(t, original, changeEvidence) {
  const dir = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/gdj-scope-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => {
    const reference = dir + '/' + name + '.json';
    fs.writeFileSync(reference, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    return { reference, sha256: file(reference).sha256 };
  };
  const op = pinned(original.bound);
  const approval = pinned(op.inputApproval);
  assert.deepEqual(approval.evidence.slice(0, 2), [op.authority, op.quality]);
  const evidence = approval.evidence.slice(2);
  let proposal = op.approvalA;
  if (changeEvidence) {
    changeEvidence(evidence, save);
    proposal = save('proposal', { ...pinned(proposal), evidence });
  }
  const authority = save('authority', { ...pinned(op.authority), proposal, expiresAt: original.expiresAt });
  const quality = save('quality', { ...pinned(op.quality), authority, proposal, evidence });
  const input = save('input', { ...approval, proposal, evidence: [authority, quality, ...evidence] });
  const bound = save('bound', { ...op, authority, quality, approvalA: proposal, inputApproval: input });
  return (p) => {
    assert.deepEqual(p.bound, original.bound);
    assert.deepEqual(p.review, original.review);
    const plan = { ...p, bound, review: { ...p.review, quality, input } };
    if (p.intent) {
      const intent = pinned(p.intent);
      assert.deepEqual(intent.ownerAuthority, op.authority);
      plan.intent = save(p.step, { ...intent, ownerAuthority: authority });
    }
    return plan;
  };
}

// Explicit offline replay. Read saved evidence only. No call to
// supervise(), to the old publication code, or to any live operational entry.
if (process.env.GDJ_EXCEPTION_REPLAY)
  test('Dec 17 exact decision and all 25 original rejection cases', (t) => {
    const root = process.env.GDJ_EXCEPTION_REPLAY;
    const historicalPlan = pinned({
      reference: root + '/prepare-plan.json',
      sha256: 'fc635d5ec35d991472b217f40f1baddb62e938d344a75c444855e6b082e78857',
    });
    const saved = pinned(historicalPlan.qualification);
    assert.deepEqual(historicalPlan.bound, saved.authorized);
    const bind = fixturePlans(t, historicalPlan);
    const plan = bind(historicalPlan);
    const candidate = pinned(saved.source),
      approved = pinned(saved.accepted);
    const quality = pinned(historicalPlan.review.quality);
    const dir = path.dirname(saved.source.reference),
      state = path.dirname(dir);
    const baseline = {
      reference: path.dirname(approved.previousReceipt.reference) + '/completed-shadow-config.json',
      sha256: '77659b4ae52a5f6ed338187a561613f85bf92dbceceafb5577dd0cd6523cc3b0',
    };
    const cfg = pinned(baseline),
      request = json(dir + '/request.json');
    const c = {
      root: cfg.producer,
      site: path.dirname(cfg.cloudflare.configPath),
      state,
      policy: json(dir + '/policy.json').registry,
      baseline,
      feedRevision: request.revision,
      siteRevision: request.siteRevision,
    };
    // Restrict history to the snapshot at the time of this completed day,
    // even when the operator has since finished additional daily runs.
    const workflow = require('../lib/daily/workflow'),
      days = workflow.days;
    t.mock.method(workflow, 'days', (...args) => days(...args).filter((d) => d.dir <= dir));
    let now = Date.parse(saved.at);
    t.mock.method(Date, 'now', () => now);
    const check = (p = plan, x = candidate) => scope(p, 'prepare', x, saved.source.sha256, c, dir);
    const decide = (q) => checkFindings(candidate, q, approved, saved.accepted);
    const original = structuredClone(candidate);
    const { rows } = require('../lib/csv').parseCsvRecords(fs.readFileSync(approved.csv.reference, 'utf8'));
    const routes = rows.flatMap(require('../lib/daily/policy').routes);
    assert.equal(file(approved.csv.reference).sha256, approved.csv.sha256);
    assert.deepEqual([candidate.packageId, rows.length, routes.length], ['20261217-1052', 826, 921]);
    assert.equal(sha(JSON.stringify(routes)), approved.routeHash);
    assert.equal(candidate.audit.conflicts.length, 11);
    assert.deepEqual(candidate.audit.changes, []);
    for (const records of [candidate.audit.corrections.items, candidate.audit.corrections.reviews])
      assert.deepEqual(
        records.map((x) => x.action),
        Array(4).fill('HOLD'),
      );
    decide(quality);
    const deadlineError = /Missing or exceeded exception deadline/;
    assert.throws(() => check(historicalPlan), deadlineError);
    assert.throws(
      () => check({ ...plan, expiresAt: new Date(Date.parse(plan.expiresAt) + 1).toISOString() }),
      deadlineError,
    );
    check();
    t.diagnostic(
      'Original decision retained. Missing deadline and 1 ms extension rejected. Replay uses the pinned stage deadline in a private test-only copy.',
    );
    // Keep all three evidence lists consistent. A matching list alone cannot
    // establish which two editions the owner reviewed.
    const wrongInputs = {
      missing: /Require one original comparison input/,
      duplicate: /Require one original comparison input/,
      previous: /Mismatched manifestSha256/,
      current: /Mismatched reviewSha256/,
      board: /Mismatched board evidence/,
    };
    for (const [action, expected] of Object.entries(wrongInputs)) {
      const altered = fixturePlans(t, historicalPlan, (refs, save) => {
        const i = refs.findIndex((ref) => path.basename(ref.reference) === 'quality-input.json');
        assert(i >= 0);
        if (action === 'missing') return refs.splice(i, 1);
        if (action === 'duplicate') return refs.push(refs[i]);
        const pair = pinned(refs[i]);
        if (action === 'board') pair.current.boardEvidence = { sha256: sha('wrong evidence') };
        else pair[action][action === 'previous' ? 'manifestSha256' : 'reviewSha256'] = sha('wrong edition');
        refs[i] = save('quality-input', pair);
      });
      assert.throws(() => check(altered(historicalPlan)), expected, action);
    }
    t.diagnostic('Missing, duplicate and substituted previous, current and board evidence rejected');
    const rejected = [];
    function reject(name, fn) {
      assert.throws(fn, { code: 'ERR_ASSERTION' }, name);
      rejected.push(name);
    }
    // The old unconditional stop is now the default for an unbound plan.
    const ordinary = { ...plan };
    delete ordinary.bound;
    reject('Unmodified ordinary gate refuses unresolved findings', () => check(ordinary));
    for (const patch of [
      { step: 'promote' },
      { state: 'pending' },
      { approvedBy: 'operator' },
      { packageId: '20261216-0716' },
      { handoffId: 'other' },
      { manifestSha256: '0'.repeat(64) },
      { candidateSha256: '0'.repeat(64) },
      { expiresAt: '2026-12-17T17:00:00Z' },
      { review: { ...plan.review, quality: pinned(plan.bound).authority } },
      { review: { ...plan.review, comparison: 'other' } },
    ])
      reject('Wrong ' + Object.keys(patch)[0], () => check({ ...plan, ...patch }));
    for (const [name, mutate] of Object.entries({
      'Extra conflict': (x) => x.audit.conflicts.push(x.audit.conflicts[0]),
      'Changed reason': (x) => (x.audit.conflicts[0].reason += '!'),
      'New correction': (x) => x.audit.changes.push({ action: 'display' }),
      'Cleared watch': (x) => (x.audit.corrections.reviews[0].action = 'RESOLVED'),
      'Reused correction': (x) => (x.audit.corrections.items[0].action = 'REUSE'),
      'Asset changed': (x) => (x.website.receipts[0].hashes['jobs.json'] = '0'),
      'Changed history': (x) => (x.generation = 'other'),
      'Changed count': (x) => x.listingCount++,
    })) {
      const x = structuredClone(candidate);
      mutate(x);
      reject(name, () => check(plan, x));
    }
    for (const [name, mutate] of Object.entries({
      'Missing finding': (q) => q.exceptions.pop(),
      'Duplicate decision': (q) => (q.exceptions[1] = q.exceptions[0]),
      'Other route': (q) => (q.exceptions[4].url += 'x'),
      'Wrong routes': (q) => (q.routeHash = 'changed'),
      'Wrong original': (q) => (q.review.sha256 = 'changed'),
      'Wrong comparison': (q) => (q.comparison = 'changed'),
    })) {
      const q = structuredClone(quality);
      mutate(q);
      reject(name, () => decide(q));
    }
    assert.equal(rejected.length, 25);
    assert.deepEqual(rejected, saved.rejected);
    t.diagnostic(
      JSON.stringify({
        listings: rows.length,
        routes: routes.length,
        routeHash: approved.routeHash,
        rejected,
      }),
    );
    const proof = check();
    const hash = saved.source.sha256;
    const covered = (coverage, digest = hash) =>
      covers({ dir, hash: digest, coverage }, candidate.audit, now);
    assert(covered(proof));
    assert(!covered(structuredClone(proof)));
    assert(!covered(proof, sha('other candidate')));
    assert(!covers({ dir, hash, coverage: proof }, { ...candidate.audit, changes: [{}] }, now));
    const run = (p) => scope(p, p.step, candidate, hash, c, dir);
    const historicalStart = pinned({
      reference: root + '/start-plan.json',
      sha256: '17dfd0ea62cfbf7725b61494d3e7ac0860547a9405f871e222bdc3a58ac733bb',
    });
    const start = bind(historicalStart);
    assert(covered(run(start)));
    assert.throws(() => run({ ...start, candidateId: sha('changed') }), { code: 'ERR_ASSERTION' });
    const attempt = json(dir + '/attempt.json');
    const attemptDir = cfg.b1Store + '/attempts/' + attempt.attemptId;
    for (const [step, planDigest, sequence, expectedState] of [
      [
        'upload',
        '6bd02c6b6ecd1ee906f133880887b839ded1a14e8fa721e13a4a86a6e7da8736',
        2,
        'candidate-build-qualified',
      ],
      [
        'promote',
        '80d7727d0258cff5efe0c2e14757ae30e0f918cec25ea4dd2b6a36879df1e71d',
        5,
        'hosted-version-verified',
      ],
    ]) {
      const p = bind(pinned({ reference: root + '/' + step + '-plan.json', sha256: planDigest }));
      const intent = pinned(p.intent);
      now = Date.parse(intent.intendedAt);
      const headPath = attemptDir + '/head.json';
      const completed = json(headPath);
      assert.equal(completed.candidateId, attempt.candidateId);
      const event = pinned({
        reference: attemptDir + '/' + String(sequence).padStart(6, '0') + '.json',
        sha256: intent.sourceHeadSha256,
      });
      assert.deepEqual(
        [event.state, event.sequence, event.candidateId],
        [expectedState, sequence, attempt.candidateId],
      );
      // Only simulate the as-of pointer. Both referenced event files and the
      // current completed pointer remain untouched. No write API is called.
      const historical = Buffer.from(
        JSON.stringify({ ...completed, sequence, eventSha256: intent.sourceHeadSha256 }),
      );
      const read = fs.readFileSync;
      const replay = t.mock.method(fs, 'readFileSync', (name, ...args) =>
        name === headPath ? historical : read(name, ...args),
      );
      try {
        assert(covered(run(p)));
        for (const patch of [{ attemptId: 'wrong' }, { versionId: 'wrong' }, { operation: p.review.input }])
          assert.throws(() => run({ ...p, ...patch }), { code: 'ERR_ASSERTION' });
      } finally {
        replay.mock.restore();
        replay.mock.resetCalls();
      }
      assert.deepEqual(json(headPath), completed);
      assert.throws(() => run(p), {
        code: 'ERR_ASSERTION',
        actual: intent.sourceHeadSha256,
        expected: completed.eventSha256,
      });
    }
    now = Date.parse(plan.expiresAt);
    assert.throws(() => check(), { code: 'ERR_ASSERTION' });
    assert(!covered(proof));
    // A fresh simulated observation-only plan cannot yield mutation coverage.
    const observe = {
      ...historicalStart,
      step: 'reconcile',
      attemptId: attempt.attemptId,
      approvedAt: plan.expiresAt,
      expiresAt: new Date(now + 60000).toISOString(),
    };
    assert(!covered(run(observe)));
    assert.throws(() => run({ ...observe, candidateId: sha('wrong') }), { code: 'ERR_ASSERTION' });
    t.diagnostic(
      'Checked start, historical upload and promotion scopes, both advanced-head refusals, expiry and observation-only reconciliation',
    );
    assert.deepEqual(candidate, original);
    assert.deepEqual(pinned(saved.source), original);
  });
