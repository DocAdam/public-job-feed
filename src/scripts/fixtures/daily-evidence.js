'use strict';
const { randomUUID } = require('node:crypto');
module.exports = function fixture(kind = 'REFRESH', id = '20261216-0716') {
  const source = randomUUID(),
    generation = randomUUID(),
    databaseHash = 'a'.repeat(64);
  const proof = {
    folder: '/example/daily',
    status: 'PASS',
    snapshot: id,
    generation,
    databaseHash,
    verifiedAt: '2026-12-16T13:42:52.000Z',
  };
  const d = {
    RunId: source,
    GeneratedAt: '2026-12-16T13:43:51.000Z',
    History: 'PASS',
    Backup: 'PASS',
    Imported: 1,
    LatestSnapshot: id,
    LastVerified: { ...proof },
    Warnings: [],
  };
  if (kind !== 'REFRESH') Object.assign(d, { RunType: kind, RunId: randomUUID(), PackageRun: id });
  if (kind === 'PACKAGE_CORRECTION')
    Object.assign(d, { SourceRunId: source, Generation: generation, DatabaseHash: databaseHash });
  if (kind === 'HISTORY_REPAIR') d.RepairOfRunId = source;
  return {
    packageRun: id,
    historyBackup: d,
    refreshRun: { RunId: source, ExitCode: 0, Status: 'COMPLETE' },
    journal: { id: generation, newHash: databaseHash, state: 'accepted' },
    validation: {
      generation,
      latest: { snapshot_id: id },
      errors: [],
      pending_snapshots: [],
      status: 'passed',
      continuity: { unresolved: 0 },
    },
    backupState: { lastVerified: proof },
  };
};
