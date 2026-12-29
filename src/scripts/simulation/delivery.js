'use strict';
const assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path');
const { sha, json } = require('../../lib/fixture-trend-contract');
const { csv, top, parse } = require('./staging');
const { archive } = require('../replay/fixtures');
const { pinned } = require('../../lib/daily/settings');
const { spreadsheetRows } = require('../../lib/export-validation');
const { website } = require('../replay/comparison');
const read = (p) => fs.readFileSync(p);
const sheet = (c) => c.work + '/snapshots/' + c.id + '/' + csv;
function regression(c) {
  const file = sheet(c),
    out = parse(file),
    result = c.previous.staging;
  assert.equal(sha(read(file)), result.sheet);
  assert.equal(sha(read(path.join(path.dirname(file), top))), result.top);
  assert.deepEqual(out.headers, require('../../lib/simple-public-export').SIMPLE_PUBLIC_HEADERS);
  spreadsheetRows(out.headers, out.rows, csv, { encoded: true });
  const groups = out.rows.map(require('../../lib/daily/policy').routes);
  assert.equal(sha(JSON.stringify(groups)), result.groups);
  assert.equal(new Set(groups.map((g) => g[0])).size, groups.length);
  for (const route of groups.flat()) assert(['http:', 'https:'].includes(new URL(route).protocol));
  assert.equal(new Set(groups.flat()).size, result.links);
  assert.equal(result.records, out.rows.length);
  if (result.source === archive('/').original) {
    assert.deepEqual(
      [result.records, result.links, result.reused, result.decisionRequests, result.remainingAlerts],
      [801, 901, 4, 0, 0],
    );
  }
  return {
    records: out.rows.length,
    links: result.links,
    focusedRegression: 1,
    productionSuiteRuns: 0,
    sheet: result.sheet,
  };
}
async function preview(c) {
  const { id, site, tmp, home } = c;
  const file = sheet(c),
    out = parse(file),
    hash = sha(read(file));
  assert.equal(hash, c.previous.regression.sheet);
  const { baselineRef } = archive(home),
    b = pinned(baselineRef);
  const receipt = pinned({ reference: b.production.receipt, sha256: b.production.sha256 });
  // Use the accepted disposable generation. Only the handoff directory is simulated.
  // No signer, owner decision or release receipt.
  const input = tmp + '/simulation',
    consumer = input + '/consumer',
    pub = input + '/public';
  for (const p of [consumer, pub]) fs.mkdirSync(p, { recursive: true });
  fs.copyFileSync(file, consumer + '/' + csv);
  const {
    jobs,
    manifest: bytes,
    evidence,
    count,
  } = await require('../../lib/static-publication').buildPublication(path.dirname(file), {
    captureEvidence: true,
  });
  const manifest = JSON.parse(bytes);
  assert.equal(count, out.rows.length);
  assert.equal(evidence.generation, c.previous.history.generation);
  assert.equal(evidence.databaseSha256, c.previous.history.hash);
  assert.equal(manifest.sourceCsvSha256, hash);
  assert.equal(manifest.packageGeneratedAt, c.previous.staging.generatedAt);
  const marker = JSON.stringify({ simulation: true, fixture: c.source, packageId: id, authority: false });
  fs.writeFileSync(input + '/handoff.json', marker);
  fs.writeFileSync(pub + '/jobs.json', jobs);
  fs.writeFileSync(pub + '/manifest.json', bytes);
  const web = await require('../../lib/daily/website').build(
    tmp,
    { handoff: input, manifestSha256: sha(marker) },
    { receipt },
    site,
  );
  const data = await import(site + '/dist/data.mjs');
  await data.validatePublication(read(tmp + '/preview-a/jobs.json'), manifest);
  const loaded = await data.loadPublication(async () => ({
    ok: true,
    json: async () => json(tmp + '/preview-a/publication.json'),
  }));
  website(data, out, loaded.jobs);
  const candidate = {
    packageId: id,
    handoffId: 'offline-only',
    manifestSha256: sha(marker),
    comparison: sha(JSON.stringify(web.assets)),
    previousReceipt: b.production.sha256,
  };
  const advice = require('../../lib/daily/readiness').proposal(candidate, sha(JSON.stringify(candidate)), {});
  assert.equal(advice.authority, false);
  assert.equal(advice.next, 'REVIEW_DRAFT');
  return {
    records: out.rows.length,
    generatedAt: manifest.packageGeneratedAt,
    observedAt: c.time,
    validation: evidence.packageValidation.Status,
    warnings: evidence.packageValidation.Warnings.map((x) => x.split(': /')[0]),
    assets: web.receipts[0].hashes,
    builds: web.receipts.length,
    authority: false,
    decision: advice.next,
    missing: advice.missing,
    quality: c.previous.staging.conflicts
      ? 'RESOLVE_EXCEPTIONS'
      : c.previous.staging.gap
        ? 'EVIDENCE_GAP'
        : 'DRAFT_ONLY',
    qualityHolds: c.previous.staging.watch || [],
    conflicts: c.previous.staging.conflicts ?? null,
    approvalRequested: false,
    publication: 'NOT_ATTEMPTED',
  };
}
module.exports = { regression, preview };
