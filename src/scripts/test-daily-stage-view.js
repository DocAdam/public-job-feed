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
const readers = require('../lib/daily/readers');
const paths = require('../lib/daily/edition-paths');
const { upload, review, summary } = paths;
const { contentIdentity, validationComparison, verifyHandoff } = require('../lib/publication-handoff-verify');
const hash = p => file(p).sha256;
const feed = 'public-job-feed-latest.json';
const fire = 'public-job-feed-latest.csv';
const meta = 'public-job-feed-latest-summary.json';

function put(name, value) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value), { mode: 0o600 });
}

// Opaque database bytes test hash binding only. No SQL or writer runs here.
async function snapshot(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stage-')));
  t.after(() => fs.rmSync(base, { recursive: true }));
  const root = base + '/feed';
  const state = base + '/state';
  const { PUBLIC_HEADERS: headers } = await import(site + '/dist/data.mjs');
  const rows = ['Writer', 'Editor'].map(title => headers.map(h => ({
    Title: title, Company: 'Example', 'Apply Link': 'https://example.org/' + title,
    'Role Type': 'Docs', 'Work Arrangement': 'Remote',
  })[h] || ''));
  const values = [headers, ...rows];
  const csv = values.map(r => r.join(',')).join('\n') + '\n';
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
    put(dir + '/' + upload, csv);
    put(dir + '/README_GSHEET_PACKAGE.md', 'Generated: 2026-12-' + id.slice(6, 8) + ' 09:00 UTC');
    put(dir + '/00_start_here.csv', 'Good Documentation Jobs Count\n2\n');
    put(dir + '/gsheet-package-manifest.json', [{ FileName: upload, Exists: true, OutputPath: dir + '/' + upload }]);
    fs.cpSync(dir, alias, { recursive: true });
    const sources = await manifest(packages);
    const v = { format: 'v2', status: 'passed', generation, database_sha256: sha(generation),
      errors: [], pending_snapshots: [], continuity, source_manifest_hash: sha(JSON.stringify(sources)),
      latest: { snapshot_id: id, good_postings: 2 } };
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
  const id = '20261218-0900';
  const { dir: dated } = await append(id, previous);
  const current = await admission.discover(root, site, previous);
  const run = randomUUID();
  const dir = state + '/2026-12-18';
  fs.mkdirSync(state, { mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  const source = root + '/data/jobs/public/';
  put(source + feed, [{ Title: 'Writer', RawJobId: '0007', Location: 'Example' },
    { Title: 'Editor', RawJobId: '0008', Location: 'Example' }]);
  put(source + fire, 'Title,RawJobId,Location\nWriter,0007,Example\nEditor,0008,Example\n');
  put(source + meta, { GeneratedAt: '2026-12-18T09:00:00Z' });
  const outputs = Object.fromEntries([feed, fire, meta].map(n => [n, hash(source + n)]));
  fs.symlinkSync(source + fire, alias + '/06_full_firehose.csv');
  for (const path of [dated, alias]) put(path + '/PROJECT_STATUS_DASHBOARD.md', 'dashboard');
  const reports = root + '/data/jobs/reports/';
  put(reports + 'release-run-summary.json', { State: 'VALIDATED', RunId: run,
    Destination: source.slice(0, -1), FeedGeneratedAt: json(source + meta).GeneratedAt, RowCount: 2, Outputs: outputs });
  put(reports + 'refresh-output-validation.json', { Status: 'PASS', PackageRun: id, Failures: [] });
  put(readers.titles(root), 'Writer');
  put(root + '/data/jobs/consumers/job-finder/latest.json', {
    source: { inputPath: source + feed, titlePolicyPath: readers.titles(root),
      titlePolicySha256: sha('Writer'), feedGeneratedAt: json(source + meta).GeneratedAt },
    summary: { scannedRows: 2 }, schemaVersion: 1,
    jobs: [{ sourceId: 'public-job-feed:example:docs', title: 'Writer', rawJobId: '0007' }],
  });
  put(dated + '/' + review, 'checked');
  const audit = { output: 2, reviewSha256: sha('checked'), topSha256: hash(dated + '/03_top_matches_full.csv') };
  put(dated + '/' + summary, { InputPath: dated + '/' + upload, ReviewCsv: dated + '/' + review,
    KeptRows: 2, DailyPolicy: audit });
  const auditPin = paths.datedAudit(root, current).pin;
  put(dir + '/accepted.json', { current, run, audit, auditPin });
  const revision = 'a'.repeat(40), siteRevision = 'b'.repeat(40);
  const producer = { gitHead: revision, selectedFileHashes: { 'package.json': sha('{}') } };
  put(root + '/package.json', '{}');
  async function capture(dir, current, auditPin) {
    const id = current.id;
    const dated = packages + '/' + id;
    const operation = db + '.operations/' + current.generation;
    const target = fs.mkdtempSync(dir + '/.publication-handoff-');
    const artifacts = {};
    function add(name, role, data) {
      const p = target + '/' + name;
      put(p, data);
      artifacts[name] = { role, size: fs.statSync(p).size, sha256: hash(p) };
    }
    const jobs = { schemaVersion: 1, source: { type: 'accepted-public-job-feed-package',
      packageId: id, csvSha256: current.upload }, values };
    const counts = { Remote: 2 };
    add('public/jobs.json', 'website jobs', jobs);
    add('public/manifest.json', 'website manifest', { schemaVersion: 1, sourcePackageId: id,
      sourceCsvSha256: current.upload, jobsJsonSha256: sha(JSON.stringify(jobs)), listingCount: 2,
      workArrangementCounts: counts, urlCheck: { summarySha256: auditPin.sha256 } });
    add('consumer/' + upload, 'sheets source CSV', csv);
    for (const [name, role] of [['gsheet-package-manifest.json', 'manifest'], ['00_start_here.csv', 'orientation'],
      ['README_GSHEET_PACKAGE.md', 'readme']]) add('private/' + name, 'accepted source ' + role, fs.readFileSync(dated + '/' + name));
    add('private/public-schema.json', 'captured source schema', { schemaVersion: 2, rowCount: 2, publicHeaders: headers });
    add('private/history-journal.json', 'accepted history journal', fs.readFileSync(operation + '/manifest.json'));
    add('private/history-validation.json', 'accepted history validation', fs.readFileSync(operation + '/after-validation'));
    add('private/url-check-summary.json', 'captured URL check summary', fs.readFileSync(dated + '/' + summary));
    const pv = { Status: 'PASS', Failures: [], PackageRun: id, GoodDocumentationJobsRows: 2 };
    add('private/package-validation.json', 'package validation', pv);
    for (const name of ['publication-handoff-verify.js', 'csv.js', 'run-performance.js'])
      add('private/' + name, 'offline verification code', fs.readFileSync(path.resolve(__dirname, '../lib', name)));
    const comparisonSha256 = validationComparison(pv);
    put(target + '/handoff.json', { handoffSchemaVersion: 1, handoffId: randomUUID(), packageId: id,
      capturedAt: '2026-12-18T09:00:00Z', producer, history: { generation: current.generation,
        databaseSha256: current.database, snapshotId: id, snapshotCount: 2 },
      validation: { status: 'PASS', comparisonSha256 }, listingCount: 2, workArrangementCounts: counts,
      staticPublicationSchemaVersion: 1, artifacts,
      contentKey: contentIdentity(id, current.generation, producer, artifacts, comparisonSha256) });
    fs.symlinkSync(path.basename(target), dir + '/delivery');
    paths.recordDelivery(dir, target, hash(target + '/handoff.json'), current, auditPin);
    await verifyHandoff(dir + '/delivery');
    return target;
  }
  const target = await capture(dir, current, auditPin);
  const deliveryPin = paths.deliveryPin(dir);
  const hashes = Object.fromEntries(['_headers', 'index.html', 'style.css', 'data.mjs', 'app.js']
    .map(n => [n, hash(site + '/dist/' + n)]));
  for (const n of ['jobs.json', 'manifest.json', 'publication.json']) hashes[n] = sha('prior');
  const receipt = { packageId: previous.id, hashes, configSha256: hash(site + '/wrangler.toml') };
  const reference = base + '/baseline.json';
  put(reference, receipt);
  const baseline = { reference, sha256: hash(reference) };
  const c = { root, state, site, version: 1, mode: 'supervised', feedRevision: revision, siteRevision, baseline };
  put(root + '/.gdj-daily.json', c);
  put(root + '/verified-readers.json', { format: 'gdj-local-readers/v1' });
  put(dir + '/request.json', { day: path.basename(dir), base: previous, revision, siteRevision,
    previousReceipt: baseline.sha256, profileId: file(root + '/.gdj-daily.json') });
  put(dir + '/launch.json', { request: hash(dir + '/request.json') });
  const archive = { folder: base + '/drive', manifest: sha('manifest'), proof: sha('verified'),
    state: sha('state'), verifiedAt: '2026-12-18T09:10:00Z', generation: current.generation, report: run };
  put(dir + '/backup.json', archive);
  const view = state + '/prior';
  const marker = state + '/initial-readers.json';
  put(state + '/reader-cache-0/' + feed, 'old feed');
  put(state + '/reader-cache-0/' + fire, 'old csv');
  const policy = 'data/config/job-titles.md';
  const consumer = 'data/jobs/consumers/job-finder/latest.json';
  put(view + '/' + policy, 'Prior policy');
  put(view + '/' + consumer, { jobs: [{ rawJobId: 'old' }] });
  put(view + '/view.json', { ...previous, view, host: root, slot: 0, run: randomUUID(),
    feed: sha('old feed'), fire: sha('old csv'), files: { [policy]: sha('Prior policy'), [consumer]: hash(view + '/' + consumer) },
    dates: [{ id: previous.id, recordedUTC: '2026-12-17T09:00:00Z' }] });
  put(marker, { readers: { reference: view + '/view.json', sha256: hash(view + '/view.json') } });
  const original = file(marker);
  async function preserved() {
    assert.deepEqual(file(marker), original);
    assert(!fs.existsSync(dir + '/done.json'));
    for (const scope of ['job-finder', 'folder']) {
      const s = await readers.select(root, scope);
      assert.equal(s.current.id, previous.id);
      await s.check();
    }
  }
  await preserved();
  // Only external drive, deployment and Git observations are simulated.
  const external = { revision, siteRevision, archive, prior: { receipt, receiptSha256: baseline.sha256 } };
  const input = { root, dir, deliveryPin };
  const stage = (during = () => {}) => require('../lib/daily/stage-view').rehearse(input, async () => {
    if (fs.existsSync(state + '/reader-cache-1/' + fire)) during();
    return structuredClone(external);
  });
  async function selection() {
    const prior = packages + '/' + previous.id;
    put(prior + '/' + review, 'checked');
    put(prior + '/' + summary, { InputPath: prior + '/' + upload, ReviewCsv: prior + '/' + review,
      KeptRows: 2, DailyPolicy: audit });
    const origin = base + '/earlier';
    fs.mkdirSync(origin);
    const pin = paths.datedAudit(root, previous).pin;
    await capture(origin, previous, pin);
    external.prior.previous = await require('../lib/daily/website').reference(root, previous,
      origin + '/delivery', paths.deliveryPin(origin), pin);
    return require('../lib/daily/select-view').prepareSelection(input, async () => structuredClone(external));
  }
  return { selection, marker, stage, input, preserved, external, c, dir, dated, target, values, outputs, current };
}

test('Stage two matching previews and a complete inactive view without selecting it', async t => {
  const f = await snapshot(t);
  const staged = await f.stage();
  const m = require('../lib/daily/settings').pinned(staged.readers);
  assert.equal(m.slot, 1);
  assert.equal(m.id, '20261218-0900');
  assert.equal(m.generation, f.current.generation);
  for (const n of [feed, fire]) assert.equal(hash(f.c.state + '/reader-cache-1/' + n), f.outputs[n]);
  for (const label of ['a', 'b']) {
    const bundle = json(staged.work + '/preview-' + label + '/publication.json');
    assert.deepEqual(JSON.parse(bundle.jobs).values, f.values);
    assert.equal(bundle.manifest.listingCount, 2);
  }
  assert.deepEqual(staged.website.receipts[0], staged.website.receipts[1]);
  await f.preserved();
});

async function refuse(t, alter, reason) {
  const f = await snapshot(t);
  await alter(f);
  await assert.rejects(f.stage, reason);
  await f.preserved();
}

test('A saved backup record alone cannot stage a generation', t =>
  refuse(t, f => { delete f.external.archive; }, /Verified backup required/));

test('Never infer the original pin from an existing link and receipt', t =>
  refuse(t, f => { delete f.input.deliveryPin; }, /Original delivery pin required/));

for (const [name, alter] of [
  ['missing launch', f => fs.renameSync(f.dir + '/launch.json', f.dir + '/kept-launch')],
  ['wrong launch request', f => put(f.dir + '/launch.json', { request: sha('wrong') })],
  ['missing delivery receipt', f => fs.renameSync(f.input.deliveryPin.reference, f.dir + '/saved')],
  ['replaced link', f => {
    fs.renameSync(f.dir + '/delivery', f.dir + '/old');
    fs.symlinkSync(path.basename(f.target), f.dir + '/delivery');
  }],
  ['replaced target', f => {
    fs.renameSync(f.target, f.target + '-old');
    fs.cpSync(f.target + '-old', f.target, { recursive: true });
    fs.chmodSync(f.target, 0o700);
  }],
  ['changed manifest', f => fs.appendFileSync(f.target + '/handoff.json', ' ')],
  ['changed audit', f => fs.appendFileSync(f.dated + '/' + summary, ' ')],
  ['reordered CSV', f => put(f.target + '/consumer/' + upload,
    [f.values[0], f.values[2], f.values[1]].map(row => row.join(',')).join('\n') + '\n')],
  ['other backup generation', f => { f.external.archive.generation = randomUUID(); }],
  ['different saved proof', f => put(f.dir + '/backup.json', { ...f.external.archive, proof: sha('different') })],
]) test('Refuse ' + name, t => refuse(t, alter));

test('A valid delivery must still match the producer files', t =>
  refuse(t, f => put(f.c.root + '/package.json', '{ }'), /Producer input changed/));

async function changed(t, mutate, reason) {
  const f = await snapshot(t);
  let reached = false;
  await assert.rejects(() => f.stage(() => {
    reached = true;
    mutate(f);
  }), reason);
  assert(reached);
  await f.preserved();
}
test('Recheck the Feed revision after the copy', t =>
  changed(t, f => { f.external.revision = 'f'.repeat(40); }, /Revision changed/));

for (const [name, alter] of [
  ['Site revision', f => { f.external.siteRevision = 'e'.repeat(40); }],
  ['profile', f => fs.appendFileSync(f.c.root + '/.gdj-daily.json', ' ')],
  ['baseline', f => fs.appendFileSync(f.c.baseline.reference, ' ')],
  ['ownership', f => put(f.c.root + '/operation.lock', 'held')],
  ['generation', f => {
    const name = f.c.root + '/data/jobs/history/jobs-history.duckdb.history-operation.json';
    put(name, { ...json(name), id: randomUUID() });
  }],
  ['dated audit', f => fs.appendFileSync(f.dated + '/' + summary, ' ')],
  ['delivery target', f => fs.appendFileSync(f.target + '/consumer/' + upload, ' ')],
  ['producer file', f => put(f.c.root + '/package.json', '{ }')],
  ['saved backup', f => fs.appendFileSync(f.dir + '/backup.json', 'unreadable')],
]) test('Recheck ' + name + ' after copying', t => changed(t, alter));

for (const name of [feed, fire]) {
  test('Reject changed inactive ' + name, t =>
    changed(t, f => put(f.c.state + '/reader-cache-1/' + name, 'bad'), /Cache changed/));
}
test('Reject changed small inputs before returning the view', t => changed(t, f => {
  const view = fs.readdirSync(f.dir).find(n => n.startsWith('view-'));
  put(f.dir + '/' + view + '/data/config/job-titles.md', 'Other');
}, /Reader input changed/));

test('A blocked second cache copy leaves the prior slot readable', async t => {
  const f = await snapshot(t);
  const slot = f.c.state + '/reader-cache-1/';
  fs.mkdirSync(slot + fire, { recursive: true });
  await assert.rejects(f.stage, { code: 'EISDIR' });
  assert.equal(hash(slot + feed), f.outputs[feed]);
  assert(fs.readdirSync(slot).some(n => n.startsWith(fire + '.')));
  await f.preserved();
});

test('Detect preview changes after copying even when the listing count stays the same', t =>
  changed(t, f => {
    const work = fs.readdirSync(f.dir).find(n => n.startsWith('preview-'));
    const p = f.dir + '/' + work + '/preview-b/publication.json';
    const bundle = json(p);
    const jobs = JSON.parse(bundle.jobs);
    jobs.values = [jobs.values[0], jobs.values[2], jobs.values[1]];
    put(p, { ...bundle, jobs: JSON.stringify(jobs) });
  }));

test('Recheck the staged evidence when it is used later', async t => {
  const f = await snapshot(t);
  const staged = await f.stage();
  await staged.verify();
  fs.appendFileSync(staged.work + '/preview-a/index.html', ' ');
  await assert.rejects(staged.verify);
  await f.preserved();
});

test('The supervised path refuses a descriptor that does not identify the schedule lock', async t => {
  const f = await snapshot(t);
  put(f.c.root + '/.gdj-daily.lock', '');
  const fd = fs.openSync(f.dir + '/request.json', 'r');
  t.after(() => fs.closeSync(fd));
  const { stageInactive } = require('../lib/daily/stage-view');
  await assert.rejects(stageInactive(f.input, fd), /Use launchers\/daily.py/);
  assert(!fs.existsSync(f.c.state + '/reader-cache-1'));
  await f.preserved();
});

test('Replacing a staged digest cannot legitimize changed cache bytes', async t => {
  const f = await snapshot(t);
  const staged = await f.stage();
  const name = staged.readers.reference;
  const bytes = 'substitute';
  put(f.c.state + '/reader-cache-1/' + feed, bytes);
  put(name, { ...json(name), feed: sha(bytes) });
  Reflect.set(staged.readers, 'sha256', hash(name));
  await assert.rejects(staged.verify);
  await f.preserved();
});

test('Selection switches only at the completion marker and leaves the previous receipt intact', async t => {
  const f = await snapshot(t);
  const seed = file(f.marker);
  const original = file(json(f.marker).readers.reference);
  const receipt = file(f.c.baseline.reference);
  const pending = await f.selection();
  await f.preserved();
  const result = await pending.commit();
  assert.equal(result.state, 'SELECTED');
  assert.equal(result.accepted, '20261218-0900');
  assert.equal(result.selected, '20261218-0900');
  assert.equal(result.recordedPublished, '20261217-0900');
  assert.equal(result.publicationArchive, 'UNVERIFIED');
  assert.deepEqual(file(f.marker), seed);
  assert.deepEqual(file(json(f.marker).readers.reference), original);
  assert.deepEqual(file(f.c.baseline.reference), receipt);
  const done = json(f.dir + '/done.json');
  assert.equal(done.request, hash(f.dir + '/request.json'));
  assert.equal(done.candidate, hash(f.dir + '/candidate.json'));
  assert.deepEqual(readers.head(f.c).ref, done.readers);
  for (const scope of ['folder', 'job-finder']) {
    const s = await readers.select(f.c.root, scope);
    assert.equal(s.current.id, result.selected);
    await s.check();
  }
  assert(!fs.existsSync(f.dir + '/attempt.json'));
});

test('Selection refuses replacement of prior marker evidence even with the same view reference', async t => {
  const f = await snapshot(t);
  const pending = await f.selection();
  fs.appendFileSync(f.marker, ' ');
  await assert.rejects(pending.commit, /Prior selection changed/);
  assert.equal(readers.head(f.c).m.id, '20261217-0900');
  assert(!fs.existsSync(f.dir + '/done.json'));
});

for (const [label, damage] of [
  ['missing launch', f => fs.renameSync(f.dir + '/launch.json', f.dir + '/kept-launch')],
  ['changed launch', f => fs.appendFileSync(f.dir + '/launch.json', ' ')],
  ['changed CSV cache', f => put(f.c.state + '/reader-cache-1/' + fire, 'different')],
  ['changed JSON cache', f => put(f.c.state + '/reader-cache-1/' + feed, 'different')],
  ['lost pin', f => fs.renameSync(f.input.deliveryPin.reference, f.dir + '/retained-pin')],
  ['changed backup', f => { f.external.archive.proof = sha('another'); }],
  ['changed producer', f => put(f.c.root + '/package.json', '{ }')],
  ['changed candidate', f => fs.appendFileSync(f.dir + '/candidate.json', ' ')],
  ['changed quality report', f => fs.appendFileSync(json(f.dir + '/candidate.json').work + '/qa.json', ' ')],
  ['changed baseline', f => fs.appendFileSync(f.c.baseline.reference, ' ')],
]) test('Selection refuses ' + label + ' before commit', async t => {
  const f = await snapshot(t);
  const pending = await f.selection();
  damage(f);
  await assert.rejects(pending.commit);
  await f.preserved();
});

for (const name of ['accepted.json', 'backup.json', 'request.json', 'launch.json']) {
  test('Selection refuses a byte-identical replacement of ' + name, async t => {
    const f = await snapshot(t);
    const pending = await f.selection();
    const original = f.dir + '/' + name;
    fs.renameSync(original, original + '.prior');
    fs.copyFileSync(original + '.prior', original);
    await assert.rejects(pending.commit, name === 'launch.json' ? /Launch record changed/ : /Reader sources changed/);
    await f.preserved();
  });
}

test('Selection discards a read across the switch and returns only the verified new edition', async t => {
  const f = await snapshot(t);
  const pending = await f.selection();
  const seen = [];
  const { readEdition } = require('../lib/daily/select-view');
  const output = await readEdition(f.c.root, async s => {
    seen.push(s.current.id);
    const policy = fs.readFileSync(s.policyFile, 'utf8');
    if (seen.length === 1) await pending.commit();
    const consumer = json(s.consumerFile);
    return [s.current.id, policy, consumer.jobs[0], fs.readFileSync(s.feedFile, 'utf8'), fs.readFileSync(s.fireFile, 'utf8')];
  });
  assert.deepEqual(seen, ['20261217-0900', '20261218-0900']);
  assert.deepEqual(output.slice(0, 3), ['20261218-0900', 'Writer',
    { sourceId: 'public-job-feed:example:docs', title: 'Writer', rawJobId: '0007' }]);
  assert.deepEqual(JSON.parse(output[3]).map(row => [row.Title, row.RawJobId, row.Location]),
    [['Writer', '0007', 'Example'], ['Editor', '0008', 'Example']]);
  assert.equal(output[4], 'Title,RawJobId,Location\nWriter,0007,Example\nEditor,0008,Example\n');
});

test('Selection requires authorized forward reconciliation after a committed cache failure', async t => {
  const f = await snapshot(t);
  const pending = await f.selection();
  await pending.commit();
  const marker = f.dir + '/done.json';
  const evidence = file(marker);
  put(f.c.state + '/reader-cache-1/' + feed, 'invalid');
  const { inspectSelection, readEdition } = require('../lib/daily/select-view');
  const result = await inspectSelection(f.c.root, f.dir);
  assert.equal(result.state, 'FORWARD_RECONCILIATION_REQUIRED');
  assert.equal(result.ownerAuthorizationRequired, true);
  assert.equal(result.publicationArchive, 'UNVERIFIED');
  await assert.rejects(readEdition(f.c.root, () => 'partial'));
  await assert.rejects(pending.commit, /Already committed/);
  assert.deepEqual(file(marker), evidence);
  assert.equal(readers.head(f.c).m.id, '20261218-0900');
  assert(!fs.existsSync(f.dir + '/attempt.json'));
});

test('Selection holds after a committed profile failure without touching either marker', async t => {
  const f = await snapshot(t);
  const pending = await f.selection();
  await pending.commit();
  const committed = file(f.dir + '/done.json');
  const seed = file(f.marker);
  put(f.c.root + '/.gdj-daily.json', 'damaged');
  const result = await require('../lib/daily/select-view').inspectSelection(f.c.root, f.dir);
  assert.equal(result.state, 'FORWARD_RECONCILIATION_REQUIRED');
  assert.equal(result.ownerAuthorizationRequired, true);
  assert.deepEqual(file(f.dir + '/done.json'), committed);
  assert.deepEqual(file(f.marker), seed);
});

test('Selection retries an interrupted read only when a different view is selected', async t => {
  const f = await snapshot(t);
  const pending = await f.selection();
  const { readEdition } = require('../lib/daily/select-view');
  let reads = 0;
  const value = await readEdition(f.c.root, async s => {
    if (++reads === 1) {
      await pending.commit();
      throw Error('Interrupted old read');
    }
    return [s.current.id, json(s.consumerFile).jobs[0].rawJobId];
  });
  assert.deepEqual(value, ['20261218-0900', '0007']);
  assert.equal(reads, 2);
  await assert.rejects(readEdition(f.c.root, () => {
    reads++;
    throw Error('Stable failure');
  }), /Stable failure/);
  assert.equal(reads, 3);
});

test('Selection refuses a changed profile while reading the cached consumer', async t => {
  const f = await snapshot(t);
  const { readEdition } = require('../lib/daily/select-view');
  await assert.rejects(readEdition(f.c.root, s => {
    fs.appendFileSync(f.c.root + '/.gdj-daily.json', ' ');
    return json(s.consumerFile);
  }), /Reader profile changed/);
  await f.preserved();
});
