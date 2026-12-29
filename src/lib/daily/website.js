'use strict';
const assert = require('node:assert/strict'),
  fs = require('node:fs');
const { file, json: get, sha } = require('../fixture-trend-contract');
const { upload, datedAudit, checkedDelivery } = require('./edition-paths');
const { pinned } = require('./settings');
const { verifyHandoff } = require('../publication-handoff');
const { loadPackage } = require('../../scripts/publication-quality-review');
const { comparePackages } = require('../publication-quality-review');
const hash = (p) => file(p).sha256,
  bytes = (p) => fs.readFileSync(p);
async function build(dir, ref, prior, W) {
  const { buildAssets } = await import(W + '/scripts/publication/build-assets.mjs');
  const { inspectAssets } = await import(W + '/scripts/publication/integrity.mjs');
  const { loadPublication } = await import(W + '/dist/data.mjs');
  const root = fs.realpathSync(ref.handoff),
    file = root + '/consumer/' + upload;
  const csv = require('../csv').parseCsvRecords(bytes(file).toString());
  const expected = [csv.headers, ...csv.rows.map((r) => csv.headers.map((k) => r[k]))];
  const receipts = [];
  for (const label of ['a', 'b']) {
    const output = dir + '/preview-' + label;
    await buildAssets({
      source: W + '/dist',
      jobsBytes: bytes(root + '/public/jobs.json'),
      manifestBytes: bytes(root + '/public/manifest.json'),
      output,
    });
    const result = await inspectAssets(output, receipts[0]?.hashes);
    const bundle = get(output + '/publication.json');
    const loaded = await loadPublication(async (p) => {
      assert.equal(p, './publication.json');
      return { ok: true, json: async () => bundle };
    });
    assert.equal(loaded.jobs.length, csv.rows.length);
    assert.equal(result.listingCount, csv.rows.length);
    assert.equal(loaded.manifest.sourceCsvSha256, hash(file));
    assert.deepEqual(JSON.parse(bundle.jobs).values, expected);
    assert.equal(hash(W + '/wrangler.toml'), prior.receipt.configSha256);
    receipts.push({
      ...result,
      config: hash(W + '/wrangler.toml'),
      loaded: loaded.jobs.length,
      csv: hash(file),
    });
  }
  assert.deepEqual(receipts[0], receipts[1]);
  assert.equal(hash(root + '/handoff.json'), ref.manifestSha256);
  const assets = Object.entries(receipts[0].hashes).map(([name, hash]) => ({
    name,
    before: prior.receipt.hashes[name],
    hash,
    changed: hash !== prior.receipt.hashes[name],
  }));
  assert.equal(assets.length, 8);
  assert(
    assets
      .filter((a) => a.changed)
      .every((a) => ['jobs.json', 'manifest.json', 'publication.json'].includes(a.name)),
  );
  return { receipts, assets };
}

