'use strict';
// Only reviewed saved incidents are accepted on stdin. No live drive or restore adapter.
const { compareBackup } = require('../lib/daily/backup-comparison');
const { readFileSync } = require('node:fs');
let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  // Do not echo private input.
}
compareBackup(input?.simulation === false || input?.simulation === undefined ? input : null).then(result => {
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.state === 'UNREVIEWED') process.exitCode = 2;
});
