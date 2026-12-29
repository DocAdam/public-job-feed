'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { sha, json, file } = require('../lib/fixture-trend-contract');
const { manifest } = require('../lib/job-history-runtime');
const admission = require('../lib/daily/admission');
const site = path.resolve(__dirname, '../../../good-doc-jobs-site');
const { upload } = admission;

function put(name, value) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof value === 'string' ? value : JSON.stringify(value));
}

// Opaque database bytes test hash binding only. No SQL or writer runs here.
async function snapshot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-')));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const packages = root + '/data/jobs/gsheet-package';
  const db = root + '/data/jobs/history/jobs-history.duckdb';
  const journal = db + '.history-operation.json';
  const validation = path.dirname(db) + '/validation.json';
  const alias = packages + '/latest';
  const continuity = { version: 1, base_generation: randomUUID(), timeline_sha256: sha('timeline'), mapped: 1, unresolved: 0 };
  async function append(id, previous) {
    const dir = packages + '/' + id;
    const generation = randomUUID();
    put(db, generation);
    put(dir + '/03_top_matches_full.csv', 'Title\nWriter\n');
    put(dir + '/' + upload, 'Title\nWriter\n');
    put(dir + '/README_GSHEET_PACKAGE.md', id);
    put(dir + '/00_start_here.csv', 'Good Documentation Jobs Count\n1\n');
    put(dir + '/gsheet-package-manifest.json', [{ FileName: upload, Exists: true, OutputPath: dir + '/' + upload }]);
    fs.cpSync(dir, alias, { recursive: true });
    const sources = await manifest(packages);
    const v = { format: 'v2', status: 'passed', generation, database_sha256: sha(generation),
      errors: [], pending_snapshots: [], continuity, source_manifest_hash: sha(JSON.stringify(sources)),
      latest: { snapshot_id: id, good_postings: 1 } };
    put(validation, v);
    const j = { version: 1, id: generation, state: 'accepted', kind: previous ? 'update' : 'build',
      database: db, root: packages, oldHash: previous?.database, newHash: sha(generation), sources,
      companions: { validation: { newHash: file(validation).sha256 } } };
    put(journal, j);
    put(db + '.operations/' + generation + '/manifest.json', j);
    put(db + '.operations/' + generation + '/after-validation', v);
    return { dir, j, v };
  }
  await append('20261217-0900');
  const previous = await admission.discover(root, site);
  const current = await append('20261218-0900', previous);
  return { root, packages, db, journal, validation, alias, previous, append, ...current };
}

test('One ordinary append matches current discovery without a Site input to Feed', async t => {
  const { root, previous } = await snapshot(t);
  const current = await admission.discover(root, site, previous);
  assert.equal(current.id, '20261218-0900');
  const { discoverAccepted } = require('../lib/daily/acceptance-comparison');
  assert.deepEqual(await discoverAccepted(root, previous), current);
});

async function compareMutation(t, mutate, currentPasses = false) {
  const f = await snapshot(t);
  await mutate(f);
  const current = admission.discover(f.root, site, f.previous);
  if (currentPasses) await current;
  else await assert.rejects(current);
  await assert.rejects(require('../lib/daily/acceptance-comparison').discoverAccepted(f.root, f.previous));
}

test('A new manifest cannot legitimize a change to prior package bytes', async t => {
  await compareMutation(t, async f => {
    put(f.packages + '/' + f.previous.id + '/README_GSHEET_PACKAGE.md', 'changed');
    f.j.sources = await manifest(f.packages);
    f.v.source_manifest_hash = sha(JSON.stringify(f.j.sources));
    put(f.validation, f.v);
    f.j.companions.validation.newHash = file(f.validation).sha256;
    put(f.journal, f.j);
  }, true);
});

function editJournal(f, edit) {
  edit(f.j);
  put(f.journal, f.j);
}
function editValidation(f, edit) {
  edit(f.v);
  put(f.validation, f.v);
  editJournal(f, j => { j.companions.validation.newHash = file(f.validation).sha256; });
}

