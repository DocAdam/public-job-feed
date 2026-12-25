'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {file} = require('./fixture-trend-contract');
const {groupAlive} = require('./fixture-entry-one-process');
const {captureLogs} = require('./fixture-report-channel');

function command(grant) {
  const profile = [
    '(version 1)', '(allow default)', '(deny network*)', '(deny file-write*)',
    '(allow file-write* '+grant.writeRoots.map(root=>'(subpath '+JSON.stringify(root)+')').join(' ')+
      ' (literal '+JSON.stringify(grant.trace)+') (literal "/dev/null"))',
    // Launchers use process substitution. stdin is closed and stdout/stderr
    // are pipes. No user-owned files are inherited by the sandbox process.
    ...(grant.policy.shell?['(allow file-write* (regex #"^/dev/fd/[0-9]+$"))']:[]),
  ];
  return ['-p', profile.join('\n'), grant.node, grant.npm, 'run', grant.name, ...grant.args];
}

async function execute(grant, dir, abortSignal) {
  const fd=fs.openSync(grant.trace,'wx',0o600);
  fs.closeSync(fd);
  const argv=command(grant);
  const env={
    PATH:path.dirname(grant.node)+':/usr/bin:/bin:/usr/sbin', HOME:grant.work, TMPDIR:grant.tmp,
    TZ:'America/Chicago', PJF_TIMINGS_OFF:'1', NODE_DISABLE_COMPILE_CACHE:'1',
    npm_config_offline:'true', npm_config_cache:path.join(grant.work,'cache'), npm_config_logs_max:'0',
    npm_config_userconfig:'/dev/null', npm_config_update_notifier:'false',
    NODE_OPTIONS:'--require='+JSON.stringify(grant.observer), PJF_SUITE_GRANT:path.join(dir,'grant.json'),
    ...grant.environment
  };
  const timeout = grant.timeout ?? 20 * 60000;
  assert.ok(Number.isSafeInteger(timeout) && timeout > 0);
  abortSignal?.throwIfAborted();
  const logs = captureLogs(dir);
  let deadline, drain, cancel;
  try {
    const child = spawn(grant.sandbox,argv,{cwd:grant.input,env,detached:true,stdio:['ignore','pipe','pipe']});
    let fault, incomplete = false;
    const [code, signal] = await new Promise(resolve => {
      // A detached POSIX child leads its own group. Never signal a numeric
      // group after the leader exits. A surviving pipe then needs recovery.
      function limitDrain() {
        drain ??= setTimeout(() => {
          incomplete = true;
          fault ||= Error('Suite log drain did not close');
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          resolve([child.exitCode, child.signalCode]);
        }, 1500);
      }
      function stop(error) {
        limitDrain();
        if (fault) return;
        fault = error;
        if (child.pid > 1 && child.exitCode === null && child.signalCode === null) {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (err) { if (err.code !== 'ESRCH') incomplete = true; }
        }
      }
      cancel = () => stop(Error('Suite cancelled'));
      child.on('error', stop);
      for (const stream of [child.stdout, child.stderr]) stream.on('error', stop);
      logs.attach(child, stop);
      child.once('exit', limitDrain);
      child.once('close', (...result) => resolve(result));
      deadline = setTimeout(() => stop(Error('Suite timed out')), timeout);
      abortSignal?.addEventListener('abort', cancel, {once:true});
      if (abortSignal?.aborted) cancel();
    });
    const traceFd=fs.openSync(grant.trace,'r');
    try {fs.fsyncSync(traceFd);} finally {fs.closeSync(traceFd);}
    return {invocation:grant.invocation,pid:child.pid,runnerPid:process.pid,code,signal,
      argv,groupAlive:child.pid ? groupAlive(child.pid) : null,trace:file(grant.trace),logs:logs.seal(),
      ...(fault ? { error: fault.message, incomplete } : {})};
  } finally {
    clearTimeout(deadline);
    clearTimeout(drain);
    if (cancel) abortSignal?.removeEventListener('abort', cancel);
    logs.close();
  }
}

