'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plan } = require('../lib/daily/workflow');
const recovery = require('../lib/daily/published-recovery');
const day = { day: '2026-12-18', done: false, packageId: '20261218-1917', generation: 'closed' };
const options = {
  today: '2026-12-19', action: 'run', published: day.packageId,
  base: { id: day.packageId, generation: day.generation },
};
const closed = { ...day, recovered: { proof: {} } };
test('ordinary interruptions remain held and invented recovery receipts are rejected', () => {
  assert.equal(plan({ ...options, days: [day] }), 'RECOVERY_REQUIRED');
  assert.throws(() => recovery.certificate({ day: day.day }), /Unrecognized/);
});
test('the published recovery permits a later date only on the matching baseline', () => {
  const input = { ...options, days: [closed] };
  assert.equal(plan(input), 'COLLECT');
  assert.equal(plan({ ...input, today: day.day }), 'DUPLICATE');
  assert.equal(plan({ ...input, action: 'recover' }), 'NOTHING_PENDING');
  assert.throws(() => plan({ ...input, published: '20261217-1052' }), /baseline/);
  assert.throws(() => plan({ ...input, base: { ...options.base, generation: 'other' } }), /baseline/);
});
test('a subsequent request cannot run twice or replace an unfinished day', () => {
  const next = { day: options.today, done: false };
  assert.equal(plan({ ...options, days: [closed, next] }), 'RECOVERY_REQUIRED');
  assert.equal(plan({ ...options, days: [closed, { ...next, done: true }] }), 'DUPLICATE');
  assert.throws(() => plan({ ...options, days: [day, next] }), /Earlier request/);
});
test('clone-only reader makes an independent file and refuses overwrite', { skip: process.platform !== 'darwin' }, t => {
  const fs = require('node:fs');
  const { cloneReader } = require('../lib/daily/clone-reader');
  const tmp = fs.mkdtempSync(fs.realpathSync(require('node:os').tmpdir()) + '/reader-clone-');
  t.after(() => fs.rmSync(tmp, { force: true, recursive: true }));
  const src = tmp + '/before', dest = tmp + '/after';
  fs.writeFileSync(src, 'original');
  cloneReader(src, dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
  fs.writeFileSync(src, 'changed');
  assert.throws(() => cloneReader(src, dest), /Existing reader file/);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
});
