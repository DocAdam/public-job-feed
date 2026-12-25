'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function durableNew(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDirectory(path.dirname(file));
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}

function acquireClaim(root, operation, { runId = randomUUID(), token = randomUUID() } = {}) {
  if (!['refresh', 'maintenance'].includes(operation)) throw Error('Unknown cooperative operation');
  const directory = fs.realpathSync(root);
  const rootStat = fs.statSync(directory);
  const claimPath = path.join(directory, 'operation.lock');
  const releaseBarrier = path.join(directory, 'operation.release');
  if (fs.lstatSync(releaseBarrier, { throwIfNoEntry: false })) {
    throw Object.assign(Error('A cooperative release needs reconciliation'), { code: 'RECOVERY_REQUIRED' });
  }
  const evidence = path.join(directory, 'operation-' + runId);
  const bytes = JSON.stringify({
    pid: process.pid, token, startedAt: new Date().toISOString(), operation, runId
  }) + '\n';
  const fd = fs.openSync(claimPath, 'wx', 0o600);
  let open = true;
  function close() {
    if (open) {
      fs.closeSync(fd);
      open = false;
    }
  }
  try {
    if (fs.lstatSync(releaseBarrier, { throwIfNoEntry: false })) {
      const current = fs.lstatSync(claimPath);
      if (current.isFile() && current.nlink === 1 && current.size === 0 &&
          sameIdentity(current, fs.fstatSync(fd)) && sameIdentity(fs.lstatSync(directory), rootStat)) {
        fs.unlinkSync(claimPath);
        syncDirectory(directory);
      }
      throw Object.assign(Error('A prior cooperative release appeared during acquisition'), { code: 'RECOVERY_REQUIRED' });
    }
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    syncDirectory(directory);
    const identity = fs.fstatSync(fd);
    fs.mkdirSync(evidence, { mode: 0o700 });
    syncDirectory(directory);
    const evidenceStat = fs.lstatSync(evidence);

    return claimHandle({ directory, rootStat, evidence, evidenceStat, claimPath, releaseBarrier,
      fd, identity, bytes, runId, operation, close, isOpen: () => open });
  } catch (error) {
    // Preserve a claim whenever its exact unused identity cannot be verified.
    close();
    throw error;
  }
}

function claimHandle({ directory, rootStat, evidence, evidenceStat, claimPath, releaseBarrier,
  fd, identity, bytes, runId, operation, close, isOpen, beforeRemoval }) {
  function verify() {
    const current = fs.lstatSync(claimPath);
    if (!isOpen() || !sameIdentity(fs.lstatSync(directory), rootStat) ||
        !sameIdentity(fs.lstatSync(evidence), evidenceStat) ||
        !current.isFile() || current.nlink !== 1 || !sameIdentity(current, identity) ||
        !sameIdentity(fs.fstatSync(fd), identity) || fs.readFileSync(claimPath, 'utf8') !== bytes) {
      throw Error('Cooperative operation claim or evidence changed');
    }
  }

  function remove(finalCheck) {
    verify();
    if (beforeRemoval) {
      if (typeof finalCheck !== 'function') throw Error('Missing recovery release check');
      beforeRemoval();
      finalCheck();
      verify();
    }
    fs.unlinkSync(claimPath);
    syncDirectory(directory);
    close();
  }

  verify();
  return Object.freeze({ runId, operation, root: directory, claimPath, releaseBarrier, evidence, bytes, fd, identity, verify, remove, close });
}

function acquireRecoveryClaim(root, transition) {
  return require('./history-recovery-claim').acquire(root, transition, claimHandle);
}

module.exports = { acquireClaim, acquireRecoveryClaim, durableNew, syncDirectory };
