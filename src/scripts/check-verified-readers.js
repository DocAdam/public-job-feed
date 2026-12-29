'use strict';
// Focused, read-only assertion for an isolated enrolled site. No refresh or discovery.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { select } = require('../lib/verified-releases');
const { verifiedCombined, readCombined } = require('../lib/combined-report-snapshots');
const { readPackageTimestamp } = require('../lib/package-time');
const { promotionInventory } = require('../lib/fixture-package-inventory');
const { fromRoot } = require('../lib/files');

async function main(expected) {
  assert.equal(expected.length, 3, 'Specify expected current, previous and baseline package IDs');
  const site = await select();
  const { current, releases } = site;
  const combined = verifiedCombined(releases);
  assert.deepEqual(
    [combined.current, combined.previous, combined.baseline].map((p) => path.basename(p)),
    expected,
  );
  for (const entry of combined.dated) {
    assert.equal(entry.recordedUTC, (await readPackageTimestamp(entry.path)).toISOString());
    assert.equal(entry.op, releases.find((r) => r.id === entry.id).op);
  }
  const rows = await readCombined(combined);
  const dir = path.join(current.root, 'data/jobs/gsheet-package/latest');
  const view = promotionInventory(dir, current.root);
  const pair = [view['01_good_documentation_jobs.csv'].sha256, view['06_full_firehose.csv'].targetSHA256];
  assert.deepEqual(pair, [current.upload, current.fire]);
  const prior = releases.at(-2);
  if (prior.fire !== current.fire) {
    const mixed = [current.upload, prior.fire];
    assert.notDeepEqual(mixed, pair);
  }
  assert.equal(fs.realpathSync(dir), dir);
  assert(!dir.startsWith(fromRoot('data/jobs/gsheet-package') + path.sep));
  await site.check();
  console.log(
    JSON.stringify({
      expected,
      op: current.op,
      records: rows.currentRows.length,
      cutoff: combined.cutoffUTC,
      pair,
    }),
  );
}
main(process.argv.slice(2)).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
