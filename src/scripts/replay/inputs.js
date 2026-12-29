'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { inventory } = require('../../lib/fixture-employment-snapshot');
const { sha } = require('../../lib/fixture-trend-contract');
const { verifiedRoster } = require('../../lib/fixture-suite-policy');
const runtime = [
  'src',
  'scripts',
  'dist',
  'launchers',
  'verified-readers.json',
  'package.json',
  'package-lock.json',
  'wrangler.toml',
  'data/config',
];

function code(root) {
  const git = (...args) =>
    execFileSync('/usr/bin/git', ['-C', root, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        GIT_NO_LAZY_FETCH: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    });
  const changed = git('status', '--porcelain', '--untracked-files=all', '--', ...runtime);
  assert(
    !changed ||
      changed
        .trimEnd()
        .split('\n')
        .every((x) => /^[MAD] /.test(x)),
    'Stage the exact runtime edits for replay in ' + path.basename(root),
  );
  const entries = git('ls-files', '--stage', '-z', '--', ...runtime);
  return { head: git('rev-parse', 'HEAD').trim(), runtime: sha(entries), staged: !!changed };
}

function identify(feed, site) {
  const suites = verifiedRoster(JSON.parse(fs.readFileSync(path.join(feed, 'package.json'))));
  assert.equal(suites.length, 50);
  return {
    feed: code(feed),
    site: code(site),
    node: process.version,
    dependencies: sha(JSON.stringify(inventory(path.join(feed, 'node_modules')))),
    productionSuites: suites.length,
  };
}
module.exports = { identify };
