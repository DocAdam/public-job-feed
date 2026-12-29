'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { file, json, present, sha } = require('../fixture-trend-contract');
const { validate } = require('./policy');
const profile = (root) => path.join(root, '.gdj-daily.json');
function pinned(ref) {
  assert.equal(fs.realpathSync(ref.reference), ref.reference);
  const bytes = fs.readFileSync(ref.reference);
  assert.equal(sha(bytes), ref.sha256, 'Evidence changed: ' + ref.reference);
  return JSON.parse(bytes);
}
function settings(root) {
  const name = profile(root);
  file(name);
  const s = fs.statSync(name);
  assert(s.uid === process.getuid() && !(s.mode & 0o077) && s.nlink === 1);
  const c = json(name);
  assert.equal(c.root, root);
  assert.equal(c.mode, 'supervised');
  assert.equal(fs.realpathSync(root), root);
  assert(!present(root + '/.verified-releases') && !present(root + '/selection-plan.json'));
  assert.deepEqual(json(root + '/verified-readers.json'), { format: 'gdj-local-readers/v1' });
  for (const dir of [c.site, c.state]) {
    assert.equal(fs.realpathSync(dir), dir);
    assert(!dir.startsWith(root + '/') && root !== dir);
  }
  const st = fs.statSync(c.state);
  assert(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077));
  assert(!c.state.startsWith(c.site + '/') && c.state !== c.site);
  require('./decline').checkProfile(c);
  return c;
}
// All operating references must survive project handoff and package retention.
function privateInput(c, ref) {
  const allowed = [c.state, path.join(path.dirname(c.state), 'operational-evidence')];
  const base = allowed.find((d) => ref.reference.startsWith(d + '/'));
  assert(
    base && fs.realpathSync(ref.reference) === ref.reference,
    'Correction evidence outside private storage',
  );
  for (let dir = path.dirname(ref.reference); dir.length >= base.length; dir = path.dirname(dir)) {
    const s = fs.lstatSync(dir);
    assert(s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o022), 'Unprotected evidence folder');
  }
  const st = fs.lstatSync(ref.reference);
  assert(
    st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077),
    'Unprotected evidence file',
  );
}
function policyFor(c, watch = () => {}) {
  watch(c.policy.reference);
  const policy = pinned(c.policy);
  if (policy.version === 2) {
    const check = ref => {
      watch(ref.reference);
      privateInput(c, ref);
    };
    for (const ref of [c.policy, policy.original, policy.authority, policy.sourceCsv]) check(ref);
    for (const r of policy.reviewOnly) if (r.resolution) check(r.resolution);
    const rules = require('./corrections').open(policy);
    const seen = new Map();
    for (const ref of [policy.sourceCsv, ...rules.flatMap((r) => r.provenance)]) {
      if (!seen.has(ref.reference)) {
        check(ref);
        seen.set(ref.reference, file(ref.reference).sha256);
      }
      assert.equal(seen.get(ref.reference), ref.sha256, 'Changed correction evidence');
    }
    return policy;
  }
  validate(policy);
  for (const r of policy.records)
    for (const ref of r.provenance) {
      watch(ref.reference);
      assert.equal(file(ref.reference).sha256, ref.sha256);
    }
  return policy;
}
function grant(root, scope) {
  require('../cooperative-operation').assertOperationUse(root);
  const claim = json(root + '/operation.lock'),
    invocation = process.env.PJF_LEAF_INVOCATION;
  assert.match(invocation, require('../release-evidence').uuid);
  assert.equal(claim.pid, process.ppid);
  assert.equal(claim.operation, 'refresh');
  const ledger = root + '/operation-' + claim.runId;
  const g = json(ledger + '/' + scope + '-' + invocation + '/grant.json');
  assert.deepEqual(
    [g.scope, g.runId, g.cwd, g.invocation, g.ownerPid],
    [scope, claim.runId, root, invocation, claim.pid],
  );
  const run = json(root + '/data/jobs/reports/refresh-run.json');
  assert.deepEqual(
    [run.Status, run.RunId, run.OwnershipRelease.OperationId],
    ['RUNNING', process.env.FEED_RUN_ID, claim.runId],
  );
  const plan = json(ledger + '/daily-plan.json');
  assert.deepEqual(plan.profile, file(profile(root)));
  assert.equal(plan.run, run.RunId);
  return settings(root);
}
module.exports = { settings, profile, policyFor, grant, pinned, privateInput };
