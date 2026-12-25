'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { acquireClaim, acquireRecoveryClaim, durableNew, syncDirectory } = require('./cooperative-claim');
const { assertSandbox, sandbox, leafProfile, closeRestricted } = require('./cooperative-leaf');
const { directory, file, record, match } = require('./fixture-trend-contract');
const liveOwners = new WeakSet();
const ownerRoots = new Map();

function recovery(error) {
  if (error.code === 'RECOVERY_REQUIRED') return error;
  return Object.assign(new Error('RECOVERY_REQUIRED: ' + error.message, { cause: error }), {
    code: 'RECOVERY_REQUIRED'
  });
}

async function withOperation(root, kind, work) {
  assertSandbox();
  const historicalFeedLock = path.join(root, 'data/jobs/state/feed-refresh.lock');
  if (fs.lstatSync(historicalFeedLock, { throwIfNoEntry: false })) {
    throw Object.assign(Error('A feed refresh lock exists; preserve its owner before starting another operation'), { code: 'EEXIST' });
  }
  const claim = acquireClaim(root, kind);
  if (fs.lstatSync(historicalFeedLock, { throwIfNoEntry: false })) {
    try { claim.remove(); } finally { claim.close(); }
    throw Object.assign(Error('A feed refresh lock appeared before any new work started'), { code: 'EEXIST' });
  }
  return runOwner(claim, work);
}

// A failed refresh remains immutable. Its successor owns history only.
// verify({phase, root, runId, evidence, binding}) must synchronously return true
// before and after the exchange and again while the release barrier is held.
// verifyRelease(owner, value) must separately attest the completed work.
async function withRecoveryOperation(root, transition, work) {
  assertSandbox();
  const verifyRelease = transition?.verifyRelease;
  if (typeof work !== 'function' || typeof verifyRelease !== 'function') {
    throw Error('A recovery operation requires work and release verification');
  }
  try {
    const claim = acquireRecoveryClaim(root, transition);
    return await runOwner(claim, work, verifyRelease);
  } catch (error) {
    throw recovery(error);
  }
}

