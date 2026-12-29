'use strict';
// Only an independently approved private profile supplies pins. This reader
// never writes a decision or grants authority to collect, publish or deploy.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { file, json, present } = require('../fixture-trend-contract');
const { privateInput, pinned } = require('./settings');
const { checkedDelivery } = require('./edition-paths');
const { parseCsvRecords } = require('../csv');
const { routes } = require('./policy');
const { digest } = require('./correction-evidence');

function decision(c, day) {
  const reference = c.state + '/' + day + '/declined.json';
  const sha256 = c.declinedPublications?.[day];
  if (!sha256) {
    assert(!present(reference), 'Unpinned publication decline');
    return null;
  }
  const pin = { reference, sha256 };
  privateInput(c, pin);
  const d = pinned(pin);
  assert.deepEqual(
    [d.recordType, d.decidedBy, d.decision, d.retainLocally, d.publicationAuthorized, d.approvedOperations],
    ['private editorial decision', 'owner', 'decline publication', true, false, []],
    'Require an owner decline without operation authority',
  );
  for (const key of ['operation', 'upload', 'promotion', 'attemptId', 'versionId', 'step'])
    assert(!(key in d), 'Unexpected operation scope');
  assert.equal(d.softwareHold, 'QUALITY_REVIEW_REQUIRED');
  assert(Date.parse(d.recordedAt) <= Date.now(), 'Invalid decision time');
  const dir = c.state + '/' + day;
  assert.equal(d.source.reference, dir + '/candidate.json');
  assert.equal(d.selection.reference, dir + '/done.json');
  assert.equal(pinned(d.selection).candidate, d.source.sha256);
  assert.equal(file(d.source.reference).sha256, d.source.sha256);
  for (const stage of ['prepared', 'attempt', 'completion'])
    assert(!present(dir + '/' + stage + '.json'), 'Reconcile publication state first');
  return d;
}

function checkProfile(c) {
  const pins = c.declinedPublications;
  if (c.version === 1) assert.equal(pins, undefined);
  else {
    assert.equal(c.version, 2);
    assert(pins && typeof pins === 'object' && !Array.isArray(pins) && Object.keys(pins).length);
    for (const [day, hash] of Object.entries(pins)) {
      assert.match(day, /^\d{4}-\d\d-\d\d$/);
      assert.match(hash, /^[a-f0-9]{64}$/);
      assert(present(c.state + '/' + day + '/done.json'), 'Missing declined selection');
    }
  }
  for (const day of fs.readdirSync(c.state).filter((n) => /^\d{4}-\d\d-\d\d$/.test(n)))
    decision(c, day);
}

function assertOpen(c, dir) {
  if (dir) assert(!c?.declinedPublications?.[path.basename(dir)] && !present(dir + '/declined.json'),
    'Publication declined. Preserve this edition.');
}

function verify(c, last, base, prior, selected) {
  if (!last?.done) return null;
  const { day, dir } = last;
  const d = decision(c, day);
  if (!d) return null;
  assert(dir === c.state + '/' + day && base.id > prior.receipt.packageId);
  assert(require('./workflow').chicago(d.recordedAt) >= day);
  const check = (pin, reference) => {
    assert.deepEqual(pin, { reference, sha256: file(reference).sha256 });
    return pinned(pin);
  };
  const saved = pinned(d.source);
  const done = pinned(d.selection);
  assert.equal(done.candidate, d.source.sha256);
  assert.equal(done.request, file(dir + '/request.json').sha256);
  assert.deepEqual(done.readers, d.view);
  assert.deepEqual(d.view, selected);
  pinned(d.view);
  const accepted = check(d.accepted, dir + '/accepted.json');
  assert.deepEqual(accepted.current, base);
  assert.deepEqual(accepted.audit, saved.audit);
  assert.equal(saved.state, d.softwareHold);
  assert.deepEqual(
    [saved.packageId, saved.generation, saved.database, saved.listingCount, saved.previousReceipt],
    [base.id, base.generation, base.database, base.count, prior.receiptSha256],
  );
  assert.deepEqual(
    [d.packageId, d.historyGeneration, d.listingCount, d.handoffId, d.manifestSha256, d.deliveryPin],
    [base.id, base.generation, base.count, saved.handoffId, saved.manifestSha256, saved.current.deliveryPin],
  );
  const production = pinned(c.baseline).production;
  assert.equal(production.sha256, prior.receiptSha256);
  assert.deepEqual(check(d.priorReceipt, production.receipt), prior.receipt);
  assert.equal(path.dirname(saved.work), dir);
  assert.equal(saved.current.handoff, dir + '/delivery');
  assert.equal(d.comparison.sha256, saved.comparison);
  check(d.comparison, saved.work + '/qa.json');
  const closed = { root: c.root, accepted: d.accepted, deliveryPin: d.deliveryPin };
  const delivery = checkedDelivery(dir, d.deliveryPin, base.id, d.manifestSha256, closed);
  assert.equal(delivery.manifest.handoffId, d.handoffId);
  assert.deepEqual(delivery.audit, saved.audit);
  assert.equal(digest(saved.audit), d.auditDigest);
  const { rows } = parseCsvRecords(delivery.csvBytes.toString());
  const links = rows.flatMap(routes);
  assert.deepEqual([rows.length, links.length, digest(links)], [base.count, d.applicationRoutes, d.routeHash]);
  return { sha256: c.declinedPublications[day], recordedAt: d.recordedAt, closed };
}
module.exports = { checkProfile, assertOpen, verify };
