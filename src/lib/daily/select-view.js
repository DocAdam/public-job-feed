'use strict';
// Only a successful isolated staging rehearsal can reach the marker writer here.
// No launcher, release or publication operation is registered.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { file, json, present, record } = require('../fixture-trend-contract');
const { settings, profile, pinned } = require('./settings');
const { rehearse } = require('./stage-view');
const readers = require('./readers');
const website = require('./website');

function selectionStamp(c) {
  const last = require('./workflow').days(c.state).findLast(day => day.done || day.recovered);
  const marker = last
    ? last.dir + (last.recovered ? '/published-recovery.json' : '/done.json')
    : c.state + '/initial-readers.json';
  return { marker, identity: file(marker), ref: readers.head(c).ref };
}

async function prepareSelection(input, observe) {
  const { root, dir, deliveryPin } = structuredClone(input);
  const c = settings(root);
  const previous = selectionStamp(c);
  const saved = dir + '/candidate.json';
  const target = dir + '/done.json';
  assert(!present(saved) && !present(target), 'Preserve existing selection evidence');
  let baseline;
  const staged = await rehearse({ root, dir, deliveryPin }, async (...args) => {
    const observed = await observe(...args);
    if (!baseline) baseline = structuredClone(observed);
    return observed;
  });
  const { prior, archive } = baseline;
  const { current, audit, auditPin } = json(dir + '/accepted.json');
  const ref = await website.reference(root, current, dir + '/delivery', deliveryPin, auditPin);
  const work = fs.mkdtempSync(dir + '/quality-');
  const candidate = await website.preview(work, c.site, prior, ref);
  assert.deepEqual(candidate.website, staged.website);
  assert.equal(candidate.generation, current.generation);
  const request = file(dir + '/request.json').sha256;
  assert(!present(saved) && !present(target));
  record(saved, { ...candidate, work, audit, archive });
  const marker = { request, candidate: file(saved).sha256, readers: staged.readers };
  let committed = false;
  async function commit() {
    assert(!committed && !present(target), 'Already committed. Preserve the marker.');
    const verifyContext = async () => {
      await staged.verify();
      assert.deepEqual(selectionStamp(c), previous, 'Prior selection changed');
    };
    const verifyCandidate = () =>
      website.checkCandidate(dir, pinned({ reference: saved, sha256: marker.candidate }),
        candidate, audit, archive, { selection: true });
    const files = verifyCandidate();
    assert.equal(file(saved).sha256, marker.candidate);
    assert.equal(file(dir + '/request.json').sha256, marker.request);
    assert.deepEqual(selectionStamp(c), previous, 'Prior selection changed');
    try {
      await readers.commitMarker(c, target, marker, staged.acceptedHash, staged.pins,
        { backupHash: staged.backupHash, verifyLaunch: staged.verifyLaunch,
          verifyCandidate, verifyContext, files, producerFiles: staged.producerFiles });
      committed = true;
      assert.deepEqual(json(target), marker);
    } catch (error) {
      if (!committed && !present(target)) throw error;
      committed = true;
      return forwardHold(error);
    }
    const result = await inspectSelection(root, dir);
    return { ...result, recordedPublished: prior.receipt.packageId, receipt: prior.receiptSha256 };
  }
  return { commit };
}

function forwardHold(error) {
  return { state: 'FORWARD_RECONCILIATION_REQUIRED', ownerAuthorizationRequired: true,
    reason: error.code || error.name, publicationArchive: 'UNVERIFIED' };
}

// A committed marker is evidence, never a rollback handle. This check does not
// authorize a new selection, a release or an archive claim.
async function inspectSelection(root, dir) {
  const marker = dir + '/done.json';
  assert(present(marker), 'No committed selection');
  try {
    const c = settings(root);
    assert.equal(require('node:path').dirname(dir), c.state);
    const prior = selectionStamp(c);
    assert.equal(prior.marker, marker);
    const accepted = json(dir + '/accepted.json').current;
    const selected = await readEdition(root, ({ current }) => {
      assert.deepEqual([current.id, current.op, current.upload],
        [accepted.id, accepted.generation, accepted.upload]);
      return current.id;
    });
    assert.deepEqual(selectionStamp(c), prior);
    return { state: 'SELECTED', accepted: accepted.id, selected, publicationArchive: 'UNVERIFIED' };
  } catch (error) {
    return forwardHold(error);
  }
}

// The callback must only read and return buffered data. Emit output after this resolves.
// A changed marker invalidates even a successful read, including either cache file.
async function readEdition(root, read) {
  const { isDeepStrictEqual } = require('node:util');
  const profileId = file(profile(root));
  const c = settings(root);
  const checkProfile = () => assert.deepEqual(file(profile(root)), profileId, 'Reader profile changed');
  const seen = new Set();
  for (;;) {
    checkProfile();
    const start = selectionStamp(c);
    assert(!seen.has(start.ref.sha256), 'Selection did not advance');
    seen.add(start.ref.sha256);
    try {
      const jobs = await readers.select(root, 'job-finder');
      const folder = await readers.select(root, 'folder');
      assert.deepEqual(jobs.current, folder.current);
      assert.deepEqual(selectionStamp(c), start);
      checkProfile();
      const result = await read({
        current: jobs.current, releases: jobs.releases, feedFile: jobs.feedFile, fireFile: folder.fireFile,
        policyFile: jobs.current.root + '/data/config/job-titles.md',
        consumerFile: jobs.current.root + '/data/jobs/consumers/job-finder/latest.json',
      });
      await jobs.check();
      await folder.check();
      assert.deepEqual(selectionStamp(c), start);
      checkProfile();
      return result;
    } catch (error) {
      checkProfile();
      const end = selectionStamp(c);
      if (isDeepStrictEqual(start, end)) throw error;
      assert(!isDeepStrictEqual(start.ref, end.ref), 'Selection evidence changed without a new view');
    }
  }
}

module.exports = { prepareSelection, readEdition, inspectSelection };
