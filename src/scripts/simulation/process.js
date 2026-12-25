'use strict';
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { groupAlive } = require('../../lib/fixture-entry-one-process');
const { privateDir, save, read, home, project, inventory } = require('./contract');
const { sandbox } = require('../../lib/cooperative-leaf');
const sub = (p) => '(subpath ' + JSON.stringify(p) + ')';
async function execute(dir, task, onStart, signal) {
  const tmp = dir + '/tmp',
    work = privateDir(dir + '/work');
  fs.mkdirSync(tmp, { mode: 0o700 });
  privateDir(tmp);
  save(dir + '/task.json', { ...task, home });
  // Project references can be read but no external directory is writable.
  const profile = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    '(deny file-read* ' +
      sub('/Volumes') +
      ' ' +
      sub(home + '/GitHub/job-finder') +
      ' ' +
      sub(home + '/GitHub/public-job-feed/data/jobs/history') +
      ')',
    '(allow file-write* ' + sub(work) + ' ' + sub(tmp) + ' (literal "/dev/null"))',
  ].join('\n');
  const child = spawn(
    sandbox,
    ['-p', profile, process.execPath, path.join(__dirname, 'worker.js'), path.basename(dir), task.attemptId],
    {
      cwd: tmp,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: tmp,
        TMPDIR: tmp,
        PATH: path.dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin',
        TZ: 'America/Chicago',
        NODE_PATH: project + '/node_modules',
        NODE_DISABLE_COMPILE_CACHE: '1',
        PJF_TIMINGS_OFF: '1',
      },
    },
  );
  let log = '',
    fault;
  const stop = (reason) => {
    fault ||= reason;
    if (child.pid > 1 && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (e) {
        if (e.code !== 'ESRCH') fault = e;
      }
    }
  };
  const cancel = () => stop(Error('Cancellation requested'));
  let timer;
  const closed = new Promise((resolve) => {
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (b) => {
        log = (log + b).slice(-16384);
      });
      stream.on('error', stop);
    }
    child.on('error', stop);
    child.once('close', (code, sig) => resolve({ code, sig }));
    child.once('exit', () => {
      timer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        fault = Error('Worker pipe closure unresolved');
      }, 3000);
    });
  });
  const deadline = setTimeout(() => stop(Error('Worker timed out')), 300000);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    onStart(child.pid);
  } catch (e) {
    stop(e);
  }
  const status = await closed;
  clearTimeout(timer);
  clearTimeout(deadline);
  signal?.removeEventListener('abort', cancel);
  for (let i = 0; child.pid && i < 50 && groupAlive(child.pid); i++) await wait(40);
  const drained = Boolean(child.pid && !groupAlive(child.pid));
  const evidence = { pid: child.pid, ...status, drained };
  if (!drained || status.code !== 0 || fault) {
    fs.writeFileSync(dir + '/diagnostic-' + task.attemptId + '.log', log, { flag: 'wx' });
    throw Object.assign(
      Error(!drained ? 'Unresolved worker group' : fault?.message || log.slice(-1800) || 'Worker failed'),
      { evidence },
    );
  }
  const answer = read(tmp + '/out.json');
  assert.equal(answer.attemptId, task.attemptId);
  const temporary = inventory(tmp);
  // Only remove this invocation's private scratch after closure and validation.
  privateDir(tmp);
  fs.rmSync(tmp, { recursive: true });
  return { ...answer, ...evidence, temporaryBytes: temporary.bytes };
}
module.exports = { execute };
