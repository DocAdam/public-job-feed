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
const { idle, upload, review, pinRelease } = require('./admission');
const { pinned, profile, settings } = require('./settings');
const fire = '06_full_firehose.csv';
const feed = 'public-job-feed-latest.json';
const csv = 'public-job-feed-latest.csv';
const summary = 'public-job-feed-latest-summary.json';
const top = '03_top_matches_full.csv';
const optionalInputs = [
  '/data/config/package-user-reviews.json',
  '/data/config/curated-submissions.json',
  '/data/jobs/reports/curated-submissions-health.json',
];
const pk = '/data/jobs/gsheet-package/';
const hash = (name) => file(name).sha256;
const titles = (root) => path.resolve(root, '../job-finder/job-titles.md');
const journalFile = (root) => root + '/data/jobs/history/jobs-history.duckdb.history-operation.json';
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
// A second file can change while hashing the first. Compare both identities
// across the whole check, including files whose digest we already verified.
function stamp(name) {
  const { dev, ino, size, mtimeNs, ctimeNs } = fs.lstatSync(name, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs];
}
// A daily launch must still be the record checked for this request. Keep
// its file identity local to the selection attempt, never in a reader receipt.
function pinLaunch(dir, request, written) {
  const reference = dir + '/launch.json';
  const identity = stamp(reference);
  const expected = written ?? file(reference);
  assert.equal(pinned({ reference, sha256: expected.sha256 }).request, request, 'Wrong launch request');
  return function verifyLaunch(markerRequest) {
    assert.equal(markerRequest, request, 'Wrong launch request');
    assert.deepEqual(file(reference), expected, 'Launch record changed');
    assert.deepEqual(stamp(reference), identity, 'Launch record changed');
  };
}
// Keep the first observation, including absence. These identities are local
// to one selection attempt and are never written into a historical receipt.
function watchInputs(required = []) {
  const before = new Map(required.map(name => [name, stamp(name)]));
  const observe = name => present(name) ? stamp(name) : null;
  return {
    watch(name) {
      if (!before.has(name)) before.set(name, observe(name));
    },
    check() {
      for (const [name, identity] of before)
        assert.deepEqual(observe(name), identity, 'Reader sources changed before selection: ' + name);
    },
  };
}

