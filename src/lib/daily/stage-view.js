'use strict';
// Staging stops before the completion marker. The existing selected view remains authoritative.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { directory, file, json, present } = require('../fixture-trend-contract');
const { settings, pinned, profile } = require('./settings');
const admission = require('./admission');
const readers = require('./readers');
const website = require('./website');

function checkProducer(c, ref) {
  const target = fs.realpathSync(ref.handoff);
  const { producer } = pinned({ reference: target + '/handoff.json', sha256: ref.manifestSha256 });
  assert.equal(producer.gitHead, c.feedRevision);
  const entries = Object.entries(producer.selectedFileHashes);
  assert(entries.length > 0);
  return entries.map(([name, expected]) => {
    const input = c.root + '/' + name;
    assert.equal(fs.realpathSync(input), input);
    assert.equal(file(input).sha256, expected, 'Producer input changed: ' + name);
    return [input, expected];
  });
}

function checkView(c, dir, view, current, run, prior) {
  const m = pinned(view);
  assert.equal(path.dirname(m.view), dir);
  assert.equal(view.reference, m.view + '/view.json');
  assert.deepEqual([m.host, m.id, m.generation, m.journal, m.upload, m.run, m.slot],
    [c.root, current.id, current.generation, current.journal, current.upload, run, 1 - prior.slot]);
  const entries = require('../fixture-package-inventory').promotionInventory(m.view, m.view);
  const small = {};
  for (const [key, item] of Object.entries(entries)) {
    if (key === 'view.json' || item.type === 'directory') continue;
    assert.equal(item.type, 'file');
    small[key] = item.sha256;
  }
  assert.deepEqual(small, m.files, 'Reader input changed');
  const cache = c.state + '/reader-cache-' + m.slot;
  directory(cache);
  for (const [ext, expected] of [['json', m.feed], ['csv', m.fire]]) {
    assert.equal(file(cache + '/public-job-feed-latest.' + ext).sha256, expected, 'Cache changed: ' + ext);
  }
}

async function checkPreviews(c, dir, work, ref, current, previews) {
  const { inspectAssets } = await import(c.site + '/scripts/publication/integrity.mjs');
  const { loadPublication, normalize } = await import(c.site + '/dist/data.mjs');
  const { csvBytes } = require('./edition-paths').checkedDelivery(dir, ref.deliveryPin, current.id, ref.manifestSha256);
  const { headers, rows } = require('../csv').parseCsvRecords(csvBytes.toString('utf8'));
  const values = [headers, ...rows.map(row => headers.map(name => row[name]))];
  const jobs = normalize(values, { sheetEncoded: true });
  assert.equal(jobs.length, current.count);
  directory(work);
  const [receipt, second] = previews.receipts;
  assert.deepEqual(receipt, second);
  assert.equal(file(c.site + '/wrangler.toml').sha256, receipt.config);
  for (const label of ['a', 'b']) {
    const output = work + '/preview-' + label;
    const inspected = await inspectAssets(output, receipt.hashes);
    assert.equal(inspected.packageId, current.id);
    assert.equal(inspected.listingCount, current.count);
    const bundle = pinned({ reference: output + '/publication.json', sha256: receipt.hashes['publication.json'] });
    const loaded = await loadPublication(async name => {
      assert.equal(name, './publication.json');
      return { ok: true, json: async () => bundle };
    });
    assert.equal(loaded.manifest.sourceCsvSha256, current.upload);
    assert.deepEqual(JSON.parse(bundle.jobs).values, values);
    assert.deepEqual(loaded.jobs, jobs);
  }
}

function immutable(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) immutable(item);
    Object.freeze(value);
  }
  return value;
}

