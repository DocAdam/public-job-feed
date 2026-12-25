'use strict';
// Private, read-only release inputs. Never invoke the supervisor or dispatch a release step.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { loadPackage } = require('../../scripts/publication-quality-review');
const { identityIndex, identityKey, findTop } = require('../publication-quality-review');
const { parseCsvRecords, rowsToCsv } = require('../csv');
const { sha } = require('../fixture-trend-contract');
const { urlOutcome } = require('../url-check-outcomes');
const { pinned } = require('./settings');
const { routes } = require('./policy');
const { checkFindings } = require('./exceptions');
const { spreadsheetRows } = require('../export-validation');

const primary = 'Apply Link';
const alternate = 'Additional Apply Links';
const stringify = JSON.stringify;
const digest = (value) => sha(stringify(value));
const routeKey = (url) => (url.startsWith('sha256:') ? url.slice(7) : sha(url));

function named(refs, filename) {
  const matches = refs.filter((r) => path.basename(r.reference) === filename);
  assert.equal(matches.length, 1, 'Missing or ambiguous evidence for ' + filename);
  return pinned(matches[0]);
}

function verifyReceipt(r) {
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.recordType, 'observed-production-publication-receipt');
  assert.equal(r.state, 'publication-completed');
  assert.equal(r.trafficPercent, 100);
  assert.match(r.packageId, /^\d{8}-\d{4}$/);
  for (const ref of r.evidence) {
    assert.equal(fs.realpathSync(ref.reference), ref.reference);
    assert.equal(sha(fs.readFileSync(ref.reference)), ref.sha256, 'Changed receipt evidence');
  }
}

async function readEvidence(ref) {
  const r = pinned(ref);
  verifyReceipt(r);
  const prior = pinned(r.previousRelease.receipt);
  const shadow = named(r.evidence, 'approved-shadow-result.json').status.lastSuccess;
  const quality = named(r.evidence, 'quality-' + r.handoffId + '.json');
  const comparison = pinned(shadow.quality);
  const inputs = named(quality.evidence, 'quality-input.json');
  const { latestAccepted: accepted, latestPublished: published, handoff } = shadow;
  assert.notEqual(r.packageId, prior.packageId);
  assert.equal(published.receiptSha256, r.previousRelease.receipt.sha256);
  assert.equal(handoff.state, 'verified-and-approved');
  assert.deepEqual(
    [accepted.packageId, accepted.listingCount, handoff.handoffId, handoff.manifestSha256],
    [r.packageId, r.listingCount, r.handoffId, r.manifestSha256],
  );
  assert.deepEqual(
    [quality.packageId, quality.handoffId, quality.manifestSha256, quality.decisionState],
    [r.packageId, r.handoffId, r.manifestSha256, 'accepted-exceptions'],
  );
  assert.deepEqual(
    [comparison.type, comparison.currentPackage, comparison.previousPackage],
    ['review_only', r.packageId, prior.packageId],
  );
  assert.deepEqual(
    [
      published.packageId,
      published.manifestSha256,
      inputs.previous.manifestSha256,
      inputs.current.manifestSha256,
    ],
    [prior.packageId, prior.manifestSha256, prior.manifestSha256, r.manifestSha256],
  );
  assert.equal(inputs.current.handoff, handoff.reference);
  const previous = await loadPackage(inputs.previous);
  const current = await loadPackage(inputs.current);
  assert.deepEqual(
    [previous.packageId, current.packageId, current.finalRows.length],
    [prior.packageId, r.packageId, r.listingCount],
  );
  const urls = current.finalRows.flatMap(routes);
  if (r.routeHash || r.applicationRoutes || quality.review) {
    assert.equal(urls.length, r.applicationRoutes);
    assert.equal(digest(urls), r.routeHash);
  }
  for (const event of comparison.events) {
    assert.deepEqual(event.evidenceReferences, {
      previous: previous.references,
      current: current.references,
    });
  }
  let candidate,
    audit,
    asOf = shadow.evaluatedAt,
    omissions = [];
  if (quality.source) {
    candidate = pinned(quality.source);
    assert.deepEqual(
      [
        candidate.packageId,
        candidate.handoffId,
        candidate.manifestSha256,
        candidate.comparison,
        candidate.previousReceipt,
        candidate.generation,
      ],
      [
        r.packageId,
        r.handoffId,
        r.manifestSha256,
        shadow.quality.sha256,
        published.receiptSha256,
        accepted.generation,
      ],
    );
    audit = candidate.audit;
    asOf = candidate.quality.asOf;
    assert.equal(digest(audit), quality.auditDigest);
  }
  if (quality.review || quality.exceptions.some((e) => e.url) || audit?.conflicts.length) {
    const review = pinned(quality.review);
    assert.deepEqual(
      [review.source, review.routeHash, review.qa.sha256, review.auditDigest],
      [quality.source, r.routeHash, shadow.quality.sha256, digest(audit)],
    );
    checkFindings(candidate, quality, review, quality.review);
    for (const entry of review.exceptions)
      assert.equal(entry.routeInAcceptedPackage, urls.includes(entry.url));
    if (review.historyDecisionEvidence) {
      const { grant, proof } = pinned(review.historyDecisionEvidence);
      assert.equal(grant.id, r.packageId);
      omissions = grant.omissions.map((x) => {
        const record = proof.find((p) => p.record.url === x.route);
        assert.equal(digest(record), x.evidence);
        return {
          ...x,
          outcome: record.outcome,
          reason: record.reason,
          http: record.chain.map((c) => c.http_status),
          finalHttp: record.http,
        };
      });
    }
  }
  assert(Number.isFinite(Date.parse(asOf)));
  return {
    previous,
    current,
    comparison,
    audit,
    omissions,
    asOf,
    receipt: r,
    ref,
    comparisonRef: { reference: shadow.quality.reference, sha256: shadow.quality.sha256 },
  };
}

