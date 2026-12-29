'use strict';
// Preserve the acceptance-time audit. Supplement only the observations whose
// age exceeds the package window. The daily launcher serializes these checks.
const fs = require('node:fs'),
  assert = require('node:assert/strict');
const { sha, file, json, record, present, directory } = require('../fixture-trend-contract');
const { syncDirectory } = require('../cooperative-claim');
const { windowMs, digest } = require('./correction-evidence');
const { policyFor, profile } = require('./settings');
const { idle } = require('./admission');
const { prior, validateAudit } = require('./corrections');
const hex = /^[0-9a-f]{64}$/;
function targets(registry, audit) {
  const result = new Map();
  function add(url, original, watch) {
    const route = sha(url);
    assert.equal(original.route, route);
    assert(!result.has(route));
    result.set(route, { url, original, current: original, watch });
  }
  const { items, reviews } = audit.corrections;
  items.forEach((x, i) => {
    if (x.action === 'ABSENT' || x.action === 'HOLD') return;
    assert(['REUSE', 'RETIRE', 'RETIRED'].includes(x.action));
    x.evidence.forEach((e, j) => add(registry.records[i].routes[j].URL, e, false));
  });
  reviews.forEach((x, i) => {
    if (x.action === 'ABSENT' || x.action === 'HOLD') return;
    assert.equal(x.action, 'RESOLVED');
    const url = registry.reviewOnly[i].urls.find((u) => sha(u) === x.route);
    assert(url);
    add(url, x.result, true);
  });
  return result;
}
function classify(target, obs, at) {
  const when = Date.parse(obs?.checkedAt);
  if (obs?.error || !obs || (target.watch && !obs.verified)) {
    return ['closed', 'contradictory', 'expired-posting', 'insufficient-or-conflicting'].includes(
      obs?.error,
    ) || obs?.outcome === 'confirmedInvalid'
      ? 'CHANGED'
      : 'UNAVAILABLE';
  }
  if (
    obs.route !== target.original.route ||
    obs.facts !== target.original.facts ||
    (target.watch && (obs.title !== target.original.title || obs.outcome !== 'passed')) ||
    (obs.validThrough && !(Date.parse(obs.validThrough) > at))
  )
    return 'CHANGED';
  if (
    !hex.test(obs.sample) ||
    !(when > Date.parse(target.current.checkedAt) && when <= at && at - when <= windowMs)
  )
    return 'UNAVAILABLE';
  return 'MATCH';
}
// Each supplement has a small, immutable receipt outside its evidence directory.
// A prefix alone cannot tell a delayed release that its last observation was lost.
const receiptPrefix = 'correction-proof-';
function receipts(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(receiptPrefix))
    .sort();
}
function proofFile(path) {
  const st = fs.lstatSync(path);
  assert(
    st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077),
    'Unsafe correction proof',
  );
  return fs.readFileSync(path);
}
function complete({ dir, hash }, audit) {
  const done = json(dir + '/done.json');
  const candidate = json(dir + '/candidate.json');
  const accepted = json(dir + '/accepted.json');
  const policy = json(dir + '/policy.json');
  assert.equal(done.candidate, hash);
  assert.equal(file(dir + '/candidate.json').sha256, hash);
  assert.equal(done.request, file(dir + '/request.json').sha256);
  assert.equal(json(dir + '/launch.json').request, done.request, 'Broken recovery chain');
  assert.deepEqual(candidate.archive, json(dir + '/backup.json'), 'Broken recovery chain');
  assert.deepEqual(
    [accepted.current.id, accepted.current.generation],
    [candidate.packageId, candidate.generation],
  );
  assert.deepEqual(accepted.audit, audit);
  assert.deepEqual(candidate.audit, audit);
  assert.equal(policy.version, 2);
  assert.equal(policy.parent, audit.corrections.parent);
  const registry = require('./settings').pinned(policy.registry);
  assert.equal(digest(registry), audit.policySha256);
  return registry;
}
function read(registry, audit, now, binding, historyOnly = false) {
  const tracked = targets(registry, audit);
  const folder = binding && binding.dir + '/correction-checks';
  let parent = null,
    sequence = 0;
  const expected = binding ? receipts(binding.dir) : [];
  let previousTime = Date.parse(audit.asOf);
  if (folder && present(folder)) {
    directory(folder);
    const st = fs.statSync(folder);
    assert(st.uid === process.getuid() && !(st.mode & 0o077));
    const names = fs.readdirSync(folder).sort();
    assert(names.length, 'Empty correction proof directory');
    for (const name of names) {
      const bytes = proofFile(folder + '/' + name),
        hash = sha(bytes),
        entry = JSON.parse(bytes);
      assert.equal(
        name,
        String(++sequence).padStart(6, '0') + '-' + hash + '.json',
        'Missing or altered correction proof',
      );
      const receipt = receiptPrefix + String(sequence).padStart(6, '0') + '.json';
      assert.equal(expected[sequence - 1], receipt, 'Missing correction proof receipt');
      assert.deepEqual(
        JSON.parse(proofFile(binding.dir + '/' + receipt)),
        { candidate: binding.hash, proof: hash },
        'Changed correction proof receipt',
      );
      assert.equal(entry.version, 1);
      assert.equal(entry.parent, parent);
      assert.equal(entry.candidate, binding.hash);
      assert.equal(entry.registry, digest(registry));
      assert.equal(entry.audit, digest(audit));
      const at = Date.parse(entry.at);
      assert(at <= now && at >= previousTime && entry.results.length, 'Invalid correction proof time');
      previousTime = at;
      const seen = new Set();
      for (const { route, observation } of entry.results) {
        const t = tracked.get(route);
        assert(t && !seen.has(route) && t.status !== 'CHANGED');
        assert(at - Date.parse(t.current.checkedAt) > windowMs, 'Unexpected renewal of fresh proof');
        seen.add(route);
        t.status = classify(t, observation, at);
        if (t.status === 'MATCH') t.current = observation;
      }
      parent = hash;
    }
  }
  assert.equal(sequence, expected.length, 'Missing final correction proof or directory');
  if (historyOnly) return tracked;
  const stale = [];
  for (const [route, t] of tracked) {
    assert(t.status !== 'CHANGED', 'Changed posting evidence requires review');
    assert(!t.current.validThrough || Date.parse(t.current.validThrough) > now, 'Expired posting');
    const age = now - Date.parse(t.current.checkedAt);
    assert(age >= 0, 'Future correction evidence');
    if (age > windowMs || t.status === 'UNAVAILABLE') stale.push(route);
  }
  return { tracked, folder, parent, sequence, stale };
}
// A later edition must not erase material changes observed after acceptance.
function carryChanges(dir, hash, audit, history) {
  if (!present(dir + '/correction-checks') && !receipts(dir).length) return;
  const registry = complete({ dir, hash }, audit);
  const checked = read(registry, audit, Date.now(), { dir, hash }, true);
  const changed = (e) => checked.get(e.route)?.status === 'CHANGED';
  for (const x of history.items) if (x.evidence.some(changed)) x.requiresDecision = true;
  for (const x of history.reviews) if (x.result && changed(x.result)) x.blocked = true;
}
function requireFresh(registry, audit, now, binding) {
  if (binding) complete(binding, audit);
  const info = read(registry, audit, now, binding);
  if (info.stale.length)
    throw Object.assign(Error('Stale correction evidence'), {
      code: 'STALE_CORRECTIONS',
      routes: info.stale,
      retry: info.stale.every((k) => info.tracked.get(k).status !== 'UNAVAILABLE'),
    });
}
function selected(c, hash, coverage) {
  const { days, version } = require('./workflow');
  idle(c.root);
  assert.equal(version(c.root), c.feedRevision);
  assert.equal(version(c.site), c.siteRevision);
  assert.deepEqual(require('./settings').settings(c.root), c);
  const last = days(c.state).at(-1);
  assert(last?.done && hex.test(hash), 'A completed candidate is required');
  const dir = last.dir;
  require('./decline').assertOpen(c, dir);
  assert(!present(dir + '/completion.json'));
  const request = json(dir + '/request.json');
  assert.deepEqual(request.profileId, file(profile(c.root)));
  assert.equal(request.revision, c.feedRevision);
  assert.equal(request.siteRevision, c.siteRevision);
  const history = prior(c, 1);
  const savedPolicy = json(dir + '/policy.json');
  assert.deepEqual(savedPolicy, { version: 2, registry: c.policy, parent: history.parent });
  const candidate = json(dir + '/candidate.json');
  assert.equal(file(dir + '/candidate.json').sha256, hash);
  assert.equal(json(dir + '/done.json').candidate, hash);
  const { current, audit } = json(dir + '/accepted.json');
  assert.equal(candidate.state, 'QUALITY_REVIEW_REQUIRED');
  assert.deepEqual(candidate.audit, audit);
  assert.equal(current.generation, candidate.generation);
  assert.equal(current.id, candidate.packageId);
  const { m } = require('./readers').head(c);
  assert.deepEqual([m.id, m.generation, m.journal], [current.id, current.generation, current.journal]);
  assert.equal(
    file(c.root + '/data/jobs/history/jobs-history.duckdb.history-operation.json').sha256,
    current.journal,
  );
  const baseline = require('./settings').pinned(c.baseline);
  assert.equal(candidate.previousReceipt, baseline.production.sha256);
  assert(
    candidate.packageId >
      require('./settings').pinned({
        reference: baseline.production.receipt,
        sha256: baseline.production.sha256,
      }).packageId,
  );
  const registry = policyFor(c);
  assert.equal(registry.version, 2);
  return { binding: { dir, hash, coverage }, audit, history, registry };
}
function pending(selection, now) {
  const { registry, audit, history, binding } = selection;
  try {
    validateAudit(registry, audit, history, now, binding);
  } catch (e) {
    if (e.code !== 'STALE_CORRECTIONS') throw e;
  }
  return read(registry, audit, now, binding);
}
async function revalidate(c, hash, coverage) {
  const before = selected(c, hash, coverage),
    { binding, registry, audit } = before;
  const start = Date.now(),
    { folder, parent, sequence, tracked, stale } = pending(before, start);
  if (!stale.length) return { state: 'CORRECTIONS_CURRENT', checked: 0, candidateSha256: hash };
  const rows = stale.map((route) => ({ 'Apply Link': tracked.get(route).url, 'Additional Apply Links': '' }));
  const { observations, metrics } = await require('./correction-evidence').collection(registry).finish(rows);
  const after = selected(c, hash, coverage);
  assert.deepEqual(after, before, 'Candidate changed during revalidation');
  const now = Date.now(),
    next = pending(after, now);
  assert.equal(next.parent, parent);
  const results = stale.map((route) => {
    const observation = observations.get(tracked.get(route).url) ?? { error: 'missing' };
    if (!observation.error && (!tracked.get(route).watch || observation.verified))
      assert(Date.parse(observation.checkedAt) >= start, 'Observation predates the request');
    return { route, observation };
  });
  if (!present(folder)) {
    fs.mkdirSync(folder, { mode: 0o700 });
    syncDirectory(binding.dir);
  }
  const entry = {
    version: 1,
    candidate: hash,
    registry: digest(registry),
    audit: digest(audit),
    parent,
    at: new Date(now).toISOString(),
    results,
    metrics,
  };
  const proofHash = sha(JSON.stringify(entry) + '\n');
  const name = String(sequence + 1).padStart(6, '0') + '-' + proofHash + '.json';
  // Either missing half stops use and recovery. Never replace an interrupted write.
  const receipt = receiptPrefix + String(sequence + 1).padStart(6, '0') + '.json';
  record(binding.dir + '/' + receipt, { candidate: hash, proof: proofHash });
  assert.equal(record(folder + '/' + name, entry).sha256, proofHash);
  validateAudit(registry, audit, after.history, Date.now(), binding);
  return { state: 'CORRECTIONS_CURRENT', candidateSha256: hash, checked: results.length, proofHash, metrics };
}
module.exports = { requireFresh, revalidate, carryChanges };
