'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { file } = require('./fixture-trend-contract');
const { escapeRegex, projectWrites } = require('./cooperative-leaf');
const { runCommandController } = require('./cooperative-command');

const reports = 'data/jobs/reports/';
const batches = 'data/jobs/batches';
const batchLock = batches + '/.batch-maintenance.lock';
const index = 'data/jobs/index/';
const stages = {
  'refresh-catalogs.js': { scope: 'catalog', subpaths: ['data/catalogs'] },
  'maintain-board-index.js': {
    scope: 'board',
    files: ['data/jobs/state/board-state.json', ...['plan.json', 'plan.csv', 'plan.md', 'results.json']
      .map(name => reports + 'board-maintenance-' + name)]
  },
  'index-batches.js': {
    scope: 'index', subpaths: [index + 'history'],
    files: [batchLock, index + 'batch-index.csv', index + 'batch-index.json', index + 'board-latest-fetch.json',
      index + '.fetch-history.lock']
  },
  'report-board-freshness.js': {
    scope: 'freshness', files: ['report.json', 'report.md', 'by-ats.csv'].map(name => reports + 'board-freshness-' + name)
  },
  'report-ats-anomalies.js': {
    scope: 'anomaly', files: ['json', 'md'].map(ext => reports + 'ats-anomaly-alert.' + ext)
  }
};

function observed(target) {
  const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw Error('Unsafe stage output: ' + target);
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].map(String).join('/');
}

