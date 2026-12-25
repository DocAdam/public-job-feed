'use strict';
// The schedule lock serializes writers. Only a complete daily receipt (or the
// verified published seed) selects a view. No reader polls mutable "latest".
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { directory, file, json, record, present } = require('../fixture-trend-contract');
const { syncDirectory } = require('../cooperative-claim');
const { readPackageTimestamp } = require('../package-time');
const { packageIdentity } = require('../package-status');
const { verifiedCombined } = require('../combined-report-snapshots');
const { idle, upload, review } = require('./admission');
const { pinned, settings } = require('./settings');
const fire = '06_full_firehose.csv';
const feed = 'public-job-feed-latest.json';
const csv = 'public-job-feed-latest.csv';
const summary = 'public-job-feed-latest-summary.json';
const top = '03_top_matches_full.csv';
const pk = '/data/jobs/gsheet-package/';
const hash = (name) => file(name).sha256;
const titles = (root) => path.resolve(root, '../job-finder/job-titles.md');
const seed = (c) => c.state + '/initial-readers.json';

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  directory(dir);
}
function copy(source, dest, expected, cloneOnly = false) {
  mkdir(path.dirname(dest));
  const temp = dest + '.' + randomUUID();
  if (cloneOnly) {
    require('./clone-reader').cloneReader(source, temp);
  } else {
    fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  }
  fs.chmodSync(temp, 0o600);
  const fd = fs.openSync(temp, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(hash(temp), expected, 'Changed reader input: ' + source);
  fs.renameSync(temp, dest);
  syncDirectory(path.dirname(dest));
}
// A partial marker must never obscure the last complete selection.
function commitMarker(target, value) {
  assert(!present(target));
  const temp = target + '.' + randomUUID();
  record(temp, value);
  fs.renameSync(temp, target);
  syncDirectory(path.dirname(target));
}
function head(c) {
  const days = require('./workflow').days(c.state);
  const last = days.findLast((d) => d.done || d.recovered);
  if (last?.recovered) return require('./published-recovery').head(c, last.recovered);
  const marker = last ? last.dir + '/done.json' : seed(c);
  const ref = json(marker).readers;
  assert.equal(path.dirname(path.dirname(ref.reference)), last?.dir || c.state);
  const m = pinned(ref);
  assert.equal(m.host, c.root);
  assert([0, 1].includes(m.slot));
  assert.equal(m.view, path.dirname(ref.reference));
  if (last) {
    assert.equal(last.packageId, m.id);
    assert.equal(last.generation, m.generation);
    const accepted = json(last.dir + '/accepted.json');
    assert.deepEqual(
      [accepted.current.journal, accepted.run, accepted.current.upload],
      [m.journal, m.run, m.upload],
    );
  }
  return { m, ref };
}
function smallFiles(view) {
  const entries = require('../fixture-package-inventory').promotionInventory(view, view);
  return Object.fromEntries(
    Object.entries(entries)
      .filter(([n, e]) => n !== 'view.json' && e.type !== 'directory')
      .map(([n, e]) => {
        assert.equal(e.type, 'file');
        return [n, e.sha256];
      }),
  );
}
function cache(c, slot) {
  return c.state + '/reader-cache-' + slot;
}
async function stage(c, dir, current, ref, run, prior, { cloneOnly = false } = {}) {
  const { root } = c;
  idle(root);
  const { id, generation, journal, upload: uploadHash } = current;
  if (prior) assert(prior.id < id && prior.generation !== generation, 'Reader generation did not advance');
  const slot = prior ? 1 - prior.slot : 0;
  const jobs = root + '/data/jobs/',
    packages = root + pk;
  const journalPath = jobs + 'history/jobs-history.duckdb.history-operation.json';
  assert.equal(hash(journalPath), journal);
  const j = json(journalPath);
  assert.deepEqual(
    [j.state, j.id, j.sources.ids.at(-1), j.newHash],
    ['accepted', generation, id, current.database],
  );
  assert.deepEqual([...j.sources.ids].sort(), current.ids);
  const reports = jobs + 'reports/';
  const release = json(reports + 'release-run-summary.json'),
    validation = json(reports + 'refresh-output-validation.json');
  assert.deepEqual(
    [
      release.State,
      release.RunId,
      release.Destination,
      validation.Status,
      validation.PackageRun,
      validation.Failures,
    ],
    ['VALIDATED', run, jobs + 'public', 'PASS', id, []],
  );
  const source = jobs + 'public/',
    consumer = jobs + 'consumers/job-finder/latest.json';
  const payload = json(consumer);
  assert.deepEqual(
    [
      payload.source.inputPath,
      payload.source.titlePolicyPath,
      payload.source.feedGeneratedAt,
      payload.summary.scannedRows,
    ],
    [source + feed, titles(root), release.FeedGeneratedAt, release.RowCount],
  );
  assert.equal(release.FeedGeneratedAt, json(source + summary).GeneratedAt);
  const latest = packages + 'latest/';
  assert.equal(await packageIdentity(latest, { packageRoot: packages }), id);
  assert.equal(fs.readlinkSync(latest + fire), source + csv);
  assert.equal(hash(latest + upload), uploadHash);
  assert.equal(hash(packages + id + '/' + upload), uploadHash);
  assert.equal(hash(latest + top), j.sources.files[id + '/' + top]);
  assert.equal(
    hash(latest + 'PROJECT_STATUS_DASHBOARD.md'),
    hash(packages + id + '/PROJECT_STATUS_DASHBOARD.md'),
  );
  assert.equal(hash(packages + id + '/' + review), ref.reviewSha256);
  const releases = [];
  for (const name of current.ids) {
    assert.match(name, /^\d{8}-\d{4}$/);
    const d = packages + name;
    for (const n of ['README_GSHEET_PACKAGE.md', '00_start_here.csv']) {
      assert.equal(hash(d + '/' + n), j.sources.files[name + '/' + n]);
    }
    releases.push({ root, id: name, recordedUTC: (await readPackageTimestamp(d)).toISOString() });
  }
  const { previous, baseline } = verifiedCombined(releases);
  const view = fs.mkdtempSync(dir + '/view-');
  const save = (from, to, expected = hash(from)) => copy(from, view + to, expected);
  // Freeze only the three dated inputs the report consumes. The journal is
  // the authority for eligibility, including the exclusion of disposed rows.
  const selected = new Set([id, path.basename(previous), path.basename(baseline)]);
  for (const name of selected)
    for (const n of [upload, top]) {
      const part = name + '/' + n;
      save(packages + part, pk + part, j.sources.files[part]);
    }
  for (const n of fs.readdirSync(latest)) {
    if (n === fire || n === '.DS_Store') continue;
    const expected = [
      'README_GSHEET_PACKAGE.md',
      'gsheet-package-manifest.csv',
      'gsheet-package-manifest.json',
    ].includes(n)
      ? hash(latest + n)
      : hash(packages + id + '/' + n);
    save(latest + n, pk + 'latest/' + n, expected);
  }
  save(packages + id + '/' + review, pk + id + '/' + review, ref.reviewSha256);
  save(titles(root), '/data/config/job-titles.md', payload.source.titlePolicySha256);
  save(consumer, '/data/jobs/consumers/job-finder/latest.json');
  save(source + summary, '/data/jobs/public/' + summary, release.Outputs[summary]);
  for (const n of [
    '/data/config/package-user-reviews.json',
    '/data/config/curated-submissions.json',
    '/data/jobs/reports/curated-submissions-health.json',
  ]) {
    if (present(root + n)) save(root + n, n);
  }
  // Only the inactive cache slot is writable. Cache neither history nor batches.
  for (const n of [feed, csv]) copy(source + n, cache(c, slot) + '/' + n, release.Outputs[n], cloneOnly);
  assert.equal(await packageIdentity(view + pk + 'latest', { packageRoot: packages }), id);
  const m = {
    host: root,
    id,
    generation,
    journal,
    run,
    slot,
    view,
    upload: uploadHash,
    fire: release.Outputs[csv],
    feed: release.Outputs[feed],
    dates: releases.map(({ id, recordedUTC }) => ({ id, recordedUTC })),
    files: smallFiles(view),
  };
  assert.equal(m.files[pk.slice(1) + 'latest/' + upload], uploadHash);
  assert.equal(m.files[pk.slice(1) + 'latest/' + top], j.sources.files[id + '/' + top]);
  assert.equal(hash(journalPath), journal);
  idle(root);
  const reference = view + '/view.json';
  const { sha256 } = record(reference, m);
  syncDirectory(dir);
  return { reference, sha256 };
}
async function initialize(c, base, prior, ref) {
  assert.equal(base.id, prior.receipt.packageId);
  assert.deepEqual(ref, prior.previous);
  if (present(seed(c))) {
    const { m } = head(c);
    assert.deepEqual([m.id, m.generation, m.journal], [base.id, base.generation, base.journal]);
    return;
  }
  assert.equal(require('./workflow').days(c.state).length, 0);
  const evidence = require('./evidence').edition(c.root, base);
  assert(evidence.report, 'Reconcile backup and source lineage before reader initialization');
  const refresh = json(c.root + '/data/jobs/reports/refresh-run.json');
  assert.equal(refresh.RunId, evidence.source);
  assert.equal(refresh.ExitCode, 0);
  assert(['COMPLETE', 'FEED_COMPLETE'].includes(refresh.Status));
  const run = evidence.source;
  const readers = await stage(c, c.state, base, ref, run);
  commitMarker(seed(c), { receipt: prior.receiptSha256, readers });
}
async function select(host, scope) {
  const c = settings(host);
  const { m, ref } = head(c);
  const root = m.view;
  const large = cache(c, m.slot);
  const check = async () => {
    assert.deepEqual(head(c).ref, ref, 'Reader generation changed. Retry.');
    assert.deepEqual(smallFiles(root), m.files, 'Reader input changed');
    if (scope === 'job-finder') assert.equal(hash(large + '/' + feed), m.feed);
    if (scope === 'folder') assert.equal(hash(large + '/' + csv), m.fire);
  };
  await check();
  const exportsDir = c.state + '/exports';
  mkdir(exportsDir);
  assert.equal(m.dates.at(-1).id, m.id);
  const releases = m.dates.map((d) => ({ ...d, root }));
  const current = {
    id: m.id,
    op: m.generation,
    root,
    upload: m.upload,
    fire: m.fire,
    recordedUTC: releases.at(-1).recordedUTC,
  };
  return {
    host,
    check,
    current,
    releases,
    daily: true,
    exportsDir,
    feedFile: large + '/' + feed,
    fireFile: large + '/' + csv,
    titles: titles(host),
  };
}
// Opening the folder must not expose a rolling symlink to the next firehose.
async function folder(s) {
  const source = s.current.root + pk + 'latest/';
  const target = s.exportsDir + '/package-' + s.current.op;
  if (!present(target)) {
    const work = fs.mkdtempSync(s.exportsDir + '/.open-');
    for (const n of fs.readdirSync(source)) copy(source + n, work + '/' + n, hash(source + n));
    copy(s.fireFile, work + '/' + fire, s.current.fire);
    await s.check();
    fs.renameSync(work, target);
    syncDirectory(s.exportsDir);
  }
  directory(target);
  assert.deepEqual(
    fs
      .readdirSync(target)
      .filter((n) => n !== '.DS_Store')
      .sort(),
    [...fs.readdirSync(source), fire].sort(),
  );
  for (const n of fs.readdirSync(source)) assert.equal(hash(target + '/' + n), hash(source + n));
  assert.equal(hash(target + '/' + fire), s.current.fire);
  await s.check();
  return target;
}
module.exports = { select, folder, head, stage, initialize, commitMarker, titles };
