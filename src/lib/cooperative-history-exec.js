'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { AsyncLocalStorage } = require('node:async_hooks');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { directory, file, json, match } = require('./fixture-trend-contract');
const { writerChannel } = require('./fixture-report-channel');
const { isOperationOwner } = require('./cooperative-operation');

const owned = new AsyncLocalStorage();
const ordinaryExec = promisify(execFile);
const native = {
  'history-drive-info': '/usr/sbin/diskutil',
  'history-drive-plist': '/usr/bin/plutil',
  'history-open-file-check': '/usr/sbin/lsof'
};

function withHistoryWorkers(owner, action) {
  if (!owner || !isOperationOwner(owner, owner.root)) throw Error('History requires a live cooperative owner');
  owner.verify();
  return owned.run(owner, action);
}

async function dispatch(owner, scope, args, { maxBuffer = 1024 * 1024, cwd, env = process.env,
  input, roots = [], files = [], receive, sources = [], nodePath } = {}) {
  if (cwd && cwd !== owner.root) throw Error('Unexpected history worker cwd');
  const program = native[scope] || process.execPath;
  const result = await owner.leaf({
    scope, command: program, args, policy: { offline: true, subpaths: roots, literals: files }, register: !native[scope],
    env, timeout: 300000, input, receive, sources, nodePath
  });
  function read(target) {
    if (fs.statSync(target).size > maxBuffer) throw owner.fail(Error('History worker exceeded its output limit'));
    return fs.readFileSync(target, 'utf8');
  }
  const streams = { stdout: read(result.stdoutPath), stderr: read(result.stderrPath) };
  if (result.exit.code !== 0) {
    throw Object.assign(Error(scope + ' exited with ' + result.exit.code), { code: result.exit.code, ...streams });
  }
  return streams;
}

function execHistory(scope, args, options) {
  const owner = owned.getStore();
  if (owner) return dispatch(owner, scope, args, options);
  return ordinaryExec(native[scope] || process.execPath, args, options);
}

// DuckDB may externalize a read-only query. Give each audit a private spill
// subdirectory. Its parent and the input database remain outside the write grant.
const auditScopes = new Set(['history-inspect', 'history-restore-inspect', 'history-restore-report']);
const auditSpillBytes = 512 * 1024 ** 2;
function auditReadOptions(parent) {
  if (parent === undefined) return {};
  const info = directory(parent);
  if (path.dirname(parent) !== fs.realpathSync(os.tmpdir()) ||
      !/^job-history-audit-[A-Za-z0-9]{6}$/.test(path.basename(parent)) ||
      info.mode !== 0o700 || fs.lstatSync(parent).uid !== process.getuid()) {
    throw Error('Invalid private history audit directory');
  }
  return { temp_directory: path.join(parent, 'spill'), max_temp_directory_size: '512MiB' };
}

function execHistoryAudit(scope, args, options) {
  // Unsupervised tools, including recovery from immutable pre-change archives,
  // retain their existing argument lists and resource policy.
  if (!owned.getStore()) return execHistory(scope, args, options);
  return execPrivateAudit(scope, args, options);
}

async function execPrivateAudit(scope, args, options) {
  if (!auditScopes.has(scope) || options.roots) throw Error('Invalid history audit scope');
  const base = fs.realpathSync(os.tmpdir());
  const volume = fs.statfsSync(base, { bigint: true });
  const { HISTORY_CAPACITY } = require('./job-history-migration');
  if (volume.bavail * volume.bsize < BigInt(HISTORY_CAPACITY.minFreeBytes + auditSpillBytes)) {
    throw Error('Insufficient temporary space for read-only history audit');
  }
  const parent = fs.mkdtempSync(path.join(base, 'job-history-audit-'));
  const identity = directory(parent);
  const spill = auditReadOptions(parent).temp_directory;
  if (fs.readdirSync(parent).length) throw Error('History audit directory must be empty');
  let result, failure;
  try {
    result = await execHistory(scope, [...args, '--audit-spill', parent], { ...options, roots: [spill] });
  } catch (error) {
    failure = error;
  }
  try {
    match(directory(parent), identity, 'history audit parent after worker close');
    // Never recursively remove unknown evidence on an interrupted audit.
    if (fs.lstatSync(spill, { throwIfNoEntry: false })) {
      directory(spill);
      fs.rmdirSync(spill);
    }
    fs.rmdirSync(parent);
  } catch (error) {
    const cause = failure || error;
    throw new AggregateError(failure ? [failure, error] : [error],
      cause.message + ' (preserved audit directory ' + parent + ': ' + error.message + ')', { cause });
  }
  if (failure) throw failure;
  return result;
}

