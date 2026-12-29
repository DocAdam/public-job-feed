'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { join } = path;
const { sha } = require('../../lib/fixture-trend-contract');
module.exports = async function replayController({
  lib,
  tmp,
  clock,
  policyRef,
  baselineRef,
  privateState,
  feed,
  site,
  registry,
  history,
  config,
  policyFixture,
  replayPages,
  recordedFailures,
  cut,
}) {
  const daily = (name) => lib('./daily/' + name);
  const manager = daily('corrections'),
    { evaluate } = daily('policy');
  const primary = 'Apply Link',
    approved = [...replayPages.keys()],
    onDelay = 'REVALIDATE_CORRECTIONS';
  // Substitute the live boundaries. The controller and release gates still use their actual code.
  const { mock } = require('node:test'),
    cp = require('node:child_process');
  const contract = lib('./fixture-trend-contract'),
    { file } = contract;
  // This is a logical interruption test, not a filesystem durability or power-loss test.
  const record = (p, x) => {
    assert(p.startsWith(tmp + '/'));
    fs.writeFileSync(p, JSON.stringify(x) + '\n', { mode: 0o600, flag: 'wx' });
    return file(p);
  };
  const readers = daily('readers'),
    web = daily('website'),
    admit = daily('admission');
  const handoff = lib('./publication-handoff'),
    dailyIndex = lib.resolve('./daily/workflow');
  const checkpoints = [
    'request.json',
    'policy.json',
    'launch.json',
    'collector returned',
    'accepted.json',
    'backup.json',
    'delivery',
    'preview',
    'candidate.json',
    'reader view',
    'done.json',
  ];
  const scenarioInfo = {
    completedInterruptions: [],
    repeatedCollectors: 0,
    repeatedImports: 0,
  };
  const mkdir = (p) => {
    assert(p.startsWith(tmp + '/'));
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  };
  const save = (p, x) => {
    mkdir(path.dirname(p));
    return { reference: p, sha256: record(p, x).sha256 };
  };
  let sim;
  const stop = (at) => {
    if (sim.stop === at) {
      sim.stop = null;
      throw Error('interrupted at ' + at);
    }
  };
  mock.timers.enable({ apis: ['Date'], now: clock });
  try {
    mock.method(lib('./cooperative-claim'), 'syncDirectory', (p) => assert(p.startsWith(tmp + '/')));
    // Keep the scratch day's writes isolated. Only the read-only registry scope uses the
    // original private base so the candidate's real permission and provenance checks run.
    const settings = daily('settings'),
      realPolicy = settings.policyFor;
    mock.method(settings, 'policyFor', (c) => {
      assert(c.root.startsWith(tmp + '/'));
      assert.deepEqual(c.policy, policyRef);
      return realPolicy({ ...c, state: privateState });
    });
    mock.method(cp, 'execFileSync', (cmd, args, { cwd }) => {
      assert.equal(cmd, '/usr/bin/git');
      assert([sim.c.root, sim.c.site].includes(cwd));
      if (args.includes('status')) return '';
      assert(args.includes('rev-parse'));
      return cwd === sim.c.root ? feed : site;
    });
    mock.method(contract, 'record', (p, x) => {
      assert(p.startsWith(tmp + '/'));
      const v = record(p, x);
      stop(path.basename(p));
      return v;
    });
    mock.method(admit, 'discover', async () => sim.live);
    mock.method(admit, 'accepted', async () => {
      assert.equal(sim.imports, 1, 'No evidence of simulated acceptance');
      manager.validateAudit(registry, sim.audit, history);
      return { current: sim.live, run: sim.run, audit: sim.audit };
    });
    mock.method(admit, 'backup', async () => {
      if (!sim.proof) throw Error('Simulation missing proof');
      return { generation: sim.live.generation, proof: 'synthetic' };
    });
    mock.method(web, 'baseline', async () => sim.prior);
    mock.method(web, 'reference', async (_r, _c, h) => ({
      handoff: h,
      reviewSha256: sim.audit.reviewSha256,
    }));
    mock.method(lib('./daily-history-backup'), 'probeDrive', async () => sim.drive);
    mock.method(daily('capacity'), 'measure', async () => ({ issues: [] }));
    mock.method(daily('evidence'), 'edition', () => ({ backupRun: 'mocked', report: {} }));
    mock.method(readers, 'head', () => ({
      m: fs.existsSync(sim.dir + '/done.json') ? sim.live : sim.base,
    }));
    // This worker cannot create the firehose symlink. Simulate reader inputs
    // alongside staging and selection, and bind each observation to its case.
    mock.method(readers, 'pinInputs', (root) => {
      assert.equal(root, sim.c.root);
      const consumer = join(root, 'data/jobs/consumers/job-finder/latest.json');
      const consumerHash = file(consumer).sha256;
      return {
        consumerHash,
        check() {
          assert.equal(root, sim.c.root);
          assert.equal(file(consumer).sha256, consumerHash);
        },
      };
    });
    mock.method(readers, 'stage', async (c, dir, current, ref, run, previous, { pins }) => {
      assert.equal(c, sim.c);
      assert.equal(dir, sim.dir);
      pins.check();
      sim.stagedPins = pins;
      stop('reader view');
      return { reference: 'mocked', sha256: sha('reader') };
    });
    const marker = (target, x) => {
      record(target + '.scratch', x);
      fs.renameSync(target + '.scratch', target);
    };
    mock.method(readers, 'commitMarker', (c, target, value, acceptedHash, pins) => {
      assert.equal(c, sim.c);
      assert.equal(target, join(sim.dir, 'done.json'));
      assert.equal(acceptedHash, file(join(sim.dir, 'accepted.json')).sha256);
      assert.equal(value.request, file(join(sim.dir, 'request.json')).sha256);
      assert.equal(value.candidate, file(join(sim.dir, 'candidate.json')).sha256);
      assert.equal(pins, sim.stagedPins);
      pins.check();
      marker(target, value);
      stop('done.json');
    });
    mock.method(handoff, 'verifyHandoff', async () => ({
      producer: { gitHead: feed, selectedFileHashes: {} },
      history: { generation: sim.live.generation, databaseSha256: sim.live.database },
      listingCount: sim.live.count,
    }));
    mock.method(handoff, 'captureHandoff', async ({ outputDir }) => {
      assert.equal(outputDir, sim.dir + '/delivery');
      save(outputDir + '/private/url-check-summary.json', { DailyPolicy: sim.audit });
      save(sim.dir + '/delivery-pin.json', { mock: true });
      sim.handoffs++;
      stop('delivery');
    });
    mock.method(lib('./ordinary-refresh'), 'runOrdinary', async (_cmd, _args, run) => {
      sim.calls++;
      if (sim.calls > 1) scenarioInfo.repeatedCollectors++;
      assert.equal(sim.calls, 1, 'Duplicate mock collection');
      if (sim.changed) sim.live = { ...sim.base, generation: 'other producer' };
      if (sim.rolledOver) mock.timers.tick(86400000);
      const hold = await run.checkBase();
      if (hold) return hold;
      if (sim.failure) return sim.failure.code;
      sim.live = sim.next;
      sim.imports++;
      if (sim.imports > 1) scenarioInfo.repeatedImports++;
      stop('collector returned');
      return 0;
    });
    mock.method(web, 'preview', async (work, _s, prior, current) => {
      const files = [
        'jobs.json',
        'manifest.json',
        'publication.json',
        'index.html',
        'data.mjs',
        'app.js',
        'style.css',
        '_headers',
      ];
      const receipt = { hashes: Object.fromEntries(files.map((n) => [n, sha(n)])) };
      for (const label of ['a', 'b']) {
        const dest = join(work, 'preview-' + label);
        mkdir(dest);
        for (const f of files) fs.writeFileSync(join(dest, f), f);
      }
      fs.writeFileSync(join(work, 'qa.json'), 'synthetic');
      stop('preview');
      return {
        packageId: sim.next.id,
        generation: sim.next.generation,
        handoffId: sim.run,
        manifestSha256: sha('mock'),
        current,
        comparison: sha('synthetic'),
        quality: { counts: {} },
        previousReceipt: prior.receiptSha256,
        website: {
          assets: files.map((name) => ({ name, changed: name === 'jobs.json' })),
          receipts: [receipt, receipt],
        },
        state: 'QUALITY_REVIEW_REQUIRED',
      };
    });
    for (const name of ['readiness', 'revalidation']) delete require.cache[lib.resolve('./daily/' + name)];
    delete require.cache[dailyIndex];
    const { perform, chicago } = daily('workflow');
    let seq = 0;
    function prepare(audit, at) {
      const root = join(tmp, 'case-' + ++seq),
        state = root + '-state',
        day = chicago(Date.now());
      mkdir(state);
      const c = {
        root,
        site: root + '-site',
        state,
        feedRevision: feed,
        siteRevision: site,
        policy: policyRef,
        mode: 'supervised',
        version: 1,
        baseline: baselineRef,
      };
      mkdir(c.site);
      save(join(root, 'verified-readers.json'), { format: 'gdj-local-readers/v1' });
      const journal = save(join(root, 'data/jobs/history/jobs-history.duckdb.history-operation.json'), {
        synthetic: true,
      });
      save(join(root, '.gdj-daily.json'), c);
      for (const f of [
        'catalogs/catalog-manifest.json',
        'catalogs/crawl/crawl-queue.json',
        'jobs/state/board-state.json',
        'jobs/index/batch-index.json',
        'jobs/index/board-latest-fetch.json',
        'jobs/batches/sample',
        'jobs/consumers/job-finder/latest.json',
      ])
        save(join(root, 'data', f), { synthetic: true });
      const base = {
        id: cut,
        generation: 'previous',
        database: sha('previous'),
        count: 801,
        journal: sha('previous journal'),
      };
      sim = {
        c,
        dir: join(state, day),
        stop: at,
        base,
        live: base,
        run: 'synthetic-run',
        next: {
          id: day.replaceAll('-', '') + '-0615',
          generation: 'simulated',
          database: sha('next'),
          count: audit.output,
          journal: journal.sha256,
        },
        prior: {
          previous: { handoff: 'historical' },
          receipt: { packageId: cut },
          receiptSha256: config.production.sha256,
        },
        audit: { ...audit, reviewSha256: sha('simulated') },
        calls: 0,
        imports: 0,
        handoffs: 0,
        drive: true,
        proof: true,
      };
      const instance = sim;
      return (command) => {
        sim = instance;
        return perform(c, command);
      };
    }
    for (const [i, at] of checkpoints.entries()) {
      const invoke = prepare(policyFixture.clean, at);
      assert.equal((await invoke('status')).state, 'MISSED_RUN');
      scenarioInfo.missedStart = 'MISSED_RUN';
      await assert.rejects(invoke('run'), /interrupted at/);
      assert.equal(sim.stop, null);
      const before = [sim.calls, sim.imports];
      const candidate = join(sim.dir, 'candidate.json');
      const first = fs.existsSync(candidate) ? file(candidate).sha256 : null;
      if (at === 'launch.json') {
        for (let n = 0; n < 2; n++)
          await assert.rejects(invoke('recover'), /No evidence of simulated acceptance/);
        assert.equal((await invoke('run')).state, 'RECOVERY_REQUIRED');
      } else if (i < 2) {
        assert.equal((await invoke('recover')).state, 'UNLAUNCHED');
        assert.equal((await invoke('recover')).state, 'NOTHING_PENDING');
      } else {
        for (const cmd of ['recover', 'recover', 'run', 'status']) {
          const result = await invoke(cmd);
          assert.equal(result.state, 'QUALITY_REVIEW_REQUIRED');
          if (cmd === 'status') assert.equal(result.readiness.draft.step, 'prepare');
        }
        assert.equal(sim.handoffs, 1);
        if (first) assert.equal(file(candidate).sha256, first);
      }
      assert.deepEqual([sim.calls, sim.imports], before);
      scenarioInfo.completedInterruptions.push(at);
    }
    // Reproduce the recorded exit codes at the ordinary-run boundary before import.
    scenarioInfo.failedStages = [];
    for (const failure of recordedFailures) {
      const invoke = prepare(policyFixture.clean);
      sim.failure = failure;
      await assert.rejects(invoke('run'), /Refresh failed/);
      assert.equal((await invoke('run')).state, 'RECOVERY_REQUIRED');
      await assert.rejects(invoke('recover'), /No evidence of simulated acceptance/);
      assert.deepEqual([sim.calls, sim.imports, sim.handoffs], [1, 0, 0]);
      scenarioInfo.failedStages.push(failure);
    }
    assert.equal(scenarioInfo.failedStages.length, 8);
    // Change the accepted generation between preflight and launch. No collector work may start.
    const changed = prepare(policyFixture.clean);
    sim.changed = true;
    await assert.rejects(changed('run'), /other producer/);
    assert.equal(sim.imports, 0);
    assert(!fs.existsSync(join(sim.dir, 'launch.json')));
    scenarioInfo.changedGeneration = 'blocked before launch';
    const held = prepare(policyFixture.held);
    sim.drive = false;
    assert.equal((await held('run')).state, 'BACKUP_REQUIRED');
    assert.equal(sim.calls, 0);
    sim.drive = true;
    sim.proof = false;
    assert.equal((await held('run')).state, 'BACKUP_REQUIRED');
    sim.proof = true;
    assert.equal((await held('recover')).readiness.next, 'RESOLVE_EXCEPTIONS');
    assert.equal((await held('status')).corrections.reused, 4);
    let mixed;
    {
      // One route was checked 15 minutes earlier than the other four.
      // Build a separate issue-free decision cohort from the same archived pages.
      const shifted = structuredClone(policyFixture.base);
      const checkedAt = new Date(clock - 900000).toISOString();
      shifted.context.observations.get(approved[0]).checkedAt = checkedAt;
      shifted.checks.find((r) => r[primary] === approved[0]).UrlCheckCheckedAt = checkedAt;
      const cohort = evaluate(shifted).audit;
      assert.equal(cohort.conflicts.length, 0);
      mixed = prepare(cohort);
      assert.equal((await mixed('run')).readiness.draft.step, 'prepare');
    }
    const clear = prepare(policyFixture.clean),
      cleanDay = await clear('run');
    assert.equal(cleanDay.readiness.draft.step, 'prepare');
    assert.equal(cleanDay.readiness.authority, false);
    const refreshed = [];
    const recheck = async (invoke, n) => {
      const beforeStatus = await invoke('status');
      assert.equal(beforeStatus.readiness.staleRoutes, n);
      const name = join(sim.dir, 'candidate.json'),
        before = file(name).sha256;
      const request = () => daily('revalidation').revalidate(sim.c, before);
      const start = refreshed.length;
      const result = await request();
      assert.equal(result.checked, n);
      assert.deepEqual(refreshed.slice(start).sort(), [...approved].slice(0, n).sort());
      assert.equal((await request()).checked, 0);
      assert.equal(refreshed.length, start + n);
      assert.equal(file(name).sha256, before);
      assert.deepEqual([sim.calls, sim.imports, sim.handoffs], [1, 1, 1]);
      const ready = (await invoke('status')).readiness;
      assert.equal(ready.draft.step, 'prepare');
      assert.equal(ready.authority, false);
    };
    {
      // Only HTTP is replaced. Parse the five saved employer pages with the code under test.
      const observer = daily('correction-evidence'),
        realCollection = observer.collection;
      mock.method(observer, 'collection', (r) =>
        realCollection(
          r,
          async (url, options) => {
            assert(replayPages.has(url), 'Attempted an unexpected employer request');
            refreshed.push(url);
            options.captureEvidence(replayPages.get(url), true);
            return {
              checkedAt: new Date(Date.now()).toISOString(),
              status: 'Good',
              httpStatus: 200,
              reasonCode: 'POSTING_ROUTE',
              finalUrl: url,
            };
          },
          () => Date.now(),
          async () => {},
        ),
      );
      mock.timers.tick(2700001);
      await recheck(mixed, 1);
      mock.timers.tick(900000);
    }
    scenarioInfo.delayed = (await clear('status')).readiness.next;
    assert.equal(scenarioInfo.delayed, onDelay);
    {
      await recheck(clear, 5);
      scenarioInfo.revalidated = {
        oneStale: 1,
        allStale: 5,
        repeat: 0,
        candidateIntact: true,
        draftOnly: true,
      };
    }
    mock.timers.tick(86400000);
    for (const invoke of [clear, held]) {
      assert.equal((await invoke('run')).state, 'QUALITY_REVIEW_REQUIRED');
      assert.equal(
        (await invoke('status')).readiness.next,
        invoke === clear ? onDelay : 'RESOLVE_EXCEPTIONS',
      );
      assert.equal(sim.calls, 1);
      assert.equal(sim.imports, 1);
    }
    const rollover = prepare(policyFixture.clean);
    sim.rolledOver = true;
    await assert.rejects(rollover('run'), /Day changed before dispatch/);
    assert.equal(sim.imports, 0);
    assert(!fs.existsSync(join(sim.dir, 'launch.json')));
    scenarioInfo.rolloverDuringPreflight = 'blocked before launch';
    scenarioInfo.midnight = 'held';
    scenarioInfo.missingDrive = 'stopped before collection';
  } finally {
    mock.timers.reset();
    mock.restoreAll();
    delete require.cache[dailyIndex];
  }
  return scenarioInfo;
};