function indexPackage(pkg) {
  const top = identityIndex(pkg.topRows);
  const checks = new Map(),
    final = new Map(),
    byRoute = new Map();
  for (const row of pkg.reviewRows) {
    const key = routeKey(row[primary]);
    const computed = urlOutcome(row);
    const conflict = checks.has(key) || (row.UrlCheckOutcome && row.UrlCheckOutcome !== computed);
    checks.set(key, {
      outcome: conflict ? 'conflicting' : computed,
      http: row.UrlCheckHttpStatus,
      checkedAt: row.UrlCheckCheckedAt,
      code: row.UrlCheckReasonCode,
      reason: row.UrlCheckIssue,
    });
  }
  for (const row of pkg.finalRows) {
    assert(!final.has(row[primary]), 'Duplicate primary');
    final.set(row[primary], row);
    for (const url of routes(row)) {
      if (!byRoute.has(url)) byRoute.set(url, []);
      byRoute.get(url).push(row);
    }
  }
  return { top, checks, final, byRoute };
}

function buildReport(data, tracker = []) {
  const { current, previous, comparison, audit, omissions, asOf, receipt, ref, comparisonRef } = data;
  const now = indexPackage(current),
    before = indexPackage(previous);
  const events = new Map(),
    findings = new Map(),
    saved = new Map();
  for (const e of comparison.events) {
    const url = (e.current || e.previous)[primary];
    assert(!events.has(url), 'Ambiguous comparison URL');
    events.set(url, e);
  }
  for (const [i, f] of (audit?.conflicts || []).entries()) {
    if (!findings.has(f.url)) findings.set(f.url, []);
    findings.get(f.url).push({ number: i + 1, url: f.url, reason: f.reason });
  }
  for (const row of tracker) {
    const url = row['Application URL'];
    assert.equal(row.Edition, receipt.packageId, 'Wrong review edition');
    assert.equal(sha(url), row['URL SHA-256'], 'Review URL changed');
    assert(!saved.has(url), 'Duplicate review entry');
    saved.set(url, row);
  }
  // A report has one editable row per posting. Recover its previously grouped
  // routes without reimporting editorial history or trusting cached outcomes.
  const grouped = new Map();
  for (const row of saved.values()) {
    if (!row['Receipt SHA-256'] || !row['Related routes']) continue;
    for (const route of JSON.parse(row['Related routes'])) {
      assert(
        typeof route.url === 'string' && route.url && !saved.has(route.url) && !grouped.has(route.url),
        'Duplicate or invalid grouped route',
      );
      grouped.set(route.url, { identity: row['Posting identity'], tracker: route.tracker });
    }
  }
  const supplemental = new Map(
    (audit?.alternates || []).flatMap((g) =>
      g.evidence.map((x) => [
        x.route,
        { outcome: x.outcome, http: x.http, checkedAt: x.at, code: x.reasonCode },
      ]),
    ),
  );
  const groups = new Map();
  const summary = {
    findings: 0,
    affected: 0,
    affectedPublished: 0,
    affectedExcluded: 0,
    published: 0,
    excluded: 0,
    inconclusive: 0,
    rateLimited: 0,
    priorInvalidAdditions: 0,
    over14Days: 0,
    confirmedRemovals: [],
  };
  const urls = new Set([
    ...findings.keys(), ...now.final.keys(), ...events.keys(), ...saved.keys(), ...grouped.keys(),
  ]);
  for (const url of urls) {
    const event = events.get(url),
      oldUrl = event?.previous?.[primary] || url;
    const post = now.final.get(url),
      old = before.final.get(oldUrl);
    const included = now.byRoute.has(url),
      flags = findings.get(url) || [];
    const key = sha(url),
      check = now.checks.get(key) || supplemental.get(key);
    const prior = before.checks.get(sha(oldUrl));
    const source = now.top.get(url)?.length === 1 ? now.top.get(url)[0].row : null;
    const side = included || source ? now : before;
    const owners = side.byRoute.get(url) || [];
    assert(owners.length <= 1 || !flags.length, 'Ambiguous finding on shared route');
    const owner = owners.length === 1 ? owners[0] : null;
    const identity = findTop(side.top, url)?.identity;
    const ownerUrl = owner?.[primary] || url;
    const id =
      identityKey(identity || findTop(side.top, ownerUrl)?.identity) || 'unresolved-url:' + sha(ownerUrl);
    const manual = saved.get(url);
    const reasons = new Set();
    if (flags.length) {
      reasons.add('Audit');
      summary.findings += flags.length;
    }
    const omission = omissions.find((x) => x.route === url);
    if (omission) {
      assert(!included && flags.length && identity?.postingId === omission.id);
      reasons.add('Recorded omission');
    }
    if (event?.type === 'identity_ambiguous') reasons.add('Uncertain identity');
    if (event?.type === 'removed') {
      if (check?.outcome === 'confirmedInvalid' && !included) {
        summary.confirmedRemovals.push({ id, url, check });
      } else reasons.add(check ? 'Removed with ' + check.outcome : 'Removed without current check');
    }
    if (event?.changes?.['Work Arrangement']) reasons.add('Work arrangement changed');
    if (event?.changes?.[primary]) reasons.add('Primary link changed');
    if (event?.changes?.[alternate]) reasons.add('Additional links changed');
    if (event?.review?.classification === 'conflicting_evidence') reasons.add('Conflicting evidence');
    if (post) {
      if (before.byRoute.has(url) && !before.final.has(url)) reasons.add('Previously an alternate link');
      if (url.startsWith('http:')) reasons.add('HTTP link');
      const age = (Date.parse(asOf) - Date.parse(post['Last Checked'])) / 86400000;
      if (age > 14) {
        reasons.add('Source over 14 days');
        summary.over14Days++;
      } else if (age > 7) reasons.add('Source over 7 to 14 days');
      else if (!Number.isFinite(age)) reasons.add('Unknown source age');
      if (check?.outcome === 'rateLimited' || check?.outcome === 'otherInconclusive') {
        summary.inconclusive++;
        if (check.outcome === 'rateLimited') summary.rateLimited++;
        reasons.add(check.outcome === 'rateLimited' ? 'Rate limited' : 'Other inconclusive result');
        if (prior?.outcome === 'confirmedInvalid') reasons.add('Prior link failure');
        if (event?.type === 'added' && event.review.classification === 'previously_invalid_requires_review')
          summary.priorInvalidAdditions++;
      } else if (check?.outcome !== 'passed') reasons.add(check?.outcome || 'No primary check');
    }
    const alias = grouped.get(url);
    if (manual || alias) {
      assert(owners.length <= 1, 'Ambiguous review on shared route');
      assert(owner || post || old || flags.length, 'Review item absent from release evidence');
    }
    if (alias) assert.equal(alias.identity, id, 'Grouped route identity changed');
    if (manual) {
      if (manual['Posting identity']) assert.equal(manual['Posting identity'], id, 'Review identity changed');
      if (manual['Receipt SHA-256']) assert.equal(manual['Receipt SHA-256'], ref.sha256);
    }
    const related =
      post &&
      routes(post).some(
        (link) =>
          findings.has(link) &&
          (!findTop(now.top, link) || identityKey(findTop(now.top, link).identity) === id),
      );
    if (!reasons.size && !manual && !alias && !related) continue;
    if (!groups.has(id)) groups.set(id, []);
    const status = manual?.['Review status'] ?? (omission ? 'Recorded' : 'Open');
    const notes = manual?.Notes ?? '';
    const history = JSON.parse(manual?.['Resolution history'] || '[]');
    assert(Array.isArray(history));
    if (history.at(-1)?.status !== status || history.at(-1)?.notes !== notes)
      history.push({ status, notes, recordedAt: new Date().toISOString() });
    const times = [
      prior?.checkedAt,
      check?.checkedAt,
      omission?.observed,
      old?.['Last Checked'],
      post?.['Last Checked'],
      source?.FetchedAt,
    ]
      .map(Date.parse)
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    const advisory = manual?.['Tracker issues'] ?? manual?.Issues ?? alias?.tracker?.issues ?? '';
    const detail = manual?.['Tracker evidence'] ?? manual?.Evidence ?? alias?.tracker?.evidence ?? '';
    groups.get(id).push({
      'Review status': status,
      Notes: notes,
      Publication: included ? 'Published' : 'Excluded',
      Employer: post?.Company || source?.Company || owner?.Company || old?.Company || manual?.Employer || '',
      'Job title': post?.Title || source?.Title || owner?.Title || old?.Title || manual?.['Job title'] || '',
      Issues: [...new Set([...reasons, ...advisory.split(' | ').filter(Boolean)])].join(' | '),
      'Audit findings': stringify(flags),
      'Application URL': url,
      'Related routes': '',
      'Group primary': ownerUrl !== url ? ownerUrl : '',
      'Additional URLs': post?.[alternate] ?? owner?.[alternate] ?? old?.[alternate] ?? '',
      'Previous primary': oldUrl !== url ? oldUrl : '',
      'Previous alternate URLs': old?.[alternate] || '',
      'Current outcome': check?.outcome || 'unchecked',
      'Previous outcome': prior?.outcome || 'unchecked',
      'Current evidence': stringify(check || null),
      'Previous evidence': stringify(prior || null),
      'Omission observed': omission?.observed || '',
      'Omission country': omission?.country || '',
      'Omission proof': stringify(omission || null),
      'First observation': times.length ? new Date(times[0]).toISOString() : '',
      'Last observation': times.length ? new Date(times.at(-1)).toISOString() : '',
      Comparison: event?.type || '',
      Changes: stringify(event?.changes || {}),
      'Posting identity': id,
      Edition: current.packageId,
      'Previous edition': previous.packageId,
      'URL SHA-256': key,
      'Resolution history': stringify(history),
      'Tracker issues': advisory,
      'Tracker evidence': detail,
      'Tracker check':
        manual?.['Tracker check'] ??
        alias?.tracker?.check ??
        stringify(
          Object.fromEntries(Object.entries(manual || {}).filter(([k]) => /HTTP|link result/.test(k))),
        ),
      'Receipt SHA-256': ref.sha256,
      'Comparison SHA-256': comparisonRef.sha256,
      'Evidence reference': ref.reference,
      'Comparison reference': comparisonRef.reference,
    });
  }
  const rows = [];
  for (const group of groups.values()) {
    // A provider identity may have multiple observations. Keep each route's
    // outcome and original finding separate, including excluded aliases.
    const row = group.find((x) => now.final.has(x['Application URL'])) || group[0];
    const published = group.some((x) => x.Publication === 'Published');
    if (group.length > 1) {
      const others = group.filter((x) => x !== row);
      row['Related routes'] = stringify(
        others.map((x) => ({
          url: x['Application URL'],
          alternates: x['Additional URLs'],
          publication: x.Publication,
          previous: JSON.parse(x['Previous evidence']),
          current: JSON.parse(x['Current evidence']),
          changes: JSON.parse(x.Changes),
          previousPrimary: x['Previous primary'],
          previousAlternates: x['Previous alternate URLs'],
          omission: JSON.parse(x['Omission proof']),
          tracker: saved.has(x['Application URL']) || grouped.get(x['Application URL'])?.tracker
            ? { issues: x['Tracker issues'], evidence: x['Tracker evidence'], check: x['Tracker check'] }
            : undefined,
        })),
      );
      row['Audit findings'] = stringify(group.flatMap((x) => JSON.parse(x['Audit findings'])));
      row.Issues = [...new Set(group.flatMap((x) => x.Issues.split(' | ')).filter(Boolean))]
        .sort()
        .join(' | ');
      row['First observation'] =
        group
          .map((x) => x['First observation'])
          .filter(Boolean)
          .sort()[0] || '';
      row['Last observation'] = group
        .map((x) => x['Last observation'])
        .sort()
        .at(-1);
      const imported = others.filter((x) => saved.has(x['Application URL']));
      if (imported.length) {
        const reviews = group.filter((x) => saved.has(x['Application URL']));
        const first = reviews[0];
        for (const x of reviews)
          assert(
            x.Notes === first.Notes && x['Review status'] === first['Review status'],
            'Multiple reviews for the same identity need reconciliation',
          );
        if (!saved.has(row['Application URL'])) {
          for (const k of [
            'Review status',
            'Notes',
            'Resolution history',
            'Tracker issues',
            'Tracker evidence',
            'Tracker check',
          ])
            row[k] = first[k];
        }
        const history = JSON.parse(row['Resolution history']);
        history.unshift(
          ...imported.map((x) => ({
            url: x['Application URL'],
            status: x['Review status'],
            notes: x.Notes,
            history: JSON.parse(x['Resolution history']),
          })),
        );
        row['Resolution history'] = stringify(history);
      }
    }
    row.Publication = published ? 'Published' : 'Excluded';
    summary[published ? 'published' : 'excluded']++;
    if (row['Audit findings'] !== '[]') {
      summary.affected++;
      summary[published ? 'affectedPublished' : 'affectedExcluded']++;
    }
    rows.push(row);
  }
  summary.unresolvedKeys = rows.filter((x) => x['Posting identity'].startsWith('unresolved-url:')).length;
  const rowSet = trackerDigest(rows);
  for (const row of rows) row['Row set SHA-256'] = rowSet;
  assert.equal(summary.findings, audit?.conflicts.length || 0);
  return { rows, summary };
}