function scratch(directoryPath) {
  const real = fs.realpathSync(directoryPath);
  if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(real).startsWith('job-history-bounded-')) throw Error('Invalid history scratch root');
  return real;
}

function execScratchWorker(scope, args, options, directoryPath) {
  const owner = owned.getStore();
  if (!owner) return ordinaryExec(process.execPath, args, options);
  return execHistory(scope, args, { ...options, roots: [scratch(directoryPath)], sources: [args[2]] })
    .catch(error => { throw owner.fail(error); });
}

function importWorker(args, options) {
  const owner = owned.getStore();
  if (!owner) return ordinaryExec(process.execPath, args, options);
  const [, , script, target, token, source, id] = args;
  const root = scratch(target);
  let requested = false;
  function receive(message, child, invocation) {
    if (requested || message?.type !== 'history-prepare' || message.pid !== child.pid || message.invocation !== invocation ||
        !Array.isArray(message.args) || message.args.length !== 7) throw Error('Invalid history preparation request');
    requested = true;
    const [requestedTarget, requestedToken, requestedSource, requestedId, working, nonce] = message.args;
    if (requestedTarget !== target || requestedToken !== token || requestedSource !== source || requestedId !== id) {
      throw Error('History preparation request differs from its storage grant');
    }
    const work = fs.realpathSync(working);
    if (path.dirname(work) !== root || !path.basename(work).startsWith('package-')) throw Error('Unsafe history preparation path');
    const workIdentity = directory(work);
    const lockPath = path.join(root, 'writer.lock');
    const lock = file(lockPath);
    match(json(lockPath), { pid: child.pid, nonce }, 'history preparation lease');
    const prepare = path.join(owner.root, 'src/scripts/job-history-prepare-worker.js');
    const prepEnv = { ...process.env, PJF_HISTORY_STORAGE_PID: String(child.pid), PJF_HISTORY_LOCK_SHA256: lock.sha256 };
    dispatch(owner, 'history-prepare', ['--max-old-space-size=128', prepare, ...message.args], {
      env: prepEnv, roots: [work], sources: [prepare], maxBuffer: 8 * 1024 ** 2
    }).then(streams => {
      owner.verify();
      match(file(lockPath), lock, 'history preparation lease after close');
      match(directory(work), workIdentity, 'history preparation directory');
      if (!child.connected) throw Error('History storage writer disconnected before accepting preparation');
      child.send({ type: 'history-prepare-ack', invocation: message.invocation, stdout: streams.stdout });
    }).catch(error => {
      owner.fail(error);
      child.kill('SIGKILL');
    });
  }
  return dispatch(owner, 'history-storage', args, {
    ...options, env: { ...process.env, PJF_HISTORY_STORAGE_RPC: '1' }, roots: [root], sources: [script], receive
  })
    .catch(error => { throw owner.fail(error); });
}

function prepareWorker(args, options) {
  if (process.env.PJF_HISTORY_STORAGE_RPC !== '1') return ordinaryExec(process.execPath, args, options);
  if (!process.connected || process.ppid !== Number(process.env.PJF_LEAF_OWNER_PID)) throw Error('History storage owner is absent');
  return writerChannel(process.env.PJF_LEAF_INVOCATION)('history-prepare', { args: args.slice(2) }, 300000);
}

module.exports = { withHistoryWorkers, execHistory, execHistoryAudit, execPrivateAudit, auditReadOptions, auditSpillBytes, execScratchWorker, importWorker, prepareWorker,
  hasHistoryOwner: () => Boolean(owned.getStore()), assertHistoryOwner: () => owned.getStore()?.verify() };
