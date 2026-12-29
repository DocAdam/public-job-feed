'use strict';
// This reader cannot send. An incident persists across notices and later observations.
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { present } = require('../fixture-trend-contract');
const { uuid } = require('../release-evidence');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function identity({ action, authority, deadline }) {
  return createHash('sha256')
    .update(JSON.stringify([action, authority, new Date(deadline).toISOString()]))
    .digest('hex');
}

function privateRecord(path) {
  const stat = fs.lstatSync(path);
  assert(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o077));
  assert.equal(fs.realpathSync(path), path);
  return fs.readFileSync(path);
}

function manual(incidentId) {
  return {
    incidentId,
    acknowledged: false,
    state: 'REVIEW_REQUIRED',
    next: 'Preserve the evidence for manual review. Do not resend.',
  };
}

function inspect(c, day) {
  const incidentId = identity(day);
  const base = { incidentId, acknowledged: false };
  try {
    const { destination, receipts } = c.startReview.simulation;
    assert.equal(destination, 'simulated:operator');
    const attemptFile = c.state + '/simulated-attempt-' + incidentId + '.json';
    const ackFile = c.state + '/simulated-ack-' + incidentId + '.json';
    const ref = receipts[incidentId];
    if (!present(attemptFile)) {
      assert(!ref && !present(ackFile));
      return { ...base, destination, state: 'UNACKNOWLEDGED' };
    }
    const bytes = privateRecord(attemptFile);
    const attempt = JSON.parse(bytes);
    const { attemptId, noticeId } = attempt;
    assert.match(attemptId, uuid);
    assert.match(noticeId, uuid);
    assert.equal(attempt.incidentId, incidentId);
    assert.equal(attempt.destination, destination);
    // The referenced status must describe this miss before the simulated send.
    const source = privateRecord(c.state + '/notice-' + noticeId + '.json');
    assert.equal(digest(source), attempt.noticeSha256);
    const notice = JSON.parse(source);
    assert.equal(notice.command, 'status');
    assert.equal(notice.simulatedDelivery.noticeId, noticeId);
    const matches = notice.startAssessment.days.filter(
      (item) => item.missed === true && identity(item) === incidentId,
    );
    assert(matches.length > 0 && matches.every((item) => item.owner === day.owner && item.day === day.day));
    const issued = notice.simulatedDelivery.incidents.filter((i) => i.incidentId === incidentId);
    assert.deepEqual(issued, [{ ...base, destination, state: 'UNACKNOWLEDGED' }]);
    const evidence = { ...base, destination, attemptId, noticeId };
    if (!ref) {
      return {
        ...evidence,
        state: 'UNCERTAIN',
        next: 'Reconcile the saved attempt manually. Do not resend.',
      };
    }
    assert.equal(ref.reference, ackFile);
    const acknowledgment = privateRecord(ackFile);
    assert.equal(digest(acknowledgment), ref.sha256);
    const receipt = JSON.parse(acknowledgment);
    assert.deepEqual(receipt, {
      state: 'acknowledged',
      incidentId,
      destination,
      attemptId,
      attemptSha256: digest(bytes),
    });
    return { ...evidence, state: 'ACKNOWLEDGED', acknowledged: true };
  } catch {
    return manual(incidentId);
  }
}

function review(c, assessment, noticeId) {
  const groups = new Map();
  for (const day of assessment.days || []) {
    // A row without verified authority cannot establish an incident.
    if (!day.authority) continue;
    const id = identity(day);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(day);
  }
  const incidents = [];
  const attempts = new Map();
  for (const [id, rows] of groups) {
    if (!rows.some((day) => day.missed === true)) continue;
    const agreed = rows.every(
      (day) => day.missed === true && day.owner === rows[0].owner && day.day === rows[0].day,
    );
    const result = agreed ? inspect(c, rows[0]) : manual(id);
    if (result.attemptId) {
      const prior = attempts.get(result.attemptId);
      if (prior !== undefined) {
        incidents[prior] = manual(incidents[prior].incidentId);
        incidents.push(manual(id));
        continue;
      }
      attempts.set(result.attemptId, incidents.length);
    }
    incidents.push(result);
  }
  return { noticeId, incidents };
}
module.exports = { review };