async function prepare(input, observe) {
  const { root, dir, deliveryPin } = structuredClone(input);
  const c = settings(root);
  directory(dir);
  assert.equal(path.dirname(dir), c.state);
  assert.match(path.basename(dir), /^\d{4}-\d\d-\d\d$/);
  assert(!present(dir + '/done.json'));
  const priorView = readers.head(c);
  const pin = reference => ({ reference, sha256: file(reference).sha256 });
  const acceptedFile = pin(dir + '/accepted.json');
  const backupFile = pin(dir + '/backup.json');
  const approvals = readers.watchInputs();
  approvals.watch(dir + '/policy.json');
  if (c.policy) require('./settings').policyFor(c, approvals.watch);
  const pins = readers.pinInputs(root, [acceptedFile.reference, backupFile.reference, dir + '/request.json'], approvals);
  const accepted = pinned(acceptedFile);
  const { current, run, auditPin, audit } = accepted;
  assert(deliveryPin, 'Original delivery pin required');
  assert(auditPin && audit, 'Dated audit required');
  assert.deepEqual(require('./edition-paths').datedAudit(root, current, auditPin).audit, audit);
  const requestFile = pin(dir + '/request.json');
  const request = pinned(requestFile);
  const verifyLaunch = readers.pinLaunch(dir, requestFile.sha256);
  async function external() {
    const observed = await observe(c, current, run);
    const { revision, siteRevision, archive } = observed;
    assert.deepEqual([revision, siteRevision], [c.feedRevision, c.siteRevision], 'Revision changed');
    assert.deepEqual([revision, siteRevision], [request.revision, request.siteRevision]);
    assert(archive && archive.generation === current.generation, 'Verified backup required');
    assert.deepEqual(archive, pinned(backupFile), 'Backup evidence changed');
    return observed;
  }
  assert.equal(request.day, path.basename(dir));
  for (const key of ['id', 'generation', 'journal', 'upload']) assert.equal(priorView.m[key], request.base[key]);
  async function sources(observed) {
    admission.idle(root);
    assert.deepEqual(file(profile(root)), request.profileId);
    pinned(c.baseline);
    assert.equal(observed.prior.receiptSha256, request.previousReceipt);
    assert.deepEqual(json(dir + '/request.json'), request);
    assert.deepEqual(json(dir + '/accepted.json'), accepted);
    assert.deepEqual(await require('./acceptance-comparison').discoverAccepted(root, request.base), current);
    const source = await website.reference(root, current, dir + '/delivery', deliveryPin, auditPin);
    const producerFiles = checkProducer(c, source);
    assert(!present(dir + '/done.json'));
    assert.deepEqual(readers.head(c), priorView, 'Selection changed');
    admission.idle(root);
    return { ref: source, producerFiles };
  }
  const original = await external();
  const { prior } = original;
  const { ref, producerFiles } = await sources(original);
  const work = fs.mkdtempSync(dir + '/preview-');
  const previews = await website.build(work, ref, prior, c.site);
  const view = await readers.stage(c, dir, current, ref, run, priorView.m, { pins });
  async function verify() {
    const observed = await external();
    assert.deepEqual(observed, original, 'External evidence changed');
    assert.deepEqual(await sources(observed), { ref, producerFiles });
    await checkPreviews(c, dir, work, ref, current, previews);
    checkView(c, dir, view, current, run, priorView.m);
    verifyLaunch(requestFile.sha256);
    pins.check();
    assert.deepEqual(readers.head(c), priorView, 'Selection changed');
    admission.idle(root);
  }
  await verify();
  return immutable({
    work, website: previews, readers: view, verify, verifyLaunch, pins, producerFiles,
    acceptedHash: acceptedFile.sha256, backupHash: backupFile.sha256,
  });
}

// Rehearsal is confined to disposable Feed and state trees under the same temporary parent.
async function rehearse(input, observe) {
  const c = settings(input.root);
  const parent = path.dirname(c.root);
  directory(parent);
  assert.equal(path.dirname(parent), fs.realpathSync(require('node:os').tmpdir()));
  assert.equal(path.dirname(c.state), parent);
  return prepare(input, observe);
}

// Candidate for the ordinary daily workflow only. The launcher owns serialization.
// There is no new launcher action and no simulated fallback on this path.
async function stageInactive(input, fd) {
  const { root, dir } = input;
  function schedule() {
    const lock = fs.lstatSync(root + '/.gdj-daily.lock');
    const held = fs.fstatSync(fd);
    assert(lock.isFile() && lock.nlink === 1 && held.dev === lock.dev && held.ino === lock.ino,
      'Use launchers/daily.py');
  }
  schedule();
  const { version } = require('./workflow');
  return prepare(input, async (c, current, run) => {
    schedule();
    admission.idle(root);
    const request = dir + '/request.json';
    const admitted = await admission.accepted(c, json(request), file(request).sha256);
    assert.deepEqual(admitted, json(dir + '/accepted.json'));
    assert.deepEqual(admitted.current, current);
    assert.equal(admitted.run, run);
    const archive = await admission.backup(root, current, run);
    const prior = await website.baseline(c, dir);
    schedule();
    return { revision: version(root), siteRevision: version(c.site), archive, prior };
  });
}

module.exports = { stageInactive, rehearse };
