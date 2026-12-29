'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { file, json, sha } = require('../lib/fixture-trend-contract');
const readers = require('../lib/daily/readers');
const { upload, recordDelivery, deliveryPin } = require('../lib/daily/edition-paths');
const { readerView, put, hash, feed, csv } = require('./fixtures/reader-view');
const priorJSON = '[{"Title":"Prior","RawJobId":"006"}]', priorCSV = 'Title,RawJobId\nPrior,006\n';

// Build the linked release that admission and backup checked before the last wait.
function release(root, current, run, dir) {
  const op = require('node:crypto').randomUUID();
  const ledger = root + '/operation-' + op;
  const report = { RunId: run, OwnershipRelease: { OperationId: op,
    Barrier: root + '/operation.release', Receipt: ledger + '/released.json', RequiresAbsentBarrier: true } };
  const reports = root + '/data/jobs/reports/';
  put(reports + 'refresh-run.json', report);
  put(reports + 'refresh-runs/' + run + '.json', report);
  const save = (name, value) => {
    const p = ledger + '/' + name + '.json';
    put(p, value);
    return file(p);
  };
  const plan = save('daily-plan', { request: hash(dir + '/request.json'), run });
  const closure = save('history-backup-closure', { runId: run, history: 'PASS', backup: 'PASS',
    generation: { id: current.generation, databaseHash: current.database }, after: { journalHash: current.journal } });
  const outputs = { [ledger + '/daily-plan.json']: plan, [ledger + '/history-backup-closure.json']: closure };
  const selection = save('selection-ready', { root, op, id: current.id, run, simulated: false, outputs });
  const owner = { runId: op, kind: 'refresh', ownerPid: process.pid };
  const intent = save('release-intent', { ...owner, selection });
  save('released', { ...owner, intent, requiresAbsentBarrier: true });
  const verify = () => require('../lib/daily/evidence').releasedClosure(root, current, run, report);
  verify();
  return { op, ledger, verify };
}

function fixture(t) {
  const { c, current, run, day, dir, previous, jobs, packages, source, FeedGeneratedAt, Outputs } = readerView(t);
  const { root, state } = c;
  const { id } = current;
  put(readers.titles(root), 'Writer');
  put(jobs + 'history/jobs-history.duckdb', 'fixture database');
  put(jobs + 'history/validation.json', { status: 'passed' });
  put(root + '/src/lib/producer.js', 'checked producer');
  put(jobs + 'consumers/job-finder/latest.json', { schemaVersion: 1, jobs: [{ rawJobId: '007' }],
    source: { inputPath: source + feed, titlePolicyPath: readers.titles(root), titlePolicySha256: sha('Writer'), feedGeneratedAt: FeedGeneratedAt },
    summary: { scannedRows: 1 } });
  put(root + '/data/config/package-user-reviews.json', []);
  put(root + '/data/config/curated-submissions.json', []);
  put(jobs + 'reports/curated-submissions-health.json', {});
  const provenance = state + '/source.txt';
  put(provenance, 'reviewed');
  const url = 'https://example.test/jobs/1';
  put(c.policy.reference, { version: 1, records: [{
    identity: JSON.stringify(['greenhouse', 'example.test', '1']), action: 'invalid-route',
    title: 'Writer', urls: [url], preferred: url, catalogs: [['fixture', 'fixture']],
    reason: 'fixture', reviewedAt: '2026-12-01', expiresAt: '2027-01-01',
    provenance: [{ reference: provenance, sha256: hash(provenance) }],
  }] });
  c.policy.sha256 = hash(c.policy.reference);
  put(root + '/.gdj-daily.json', c);
  const prior = { receipt: { packageId: previous }, receiptSha256: sha('receipt') };
  put(dir + '/request.json', { day, profileId: file(root + '/.gdj-daily.json'), previousReceipt: prior.receiptSha256,
    revision: c.feedRevision, siteRevision: c.siteRevision });
  put(dir + '/launch.json', { request: hash(dir + '/request.json') });
  const audit = { conflicts: [], reviewSha256: sha('checked') };
  const ref = { handoff: dir + '/delivery', reviewSha256: audit.reviewSha256 };
  const target = dir + '/.publication-handoff-example';
  const summaryKey = 'private/url-check-summary.json', csvKey = 'consumer/' + upload;
  const dated = packages + id + '/01_good_documentation_jobs-url-check-summary.json';
  put(dated, { DailyPolicy: audit });
  put(target + '/' + summaryKey, { DailyPolicy: audit });
  put(target + '/' + csvKey, 'Title\nWriter\n');
  const artifacts = { [summaryKey]: file(target + '/' + summaryKey), [csvKey]: file(target + '/' + csvKey) };
  put(target + '/public/jobs.json', 'jobs');
  artifacts['public/jobs.json'] = file(target + '/public/jobs.json');
  put(target + '/handoff.json', { packageId: id, artifacts });
  fs.symlinkSync(path.basename(target), ref.handoff);
  ref.manifestSha256 = hash(target + '/handoff.json');
  recordDelivery(dir, target, ref.manifestSha256, current, { reference: dated, ...file(dated) });
  ref.deliveryPin = deliveryPin(dir);
  const view = state + '/prior', reference = view + '/view.json';
  put(state + '/reader-cache-0/' + feed, priorJSON);
  put(state + '/reader-cache-0/' + csv, priorCSV);
  put(reference, { host: root, id: previous, generation: 'generation-1', view, slot: 0, files: {},
    dates: [{ id: previous }], feed: sha(priorJSON), fire: sha(priorCSV) });
  put(state + '/initial-readers.json', { readers: { reference, sha256: hash(reference) } });
  return { ...release(root, current, run, dir), provenance, c, dir, previous, prior, current, run, audit, ref, Outputs, cache: state + '/reader-cache-1/' };
}