function privatePath(filename, directory = false) {
  const s = fs.lstatSync(filename);
  assert.equal(fs.realpathSync(filename), filename, 'Use a canonical private path');
  assert(directory ? s.isDirectory() : s.isFile() && s.nlink === 1);
  assert(s.uid === process.getuid() && !(s.mode & 0o077), 'Owner-only access required');
}

function trackerDigest(rows) {
  return digest(rows.map((row) => [row['Posting identity'], row['URL SHA-256']]).sort());
}

function readTracker(bytes, generated) {
  const { headers, rows } = parseCsvRecords(bytes.toString());
  for (const name of [
    'Edition',
    'Review status',
    'Notes',
    'Application URL',
    'URL SHA-256',
    ...(generated ? ['Posting identity', 'Receipt SHA-256', 'Resolution history'] : []),
  ])
    assert(headers.includes(name), 'Missing tracker column ' + name);
  if (generated) {
    const expected = trackerDigest(rows);
    for (const row of rows) {
      assert.equal(row['Row set SHA-256'], expected, 'Incomplete or changed review row set');
      for (const name of headers) {
        // Undo a literal-text marker only when the shared encoder would insert it.
        if (row[name].startsWith("'")) {
          const value = row[name].slice(1);
          if (spreadsheetRows([name], [{ [name]: value }])[0][name] === row[name]) row[name] = value;
        }
      }
      assert(row['Resolution history'] && row['Posting identity'] && row['Receipt SHA-256']);
    }
  }
  return rows;
}

