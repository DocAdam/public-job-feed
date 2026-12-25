const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { dailyHistory, backupOnly, historyFiles, verifyHistoryWrites } = require('../lib/daily-history-backup');
const { withRefreshLock } = require('../lib/feed-refresh-lock');
const { writeAtomic } = require('../lib/job-history-migration');
const { withHistoryWorkers } = require('../lib/cooperative-history-exec');

async function runHistoryStage({ only, owner } = {}) {
  const project = path.resolve(__dirname, '../..');
  return withRefreshLock(project, async () => {
    const options = {
      project, database: path.join(project, 'data/jobs/history/jobs-history.duckdb'),
      source: path.join(project, 'data/jobs/gsheet-package'),
      stateFile: path.join(project, 'data/jobs/history/daily-backup-state.json'),
      runId: process.env.FEED_RUN_ID || crypto.randomUUID(),
    };
    owner?.verify();
    const before = owner && await historyFiles(options);
    const run = () => (only ? backupOnly : dailyHistory)(options);
    const status = owner ? await withHistoryWorkers(owner, run) : await run();
    owner?.checkClaim();
    const base = path.join(project, 'data/jobs/reports');
    const reportName = only ? 'history-backup-only' : 'daily-history-backup';
    await writeAtomic(path.join(base, reportName + '.json'), JSON.stringify(status, null, 2) + '\n');
    const text = [`History: ${status.History}; PJF-Backup backup: ${status.Backup}`,
      `Latest history snapshot: ${status.LatestSnapshot || 'unknown'}`,
      `Skipped history packages: ${(status.SkippedPackages || []).map(item => item.packageId).join(', ') || 'none'}`,
      `Last verified backup: ${status.LastVerified?.verifiedAt || 'none recorded'}; snapshot: ${status.LastVerified?.snapshot || 'unknown'}`,
      ...status.Warnings.map(w => 'Warning: ' + w)].join('\n');
    await writeAtomic(path.join(base, reportName + '.md'), '# ' + (only ? 'Backup-only verification' : 'Daily history and backup') + '\n\n' + text + '\n');
    if (process.env.FEED_RUN_ID && !only) await fs.appendFile(path.join(base, 'refresh-job-feed-status.md'), '\n' + text + '\n');
    console.log(text);
    if (owner) {
      const { file, record } = require('../lib/fixture-trend-contract');
      const closure = path.join(owner.evidence, 'history-backup-closure.json');
      const proof = await verifyHistoryWrites(options, before, status);
      owner.verify();
      owner.retain(closure, record(closure, { ...proof, runId: options.runId,
        status: file(path.join(base, reportName + '.json')), report: file(path.join(base, reportName + '.md')) }));
      for (const ext of ['.json', '.md']) {
        const target = path.join(base, reportName + ext);
        owner.protectOutput(target, file(target));
      }
      owner.beforeRelease('history and backup', async () => {
        assert.deepEqual(await verifyHistoryWrites(options, before, status), proof, 'History or backup changed after acceptance');
      });
    }
    return status;
  }, process.env.FEED_REFRESH_TOKEN);
}

async function main() {
  const only = process.argv.length === 3 && process.argv[2] === '--backup-only';
  if (process.argv.length !== 2 && !only) throw new Error('Use no arguments or --backup-only. Configured project and PJF-Backup drive only.');
  const status = await runHistoryStage({ only });
  if (only && (status.History !== 'PASS' || !['PASS', 'UNCHANGED'].includes(status.Backup))) process.exitCode = 1;
  // Keep feed and backup results separate. The report explicitly records any failure.
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { runHistoryStage };