async function runOwner(claim, work, verifyRelease) {
  const kind = claim.operation;
  const historicalFeedLock = path.join(claim.root, 'data/jobs/state/feed-refresh.lock');
  const entries = new Map();
  const terminalChecks = new Map();
  const outputs = new Map();
  const active = new Set();
  const writers = new Set();
  const locks = new Map();
  const cancellation = new AbortController();
  let cancelTimer;
  let releaseMarker;
  let fault;
  let workFinished = false;
  let reportReleaseFailure;
  const fail = error => { fault ||= recovery(error); return fault; };
  function stop(signal, code) {
    fail(Error('Operation owner interrupted by ' + signal)).exitCode = code;
    cancelTimer ||= setTimeout(() => cancellation.abort(), 5000).unref();
  }
  const stopInt = () => stop('SIGINT', 130);
  const stopTerm = () => stop('SIGTERM', 143);
  process.on('SIGINT', stopInt);
  process.on('SIGTERM', stopTerm);

  function verify() {
    if (fault) throw fault;
    claim.verify();
    for (const check of locks.values()) check();
  }

  function save(target, value) {
    claim.verify();
    const identity = record(target, value);
    entries.set(target, identity);
    return identity;
  }

  function verifyEntries() {
    for (const [target, identity] of entries) match(file(target), identity, 'cooperative release evidence');
  }

  // A suite can include separate report and database workers. Include their
  // grants, logs and receipts in the same handoff as the suite itself.
  function verifyWorker({ ledger, accepted }) {
    verify();
    if (path.dirname(ledger) !== claim.evidence) throw Error('Unknown worker ledger');
    for (const name of ['grant.json', 'started.json', 'stdout.log', 'stderr.log', 'closed.json', 'accepted.json']) {
      const target = path.join(ledger, name);
      if (name === 'accepted.json' && !accepted) continue;
      match(file(target), entries.get(target), 'worker handoff ' + target);
    }
  }

  function beforeRelease(name, check) {
    verify();
    if (terminalChecks.has(name) || typeof check !== 'function') throw Error('Invalid terminal output verification');
    terminalChecks.set(name, check);
  }

  function protectOutput(target, identity) {
    verify();
    if (path.resolve(target) !== target || !target.startsWith(claim.root + path.sep)) throw Error('Invalid protected output path');
    match(file(target), identity, 'accepted output');
    outputs.set(target, identity);
  }

  function verifyOutput(target) {
    verify();
    if (outputs.has(target)) match(file(target), outputs.get(target), 'protected output before successor');
  }

  async function verifyOutputs() {
    verify();
    // Keep every proof until the outer claim is released. The feed unlock
    // separates two independent checks of the same accepted state.
    for (const check of terminalChecks.values()) {
      await check();
      verify();
    }
    for (const [target, identity] of outputs) match(file(target), identity, 'protected output at release');
    verify();
  }

  function protectLock(target, { stat, bytes }) {
    verify();
    if (!target.startsWith(claim.root + path.sep) || path.resolve(target) !== target ||
        target === claim.claimPath || locks.has(target)) throw Error('Invalid cooperative inner lock');
    function check() {
      const current = fs.lstatSync(target);
      if (!current.isFile() || current.nlink !== 1 || current.dev !== stat.dev ||
          current.ino !== stat.ino || current.mode !== stat.mode || fs.readFileSync(target, 'utf8') !== bytes) {
        throw Error('Cooperative inner lock identity changed: ' + target);
      }
    }
    check();
    locks.set(target, check);
    return Object.freeze({
      release() {
        verify();
        if (writers.size || locks.get(target) !== check) throw Error('Inner lock still has unresolved grants');
        verifyEntries();
        const receipt = path.join(claim.evidence, 'release-' + randomUUID());
        const identity = file(target);
        const intent = save(receipt + '-intent.json', { runId: claim.runId, target, identity });
        verify();
        verifyEntries();
        match(file(target), identity, 'inner release identity');
        fs.unlinkSync(target);
        syncDirectory(path.dirname(target));
        locks.delete(target);
        save(receipt + '-done.json', { runId: claim.runId, target, intent });
      }
    });
  }

  async function execute({ scope, command, args, policy, env, timeout, receive, stdout, stderr, input,
    register = false, sources = [], expectedOutputs = [], accept, nodePath, pipes, attach }) {
    verify();
    if (verifyRelease) {
      require('./history-recovery-claim').checkWorker({ scope, command, args, policy, register });
    }
    if (!/^[a-z][a-z0-9-]*$/.test(scope) || !Array.isArray(args) ||
        !args.every(value => typeof value === 'string') || !Number.isSafeInteger(timeout) || timeout <= 0) {
      throw Error('Invalid cooperative leaf specification');
    }
    const invocation = randomUUID();
    const ledger = path.join(claim.evidence, scope + '-' + invocation);
    fs.mkdirSync(ledger, { mode: 0o700 });
    syncDirectory(claim.evidence);
    const origin = directory(ledger);
    const executable = fs.realpathSync(command);
    if (register && executable !== fs.realpathSync(process.execPath)) throw Error('Expected a Node leaf');
    const startup = path.join(__dirname, 'cooperative-leaf-register.mjs');
    const inputs = Object.fromEntries([...sources, ...(register ? [startup] : [])].map(source => [source, file(source)]));
    const environment = Object.fromEntries(Object.entries(env || process.env).filter(([name]) =>
      !/^(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|DYLD_.*|LD_.*)$/.test(name)));
    environment.NODE_DISABLE_COMPILE_CACHE = '1';
    if (nodePath) {
      if (nodePath !== path.join(claim.root, 'node_modules')) throw Error('Unsupported leaf runtime path');
      environment.NODE_PATH = nodePath;
    }
    if (register) {
      environment.PJF_LEAF_INVOCATION = invocation;
      environment.PJF_LEAF_OWNER_PID = String(process.pid);
      environment.PJF_LEAF_CLAIM = claim.claimPath;
      environment.PJF_LEAF_CLAIM_SHA256 = createHash('sha256').update(claim.bytes).digest('hex');
    }
    const grantPath = path.join(ledger, 'grant.json');
    const entry = register ? ['--import', startup] : [];
    const argv = ['-p', leafProfile(policy), executable, ...entry, ...args];
    const grant = save(grantPath, {
      runId: claim.runId, invocation, ownerPid: process.pid, scope,
      cwd: claim.root, sandbox, argv, timeout, inputs, expectedOutputs, pipes, environment: Object.keys(environment).sort()
    });
    function checkGrant() {
      match(directory(ledger), origin, 'leaf ledger');
      match(file(grantPath), grant, 'leaf grant');
      for (const [source, identity] of Object.entries(inputs)) match(file(source), identity, 'leaf input');
    }
    verify();
    let started;
    function messages(message, child) {
      verify();
      checkGrant();
      if (!started) {
        if (message?.type !== 'leaf-register' || message.invocation !== invocation || message.pid !== child.pid) {
          throw Error('Invalid cooperative leaf registration');
        }
        started = save(path.join(ledger, 'started.json'), { invocation, pid: child.pid, grant });
        child.send({ type: 'leaf-grant', invocation, pid: child.pid });
      } else if (receive) receive(message, child, invocation);
      else throw Error('Unexpected cooperative leaf message');
    }
    const result = await closeRestricted({
      argv, cwd: claim.root, env: environment,
      ledger, timeout, receive: register ? messages : receive, stdout, stderr, input, signal: cancellation.signal,
      pipes, attach
    });
    claim.verify();
    checkGrant();
    entries.set(result.stdoutPath, result.logs.stdout);
    entries.set(result.stderrPath, result.logs.stderr);
    const exited = { invocation, scope, grant, ...result.exit, logs: result.logs,
      ...(started ? { started } : {}), ...(result.fault ? { error: result.fault.message } : {}) };
    const closed = save(path.join(ledger, 'closed.json'), exited);
    const evidence = { ledger, closed };
    if (result.fault || !Number.isInteger(result.exit.code) || result.exit.signal || (register && !started)) {
      throw fail(result.fault || Error(scope + ' has uncertain completion (' + result.exit.signal + ')'));
    }
    verify();
    if (accept) {
      const outputs = await accept(result.exit);
      verify();
      evidence.accepted = save(path.join(ledger, 'accepted.json'), { invocation, grant, closed, outputs });
      return { ...result, outputs, evidence };
    }
    return { ...result, evidence };
  }

  function leaf(specification) {
    const task = execute(specification).catch(error => { throw fail(error); });
    active.add(task);
    if (['literals', 'subpaths', 'regexes'].some(key => specification.policy?.[key]?.length)) writers.add(task);
    const done = () => { active.delete(task); writers.delete(task); };
    task.then(done, done);
    return task;
  }

  function retain(target, identity) {
    verify();
    if (!target.startsWith(claim.evidence + path.sep) || path.resolve(target) !== target) throw Error('Unexpected retained artifact');
    match(file(target), identity, 'retained artifact');
    entries.set(target, identity);
  }

  async function readGit(args) {
    if (![['rev-parse', 'HEAD'], ['status', '--porcelain']].some(command =>
      command.length === args.length && command.every((arg, index) => arg === args[index]))) {
      throw Error('Unapproved Git provenance command');
    }
    const result = await leaf({
      scope: 'git-provenance', command: '/usr/bin/git',
      args: ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      policy: { offline: true }, timeout: 15000,
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, GIT_OPTIONAL_LOCKS: '0' }
    });
    if (result.exit.code !== 0) throw Error('Git provenance command exited ' + result.exit.code);
    const output = fs.readFileSync(result.stdoutPath, 'utf8');
    if (args[0] !== 'status') return output.trim();
    const claimEntry = '?? ' + path.basename(claim.claimPath);
    const ledgerEntry = '?? ' + path.basename(claim.evidence) + '/';
    return output.split('\n').filter(line => line !== claimEntry && !line.startsWith(ledgerEntry)).join('\n').trim();
  }

  const owner = Object.freeze({
    root: claim.root, runId: claim.runId, kind, leaf, verify, fail,
    checkClaim: claim.verify, verifyWorker, protectLock, protectOutput, verifyOutput, readGit, retain, beforeRelease, verifyOutputs,
    evidence: claim.evidence, signal: cancellation.signal,
    onReleaseFailure(report) {
      verify();
      if (reportReleaseFailure || typeof report !== 'function') throw Error('Invalid release failure recorder');
      reportReleaseFailure = report;
    },
    cancelActive: () => cancellation.abort(),
    hasFault: () => Boolean(fault)
  });
  liveOwners.add(owner);
  ownerRoots.set(claim.root, claim);
  try {
    if (verifyRelease) {
      for (const name of ['predecessor.json', 'original-outer', 'original-inner']) {
        const target = path.join(claim.evidence, name);
        retain(target, file(target));
      }
      if (fs.lstatSync(historicalFeedLock, { throwIfNoEntry: false })) throw Error('Feed claim reappeared');
    }
    const value = await work(owner);
    workFinished = true;
    verify();
    if (active.size || locks.size) throw Error('Protected writers or locks are unresolved');
    await verifyOutputs();
    if (verifyRelease) {
      if (await verifyRelease(owner, value) !== true) throw Error('Unverified recovery outcome');
      verify();
      if (fs.lstatSync(path.join(claim.evidence, 'selection-ready.json'), { throwIfNoEntry: false })) {
        throw Error('History recovery cannot select a reader');
      }
    }
    if (active.size || locks.size || fs.lstatSync(historicalFeedLock, { throwIfNoEntry: false })) {
      throw Error('Protected writers or locks remain at release');
    }
    verifyEntries();
    const selection = entries.get(path.join(claim.evidence, 'selection-ready.json'));
    const intent = save(path.join(claim.evidence, 'release-intent.json'), {
      ...(selection ? { selection } : {}),
      runId: claim.runId, ownerPid: process.pid, kind, completed: entries.size,
      time: new Date().toISOString()
    });
    verify();
    verifyEntries();
    const markerBytes = JSON.stringify({ runId: claim.runId, kind, claim: file(claim.claimPath),
      evidence: claim.evidence, intent }) + '\n';
    durableNew(claim.releaseBarrier, markerBytes);
    releaseMarker = file(claim.releaseBarrier);
    verify();
    verifyEntries();
    match(file(claim.releaseBarrier), releaseMarker, 'release barrier before claim removal');
    if (verifyRelease) {
      claim.remove(() => {
        verify();
        if (active.size || locks.size) throw Error('Unresolved claim at recovery release');
        verifyEntries();
        for (const [target, id] of outputs) match(file(target), id, 'final protected output');
        match(file(claim.releaseBarrier), releaseMarker, 'final release barrier');
      });
    } else claim.remove();
    // The durable receipt records claim removal. An outstanding barrier still
    // requires reconciliation even if this write succeeded before a crash.
    durableNew(path.join(claim.evidence, 'released.json'), JSON.stringify({
      requiresAbsentBarrier: true,
      runId: claim.runId, ownerPid: process.pid, kind, intent, time: new Date().toISOString()
    }) + '\n');
    match(file(claim.releaseBarrier), releaseMarker, 'release barrier');
    fs.unlinkSync(claim.releaseBarrier);
    try { syncDirectory(claim.root); }
    catch (error) {
      // The durable release record is already committed. If a restart
      // restores the barrier, its owner must reconcile it before admission.
      console.warn('Operation released. Could not sync the removal of the release barrier:', error.message);
      try {
        durableNew(path.join(claim.evidence, 'release-cleanup-warning.json'),
          JSON.stringify({ runId: claim.runId, kind, releaseMarker, reason: error.message }) + '\n');
      } catch (recordError) { console.error('Could not record release cleanup warning:', recordError.message); }
    }
    return value;
  } catch (error) {
    if (!verifyRelease && error.code === 'FEED_LOCK_CONTENDED' && !fault && !active.size && !locks.size && !entries.size) {
      claim.remove();
      throw error;
    }
    const uncertain = fail(error);
    await Promise.allSettled(active);
    if (workFinished && reportReleaseFailure) {
      try {
        if (releaseMarker) match(file(claim.releaseBarrier), releaseMarker, 'failed release barrier');
        else claim.verify();
        await reportReleaseFailure(uncertain);
      } catch (reportError) { console.error('Could not update the run after release failed:', reportError.message); }
    }
    try {
      save(path.join(claim.evidence, 'recovery.json'), {
        runId: claim.runId, ownerPid: process.pid, kind, reason: uncertain.message,
        time: new Date().toISOString()
      });
    } catch (recordError) {
      if (releaseMarker) {
        try {
          match(file(claim.releaseBarrier), releaseMarker, 'failed release barrier');
          durableNew(path.join(claim.evidence, 'release-failed.json'),
            JSON.stringify({ runId: claim.runId, kind, releaseMarker, reason: uncertain.message }) + '\n');
        } catch (releaseError) { console.error('Could not record cooperative recovery:', releaseError.message); }
      } else console.error('Could not record cooperative recovery:', recordError.message);
    }
    throw uncertain;
  } finally {
    clearTimeout(cancelTimer);
    liveOwners.delete(owner);
    ownerRoots.delete(claim.root);
    claim.close();
    process.off('SIGINT', stopInt);
    process.off('SIGTERM', stopTerm);
  }
}