test('daily recovery selects only the checked candidate and installed caches', async t => {
  let f;
  // Simulate Git, prior acceptance, archive, handoff and Site observations. No dispatch.
  t.mock.method(require('node:child_process'), 'execFileSync', (cmd, args, options) => {
    assert.equal(cmd, '/usr/bin/git');
    if (args.includes('status')) return '';
    assert.ok(args.includes('rev-parse'));
    return options.cwd === f.c.root ? f.feedRevision : f.siteRevision;
  });
  const admission = require('../lib/daily/admission');
  t.mock.method(admission, 'discover', async () => f.observedCurrent);
  t.mock.method(admission, 'accepted', async () => {
    f.verify();
    f.duringAdmission?.();
    return { current: f.current, run: f.run, op: f.op, audit: f.audit };
  });
  t.mock.method(admission, 'backup', async () => ({ verified: true }));
  const website = require('../lib/daily/website');
  t.mock.method(website, 'baseline', async () => {
    if (f.duringBaseline && fs.readdirSync(f.dir).some(name => name.startsWith('done.json.'))) {
      await new Promise(resolve => setImmediate(resolve));
      assert(!fs.existsSync(f.dir + '/done.json'));
      f.duringBaseline();
    }
    return f.observedPrior;
  });
  t.mock.method(website, 'reference', async () => f.ref);
  t.mock.method(website, 'preview', async work => {
    put(work + '/qa.json', 'comparison');
    for (const label of ['a', 'b']) put(work + '/preview-' + label + '/jobs.json', 'jobs');
    return { manifestSha256: f.ref.manifestSha256, packageId: f.current.id, generation: f.current.generation, current: f.ref, comparison: sha('comparison'),
      website: { receipts: [{ hashes: { 'jobs.json': sha('jobs') } }] }, quality: { counts: {} }, state: 'QUALITY_REVIEW_REQUIRED' };
  });
  t.mock.method(require('../lib/publication-handoff'), 'verifyHandoff', async () =>
    ({ producer: { gitHead: f.c.feedRevision, selectedFileHashes: { 'src/lib/producer.js': sha('checked producer') } } }));
  t.mock.method(require('../lib/daily/readiness'), 'readiness', async () => {
    if (f.failAfter) throw Error('After selection');
    return {};
  });
  const { perform } = require('../lib/daily/workflow');
  const profile = () => f.c.root + '/.gdj-daily.json';
  const changes = {
    profile: [/Reader profile changed/, () => put(profile(), { ...f.c, feedRevision: 'd'.repeat(40) })],
    replacedProfile: [/Reader profile changed/, () => {
      fs.copyFileSync(profile(), profile() + '.new');
      fs.renameSync(profile() + '.new', profile());
    }],
    feed: [/Feed revision changed/, () => { f.feedRevision = 'd'.repeat(40); }],
    site: [/Site revision changed/, () => { f.siteRevision = 'e'.repeat(40); }],
    baseline: [/Publication baseline changed/, () => { f.observedPrior = { ...f.prior, receiptSha256: sha('drift') }; }],
    generation: [/Accepted edition changed/, () => { f.observedCurrent = { ...f.current, generation: 'other' }; }],
    owner: [/Preserve owner or recovery marker/, () => put(f.c.root + '/operation.lock', 'busy')],
  };
  const cases = {
    unchanged: null,
    changedProducer: /producer.js/,
    addedFile: /Unexpected handoff files/,
    changedJobs: /public[/]jobs.json/,
    missingHandoff: /delivery/,
    missingTarget: /ENOENT/,
    changedCsv: /Delivery content changed/,
    lateDelivery: /Reader inputs changed during verification/,
    missingPin: /delivery-pin.json/,
    missingBackup: /backup.json/,
    requestDuringLaunchRead: /Reader inputs changed during verification/,
    launchDuringSourceCheck: /Reader sources changed before selection: .*launch[.]json/,
    earlyConsumer: /Evidence changed: .*consumers/,
    sourceConsumer: /Changed reader input: .*consumers/,
    lateConsumer: /Reader inputs changed during verification/,
    deliveryLink: /Reader firehose link changed/,
    replacedLink: /Reader sources changed before selection/,
    replacedTarget: /Reader sources changed before selection/,
    lateTarget: /Reader sources changed before selection/,
    lateSourceConsumer: /Reader sources changed before selection/,
    actualJournal: /Changed before selection: .*history-operation\.json/,
    lateJournal: /Reader inputs changed during verification/,
    acceptedJournal: /Changed before selection: .*accepted\.json/,
    stagedConsumer: /Reader input changed/,
    candidate: /Changed before selection: .*candidate.json/,
    JSON: /Changed before selection: .*latest.json/,
    CSV: /Changed before selection: .*latest.csv/,
    interrupt: /Interrupted copy/,
    marker: /Changed before selection: .*candidate.json/,
    request: /Changed before selection: .*request.json/,
    consumer: /Reader input changed/,
    manifest: /Evidence changed/,
    duringHash: /Reader inputs changed during verification/,
    after: /After selection/,
  };
  const scenarios = Object.entries(cases).map(([name, expected]) => ({ name, expected }));
  for (const [input, [expected, change]] of Object.entries(changes)) {
    scenarios.push({ name: input + 'DuringCopy', expected, duringCopy: change });
    scenarios.push({ name: input + 'DuringHash', expected, duringHash: change });
  }
  // Discovery has finished. Change one original while the last baseline check
  // waits. An intact cache must not authorize the switch on its own.
  for (const relative of [
    ...[upload, 'gsheet-package-manifest.json', '00_start_here.csv', 'README_GSHEET_PACKAGE.md',
      '03_top_matches_full.csv', '01_good_documentation_jobs-url-review.csv'].map(n => 'gsheet-package/current/' + n),
    ...[upload, '03_top_matches_full.csv', '00_start_here.csv', 'README_GSHEET_PACKAGE.md']
      .map(n => 'gsheet-package/previous/' + n),
    'titles', 'public/public-job-feed-latest-summary.json', 'reports/history-backup-only.json',
    'config/package-user-reviews.json', 'config/curated-submissions.json',
    'reports/curated-submissions-health.json', 'reports/refresh-run.json', 'reports/refresh-runs/current.json',
    'gsheet-package/latest/' + upload, 'gsheet-package/latest/gsheet-package-manifest.json',
    'history/validation.json', 'history/jobs-history.duckdb', 'reports/refresh-output-validation.json',
  ]) {
    scenarios.push({ name: 'changed during final baseline - ' + relative,
      expected: /Reader sources changed before selection/, relative });
  }
  // A coherent replacement can pass a fresh release check. Selection needs
  // the exact records that passed admission, including their original identities.
  function replace(name) {
    fs.copyFileSync(name, name + '.replacement');
    fs.renameSync(name + '.replacement', name);
  }
  const approvalChanges = {
    missingReceipt: () => fs.renameSync(f.ledger + '/released.json', f.ledger + '/preserved.json'),
    replacedReceipt: () => { replace(f.ledger + '/released.json'); f.verify(); },
    newOwner: () => {
      const intent = f.ledger + '/release-intent.json', receipt = f.ledger + '/released.json';
      const ownerPid = process.pid + 1;
      put(intent, { ...json(intent), ownerPid });
      put(receipt, { ...json(receipt), ownerPid, intent: file(intent) });
      f.verify();
    },
    changedPlan: () => put(f.ledger + '/daily-plan.json', { run: f.run, request: sha('different') }),
    replacedPlan: () => replace(f.ledger + '/daily-plan.json'),
    changedPolicy: () => fs.appendFileSync(f.dir + '/policy.json', ' '),
    replacedPolicy: () => replace(f.dir + '/policy.json'),
    missingPolicy: () => fs.renameSync(f.dir + '/policy.json', f.dir + '/preserved.json'),
    changedProvenance: () => fs.appendFileSync(f.provenance, ' '),
    replacedProvenance: () => replace(f.provenance),
    changedStatus: () => put(f.c.root + '/data/jobs/reports/refresh-job-feed-status.md', 'unexpected'),
    changedRegistry: () => fs.appendFileSync(f.c.policy.reference, ' '),
    replacedRegistry: () => replace(f.c.policy.reference),
    missingRegistry: () => fs.renameSync(f.c.policy.reference, f.c.policy.reference + '.preserved'),
  };
  for (const name of ['released', 'release-intent', 'selection-ready', 'history-backup-closure',
    'recovery', 'release-failed', 'refresh-complete'])
    approvalChanges[name] = () => put(f.ledger + '/' + name + '.json', { runId: 'different' });
  for (const [name, change] of Object.entries(approvalChanges)) {
    for (const when of ['duringBaseline', 'duringCopy']) {
      scenarios.push({ name: 'approval ' + name + ' ' + when, [when]: change,
        expected: /Reader sources changed|Release .*changed|Evidence changed|ENOENT/ });
    }
  }
  scenarios.push({ name: 'approval replacement during admission', duringAdmission: approvalChanges.newOwner,
    expected: /Reader sources changed/ });
  const launch = () => f.dir + '/launch.json';
  const wrongLaunch = () => put(launch(), { request: sha('another request') });
  const missingLaunch = () => fs.renameSync(launch(), launch() + '.saved');
  const changedLaunch = () => put(launch(), { ...json(launch()), at: '2026-12-18T13:45:00Z' });
  const replacedLaunch = () => {
    fs.copyFileSync(launch(), launch() + '.new');
    fs.renameSync(launch() + '.new', launch());
  };
  for (const change of [wrongLaunch, missingLaunch, changedLaunch, replacedLaunch]) {
    scenarios.push({ name: change.name + ' during final baseline', duringBaseline: change,
      expected: /Reader inputs changed|Launch record changed|ENOENT.*launch[.]json/ });
    scenarios.push({ name: change.name + ' during copy', duringCopy: change,
      expected: /Changed before selection: .*launch[.]json|Launch record changed|ENOENT.*launch[.]json/ });
  }
  for (const { name, expected, duringCopy, duringHash, duringBaseline, duringAdmission, relative } of scenarios) {
    await t.test(name, async t => {
      f = fixture(t);
      f.duringAdmission = duringAdmission;
      if (duringBaseline) f.duringBaseline = () => {
        duringBaseline();
        f.changed = true;
      };
      if (relative) {
        const part = relative.replace('/current/', '/' + f.current.id + '/').replace('/previous/', '/' + f.previous + '/');
        const source = relative === 'titles' ? readers.titles(f.c.root) :
          path.join(f.c.root, 'data', part.startsWith('config/') ? '' : 'jobs', part.replace('current.json', f.run + '.json'));
        f.duringBaseline = () => {
          if (relative === 'reports/history-backup-only.json') {
            assert(!fs.existsSync(source));
            put(source, {});
          } else {
            const old = hash(source);
            if (relative === 'titles') put(source, 'writer');
            else fs.appendFileSync(source, 'X');
            assert.notEqual(hash(source), old);
          }
          f.changed = true;
        };
      }
      f.observedPrior = f.prior;
      f.observedCurrent = f.current;
      f.feedRevision = f.c.feedRevision;
      f.siteRevision = f.c.siteRevision;
      f.failAfter = name === 'after';
      const rename = fs.renameSync, open = fs.openSync;
      if (name === 'launchDuringSourceCheck') {
        let checking = false;
        f.duringBaseline = () => { checking = true; };
        const readlink = fs.readlinkSync;
        t.mock.method(fs, 'readlinkSync', (fileName, ...args) => {
          if (checking && fileName === link && !injected) {
            injected = true;
            fs.appendFileSync(launch(), ' ');
          }
          return readlink(fileName, ...args);
        });
      }
      const saved = f.dir + '/candidate.json', done = f.dir + '/done.json';
      const seed = f.c.state + '/initial-readers.json', prior = file(seed);
      const request = file(f.dir + '/request.json');
      const consumer = '/data/jobs/consumers/job-finder/latest.json';
      const link = f.c.root + '/data/jobs/gsheet-package/latest/06_full_firehose.csv';
      const target = f.c.root + '/data/jobs/public/' + csv;
      const journal = f.c.root + '/data/jobs/history/jobs-history.duckdb.history-operation.json';
      const staged = () => f.dir + '/' + fs.readdirSync(f.dir).find(n => n.startsWith('view-'));
      let original, injected = false, preparing = false;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (name === 'sourceConsumer' && to.endsWith('/data/config/job-titles.md')) {
          original = hash(saved);
          const source = f.c.root + consumer;
          const payload = json(source);
          payload.jobs[0].rawJobId = '006';
          put(source, payload);
        }
        if (to === f.cache + csv) {
          original = hash(saved);
          duringCopy?.();
          if (name === 'acceptedJournal') {
            const path = f.dir + '/accepted.json';
            const accepted = json(path);
            accepted.current.journal = sha('different journal');
            put(path, accepted);
          }
          if (name === 'stagedConsumer') {
            const path = staged() + consumer;
            const payload = json(path);
            assert.equal(payload.jobs[0].rawJobId, '007');
            payload.jobs[0].rawJobId = '006';
            put(path, payload);
          }
          assert.equal(readers.head(f.c).m.id, f.previous);
          if (name === 'interrupt') throw Error('Interrupted copy');
          if (name === 'JSON') fs.appendFileSync(f.cache + feed, ' ');
          if (name === 'candidate') fs.appendFileSync(saved, ' ');
        }
        rename(from, to);
        if (name === 'CSV' && to === f.cache + csv) fs.appendFileSync(to, ' ');
      });
      t.mock.method(fs, 'openSync', (fileName, flags, ...args) => {
        if (name === 'requestDuringLaunchRead' && preparing && fileName === launch() && !injected) {
          injected = true;
          fs.appendFileSync(f.dir + '/request.json', ' ');
        }
        if (name === 'earlyConsumer' && fileName === saved && fs.existsSync(saved) && !injected) {
          injected = true;
          original = hash(saved);
          const source = f.c.root + consumer;
          const payload = json(source);
          assert.equal(payload.jobs[0].rawJobId, '007');
          payload.jobs[0].rawJobId = '006';
          put(source, payload);
        }
        if (flags === 'wx' && fileName.startsWith(done + '.')) {
          preparing = true;
          const handoff = f.ref.handoff;
          if (name === 'changedProducer') fs.appendFileSync(f.c.root + '/src/lib/producer.js', 'X');
          if (name === 'addedFile') put(handoff + '/public/other.json', {});
          if (name === 'changedJobs') fs.appendFileSync(handoff + '/public/jobs.json', 'X');
          if (name === 'changedCsv') fs.appendFileSync(handoff + '/consumer/' + upload, 'X');
          if (name === 'missingHandoff') fs.renameSync(handoff, handoff + '.removed');
          if (name === 'missingTarget') fs.renameSync(fs.realpathSync(handoff), f.dir + '/removed');
          if (name === 'missingPin') fs.renameSync(f.dir + '/delivery-pin.json', f.dir + '/saved-pin');
          if (name === 'missingBackup') fs.renameSync(f.dir + '/backup.json', f.dir + '/saved-backup');
          if (name === 'deliveryLink' || name === 'replacedLink') {
            assert.equal(fs.readlinkSync(link), target);
            fs.symlinkSync(name === 'deliveryLink' ? f.c.state + '/reader-cache-0/' + csv : target, link + '.new');
            fs.renameSync(link + '.new', link);
          }
          if (name === 'replacedTarget') {
            fs.copyFileSync(target, target + '.new');
            fs.renameSync(target + '.new', target);
          }
          if (name === 'actualJournal') {
            assert.equal(hash(journal), f.current.journal);
            put(journal, { ...json(journal), state: 'incomplete' });
          }
          const view = staged();
          if (name === 'marker') fs.appendFileSync(saved, ' ');
          if (name === 'request') fs.appendFileSync(f.dir + '/request.json', ' ');
          if (name === 'consumer') fs.appendFileSync(view + consumer, ' ');
          if (name === 'manifest') fs.appendFileSync(view + '/view.json', ' ');
        }
        if (preparing && name === 'lateDelivery' && fileName === staged() + '/view.json'
          && typeof flags === 'number' && !fs.existsSync(done)) {
          fs.appendFileSync(f.ref.handoff + '/consumer/' + upload, 'X');
        }
        if (preparing && name === 'lateConsumer' && fileName === staged() + '/view.json'
          && typeof flags === 'number' && !fs.existsSync(done)) {
          fs.appendFileSync(staged() + consumer, ' ');
        }
        if (preparing && fileName === f.cache + csv) {
          duringHash?.();
          if (name === 'lateJournal') fs.appendFileSync(journal, ' ');
          if (name === 'lateTarget') fs.appendFileSync(target, ' ');
          if (name === 'lateSourceConsumer') fs.appendFileSync(f.c.root + consumer, ' ');
          if (name === 'duringHash') fs.appendFileSync(f.cache + feed, ' ');
        }
        return open(fileName, flags, ...args);
      });
      if (expected) await assert.rejects(perform(f.c, 'recover'), expected);
      else assert.equal((await perform(f.c, 'recover')).state, 'QUALITY_REVIEW_REQUIRED');
      const selected = !expected || f.failAfter;
      assert.ok(original);
      assert.deepEqual(file(seed), prior);
      if (relative || duringBaseline) assert(f.changed);
      if (name === 'requestDuringLaunchRead' || name === 'launchDuringSourceCheck') assert(injected);
      if (duringCopy || duringHash) assert.deepEqual(file(f.dir + '/request.json'), request);
      assert.equal(fs.existsSync(done), selected);
      assert.equal(json(f.dir + '/accepted.json').current.id, f.current.id);
      if (selected) {
        assert.equal(json(done).candidate, original);
        assert.equal(hash(saved), original);
        assert.equal(json(done).request, hash(f.dir + '/request.json'));
      }
      for (const scope of ['job-finder', 'folder']) {
        const view = await readers.select(f.c.root, scope);
        assert.equal(view.current.id, selected ? f.current.id : f.previous);
        assert.equal(hash(view.feedFile), selected ? f.Outputs[feed] : sha(priorJSON));
        assert.equal(hash(view.fireFile), selected ? f.Outputs[csv] : sha(priorCSV));
        if (selected) assert.equal(json(view.current.root + consumer).jobs[0].rawJobId, '007');
        await view.check();
      }
    });
  }
});
