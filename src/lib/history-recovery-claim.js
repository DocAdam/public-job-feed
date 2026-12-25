'use strict';
// The daily controller owns incident validation, process checks and final proof.
// This module owns the atomic transfer and the physical identities it preserves.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { durableNew, syncDirectory } = require('./cooperative-claim');
const { promotionFile: file, promotionDirectory: folder } = require('./fixture-package-inventory');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const absent = p => assert(!fs.lstatSync(p, { throwIfNoEntry: false }), 'Recovery path already present: ' + p);
const operation = 'history-recovery';
const helper = path.join(__dirname, 'history-claim-swap.py');
const json = name => JSON.parse(fs.readFileSync(name, 'utf8'));

function checkWorker({ scope, command, args, policy, register }) {
  assert.equal(policy?.offline, true);
  if (register === true) {
    assert(['history-file', 'history-storage', 'history-prepare', 'history-inspect',
      'history-restore-inspect', 'history-restore-report'].includes(scope));
    assert.equal(command, process.execPath);
    return;
  }
  // Only these three read-only commands run without Node registration.
  assert.equal(register, false);
  for (const key of ['literals', 'subpaths', 'regexes']) assert(!policy[key]?.length);
  if (scope === 'history-drive-info') {
    assert.equal(command, '/usr/sbin/diskutil');
    assert.deepEqual(args, ['info', '-plist', '/Volumes/PJF-Backup']);
  } else if (scope === 'history-drive-plist') {
    assert.equal(command, '/usr/bin/plutil');
    assert.deepEqual(args, ['-convert', 'json', '-o', '-', '--', '-']);
  } else {
    assert.equal(scope, 'history-open-file-check');
    assert.equal(command, '/usr/sbin/lsof');
    assert.deepEqual(args, ['-O', '-t', '--', args[3]]);
    assert(path.isAbsolute(args[3]));
  }
}

function identity(name, directory = false) {
  const s = fs.lstatSync(name);
  assert.equal(fs.realpathSync(name), name);
  assert.equal(s.uid, process.getuid());
  assert(Number.isSafeInteger(s.dev) && Number.isSafeInteger(s.ino));
  if (directory) {
    assert(s.isDirectory() && !(s.mode & 0o022));
    return folder(name);
  }
  assert(s.isFile() && s.nlink === 1 && (s.mode & 0o7777) === 0o600 && s.size < 1024 * 1024);
  return file(name);
}

function stopped(pid) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  try { process.kill(pid, 0); }
  catch (e) { if (e.code === 'ESRCH') return; throw e; }
  throw Error('Previous operation PID still present');
}

function timestamp(value) {
  const epoch = Date.parse(value);
  assert.equal(new Date(epoch).toISOString(), value);
  return epoch;
}

