const path = require('path');
const boardPilot = require('./board-cooperative-pilot');
const fs = require('node:fs/promises');
const { withBatchMaintenance } = require('./batch-maintenance');
const { writeJsonFile } = require('./files');
const { preview } = require('./failure-diagnostics');

// A marker remains "running" if the process is killed. A caught error becomes "failed".
// Each attempt has its own marker, so a retry does not erase older evidence.
async function runBatch(batchDir, action) {
  const startedAt = new Date().toISOString();
  const marker = path.join(batchDir, `batch-run-${Date.now()}-${process.pid}-${require('crypto').randomUUID()}.json`);
  const record = { status: 'running', started_at: startedAt, phase: 'starting' };
  const phase = async value => { boardPilot.assertBatchWrite(batchDir); record.phase = value; await writeJsonFile(marker, record); };
  boardPilot.assertBatchWrite(batchDir);
  await writeJsonFile(marker, record);
  try {
    const result = await action(phase, batchDir);
    boardPilot.assertBatchWrite(batchDir);
    await writeJsonFile(marker, { ...record, status: 'complete', completed_at: new Date().toISOString() });
    return result;
  } catch (error) {
    try {
      boardPilot.assertBatchWrite(batchDir);
      await writeJsonFile(marker, { ...record, status: 'failed', failed_at: new Date().toISOString(), error: preview(error.message), error_name: error.name });
    } catch (markerError) { console.error('Could not write batch failure marker:', markerError.code || markerError.name); }
    throw error;
  }
}
async function withBatchRun(batchDir, action, { fresh = false } = {}) {
  boardPilot.assertBatchWrite(batchDir);
  return withBatchMaintenance(path.dirname(batchDir), 'collect', async () => {
    if (fresh) {
      // Keep an earlier attempt available to the merge, even if this fetch fails.
      try { await fs.mkdir(batchDir); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        batchDir = await fs.mkdtemp(batchDir + '-retry-');
      }
    }
    return runBatch(batchDir, action);
  });
}
module.exports = { withBatchRun };
