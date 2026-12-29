'use strict';
// Offline comparison only. No admission, selection, dispatch or publication authority.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { sha, file, directory } = require('../fixture-trend-contract');
const { regular } = require('../job-history-access');
const { fileHash } = require('../job-history-bounded-storage');
const { verifyManifest } = require('../job-history-runtime');
const { parseCsvRecords } = require('../csv');
const { uuid } = require('../release-evidence');
const { checkListingCount } = require('./evidence');
const { continuity, idle, upload } = require('./admission');

const names = [upload, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md'];
const digest = value => sha(JSON.stringify(value));

function readRecord(name) {
  const hash = file(name).sha256;
  const bytes = fs.readFileSync(name);
  assert.equal(sha(bytes), hash);
  return { hash, value: JSON.parse(bytes) };
}

function priorInventory(j, previous) {
  assert.match(previous.generation, uuid);
  const operation = j.database + '.operations/' + previous.generation;
  const { value: prior } = readRecord(operation + '/manifest.json');
  // Archived operation manifests use formatted JSON. The journal uses compact JSON.
  assert.equal(digest(prior), previous.journal);
  assert.deepEqual([prior.id, prior.newHash, prior.companions.validation.newHash, prior.database,
    prior.root, prior.sources.root, prior.state], [previous.generation, previous.database, previous.validation,
    j.database, j.root, j.root, 'accepted']);
  const { value: v, hash } = readRecord(operation + '/after-validation');
  assert.equal(hash, previous.validation);
  assert.deepEqual([v.generation, v.database_sha256, v.latest.snapshot_id, v.source_manifest_hash],
    [previous.generation, previous.database, previous.id, digest(prior.sources)]);
  assert.deepEqual(continuity(v), previous.continuity);
  checkListingCount(v.latest.good_postings, previous.count);
  assert.deepEqual(prior.sources.ids, previous.ids);
  assert.equal(previous.ids.at(-1), previous.id);
  assert.equal(prior.sources.files[previous.id + '/' + upload], previous.upload);
  const additions = j.sources.ids.slice(previous.ids.length);
  assert(additions.length > 0);
  for (const key of ['ids', 'allIds']) {
    assert.deepEqual(j.sources[key], [...prior.sources[key], ...additions]);
  }
  assert.deepEqual(j.sources.skipped, prior.sources.skipped);
  const retained = Object.fromEntries(Object.entries(j.sources.files)
    .filter(([key]) => !additions.includes(key.split('/')[0])));
  assert.deepEqual(retained, prior.sources.files);
  return additions;
}

function verifyAppend(root, previous, j, count, recovery) {
  const additions = priorInventory(j, previous);
  assert.equal(j.kind, 'update');
  assert(additions[0] > previous.id && j.id !== previous.generation);
  assert.notEqual(j.newHash, previous.database);
  if (additions.length === 1) {
    assert.equal(j.oldHash, previous.database);
    return;
  }
  // Re-run the pinned proof. A supplied report or simulated history is never sufficient.
  assert(recovery && recovery.root === root && !recovery.simulation, 'Verified recovery required');
  const proof = require('./history-sequence').compareHistory(recovery);
  assert.equal(proof.state, 'RECOVERED', proof.state);
  assert.equal(proof.simulation, false);
  const request = readRecord(recovery.day + '/request.json');
  assert.equal(request.hash, recovery.review.request);
  assert.deepEqual(request.value.base, previous);
  assert.deepEqual(proof.steps.map(s => s.id), additions);
  assert.equal(proof.steps.at(-1).generation, j.id);
  assert.equal(proof.count, count);
  assert.equal(proof.ids, j.sources.ids.length);
}

function checkUpload(dir, dated) {
  const { value } = readRecord(dir + '/gsheet-package-manifest.json');
  const rows = value.filter(r => r.FileName === upload);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Exists, true);
  assert.equal(rows[0].OutputPath, dated + '/' + upload);
}

async function discoverAccepted(root, previous, recovery) {
  assert(previous, 'Prior inventory required');
  idle(root);
  const packages = root + '/data/jobs/gsheet-package';
  const history = root + '/data/jobs/history';
  const db = history + '/jobs-history.duckdb';
  const jp = db + '.history-operation.json';
  const vp = history + '/validation.json';
  const { hash: journal, value: j } = readRecord(jp);
  const { hash: validation, value: v } = readRecord(vp);
  assert.deepEqual([j.version, j.state, j.database, j.root, j.sources.root],
    [1, 'accepted', db, packages, packages]);
  assert.match(j.id, uuid);
  assert.equal(validation, j.companions.validation.newHash);
  assert.deepEqual([v.generation, v.database_sha256, v.source_manifest_hash], [j.id, j.newHash, digest(j.sources)]);
  const ids = j.sources.ids;
  const id = ids.at(-1);
  assert.equal(v.latest.snapshot_id, id);
  const lineage = continuity(v, previous.continuity);
  await regular(db);
  assert.equal(await fileHash(db), j.newHash);
  const { observedAt } = require('../jobs-history');
  for (const entry of fs.readdirSync(packages, { withFileTypes: true })) {
    if (!/^\d/.test(entry.name)) continue;
    if (!entry.isDirectory() || !observedAt(entry.name)) {
      throw Object.assign(Error('Malformed package entry: ' + entry.name), { code: 'MALFORMED_PACKAGE' });
    }
    if (!ids.includes(entry.name) && !j.sources.skipped.some(s => s.packageId === entry.name)) {
      throw Object.assign(Error('Unknown package: ' + entry.name), { code: 'UNKNOWN_PACKAGE' });
    }
  }
  // Rebuild the inventory, including the separate disposition records and their evidence.
  await verifyManifest(j.sources);
  const dir = packages + '/' + id;
  for (const name of names) assert.match(j.sources.files[id + '/' + name], /^[a-f0-9]{64}$/);
  const csv = name => fs.readFileSync(dir + '/' + name, 'utf8');
  const count = parseCsvRecords(csv(upload)).rows.length;
  checkListingCount(v.latest.good_postings, count);
  // The parser trims the document. An empty record preserves spaces in the final field.
  const [start] = parseCsvRecords(csv('00_start_here.csv') + '\n,').rows;
  checkListingCount(start?.['Good Documentation Jobs Count'], count);
  const alias = packages + '/latest';
  directory(alias);
  checkUpload(dir, dir);
  checkUpload(alias, dir);
  const hash = j.sources.files[id + '/' + upload];
  assert.equal(file(alias + '/' + upload).sha256, hash);
  verifyAppend(root, previous, j, count, recovery);
  assert.equal(file(jp).sha256, journal);
  assert.equal(file(vp).sha256, validation);
  idle(root);
  return { id, generation: j.id, database: j.newHash, journal, validation, count,
    continuity: lineage, ids, upload: hash };
}

