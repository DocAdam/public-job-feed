'use strict';
// A tiny provider fixture, separate from the historical package stream.
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  p = require('node:path');
const { normalizeCatalog } = require('../../lib/normalize-catalog');
const { buildBoardCatalog, toFetchQueueRow } = require('../../lib/board-registry');
const { selectMaintenanceBoards } = require('../maintain-board-index');
const { updateBoardState } = require('../../lib/board-state');
const { json, sha } = require('../../lib/fixture-trend-contract');
const { fetchOneAtsRow } = require('../fetch-batch-jobs');
const outbound = require('../../lib/outbound-http');
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { flag: 'wx' });
async function collect({ day, time, scenario, index, work, project }) {
  const catalog = normalizeCatalog(
    Array.from({ length: index + 1 }, (_, i) => ({
      slug: i ? 'example-' + i : 'example',
      company: 'Example',
    })),
    { ats: 'lever', sourceUrl: 'https://example.test/catalog', fetchedAt: time },
  );
  const entries = buildBoardCatalog(catalog, [], time);
  const previous = index ? json(work + '/day-' + (index - 1) + '/boards.json') : {};
  const { state, selected } = selectMaintenanceBoards(entries, previous, [], { now: time, maxTotal: 1 });
  assert.equal(entries.length, index + 1);
  // Simulate consecutive *due* work only. Never override a real cooldown.
  if (!selected.length) {
    save(day + '/boards.json', state);
    return { records: 0, expectedHold: true, reason: 'no due board', next: state.Boards[0].NextCheckAt };
  }
  const board = toFetchQueueRow(entries.find((e) => e.BoardKey === selected[0].BoardKey));
  const fixture = require('./lever.json');
  const title = fixture.text,
    job = { ...fixture, hostedUrl: 'https://jobs.lever.co/' + board.LeverSlug + '/fixture-1' };
  const postings = Array.from({ length: 25 }, (_, i) => ({
    ...job,
    id: 'fixture-' + (i + 1),
    text: i ? title + ' ' + (i + 1) : title,
    hostedUrl: job.hostedUrl.replace(/1$/, String(i + 1)),
  }));
  const original = outbound.request,
    DateClass = Date;
  let calls = 0;
  outbound.request = async (url) => {
    assert.equal(new URL(url).hostname, 'api.lever.co', 'Unrecorded provider');
    calls++;
    assert(calls < 4);
    return new Response(JSON.stringify(scenario === 'empty' ? [] : postings), {
      status: scenario === 'rate-limit' ? 429 : 200,
      headers: { 'content-type': 'application/json', 'retry-after': '60' },
    });
  };
  // Only the recorded provider boundary sees a virtual Date. Leases use the real clock.
  global.Date = class extends DateClass {
    constructor(...args) {
      super(...(args.length ? args : [time]));
    }
    static now() {
      return DateClass.parse(time);
    }
  };
  let result;
  try {
    result = await fetchOneAtsRow(board, 'lever', []);
  } finally {
    outbound.request = original;
    global.Date = DateClass;
  }
  const { fetchLogRow: log, jobRows: rows } = result;
  assert(calls > 0);
  updateBoardState(state, [log], rows, time);
  save(day + '/boards.json', state);
  const metrics = {
    calls,
    response: sha(JSON.stringify(scenario === 'empty' ? [] : postings)),
    records: rows.length,
    status: log.Status,
    next: state.Boards.find((x) => x.BoardKey === selected[0].BoardKey).NextCheckAt,
    catalog: sha(JSON.stringify(catalog)),
  };
  if (['rate-limit', 'empty'].includes(scenario)) {
    assert.equal(log.Status, scenario === 'empty' ? 'empty' : 'failed');
    assert.equal(rows.length, 0);
    if (scenario === 'rate-limit') assert.match(JSON.stringify(log), /429|RATE_LIMIT/i);
    assert.equal(selectMaintenanceBoards(entries, state, [], { now: time, maxTotal: 1 }).selected.length, 0);
    return { ...metrics, expectedHold: true, reason: 'unexpected provider result, preserve prior data' };
  }
  assert.equal(log.Status, 'success', JSON.stringify(log));
  assert.equal(rows.length, postings.length);
  const dir = day + '/batch';
  fs.mkdirSync(dir);
  save(dir + '/public-job-feed-batch.json', rows);
  save(dir + '/jobs-batch-fetch-log.json', [log]);
  save(dir + '/jobs-batch-summary.json', { ATS: 'lever', GeneratedAt: time, JobsFetched: rows.length });
  return metrics;
}
async function indexBatches({ project, day, time, tmp, scenario, attempt }) {
  // The index module resolves its batches relative to its own source file.
  const local = tmp + '/model';
  fs.mkdirSync(local);
  fs.mkdirSync(local + '/src/scripts', { recursive: true });
  fs.cpSync(project + '/src/lib', local + '/src/lib', {
    recursive: true,
    mode: fs.constants.COPYFILE_FICLONE,
  });
  fs.copyFileSync(project + '/src/scripts/index-batches.js', local + '/src/scripts/index-batches.js');
  fs.cpSync(project + '/src/config', local + '/src/config', { recursive: true });
  fs.cpSync(project + '/data/config', local + '/data/config', { recursive: true });
  fs.copyFileSync(project + '/package.json', local + '/package.json');
  const batches = local + '/data/jobs/batches';
  fs.cpSync(day + '/batch', batches + '/lever', { recursive: true });
  const { indexBatches } = require(local + '/src/scripts/index-batches');
  const dest = tmp + '/index';
  const { rows } = await require(local + '/src/lib/batch-maintenance').withBatchMaintenance(
    batches,
    'index',
    () => indexBatches(dest, time),
  );
  assert.equal(rows[0].IndexStatus, 'OK', JSON.stringify(rows[0]));
  if (scenario === 'interrupt-index' && attempt === 1)
    return { recover: 'retry', reason: 'interruption before index promotion', records: rows.length };
  fs.renameSync(dest, day + '/index');
  return { records: rows.length, hash: sha(fs.readFileSync(day + '/index/batch-index.json')) };
}
async function merge({ day, time, tmp, scenario, attempt }) {
  const root = tmp + '/sources';
  fs.cpSync(day + '/batch', root + '/lever', { recursive: true });
  const output = tmp + '/merged';
  const args = [
    '--index',
    day + '/index/batch-index.json',
    '--batches-root',
    root,
    '--output-dir',
    output,
    '--ats',
    'all',
    '--as-of',
    time,
  ];
  await require('../merge-batches').main(args);
  const bytes = fs.readFileSync(output + '/public-job-feed-merged.json');
  const records = JSON.parse(bytes).length;
  assert.equal(records, 25);
  if (scenario === 'interrupt-merge' && attempt === 1)
    return { recover: 'retry', reason: 'interruption before merge promotion', records };
  fs.renameSync(output, day + '/merged');
  return { records, hash: sha(bytes) };
}
module.exports = { collect, index: indexBatches, merge };