// The only mutable output is the edition-specific report. Compare its input
// bytes again before replacement. Never use the original tracker as a target.
function saveReport(data, dir, trackerPath) {
  privatePath(dir, true);
  assert.match(data.receipt.packageId, /^\d{8}-\d{4}$/);
  const output = path.join(dir, 'GDJ-' + data.receipt.packageId + '-review.csv');
  const lock = output + '.lock';
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    let previous,
      tracker = [];
    if (fs.lstatSync(output, { throwIfNoEntry: false })) {
      privatePath(output);
      previous = fs.readFileSync(output);
      tracker = readTracker(previous, true);
    } else if (trackerPath) {
      privatePath(trackerPath);
      tracker = readTracker(fs.readFileSync(trackerPath), false);
    }
    const { rows, summary } = buildReport(data, tracker);
    if (previous) assert.equal(rows.length, tracker.length, 'Review row count changed');
    const headers = rows.length
      ? Object.keys(rows[0])
      : [
          'Review status',
          'Notes',
          'Posting identity',
          'Edition',
          'Application URL',
          'URL SHA-256',
          'Resolution history',
          'Receipt SHA-256',
        ];
    const bytes = Buffer.from('\ufeff' + rowsToCsv(headers, spreadsheetRows(headers, rows, output)));
    assert.deepEqual(readTracker(bytes, true), rows, 'Review CSV did not round trip');
    const changed = !previous?.equals(bytes);
    if (changed) {
      const temp = output + '.' + randomUUID();
      fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
      if (previous) {
        privatePath(output);
        assert(previous.equals(fs.readFileSync(output)), 'Edited while generating review');
      } else assert(!fs.lstatSync(output, { throwIfNoEntry: false }));
      fs.renameSync(temp, output);
    }
    return {
      status: changed ? 'SAVED' : 'UNCHANGED',
      output,
      sha256: sha(bytes),
      receipt: data.ref,
      comparison: data.comparisonRef,
      ...summary,
    };
  } finally {
    fs.unlinkSync(lock);
  }
}

module.exports = { readEvidence, buildReport, readTracker, saveReport };