async function runMaintenanceStage(owner, script, args, { env, runId, timeout, receive }) {
  const spec = stages[script];
  if (!spec || !/^[a-f0-9-]{36}$/.test(runId)) throw Error('Unknown maintenance stage or run identity');
  const subpaths = [...(spec.subpaths || [])];
  const argument = name => args[args.indexOf(name) + 1];
  let outputs = (spec.files || []).filter(name => name !== batchLock && !name.endsWith('.lock'));
  const relativeReports = reports + 'index-runs/' + runId + '/';
  let batchPrefix;
  let scopedResult;
  if (spec.scope === 'board') {
    const boardScope = argument('--scope');
    const boardRun = argument('--run-id');
    if (!['due', 'catalog-delta'].includes(boardScope) || !/^[a-z0-9._-]+$/i.test(boardRun || '')) {
      throw Error('Invalid board maintenance authority');
    }
    scopedResult = relativeReports + boardScope + '.json';
    if (argument('--result-path') !== path.join(owner.root, scopedResult)) throw Error('Unexpected board result destination');
    outputs = [...outputs, scopedResult];
    batchPrefix = '^' + escapeRegex(path.join(owner.root, batches, 'maintain-' + boardScope + '-')) +
      '(ashby|greenhouse|lever|bamboohr|workday|icims)-' + escapeRegex(boardRun) + '-[0-9a-f-]+';
  }
  if (spec.scope === 'catalog' || spec.scope === 'board') subpaths.push(reports + 'index-runs/' + runId);
  if (env.FEED_RUN_ID) {
    if (!/^[a-f0-9-]{36}$/.test(env.FEED_RUN_ID)) throw Error('Invalid enclosing refresh run');
    subpaths.push(reports + 'refresh-runs/' + env.FEED_RUN_ID + '/timings');
  } else subpaths.push(reports + 'index-runs/' + runId + '/timings');
  const policy = projectWrites(owner.root, {
    files: spec.scope === 'board' ? [...spec.files, batchLock] : spec.files,
    subpaths, offline: env.PJF_COOPERATIVE_OFFLINE === '1'
  });
  if (batchPrefix) policy.regexes.push(batchPrefix + '(/|$)');
  if (spec.scope === 'index') {
    policy.regexes.push('^' + escapeRegex(path.join(owner.root, index, '.fetch-history-')) +
      '[0-9a-f-]+-board-latest-fetch[.]json[.]tmp$');
  }
  const source = path.join(owner.root, 'src/scripts', script);
  const expectedOutputs = outputs.map(relative => path.join(owner.root, relative));
  for (const target of expectedOutputs) owner.verifyOutput(target);
  const prior = new Map(expectedOutputs.map(target => [target, observed(target)]));
  let indexDigest;
  const needsProof = spec.scope === 'index' && Boolean(env.FEED_RUN_ID && env.FEED_REFRESH_TOKEN);
  const specification = {
    scope: spec.scope, command: process.execPath, args: [source, ...args], sources: [source],
    policy, env, timeout, register: true, expectedOutputs,
    receive: needsProof ? message => {
      if (indexDigest || !/^[a-f0-9]{64}$/.test(message?.IndexOutputDigest) ||
          Object.keys(message).length !== 1) throw Error('Invalid index proof from the granted writer');
      indexDigest = message.IndexOutputDigest;
    } : receive,
    async accept(exit) {
      if (exit.code !== 0) return null;
      const writes = {};
      for (const target of expectedOutputs) {
        const after = observed(target);
        if (!after || after === prior.get(target)) throw Error('Missing fresh maintenance output: ' + target);
        writes[target] = file(target);
      }
      if (spec.scope === 'index') {
        for (const lock of [batchLock, index + '.fetch-history.lock']) {
          if (fs.existsSync(path.join(owner.root, lock))) throw Error('The index writer still holds a lock');
        }
        const ledger = path.join(owner.root, index, 'history/fetch-events');
        for (const name of fs.readdirSync(ledger).sort()) {
          if (!/^(?:\d{4}-(?:0[1-9]|1[0-2])|unknown)\.jsonl\.gz$/.test(name)) throw Error('Unexpected fetch ledger output');
          const target = path.join(ledger, name);
          writes[target] = file(target);
        }
        if (!needsProof) for (const [target, identity] of Object.entries(writes)) owner.protectOutput(target, identity);
        return { IndexOutputDigest: indexDigest || null, files: writes };
      }
      if (scopedResult) {
        const scoped = path.join(owner.root, scopedResult);
        const bytes = fs.readFileSync(scoped, 'utf8');
        const receipt = JSON.parse(bytes);
        if (receipt.RunId !== argument('--run-id') || receipt.Scope !== argument('--scope') ||
            !['COMPLETE', 'COMPLETE_WITH_WARNINGS', 'DRY_RUN', 'FAILED'].includes(receipt.Status) ||
            !Number.isFinite(Date.parse(receipt.CompletedAt)) ||
            fs.readFileSync(path.join(owner.root, reports, 'board-maintenance-results.json'), 'utf8') !== bytes) {
          throw Error('Invalid terminal board scope receipt');
        }
        for (const batch of receipt.Batches) {
          const target = path.join(owner.root, batches, batch.BatchName);
          if (path.dirname(target) !== path.join(owner.root, batches) ||
              !new RegExp(batchPrefix + '$').test(target)) throw Error('Invalid board batch identity');
          const markers = fs.readdirSync(target).filter(name => /^batch-run-.*[.]json$/.test(name));
          if (markers.length !== 1) throw Error('Missing terminal board batch receipt');
          const marker = path.join(target, markers[0]);
          if (JSON.parse(fs.readFileSync(marker, 'utf8')).status !== 'complete') throw Error('Incomplete board batch receipt');
          writes[marker] = file(marker);
        }
        if (fs.existsSync(path.join(owner.root, batchLock))) throw Error('The board batch lock is still held');
      }
      for (const [target, identity] of Object.entries(writes)) owner.protectOutput(target, identity);
      return writes;
    },
    stdout: chunk => process.stdout.write(chunk), stderr: chunk => process.stderr.write(chunk)
  };
  if (!needsProof) return owner.leaf(specification);
  return runCommandController(owner, specification, async (command, args) => {
    if (command !== 'git' || args.length !== 2 || args[0] !== 'rev-parse' || args[1] !== 'HEAD') {
      throw Error('Unexpected index provenance command');
    }
    try { return { code: 0, stdout: await owner.readGit(args) }; }
    catch (error) { if (owner.hasFault()) throw error; return { code: 1 }; }
  });
}

module.exports = { runMaintenanceStage };
