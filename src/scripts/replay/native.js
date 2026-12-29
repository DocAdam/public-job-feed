'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Use the project Mac sandbox for the ordinary node:test suites and DuckDB.
// No service, device, operational data or real database is needed by this worker.
function testLocal(feed, scratch, full) {
  const dir = fs.mkdtempSync(path.join(scratch, 'native-'));
  const profile = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-read* (subpath ' +
      JSON.stringify(path.join(feed, 'data/jobs')) +
      ') (subpath ' +
      JSON.stringify(path.join(require('node:os').homedir(), 'Library/Application Support/Public Job Feed')) +
      ') (subpath "/Volumes"))',
    '(deny file-write*)',
    '(allow file-write* (subpath ' + JSON.stringify(dir) + ') (literal "/dev/null"))',
  ].join('\n');
  const scripts = [
    'daily-corrections',
    'daily-evidence',
    'daily-edition-paths',
    'daily-exceptions',
    'daily-exception-report',
    'daily-routes',
    'daily-readiness',
    'daily-transition',
    'gdj-daily',
  ];
  const paths = scripts.map((n) => path.join(feed, 'src/scripts/test-' + n + '.js'));
  paths.push(path.join(__dirname, 'test-comparison.js'));
  if (full) paths.push(path.join(__dirname, 'history.js'));
  const result = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-p', profile, process.execPath, '--test', '--test-concurrency=2', '--test-reporter=spec', ...paths],
    {
      cwd: feed,
      encoding: 'utf8',
      timeout: 180000,
      env: {
        PATH: path.dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: dir,
        TMPDIR: dir,
        TZ: 'America/Chicago',
        GDJ_HISTORY_SCRATCH: dir,
        PJF_TIMINGS_OFF: '1',
        NODE_DISABLE_COMPILE_CACHE: '1',
      },
    },
  );
  if (result.error) throw result.error;
  const output = result.stdout + '\n' + result.stderr;
  const counts = Object.fromEntries(
    Array.from(output.matchAll(/^ℹ (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm), (m) => [
      m[1],
      Number(m[2]),
    ]),
  );
  if (result.status !== 0 || !counts.tests || counts.pass !== counts.tests) {
    throw Error('Isolated tests failed. ' + output.slice(-2400));
  }
  if (full) assert(output.includes('✔ one v2 import'));
  return { tests: counts.tests, history: full ? 'imported once, restored and reused' : 'full only' };
}
module.exports = { testLocal };
