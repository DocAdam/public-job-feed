'use strict';

// Run directly on macOS. --fixture-only exercises the installer and policy
// structure where nested sandbox-exec is unavailable. It cannot qualify macOS.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { runRelease } = require('../lib/cooperative-package-stages');
const { assertSandbox, sandbox, leafProfile } = require('../lib/cooperative-leaf');
const { receiptName } = require('../lib/feed-release-evidence');

async function specification(root, id) {
  // Capture the real release specification before launching any collection or build.
  const stop = new Error('captured');
  let spec;
  const owner = { root, async leaf(value) { spec = value; throw stop; } };
  await assert.rejects(runRelease(owner, {
    FEED_RUN_ID: id, FEED_REFRESH_TOKEN: randomUUID(), PJF_COOPERATIVE_OFFLINE: '1'
  }), e => e === stop);
  assert.equal(spec.scope, 'public-release');
  assert.equal(spec.policy.offline, true);
  return spec;
}

// This function runs in the restricted child for native qualification.
async function exercise({ modulePath, jobs, stage, names, missing, probes, native, interrupt }) {
  const check = require('node:assert/strict');
  const io = require('node:fs/promises');
  const { promoteStaged } = require(modulePath);
  if (native) {
    for (const target of probes) {
      await check.rejects(io.writeFile(target, 'forbidden', { flag: 'wx' }),
        e => ['EPERM', 'EACCES'].includes(e.code) && e.path === target);
    }
  }
  if (interrupt) {
    // End only this disposable worker immediately after saving the old cache.
    const rename = io.rename;
    io.rename = async (src, dst) => {
      await rename(src, dst);
      if (src === interrupt && dst.startsWith(stage + '/previous/')) process.exit(23);
    };
  }
  const install = () => promoteStaged(jobs, stage, names, { files: true });
  if (missing) {
    await check.rejects(install(), e => e.cause?.code === 'ENOENT' && e.cause.path === missing);
    await check.rejects(install(), e => e.code === 'EEXIST' && e.path === stage + '/previous');
  } else await install();
}

async function trial(root, native, kind) {
  const id = randomUUID(), spec = await specification(root, id);
  const jobs = path.join(root, 'data/jobs'), stage = path.join(jobs, '.release-' + id);
  const health = 'reports/curated-submissions-health.json', cache = 'state/curated-submissions-cache.json';
  const names = ['index/batch-index.json', health, 'reports/curated-submissions-included.json',
    cache, 'reports/' + receiptName];
  const missing = kind === 'rollback' ? path.join(stage, cache) : null;
  const probes = ['reports/unrelated.json', 'state/unrelated.json', 'state/feed-refresh.lock',
    'state/.curated-submissions-cache.json.1.2.tmp', 'reports/.curated-submissions-health.json.1.2.tmp']
    .map(n => path.join(jobs, n));
  function put(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value, { flag: 'wx' });
  }
  // A supervised run already has the lock directory. Never grant directory creation.
  fs.mkdirSync(path.join(jobs, 'state'), { recursive: true });
  for (const n of names) {
    const target = path.join(jobs, n), pending = path.join(stage, n);
    assert(spec.policy.literals.includes(target) && spec.expectedOutputs.includes(target), n);
    if (kind !== 'create' || (n !== cache && n !== health)) put(target, 'old-' + n);
    if (pending !== missing) put(pending, 'new-' + n);
  }
  for (const target of probes) {
    assert(!spec.policy.literals.includes(target));
    assert(!spec.policy.subpaths.some(dir => target.startsWith(dir + path.sep)));
    assert(!spec.policy.regexes.some(re => new RegExp(re).test(target)));
  }
  const interrupt = kind === 'interrupt' ? path.join(jobs, cache) : null;
  const input = { modulePath: require.resolve('../lib/staged-publication'), jobs, stage,
    names, missing, probes, native, interrupt };
  const code = '(' + exercise + ')(' + JSON.stringify(input) +
    ').then(() => console.log("OK"), e => {console.error(e); process.exitCode=1;})';
  const worker = [process.execPath, '-e', code];
  const [program, ...args] = native ? [sandbox, '-p', leafProfile(spec.policy), ...worker] : worker;
  const r = spawnSync(program, args, {
    cwd: root, env: { NODE_DISABLE_COMPILE_CACHE: '1' }, encoding: 'utf8', timeout: 30000
  });
  assert.ifError(r.error);
  assert.equal(r.status, interrupt ? 23 : 0, r.stderr || r.signal || 'Unexpected child exit');
  if (interrupt) {
    // An abrupt exit leaves mixed output. The receipt must remain old.
    assert(!fs.existsSync(interrupt));
    assert.equal(fs.readFileSync(path.join(stage, 'previous', cache), 'utf8'), 'old-' + cache);
    assert.equal(fs.readFileSync(path.join(stage, cache), 'utf8'), 'new-' + cache);
    assert.equal(fs.readFileSync(path.join(jobs, health), 'utf8'), 'new-' + health);
    assert.equal(fs.readFileSync(path.join(stage, 'previous', health), 'utf8'), 'old-' + health);
    assert.equal(fs.readFileSync(path.join(jobs, names.at(-1)), 'utf8'), 'old-' + names.at(-1));
  } else {
    assert.equal(r.stdout.trim(), 'OK');
    for (const n of names) {
      assert.equal(fs.readFileSync(path.join(jobs, n), 'utf8'), (missing ? 'old-' : 'new-') + n);
      const pending = path.join(stage, n);
      if (missing && pending !== missing) assert.equal(fs.readFileSync(pending, 'utf8'), 'new-' + n);
    }
  }
  for (const p of probes) assert(!fs.existsSync(p));
  assert.equal(fs.existsSync(stage), Boolean(missing || interrupt));
}

async function main() {
  const native = process.argv.length === 2;
  if (native) assertSandbox();
  else assert.deepEqual(process.argv.slice(2), ['--fixture-only']);
  for (const kind of ['replace', 'create', 'rollback', 'interrupt']) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'release-grant-'));
    try { await trial(root, native, kind); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  console.log(native ? 'PASS macOS curated promotion, denied writes, rollback and interruption' :
    'PASS fixture only, native sandbox remains unverified');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
