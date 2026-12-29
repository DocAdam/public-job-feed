'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { file, json, present, record, directory } = require('../fixture-trend-contract');
const { syncDirectory } = require('../cooperative-claim');
const { profile, policyFor, pinned } = require('./settings');
const { idle, accepted, discover, backup } = require('./admission');
const { baseline, reference, preview, checkCandidate } = require('./website');
const { captureHandoff, verifyHandoff } = require('../publication-handoff');
const readers = require('./readers');
const paths = require('./edition-paths');
const clock = () => new Date().toISOString();
const chicago = (t) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(t));
function version(root) {
  const git = (...args) =>
    execFileSync('/usr/bin/git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  assert.equal(
    git(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      'src',
      'launchers',
      'package.json',
      'package-lock.json',
      'verified-readers.json',
      'scripts',
      'dist',
      'wrangler.toml',
    ),
    '',
    'Integrate and qualify runtime changes first',
  );
  return git('rev-parse', 'HEAD');
}
function persistent(root) {
  for (const n of [
    'catalogs/catalog-manifest.json',
    'catalogs/crawl/crawl-queue.json',
    'jobs/state/board-state.json',
    'jobs/index/batch-index.json',
    'jobs/index/board-latest-fetch.json',
  ]) {
    const p = root + '/data/' + n;
    file(p);
    assert(fs.statSync(p).size > 2, 'Missing persistent state: ' + p);
  }
  const batches = root + '/data/jobs/batches';
  directory(batches);
  assert(fs.readdirSync(batches).length);
}
function plan({ today, action, days, base, published, declined = false }) {
  const last = days.at(-1);
  assert(!last || last.day <= today, 'Clock or day order conflict');
  assert(!days.slice(0, -1).some((d) => !d.done && !d.recovered), 'Earlier request needs recovery');
  assert(base.id >= published, 'History behind publication');
  if (last?.recovered)
    assert(last.packageId === published && base.id === published && last.generation === base.generation,
      'Recovered edition differs from the publication baseline');
  if (last && !last.done && !last.recovered) return action === 'recover' ? 'RESUME' : 'RECOVERY_REQUIRED';
  if (base.id > published && (last?.packageId !== base.id || last.generation !== base.generation))
    return 'RECOVERY_REQUIRED';
  if (declined) {
    assert(last?.done && base.id > published, 'Decline conflicts with publication');
    assert(base.id.slice(0, 8) <= today.replaceAll('-', ''), 'Future package');
    return 'PUBLICATION_DECLINED';
  }
  // Publication can only supervise the last completed daily candidate.
  // Do not replace it at midnight while its publication is still under review.
  if (base.id > published) {
    assert(base.id.slice(0, 8) <= today.replaceAll('-', ''), 'Future package');
    return 'QUALITY_REVIEW_REQUIRED';
  }
  if (action === 'recover') return 'NOTHING_PENDING';
  if (last?.day === today || base.id.slice(0, 8) === today.replaceAll('-', '')) return 'DUPLICATE';
  assert(base.id.slice(0, 8) < today.replaceAll('-', ''), 'Future package');
  return 'COLLECT';
}
function days(state, { verifyChain = false } = {}) {
  let parent = null;
  return fs
    .readdirSync(state)
    .filter((n) => /^\d{4}-\d\d-\d\d$/.test(n))
    .sort()
    .map((day) => {
      const dir = state + '/' + day;
      directory(dir);
      // Recovered publications have no ordinary completion or new policy audit.
      // Carry the last completed audit forward without claiming a new one.
      const recovered = require('./published-recovery').load(dir);
      if (recovered) {
        const { id: packageId, generation } = recovered.proof.current;
        if (verifyChain) assert.equal(parent, recovered.proof.previous.candidate);
        return { dir, day, done: false, recovered, packageId, generation };
      }
      const done = present(dir + '/done.json');
      const d = done ? json(dir + '/done.json') : null;
      if (done) {
        assert.equal(d.request, file(dir + '/request.json').sha256);
        assert.equal(d.candidate, file(dir + '/candidate.json').sha256);
      }
      const saved = done ? json(dir + '/candidate.json') : null;
      if (verifyChain && saved?.audit?.corrections) {
        assert.notEqual(parent, undefined, 'Incomplete correction recovery chain');
        assert.equal(saved.audit.corrections.parent, parent, 'Broken correction recovery chain');
      }
      if (verifyChain) parent = d?.candidate;
      return { dir, day, done, packageId: saved?.packageId, generation: saved?.generation };
    });
}
function ensureSame(p, data) {
  const { sha256 } = present(p) ? file(p) : record(p, data);
  assert.deepEqual(pinned({ reference: p, sha256 }), data);
  return sha256;
}
async function perform(c, action, replacementRef) {
  const { root, state, site } = c;
  idle(root);
  const today = chicago(clock()),
    log = days(state),
    last = log.at(-1);
  if (action === 'maintenance') {
    assert.equal(version(root), c.feedRevision);
    if (last && !last.done) return { state: 'RECOVERY_REQUIRED', dir: last.dir };
    persistent(root);
    const argv = process.argv;
    try {
      process.argv = [
        process.execPath,
        root + '/src/scripts/refresh-job-index.js',
        ...'--dry-run false --budget-minutes 90 --catalog-max-age-hours 24 --due-limit 3000 --catalog-delta-limit 500 --include-known-good false --ashby-limit 500 --greenhouse-limit 1000 --lever-limit 500 --bamboohr-limit 1000 --workday-limit 250 --icims-limit 250'.split(
          ' ',
        ),
      ];
      const report = await require('../../scripts/refresh-job-index').main();
      assert.equal(report.ExitCode, 0);
      return {
        state: 'MAINTENANCE_COMPLETE',
        run: report.RunId,
        status: report.Status,
        warnings: report.Warnings,
      };
    } finally {
      process.argv = argv;
    }
  }
  const revision = version(root),
    siteRevision = version(site);
  assert.equal(revision, c.feedRevision);
  assert.equal(siteRevision, c.siteRevision);
  const initialProfile = action === 'readers' && file(profile(root));
  const activePath = last?.dir + '/attempt.json';
  const active = action === 'status' && last?.done && present(activePath) ? json(activePath) : null;
  const prior = await baseline(active ? { ...c, active } : c, state);
  const base = await discover(root, site);
  if (base.id === prior.receipt.packageId) {
    const m = await verifyHandoff(prior.previous.handoff);
    assert.deepEqual(
      [m.history.generation, m.history.databaseSha256, m.listingCount],
      [base.generation, base.database, base.count],
    );
  }
  if (last?.recovered) {
    const ref = require('./published-recovery').publication(last.recovered.proof, prior, base, today, action);
    assert.deepEqual(await reference(root, base, ref.handoff, ref.deliveryPin), ref);
    assert(['status', 'run', 'recover'].includes(action), 'Recovered release is closed');
  }
  // Both the first marker and each later marker must use the same approved
  // revisions, generation and publication baseline after the cache is copied.
  async function verifySelection(current, approvedProfile, previousHead) {
    const checkRuntime = () => {
      idle(root);
      assert.equal(version(root), revision, 'Feed revision changed');
      assert.equal(version(site), siteRevision, 'Site revision changed');
      assert.deepEqual(file(profile(root)), approvedProfile, 'Reader profile changed');
    };
    checkRuntime();
    assert.deepEqual(await discover(root, site), current, 'Accepted edition changed');
    assert.deepEqual(await baseline(c, state), prior, 'Publication baseline changed');
    if (previousHead) assert.deepEqual(readers.head(c), previousHead, 'Prior selection changed');
    else assert.deepEqual(await reference(root, current, prior.previous.handoff), prior.previous, 'Initial handoff changed');
    checkRuntime();
  }
  if (action === 'readers') {
    assert(!last || last.done, 'Recover the pending refresh first');
    const ref = await reference(root, base, prior.previous.handoff);
    await readers.initialize(c, base, prior, ref, {
      verifyContext: () => verifySelection(base, initialProfile),
    });
    return { state: 'READERS_READY', latest: base.id, generation: base.generation };
  }
  const previous = readers.head(c);
  const { m: previousView, ref: selected } = previous;
  const checkDecline = (observedPrior, view) =>
    require('./decline').verify(c, last, base, observedPrior, view);
  const decline = checkDecline(prior, selected);
  let decision = plan({ today, action, days: log, base, published: prior.receipt.packageId, declined: !!decline });
  if (decision !== 'RESUME' && decision !== 'RECOVERY_REQUIRED')
    assert.deepEqual(
      [previousView.id, previousView.generation, previousView.journal],
      [base.id, base.generation, base.journal],
      'Initialize or reconcile the accepted readers before the next run',
    );
  if (last?.done) {
    const saved = json(last.dir + '/candidate.json');
    assert(
      base.id >= saved.packageId && (base.id !== saved.packageId || base.generation === saved.generation),
      'Regression since last delivery',
    );
    if (base.id === saved.packageId) {
      const ref = await reference(root, base, saved.current.handoff, saved.current.deliveryPin, undefined, decline?.closed);
      assert.deepEqual(ref, saved.current);
    }
  }
  const evidence = () => {
    const { report, ...history } = last?.recovered
      ? require('./published-recovery').history(c, base, last.recovered.proof)
      : require('./evidence').edition(root, base);
    return {
      accepted: base.id,
      selected: previousView.id,
      published: prior.receipt.packageId,
      publicationSource: 'recorded-receipt',
      sheet: null,
      history,
    };
  };
  if (action === 'status') {
    // MISSED_RUN is the legacy attention code. Only the assessment can prove a missed deadline.
    const summary = { ...evidence(), startAssessment: require('./start-status').assess(c) };
    const pending = decision === 'QUALITY_REVIEW_REQUIRED';
    if (replacementRef) assert(pending, 'No pending stage to review');
    if (decline) {
      const wait = chicago(decline.recordedAt) >= today || base.id.slice(0, 8) >= today.replaceAll('-', '');
      return {
        ...summary, state: decision, latest: base.id, dir: last.dir,
        corrections: require('./corrections').report(json(last.dir + '/candidate.json').audit),
        readiness: {
          reviewClosed: true, authority: false, declineSha256: decline.sha256,
          next: !summary.history.backupRun ? 'RECONCILE_BACKUP'
            : wait ? 'WAIT_FOR_LATER_DAY' : 'REVIEW_REPLACEMENT',
        },
      };
    }
    const readiness = pending
      ? await require('./readiness').readiness(c, last, replacementRef)
      : {
          next:
            decision === 'COLLECT'
              ? summary.history.backupRun
                ? 'CHECK_MISSED_START'
                : 'RECONCILE_BACKUP'
              : decision === 'DUPLICATE'
                ? 'NO_COLLECTION'
                : summary.history.state === 'BACKUP_WAIVED' && !last?.done
                  ? 'VERIFY_RECOVERY_HANDOFF'
                  : 'INSPECT_OWNER_AND_REQUEST',
        };
    return {
      ...summary,
      readiness,
      ...(last?.done && last.packageId === base.id
        ? { corrections: require('./corrections').report(json(last.dir + '/candidate.json').audit) }
        : {}),
      state:
        decision === 'COLLECT' ? (summary.history.backupRun ? 'MISSED_RUN' : 'RECOVERY_REQUIRED') : decision,
      latest: base.id,
      published: prior.receipt.packageId,
      dir: last?.dir,
    };
  }
  const replacing = action === 'supersede';
  if (replacing) {
    assert(['QUALITY_REVIEW_REQUIRED', 'PUBLICATION_DECLINED'].includes(decision),
      'No replaceable pending candidate');
    decision = 'COLLECT';
  }
  if (!['COLLECT', 'RESUME'].includes(decision))
    return { state: decision, latest: base.id, published: prior.receipt.packageId, dir: last?.dir };
  const fresh = decision === 'COLLECT',
    dir = fresh ? state + '/' + today : last.dir;
  const requestFile = dir + '/request.json';
  const approvals = readers.watchInputs();
  const policy = policyFor(c, approvals.watch);
  const profileId = file(profile(root));
  const supersession = (observedPrior) =>
    require('./supersession').replacement({
      last,
      today,
      base,
      prior: observedPrior,
      ref: replacementRef,
      decline,
      profileSha256: profileId.sha256,
    });
  const replacement = replacing ? supersession(prior) : null;
  if (fresh) {
    const history = evidence().history;
    if (history.state === 'BACKUP_WAIVED') {
      // replacement() already matched the selected candidate and new owner plan.
      assert(replacement && require('./waived-backup').match(base), 'Require a reviewed replacement');
      await require('./admission').verifyRecoveryPair(c, base);
    } else assert(history.backupRun, 'Reconcile accepted history and backup before collection');
  }
  if (fresh) {
    persistent(root);
    const hold = await require('./capacity').check(c, base);
    if (hold) return hold;
    idle(root);
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDirectory(state);
    record(requestFile, {
      day: today,
      ...(replacing ? { supersession: replacement } : {}),
      at: clock(),
      base,
      revision,
      siteRevision,
      profileId,
      previousReceipt: prior.receiptSha256,
    });
  }
  if (!present(requestFile) && !fs.readdirSync(dir).length && !fresh) {
    const dest = dir + '.empty-' + require('node:crypto').randomUUID();
    fs.renameSync(dir, dest);
    syncDirectory(state);
    return { state: 'UNLAUNCHED', dir: dest };
  }
  const policyFile = dir + '/policy.json';
  const datedPolicy = () => policy.version === 2
    ? { version: 2, registry: c.policy, parent: require('./corrections').prior(c).parent }
    : policy;
  if (present(policyFile)) approvals.watch(policyFile);
  const approved = datedPolicy();
  const policyHash = ensureSame(policyFile, approved);
  approvals.watch(policyFile);
  assert.equal(file(policyFile).sha256, policyHash, 'Dated policy changed');
  const requestHash = file(requestFile).sha256;
  const request = pinned({ reference: requestFile, sha256: requestHash });
  assert.equal(request.day, path.basename(dir));
  assert.deepEqual(
    [request.profileId, request.revision, request.siteRevision, request.previousReceipt],
    [profileId, revision, siteRevision, prior.receiptSha256],
  );
  if (!fresh && !present(dir + '/launch.json')) {
    // Nothing can have launched without a durable intent. Preserve the request.
    assert.deepEqual(base, request.base);
    const dest = dir + '.unlaunched-' + require('node:crypto').randomUUID();
    fs.renameSync(dir, dest);
    syncDirectory(state);
    return { state: 'UNLAUNCHED', dir: dest };
  }
  let verifyLaunch;
  if (fresh) {
    const checkBase = async (owner) => {
      assert.deepEqual(file(profile(root)), profileId);
      assert.deepEqual(await discover(root, site), base);
      assert.equal(chicago(clock()), today, 'Day changed before dispatch');
      persistent(root);
      // Check again under ownership. A refusal must leave launch.json absent.
      const hold = await require('./capacity').check(c, base, owner);
      if (hold) return hold;
      if (replacing) {
        const currentPrior = await baseline(c, state);
        assert.deepEqual(currentPrior, prior);
        assert.deepEqual(checkDecline(currentPrior, readers.head(c).ref), decline);
        assert.deepEqual(supersession(currentPrior), request.supersession);
      }
      assert.deepEqual(file(profile(root)), profileId);
      assert.equal(chicago(clock()), today, 'Day changed during capacity check');
      idle(root, owner);
      const written = record(dir + '/launch.json', { request: requestHash, at: clock() });
      verifyLaunch = readers.pinLaunch(dir, requestHash, written);
    };
    const code = await require('../ordinary-refresh').runOrdinary(
      root + '/launchers/Refresh Job Feed.command',
      [],
      { profile: profileId, request: requestHash, checkBase },
    );
    if (['BACKUP_REQUIRED', 'CAPACITY_REQUIRED', 'PREFLIGHT_REQUIRED'].includes(code?.state)) {
      assert(!present(dir + '/launch.json'));
      return { ...code, dir, action: 'Preserve the unlaunched request for supervised recovery.' };
    }
    assert.equal(code, 0, 'Refresh failed. Preserve the operation evidence.');
    assert(verifyLaunch, 'Missing launch record');
    verifyLaunch(requestHash);
  } else {
    verifyLaunch = readers.pinLaunch(dir, requestHash);
  }
  // Admission independently checks the Job Finder export against the producer record.
  const pins = readers.pinInputs(root, [], approvals);
  const result = await accepted(c, request, requestHash);
  const pair = () => require('./admission').verifyRecoveryPair(c, result.current);
  if (result.waiver) await pair();
  const acceptedHash = ensureSame(dir + '/accepted.json', result);
  const { current, run, audit } = result;
  let archive;
  try {
    archive = await backup(root, current, run);
  } catch (e) {
    return { state: 'BACKUP_REQUIRED', dir, detail: e.message };
  }
  const backupHash = ensureSame(dir + '/backup.json', archive);
  const handoff = dir + '/delivery';
  if (!present(handoff)) {
    assert(!present(dir + '/delivery-pin.json'), 'Reconcile missing delivery');
    assert(
      !fs.readdirSync(dir).some((n) => n.startsWith('.publication-handoff-')),
      'Reconcile incomplete handoff',
    );
    await captureHandoff({
      packageDir: root + '/data/jobs/gsheet-package/' + current.id,
      outputDir: handoff,
      hooks: {
        afterPublish: (target, digest) => paths.recordDelivery(dir, target, digest, current, result.auditPin),
      },
    });
  }
  const ref = await reference(root, current, handoff, paths.deliveryPin(dir), result.auditPin),
    m = await verifyHandoff(handoff);
  assert.equal(m.producer.gitHead, revision);
  const producerFiles = [];
  for (const [n, digest] of Object.entries(m.producer.selectedFileHashes)) {
    assert.equal(path.resolve(root, n), root + '/' + n);
    assert.equal(file(root + '/' + n).sha256, digest);
    producerFiles.push([root + '/' + n, digest]);
  }
  const work = fs.mkdtempSync(dir + '/preview-');
  const candidate = await preview(work, site, prior, ref);
  assert.equal(candidate.generation, current.generation);
  const verifyContext = async () => {
    await verifySelection(current, profileId, previous);
    assert.deepEqual(datedPolicy(), approved, 'Policy chain changed');
  };
  await verifyContext();
  const saved = dir + '/candidate.json';
  if (!present(saved)) record(saved, { ...candidate, work, audit, archive });
  const candidateHash = file(saved).sha256;
  const verifyCandidate = () =>
    checkCandidate(dir, pinned({ reference: saved, sha256: candidateHash }), candidate, audit, archive, { selection: true });
  const files = verifyCandidate();
  const view = await readers.stage(c, dir, current, ref, run, previousView, { pins });
  idle(root);
  if (result.waiver) await pair();
  await readers.commitMarker(c, dir + '/done.json', {
    request: requestHash,
    candidate: candidateHash,
    readers: view,
  }, acceptedHash, pins, { backupHash, verifyCandidate, verifyContext, verifyLaunch, files, producerFiles });
  return {
    state: candidate.state,
    readiness: await require('./readiness').readiness(c, { dir }),
    dir,
    package: current.id,
    rows: current.count,
    comparison: candidate.quality.counts,
    conflicts: audit.conflicts.length,
    ...(audit.corrections ? { corrections: require('./corrections').report(audit) } : {}),
    action: 'Review the candidate and its exceptions before publication.',
  };
}
module.exports = { perform, days, plan, chicago, persistent, version };