function selected(root) {
  const { m, ref } = require('./readers').head(require('./settings').settings(root));
  return { id: m.id, generation: m.generation, journal: m.journal, upload: m.upload, ref };
}

async function recordedPublished(root, site) {
  const { settings, pinned } = require('./settings');
  const c = settings(root);
  const config = pinned(c.baseline);
  assert.equal(config.producer, root);
  const pin = { reference: config.production.receipt, sha256: config.production.sha256 };
  const receipt = pinned(pin);
  const { production } = await import(site + '/scripts/publication/shadow.mjs');
  // Check the receipt and event chain offline. No observation of the current deployment.
  const observation = await production(config, {
    offlineTest: true,
    target: { accountId: receipt.accountId, worker: receipt.worker },
    deployment: async () => ({
      id: receipt.deploymentId,
      versions: [{ version_id: receipt.versionId, percentage: receipt.trafficPercent }],
    }),
  });
  return { id: observation.packageId, generation: receipt.historyGeneration, ref: pin,
    recordedAt: observation.recordedAt, attemptHead: observation.attemptHeadSha256 };
}

async function checkSite(root, site) {
  const { discover } = await import(site + '/scripts/publication/shadow.mjs');
  const s = await discover(root);
  assert(s.unaccepted.every(x => x.state === 'excluded'), 'Unaccepted Site inventory');
  return { id: s.packageId, generation: s.generation, database: s.databaseSha256,
    journal: s.journalSha256, validation: s.validationSha256, count: s.listingCount,
    ids: s.acceptedIds, upload: s.sourceHashes[upload], sources: s.sourceHashes, excluded: s.unaccepted };
}

async function checkHandoff(site, delivery, observed) {
  const { verifyHandoff } = require(site + '/scripts/publication/trusted-verifier/publication-handoff-verify.js');
  const m = await verifyHandoff(delivery);
  assert.deepEqual([m.packageId, m.history.generation, m.history.databaseSha256, m.listingCount],
    [observed.id, observed.generation, observed.database, observed.count]);
  const hash = key => m.artifacts[key].sha256;
  assert.equal(hash('private/history-journal.json'), observed.journal);
  assert.equal(hash('private/history-validation.json'), observed.validation);
  for (const name of names) {
    assert.equal(hash((name === upload ? 'consumer/' : 'private/') + name), observed.sources[name]);
  }
  return { id: m.packageId, generation: m.history.generation, handoffId: m.handoffId, contentKey: m.contentKey };
}

// Trusted local code paths only. Compare snapshots even when legacy single-append admission
// cannot describe a recovered sequence. A hold never substitutes one observation for another.
async function compareEditions({ root, site, previous, recovery, delivery }) {
  const report = { comparisonOnly: true, state: 'HOLD', failures: {} };
  async function observe(name, read) {
    try {
      report[name] = await read();
    } catch (err) {
      report.failures[name] = err.code || err.name;
    }
  }
  await observe('accepted', () => discoverAccepted(root, previous, recovery));
  await observe('discovery', () => require('./admission').discover(root, site));
  await observe('site', () => checkSite(root, site));
  await observe('handoff', () => checkHandoff(site, delivery, report.site));
  await observe('selected', () => selected(root));
  await observe('recordedPublished', () => recordedPublished(root, site));
  if (report.accepted && report.discovery && report.site) {
    await observe('agreement', () => {
      const accepted = report.accepted;
      assert.deepEqual(report.discovery, accepted);
      for (const key of ['id', 'generation', 'database', 'journal', 'validation', 'count', 'ids', 'upload']) {
        assert.deepEqual(report.site[key], accepted[key], 'Site disagrees on ' + key);
      }
      const journal = readRecord(root + '/data/jobs/history/jobs-history.duckdb.history-operation.json');
      assert.equal(journal.hash, accepted.journal);
      for (const name of names) {
        assert.equal(report.site.sources[name], journal.value.sources.files[accepted.id + '/' + name]);
      }
      idle(root);
      return true;
    });
  }
  if (report.agreement && !Object.keys(report.failures).length) report.state = 'COMPARED';
  return report;
}

module.exports = { discoverAccepted, compareEditions };