function isOperationOwner(owner, root) {
  return liveOwners.has(owner) && owner.root === fs.realpathSync(root);
}

function assertOperationUse(root, releasing = false, heldFeed) {
  const canonical = fs.realpathSync(root);
  if (fs.lstatSync(path.join(canonical, 'operation.release'), { throwIfNoEntry: false })) {
    throw recovery(Error('A cooperative release needs reconciliation'));
  }
  const target = path.join(canonical, 'operation.lock');
  const observed = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!observed) return;
  const held = ownerRoots.get(canonical);
  if (held) {
    if (held.operation === 'history-recovery') throw Error('History recovery cannot authorize a general operation');
    held.verify();
    return;
  }
  if (releasing && heldFeed && [process.pid, process.ppid].includes(heldFeed.pid) && observed.isFile() &&
      observed.nlink === 1) {
    const outer = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (outer.operation !== 'history-recovery' && Number.isSafeInteger(outer.pid) && outer.pid > 0 && outer.pid !== heldFeed.pid &&
        Date.parse(heldFeed.startedAt) <= Date.parse(outer.startedAt)) return;
  }
  if (!releasing && observed.isFile() && observed.nlink === 1 &&
      process.env.PJF_LEAF_CLAIM === target && process.env.PJF_LEAF_INVOCATION && process.connected &&
      process[Symbol.for('pjf.cooperativeLeaf')] === process.env.PJF_LEAF_INVOCATION &&
      Number(process.env.PJF_LEAF_OWNER_PID) === process.ppid) {
    const bytes = fs.readFileSync(target);
    if (createHash('sha256').update(bytes).digest('hex') === process.env.PJF_LEAF_CLAIM_SHA256) {
      const outer = JSON.parse(bytes);
      if (outer.pid === process.ppid && outer.operation !== 'history-recovery') return;
    }
  }
  throw Error('A protected operation requires its live owner grant');
}

module.exports = { withOperation, withRecoveryOperation, isOperationOwner, assertOperationUse };
