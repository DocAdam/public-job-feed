'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { captureLogs } = require('./fixture-report-channel');

const sandbox = '/usr/bin/sandbox-exec';
const deviceNull = '/dev/null';

// Commands with permission to write protected files must be leaves. Read-only
// and private-project controllers use their own explicitly verified profiles.
function leafProfile({ literals = [], subpaths = [], regexes = [], offline = false } = {}) {
  const entries = [
    ...[deviceNull, ...literals].map(file => '(literal ' + JSON.stringify(file) + ')'),
    ...subpaths.map(directory => '(subpath ' + JSON.stringify(directory) + ')'),
    ...regexes.map(pattern => '(regex #"' + pattern.replaceAll('"', '\\"') + '")')
  ];
  return [
    '(version 1)', '(allow default)', ...(offline ? ['(deny network*)'] : []),
    '(deny process-fork)', '(deny file-write*)', '(allow file-write* ' + entries.join(' ') + ')'
  ].join('\n');
}

function assertSandbox() {
  if (process.platform !== 'darwin') throw Error('The cooperative operation requires the qualified macOS sandbox');
  if (fs.realpathSync(sandbox) !== sandbox || !fs.statSync(sandbox).isFile()) throw Error('Sandbox executable changed');
}

function escapeRegex(pattern) {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function projectWrites(root, { files = [], subpaths = [], offline = false }) {
  const resolve = relative => {
    const target = path.resolve(root, relative);
    if (!target.startsWith(root + path.sep)) throw Error('Write grant is outside the project');
    return target;
  };
  const literals = new Set();
  const regexes = [];
  const trees = subpaths.map(resolve);
  for (const relative of files) {
    const target = resolve(relative);
    literals.add(target);
    regexes.push('^' + escapeRegex(path.join(path.dirname(target), '.' + path.basename(target))) +
      '\\.[0-9]+\\.[0-9]+\\.tmp$');
  }
  for (const target of [...literals, ...trees]) {
    for (let parent = path.dirname(target); parent !== root; parent = path.dirname(parent)) literals.add(parent);
  }
  return { literals: [...literals], subpaths: trees, regexes, offline };
}

async function closeRestricted({ argv, cwd, env, ledger, timeout, receive, stdout, stderr, input, signal: abortSignal,
  now = () => new Date().toISOString(), pipes = [], attach }) {
  const logs = captureLogs(ledger, assert.deepEqual);
  try {
    const child = spawn(sandbox, argv, {
      cwd, env, detached: true, timeout, signal: abortSignal, killSignal: 'SIGKILL',
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', ...(receive ? ['ipc'] : pipes)]
    });
    let fault;
    function stop(error) {
      fault ||= error;
      child.kill('SIGKILL');
    }
    child.on('error', error => { fault ||= error; });
    logs.attach(child, stop);
    for (const [stream, sink] of [['stdout', stdout], ['stderr', stderr]]) {
      if (sink) child[stream].on('data', chunk => {
        try { sink(chunk); } catch (error) { stop(error); }
      });
    }
    if (receive) child.on('message', message => {
      try { receive(message, child); } catch (error) { stop(error); }
    });
    if (input !== undefined) {
      child.stdin.on('error', stop);
      child.stdin.end(input);
    }
    if (attach) attach(child, stop);
    const [code, signal] = await new Promise(resolve => child.once('close', (...result) => resolve(result)));
    const closedLogs = logs.seal();
    const exit = { pid: child.pid, code, signal, closedAt: now() };
    return { exit, logs: closedLogs, fault, stdoutPath: path.join(ledger, 'stdout.log'), stderrPath: path.join(ledger, 'stderr.log') };
  } finally { logs.close(); }
}

module.exports = { sandbox, assertSandbox, leafProfile, closeRestricted, escapeRegex, projectWrites };
