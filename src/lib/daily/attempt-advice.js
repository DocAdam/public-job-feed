'use strict';
// Explain a saved hold only. A notice never supplies release authority.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { file, json, present } = require('../fixture-trend-contract');
const { uuid } = require('../release-evidence');
const { pinned } = require('./settings');
const { version, days } = require('./workflow');
const { idle } = require('./admission');

const manual = {
  uncertainty: 'The attempt evidence is incomplete or conflicting.',
  next: 'Preserve the records for manual review. Do not repeat an operation.',
};
function sameTarget(record, target) {
  assert.equal(record.accountId, target.accountId);
  assert.equal(record.worker, target.worker);
}
// Use the canonical origin for comparison and sampling. Never rewrite the upload record.
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function hostedOrigin(value, version, worker) {
  assert.match(version, uuid);
  assert.match(worker, /^[a-z0-9-]+$/);
  const u = new URL(value);
  assert(value === u.origin || value === u.origin + '/');
  assert.equal(u.protocol, 'https:');
  assert(!u.port && !u.username && !u.password);
  const parts = u.hostname.split('.');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], version.slice(0, 8) + '-' + worker);
  assert.match(parts[0], hostLabel);
  assert.match(parts[1], hostLabel);
  assert.equal(parts.slice(2).join('.'), 'workers.dev');
  return u.origin;
}
function checkHosted(e, upload) {
  assert.equal(e.passed, true);
  assert.equal(e.evidenceMode, 'live');
  assert.equal(e.versionId, upload.versionId);
  if ('worker' in e) assert.equal(e.worker, upload.worker);
  if ('accountId' in e) assert.equal(e.accountId, upload.accountId);
  const origin = hostedOrigin(upload.previewUrl, upload.versionId, upload.worker);
  assert.equal(hostedOrigin(e.url, e.versionId, upload.worker), origin);
}
function readOutput(store, operation, attemptId, e) {
  const p = store + '/recovery/wrangler-' + operation + '-' + attemptId + '.ndjson';
  assert.equal(e.outputReference, p);
  const st = fs.lstatSync(p);
  assert(st.isFile() && st.nlink === 1 && st.size <= 1024 * 1024 && fs.realpathSync(p) === p);
  const bytes = fs.readFileSync(p);
  assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'), e.outputSha256);
  return bytes.toString().trim();
}
function identify(store, attemptId, target, e) {
  sameTarget(e, target);
  assert.equal(e.state, 'uploaded-version-identified');
  assert.match(e.versionId, uuid);
  const uploads = readOutput(store, 'upload', attemptId, e)
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse)
    .filter((x) => x.type === 'version-upload');
  assert.equal(uploads.length, 1);
  if ('account_id' in uploads[0]) assert.equal(uploads[0].account_id, target.accountId);
  assert.equal(uploads[0].worker_name, target.worker);
  assert.equal(uploads[0].version_id, e.versionId);
  assert.equal(uploads[0].preview_url, e.previewUrl);
  // Missing fields can compare equal. Require an actual version URL before giving advice.
  hostedOrigin(e.previewUrl, e.versionId, target.worker);
  return e.versionId;
}
function advice(events, context, scope) {
  const { store, candidate } = scope;
  const { target } = context;
  const [first, build, intent] = events;
  assert.equal(first.state, 'accepted-handoff-verified');
  assert.equal(build.state, 'candidate-build-qualified');
  // A later valid event cannot repair a conflicting identity in the same attempt.
  checkClaims(first.evidence, context);
  checkClaims(build.evidence, context);
  sameTarget(build.evidence, target);
  // The build already names the prior deployment. Check it before any stage can offer advice.
  const { previousDeployment } = build.evidence;
  const traffic = priorTraffic(previousDeployment, scope.published);
  if (!intent)
    return {
      uncertainty: 'Build qualification does not authorize upload.',
      next: 'Check the pre-upload archive and separate upload authority. Do not upload from this notice.',
    };
  assert.equal(intent.state, 'version-upload-intended');
  checkClaims(intent.evidence, context);
  sameTarget(intent.evidence, target);
  let versionId,
    i = 3;
  for (; i < events.length; ++i) {
    const { state, evidence } = events[i];
    if (state === 'upload-outcome-uncertain') {
      assert(evidence && ['upload-outcome-uncertain', 'unresolved'].includes(evidence.state));
      checkClaims(evidence, { ...context, versionId });
      continue;
    }
    if (state !== 'uploaded-version-identified') break;
    const exact = identify(store, context.attemptId, target, evidence);
    assert(!versionId || versionId === exact);
    versionId = exact;
    checkClaims(evidence, { ...context, versionId });
  }
  if (i < events.length) {
    const upload = events[i - 1];
    assert.equal(upload.state, 'uploaded-version-identified');
    const hosted = events[i++];
    assert(versionId && hosted.state === 'hosted-version-verified');
    const e = hosted.evidence;
    checkClaims(e, { ...context, versionId });
    checkHosted(e, upload.evidence);
    assert.equal(e.packageId, candidate.packageId);
    assert.equal(e.listingCount, candidate.listingCount);
    assert.deepEqual(e.hashes, candidate.hashes);
    if (i < events.length) {
      return checkPromotion(events.slice(i), { ...context, versionId, previousDeployment }, scope, traffic);
    }
    return {
      versionId,
      uncertainty: 'Hosted verification does not authorize promotion.',
      next: 'Check the outstanding review and separate promotion authority. Do not promote from this notice.',
    };
  }
  if (versionId)
    return {
      versionId,
      uncertainty: 'Hosted verification is outstanding.',
      next: 'Check hosted content for this exact version, candidate and target.',
    };
  return {
    uncertainty: 'The upload has no verified version.',
    next: 'Preserve the attempt for manual review. Seek the exact response or provider evidence. Never infer a version by time or label.',
  };
}
function checkClaims(e, { target, versionId, attemptId, candidateId }) {
  if ('worker' in e) assert.equal(e.worker, target.worker);
  if ('accountId' in e) assert.equal(e.accountId, target.accountId);
  if ('versionId' in e) assert.equal(e.versionId, versionId);
  if ('attemptId' in e) assert.equal(e.attemptId, attemptId);
  if ('candidateId' in e) assert.equal(e.candidateId, candidateId);
  if ('structuredConflict' in e) assert.equal(e.structuredConflict, false);
  assert.notEqual(e.relation, 'structured-output-conflict');
}
function promotionOutput(e, context, store) {
  const { target, versionId, attemptId } = context;
  assert.equal(e.versionId, versionId);
  assert(!('deploymentId' in e || 'relation' in e || 'versions' in e));
  // A timeout may leave no reference. An empty file also establishes no deployment.
  const text = 'outputReference' in e || 'outputSha256' in e
    ? readOutput(store, 'promotion', attemptId, e)
    : '';
  if (!text) {
    assert(e.structured == null);
    return;
  }
  const deployments = text.split('\n').map(JSON.parse).filter((x) => x.type === 'version-deploy');
  assert.equal(deployments.length, 1);
  const [row] = deployments;
  checkClaims(row, context);
  assert.equal(row.worker_name, target.worker);
  if ('account_id' in row) assert.equal(row.account_id, target.accountId);
  if ('version_id' in row) assert.equal(row.version_id, versionId);
  if ('versions' in row) assert.deepEqual(row.versions, [{ version_id: versionId, percentage: 100 }]);
  assert.match(row.deployment_id, uuid);
  assert.deepEqual(e.structured, { deploymentId: row.deployment_id });
  return row;
}
function checkAttribution(e, expected) {
  if ('attribution' in e)
    assert.equal(e.attribution, expected ? 'structured-result-matched' : 'not-established');
}
// Compare allocations by version. The order in which the reader returns them can vary.
function rememberTraffic(traffic, deploymentId, versions) {
  const allocation = new Map(versions.map((v) => [v.version_id, v.percentage]));
  assert.equal(allocation.size, versions.length);
  if (traffic.has(deploymentId)) assert.deepEqual(traffic.get(deploymentId), allocation);
  else traffic.set(deploymentId, allocation);
}
function priorTraffic(previousDeployment, published = []) {
  const traffic = new Map();
  for (const claim of published) {
    rememberTraffic(traffic, claim.deploymentId, [{ version_id: claim.versionId, percentage: 100 }]);
  }
  if (previousDeployment !== undefined) {
    assert.equal(previousDeployment.id, published[0].deploymentId);
    rememberTraffic(traffic, previousDeployment.id, previousDeployment.versions);
  }
  return traffic;
}
function checkReconciliation(e, expected, context, scope, traffic) {
  assert.equal(e.state, 'reconciliation-required');
  checkAttribution(e, expected);
  if (e.relation === 'unverifiable') {
    assert(!('deploymentId' in e || 'versions' in e));
    return;
  }
  assert(['split', 'previous', 'unexpected'].includes(e.relation));
  assert.match(e.deploymentId, uuid);
  assert(!expected || e.deploymentId === expected);
  const old = context.previousDeployment?.versions[0].version_id;
  const deployment = { id: e.deploymentId, versions: e.versions };
  assert.equal(scope.deploymentRelation(deployment, context.versionId, old), e.relation);
  rememberTraffic(traffic, deployment.id, deployment.versions);
}
function checkPromotion(events, context, scope, traffic = priorTraffic(context.previousDeployment, scope.published)) {
  const { versionId, target } = context;
  // Site observations can omit the target. Every supplied claim must agree with the intent.
  for (const { state, evidence } of events) {
    checkClaims(evidence, context);
    if (state !== 'promotion-outcome-uncertain' || evidence.state !== state)
      assert(!('outputReference' in evidence || 'outputSha256' in evidence || 'structured' in evidence));
  }
  const [intent] = events;
  assert(!('deploymentId' in intent.evidence || 'versions' in intent.evidence || 'relation' in intent.evidence));
  assert.equal(intent.state, 'promotion-intended');
  sameTarget(intent.evidence, target);
  assert.equal(intent.evidence.versionId, versionId);
  for (const claim of scope.published || []) assert.notEqual(claim.versionId, versionId);
  let i = 1, expected;
  const command = events[i];
  if (command?.state === 'promotion-outcome-uncertain' && command.evidence.state === command.state) {
    const output = promotionOutput(command.evidence, context, scope.store);
    if (output) {
      expected = output.deployment_id;
      assert(!traffic.has(expected));
      if (output.versions) rememberTraffic(traffic, expected, output.versions);
    }
    ++i;
  }
  while (events[i]?.state === 'promotion-outcome-uncertain')
    checkReconciliation(events[i++].evidence, expected, context, scope, traffic);
  if (i < events.length) {
    const seen = events[i++];
    assert.equal(seen.state, 'deployment-observed');
    const { deploymentId, versions, relation } = seen.evidence;
    assert.match(deploymentId, uuid);
    assert(!expected || expected === deploymentId);
    checkAttribution(seen.evidence, expected);
    assert.equal(relation, 'expected');
    assert.equal(seen.evidence.state, 'deployment-observed');
    assert.deepEqual(versions, [{ version_id: versionId, percentage: 100 }]);
    rememberTraffic(traffic, deploymentId, versions);
    if (i < events.length) return completion(events, i, scope, versionId, deploymentId);
    return {
      versionId,
      deploymentId,
      uncertainty: 'Observation alone does not prove completion.',
      next: 'Verify the exact deployment identity, 100% traffic and public assets against the approved candidate.',
    };
  }
  return {
    versionId,
    uncertainty: 'The deployment or full traffic assignment is unconfirmed.',
    next: 'Observe only the same account, worker, version and attempt. Hold for manual review if traffic is missing, conflicting or split. Never repeat promotion.',
  };
}
function missingRecord({ chain, attemptId, candidate, dir, prepared, saved }, versionId, deploymentId) {
  if (chain.last.state !== 'publication-completed') return 'completion event';
  const completion = dir + '/completion.json';
  if (!present(completion)) return 'completion record';
  assert.deepEqual(json(completion), chain.last);
  const path = require('node:path');
  const bundle = path.dirname(prepared.options.productionReceipt);
  assert.equal(path.basename(bundle), 'supervised-release-' + saved.packageId);
  assert.equal(fs.realpathSync(bundle), bundle);
  const receipt = bundle + '/production-publication-receipt.json';
  const digest = bundle + '/production-publication-receipt.sha256';
  if (!present(receipt) || !present(digest)) return 'publication receipt';
  file(digest);
  const r = pinned({ reference: receipt, sha256: fs.readFileSync(digest, 'utf8').trim() });
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.recordType, 'observed-production-publication-receipt');
  assert.equal(r.state, 'publication-completed');
  assert.equal(r.trafficPercent, 100);
  assert.equal(r.attemptId, attemptId);
  assert.equal(r.attemptHeadSha256, chain.previous);
  assert.equal(r.versionId, versionId);
  assert.equal(r.deploymentId, deploymentId);
  assert.equal(r.historyGeneration, saved.generation);
  assert.equal(r.previousRelease.receipt.sha256, saved.previousReceipt);
  sameTarget(r, chain.events[1].evidence);
  for (const key of [
    'packageId',
    'handoffId',
    'listingCount',
    'manifestSha256',
    'hashes',
    'candidateId',
    'configSha256',
  ])
    assert.deepEqual(r[key], candidate[key]);
  assert(r.evidence.some((x) => x.reference === completion && x.sha256 === file(completion).sha256));
  const proof = bundle + '/archive-completed-verification.json';
  if (!present(proof)) return 'verified archive record';
  file(proof);
  const a = json(proof);
  assert.equal(a.stage, 'completed');
  assert.equal(a.status, 'PASS');
  assert.equal(a.checks.status, 'PASS');
  assert.match(a.archiveSha256, /^[0-9a-f]{64}$/);
  assert.equal(a.candidateId, candidate.candidateId);
  assert.deepEqual(a.checks.hashes, candidate.hashes);
  const matches = a.checks.chains.filter((x) => x.attemptId === attemptId);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].state, 'publication-completed');
  assert.equal(matches[0].headSha256, chain.previous);
  assert.equal(matches[0].candidateId, candidate.candidateId);
  return 'baseline review and independent archive verification';
}
function completion(events, i, scope, versionId, deploymentId) {
  const { candidate } = scope;
  const verified = events[i++];
  assert.equal(verified.state, 'production-deployment-verified');
  const e = verified.evidence;
  assert.equal(e.deploymentStillMatches, true);
  assert.equal(e.relation, 'expected');
  assert.equal(e.deploymentId, deploymentId);
  assert.equal(e.versionId, versionId);
  assert.equal(e.observedDeployment.id, deploymentId);
  assert.deepEqual(e.observedDeployment.versions, [{ version_id: versionId, percentage: 100 }]);
  const p = e.publicResult;
  assert.equal(p.state, 'public-website-verified');
  assert.equal(p.evidenceMode, 'live');
  assert(
    p.observations.length &&
      p.observations.every(
        (o) =>
          o.passed === true &&
          o.packageId === candidate.packageId &&
          o.listingCount === candidate.listingCount &&
          o.jobsSha256 === candidate.hashes['jobs.json'],
      ),
  );
  if (i < events.length) {
    const done = events[i++];
    assert.equal(done.state, 'publication-completed');
    assert.equal(done.evidence.versionId, versionId);
    assert.equal(done.evidence.deploymentId, deploymentId);
  }
  assert.equal(i, events.length);
  const next = missingRecord(scope, versionId, deploymentId);
  return {
    versionId,
    deploymentId,
    uncertainty: 'Saved observations do not establish current deployment or recovery.',
    next: 'Check the ' + next + '. Preserve the prior baseline pending approval.',
  };
}
function verifyContext(c, config, day, scope) {
  const { chain, store, candidate, prepared, saved, attemptId } = scope;
  const { production } = config;
  assert(!c.deferred.includes(attemptId));
  assert(!present(store + '/.publisher-lock') && fs.readdirSync(store + '/incoming').length === 0);
  const request = json(day.dir + '/request.json');
  assert.equal(saved.state, 'QUALITY_REVIEW_REQUIRED');
  assert.equal(saved.previousReceipt, production.sha256);
  assert.equal(request.previousReceipt, production.sha256);
  assert.equal(request.day, day.day);
  assert.equal(request.revision, c.feedRevision);
  assert.equal(request.siteRevision, c.siteRevision);
  assert.match(saved.packageId, /^\d{8}-\d{4}$/);
  assert.match(saved.handoffId, uuid);
  assert.match(saved.manifestSha256, /^[0-9a-f]{64}$/);
  assert.equal(candidate.schemaVersion, 1);
  const { manifestSha256, sourceHashes, configSha256 } = candidate;
  const identity = JSON.stringify({ manifestSha256, sourceHashes, configSha256 }, null, 2) + '\n';
  assert.equal(
    require('node:crypto').createHash('sha256').update(identity).digest('hex'),
    candidate.candidateId,
  );
  assert.equal(configSha256, config.cloudflare.configSha256);
  assert.equal(configSha256, prepared.config);
  assert.equal(configSha256, file(c.site + '/wrangler.toml').sha256);
  for (const k of ['manifestSha256', 'listingCount', 'packageId', 'handoffId'])
    assert.equal(candidate[k], saved[k]);
  assert.equal(saved.website.receipts.length, 2);
  for (const receipt of saved.website.receipts) assert.deepEqual(candidate.hashes, receipt.hashes);
  assert.equal(Object.keys(candidate.hashes).length, 8);
  for (const [n, h] of Object.entries(sourceHashes)) assert.equal(h, candidate.hashes[n]);
  const [first, build] = chain.events;
  for (const k of ['handoffId', 'manifestSha256', 'approvalId'])
    assert.equal(first.evidence[k], candidate[k]);
  assert.deepEqual(build.evidence.hashes, candidate.hashes);
  const reference = build.evidence.productionReference;
  assert.deepEqual(reference, {
    reference: prepared.options.productionReceipt,
    sha256: prepared.options.productionSha256,
  });
  assert.deepEqual(pinned(reference).observedProductionReceipt, {
    reference: production.receipt,
    sha256: production.sha256,
  });
  let previous = 0;
  for (const event of chain.events) {
    const t = Date.parse(event.recordedAt);
    assert(t >= previous);
    previous = t;
  }
}
async function readAttempt(c, expectedDir) {
  idle(c.root);
  assert.equal(version(c.root), c.feedRevision);
  assert.equal(version(c.site), c.siteRevision);
  const day = days(c.state).at(-1);
  if (expectedDir) assert.equal(day?.dir, expectedDir);
  if (!day?.done || !present(day.dir + '/attempt.json')) return;
  const { attemptId, candidateId } = json(day.dir + '/attempt.json');
  assert.match(attemptId, uuid);
  assert.match(candidateId, /^[0-9a-f]{64}$/);
  const config = pinned(c.baseline);
  assert.equal(config.producer, c.root);
  const baseline = pinned({ reference: config.production.receipt, sha256: config.production.sha256 });
  const target = { accountId: baseline.accountId, worker: baseline.worker };
  // Use only the receipt for the same offline observation as website.baseline.
  // This checks all other claims without opening a release or making a remote request.
  const { production } = await import(c.site + '/scripts/publication/shadow.mjs');
  const { deploymentRelation } = await import(c.site + '/scripts/publication/cloudflare.mjs');
  const observed = await production(config, {
    offlineTest: true,
    target,
    deployment: async () => ({
      id: baseline.deploymentId,
      versions: [{ version_id: baseline.versionId, percentage: baseline.trafficPercent }],
    }),
  });
  assert(
    !observed.incomplete.some(
      (x) =>
        x.attemptId !== attemptId &&
        !(x.state === 'upload-qualified-promotion-deferred' && c.deferred.includes(x.attemptId)),
    ),
  );
  const store = config.b1Store;
  const dir = store + '/attempts/' + attemptId;
  assert.equal(fs.realpathSync(dir), dir);
  const { loadAttempt } = await import(c.site + '/scripts/publication/attempt-read.mjs');
  const chain = await loadAttempt(dir, candidateId, 'supervised-live');
  if (chain.last.state === 'publication-completed') {
    assert(observed.historical.some((x) => x.attemptId === attemptId && x.candidateId === candidateId));
  } else {
    assert(observed.incomplete.some((x) => x.attemptId === attemptId && x.state === chain.last.state));
    assert(!present(day.dir + '/completion.json'));
  }
  const prepared = json(day.dir + '/prepared.json');
  assert.equal(prepared.candidateId, candidateId);
  const candidate = json(store + '/candidates/' + candidateId + '/candidate.json');
  assert.equal(candidate.candidateId, candidateId);
  assert.deepEqual(candidate.hashes, prepared.hashes);
  const saved = json(day.dir + '/candidate.json');
  const published = [baseline, ...observed.historical.filter((x) => x.attemptId !== attemptId)];
  const scope = {
    chain, store, candidate, prepared, saved, attemptId, dir: day.dir, deploymentRelation, published,
  };
  verifyContext(c, config, day, scope);
  const context = { target, attemptId, candidateId };
  const decision = advice(chain.events, context, scope);
  const confirmed = await loadAttempt(dir, candidateId, 'supervised-live');
  assert.equal(confirmed.previous, chain.previous);
  idle(c.root);
  assert(!present(store + '/.publisher-lock'));
  return { chain, context, decision };
}
async function explain(c) {
  try {
    const attempt = await readAttempt(c);
    if (!attempt) return;
    const { context, chain, decision } = attempt;
    return { ...context, lastEvent: chain.last.state, observation: 'recorded', ...decision };
  } catch {
    return manual;
  }
}
module.exports = { explain, readAttempt, hostedOrigin, checkHosted, advice, checkPromotion };
