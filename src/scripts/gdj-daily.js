'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { record } = require('../lib/fixture-trend-contract');
const { settings } = require('../lib/daily/settings');
const { perform } = require('../lib/daily/workflow');
const { supervise } = require('../lib/daily/supervise');
const root = path.resolve(__dirname, '../..');
async function main([fd, action = 'run', ...args]) {
  const held = fs.fstatSync(Number(fd)),
    lock = fs.lstatSync(root + '/.gdj-daily.lock');
  assert(
    lock.isFile() && held.ino === lock.ino && held.dev === lock.dev && lock.nlink === 1,
    'Use launchers/daily.py',
  );
  assert.equal(process.cwd(), root);
  const c = settings(root);
  const started = performance.now();
  let result,
    code = 0;
  try {
    if (action === 'revalidate') {
      assert.equal(args.length, 1);
      result = await require('../lib/daily/revalidation').revalidate(c, args[0]);
    } else if (action === 'status' && args.length === 2) {
      result = await perform(c, action, { reference: args[0], sha256: args[1] });
    } else if (['run', 'recover', 'maintenance', 'status', 'readers'].includes(action)) {
      assert.equal(args.length, 0);
      result = await perform(c, action);
    } else if (action === 'supersede') {
      assert.equal(args.length, 2);
      result = await perform(c, action, { reference: args[0], sha256: args[1] });
    } else {
      assert.equal(args.length, 2);
      result = await supervise(c, action, { reference: args[0], sha256: args[1] });
    }
    if (
      [
        'QUALITY_REVIEW_REQUIRED',
        'PUBLICATION_DECLINED',
        'BACKUP_REQUIRED',
        'CAPACITY_REQUIRED',
        'PREFLIGHT_REQUIRED',
        'MISSED_RUN',
        'RECEIPT_AND_ARCHIVE_REQUIRED',
        'CANDIDATE_ARCHIVE_REQUIRED',
        'UPLOAD_AUTHORITY_REQUIRED',
        'PROMOTION_AUTHORITY_REQUIRED',
        'UNLAUNCHED',
      ].includes(result.state)
    )
      code = 2;
    else if (
      ![
        'CORRECTIONS_CURRENT',
        'DUPLICATE',
        'NOTHING_PENDING',
        'MAINTENANCE_COMPLETE',
        'NO_NEW_RELEASE',
        'READERS_READY',
      ].includes(result.state)
    )
      code = 3;
  } catch (error) {
    const busy =
      error.code === 'OWNED' || (error.code === 'EEXIST' && error.path === root + '/operation.lock');
    code = busy ? 75 : 3;
    result = {
      state: busy ? 'DEFERRED' : 'RECOVERY_REQUIRED',
      detail: error.message,
      action: 'Inspect the saved evidence. Do not repeat an uncertain operation.',
    };
    console.error(error);
  }
  if (action === 'status' && !result.startAssessment)
    result.startAssessment = { state: 'INCOMPLETE', missed: null };
  if (action === 'status' && (code === 3 || result.state === 'QUALITY_REVIEW_REQUIRED')) {
    const advice = await require('../lib/daily/attempt-advice').explain(c);
    if (advice) result.attemptAdvice = advice;
  }
  const noticeId = randomUUID();
  if (action === 'status' && c.startReview?.simulation) {
    result.simulatedDelivery = require('../lib/daily/simulated-delivery').review(
      c,
      result.startAssessment,
      noticeId,
    );
  }
  const notice = {
    at: new Date().toISOString(),
    command: action,
    ...result,
    elapsedMs: Math.round(performance.now() - started),
    exit: code,
  };
  record(c.state + '/notice-' + noticeId + '.json', notice);
  console.log(JSON.stringify(notice));
  process.exitCode = code;
}
main(process.argv.slice(2)).catch((e) => {
  console.error(JSON.stringify({ state: 'FAILED', detail: e.message }));
  process.exitCode = 1;
});
