#!/usr/bin/env node
'use strict';
// Offline historical fixtures and simulated time. Only the parent starts subprocesses.
// Use npm run jobs:test-gdj-quick or npm run jobs:test-gdj-replay.
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const join = path.join,
  bytes = (p) => fs.readFileSync(p),
  read = (p) => bytes(p).toString('utf8');
const json = (p) => JSON.parse(read(p)),
  sha = (x) => createHash('sha256').update(x).digest('hex');
const flags = process.argv.slice(2);
const quick = flags.includes('--quick');
const home = os.homedir();
const installed = join(home, 'GitHub/public-job-feed');
const F = fs.realpathSync(join(__dirname, '../..'));
const S = join(F, '../good-doc-jobs-site');
const A = join(home, 'Library/Application Support/Public Job Feed');
const data = join(installed, 'data/jobs/gsheet-package'),
  evidence = join(A, 'operational-evidence');
const { archive, restored, recorded } = require('./replay/fixtures');
const { cut, original, primary, stem, csv, review, pre, policyRef, baselineRef } = archive(home);

// Reviewed rolling fixtures only. The fixed archive fingerprints never change.
// Reproduce the accepted masking of source requisitions with the shared policy.
const reviewedSamples = new Map([
  [
    '20261217-1052',
    {
      before: '17e78d2a81bbd869380b2085fbce15e5aeb6993320dfa06eaf9cdd80cd2880a8',
      quality: {
        reference: join(
          A,
          'publication-handoffs/v1/approved-receipts/quality-368a1363-2252-4de9-9270-b22a6e66bf15.json',
        ),
        sha256: '70a0015119af94196dcafb0ca94247d65a10081ae34d516856169dfa195b7272',
      },
    },
  ],
]);

const increments = (obj, key, n = 1) => {
  obj[key] = (obj[key] || 0) + n;
};
const unique = (xs) => [...new Set(xs)].sort();
const check = (value, why) => {
  if (!value) throw new Error(why);
};
const ymd = (id) => id.slice(0, 4) + '-' + id.slice(4, 6) + '-' + id.slice(6, 8);
const pct = (xs, f) =>
  xs.length ? +[...xs].sort((a, b) => a - b)[Math.ceil(xs.length * f) - 1].toFixed(1) : null;
const rounded = (n) => Math.round(n * 10) / 10;
const meta = {
  mode: quick ? 'quick' : 'archive',
  fixtureCutoff: cut,
  registry: policyRef.sha256,
  baseline: baselineRef.sha256,
  scope: 'Offline tests only. No execution or publication authority.',
};

