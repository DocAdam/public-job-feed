'use strict';
// Standalone comparison only. No workflow, ownership acquisition or status writer.
const { readFileSync } = require('node:fs');
const { compareHistory } = require('../lib/daily/history-sequence');

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  // Treat malformed input like an absent review. Never echo private input.
}
const result = compareHistory(input || {});
process.stdout.write(JSON.stringify(result) + '\n');
if (result.state === 'UNREVIEWED') process.exitCode = 2;