function verifyTrace(grant, receipt, rows) {
  assert.ok(rows.length);
  assert.ok(rows.every(row=>row.invocation===grant.invocation));
  const starts=rows.filter(row=>row.type==='start');
  const exits=rows.filter(row=>row.type==='exit');
  const edges=rows.filter(row=>row.type==='spawn'||row.type==='sync');
  assert.deepEqual([starts[0].pid,starts[0].ppid,starts[0].argv.slice(2)],
    [receipt.pid,receipt.runnerPid,['run',grant.name,...grant.args]]);
  const npmExit=exits.find(row=>row.pid===receipt.pid);
  assert.equal(npmExit?.code,receipt.code);
  const lifecycle=edges.find(edge=>edge.pid===receipt.pid && edge.args[1]==='-c');
  assert.ok(lifecycle,'Missing npm lifecycle shell');
  const [node,...parts]=grant.script.split(' ');
  assert.equal(node,'node');
  const script=path.join(grant.input,parts.pop());
  const suite=starts.find(row=>row.argv[1] && path.resolve(grant.input,row.argv[1])===script && (row.pid===lifecycle.child || row.ppid===lifecycle.child));
  assert.ok(suite,'Missing direct suite process');
  assert.deepEqual(suite.execArgv,parts);
  assert.deepEqual(suite.argv.slice(2),grant.args.slice(1));
  assert.equal(exits.find(row=>row.pid===suite.pid)?.code,receipt.code);
  const exited=new Map(exits.map(row=>[row.pid,row]));
  assert.equal(exited.size,exits.length,'Duplicate Node exit');
  const shellEdges=edges.filter(edge=>edge.file==='/bin/bash');
  let shellDescendants=0;
  for(const started of starts.slice(1)) {
    if(edges.some(edge=>edge.child===started.pid && edge.pid===started.ppid))continue;
    assert.ok(grant.policy.shell && shellEdges.length && started.pgid===receipt.pid,
      'Unobserved parent of '+JSON.stringify(started.argv));
    shellDescendants++;
  }
  const closes=rows.filter(row=>row.type==='close');
  for(const edge of edges) {
    if(edge.type==='sync') {
      assert.ok(edge.error || Number.isInteger(edge.code) || edge.signal);
      continue;
    }
    if(!edge.child)continue;
    const closed=closes.find(row=>row.child===edge.child && row.pid===edge.pid);
    assert.ok(closed && (Number.isInteger(closed.code)||closed.signal),'No close for '+edge.child);
    const exit=exits.find(row=>row.pid===edge.child);
    if(exit && !closed.signal)assert.equal(exit.code,closed.code);
  }
  for(const started of starts) {
    if(exited.has(started.pid))continue;
    assert.ok(closes.some(row=>row.child===started.pid && row.signal),
      'Observed Node process did not exit or close with a signal: '+started.pid);
  }
  return {starts:starts.length,closes:closes.length,shellDescendants,synchronous:edges.filter(row=>row.type==='sync').length};
}

function isPrivateSuiteProject(root) {
  const grantFile = process.env.PJF_SUITE_GRANT;
  if (!grantFile) return false;
  if (path.basename(grantFile) !== 'grant.json') return false;
  const directory = path.dirname(grantFile);
  try {
    file(grantFile);
    const grant = JSON.parse(fs.readFileSync(grantFile, 'utf8'));
    const pinned = require('./fixture-regression-roster.json').suites[grant.position - 1];
    if (!pinned || pinned.name !== grant.name || pinned.script !== grant.script ||
        path.basename(directory) !== 'entry-' + grant.position) return false;
    const operationDir = path.dirname(path.dirname(directory));
    const operationRoot = path.dirname(operationDir);
    const claim = path.join(operationRoot, 'operation.lock');
    file(claim);
    const owner = JSON.parse(fs.readFileSync(claim, 'utf8'));
    if (path.basename(operationDir) !== 'operation-' + owner.runId || grant.ownerPid !== owner.pid) return false;
    process.kill(owner.pid, 0);
    const tmp = fs.realpathSync(grant.tmp);
    if (tmp !== path.join(directory, 'work/tmp')) {
      if (grant.name !== 'jobs:test-standalone-replay' || tmp.startsWith(operationRoot + path.sep) ||
          !/^pjf-replay-[A-Za-z0-9]{6}$/.test(path.basename(tmp))) return false;
      const {directory: identify} = require('./fixture-trend-contract');
      assert.deepEqual(identify(tmp),grant.tmpIdentity);
      assert.equal(grant.tmpIdentity.mode,0o700);
    }
    const target = fs.realpathSync(root);
    return grant.policy.kind === 'temporary' && grant.tmp === tmp &&
      grant.writeRoots.includes(tmp) && target.startsWith(tmp + path.sep);
  } catch { return false; }
}

module.exports = {command,execute,verifyTrace,isPrivateSuiteProject};
