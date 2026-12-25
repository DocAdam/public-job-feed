'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict'),
  os = require('node:os');
const { sha, file, json } = require('../../lib/fixture-trend-contract');
const { archive } = require('../replay/fixtures');
const { join } = path;
const home = os.homedir(),
  project = fs.realpathSync(join(__dirname, '../../..')),
  site = join(project, '../good-doc-jobs-site');
const root = '/private/tmp/gdj-simulation-' + process.getuid(),
  version = 'gdj-simulation/v1';
const names = {
  normal: 'Synthetic provider through two site builds',
  consecutive: 'Two synthetic due days',
  corrections: 'Archived staging, four reused corrections and five route mutations per functional day',
  archive: 'Dated package with its paired URL review',
  material: 'Changed employer facts',
  contradictory: 'Mismatched observation and review',
  expired: 'Stale correction proof',
  missing: 'Missing correction observation',
  'rate-limit': 'Provider HTTP 429 and cooldown',
  empty: 'Unexpected empty board',
  'interrupt-index': 'Interrupt before installing the index',
  'interrupt-merge': 'Interrupt before installing the merge',
  'interrupt-history': 'Interrupt after database replacement',
  'backup-failure': 'Backup failed after import',
  'drive-loss': 'Missing storage at backup',
  disconnect: 'Disconnect during backup',
  capacity: 'Insufficient capacity',
  corrupt: 'Corrupt stored member and receipt',
  'next-day': 'Backup recovery followed by the next day',
  registered: 'Registered provider, pagination and standalone replay',
  incidents: 'Planner, schedule boundaries, ownership, duplicate, drift and uncertain publication',
};
const labels = {
  collect: 'production catalog, board planner and provider parser / synthetic service',
  index: 'production index / synthetic batch',
  merge: 'production merge, scoring and deduplication / synthetic batch',
  staging: 'production package builder, URL decisions, corrections and Sheet encoding',
  regression: 'focused independent output checks',
  history: 'production v2 import, audit, backup and restore / temporary drive',
  preview:
    'production package validator, static builder, two site builds and approval planner / simulated handoff',
  registered: 'registered suites / offline fixtures',
  incidents:
    'production operation and publication logic / simulated clock and remote states / recorded recovery evidence',
};
const hex = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function privateDir(p, create = false) {
  if (create && !fs.existsSync(p)) {
    try {
      fs.mkdirSync(p, { mode: 0o700 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  const s = fs.lstatSync(p);
  assert(
    s.isDirectory() &&
      !s.isSymbolicLink() &&
      fs.realpathSync(p) === p &&
      s.uid === process.getuid() &&
      (s.mode & 0o077) === 0,
    'Unsafe simulation directory',
  );
  return p;
}
function runDir(id, create = false) {
  assert(hex.test(id), 'Expected a simulation UUID');
  privateDir(root, create);
  const dir = join(root, id);
  if (create) fs.mkdirSync(dir, { mode: 0o700 });
  return privateDir(dir);
}
function read(p) {
  const s = fs.lstatSync(p);
  assert(s.isFile() && s.nlink === 1 && s.uid === process.getuid());
  return json(p);
}
function save(p, v) {
  const q = p + '.next-' + require('node:crypto').randomUUID();
  require('../../lib/cooperative-claim').durableNew(q, JSON.stringify(v) + '\n');
  fs.renameSync(q, p);
  require('../../lib/cooperative-claim').syncDirectory(path.dirname(p));
}
const digest = (x) => sha(JSON.stringify(x));
function inventory(root) {
  const items = Object.create(null);
  let bytes = 0,
    count = 0;
  function visit(p) {
    const s = fs.lstatSync(p);
    assert(!s.isSymbolicLink() && s.uid === process.getuid(), 'Unsafe checkpoint member');
    if (s.isDirectory()) {
      items[path.relative(root, p) + '/'] = s.mode;
      for (const n of fs.readdirSync(p).sort()) visit(join(p, n));
      return;
    }
    assert(s.isFile() && s.nlink === 1, 'Unexpected checkpoint member');
    count++;
    bytes += s.size;
    assert(bytes <= 768 * 1024 * 1024 && count <= 18000, 'Simulation storage limit exceeded');
    items[path.relative(root, p)] = [s.mode, file(p).sha256];
  }
  visit(root);
  return { hash: digest(items), bytes, count };
}
function select(value) {
  const { original } = archive(home);
  if (!value) return original;
  if (/^\d{4}-\d\d-\d\d$/.test(value)) {
    const day = value.replaceAll('-', ''),
      list = fs
        .readdirSync(home + '/GitHub/public-job-feed/data/jobs/gsheet-package')
        .filter((x) => /^\d{8}-\d{4}$/.test(x) && x.startsWith(day));
    assert.equal(
      list.length,
      1,
      'COVERAGE_GAP select one package for ' + day + '. Available packages ' + (list.join(', ') || 'none'),
    );
    return list[0];
  }
  assert(/^\d{8}-\d{4}$/.test(value), 'Expected YYYYMMDD-HHMM or YYYY-MM-DD');
  return value;
}
function plan(options) {
  const scenario = options.scenario || (options.package ? 'archive' : 'normal');
  assert(Object.hasOwn(names, scenario), 'Unknown scenario');
  const isolated = ['registered', 'incidents'].includes(scenario);
  const archived = ['archive', 'corrections', 'material', 'missing', 'expired', 'contradictory'].includes(
    scenario,
  );
  if (options.package)
    assert(
      archived ||
        [
          'normal',
          'backup-failure',
          'next-day',
          'interrupt-history',
          'capacity',
          'disconnect',
          'drive-loss',
          'corrupt',
        ].includes(scenario),
      'This scenario uses a fixed provider',
    );
  const source = archived || options.package ? select(options.package) : null;
  if (archived && scenario !== 'archive')
    assert.equal(source, archive(home).original, 'This correction case needs the fixed original');
  const days = Number(
    options.days ?? (['consecutive', 'corrections', 'next-day'].includes(scenario) ? 2 : 1),
  );
  assert(
    Number.isInteger(days) && days >= 1 && days <= 5 && (!isolated || days === 1),
    'Expected one to five days, or one suite run',
  );
  if (['consecutive', 'next-day'].includes(scenario)) assert(days >= 2, 'Select at least two days');
  const time = options.clock || '2026-12-17T12:15:00.000Z';
  assert.equal(new Date(time).toISOString(), time, 'Use canonical UTC time including milliseconds');
  const stages = isolated
    ? [scenario]
    : [...(source ? [] : ['collect', 'index', 'merge']), 'staging', 'regression', 'history', 'preview'];
  const mode = options.mode || 'functional';
  assert(['functional', 'benchmark'].includes(mode));
  const schedule = [];
  for (let i = 0; i < days; i++) {
    const at = new Date(Date.parse(time) + i * 86400000);
    const date = require('../../lib/daily/workflow').chicago(at);
    const id =
      date.replaceAll('-', '') +
      '-' +
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'America/Chicago',
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
      })
        .format(at)
        .replace(':', '');
    assert(
      /^20\d{6}-\d{4}$/.test(id) &&
        id > '20000101-1200' &&
        (!i || id.slice(0, 8) > schedule.at(-1).id.slice(0, 8)),
      'Invalid or duplicate Chicago day',
    );
    for (const stage of stages) schedule.push({ stage, index: i, id, time: at.toISOString() });
  }
  return { scenario, source, days, time, mode, schedule, version };
}
function inputs(plan) {
  assert(
    project !== join(home, 'GitHub/public-job-feed') &&
      fs.realpathSync(site) === site &&
      site !== join(home, 'GitHub/good-doc-jobs-site'),
    'Use an isolated sibling pair',
  );
  const id = require('../replay/inputs').identify(project, site);
  const { original, cut, pre, review, csv, policyRef, baselineRef } = archive(home),
    hashes = {};
  if (plan.source) {
    for (const k of [...new Set([plan.source, ...(plan.source === original ? [cut] : [])])]) {
      for (const n of k === cut && plan.source === original
        ? [csv]
        : [csv, pre, review, '03_top_matches_full.csv', '02_company_coverage.csv']) {
        const name = k + '/' + n,
          p = join(home, 'GitHub/public-job-feed/data/jobs/gsheet-package', name);
        assert(fs.existsSync(p), 'Missing fixture ' + p);
        assert.equal(fs.realpathSync(p), p);
        hashes[name] = file(p).sha256;
        const fixed = require('./baseline.json')[name];
        if (fixed) assert.equal(hashes[name], fixed, 'Fixed fixture changed ' + p);
      }
    }
  }
  if (plan.schedule[0].stage === 'collect') hashes['lever.json'] = file(join(__dirname, 'lever.json')).sha256;
  const titlePath = project + '/data/config/job-titles.md';
  assert.equal(fs.realpathSync(titlePath), titlePath, 'Use an independent title fixture');
  const titles = file(titlePath).sha256;
  assert.equal(titles, '46935f9acce00197d3116284ec5383b960fbe70d2bd7435ceb7887b8593bc004',
    'Job title fixture differs from the reviewed Dec 17 simulator inputs');
  const { pinned, policyFor } = require('../../lib/daily/settings');
  if (plan.schedule.some((x) => x.stage === 'preview') || plan.scenario === 'incidents') {
    const { production } = pinned(baselineRef);
    pinned({ reference: production.receipt, sha256: production.sha256 });
  }
  if (plan.source === original)
    policyFor({
      state: home + '/Library/Application Support/Public Job Feed/daily-supervised',
      policy: policyRef,
    });
  if (plan.scenario === 'incidents') Object.assign(hashes, require('./incidents').references(home));
  return {
    code: id,
    hashes,
    titles,
    registry: policyRef.sha256,
    baseline: baselineRef.sha256,
    configuration: digest(plan),
  };
}
module.exports = {
  privateDir,
  runDir,
  read,
  save,
  digest,
  inventory,
  labels,
  home,
  project,
  site,
  version,
  root,
  names,
  plan,
  inputs,
};