function acquire(root, transition, claimHandle) {
  assert.equal(process.platform, 'darwin');
  assert.equal(fs.realpathSync(root), root);
  const { dailyFd, predecessor, outerSha256, innerSha256, verify } = transition;
  assert.match(predecessor, uuid);
  assert(Number.isSafeInteger(dailyFd) && dailyFd >= 3);
  assert.equal(typeof verify, 'function');
  const encoded = JSON.stringify(transition.binding);
  assert(encoded && Buffer.byteLength(encoded) < 512 * 1024);
  const binding = JSON.parse(encoded);
  assert(binding && typeof binding === 'object' && !Array.isArray(binding) && Object.keys(binding).length);
  assert.deepEqual(binding, transition.binding);

  const runId = randomUUID();
  const evidence = path.join(root, 'operation-' + runId);
  const previous = path.join(root, 'operation-' + predecessor);
  const claimPath = path.join(root, 'operation.lock');
  const releaseBarrier = path.join(root, 'operation.release');
  const innerPath = path.join(root, 'data/jobs/state/feed-refresh.lock');
  const savedOuter = path.join(evidence, 'original-outer');
  const savedInner = path.join(evidence, 'original-inner');
  const record = path.join(evidence, 'predecessor.json');
  const failed = path.join(previous, 'recovery.json');
  const daily = path.join(root, '.gdj-daily.lock');
  const rootStat = fs.lstatSync(root);
  const dirs = [root, path.join(root, 'data'), path.join(root, 'data/jobs'), path.dirname(innerPath), previous];
  const pins = dirs.map(p => identity(p, true));
  assert.equal(pins.at(-1).mode, 0o700);
  const latch = identity(daily);
  assert.equal(fs.lstatSync(daily).size, 0);
  const outer = identity(claimPath), inner = identity(innerPath), recovery = identity(failed);
  assert.equal(outer.sha256, outerSha256);
  assert.equal(inner.sha256, innerSha256);
  const old = json(claimPath), feed = json(innerPath), rec = json(failed);
  assert.deepEqual(Object.keys(old).sort(), ['operation', 'pid', 'runId', 'startedAt', 'token']);
  assert.deepEqual(Object.keys(feed).sort(), ['pid', 'startedAt', 'token']);
  assert.deepEqual([old.operation, old.runId, old.pid], ['refresh', predecessor, feed.pid]);
  assert.match(old.token, uuid);
  assert.match(feed.token, uuid);
  assert.notEqual(feed.token, old.token);
  assert.deepEqual(Object.keys(rec).sort(), ['kind', 'ownerPid', 'reason', 'runId', 'time']);
  assert.deepEqual([rec.runId, rec.ownerPid, rec.kind], [predecessor, old.pid, 'refresh']);
  assert.match(rec.reason, /^RECOVERY_REQUIRED:/);
  assert(timestamp(old.startedAt) <= timestamp(feed.startedAt) && timestamp(feed.startedAt) < timestamp(rec.time));

  function checkStatic() {
    stopped(old.pid);
    absent(path.join(root, 'data/jobs/state/maintenance.lock'));
    absent(path.join(root, 'data/jobs/batches/.batch-maintenance.lock'));
    assert.deepEqual(dirs.map(p => identity(p, true)), pins);
    assert.deepEqual(identity(failed), recovery);
    assert.deepEqual(identity(daily), latch);
    const fd = fs.fstatSync(dailyFd);
    assert.deepEqual([fd.dev, fd.ino], [latch.device, latch.inode]);
    for (const name of ['released.json', 'release-intent.json', 'release-failed.json', 'selection-ready.json']) {
      absent(path.join(previous, name));
    }
  }
  function step(action, extra = {}) {
    execFileSync('/usr/bin/python3', ['-IB', helper, action], {
      cwd: root, stdio: ['pipe', 'pipe', 'pipe', dailyFd],
      env: { PATH: '/usr/bin:/bin' }, timeout: 15000,
      input: JSON.stringify({ runId, predecessor, latch, outer, inner, recovery, pins, ...extra })
    });
  }
  function confirm(phase) {
    assert.equal(verify({ phase, root, runId, evidence, binding: JSON.parse(encoded) }), true,
      'Controller did not confirm ' + phase);
  }
  absent(releaseBarrier);
  absent(evidence);
  checkStatic();
  step('check');
  confirm('before-handoff');
  checkStatic();
  absent(releaseBarrier);
  assert.deepEqual(identity(claimPath), outer);
  assert.deepEqual(identity(innerPath), inner);
  fs.mkdirSync(evidence, { mode: 0o700 });
  syncDirectory(root);
  const evidenceStat = fs.lstatSync(evidence);
  const ledger = identity(evidence, true);
  durableNew(record, JSON.stringify({ version: 1, kind: operation, runId, predecessor,
    ownerPid: process.pid, previousPid: old.pid, outer, inner, binding }) + '\n');
  const link = identity(record);
  const bytes = JSON.stringify({ pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString(),
    operation, runId }) + '\n';
  const fd = fs.openSync(savedOuter, 'wx', 0o600);
  let open = true;
  function close() {
    if (open) { open = false; fs.closeSync(fd); }
  }
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    syncDirectory(evidence);
    const next = identity(savedOuter);
    const pending = fs.fstatSync(fd);
    assert.deepEqual([pending.dev, pending.ino], [next.device, next.inode]);
    step('exchange', { ledger, link, next });

    function held() {
      checkStatic();
      absent(innerPath);
      assert.deepEqual(identity(evidence, true), ledger);
      assert.deepEqual(identity(record), link);
      assert.deepEqual(identity(savedInner), inner);
      assert.deepEqual(identity(savedOuter), outer);
      assert.deepEqual(identity(claimPath), next);
      for (const name of ['selection-ready.json', 'recovery.json', 'released.json', 'release-failed.json']) {
        absent(path.join(evidence, name));
      }
    }
    held();
    absent(releaseBarrier);
    confirm('after-handoff');
    held();
    absent(releaseBarrier);

    function beforeRemoval() {
      const intent = path.join(evidence, 'release-intent.json');
      const intentPin = identity(intent), barrier = identity(releaseBarrier);
      const marker = json(releaseBarrier), data = json(intent);
      assert.deepEqual(marker, { runId, kind: operation, claim: next, evidence, intent: intentPin });
      assert.deepEqual([data.runId, data.kind, data.ownerPid], [runId, operation, process.pid]);
      assert(!('selection' in data) && data.completed >= 3);
      held();
      confirm('before-release');
      held();
      assert.deepEqual(identity(intent), intentPin);
      assert.deepEqual(identity(releaseBarrier), barrier);
      step('verify', { ledger, link, next });
    }
    return claimHandle({ directory: root, rootStat, evidence, evidenceStat, claimPath, releaseBarrier,
      fd, identity: pending, bytes, runId, operation, close, isOpen: () => open, beforeRemoval });
  } catch (error) {
    // Do not unlink an uncertain successor or attempt a second exchange.
    close();
    throw error;
  }
}

module.exports = { acquire, checkWorker };