function emit(result) {
  const { details: d, failures, checks, mode, elapsedMs, local } = result;
  const status = failures.length ? 'FAIL' : 'PASS';
  if (failures.length) process.exitCode = 1;
  if (flags.includes('--json')) return console.log(JSON.stringify({ status, ...result }));
  console.log(
    `GDJ offline ${mode} | ${status} | ${checks} replay groups | ${local?.tests ?? 0} local tests | ${elapsedMs} ms`,
  );
  if (d?.archive) {
    const a = d.archive;
    console.log(
      `${a.packages} fixed packages | ${a.compared} paired | ${a.reviewedRows} URL checks | ${a.heldGroups} group holds | ${d.rolling.packages.length} recent packages`,
    );
    const c = d.comparison;
    console.log(
      `${c.fields} fields | ${c.identities} source matches | ${c.unknown} historical gaps | ${c.ambiguous} ambiguous matches`,
    );
  }
  if (d?.corrections)
    console.log(
      `${d.corrections.reused} corrections reused | ${d.corrections.unresolved} watch holds | releases built twice = ${d.releases.length}`,
    );
  if (d?.controller) {
    const c = d.controller;
    console.log(
      `${c.completedInterruptions.length} interruptions | ${c.repeatedImports} repeat imports | ${c.repeatedCollectors} repeat collections`,
    );
  }
  if (local && !quick) console.log('Scratch history ' + local.history);
  for (const f of failures) console.error(`FAIL ${f.label} | ${f.reason}`);
}
function runIsolated() {
  const started = Date.now();
  const result = { ...meta, checks: 0, failures: [] };
  let temp;
  try {
    assert(
      !process.permission && flags.every((f) => ['--quick', '--json'].includes(f)),
      'Use --quick or --json',
    );
    check(Number(process.versions.node.split('.')[0]) >= 26, 'Use Node 26 or later');
    assert.equal(fs.realpathSync(S), S, 'Missing or indirect sibling website');
    const { identify } = require('./replay/inputs');
    result.inputs = identify(F, S);
    temp = fs.realpathSync(fs.mkdtempSync('/private/tmp/gdj-replay-'));
    const worker = fs.mkdtempSync(join(temp, 'offline-'));
    const permissions = [
      F,
      S,
      data,
      join(installed, 'data/jobs/reports/refresh-runs'),
      join(A, 'publication-handoffs'),
      evidence,
      join(A, 'daily-supervised'),
      worker,
    ];
    const child = spawnSync(
      process.execPath,
      [
        '--permission',
        ...permissions.map((d) => '--allow-fs-read=' + d),
        '--allow-fs-write=' + worker,
        __filename,
        ...flags,
      ],
      {
        cwd: F,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        timeout: 180000,
        env: {
          HOME: home,
          TZ: 'America/Chicago',
          LANG: 'en_US.UTF-8',
          GDJ_REPLAY_TMP: worker,
          GDJ_REPLAY_REVISIONS: [result.inputs.feed.head, result.inputs.site.head].join(','),
        },
      },
    );
    if (child.error) throw child.error;
    if (child.status !== 0) throw Error(child.stderr.slice(-1200) || 'Replay worker stopped');
    Object.assign(result, JSON.parse(child.stdout));
    if (!result.failures.length) {
      assert.equal(result.checks, quick ? 10 : 17, 'Incomplete replay');
      result.local = require('./replay/native').testLocal(F, temp, !quick);
    }
    assert.deepEqual(identify(F, S), result.inputs, 'Code or runtime changed during replay');
  } catch (e) {
    result.failures.push({ label: 'Offline checks', reason: e.message.slice(-1600) });
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
  emit({ ...result, elapsedMs: Date.now() - started });
}
const run = async () => {
  const tmp = process.env.GDJ_REPLAY_TMP,
    perm = process.permission;
  check(
    perm && tmp && fs.realpathSync(tmp) === tmp && fs.readdirSync(tmp).length === 0,
    'Missing empty private scratch',
  );
  for (const s of ['net', 'child', 'worker', 'addons', 'ffi'])
    check(!perm.has(s), 'Unexpected permission ' + s);
  for (const d of [F, S, A, data]) check(!perm.has('fs.write', d), 'Write permission on an input');
  check(perm.has('fs.write', tmp), 'Missing scratch permission');
  const [feed, site] = process.env.GDJ_REPLAY_REVISIONS.split(',');
  // The planner imports the driver transitively. No database or native code is allowed.
  const lib = require('node:module').createRequire(join(F, 'src/lib/index.js'));
  const native = lib.resolve('@duckdb/node-api');
  require.cache[native] = {
    id: native,
    filename: native,
    loaded: true,
    exports: {
      DuckDBInstance: new Proxy(
        {},
        {
          get() {
            throw new Error('Database calls forbidden in replay');
          },
        },
      ),
    },
  };
  const daily = (name) => lib('./daily/' + name);
  const { parseCsvRecords } = lib('./csv');
  const parse = (p) => parseCsvRecords(read(p));
  const { urlOutcome, shouldKeepReviewRow } = lib('./url-check-outcomes');
  const { routes, evaluate } = daily('policy'),
    { plan } = daily('workflow');
  const { pinned } = daily('settings'),
    config = pinned(baselineRef),
    registry = daily('settings').policyFor({ policy: policyRef, state: join(A, 'daily-supervised') });
  const manager = daily('corrections'),
    rules = manager.open(registry);
  const siteData = await import(join(S, 'dist/data.mjs'));
  const { loadAttempt } = await import(join(S, 'scripts/publication/attempt-read.mjs'));
  const { verifyHandoff } = lib('./publication-handoff-verify');
  const { build, preview } = daily('website');
  const allRefs = [config.production, ...config.production.historicalReceipts];
  const receiptPins = new Map();
  const receipts = allRefs
    .map((v) => {
      const r = pinned({ reference: v.receipt, sha256: v.sha256 });
      receiptPins.set(r.packageId, v.sha256);
      return r;
    })
    .sort((a, b) => a.packageId.localeCompare(b.packageId));
  assert.equal(receipts.length, 8);
  assert.equal(receipts.at(-1).packageId, cut);
  const phases = [],
    failures = [],
    details = {};
  async function test(label, fn) {
    try {
      await fn();
      phases.push(label);
    } catch (e) {
      failures.push({
        label,
        reason: e.message.slice(0, 360),
        location: e.stack
          .split('\n')
          .find((x) => x.includes('gdj-replay.js:'))
          ?.trim()
          .split('gdj-replay.js:')
          .at(-1),
      });
    }
  }
  const approved = registry.records.flatMap((r) => r.routes.map((x) => x.URL));
  const expectedRows = new Map([
    [original, 802],
    [cut, 801],
  ]);
  const dates = fs
    .readdirSync(data)
    .filter((n) => /^\d{8}-\d{4}$/.test(n))
    .sort();
  const recent = dates.slice(-5);
  const allDates = dates.filter((n) => n <= cut);
  const cases = quick ? [original, cut] : allDates;
  const comparison = require('./replay/comparison');
  const samples = require('./replay/rolling');
  const comparable = [];
  const summary = (details.comparison = { fields: 0, identities: 0, unknown: 0, ambiguous: 0 });
  const rolling = (details.rolling = {
    packages: recent,
    overlap: recent.filter((id) => cases.includes(id)).length,
  });
  const recentTrace = [];
  const diagnostics = {
    packages: cases.length,
    days: unique(cases.map(ymd)).length,
    formats: {},
    noPair: 0,
    compared: 0,
    outcomes: {},
    reviewedRows: 0,
    identicalRouteSets: 0,
    routeDifferences: [],
    alternateRiskOccurrences: 0,
    duplicatePrimaries: {},
    heldGroups: 0,
    unpaired: [],
    badCases: [],
    missingUrls: 0,
    extraUrls: 0,
  };
  const observed = new Set(),
    uniqueGaps = new Set(),
    dateGaps = new Set(),
    identitySets = new Set();
  const trace = createHash('sha256');
  function allLinks(rs) {
    return rs.flatMap((r) => routes({ ...r, 'Additional Apply Links': r['Additional Apply Links'] || '' }));
  }
  const linkSet = (rs) => new Set(allLinks(rs));
  const layout = new Map(),
    gapsByRoute = new Map(),
    later = new Set(),
    gapDays = new Set();
  let eligible = 0,
    siteCompatible = 0,
    altPrimaryAlsoChecked = 0;
  await test('Archive identity and URL decisions', () => {
    for (const id of new Set([...cases, ...recent])) {
      const fixed = cases.includes(id);
      const sample = recent.includes(id);
      const dir = join(data, id);
      try {
        const rawOutput = bytes(join(dir, csv));
        const output = parseCsvRecords(rawOutput.toString()),
          headers = output.headers;
        const final = linkSet(output.rows),
          rawHash = sha(rawOutput);
        let compatible = false;
        if (JSON.stringify(headers) === JSON.stringify(siteData.PUBLIC_HEADERS)) {
          const normalized = siteData.normalize(
            [headers, ...output.rows.map((r) => headers.map((h) => r[h]))],
            { sheetEncoded: true },
          );
          comparison.website(siteData, output, normalized);
          compatible = true;
        }
        if (sample) assert(compatible, 'Recent package layout changed');
        const present = [review, pre].map((n) => fs.existsSync(join(dir, n)));
        let ck, top, fingerprint;
        if (present.some(Boolean) || sample) {
          check(present.every(Boolean), 'Partial review input');
          ({ rows: ck, fingerprint } = restored(dir, headers));
          const raw = bytes(join(dir, '03_top_matches_full.csv'));
          top = parseCsvRecords(raw.toString()).rows;
          const retained = ck.filter((row) => shouldKeepReviewRow(row, true));
          const diff = comparison.compare(output, retained, top);
          const topHash = sha(raw);
          if (fixed) {
            comparable.push([id, topHash, diff]);
            summary.fields += diff.compared;
            summary.identities += diff.identities;
            summary.unknown += diff.unknown.length;
            summary.ambiguous += diff.ambiguous.length;
          }
          if (sample) {
            const fixture = reviewedSamples.get(id);
            if (fixture && !fixed) {
              const q = pinned(fixture.quality);
              const r = pinned(q.review);
              const candidate = pinned(r.source);
              daily('exceptions').checkFindings(candidate, q, r, q.review);
              assert.equal(r.packageId, id);
              assert.equal(r.csv.sha256, rawHash);
              assert.equal(r.top.sha256, topHash);
              assert.equal(fingerprint, fixture.before + r.urlReview.sha256);
              const findings = comparison.reviewedProjection(output, retained, top, candidate.audit);
              (rolling.reviewed ??= []).push({ id, findings, fields: diff.fields });
            } else if (!fixed && samples.hasSample(id)) {
              const checked = samples.checkSample({
                root: installed,
                day: join(A, 'daily-supervised', ymd(id)),
                id, output, upload: rawHash, fingerprint, topHash, kept: retained, top,
              });
              (rolling.reviewed ??= []).push({ id, ...checked, fields: diff.fields });
            } else comparison.requireStable(diff, output.rows, top);
            recentTrace.push([id, rawHash, fingerprint, topHash, diff.identityHash]);
          }
        }
        if (!fixed) continue;
        if (compatible) siteCompatible++;
        for (const url of final)
          if (gapsByRoute.has(url)) {
            for (const pair of gapsByRoute.get(url)) later.add(pair);
          }
        if (headers.includes('Additional Apply Links')) eligible++;
        const schema = sha(JSON.stringify(headers)).slice(0, 12);
        increments(diagnostics.formats, schema);
        trace.update(id).update(rawHash);
        if (expectedRows.has(id)) {
          assert.equal(output.rows.length, expectedRows.get(id));
          assert.equal(final.size, 901);
        }
        if (!ck) {
          diagnostics.noPair++;
          diagnostics.unpaired.push(id);
          continue;
        }
        trace.update(fingerprint);
        identitySets.add(fingerprint);
        const all = new Map(),
          kept = [];
        for (const row of ck) {
          const url = row[primary],
            status = urlOutcome(row);
          if (all.has(url)) {
            increments(diagnostics.duplicatePrimaries, id);
            check(all.get(url) === status, 'Conflicting duplicate URL outcomes');
          }
          all.set(url, status);
          if (shouldKeepReviewRow(row, true)) kept.push(row);
          if ([403, 429].includes(+row.UrlCheckHttpStatus))
            check(shouldKeepReviewRow(row, true), 'Access error treated as closed');
          if (row.UrlCheckOutcome) check(status === row.UrlCheckOutcome, 'Saved outcome drift');
          increments(diagnostics.outcomes, status);
          observed.add(sha(JSON.stringify([url, row.UrlCheckCheckedAt, status, row.UrlCheckIssue])));
        }
        const groups = ck.filter((r) => urlOutcome(r) === 'confirmedInvalid' && r['Additional Apply Links']);
        if (groups.length) {
          // No invented alternate observations. Even an older file must hold unresolved routes.

          const asOf = new Date(
            Math.max(...ck.map((r) => Date.parse(r.UrlCheckCheckedAt)).filter(Number.isFinite)),
          ).toISOString();
          const response = daily('alternates').reconcile(top, headers, ck, new Map(), asOf);
          assert.equal(response.decisions.length, groups.length);
          check(
            response.decisions.every((d) => d.action === 'REVIEW'),
            'Unverified alternate passed in ' + id,
          );
          diagnostics.heldGroups += groups.length;
        }
        const current = linkSet(kept);
        const missing = [...current].filter((u) => !final.has(u)),
          extra = [...final].filter((u) => !current.has(u));
        if (missing.length || extra.length) {
          diagnostics.routeDifferences.push({
            id,
            missing: missing.length,
            extra: extra.length,
            companies: unique(
              output.rows.filter((r) => allLinks([r]).some((u) => extra.includes(u))).map((r) => r.Company),
            ),
          });
          diagnostics.missingUrls += missing.length;
          diagnostics.extraUrls += extra.length;
        } else diagnostics.identicalRouteSets++;
        for (const row of ck) {
          if (all.get(row[primary]) !== 'confirmedInvalid') continue;
          for (const alt of allLinks([row]).slice(1)) {
            if (all.get(alt) === 'confirmedInvalid' || final.has(alt)) continue;
            const pair = sha(row[primary] + '\n' + alt);
            if (all.has(alt)) altPrimaryAlsoChecked++;
            if (!gapsByRoute.has(alt)) gapsByRoute.set(alt, new Set());
            gapsByRoute.get(alt).add(pair);
            gapDays.add(id);
            uniqueGaps.add(pair);
            dateGaps.add(pair + row.UrlCheckCheckedAt);
            diagnostics.alternateRiskOccurrences++;
          }
        }
        diagnostics.compared++;
        diagnostics.reviewedRows += ck.length;
        layout.set(id, {
          ck: ck
            .filter((r) => approved.includes(r[primary]))
            .map((r) => ({ time: Date.parse(r.UrlCheckCheckedAt), id: r[primary] })),
        });
      } catch (e) {
        diagnostics.badCases.push({ id, reason: e.message.split('\n')[0].slice(0, 110) });
      }
    }
    Object.assign(diagnostics, {
      differentInputs: identitySets.size,
      observations: observed.size,
      formatsWithAlternates: eligible,
      siteCompatible,
      affectedPackages: gapDays.size,
      alternatePrimaryResults: altPrimaryAlsoChecked,
      alternatePairsSeenAgain: later.size,
      alternatePairs: uniqueGaps.size,
      alternateObservations: dateGaps.size,
      fingerprint: trace.digest('hex'),
    });
    details.archive = diagnostics;
    check(!diagnostics.badCases.length, 'Archive cases could not be paired or evaluated');
    summary.fingerprint = sha(JSON.stringify(comparable));
    rolling.fingerprint = sha(JSON.stringify(recentTrace));
    assert.equal(recentTrace.length, 5);
    assert.equal(
      summary.fingerprint,
      quick
        ? 'b97027ffba9768e54cee3c5b01c2165350d12ef7f3b1c051d0a520e6c34601e5'
        : 'c5e65d91c62e180d8e7cc1375d073c487418f8f1ad1953bb88da8a9e6d4f661c',
      'Historical posting, grouping, field or identity drift',
    );
    if (quick)
      assert.equal(
        diagnostics.fingerprint,
        '0c734aaac147a7cee52d142a7d90840dec4048845548dfbaa0dc359bf65a7301',
        'Quick corpus changed',
      );
    if (!quick) {
      assert.equal(diagnostics.affectedPackages, 50);
      assert.equal(diagnostics.alternatePrimaryResults, 0);
      assert.equal(
        diagnostics.fingerprint,
        '0b46dfaa310129f64ef1f18f84b4df5542975f07079e6ece92396b6d14e5a5c6',
        'Saved corpus changed',
      );
      assert.equal(siteCompatible, 60);
      assert.equal(diagnostics.heldGroups, 73);
      assert.equal(diagnostics.alternatePairs, 162);
      assert.deepEqual(diagnostics.outcomes, {
        confirmedInvalid: 5057,
        passed: 129102,
        rateLimited: 8463,
        otherInconclusive: 4780,
      });
      assert.deepEqual(diagnostics.duplicatePrimaries, { '20260715-0556': 10 });
      assert.deepEqual(diagnostics.routeDifferences, [
        { id: '20261117-0728', missing: 0, extra: 2, companies: ['NetApp'] },
      ]);
    }
    check(diagnostics.compared === (quick ? 2 : 194), 'Historical coverage changed');
  });
  const recordedFailures = [];
  const reports = join(installed, 'data/jobs/reports/refresh-runs');
  await test('Run history and duration distribution', () => {
    const logs = fs
      .readdirSync(reports)
      .filter((f) => /^[a-f0-9-]{36}\.json$/.test(f))
      .map((f) => json(join(reports, f)))
      .filter((r) => r.StartedAt && r.StartedAt <= '2026-12-16T17:53:22.117Z');
    const counts = {},
      failedAt = {},
      durations = [];
    for (const r of logs) {
      increments(counts, r.Status);
      if (r.Status === 'FAILED') {
        increments(failedAt, r.LastStep || 'No stage recorded');
        assert(Number.isInteger(r.ExitCode) && r.ExitCode !== 0);
        recordedFailures.push({ step: r.LastStep, code: r.ExitCode });
      }
      if (r.Status === 'COMPLETE') {
        const minutes = (Date.parse(r.CompletedAt) - Date.parse(r.StartedAt)) / 60000;
        if (Number.isFinite(minutes) && minutes > 0) durations.push(minutes);
      }
    }
    details.refresh = {
      records: logs.length,
      counts,
      failedAt,
      timed: durations.length,
      medianMin: durations.length
        ? rounded(
            (() => {
              const ordered = [...durations].sort((a, b) => a - b),
                mid = Math.floor(ordered.length / 2);
              return ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2;
            })(),
          )
        : null,
      p95Min: pct(durations, 0.95),
      over60: durations.filter((v) => v > 60).length,
    };
    assert.deepEqual(failedAt, {
      'Step 1: maintaining catalogs and board snapshots': 3,
      'Step 2: rebuilding daily public release': 1,
      'Step 6: generating remote daily reports': 1,
      'Step 7: running validation tests': 3,
    });
    details.refresh.fingerprint = sha(JSON.stringify(logs.map((r) => sha(JSON.stringify(r))).sort()));
    assert.equal(
      details.refresh.fingerprint,
      'd6252b8600ecf3d94006954650a058c98b57c8e645ebf7a9aa48294e7a077502',
      'Recorded refresh evidence changed',
    );
    check(logs.length === 93, 'Frozen refresh report set changed');
    assert.deepEqual(counts, { COMPLETE: 82, FAILED: 8, RUNNING: 3 });
  });
  const releases = (details.releases = []);
  const q = pinned({ reference: config.quality.config, sha256: config.quality.sha256 });
  const fullChain = quick ? receipts.slice(-1) : receipts;
  for (const r of fullChain) {
    const id = r.packageId;
    await test('Site ' + id, async () => {
      const folder = join(A, 'publication-handoffs/v1/handoffs', id + '-supervised');
      const m = await verifyHandoff(folder),
        ref = { handoff: folder, manifestSha256: r.manifestSha256 };
      assert.equal(m.packageId, id);
      assert.equal(m.handoffId, r.handoffId);
      assert.equal(sha(bytes(join(folder, 'handoff.json'))), r.manifestSha256);
      assert.equal(sha(bytes(join(data, id, csv))), sha(bytes(join(folder, 'consumer', csv))));
      const chain = await loadAttempt(
        join(config.b1Store, 'attempts', r.attemptId),
        r.candidateId,
        'supervised-live',
      );
      assert.equal(chain.previous, r.attemptHeadSha256);
      assert.equal(chain.last.state, 'publication-completed');
      // Play each historical uncertain event through the current advisory planner.
      for (const last of chain.events.filter((e) => e.state.includes('uncertain'))) {
        const candidate = {
          packageId: id,
          handoffId: r.handoffId,
          manifestSha256: r.manifestSha256,
          comparison: sha('simulated comparison'),
          previousReceipt: sha('simulated prior'),
          website: { receipts: [{ hashes: r.hashes }] },
        };
        const prepared = { candidateId: r.candidateId, hashes: r.hashes };
        const active = { candidateId: r.candidateId, attemptId: r.attemptId };
        const advisory = daily('readiness').proposal(candidate, sha('simulated candidate'), {
          prepared,
          active,
          last,
        });
        assert.equal(advisory.draft.step, 'reconcile');
        assert.equal(advisory.authority, false);
      }
      const when = (state) => Date.parse(chain.events.find((e) => e.state === state)?.recordedAt);
      const prior = { receipt: r, receiptSha256: receiptPins.get(id), previous: q.current };
      const work = join(tmp, id);
      fs.mkdirSync(work, { mode: 0o700 });
      const latest = id === cut;
      const candidate = latest ? await preview(work, S, prior, q.current) : null;
      const built = latest ? candidate.website : await build(work, ref, prior, S);
      if (latest) assert.equal(candidate.state, 'NO_NEW_RELEASE');
      assert.equal(built.receipts.length, 2);
      assert.deepEqual(built.receipts[0].hashes, r.hashes);
      assert.equal(built.receipts[0].loaded, r.listingCount);
      const payload = json(join(work, 'preview-a/publication.json'));
      const loaded = await siteData.loadPublication(async () => ({ ok: true, json: async () => payload }));
      const urls = loaded.jobs.flatMap((j) => [j.url, ...siteData.additionalLinks(j.additional)]);
      const source = allLinks(parse(join(data, id, csv)).rows);
      assert.deepEqual(urls.sort(), source.sort());
      comparison.website(siteData, parse(join(data, id, csv)), loaded.jobs);
      if (latest) {
        const corrupt = structuredClone(payload);
        corrupt.jobs += ' ';
        await assert.rejects(
          siteData.loadPublication(async () => ({ ok: true, json: async () => corrupt })),
          /integrity/,
        );
        const integrity = await import(join(S, 'scripts/publication/integrity.mjs'));
        const broken = join(work, 'bad-assets');
        fs.cpSync(join(work, 'preview-a'), broken, { recursive: true });
        fs.appendFileSync(join(broken, 'style.css'), '/* drift */');
        await assert.rejects(integrity.inspectAssets(broken, r.hashes), /hashes differ/);
        details.siteControls = { corruptBundle: 'rejected', assetDrift: 'rejected' };
      }
      assert.equal(Object.keys(r.hashes).length, 8);
      assert.equal(chain.events.filter((e) => e.state.includes('uncertain')).length, 1);
      const earliest = layout.get(id)?.ck || [];
      const age = (instant) =>
        earliest.length && Number.isFinite(instant)
          ? rounded((instant - Math.min(...earliest.map((a) => a.time))) / 60000)
          : null;
      const row = {
        id,
        rows: r.listingCount,
        links: new Set(urls).size,
        assets: Object.keys(r.hashes).length,
        builds: 2,
        matchedPrimaryChecks: earliest.length,
        ageAtCaptureMin: age(Date.parse(m.capturedAt)),
        ageAtUploadMin: age(when('version-upload-intended')),
        ageAtPromotionMin: age(when('promotion-intended')),
        uncertain: chain.events.filter((e) => e.state.includes('uncertain')).length,
      };
      releases.push(row);
    });
  }
  // Read saved backup proof only. Exercise real relationships and reject mismatches.
  await test('December 14 recovery with zero new imports', () => {
    const dir = join(evidence, 'recovery-20261214-7thb5g2I'),
      before = (n) => json(join(dir, 'before', n + '.json'));
    const d = {
      packageRun: '20261214-0605',
      historyBackup: before('daily-history-backup'),
      refreshRun: before('refresh-run'),
      journal: before('jobs-history.duckdb.history-operation'),
      validation: before('validation'),
      backupState: json(join(dir, 'daily-backup-state.json')),
      supplement: json(join(dir, 'history-backup-only.json')),
    };
    const status = (x) => daily('evidence').resolve(x).state;
    assert.equal(status(d), 'RECOVERED');
    assert.equal(d.supplement.Imported, 0);
    assert.equal(status({ ...d, supplement: null }), 'BACKUP_REQUIRED');
    for (const change of [{ DatabaseHash: sha('wrong') }, { Imported: 1 }])
      assert.equal(status({ ...d, supplement: { ...d.supplement, ...change } }), 'MISMATCH');
    details.backup = {
      id: d.packageRun,
      status: status(d),
      repairImports: d.supplement.Imported,
      negativeChecks: 3,
    };
  });
  await test('Planner respects duplicate, paused edition, midnight and ownership evidence', () => {
    const base = { id: cut, generation: 'fixture' },
      d = { day: ymd(cut), done: true, packageId: cut, generation: base.generation };
    const today = '2026-12-17',
      next = { today, action: 'run', days: [d], base, published: cut };
    assert.equal(plan(next), 'COLLECT');
    assert.equal(plan({ ...next, today: d.day }), 'DUPLICATE');
    assert.equal(plan({ ...next, published: original }), 'QUALITY_REVIEW_REQUIRED');
    assert.equal(plan({ ...next, published: original, days: [] }), 'RECOVERY_REQUIRED');
    const interrupted = { ...next, days: [d, { day: today, done: false }] };
    assert.equal(plan(interrupted), 'RECOVERY_REQUIRED');
    assert.equal(plan({ ...interrupted, action: 'recover' }), 'RESUME');
    assert.throws(() => plan({ ...next, base: { id: original } }), /behind publication/);
    const locked = join(tmp, 'owner');
    fs.mkdirSync(locked);
    fs.writeFileSync(join(locked, 'operation.lock'), 'synthetic busy owner');
    assert.throws(() => daily('admission').idle(locked), { code: 'OWNED' });
    check(fs.existsSync(join(locked, 'operation.lock')), 'Busy marker removed');
  });
  const time = '2026-12-17T12:15:00.000Z',
    clock = Date.parse(time),
    history = { parent: null, items: [] };
  const policyFixture = {},
    replayPages = new Map();
  await test('Reparse archived employer evidence and apply all four rules', () => {
    const observations = recorded(registry, rules, time, replayPages);
    const dir = join(data, original),
      input = parse(join(dir, csv)),
      top = parse(join(dir, '03_top_matches_full.csv')).rows;
    const checks = restored(dir, input.headers).rows.map((r) =>
      observations.has(r[primary]) ? { ...r, UrlCheckCheckedAt: time } : r,
    );
    const context = { observations, history, metrics: {}, elapsedMs: 0 };
    // Fictional next-day timestamps live ONLY in memory. Keep failed checks and unresolved cases.
    const result = daily('stage').stage(dir, input.headers, checks, registry, time, new Map(), context);
    const { audit, rows } = result;
    const expected = parse(join(data, cut, csv)).rows;
    assert.equal(rows.length, 801);
    assert.deepEqual(allLinks(rows).sort(), allLinks(expected).sort());
    const report = manager.report(audit);
    assert.equal(report.reused, 4);
    assert.deepEqual(unique(audit.corrections.reviews.map((r) => r.id)), [
      '19066',
      '5042490101',
      '5042595101',
      '9449',
    ]);
    assert.equal(report.unresolved, 4);
    assert.equal(audit.alternates[0].action, 'REVIEW');
    manager.validateAudit(registry, audit, history);
    assert.throws(() => manager.validateAudit(registry, audit, history, clock));
    const fields = {},
      fieldCases = [];
    const expectedByUrl = new Map(expected.map((r) => [r[primary], r]));
    for (const row of rows) {
      const want = expectedByUrl.get(row[primary]);
      check(want, 'Unexpected primary');
      for (const k of input.headers)
        if (want[k] !== row[k]) {
          increments(fields, k);
          fieldCases.push([row.Company, k, row[k], want[k]]);
        }
    }
    assert.deepEqual(
      fieldCases.sort(),
      [
        ['Axway', 'Location', '', 'US-Remote'],
        ['Axway', 'Work Arrangement', 'Unknown', 'Remote'],
        ['Usap', 'Location', '', 'US-Remote'],
        ['Usap', 'Work Arrangement', 'Unknown', 'Remote'],
      ].sort(),
    );
    details.corrections = {
      mockClock: time,
      archivedRoutes: observations.size,
      sourceRows: input.rows.length,
      outputRows: rows.length,
      retained: linkSet(rows).size,
      fieldDifferences: fields,
      differentEmployers: unique(fieldCases.map((v) => v[0])),
      reused: report.reused,
      unresolved: report.unresolved,
      conflictingReasons: audit.conflicts.length,
      alternate: audit.alternates[0].action,
    };
    const base = {
      policy: registry,
      top: top.filter((s) => observations.has(s.URL)),
      context,
      asOf: time,
      checks: checks.filter((r) => observations.has(r[primary])),
      rows: input.rows.filter((r) => observations.has(r[primary])),
    };
    const clean = evaluate(base).audit;
    assert.equal(clean.conflicts.length, 0);
    assert.equal(clean.changes.length, 4);
    Object.assign(policyFixture, { base, clean, held: audit, top });
  });
  await test('Expiry boundary, delayed release and changed facts', () => {
    const { base, clean } = policyFixture;
    assert.equal(daily('correction-evidence').windowMs, 3600000);
    const valid = (delta) => manager.validateAudit(registry, clean, history, clock + delta);
    valid(0);
    valid(3600000);
    assert.throws(() => valid(3600001), /Stale correction evidence/);
    const delays = [];
    assert.equal(releases.length, fullChain.length);
    for (const r of releases) {
      check(r.ageAtPromotionMin != null && r.ageAtUploadMin != null, 'Missing URL observation for ' + r.id);
      // Relative delay only, never a claim about which historical correction was required.
      const lag = r.ageAtPromotionMin * 60000;
      if (lag > 3600000) {
        assert.throws(() => valid(lag), /Stale correction evidence/);
        delays.push(r.id);
      } else valid(lag);
    }
    for (const url of approved) {
      const changed = structuredClone(base);
      changed.context.observations.get(url).facts = sha('different employer facts');
      const a = evaluate(changed).audit;
      assert.equal(manager.report(a).materialChanges, 1);
      assert.equal(manager.report(a).reused, 3);
      const absent = structuredClone(base);
      absent.context.observations.delete(url);
      const b = evaluate(absent).audit;
      assert.equal(manager.report(b).reused, 3);
      assert.equal(manager.report(b).newDecisions, 0);
      assert.equal(manager.report(b).unresolved, 1);
    }
    assert.equal(delays.length, fullChain.length);
    details.expiry = {
      at60Minutes: 'accepted',
      oneMillisecondLater: 'held',
      simulatedDelayedHolds: delays.length,
      delaysReplayed: releases.length,
      missingOrChangedRouteCases: approved.length * 2,
    };
  });
  await test('An unchanged watch list cannot silently approve itself', () => {
    const { base, top } = policyFixture,
      { norm } = daily('correction-evidence');
    const watched = top.filter((s) =>
      registry.reviewOnly.some(
        (r) =>
          r.urls.includes(s.URL) || (s.ATS === r.ats && s.RawJobId === r.id && s.CompanyKey === r.company),
      ),
    );
    const testInput = structuredClone(base);
    for (const row of watched) {
      testInput.top.push(row);
      // Positive identity control. No resolution is attached to these isolated test inputs.
      const visible = {
        Title: row.Title,
        Company: row.Company,
        Location: '',
        'Work Arrangement': 'Unknown',
        [primary]: row.URL,
        'Additional Apply Links': '',
      };
      testInput.rows.push(visible);
      testInput.checks.push({
        ...visible,
        UrlCheckStatus: 'Good',
        UrlCheckOutcome: 'passed',
        UrlCheckHttpStatus: 200,
        UrlCheckCheckedAt: time,
      });
      testInput.context.observations.set(row.URL, {
        route: sha(row.URL),
        checkedAt: time,
        verified: true,
        title: norm(row.Title),
        sample: sha('synthetic match'),
        facts: sha('mocked matching facts'),
        outcome: 'passed',
      });
    }
    const a = evaluate(testInput).audit;
    assert.equal(a.corrections.reviews.length, 4);
    assert(a.corrections.reviews.every((r) => r.matches));
    assert.equal(a.conflicts.length, 4);
    testInput.context.history = { parent: null, items: a.corrections.items, issues: a.corrections.issues };
    const second = manager.report(evaluate(testInput).audit);
    assert.equal(second.newDecisions, 0);
    assert.equal(second.unresolved, 4);
    details.watch = {
      matches: a.corrections.reviews.length,
      stillOpen: second.unresolved,
      newDecisions: second.newDecisions,
    };
  });
  await test('Missing approval and lost source evidence', () => {
    const { base } = policyFixture;
    for (const key of ['authority', 'sourceCsv']) {
      const input = structuredClone(base);
      input.policy[key].reference = join(tmp, 'nonexistent-' + key);
      if (key === 'authority') assert.throws(() => evaluate(input), { code: 'ENOENT' });
      else assert.equal(manager.report(evaluate(input).audit).unresolved, 4);
    }
  });
  await test('Supervised controller, two days and eleven preparation interruptions', async () => {
    details.controller = await require('./replay/controller')({
      lib,
      tmp,
      clock,
      policyRef,
      baselineRef,
      privateState: join(A, 'daily-supervised'),
      feed,
      site,
      registry,
      history,
      config,
      policyFixture,
      replayPages,
      recordedFailures,
      cut,
    });
  });
  if (details.archive) {
    delete details.archive.unpaired;
  }
  console.log(JSON.stringify({ checks: phases.length, passed: phases, failures, details }));
};
if (!process.env.GDJ_REPLAY_TMP) runIsolated();
else
  run().catch((e) => {
    console.error(e.stack);
    process.exitCode = 1;
  });
