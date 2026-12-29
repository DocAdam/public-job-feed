'use strict';
// Synthetic ownership and backup evidence only. No grant or command is issued.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID: uuid } = require('node:crypto');
const { file, sha } = require('../lib/fixture-trend-contract');
const { backupSuccessor } = require('../lib/daily/history-sequence');
const digest = x => sha(JSON.stringify(x));

function fixture(t) {
  const root = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/supplement review ');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = uuid(), source = uuid(), operation = uuid(), generation = uuid();
  const dir = root + '/operation-' + run;
  fs.mkdirSync(dir);
  function save(name, value) {
    const p = dir + '/' + name;
    fs.writeFileSync(p, JSON.stringify(value));
    return file(p);
  }
  const snapshot = '20240304-1100', request = sha('request'), database = sha('database');
  const recovery = { ownerPid: 102, kind: 'refresh', runId: operation };
  const identity = { runId: run, ownerPid: 110, kind: 'history-recovery' };
  const intent = save('release-intent.json', { ...identity, completed: 31 });
  const release = save('released.json', { ...identity, intent, requiresAbsentBarrier: true }).sha256;
  const review = { run, operation, request, snapshot, release };
  const limited = { scope: 'HISTORY_ONLY', mode: 'BACKUP_ONLY', collection: false,
    readerSelected: false, publication: false };
  const expected = { journal: sha('journal'), manifest: sha('manifest'), generation, database, runId: source };
  const inventory = { journalHash: expected.journal, operations: [generation], temp: [],
    prepared: [], backup: [], archives: ['old'] };
  save('recovery-inputs.json', { expected, inventory });
  const binding = { ...limited, request, predecessor: operation, source, snapshot, generation, database,
    expected: digest(expected), inventory: digest(inventory), pending: [] };
  const outer = save('original-outer', { pid: 102, operation: 'refresh', runId: operation });
  const inner = save('original-inner', { pid: 102 });
  save('predecessor.json', { version: 1, ...identity, predecessor: operation, previousPid: 102,
    outer, inner, binding });
  const folder = root + '/archive';
  const proof = { history: 'PASS', backup: 'PASS', before: inventory,
    after: { ...inventory, archives: ['archive', 'old'] },
    generation: { id: generation, databaseHash: database, manifestHash: expected.manifest },
    archive: { folder, fullRestore: true, reportMatches: true, databaseHash: database } };
  const status = { RunId: run, Mode: 'BACKUP_ONLY', History: 'PASS', Backup: 'PASS', Imported: 0,
    Generation: generation, LatestSnapshot: snapshot, DatabaseHash: database,
    Warnings: [], LastVerified: { folder, snapshot, generation, databaseHash: database } };
  const result = { version: 1, ...limited, kind: identity.kind, runId: run, predecessor: operation,
    package: snapshot, generation, imported: 0, binding: digest(binding) };
  function read() {
    save('history-result.json', { ...result, status: save('history-status.json', status).sha256,
      closure: save('history-backup-closure.json', proof).sha256 });
    return backupSuccessor(root, review, source, recovery);
  }
  return { read, status, result, proof, root, operation, save };
}

test('backup-only successor retains the import and refuses an unresolved release barrier', t => {
  const f = fixture(t);
  assert.equal(f.read().status.Imported, 0);
  fs.writeFileSync(f.root + '/operation.release', 'held');
  assert.throws(f.read, /barrier/);
});

for (const [reason, change] of [
  ['a duplicate backup status outside its owner ledger', f => {
    const dir = f.root + '/operation-' + uuid();
    fs.mkdirSync(dir);
    fs.writeFileSync(dir + '/history-status.json', JSON.stringify(f.status));
  }],
  ['second import', f => f.result.imported++],
  ['status import', f => f.status.Imported++],
  ['different generation', f => f.status.Generation = uuid()],
  ['different database', f => f.status.DatabaseHash = sha('different')],
  ['wrong snapshot', f => f.status.LatestSnapshot = '20240101-0100'],
  ['simulated backup', f => f.status.Simulation = true],
  ['unresolved warning', f => f.status.Warnings.push('check')],
  ['publication claim', f => f.result.publication = true],
  ['unverified restore', f => f.proof.archive.fullRestore = false],
  ['report mismatch', f => f.proof.archive.reportMatches = false],
  ['different archive inventory', f => f.proof.after.archives.push('other')],
  ['changed claim', f => f.save('original-inner', { pid: 103 })],
  ['new intent', f => f.save('release-intent.json', { completed: 91 })],
  ['competing successor without receipt', f => {
    const dir = f.root + '/operation-' + uuid();
    fs.mkdirSync(dir);
    fs.writeFileSync(dir + '/predecessor.json', JSON.stringify({ predecessor: f.operation }));
  }],
]) test('backup-only comparison refuses ' + reason, t => {
  const f = fixture(t);
  assert.equal(f.read().proof.backup, 'PASS');
  change(f);
  assert.throws(f.read);
});
