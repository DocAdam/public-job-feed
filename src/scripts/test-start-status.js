'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { sha, json, file } = require('../lib/fixture-trend-contract');
const hex = 'a'.repeat(64);
const siteRevision = 'b'.repeat(40), feedRevision = 'a'.repeat(40);
const put = (name, value) => {
  fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  const bytes = JSON.stringify(value) + '\n';
  fs.writeFileSync(name, bytes, { mode: 0o600, flag: 'wx' });
  return { reference: name, sha256: sha(bytes) };
};

// Run the real status entry point with synthetic Git and upstream observations.
if (process.argv[1] === path.join(__dirname, 'gdj-daily.js')) {
  require('node:test').mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T15:00:00Z') });
  const root = process.cwd();
  assert.equal(root, path.resolve(__dirname, '../..'));
  assert.equal(process.argv[3], 'status');
  require('node:child_process').execFileSync = (cmd, args, options) => {
    assert.equal(cmd, '/usr/bin/git');
    if (args.includes('status')) return '';
    assert.ok(args.includes('rev-parse'));
    return options.cwd === root ? feedRevision : siteRevision;
  };
  const base = json(root + '/base.json');
  require('../lib/daily/admission').discover = async () => base;
  require('../lib/daily/website').baseline = async () => ({ receipt: { packageId: base.id }, previous: {} });
  require('../lib/publication-handoff').verifyHandoff = async () => ({
    history: { generation: base.generation, databaseSha256: base.database }, listingCount: base.count,
  });
} else {
  const { test, after } = require('node:test');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'start-status-')));
  after(() => fs.rmSync(home, { recursive: true, force: true }));
  const source = path.resolve(__dirname, '../..');
  const root = home + '/feed', site = home + '/site';
  fs.mkdirSync(site);
  for (const name of ['src', 'launchers', 'verified-readers.json'])
    fs.cpSync(source + '/' + name, root + '/' + name, { recursive: true });
  fs.mkdirSync(root + '/data/config', { recursive: true });
  const maps = require('../lib/work-arrangement').referenceFiles;
  for (const name of maps) fs.copyFileSync(source + '/' + name, root + '/' + name);
  assert.deepEqual(fs.readdirSync(root + '/data/config').sort(), maps.map(name => path.basename(name)).sort());
  fs.symlinkSync(source + '/node_modules', root + '/node_modules');
  const data = require('./fixtures/daily-evidence')();
  const base = { id: data.packageRun, generation: data.journal.id, database: data.journal.newHash, count: 1 };
  put(root + '/base.json', base);
  for (const [name, value] of Object.entries({
    'history/jobs-history.duckdb.history-operation': data.journal,
    'history/validation': data.validation, 'history/daily-backup-state': data.backupState,
    'reports/daily-history-backup': data.historyBackup, 'reports/refresh-run': data.refreshRun,
  })) put(root + '/data/jobs/' + name + '.json', value);
  function fixture() {
    const state = fs.mkdtempSync(home + '/state-');
    const view = state + '/seed';
    const readers = put(view + '/view.json', { ...base, view, host: root, slot: 0 });
    put(state + '/initial-readers.json', { readers });
    return { state, profile: { version: 1, mode: 'supervised', root, site, state, feedRevision, siteRevision } };
  }
  function status(x) {
    const profile = root + '/.gdj-daily.json';
    const before = fs.readdirSync(x.state);
    put(profile, x.profile);
    const fd = fs.openSync(root + '/.gdj-daily.lock', 'a', 0o600);
    let run;
    try {
      run = spawnSync(process.execPath,
        ['--require', './src/scripts/test-start-status.js', 'src/scripts/gdj-daily.js', '3', 'status'],
        { cwd: root, stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8',
          env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TZ: 'America/Chicago' } });
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(profile);
    }
    assert.ok(run.stdout, run.stderr);
    const notice = JSON.parse(run.stdout);
    assert.equal(run.status, notice.exit);
    const added = fs.readdirSync(x.state).filter(n => !before.includes(n));
    assert.equal(added.length, 1);
    assert.match(added[0], /^notice-.*[.]json$/);
    assert.deepEqual(json(x.state + '/' + added[0]), notice);
    return notice;
  }
  test('status distinguishes an absent request from a proven missed start', () => {
    const notice = status(fixture());
    assert.equal(notice.state, 'MISSED_RUN', JSON.stringify(notice));
    assert.equal(notice.exit, 2);
    assert.deepEqual(notice.startAssessment, { state: 'NO_DEADLINE', missed: null });
  });
  function assessment(x) {
    return status(x).startAssessment;
  }
  function reviewDay(day = '2026-12-01', deadline = day + 'T08:00:00-06:00') {
    const scope = { day, deadline, action: 'run', owner: 'operator', authority: randomUUID() };
    const approval = {
      ...scope,
      state: 'approved',
      approvedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2026-12-31T23:59:59Z',
      hold: false,
    };
    const entries = () => ({
      from: day + 'T00:00:00-06:00',
      through: deadline,
      coverage: 'complete',
      records: [],
    });
    const evidence = {
      ...scope,
      requests: entries(),
      launches: entries(),
      owners: entries(),
      operations: entries(),
    };
    return { approval, evidence };
  }
  function evaluate(days, asOf = '2026-12-01T14:00:01Z', change) {
    const x = fixture();
    const approvals = put(
      x.state + '/approved-starts.json',
      days.map((d) => d.approval),
    );
    const observations = put(x.state + '/start-observations.json', {
      asOf,
      days: days.map((d) => d.evidence).filter(Boolean),
    });
    x.profile.startReview = { approvals, observations };
    change?.(x);
    return assessment(x);
  }
  test('Start status requires an approved Chicago deadline and a later observation', () => {
    const d = reviewDay();
    for (const time of ['13:59:59', '14:00:00']) {
      const early = reviewDay();
      const at = '2026-12-01T' + time + 'Z';
      for (const key of ['requests', 'launches', 'owners', 'operations']) early.evidence[key].through = at;
      const verdict = evaluate([early], at).days[0];
      assert.equal(verdict.state, 'BEFORE_DUE');
      assert.equal(verdict.missed, false);
    }
    const late = evaluate([d]);
    assert.equal(late.asOf, '2026-12-01T14:00:01Z');
    assert.equal(late.days[0].state, 'MISSED_START');
    assert.equal(late.days[0].missed, true);
    assert.equal(late.days[0].authority, d.approval.authority);
  });

  test('Start status withholds a miss for mismatched authority, invalid time or incomplete evidence', () => {
    const cases = [
      (d) => {
        d.approval.action = d.evidence.action = 'maintenance';
      },
      (d) => {
        d.approval.state = 'proposed';
      },
      (d) => {
        d.evidence.owner = 'other';
      },
      (d) => {
        d.evidence.authority = randomUUID();
      },
      (d) => {
        d.approval.owner = d.evidence.owner = '';
      },
      (d) => {
        d.approval.expiresAt = '2026-12-01T14:00:00Z';
      },
      (d) => {
        d.approval.approvedAt = '2026-12-01T14:00:01Z';
      },
      (d) => {
        d.approval.day = d.evidence.day = '2026-11-30';
      },
      (d) => {
        d.approval.deadline = d.evidence.deadline = '2026-12-01T08:00:00';
      },
      (d) => {
        d.approval.deadline = d.evidence.deadline = '2026-12-01T08:00:00-05:00';
      },
      (d) => {
        d.evidence.requests.from = '2026-12-01T00:00:01-06:00';
      },
      (d) => {
        d.evidence.launches.through = '2026-12-01T13:59:59Z';
      },
      (d) => {
        delete d.evidence.owners;
      },
      (d) => {
        d.evidence.operations.through = '2026-12-01T14:01:00Z';
      },
    ].map((alter) => {
      const d = reviewDay();
      alter(d);
      return d;
    });
    const result = evaluate([...cases, reviewDay()]);
    assert.equal(result.days.length, cases.length + 1);
    for (const item of result.days.slice(0, -1)) {
      assert.equal(item.state, 'INCOMPLETE');
      assert.equal(item.missed, null);
    }
    assert.equal(result.days.at(-1).missed, true);
    for (const key of ['approvals', 'observations']) {
      const corrupt = evaluate([reviewDay()], undefined, (x) => {
        x.profile.startReview[key].sha256 = hex;
      });
      assert.deepEqual(corrupt, { state: 'INCOMPLETE', missed: null });
    }
  });

  test('Start status separates a hold, deferral and blocked prerequisites from a miss', () => {
    const days = ['02', '03', '04', '05', '06'].map((n) => reviewDay('2026-12-' + n));
    days[0].approval.hold = true;
    for (const [i, reason] of ['LOW_SPACE', 'MISSING_DRIVE', 'FAILED_BACKUP'].entries()) {
      const d = days[i + 1].evidence;
      d.owners.records.push({ at: d.deadline, state: 'BLOCKED', reason });
    }
    const d = days[4].evidence;
    d.owners.records.push({ at: d.deadline, state: 'BUSY', exit: 75 });
    const result = evaluate(days, '2026-12-07T14:00:01Z');
    assert.deepEqual(
      result.days.map((v) => v.state),
      ['OWNER_HOLD', 'BLOCKED', 'BLOCKED', 'BLOCKED', 'DEFERRED'],
    );
    assert.deepEqual(
      result.days.slice(1, 4).map((v) => v.reason),
      ['LOW_SPACE', 'MISSING_DRIVE', 'FAILED_BACKUP'],
    );
    assert(result.days.every((v) => v.missed === null));
  });

  function started(day, time, state = 'STARTED') {
    const d = reviewDay(day);
    const e = d.evidence;
    const request = hex,
      runId = randomUUID(),
      at = day + 'T' + time + '-06:00';
    e.requests.records.push({ at: day + 'T07:30:00-06:00', request });
    e.owners.records.push({ at: day + 'T07:31:00-06:00', state: 'OWNED', runId });
    e.launches.records.push({ at: day + 'T07:32:00-06:00', request, runId });
    e.operations.records.push({ at, runId, state });
    e.operations.through = day + 'T09:00:00-06:00';
    return d;
  }
  test('Start status preserves actual start time, late progress and verified completion', () => {
    const days = [
      started('2026-11-24', '07:59:59'),
      started('2026-11-25', '08:00:00'),
      started('2026-11-26', '08:00:01'),
      started('2026-11-27', '07:59:59', 'STALLED'),
      started('2026-11-28', '08:00:01', 'COMPLETE'),
      started('2026-11-29', '08:00:00', 'COMPLETE'),
    ];
    days[4].evidence.operations.records[0].completion = {
      at: '2026-11-28T08:55:00-06:00',
      request: hex,
      runId: days[4].evidence.operations.records[0].runId,
      verified: true,
    };
    const result = evaluate(days).days;
    assert.deepEqual(
      result.map((v) => v.state),
      ['STARTED', 'STARTED', 'STARTED', 'OVERDUE', 'COMPLETE', 'INCOMPLETE'],
    );
    assert.deepEqual(
      result.map((v) => v.missed),
      [false, false, true, false, true, null],
    );
    assert.equal(result[2].startedAt, '2026-11-26T08:00:01-06:00');
    assert.equal(result[2].runId, days[2].evidence.operations.records[0].runId);
    assert.match(result[3].next, /inspect/i);
  });

  test('Start status refuses incomplete streams, conflicting starts and local requests omitted from review', () => {
    const days = ['11', '12', '13', '14', '15', '16', '17', '18', '19', '20'].map((n) =>
      started('2026-11-' + n, '07:59:59'),
    );
    days[0].evidence.operations.records = [];
    days[1].evidence.operations.records.push({
      ...days[1].evidence.operations.records[0],
      runId: randomUUID(),
    });
    days[2].evidence.launches.records[0].request = 'b'.repeat(64);
    days[3].evidence.owners.records[0].runId = randomUUID();
    days[4].evidence.operations.records[0].at = '2026-11-15T07:00:00-06:00';
    for (const [i, key] of ['requests', 'launches', 'owners', 'operations'].entries()) {
      days[i + 5] = reviewDay(days[i + 5].approval.day);
      days[i + 5].evidence[key].coverage = 'partial';
    }
    days[9] = reviewDay('2026-11-20');
    days[9].evidence.requests.records.push({ request: hex, at: days[9].approval.deadline });
    days.push(reviewDay('2026-12-09')); // A local request is missing from the reviewed inventory.
    const result = evaluate(days, '2026-12-10T12:00:00Z', x => {
      put(x.state + '/2026-12-09/request.json', { day: '2026-12-09' });
    }).days;
    assert.equal(result.length, days.length);
    for (const row of result) {
      assert.equal(row.missed, null, row.day);
      assert.equal(row.state, 'INCOMPLETE');
    }
  });

  test('Start status handles Chicago midnight, clock changes and duplicate observations', () => {
    const midnight = reviewDay('2026-12-01', '2026-12-01T00:00:00-06:00');
    assert.equal(evaluate([midnight, midnight], '2026-12-01T06:00:00Z').days.length, 1);
    assert.equal(evaluate([midnight], '2026-12-01T06:00:00Z').days[0].missed, false);
    assert.equal(evaluate([midnight], '2026-12-01T06:00:00.001Z').days[0].missed, true);
    const spring = (t) => reviewDay('2026-03-08', '2026-03-08T' + t);
    assert.equal(evaluate([spring('02:30:00-06:00')]).days[0].missed, null);
    assert.equal(evaluate([spring('03:00:00-05:00')], '2026-03-08T08:00:01Z').days[0].missed, true);
    for (const offset of ['-05:00', '-06:00']) {
      const d = reviewDay('2026-11-01', '2026-11-01T01:30:00' + offset);
      for (const key of ['requests', 'launches', 'owners', 'operations']) {
        d.evidence[key].from = '2026-11-01T00:00:00-05:00';
        d.evidence[key].through = '2026-11-01T07:00:00Z';
      }
      assert.equal(evaluate([d], '2026-11-01T07:00:00Z').days[0].missed, offset === '-05:00');
    }
    const conflict = structuredClone(midnight);
    conflict.approval.hold = true;
    assert.deepEqual(
      evaluate([midnight, conflict]).days.map((d) => d.missed),
      [null],
    );
  });

  test('Start status cannot report a miss from a stale revision, future review or unprotected file', () => {
    for (const change of [
      (x) => {
        x.profile.feedRevision = '0'.repeat(40);
      },
      (x) => {
        x.profile.siteRevision = '0'.repeat(40);
      },
      (x) => {
        fs.chmodSync(x.profile.startReview.observations.reference, 0o644);
      },
      (x) => {
        fs.linkSync(x.profile.startReview.approvals.reference, x.state + '/another-link');
      },
    ]) {
      const result = evaluate([reviewDay()], undefined, change);
      assert.equal(result.missed, null);
      assert.equal(result.state, 'INCOMPLETE');
    }
    assert.equal(evaluate([reviewDay()], '2100-01-01T00:00:00Z').state, 'INCOMPLETE');
  });

  test('Start status keeps late work visible across missing days and partial coverage', () => {
    const first = reviewDay('2026-11-23');
    delete first.evidence;
    const late = started('2026-11-24', '08:00:01');
    late.evidence.launches.through = '2026-11-24T07:59:59-06:00';
    const result = evaluate([first, late, reviewDay('2026-11-25')]).days;
    assert.deepEqual(
      result.map((d) => d.missed),
      [null, null, true],
    );
    assert.equal(result[1].state, 'INCOMPLETE');
    assert.equal(result[1].startedAt, '2026-11-24T08:00:01-06:00');
    assert.match(result[1].next, /inspect/i);
  });


  test('a conflict for the same deadline cannot split into two incidents', () => {
    const d = reviewDay();
    const held = structuredClone(d);
    held.evidence.deadline = held.approval.deadline = '2026-12-01T08:00:00.000-06:00';
    held.approval.hold = true;
    const result = evaluate([d, held]);
    assert.deepEqual(result.days.map(v => v.missed), [null]);
  });

  test('an owner deferral cannot emit a deadline verdict', () => {
    const x = fixture();
    const lock = root + '/operation.lock';
    const pin = put(lock, { owner: 'fixture' });
    try {
      const notice = status(x);
      assert.equal(notice.exit, 75);
      assert.equal(notice.state, 'DEFERRED');
      assert.equal(notice.startAssessment.missed, null);
      assert.equal(sha(fs.readFileSync(lock)), pin.sha256);
    } finally {
      fs.unlinkSync(lock);
    }
  });

  function localStart({ acceptedRun, reportRun, savedAt, observedAt = '08:00:01', missing, pending, saveRun } = {}) {
    const day = '2026-11-25';
    const d = started(day, observedAt, pending ? 'STARTED' : 'COMPLETE');
    const e = d.evidence;
    const operation = e.operations.records[0];
    const run = acceptedRun ?? operation.runId;
    // The test feed retains earlier ledgers. Give each approved request its own identity.
    const local = { day, at: e.requests.records[0].at, authority: d.approval.authority };
    const request = sha(JSON.stringify(local) + '\n');
    e.requests.records[0].request = e.launches.records[0].request = request;
    if (!pending) {
      operation.completion = { at: day + 'T08:55:00-06:00', request, runId: operation.runId, verified: true };
    }
    return evaluate([d], undefined, x => {
      const dir = x.state + '/' + day;
      put(dir + '/request.json', local);
      put(dir + '/launch.json', { request, at: e.launches.records[0].at });
      if (saveRun) return saveRun({ dir, run, operation, request });
      if (!pending) put(dir + '/accepted.json', { run });
      if (!missing) put(root + '/data/jobs/reports/refresh-runs/' + run + '.json', {
        RunId: reportRun ?? run, StartedAt: savedAt ?? operation.at,
      });
    }).days[0];
  }

  function ordinaryStart(before, observedAt, change, pending = false) {
    return localStart({ observedAt, pending, saveRun({ dir, run, operation, request }) {
      const op = randomUUID();
      const ledger = root + '/operation-' + op;
      const reports = root + '/data/jobs/reports/';
      const report = reports + 'refresh-runs/' + run + '.json';
      const saved = { RunId: run, StartedAt: '2026-11-25T' + before + '-06:00', OwnershipRelease: { OperationId: op } };
      put(report, saved);
      const outputs = { [report]: file(report) };
      // The rolling files can belong to a later run. Keep only their historical identities.
      for (const name of ['refresh-run.json', 'refresh-job-feed-status.md']) {
        put(ledger + '/' + name, saved);
        outputs[reports + name] = file(ledger + '/' + name);
      }
      const records = {
        accepted: { run, op }, terminal: { runId: run, outputs }, ledger, report, saved, request,
      };
      change?.(records);
      if (!pending) put(dir + '/accepted.json', records.accepted);
      if (records.terminal) put(ledger + '/refresh-complete.json', records.terminal);
      if (before !== observedAt) fs.writeFileSync(report, JSON.stringify({ ...saved, StartedAt: operation.at }) + '\n');
    } });
  }

  test('the ordinary terminal record must agree with the per-run report on either side of the deadline', () => {
    for (const [before, after] of [['07:59:00', '08:01:00'], ['08:01:00', '07:59:00']]) {
      const conflict = ordinaryStart(before, after);
      assert.deepEqual([conflict.state, conflict.missed], ['INCOMPLETE', null]);
    }
    for (const time of ['07:59:00', '08:00:00', '08:01:00']) {
      const match = ordinaryStart(time, time);
      assert.deepEqual([match.state, match.missed], ['COMPLETE', time === '08:01:00']);
    }
  });

  test('removing both owner links cannot hide a retained start before or after acceptance', () => {
    for (const pending of [false, true]) {
      for (const [before, after] of [['07:59:00', '08:01:00'], ['08:01:00', '07:59:00']]) {
        for (const status of ['COMPLETE', undefined]) {
          const day = ordinaryStart(before, after, ({ accepted, saved }) => {
            delete accepted.op;
            delete saved.OwnershipRelease;
            if (status) saved.Status = status;
          }, pending);
          assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
        }
      }
    }
  });

  test('a pending start without a dated report cannot ignore an existing completion', () => {
    const day = ordinaryStart('07:59:00', '07:59:00', ({ report }) => {
      fs.renameSync(report, report + '.saved');
    }, true);
    assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
  });

  test('a different owner with the same plan cannot replace the original completion', () => {
    const day = ordinaryStart('07:59:00', '08:01:00', ({ saved, request, accepted }) => {
      const other = randomUUID();
      put(root + '/operation-' + other + '/daily-plan.json', { request, run: accepted.run });
      saved.OwnershipRelease.OperationId = other;
    }, true);
    assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
  });

  test('a modern outcome cannot substitute for a missing owner link', () => {
    const day = localStart({ saveRun({ dir, run, operation }) {
      put(dir + '/accepted.json', { run });
      put(root + '/data/jobs/reports/refresh-runs/' + run + '.json', {
        RunId: run, StartedAt: operation.at, Status: 'COMPLETE', FeedOutcome: 'COMPLETE',
      });
    } });
    assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
  });

  test('one daily request cannot have a second run or two pending owners', () => {
    for (const scenario of ['earlier completion', 'unlinked', 'two pending owners']) {
      const day = ordinaryStart('08:01:00', '08:01:00', records => {
        const { ledger, request, accepted } = records;
        const other = root + '/operation-' + randomUUID();
        const pending = scenario === 'two pending owners';
        const run = pending ? accepted.run : randomUUID();
        put(other + '/daily-plan.json', { request, run });
        if (pending) {
          put(ledger + '/daily-plan.json', { request, run });
          delete records.terminal;
        } else {
          const report = root + '/data/jobs/reports/refresh-runs/' + run + '.json';
          put(report, { RunId: run, StartedAt: '2026-11-25T07:59:00-06:00' });
          put(other + '/refresh-complete.json', { runId: run, outputs: { [report]: file(report) } });
          if (scenario === 'unlinked') {
            delete records.terminal;
            fs.writeFileSync(records.report, JSON.stringify({ RunId: accepted.run, StartedAt: records.saved.StartedAt }));
          }
        }
      }, true);
      assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null], scenario);
    }
  });

  test('one matching plan can precede the first dated report, but two claims cannot', () => {
    for (const scenario of ['matching plan', 'different run', 'different request', 'two plans', 'released']) {
      const day = localStart({ pending: true, saveRun({ run, request }) {
        const ledger = root + '/operation-' + randomUUID();
        put(ledger + '/daily-plan.json', {
          run: scenario === 'different run' ? randomUUID() : run,
          request: scenario === 'different request' ? hex : request,
        });
        if (scenario === 'two plans') put(root + '/operation-' + randomUUID() + '/daily-plan.json', { run, request });
        if (scenario === 'released') put(ledger + '/released.json', { kind: 'refresh' });
      } });
      const expected = scenario === 'matching plan' ? ['STARTED', true] : ['INCOMPLETE', null];
      assert.deepEqual([day.state, day.missed], expected, scenario);
    }
  });

  test('an unrelated pre-launch refusal does not suppress a legacy or pending start', () => {
    const runId = randomUUID();
    const ledger = root + '/operation-' + runId;
    const intent = put(ledger + '/release-intent.json', { kind: 'refresh', runId, completed: 0 });
    put(ledger + '/released.json', { kind: 'refresh', runId, intent });
    for (const pending of [false, true]) {
      const day = localStart({ pending, missing: pending });
      assert.deepEqual([day.state, day.missed], [pending ? 'STARTED' : 'COMPLETE', true]);
    }
  });

  test('an owner cannot claim a pending run already recorded by another owner', () => {
    for (const key of ['selection-ready', 'history-backup-closure']) {
      const day = ordinaryStart('08:01:00', '08:01:00', records => {
        const { ledger, request, accepted: { run } } = records;
        delete records.terminal;
        put(ledger + '/daily-plan.json', { request, run });
        const other = root + '/operation-' + randomUUID();
        put(other + '/' + key + '.json', key === 'selection-ready' ? { run, id: '20261125-0759' } : { runId: run });
      }, true);
      assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null], key);
    }
  });

  test('a missing or contradictory operation ID cannot bypass the terminal check', () => {
    for (const change of [
      ({ accepted }) => { delete accepted.op; },
      ({ accepted }) => { accepted.op = null; },
      ({ accepted }) => { accepted.op = '../escape'; },
      ({ accepted }) => { accepted.op = randomUUID(); },
    ]) {
      const day = ordinaryStart('08:01:00', '08:01:00', change);
      assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
    }
  });

  test('ordinary proof needs the matching terminal run and the exact dated output identity', () => {
    for (const change of [
      records => {
        put(records.ledger + '/daily-plan.json', { request: records.request, run: records.accepted.run });
        delete records.terminal;
      },
      ({ terminal }) => { terminal.runId = randomUUID(); },
      ({ terminal, report }) => { delete terminal.outputs[report]; },
      ({ terminal, report }) => { terminal.outputs[report].sha256 = hex; },
      ({ report }) => { fs.renameSync(report, report + '.old'); fs.copyFileSync(report + '.old', report); },
      ({ terminal, report }) => { terminal.outputs[report].mode = 0; },
      ({ terminal }) => { terminal.outputs = { ...terminal.outputs, extra: {} }; },
    ]) {
      const day = ordinaryStart('07:59:00', '07:59:00', change);
      assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
    }
  });

  test('an unfinished operation can lack a terminal record but cannot contradict one', () => {
    const active = ordinaryStart('07:59:00', '07:59:00', records => {
      put(records.ledger + '/daily-plan.json', { request: records.request, run: records.accepted.run });
      delete records.terminal;
    }, true);
    assert.deepEqual([active.state, active.missed], ['STARTED', false]);
    const changed = ordinaryStart('07:59:00', '08:01:00', undefined, true);
    assert.deepEqual([changed.state, changed.missed], ['INCOMPLETE', null]);
  });

  test('a report cannot redirect an unfinished start to another operation without a matching plan', () => {
    for (const plan of [undefined, { request: hex, run: randomUUID() }]) {
      const day = ordinaryStart('07:59:00', '08:01:00', ({ saved }) => {
        const other = randomUUID();
        const ledger = root + '/operation-' + other;
        fs.mkdirSync(ledger);
        if (plan) put(ledger + '/daily-plan.json', plan);
        saved.OwnershipRelease.OperationId = other;
      }, true);
      assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
    }
  });

  test('a matching terminal output cannot override a contradictory daily plan', () => {
    for (const wrong of ['run', 'request']) {
      const day = ordinaryStart('08:01:00', '08:01:00', ({ ledger, request, accepted }) => {
        put(ledger + '/daily-plan.json', {
          request: wrong === 'request' ? hex : request, run: wrong === 'run' ? randomUUID() : accepted.run,
        });
      });
      assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
    }
  });

  test('an interrupted refresh has separate recovery evidence and no ordinary terminal record', () => {
    for (const scenario of ['match', 'wrong owner', 'missing reason', 'blank reason', 'wrong reason']) {
      const day = ordinaryStart('07:59:00', '07:59:00', records => {
        const { ledger, accepted, request, saved, report } = records;
        delete records.terminal;
        const reason = scenario === 'missing reason' ? undefined : scenario === 'blank reason' ? ' ' : 'Interrupted';
        fs.writeFileSync(report, JSON.stringify({ ...saved, Status: 'RECOVERY_REQUIRED', Error: reason }));
        put(ledger + '/daily-plan.json', { request, run: accepted.run });
        put(ledger + '/recovery.json', {
          runId: scenario === 'wrong owner' ? randomUUID() : accepted.op, kind: 'refresh',
          reason: scenario === 'wrong reason' ? 'Different failure' : reason,
        });
      });
      const expected = scenario === 'match' ? ['COMPLETE', false] : ['INCOMPLETE', null];
      assert.deepEqual([day.state, day.missed], expected, scenario);
    }
  });

  test('a conflicting accepted run prevents a missed-start verdict', () => {
    const result = localStart({ acceptedRun: randomUUID() });
    assert.equal(result.missed, null);
    assert.equal(result.state, 'INCOMPLETE');
    assert.equal(localStart().missed, true);
  });

  test('the per-run report must agree with the reviewed start instant and identity', () => {
    for (const options of [
      { savedAt: '2026-11-25T13:59:59Z' },
      { observedAt: '08:00:00', savedAt: '2026-11-25T14:00:00.001Z' },
      { reportRun: randomUUID() },
      { savedAt: 'invalid' },
      { missing: true },
    ]) {
      const result = localStart(options);
      assert.equal(result.missed, null);
      assert.equal(result.state, 'INCOMPLETE');
    }
    const exact = localStart({ observedAt: '08:00:00', savedAt: '2026-11-25T14:00:00.000Z' });
    assert.equal(exact.state, 'COMPLETE');
    assert.equal(exact.missed, false);
    assert.equal(localStart({ savedAt: '2026-11-25T14:00:01Z' }).missed, true);
  });

  function pendingReports({ observedAt = '08:01:00', dated = true, legacy = false, update }) {
    const reports = root + '/data/jobs/reports/';
    const latest = reports + 'refresh-run.json';
    const prior = fs.readFileSync(latest);
    try {
      return localStart({ pending: true, observedAt, saveRun({ run, operation, request }) {
        const op = randomUUID();
        const record = { RunId: run, StartedAt: operation.at };
        if (!legacy) {
          put(root + '/operation-' + op + '/daily-plan.json', { run, request });
          record.OwnershipRelease = { OperationId: op };
        }
        if (dated) put(reports + 'refresh-runs/' + run + '.json', record);
        update(record);
        fs.writeFileSync(latest, JSON.stringify(record) + '\n');
      } });
    } finally {
      fs.writeFileSync(latest, prior);
    }
  }

  test('a rolling start conflict with or without the dated report withholds the verdict', () => {
    for (const [observedAt, rollingAt] of [['08:01:00', '07:59:00'], ['07:59:00', '08:01:00']]) {
      for (const dated of [false, true]) {
        const day = pendingReports({ observedAt, dated, update(report) {
          report.StartedAt = '2026-11-25T' + rollingAt + '-06:00';
        } });
        assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
      }
    }
  });

  test('a rolling report cannot stand in for a dated report or change its owner', () => {
    for (const options of [
      { dated: false, update() {} },
      { update(report) { report.OwnershipRelease.OperationId = randomUUID(); } },
      { update(report) { delete report.OwnershipRelease; } },
      { update(report) { report.StartedAt = 'invalid'; } },
      { update(report) { report.RunId = [report.RunId]; } },
    ]) {
      const day = pendingReports(options);
      assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
    }
  });

  test('a rolling owner cannot identify another run with or without a dated report', () => {
    for (const dated of [false, true]) {
      for (const rollingAt of ['07:59:00', '08:01:00']) {
        const day = pendingReports({ dated, update(report) {
          report.RunId = randomUUID();
          report.StartedAt = '2026-11-25T' + rollingAt + '-06:00';
        } });
        assert.deepEqual([day.state, day.missed], ['INCOMPLETE', null]);
      }
    }
  });

  test('a rolling report for a different run cannot override a start or a matching open plan', () => {
    for (const dated of [false, true]) {
      const day = pendingReports({ dated, update(report) {
        report.RunId = randomUUID();
        report.OwnershipRelease.OperationId = randomUUID();
        report.StartedAt = '2026-11-25T07:59:00-06:00';
      } });
      assert.deepEqual([day.state, day.missed], ['STARTED', true]);
    }
  });

  test('a rolling report cannot hide modern evidence behind an older dated format', () => {
    for (const fields of [{ Status: 'COMPLETE' }, { FeedOutcome: 'COMPLETE' }, { Status: 'RECOVERY_REQUIRED' }]) {
      const day = pendingReports({ legacy: true, update(report) { Object.assign(report, fields); } });
      const expected = fields.Status === 'COMPLETE' ? ['STARTED', true] : ['INCOMPLETE', null];
      assert.deepEqual([day.state, day.missed], expected);
    }
  });

  test('a rolling report can express the deadline in UTC', () => {
    const day = pendingReports({ observedAt: '08:00:00', update(report) {
      report.StartedAt = '2026-11-25T14:00:00.000Z';
    } });
    assert.deepEqual([day.state, day.missed], ['STARTED', false]);
  });

  test('a saved start can contradict a review before local acceptance', () => {
    const conflict = localStart({ pending: true, savedAt: '2026-11-25T13:59:59Z' });
    assert.equal(conflict.state, 'INCOMPLETE');
    assert.equal(conflict.missed, null);
    const active = localStart({ pending: true, missing: true });
    assert.equal(active.state, 'STARTED');
    assert.equal(active.missed, true);
  });

  test('a matching request digest cannot override a contradictory recorded time', () => {
    const day = '2026-11-25';
    const d = started(day, '08:00:01');
    const local = { day, at: day + 'T08:05:00-06:00' };
    const request = sha(JSON.stringify(local) + '\n');
    d.evidence.requests.records[0].request = request;
    const launch = d.evidence.launches.records[0];
    launch.request = request;
    const save = x => {
      put(x.state + '/' + day + '/request.json', local);
      put(x.state + '/' + day + '/launch.json', { request: launch.request, at: launch.at });
    };
    const result = evaluate([d], undefined, save);
    assert.equal(result.days[0].state, 'INCOMPLETE');
    assert.equal(result.days[0].missed, null);
    local.at = d.evidence.requests.records[0].at;
    launch.request = d.evidence.requests.records[0].request = sha(JSON.stringify(local) + '\n');
    const verified = evaluate([d], undefined, save).days[0];
    assert.equal(verified.state, 'STARTED');
    assert.equal(verified.missed, true);
  });

  function readStatus(x, { observeDelivery }) {
    for (let i = 0; i < 2; i++) {
      const notice = status(x);
      assert.equal(notice.exit, 2);
      const saved = x.state + '/notice-' + notice.simulatedDelivery.noticeId + '.json';
      assert.deepEqual(json(saved), notice);
      observeDelivery(notice, saved);
    }
  }
  const hash = name => file(name).sha256;
  function deliveryFixture(days = [reviewDay()]) {
    const x = fixture();
    x.profile.startReview = {
      approvals: put(
        x.state + '/approved-starts.json',
        days.map((d) => d.approval),
      ),
      observations: put(x.state + '/start-observations.json', {
        asOf: '2026-12-07T14:00:01Z',
        days: days.map((d) => d.evidence),
      }),
      simulation: { destination: 'simulated:operator', receipts: {} },
    };
    const notices = [];
    readStatus(x, { observeDelivery: (n, p) => notices.push({ n, p }) });
    return { x, notices };
  }
  test('A rejected profile cannot supply a simulated incident or a second start verdict', () => {
    const { x } = deliveryFixture();
    x.profile.feedRevision = 'c'.repeat(40);
    const notice = status(x);
    assert.equal(notice.exit, 3);
    assert.deepEqual(notice.startAssessment, { state: 'INCOMPLETE', missed: null });
    assert.deepEqual(notice.simulatedDelivery.incidents, []);
  });

  test('Simulated delivery keeps each notice and counts no local notice as delivery', () => {
    const d = reviewDay();
    const other = reviewDay('2026-12-02');
    other.approval.authority = other.evidence.authority = d.approval.authority;
    const held = reviewDay('2026-12-03');
    held.approval.hold = true;
    const { notices } = deliveryFixture([d, d, other, held]);
    const incidentIds = [];
    for (const { n, p } of notices) {
      const simulation = n.simulatedDelivery;
      assert(simulation);
      assert.equal(path.basename(p), 'notice-' + simulation.noticeId + '.json');
      assert.equal(simulation.incidents.length, 2);
      const [first, second] = simulation.incidents;
      assert.notEqual(first.incidentId, second.incidentId);
      assert.equal(first.state, 'UNACKNOWLEDGED');
      assert.equal(first.acknowledged, false);
      assert.equal(first.destination, 'simulated:operator');
      incidentIds.push(first.incidentId);
    }
    assert.notEqual(notices[0].p, notices[1].p);
    assert.equal(incidentIds[0], incidentIds[1]);
  });

  function checkDelivery(x) {
    const notices = [];
    readStatus(x, { observeDelivery: (n, p) => notices.push({ n, p }) });
    assert.deepEqual(notices[0].n.simulatedDelivery.incidents, notices[1].n.simulatedDelivery.incidents);
    return notices[0].n.simulatedDelivery.incidents[0];
  }
  // Simulate the destination accepting a message before the caller saves the acknowledgment.
  function interrupt({ x, notices }, index = 0) {
    const { n, p } = notices[0];
    const { noticeId, incidents } = n.simulatedDelivery;
    const { incidentId, destination } = incidents[index];
    const attemptId = randomUUID();
    const attempt = { incidentId, destination, attemptId, noticeId, noticeSha256: hash(p) };
    const proof = put(x.state + '/simulated-attempt-' + incidentId + '.json', attempt);
    const receipt = { state: 'acknowledged', incidentId, destination, attemptId, attemptSha256: proof.sha256 };
    put(x.state + '/destination-' + attemptId + '.json', receipt);
    return receipt;
  }
  test('Simulated delivery stays uncertain after an interrupted send until the matching receipt is reconciled', () => {
    const f = deliveryFixture();
    const receipt = interrupt(f);
    const { x } = f;
    const unknown = checkDelivery(x);
    assert.equal(unknown.state, 'UNCERTAIN');
    assert.equal(unknown.acknowledged, false);
    assert.equal(unknown.attemptId, receipt.attemptId);
    assert.match(unknown.next, /reconcile/i);
    assert.match(unknown.next, /do not resend/i);
    const saved = JSON.parse(fs.readFileSync(x.state + '/destination-' + receipt.attemptId + '.json'));
    x.profile.startReview.simulation.receipts[receipt.incidentId] = put(
      x.state + '/simulated-ack-' + receipt.incidentId + '.json',
      saved,
    );
    const confirmed = checkDelivery(x);
    assert.equal(confirmed.state, 'ACKNOWLEDGED');
    assert.equal(confirmed.acknowledged, true);
    assert.equal(confirmed.attemptId, receipt.attemptId);
    assert.deepEqual(checkDelivery(x), confirmed);
    const files = fs.readdirSync(x.state);
    for (const prefix of ['simulated-attempt-', 'destination-', 'simulated-ack-'])
      assert.equal(files.filter((n) => n.startsWith(prefix)).length, 1);
    assert.equal(
      files.filter(
        (n) => n.startsWith('notice-') && JSON.parse(fs.readFileSync(x.state + '/' + n)).simulatedDelivery,
      ).length,
      8,
    );
  });

  test('Simulated delivery rejects unrelated receipts, stale notices and ambiguous records independently', () => {
    const changes = [
      (r) => {
        r.attemptId = randomUUID();
      },
      (r) => {
        r.incidentId = hex;
      },
      (r) => {
        r.destination = 'simulated:someone-else';
      },
      (r) => {
        r.state = 'queued';
      },
      (r) => {
        r.attemptSha256 = hex;
      },
      (r, a) => {
        a.noticeSha256 = hex;
      },
      (r, a) => {
        a.noticeId = randomUUID();
      },
      (r, a) => {
        a.destination = 'simulated:other';
      },
      (r, a) => {
        a.incidentId = hex;
      },
      (r, a) => {
        a.attemptId = 'unknown';
      },
    ];
    const days = Array.from({ length: changes.length + 3 }, (_, i) => reviewDay('2026-11-' + (i + 10)));
    const f = deliveryFixture(days);
    const { x, notices } = f;
    const { receipts } = x.profile.startReview.simulation;
    for (const [i, incident] of notices[0].n.simulatedDelivery.incidents.entries()) {
      const { incidentId } = incident;
      const receipt = interrupt(f, i);
      const file = x.state + '/simulated-attempt-' + incidentId + '.json';
      const attempt = JSON.parse(fs.readFileSync(file));
      changes[i]?.(receipt, attempt);
      if (i >= 5 && i < changes.length) {
        fs.writeFileSync(file, JSON.stringify(attempt) + '\n');
        receipt.attemptSha256 = hash(file);
      }
      const pin = put(x.state + '/simulated-ack-' + incidentId + '.json', receipt);
      if (i === changes.length) pin.sha256 = hex;
      if (i === changes.length + 1) fs.linkSync(pin.reference, x.state + '/duplicate-receipt');
      receipts[incidentId] = pin;
    }
    const assertStatus = (notice) => {
      const rows = notice.simulatedDelivery.incidents;
      assert.equal(rows.length, days.length);
      for (const [i, row] of rows.slice(0, -1).entries()) {
        assert.equal(row.acknowledged, false, 'case ' + i);
        assert.equal(row.state, 'REVIEW_REQUIRED');
        assert.match(row.next, /manual review/i);
      }
      assert.equal(rows.at(-1).acknowledged, true);
    };
    readStatus(x, { observeDelivery: assertStatus });
  });

  test('Simulated delivery counts one incident for identical observations and keeps distinct authorities separate', () => {
    const d = reviewDay();
    const same = structuredClone(d);
    const other = reviewDay();
    const f = deliveryFixture([d, same, other]);
    const rows = f.notices[0].n.simulatedDelivery.incidents;
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].incidentId, rows[1].incidentId);
    const receipt = interrupt(f);
    assert.throws(() => interrupt(f), { code: 'EEXIST' });
    const { x } = f;
    const ref = put(x.state + '/simulated-ack-' + receipt.incidentId + '.json', receipt);
    assert.equal(checkDelivery(x).acknowledged, false);
    x.profile.startReview.simulation.receipts[receipt.incidentId] = ref;
    assert.equal(checkDelivery(x).acknowledged, true);
    assert.equal(fs.readdirSync(x.state).filter((n) => n.startsWith('destination-')).length, 1);
  });

  test('Simulated delivery holds conflicting authority and attempt reuse for manual review', () => {
    const d = reviewDay();
    const hold = structuredClone(d);
    hold.approval.deadline = hold.evidence.deadline = '2026-12-01T08:00:00.000-06:00';
    hold.approval.hold = true;
    const f = deliveryFixture([d, hold, reviewDay('2026-12-02'), reviewDay('2026-12-03')]);
    const { x } = f;
    // Conflicting approval evidence cannot establish a missed start.
    const conflict = f.notices[0].n.startAssessment.days[0];
    assert.equal(conflict.state, 'INCOMPLETE');
    assert.equal(conflict.missed, null);
    assert.equal(f.notices[0].n.simulatedDelivery.incidents.length, 2);
    const first = interrupt(f, 0),
      second = interrupt(f, 1);
    const file = x.state + '/simulated-attempt-' + second.incidentId + '.json';
    const attempt = JSON.parse(fs.readFileSync(file));
    attempt.attemptId = second.attemptId = first.attemptId;
    fs.writeFileSync(file, JSON.stringify(attempt) + '\n');
    second.attemptSha256 = hash(file);
    for (const r of [first, second]) {
      const pin = put(x.state + '/simulated-ack-' + r.incidentId + '.json', r);
      x.profile.startReview.simulation.receipts[r.incidentId] = pin;
    }
    readStatus(x, {
      observeDelivery: (n) => {
        assert.equal(n.simulatedDelivery.incidents.length, 2);
        for (const row of n.simulatedDelivery.incidents) {
          assert.equal(row.state, 'REVIEW_REQUIRED');
          assert.equal(row.acknowledged, false);
          assert.match(row.next, /do not resend/i);
        }
      },
    });
  });
}
