const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { regular } = require('../lib/job-history-access');
const { cutoverIdentity, applyContinuity, rollbackContinuity, planContinuityBackup } = require('../lib/job-history-continuity-cutover');

async function main(args) {
  if (args.length === 1 && args[0] === 'identity') return cutoverIdentity();
  const [action, recordFlag, file, hashFlag, expected] = args;
  const actions = { apply: applyContinuity, rollback: rollbackContinuity, 'plan-backup': planContinuityBackup };
  if (args.length !== 5 || !Object.hasOwn(actions, action) || recordFlag !== '--record' ||
      !path.isAbsolute(file) || hashFlag !== '--sha256' || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error('Use identity, or apply|rollback|plan-backup --record ABSOLUTE_PATH --sha256 SHA256');
  }
  const bytes = await fs.readFile(await regular(file));
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Approval file checksum changed');
  // Resolve the data paths from this checkout, never from the approval file.
  return actions[action](path.resolve(__dirname, '../..'), JSON.parse(bytes));
}

if (require.main === module) main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
