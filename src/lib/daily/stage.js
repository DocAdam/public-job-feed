'use strict';
const fs = require('node:fs'),
  assert = require('node:assert/strict');
const { parseCsvRecords } = require('../csv');
const { evaluate } = require('./policy');
const { shouldKeepReviewRow, urlOutcome } = require('../url-check-outcomes');
const { sha } = require('../fixture-trend-contract');
function stage(directory, headers, checks, policy, asOf, observations = new Map(), context) {
  const topBytes = fs.readFileSync(directory + '/03_top_matches_full.csv');
  const top = parseCsvRecords(topBytes.toString()).rows;
  const { extra, live, resolved, decisions } = require('./alternates').reconcile(
    top,
    headers,
    checks,
    observations,
    asOf,
  );
  const reviewed = [...checks, ...extra];
  const kept = reviewed.filter((row) => shouldKeepReviewRow(row, true));
  const rows = kept.map((row) => Object.fromEntries(headers.map((k) => [k, row[k]])));
  const result = evaluate({ rows, checks: reviewed, top, policy, asOf, resolved, context });
  result.audit.alternates = decisions;
  const selected = new Set(result.rows.map((row) => row['Apply Link']));
  assert.equal(selected.size, result.rows.length, 'Duplicate primary links require review');
  const effective = reviewed.filter(
    (row) => urlOutcome(row) === 'confirmedInvalid' || selected.has(row['Apply Link']),
  );
  assert.equal(effective.filter((row) => shouldKeepReviewRow(row, true)).length, result.rows.length);
  result.audit.topSha256 = sha(topBytes);
  result.audit.originalChecks = checks.length;
  return { ...result, effective, live };
}
module.exports = { stage };
