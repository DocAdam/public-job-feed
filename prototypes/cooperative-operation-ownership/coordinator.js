'use strict';

// Synthetic fixture only. The production feed and history locks are unchanged.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { acquireClaim, syncDirectory, durableNew } = require('../../src/lib/cooperative-claim');

const owners = new WeakSet();
const stamp = () => new Date().toISOString();
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function fixtureRoot(root) {
  const real = fs.realpathSync(root);
  const temp = fs.realpathSync(os.tmpdir());
  if (path.dirname(real) !== temp || !path.basename(real).startsWith('pjf-coop-prototype-')) {
    throw new Error('Only a named temporary fixture root is supported');
  }
  return real;
}

function release(owner) {
  if (!owners.has(owner) || owner.pid !== process.pid) throw new Error('Only the live acquiring owner can release');
  return owner.release();
}

class Coordinator {
  constructor(root, kind, notify = () => {}) {
    this.root = fixtureRoot(root);
    if (!['refresh', 'maintenance'].includes(kind)) throw new Error('Unknown operation');
    this.pid = process.pid;
    this.id = crypto.randomUUID();
    this.token = crypto.randomUUID();
    this.notify = notify;
    this.jobs = new Map();
    this.expected = new Map();
    this.fault = null;
    this.operationClaim = acquireClaim(this.root, kind, { runId: this.id, token: this.token });
    this.claimPath = this.operationClaim.claimPath;
    this.evidenceDir = this.operationClaim.evidence;
    this.fd = this.operationClaim.fd;
    this.claim = this.operationClaim.bytes;
    this.stat = this.operationClaim.identity;
    fs.mkdirSync(path.join(this.evidenceDir, 'writes'), { mode: 0o700 });
    syncDirectory(this.evidenceDir);
    owners.add(this);
  }

  record(name, value) {
    const file = path.join(this.evidenceDir, name + '.json');
    const bytes = JSON.stringify(value) + '\n';
    durableNew(file, bytes);
    this.expected.set(file, bytes);
  }

  fail(reason) {
    if (!this.fault) this.fault = reason;
    this.notify({ type: 'recovery-required', reason });
  }

  delegate(scope, parent = null, mode = 'normal') {
    if (this.fault) throw new Error('Operation requires recovery');
    if (!['parent', 'child', 'single'].includes(scope)) throw new Error('Unsupported scope');
    if (parent && (!this.jobs.has(parent) || this.jobs.get(parent).scope !== 'parent' || scope !== 'child')) {
      throw new Error('Invalid nested delegation');
    }
    const id = crypto.randomUUID();
    const job = { id, parent, scope, mode, registered: false, completed: false, exited: false, children: [] };
    this.jobs.set(id, job);
    if (parent) this.jobs.get(parent).children.push(id);
    this.record('delegation-' + id, { ParentRunId: this.id, InvocationId: id, ParentInvocationId: parent, Scope: scope, StartedAt: stamp() });
    const child = fork(path.join(__dirname, 'writer.js'), [this.evidenceDir, id, scope, mode], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    job.child = child;
    child.on('message', message => {
      try { this.message(job, message); } catch (error) { this.fail(error.message); }
    });
    child.on('error', error => this.fail('Child error: ' + error.message));
    child.on('exit', (code, signal) => {
      job.exited = true;
      job.exitCode = code;
      job.signal = signal;
      if (code !== 0 || signal || !job.completed) this.fail('Child exited without consistent completion: ' + id);
      if (job.completed && code === 0 && !signal) {
        try {
          this.record('exit-' + id, { ParentRunId: this.id, InvocationId: id, WriterPID: child.pid, ExitCode: code, Signal: signal });
          if (parent && this.jobs.get(parent).child.connected) this.jobs.get(parent).child.send({ type: 'nested-complete', id });
          this.notify({ type: 'writer-complete', id, scope, pid: child.pid });
        } catch (error) { this.fail(error.message); }
      }
    });
    return id;
  }

  message(job, message) {
    if (!message || message.id !== job.id || job.exited) throw new Error('Invalid child message');
    if (message.type === 'register') {
      if (job.registered || message.pid !== job.child.pid || message.scope !== job.scope) throw new Error('Invalid registration');
      this.record('start-' + job.id, { ParentRunId: this.id, InvocationId: job.id, WriterPID: job.child.pid, Scope: job.scope, StartedAt: stamp() });
      job.registered = true;
      job.child.send({ type: 'grant', id: job.id, pid: job.child.pid, scope: job.scope, runId: this.id });
      if (job.parent && this.jobs.get(job.parent).child.connected) this.jobs.get(job.parent).child.send({ type: 'nested-started', id: job.id });
      this.notify({ type: 'writer-registered', id: job.id, scope: job.scope, pid: job.child.pid });
    } else if (message.type === 'granted') {
      if (!job.registered || job.completed || message.pid !== job.child.pid) throw new Error('Invalid grant acknowledgement');
      this.notify({ type: 'writer-granted', id: job.id, scope: job.scope, pid: job.child.pid });
    } else if (message.type === 'delegate') {
      if (!job.registered || job.completed || job.scope !== 'parent' || job.children.length) throw new Error('Invalid delegation request');
      this.delegate('child', job.id, job.mode === 'nested-exit' ? 'hold' : 'normal');
    } else if (message.type === 'complete') {
      if (!job.registered || job.completed || message.pid !== job.child.pid || message.scope !== job.scope ||
          job.children.some(id => !this.jobs.get(id).completed || !this.jobs.get(id).exited)) throw new Error('Invalid completion');
      const output = fs.readFileSync(path.join(this.evidenceDir, 'writes', job.id + '.txt'));
      if (digest(output) !== message.sha256) throw new Error('Completion output mismatch');
      this.record('complete-' + job.id, { ParentRunId: this.id, InvocationId: job.id, WriterPID: job.child.pid,
        Scope: job.scope, CompletedAt: stamp(), Outcome: 'COMPLETED', Error: null, SHA256: message.sha256 });
      job.completed = true;
    } else throw new Error('Unknown child message');
  }

  release() {
    if (!owners.has(this) || this.pid !== process.pid) throw new Error('Only the live acquiring owner can release');
    if (this.fault || !this.jobs.size || [...this.jobs.values()].some(job => !job.registered || !job.completed || !job.exited || job.exitCode !== 0 || job.signal)) {
      throw new Error('Recovery required: writers or delegations are unresolved');
    }
    for (const [file, expected] of this.expected) {
      if (fs.readFileSync(file, 'utf8') !== expected) throw new Error('Recovery required: receipt missing or contradictory');
    }
    for (const job of this.jobs.values()) {
      const receipt = JSON.parse(fs.readFileSync(path.join(this.evidenceDir, 'complete-' + job.id + '.json')));
      if (digest(fs.readFileSync(path.join(this.evidenceDir, 'writes', job.id + '.txt'))) !== receipt.SHA256) throw new Error('Recovery required: output changed');
    }
    this.operationClaim.verify();
    this.record('released', { ParentRunId: this.id, WriterPID: this.pid, CompletedAt: stamp(), Outcome: 'COMPLETED', Error: null });
    this.operationClaim.remove();
    owners.delete(this);
  }
}

module.exports = { Coordinator, release, fixtureRoot, syncDirectory, durableNew };
