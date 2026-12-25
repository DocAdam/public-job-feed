'use strict';
// Only the listed historical samples have reviewed differences. A saved
// candidate binds an audit to a package, never to a publication approval.
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { datedAudit } = require('../../lib/daily/edition-paths');
const { pinned } = require('../../lib/daily/settings');
const { readFileSync } = require('node:fs');
const { parseCsvRecords } = require('../../lib/csv');
const { sha } = require('../../lib/fixture-trend-contract');
const { restored } = require('./fixtures');
const { reviewedProjection, reviewedEditorial } = require('./comparison');
const samples = require('./rolling.json');

function checkAudit(root, day, id, output, upload, fingerprint, topHash) {
  const sample = samples[id];
  assert.equal(upload, sample.upload, 'Rolling output changed');
  const { pin, audit } = datedAudit(root, { id, count: output.rows.length, upload });
  assert.equal(pin.sha256, sample.pin, 'Rolling audit changed');
  assert.equal(fingerprint, sample.before + audit.reviewSha256, 'Rolling source or review changed');
  assert.equal(topHash, audit.topSha256, 'Rolling top matches changed');
  if (sample.candidate) {
    const candidate = pinned({ reference: join(day, 'candidate.json'), sha256: sample.candidate });
    assert.equal(candidate.packageId, id);
    assert.deepEqual(candidate.audit, audit);
  }
  return audit;
}

function checkSample({ root, day, id, output, upload, fingerprint, topHash, kept, top }) {
  const audit = checkAudit(root, day, id, output, upload, fingerprint, topHash);
  if (!samples[id].editorial) {
    assert(!audit.editorial);
    return { findings: reviewedProjection(output, kept, top, audit) };
  }

  const decision = pinned({ reference: join(day, 'editorial.json'), sha256: samples[id].editorial });
  const e = audit.editorial;
  assert.equal(e.decision, samples[id].editorial);
  assert.equal(decision.id, id);
  assert.equal(decision.upload, upload);
  assert.equal(decision.rows, output.rows.length);
  assert.equal(decision.parent, e.parent);
  assert.equal(decision.parentAudit, e.sourceAudit);
  assert.deepEqual(decision.changes, e.changes);

  // Read the parent even when it has left the five most recent packages.
  // The corrected edition must use the very same source, review and top matches.
  const dir = join(root, 'data/jobs/gsheet-package', e.parent);
  const raw = readFileSync(join(dir, '01_good_documentation_jobs.csv'));
  const parent = parseCsvRecords(raw.toString());
  assert.equal(sha(raw), decision.parentCsv);
  assert.equal(parent.rows.length, e.parentRows);
  assert.deepEqual(parent.headers, output.headers);
  assert.equal(restored(dir, parent.headers).fingerprint, fingerprint);
  const previous = checkAudit(root, day, e.parent, parent, decision.parentCsv, fingerprint, topHash);
  assert.equal(samples[e.parent].pin, e.sourceAudit);
  const findings = reviewedProjection(parent, kept, top, previous);
  const grouped = reviewedEditorial(output, parent.rows, top, decision.changes);
  assert.equal(grouped, e.groupedPrimaries);
  return { findings, changes: decision.changes.length, grouped };
}

module.exports = { checkSample, hasSample: (id) => Object.hasOwn(samples, id) };