for (const name of [upload, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md']) {
  test('Reject changed ' + name, t => compareMutation(t, f => fs.appendFileSync(f.dir + '/' + name, ' ')));
}
for (const [name, mutate, currentPasses] of [
  ['unaccepted journal', f => editJournal(f, j => { j.state = 'prepared'; })],
  ['database bytes', f => put(f.db, 'changed')],
  ['WAL', f => put(f.db + '.wal', '')],
  ['validation bytes', f => fs.appendFileSync(f.validation, ' ')],
  ['failed validation', f => editValidation(f, v => { v.status = 'failed'; })],
  ['listing count', f => editValidation(f, v => { v.latest.good_postings = 2; })],
  ['generation', f => editValidation(f, v => { v.generation = randomUUID(); })],
  ['source manifest', f => editValidation(f, v => { v.source_manifest_hash = sha('other'); })],
  ['continuity', f => editValidation(f, v => { v.continuity.timeline_sha256 = sha('new'); })],
  ['alias upload', f => put(f.alias + '/' + upload, 'other')],
  ['alias identity', f => put(f.alias + '/gsheet-package-manifest.json', [])],
  ['old database', f => editJournal(f, j => { j.oldHash = sha('other'); })],
  ['unknown package', f => fs.mkdirSync(f.packages + '/20261219-0900')],
  ['malformed date', f => fs.mkdirSync(f.packages + '/20261399-9900')],
  ['malformed name', f => fs.mkdirSync(f.packages + '/20261219-x'), true],
  ['dated file', f => put(f.packages + '/20261219-0900', 'bad')],
  ['multiple additions without proof', f => f.append('20261219-0900', { database: f.j.newHash })],
]) test('Reject ' + name, t => compareMutation(t, mutate, currentPasses));

test('An unreviewed or simulated chain cannot grant multi-append acceptance', async t => {
  const f = await snapshot(t);
  await f.append('20261219-0900', { database: f.j.newHash });
  const { discoverAccepted } = require('../lib/daily/acceptance-comparison');
  const claim = { root: f.root, state: 'RECOVERED', steps: [] };
  await assert.rejects(discoverAccepted(f.root, f.previous, claim), /UNREVIEWED/);
  await assert.rejects(discoverAccepted(f.root, f.previous, { ...claim, simulation: true }), /Verified recovery/);
  await assert.rejects(discoverAccepted(f.root), /Prior inventory/);
});

test('Missing handoff, selection and receipt leave the Feed result visible and hold comparison', async t => {
  const { root, previous } = await snapshot(t);
  const { compareEditions } = require('../lib/daily/acceptance-comparison');
  const result = await compareEditions({ root, site, previous, delivery: root + '/missing' });
  assert.equal(result.state, 'HOLD');
  assert.deepEqual(result.accepted, await admission.discover(root, site, previous));
  assert.equal(result.discovery.id, result.accepted.id);
  assert.equal(result.site.id, result.accepted.id);
  assert.deepEqual(Object.keys(result.failures).sort(), ['handoff', 'recordedPublished', 'selected']);
  assert(!result.selected && !result.recordedPublished);
});

test('Report a prior selection and preserve it when acceptance moves ahead', async t => {
  const { root, previous } = await snapshot(t);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
  t.after(() => fs.rmSync(state, { recursive: true }));
  const view = state + '/prior';
  put(root + '/.gdj-daily.json', { version: 1, mode: 'supervised', root, site, state });
  put(root + '/verified-readers.json', { format: 'gdj-local-readers/v1' });
  const reference = view + '/view.json';
  put(reference, { ...previous, slot: 0, host: root, view });
  const marker = state + '/initial-readers.json';
  const readers = { reference, sha256: file(reference).sha256 };
  put(marker, { readers });
  const before = file(marker);
  const { compareEditions } = require('../lib/daily/acceptance-comparison');
  const result = await compareEditions({ root, previous, site, delivery: root + '/missing' });
  assert.equal(result.accepted.id, '20261218-0900');
  assert.equal(result.selected.id, previous.id);
  assert.deepEqual(result.selected.ref, readers);
  assert.equal(result.recordedPublished, undefined);
  assert.deepEqual(file(marker), before);
  assert.equal(file(reference).sha256, readers.sha256);
});

test('Report unknown and malformed separately even if legacy discovery accepts a malformed name', async t => {
  const { root, previous, packages } = await snapshot(t);
  const { compareEditions } = require('../lib/daily/acceptance-comparison');
  for (const [name, reason] of [['20261219-0900', 'UNKNOWN_PACKAGE'], ['20261219-x', 'MALFORMED_PACKAGE']]) {
    fs.mkdirSync(packages + '/' + name);
    const result = await compareEditions({ root, previous, site, delivery: root + '/missing' });
    assert.equal(result.state, 'HOLD');
    assert.equal(result.failures.accepted, reason);
    assert.equal(Boolean(result.discovery), reason === 'MALFORMED_PACKAGE');
    fs.rmdirSync(packages + '/' + name);
  }
});

test('listing count in the last CSV field must retain trailing spaces for validation', async t => {
  const f = await snapshot(t);
  put(f.dir + '/00_start_here.csv', 'Good Documentation Jobs Count\n1 \n');
  f.j.sources = await manifest(f.packages);
  editValidation(f, v => { v.source_manifest_hash = sha(JSON.stringify(f.j.sources)); });
  const { discoverAccepted } = require('../lib/daily/acceptance-comparison');
  await assert.rejects(discoverAccepted(f.root, f.previous), /Listing count/);
  await assert.rejects(admission.discover(f.root, site, f.previous), /listing counts conflict/);
});

test('listing count in current and prior validation must match without coercion', async t => {
  const { discoverAccepted } = require('../lib/daily/acceptance-comparison');
  for (const target of ['current', 'prior']) {
    const f = await snapshot(t);
    const prior = f.db + '.operations/' + f.previous.generation;
    const manifest = json(prior + '/manifest.json');
    const archived = json(prior + '/after-validation');
    for (const value of [1, '1', [1], ['1'], true, '01', '1e0', '1.0', ' 1', '1 ', 2, null]) {
      if (target === 'current') editValidation(f, v => { v.latest.good_postings = value; });
      else {
        archived.latest.good_postings = value;
        put(prior + '/after-validation', archived);
        f.previous.validation = file(prior + '/after-validation').sha256;
        manifest.companions.validation.newHash = f.previous.validation;
        put(prior + '/manifest.json', manifest);
        f.previous.journal = sha(JSON.stringify(manifest));
      }
      const result = discoverAccepted(f.root, f.previous);
      if (value === 1 || value === '1') assert.equal((await result).count, 1);
      else await assert.rejects(result, /Listing count/);
    }
  }
});

test('Check the prior continuity and count against archived validation', async t => {
  const { root, previous } = await snapshot(t);
  const { discoverAccepted } = require('../lib/daily/acceptance-comparison');
  await assert.rejects(discoverAccepted(root, { ...previous, count: 12 }));
  await assert.rejects(discoverAccepted(root, { ...previous, continuity: undefined }));
});

test('Alias may have extra entries but must identify an existing upload', async t => {
  const { root, previous, alias } = await snapshot(t);
  const { discoverAccepted } = require('../lib/daily/acceptance-comparison');
  const name = alias + '/gsheet-package-manifest.json';
  const rows = json(name);
  rows.push({ FileName: '06_full_firehose.csv' });
  put(name, rows);
  assert.deepEqual(await discoverAccepted(root, previous), await admission.discover(root, site, previous));
  rows[0].Exists = false;
  put(name, rows);
  await admission.discover(root, site, previous);
  await assert.rejects(discoverAccepted(root, previous));
});