async function baseline(c, scratch, reader) {
  const config = pinned(c.baseline);
  assert.equal(config.producer, c.root);
  const { production } = await import(c.site + '/scripts/publication/shadow.mjs');
  const { inspect } = await import(c.site + '/scripts/publication/publisher.mjs');
  const { inspectAssets } = await import(c.site + '/scripts/publication/integrity.mjs');
  const store = config.b1Store;
  assert(!fs.lstatSync(store + '/.publisher-lock', { throwIfNoEntry: false }));
  assert.deepEqual(fs.readdirSync(store + '/incoming'), []);
  const receipt = get(config.production.receipt);
  const previous = pinned({ reference: config.quality.config, sha256: config.quality.sha256 }).current;
  const prior = await production(
    config,
    reader || {
      offlineTest: true,
      target: { accountId: receipt.accountId, worker: receipt.worker },
      deployment: async () => ({
        id: receipt.deploymentId,
        versions: [{ version_id: receipt.versionId, percentage: receipt.trafficPercent }],
      }),
    },
  );
  await require('./source-succession').verifyHistory(c, config, prior, receipt);
  assert(
    prior.incomplete.every(
      (x) =>
        (x.state === 'upload-qualified-promotion-deferred' && c.deferred.includes(x.attemptId)) ||
        (['candidate-build-qualified', 'hosted-version-verified'].includes(x.state) &&
          x.attemptId === c.active?.attemptId),
    ),
    'Reconcile previous publication attempts',
  );
  const ref = config.handoffs.find((x) => x.packageId === prior.packageId);
  assert.equal(previous.handoff, ref.handoff);
  assert.equal(previous.manifestSha256, receipt.manifestSha256);
  assert.equal(hash(c.site + '/wrangler.toml'), receipt.configSha256);
  const { captured } = await inspect({
    store,
    ...ref,
    scratch: fs.mkdtempSync(scratch + '/baseline-'),
  });
  assert.equal(captured.m.handoffId, prior.handoffId);
  assert.equal(hash(ref.handoff + '/handoff.json'), receipt.manifestSha256);
  await inspectAssets(store + '/candidates/' + prior.candidateId + '/assets', receipt.hashes);
  return {
    previous,
    receipt,
    store,
    receiptSha256: prior.receiptSha256,
    live: Boolean(reader),
    incomplete: prior.incomplete,
  };
}
async function reference(root, current, handoff, deliveryPin, expectedAudit, closed) {
  const dir = require('node:path').dirname(handoff);
  const { pin, topCsv, reviewCsv, reviewSha256 } = datedAudit(root, current, expectedAudit);
  const manifestSha256 = deliveryPin ? pinned(deliveryPin).manifestSha256 : hash(handoff + '/handoff.json');
  if (deliveryPin) {
    const bound = checkedDelivery(dir, deliveryPin, current.id, manifestSha256, closed);
    assert.equal(handoff, dir + '/delivery');
    assert.deepEqual(bound.auditPin, pin);
  }
  const m = await verifyHandoff(handoff);
  assert(!m.producer.rehearsalOnly);
  assert.deepEqual(
    [m.packageId, m.history.generation, m.history.databaseSha256, m.listingCount],
    [current.id, current.generation, current.database, current.count],
  );
  assert.equal(hash(handoff + '/private/history-journal.json'), current.journal);
  assert.equal(hash(handoff + '/private/history-validation.json'), current.validation);
  assert.equal(hash(handoff + '/consumer/' + upload), current.upload);
  assert.equal(pin.sha256, hash(handoff + '/private/url-check-summary.json'));
  assert.equal(hash(handoff + '/handoff.json'), manifestSha256);
  if (deliveryPin) checkedDelivery(dir, deliveryPin, current.id, manifestSha256, closed);
  return {
    handoff,
    manifestSha256,
    topCsv,
    reviewCsv,
    reviewSha256,
    ...(deliveryPin ? { deliveryPin } : {}),
  };
}
async function preview(dir, site, prior, current) {
  const website = await build(dir, current, prior, site);
  const [before, after] = await Promise.all([prior.previous, current].map(loadPackage));
  assert.equal(before.packageId, prior.receipt.packageId);
  assert(after.packageId >= before.packageId, 'Reject publication downgrade');
  const qa = comparePackages(before, after);
  qa.acceptanceStatus = 'verified_handoff_consistency_not_new_acceptance';
  const body = JSON.stringify(qa, null, 2) + '\n';
  fs.writeFileSync(dir + '/qa.json', body, { flag: 'wx', mode: 0o600 });
  const { qualitySummary } = await import(site + '/scripts/publication/shadow.mjs');

  const assets = website.receipts[0].hashes;
  const m = await verifyHandoff(current.handoff);
  assert.equal(hash(current.handoff + '/handoff.json'), current.manifestSha256);
  assert(Number.isFinite(Date.parse(m.capturedAt)));
  const quality = qualitySummary(qa, Date.parse(m.capturedAt));
  quality.asOf = m.capturedAt;
  const same = after.packageId === before.packageId;
  if (same) {
    assert.equal(current.manifestSha256, prior.receipt.manifestSha256);
    assert.deepEqual(assets, prior.receipt.hashes);
  }
  return {
    packageId: after.packageId,
    handoffId: m.handoffId,
    manifestSha256: current.manifestSha256,
    generation: m.history.generation,
    database: m.history.databaseSha256,
    listingCount: m.listingCount,
    state: same ? 'NO_NEW_RELEASE' : 'QUALITY_REVIEW_REQUIRED',
    previousReceipt: prior.receiptSha256,
    current,
    website,
    quality,
    comparison: sha(body),
  };
}
// Recheck the artifact set from the verified, pinned manifest without reopening
// the source database. Include directories so a late addition is detectable.
function deliveryFiles(target, manifest) {
  const files = [target, target + '/handoff.json'];
  const groups = ['consumer', 'private', 'public'];
  assert.deepEqual(fs.readdirSync(target).sort(), [...groups, 'handoff.json'].sort(), 'Unexpected handoff files');
  for (const group of groups) {
    const folder = target + '/' + group;
    assert.equal(fs.realpathSync(folder), folder);
    files.push(folder);
    const entries = Object.keys(manifest.artifacts).filter(name => name.startsWith(group + '/')).sort();
    assert.deepEqual(fs.readdirSync(folder).sort().map(name => group + '/' + name), entries, 'Unexpected handoff files');
    for (const name of entries) {
      const filename = target + '/' + name;
      assert.equal(fs.realpathSync(filename), filename);
      assert.equal(hash(filename), manifest.artifacts[name].sha256, 'Changed delivery artifact: ' + name);
      files.push(filename);
    }
  }
  return files;
}
function checkCandidate(dir, saved, fresh, audit, archive, { selection = false } = {}) {
  const { work } = saved;
  assert.equal(require('node:path').dirname(work), dir);
  assert.equal(fs.realpathSync(work), work);
  const comparison = work + '/qa.json';
  const files = [work, comparison];
  assert.equal(hash(comparison), fresh.comparison);
  for (const label of ['a', 'b']) {
    const preview = work + '/preview-' + label;
    files.push(preview);
    for (const [name, h] of Object.entries(fresh.website.receipts[0].hashes)) {
      const filename = preview + '/' + name;
      assert.equal(hash(filename), h);
      files.push(filename);
    }
  }
  const { current } = fresh;
  if (current.deliveryPin) {
    assert.equal(current.handoff, dir + '/delivery');
    const delivery = checkedDelivery(dir, current.deliveryPin, fresh.packageId, fresh.manifestSha256);
    assert.deepEqual(delivery.audit, audit);
    if (selection) {
      files.push(current.deliveryPin.reference, delivery.auditPin.reference, current.handoff,
        ...deliveryFiles(fs.realpathSync(current.handoff), delivery.manifest));
    }
  } else assert.deepEqual(get(current.handoff + '/private/url-check-summary.json').DailyPolicy, audit);
  assert.equal(audit.reviewSha256, fresh.current.reviewSha256);
  assert.deepEqual(saved, { ...fresh, work, audit, archive });
  // Historical readiness may predate delivery pins. Only pinned deliveries can select a new view.
  if (selection && current.deliveryPin) return files;
}
module.exports = { baseline, reference, preview, build, checkCandidate };
