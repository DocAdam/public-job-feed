'use strict';
// The URL audit belongs to the dated package. Only the daily delivery may
// traverse a link, and only its original, direct sibling target is admissible.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { file, directory, record, sha } = require('../fixture-trend-contract');
const { pinned } = require('./settings');
const upload = '01_good_documentation_jobs.csv';
const review = '01_good_documentation_jobs-url-review.csv';
const summary = '01_good_documentation_jobs-url-check-summary.json';

function datedAudit(root, current, expected) {
  assert.match(current.id, /^\d{8}-\d{4}$/);
  const dir = root + '/data/jobs/gsheet-package/' + current.id;
  directory(dir);
  const reference = dir + '/' + summary;
  const pin = { reference, ...file(reference) };
  if (expected) assert.deepEqual(pin, expected, 'Dated audit changed');
  const value = pinned(pin);
  assert.equal(value.InputPath, dir + '/' + upload);
  assert.equal(value.ReviewCsv, dir + '/' + review);
  assert.equal(value.KeptRows, current.count);
  assert.equal(file(value.InputPath).sha256, current.upload);
  const topCsv = dir + '/03_top_matches_full.csv';
  const reviewSha256 = file(value.ReviewCsv).sha256;
  const audit = value.DailyPolicy;
  // Earlier published seeds can predate daily policy. Admission requires it.
  if (audit) {
    assert.equal(audit.output, current.count);
    assert.equal(audit.reviewSha256, reviewSha256);
    assert.equal(audit.topSha256, file(topCsv).sha256);
  }
  return { pin, audit, topCsv, reviewCsv: value.ReviewCsv, reviewSha256 };
}

function identity(name, isLink) {
  const s = fs.lstatSync(name, { bigint: true });
  assert(isLink ? s.isSymbolicLink() && s.nlink === 1n : s.isDirectory());
  assert.equal(s.uid, BigInt(process.getuid()));
  if (!isLink) assert.equal(s.mode & 0o077n, 0n, 'Unprotected delivery directory');
  return [s.dev, s.ino, s.birthtimeNs, s.ctimeNs].map(String);
}
function location(handoff, target) {
  const dir = path.dirname(handoff);
  assert.equal(handoff, dir + '/delivery');
  directory(dir);
  const linkId = identity(handoff, true);
  const leaf = fs.readlinkSync(handoff);
  assert.match(leaf, /^\.publication-handoff-[a-zA-Z0-9]+$/);
  assert.equal(dir + '/' + leaf, target, 'Delivery target changed');
  const targetId = identity(target, false);
  assert.equal(fs.realpathSync(handoff), target);
  return { handoff, target, linkId, targetId };
}

// Call only from capture's successful publication callback. Never create a
// replacement pin by observing an existing link during recovery.
function recordDelivery(dir, target, manifestSha256, current, auditPin) {
  const handoff = dir + '/delivery';
  assert.match(manifestSha256, /^[a-f0-9]{64}$/);
  const where = location(handoff, target);
  const m = pinned({ reference: target + '/handoff.json', sha256: manifestSha256 });
  assert.equal(m.packageId, current.id);
  assert.equal(m.artifacts['private/url-check-summary.json'].sha256, auditPin.sha256);
  assert.equal(m.artifacts['consumer/' + upload].sha256, current.upload);
  assert.deepEqual(location(handoff, target), where);
  record(dir + '/delivery-pin.json', {
    ...where,
    manifestSha256,
    packageId: current.id,
    auditPin,
    csv: current.upload,
  });
}
function deliveryPin(dir, expected) {
  const reference = dir + '/delivery-pin.json';
  const st = fs.lstatSync(reference);
  assert(
    st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077),
    'Unsafe delivery receipt',
  );
  const ref = { reference, sha256: file(reference).sha256 };
  if (expected) assert.deepEqual(ref, expected, 'Delivery receipt changed');
  return ref;
}

// A recorded decline closes a delivery. On a later mount, compare the three
// recorded device numbers together and the three current numbers together.
// The accepted audit is independently bound by the owner's decline. Active
// deliveries, recovery and new selections never supply this context.
function historicalLocation(dir, ref, saved, observed, where, closed) {
  const recorded = saved.auditPin.device;
  if (!closed || recorded === observed.device) return { auditPin: observed, where };
  assert.deepEqual(closed.deliveryPin, ref);
  assert.equal(closed.accepted.reference, dir + '/accepted.json');
  const accepted = pinned(closed.accepted);
  assert.deepEqual(accepted.auditPin, saved.auditPin);
  assert.equal(accepted.current.id, saved.packageId);
  assert.equal(accepted.current.upload, saved.csv);
  assert.match(saved.packageId, /^\d{8}-\d{4}$/);
  const dated = closed.root + '/data/jobs/gsheet-package/' + saved.packageId;
  assert.equal(observed.reference, dated + '/' + summary);
  assert(Number.isSafeInteger(recorded) && recorded > 0);
  const live = fs.statSync(closed.root).dev;
  assert.equal(fs.statSync(dir).dev, live);
  assert.equal(observed.device, live);
  const original = ([device, ...rest]) => {
    assert.equal(device, String(live));
    return [String(recorded), ...rest];
  };
  return {
    auditPin: { ...observed, device: recorded },
    where: { ...where, linkId: original(where.linkId), targetId: original(where.targetId) },
  };
}

function checkedDelivery(dir, ref, packageId, manifestSha256, closed) {
  assert(ref, 'Missing delivery receipt');
  const saved = pinned(deliveryPin(dir, ref));
  const { target, auditPin, csv } = saved;
  assert.equal(fs.realpathSync(auditPin.reference), auditPin.reference);
  const fileBefore = file(auditPin.reference);
  const observed = { reference: auditPin.reference, ...fileBefore };
  const handoff = dir + '/delivery';
  const where = location(handoff, target);
  const checked = historicalLocation(dir, ref, saved, observed, where, closed);
  assert.deepEqual(checked.auditPin, auditPin, 'Dated audit changed');
  assert.deepEqual(
    saved,
    { ...checked.where, packageId, manifestSha256, auditPin, csv },
    'Delivery identity changed',
  );
  const m = pinned({ reference: target + '/handoff.json', sha256: manifestSha256 });
  assert.equal(m.packageId, packageId);
  function read(key, digest) {
    assert.equal(m.artifacts[key].sha256, digest);
    const name = target + '/' + key;
    assert.equal(fs.realpathSync(handoff + '/' + key), name);
    const st = fs.lstatSync(name);
    assert(st.isFile() && st.nlink === 1);
    const bytes = fs.readFileSync(name);
    assert.equal(sha(bytes), digest, 'Delivery content changed: ' + key);
    return bytes;
  }
  const summaryBytes = read('private/url-check-summary.json', auditPin.sha256);
  const csvBytes = read('consumer/' + upload, csv);
  assert.deepEqual(location(handoff, target), where);
  assert.deepEqual(file(observed.reference), fileBefore, 'Dated audit changed during delivery check');
  return { manifest: m, auditPin: observed, audit: JSON.parse(summaryBytes).DailyPolicy, csvBytes };
}
module.exports = { upload, review, summary, datedAudit, recordDelivery, deliveryPin, checkedDelivery };
