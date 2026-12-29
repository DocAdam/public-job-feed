'use strict';
// An optional historical replay. These Mac-local receipts are not release authority.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { file } = require('../../lib/fixture-trend-contract');
const { pinned } = require('../../lib/daily/settings');
const { home, privateDir } = require('./contract');
const feed = home + '/GitHub/public-job-feed';
const { uuid } = require('../../lib/release-evidence');
const day = home + '/Library/Application Support/Public Job Feed/daily-supervised/2026-12-17';
const select = (reference, sha256) => pinned({ reference, sha256 });
// Both historical receipts must come from the same owner-only archive.
function receipt(dir, name) {
  const ref = path.join(dir, name);
  const stat = fs.lstatSync(ref);
  assert(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
    (stat.mode & 0o077) === 0, 'Expected a private replay receipt');
  return ref;
}
test('Dec 17 preserved six batches, admitted one successor, imported once and verified one restore', () => {
  assert(process.env.GDJ_DEC17_RECEIPTS, 'Set GDJ_DEC17_RECEIPTS to the verified receipt directory');
  const dir = privateDir(process.env.GDJ_DEC17_RECEIPTS);
  // The pinned acceptance record identifies the owner before any ledger is read.
  const accepted = select(day + '/accepted.json', 'b3316c7f2677ca624250aa36c886e9f47c76b55e4591b60dccc5055da3f47da1');
  const op = accepted.op;
  assert.match(op, uuid);
  const ledger = feed + '/operation-' + op;
  const run = select(ledger + '/history-continuation/refresh-run.json', '05f43c023e663bce7f4bdd9af2cb39b25604515c6f27353b9518c4c79c08c7aa');
  const closure = select(ledger + '/history-backup-closure.json', '3c23506207a80f47bb8d83eb535a7d1ed54f2384aeb40c2ccfab771afd648527');
  const released = select(ledger + '/released.json', '6100c1140c873a28ea9bd294f6d3f9a375071ac27617a1ab5a72e08c0e2a9840');
  const proof = select(day + '/backup.json', 'dd63e6b07c49705de70b3690d3479a8f5a98054f37d747330a5529979c2e49e8');
  const matrix = select(receipt(dir, 'matrix.json'), '30baf57af88a91b78a377037acd066cd4db1ad67e3072bee95b2d34fbc636612');
  assert.deepEqual(matrix.originalDenials, ['reports/curated-submissions-health.json', 'state/curated-submissions-cache.json']);
  assert(matrix.native && matrix.synthetic && matrix.success && matrix.rollback === 94 && matrix.reversed === 94);
  assert(matrix.unrelatedDenied.includes('state/feed-refresh.lock'));
  assert.equal(run.Status, 'RECOVERY_REQUIRED');
  assert.equal(run.Recovery.failedRun, 'b7dd72b1-9968-4efa-802e-f99ffd3cc70a');
  assert.equal(run.Recovery.owner, op);
  const inputs = select(receipt(dir, 'sources.json'), run.Recovery.sources);
  assert.equal(Object.keys(inputs.new).length, 6);
  for (const [batch, record] of Object.entries(inputs.new)) {
    assert(batch.includes(run.Recovery.maintenance));
    assert.equal(Object.keys(record.files).length, 3);
    for (const [name, hash] of Object.entries(record.files)) {
      const ref = feed + '/data/jobs/batches/' + batch + '/' + name;
      assert.equal(fs.realpathSync(ref), ref);
      assert.equal(file(ref).sha256, hash);
    }
  }
  assert.deepEqual(fs.readdirSync(ledger).filter((n) => /^(board|catalog)-/.test(n)), []);
  assert.equal(accepted.run, run.RunId);
  assert.equal(released.runId, op);
  assert.equal(closure.runId, accepted.run);
  assert.equal(closure.history, 'PASS');
  assert.equal(closure.backup, 'PASS');
  for (const [field, added] of [['operations', accepted.current.generation], ['archives', path.basename(proof.folder)]]) {
    assert.deepEqual(closure.after[field].slice().sort(), [...closure.before[field], added].sort());
  }
  assert.equal(accepted.current.id, '20261217-1052');
  assert.equal(accepted.current.journal, closure.after.journalHash);
  assert.equal(accepted.current.database, closure.archive.databaseHash);
  assert.equal(closure.archive.verificationHash, proof.proof);
  assert.equal(closure.archive.manifestFileHash, proof.manifest);
  assert.equal(closure.archive.fullRestore, true);
  assert.equal(closure.archive.reportMatches, true);
  assert.equal(closure.archive.members, 4845);
});