// Hold the same source files across admission, staging and the last cache check.
// These observations belong to this write only. Never serialize them in a receipt.
function pinInputs(root, additional = [], approvals) {
  const jobs = root + '/data/jobs/';
  const consumer = jobs + 'consumers/job-finder/latest.json';
  const link = root + pk + 'latest/' + fire;
  const target = jobs + 'public/' + csv;
  // The cache copies must match the release digests. Keep the sources stable
  // across those copies without hashing both large files a second time.
  const sources = [
    consumer,
    journalFile(root),
    link,
    target,
    jobs + 'public/' + feed,
    jobs + 'reports/release-run-summary.json',
    ...additional,
  ];
  const { watch, check } = watchInputs(sources);
  watch(titles(root));
  for (const name of optionalInputs) watch(root + name);
  for (const part of [
    'public/' + summary,
    'history/jobs-history.duckdb',
    'history/validation.json',
    'history/daily-backup-state.json',
    'reports/daily-history-backup.json',
    'reports/history-backup-only.json',
    'reports/refresh-output-validation.json',
    'reports/refresh-run.json',
  ]) watch(jobs + part);
  const verify = approvals && pinRelease(root, approvals.watch);
  return {
    verifyRelease(accepted, request) {
      approvals.check();
      verify(accepted, request);
    },
    consumerHash: hash(consumer),
    watch,
    check() {
      assert.equal(fs.readlinkSync(link), target, 'Reader firehose link changed');
      check();
      approvals?.check();
    },
  };
}
// Keep the small inputs and their directories under observation while the large
// files are hashed. A change can affect a file already checked or add a new one.
function viewIdentities(m, watched) {
  watched.add(m.view);
  for (const relative of Object.keys(m.files)) {
    let name = path.resolve(m.view, relative);
    assert(name.startsWith(m.view + '/'), 'Invalid reader path');
    while (!watched.has(name)) {
      watched.add(name);
      name = path.dirname(name);
    }
  }
  // An empty directory has no entry in m.files, but can still gain a file.
  for (const entry of fs.readdirSync(m.view, { recursive: true, withFileTypes: true }))
    if (entry.isDirectory()) watched.add(path.join(entry.parentPath, entry.name));
  return () => Array.from(watched, stamp);
}
async function commitMarker(c, target, value, acceptedHash, pins, proofs) {
  assert(!present(target));
  const dir = path.dirname(target);
  const temp = target + '.' + randomUUID();
  const marker = record(temp, value);
  const m = checkedView(c, dir, value.readers);
  const large = cache(c, m.slot);
  directory(large);
  const inputs = [
    [journalFile(c.root), m.journal],
    [large + '/' + feed, m.feed],
    [large + '/' + csv, m.fire],
  ];
  const selecting = target !== seed(c);
  if (selecting) {
    assert.equal(target, dir + '/done.json');
    assert.equal(path.dirname(dir), c.state);
    // The acceptance pin is for this write only. Preserve the historical marker format.
    inputs.push(
      [dir + '/request.json', value.request],
      [dir + '/candidate.json', value.candidate],
      [dir + '/accepted.json', acceptedHash],
      [dir + '/backup.json', proofs.backupHash],
      ...proofs.producerFiles,
    );
  }
  const watched = new Set([temp, value.readers.reference, ...inputs.map(([name]) => name)]);
  if (selecting) {
    watched.add(profile(c.root));
    // Hash the launch before the final identity checks. Keep it under
    // observation while those checks cover the request and other sources.
    pins.watch(dir + '/launch.json');
    assert(proofs.files, 'Missing delivery pin for reader selection');
    for (const name of proofs.files) watched.add(name);
  }
  const identities = viewIdentities(m, watched);
  const before = identities();
  for (const [name, expected] of inputs) assert.equal(hash(name), expected, 'Changed before selection: ' + name);
  if (selecting) proofs.verifyCandidate();
  assert.deepEqual(smallFiles(m.view), m.files, 'Reader input changed');
  assert.equal(hash(value.readers.reference), value.readers.sha256);
  assert.deepEqual(file(temp), marker);
  // Staging and the cache hashes can take minutes. Recheck the approved
  // context here, while the inputs above are still covered by their stamps.
  if (selecting || 'baseline' in c)
    assert.equal(typeof proofs?.verifyContext, 'function', 'Missing reader context');
  if (proofs) await proofs.verifyContext();
  if (selecting) {
    proofs.verifyLaunch(value.request);
    pins.verifyRelease(pinned({ reference: dir + '/accepted.json', sha256: acceptedHash }), value.request);
  } else {
    // A receipt or a configured reader requires the setup proof. Check
    // ownership before idle() so a writer starting during that scan stops us.
    if ('receipt' in value || 'baseline' in c) pins.verifyOwner();
    exportDirectory(c);
    assert.equal(require('./workflow').days(c.state).length, 0, 'Pending request before first selection');
  }
  idle(c.root);
  assert(!present(target));
  assert.deepEqual(identities(), before, 'Reader inputs changed during verification');
  pins.check();
  fs.renameSync(temp, target);
  syncDirectory(dir);
}
function checkedView(c, dir, ref) {
  assert.equal(path.dirname(path.dirname(ref.reference)), dir);
  const m = pinned(ref);
  assert.equal(m.host, c.root);
  assert([0, 1].includes(m.slot));
  assert.equal(m.view, path.dirname(ref.reference));
  return m;
}
function head(c) {
  const days = require('./workflow').days(c.state);
  const last = days.findLast((d) => d.done || d.recovered);
  if (last?.recovered) return require('./published-recovery').head(c, last.recovered);
  const marker = last ? last.dir + '/done.json' : seed(c);
  const ref = json(marker).readers;
  const m = checkedView(c, last?.dir || c.state, ref);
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
async function stage(c, dir, current, ref, run, prior, { pins, cloneOnly = false }) {
  const { root } = c;
  idle(root);
  const { id, generation, journal, upload: uploadHash } = current;
  if (prior) assert(prior.id < id && prior.generation !== generation, 'Reader generation did not advance');
  const slot = prior ? 1 - prior.slot : 0;
  const jobs = root + '/data/jobs/',
    packages = root + pk;
  const journalPath = journalFile(root);
  assert.equal(hash(journalPath), journal);
  const j = json(journalPath);
  assert.deepEqual(
    [j.state, j.id, j.sources.ids.at(-1), j.newHash],
    ['accepted', generation, id, current.database],
  );
  assert.deepEqual([...j.sources.ids].sort(), current.ids);
  // Keep the accepted package and alias stable through the final asynchronous
  // checks. A directory stamp alone does not detect edits to a child file.
  assert.match(id, /^\d{8}-\d{4}$/);
  pins.watch(path.resolve(packages));
  for (const dir of [packages + id, packages + 'latest']) {
    directory(dir);
    pins.watch(dir);
    for (const entry of fs.readdirSync(dir)) pins.watch(dir + '/' + entry);
  }
  const reports = jobs + 'reports/';
  assert.match(run, require('../release-evidence').uuid);
  pins.watch(reports + 'refresh-runs/' + run + '.json');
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
  const { consumerHash } = pins;
  const payload = pinned({ reference: consumer, sha256: consumerHash });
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
    pins.watch(d);
    for (const n of ['README_GSHEET_PACKAGE.md', '00_start_here.csv']) {
      pins.watch(d + '/' + n);
      assert.equal(hash(d + '/' + n), j.sources.files[name + '/' + n]);
    }
    releases.push({ root, id: name, recordedUTC: (await readPackageTimestamp(d)).toISOString() });
  }
  const { previous, baseline } = verifiedCombined(releases);
  const view = fs.mkdtempSync(dir + '/view-');
  // A staged file must still match the input checked at copy time.
  const expectedFiles = {};
  const save = (from, to, expected = hash(from)) => {
    copy(from, view + to, expected);
    expectedFiles[to.slice(1)] = expected;
  };
  // Freeze only the three dated inputs the report consumes. The journal is
  // the authority for eligibility, including the exclusion of disposed rows.
  const selected = new Set([id, path.basename(previous), path.basename(baseline)]);
  for (const name of selected)
    for (const n of [upload, top]) {
      const part = name + '/' + n;
      pins.watch(packages + part);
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
  save(consumer, '/data/jobs/consumers/job-finder/latest.json', consumerHash);
  save(source + summary, '/data/jobs/public/' + summary, release.Outputs[summary]);
  for (const n of optionalInputs) if (present(root + n)) save(root + n, n);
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
  assert.deepEqual(m.files, expectedFiles, 'Reader input changed during staging');
  assert.equal(m.files[pk.slice(1) + 'latest/' + upload], uploadHash);
  assert.equal(m.files[pk.slice(1) + 'latest/' + top], j.sources.files[id + '/' + top]);
  assert.equal(hash(journalPath), journal);
  idle(root);
  const reference = view + '/view.json';
  const { sha256 } = record(reference, m);
  syncDirectory(dir);
  return { reference, sha256 };
}
// At first setup the observed consumer hash proves only that the copy is
// stable. Reproduce the export from the staged edition before selecting it.
async function verifyInitialConsumer(c, readers) {
  const m = checkedView(c, c.state, readers);
  const consumer = 'data/jobs/consumers/job-finder/latest.json';
  const retained = pinned({ reference: m.view + '/' + consumer, sha256: m.files[consumer] });
  assert(typeof retained.generatedAt === 'string' && Number.isFinite(Date.parse(retained.generatedAt)),
    'Invalid consumer generation time');
  const source = '/data/jobs/public/' + feed;
  const feedSummary = await require('../files').readCanonicalFeedSummary(m.view + source);
  await require('../job-finder-consumer').buildJobFinderConsumer({
    inputPath: c.root + source,
    titlesPath: titles(c.root),
    feedSummary,
    feedFile: cache(c, m.slot) + '/' + feed,
    expectedFeedHash: m.feed,
    titleFile: m.view + '/data/config/job-titles.md',
    retained,
  });
}
function initialInputs(root, base) {
  const { uuid } = require('../release-evidence');
  const report = root + '/data/jobs/reports/refresh-run.json';
  const reportHash = hash(report);
  const refresh = pinned({ reference: report, sha256: reportHash });
  // Legacy COMPLETE runs predate ownership receipts. A modern run must never
  // fall back to legacy replay when its receipt is missing or inconsistent.
  const legacy = refresh.Status === 'COMPLETE' && !('OwnershipRelease' in refresh);
  assert.match(refresh.RunId, uuid);
  const dated = root + '/data/jobs/reports/refresh-runs/' + refresh.RunId + '.json';
  const additional = [profile(root), report, dated];
  if (!legacy) {
    const op = refresh.OwnershipRelease?.OperationId;
    assert.match(op, uuid, 'Missing producer operation');
    const ledger = root + '/operation-' + op;
    directory(ledger);
    additional.push(ledger, ledger + '/released.json', ledger + '/release-intent.json');
    const selection = ledger + '/selection-ready.json';
    if (present(selection)) additional.push(selection);
    else {
      assert(!('selection' in json(ledger + '/release-intent.json')), 'Missing selection-ready.json');
      additional.push(ledger + '/refresh-complete.json');
      for (const name of fs.readdirSync(ledger).filter(n => n.startsWith('job-finder-'))) {
        const worker = ledger + '/' + name;
        directory(worker);
        additional.push(worker, ...fs.readdirSync(worker).map(n => worker + '/' + n));
      }
    }
  }
  const pins = pinInputs(root, additional);
  assert.equal(hash(report), reportHash);
  assert.equal(hash(dated), reportHash, 'Refresh reports disagree');
  const producer = require('./evidence');
  const evidence = producer.edition(root, base);
  assert(evidence.report, 'Reconcile backup and source lineage before reader initialization');
  assert.equal(refresh.RunId, evidence.source);
  assert.equal(refresh.ExitCode, 0);
  assert(['COMPLETE', 'FEED_COMPLETE'].includes(refresh.Status));
  const run = evidence.source;
  producer.verifyInitialCorrection(root, base, evidence, pins.watch);
  // A competing claim may appear while the view is copied. Recheck ownership
  // after the final wait for both modern releases and legacy reports.
  const verifyOwner = legacy
    ? () => producer.verifyLegacyRefresh(root, base, refresh)
    : producer.verifyInitialRelease(root, base, run, refresh, pins.watch);
  if (legacy) verifyOwner();
  return { run, pins: { ...pins, verifyOwner } };
}
function exportDirectory(c) {
  const dir = c.state + '/exports';
  if (present(dir)) directory(dir);
  else fs.accessSync(c.state, fs.constants.W_OK | fs.constants.X_OK);
  return dir;
}
async function initialize(c, base, prior, ref, proofs) {
  assert.equal(base.id, prior.receipt.packageId);
  assert.deepEqual(ref, prior.previous);
  exportDirectory(c);
  const { marker } = require('./read-edition');
  const previous = present(seed(c)) ? marker(c) : null;
  let selected, pins;
  if (previous) {
    selected = head(c);
    assert.deepEqual(selected.ref, previous.ref, 'Reader generation changed. Retry.');
  } else {
    assert.equal(require('./workflow').days(c.state).length, 0);
    const inputs = initialInputs(c.root, base);
    pins = inputs.pins;
    assert.deepEqual(settings(c.root), c, 'Reader profile changed');
    const readers = await stage(c, c.state, base, ref, inputs.run, undefined, { pins });
    await verifyInitialConsumer(c, readers);
    selected = { m: checkedView(c, c.state, readers), ref: readers };
  }
  const { m } = selected;
  assert.deepEqual([m.id, m.generation, m.journal], [base.id, base.generation, base.journal]);
  const large = cache(c, m.slot);
  directory(large);
  const identities = viewIdentities(m, new Set([
    selected.ref.reference, large, large + '/' + feed, large + '/' + csv,
  ]));
  const before = identities();
  if (pins) {
    // The first commit already hashes both caches. Keep the same files through the rename.
    const value = { receipt: prior.receiptSha256, readers: selected.ref };
    await commitMarker(c, seed(c), value, undefined, pins, proofs);
  } else {
    checkView(c, selected, 'edition');
    if (proofs) await proofs.verifyContext();
  }
  idle(c.root);
  assert.deepEqual(settings(c.root), c, 'Reader profile changed');
  exportDirectory(c);
  const last = require('./workflow').days(c.state).at(-1);
  assert(!last || last.done, 'Recover the pending refresh first');
  const confirmed = marker(c);
  if (previous) assert.deepEqual(confirmed, previous, 'Reader marker changed');
  assert.deepEqual(confirmed.ref, selected.ref, 'Reader generation changed. Retry.');
  assert.deepEqual(head(c).ref, selected.ref, 'Reader generation changed. Retry.');
  assert.deepEqual(identities(), before, 'Reader inputs changed during verification');
}
function checkView(c, { m, ref }, scope) {
  const large = cache(c, m.slot);
  assert.deepEqual(head(c).ref, ref, 'Reader generation changed. Retry.');
  assert.equal(m.dates.at(-1).id, m.id);
  assert.deepEqual(smallFiles(m.view), m.files, 'Reader input changed');
  if (scope === 'job-finder' || scope === 'edition')
    assert.equal(hash(large + '/' + feed), m.feed, 'Reader cache changed: JSON');
  if (scope === 'folder' || scope === 'edition')
    assert.equal(hash(large + '/' + csv), m.fire, 'Reader cache changed: CSV');
}
async function select(host, scope) {
  const c = settings(host);
  const selected = head(c);
  const { m } = selected;
  const root = m.view;
  const large = cache(c, m.slot);
  const check = async () => checkView(c, selected, scope);
  await check();
  const exportsDir = exportDirectory(c);
  mkdir(exportsDir);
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
async function folder(host) {
  let work;
  function discard() {
    if (work) fs.rmSync(work, { recursive: true });
    work = undefined;
  }
  try {
    const { target, exportsDir } = await require('./read-edition').readEdition(host, s => {
      discard();
      const source = s.current.root + pk + 'latest/';
      const target = s.exportsDir + '/package-' + s.current.op;
      if (!present(target)) {
        work = fs.mkdtempSync(s.exportsDir + '/.open-');
        for (const n of fs.readdirSync(source)) copy(source + n, work + '/' + n, hash(source + n));
        copy(s.fireFile, work + '/' + fire, s.current.fire);
      }
      checkFolder(work || target, source, s.current.fire);
      return { target, exportsDir: s.exportsDir };
    });
    if (work) {
      fs.renameSync(work, target);
      work = undefined;
      syncDirectory(exportsDir);
    }
    return target;
  } finally {
    discard();
  }
}

function checkFolder(target, source, expected) {
  directory(target);
  assert.deepEqual(
    fs
      .readdirSync(target)
      .filter((n) => n !== '.DS_Store')
      .sort(),
    [...fs.readdirSync(source), fire].sort(),
  );
  for (const n of fs.readdirSync(source)) assert.equal(hash(target + '/' + n), hash(source + n));
  assert.equal(hash(target + '/' + fire), expected);
}
module.exports = { select, folder, head, watchInputs, pinInputs, pinLaunch, stage, initialize, commitMarker, titles };
