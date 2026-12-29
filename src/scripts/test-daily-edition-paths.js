'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { sha, file, json } = require('../lib/fixture-trend-contract');
const {
  upload,
  review,
  summary,
  datedAudit,
  recordDelivery,
  deliveryPin,
  checkedDelivery,
} = require('../lib/daily/edition-paths');
const { pinned } = require('../lib/daily/settings');
const { reference } = require('../lib/daily/website');

function scratch(t) {
  const root = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/edition-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function fixture(t, day = 'day', previousMount) {
  const root = scratch(t);
  const dir = root + '/' + day,
    id = '20260605-1234';
  const link = dir + '/delivery',
    target = dir + '/.publication-handoff-F1XtuR';
  const pk = root + '/data/jobs/gsheet-package/',
    dated = pk + id;
  for (const name of [dated, pk + 'latest', target + '/consumer', target + '/private'])
    fs.mkdirSync(name, { recursive: true, mode: 0o700 });
  const csv = day === 'day' ? 'Title\nWriter\n'
    : 'Apply Link,Additional Apply Links\nhttps://example.invalid/apply,\n';
  const current = { id, count: 1, upload: sha(csv) };
  const value = {
    InputPath: dated + '/' + upload,
    ReviewCsv: dated + '/' + review,
    KeptRows: 1,
    DailyPolicy: { output: 1, reviewSha256: sha('checked'), topSha256: sha('top') },
  };
  const write = (name, data) => fs.writeFileSync(name, data, { mode: 0o600 });
  write(value.InputPath, csv);
  write(value.ReviewCsv, 'checked');
  write(dated + '/03_top_matches_full.csv', 'top');
  const audit = dated + '/' + summary;
  write(audit, JSON.stringify(value));
  write(pk + 'latest/' + summary, 'wrong edition');
  const { pin } = datedAudit(root, current);
  const manifest = {
    ...(day === 'day' ? {} : { handoffId: 'fixture-handoff' }),
    packageId: id,
    artifacts: {
      ['consumer/' + upload]: { sha256: current.upload },
      'private/url-check-summary.json': { sha256: pin.sha256 },
    },
  };
  write(target + '/handoff.json', JSON.stringify(manifest));
  write(target + '/consumer/' + upload, csv);
  write(target + '/private/url-check-summary.json', JSON.stringify(value));
  fs.symlinkSync(path.basename(target), link);
  const digest = sha(JSON.stringify(manifest));
  recordDelivery(dir, target, digest, current, pin);
  if (previousMount) {
    // Manufacture the prior mount only in the offline test receipt.
    const path = dir + '/delivery-pin.json';
    const receipt = json(path);
    previousMount(receipt);
    write(path, JSON.stringify(receipt));
  }
  const ref = deliveryPin(dir);
  const check = () => checkedDelivery(dir, ref, id, digest);
  if (!previousMount) check();
  return { root, dir, link, target, audit, current, ref, check, digest, pin, value };
}
test('dated audit selects the recorded package even with different latest contents', (t) => {
  const { root, current, pin, value, audit } = fixture(t);
  assert.deepEqual(datedAudit(root, current, pin).audit, value.DailyPolicy);
  assert.throws(() => datedAudit(root, { ...current, id: 'latest' }));
  assert.throws(() => datedAudit(root, { ...current, id: '20260606-1234' }));
  assert.throws(() => datedAudit(root, { ...current, upload: sha('other') }));
  assert.throws(() => datedAudit(root, { ...current, count: 2 }));
  fs.renameSync(audit, audit + '.saved');
  assert.throws(() => datedAudit(root, current, pin), { code: 'ENOENT' });
  fs.copyFileSync(audit + '.saved', audit);
  assert.throws(() => datedAudit(root, current, pin), /Dated audit changed/);
  fs.writeFileSync(
    audit,
    JSON.stringify({ ...value, ReviewCsv: value.ReviewCsv.replace(current.id, 'latest') }),
  );
  assert.throws(() => datedAudit(root, current));
});
test('a link is an exception only for the recorded delivery, never for generic pins', (t) => {
  const { dir, link, current, ref, digest, check, target, pin } = fixture(t);
  assert.throws(() => pinned({ reference: link + '/private/url-check-summary.json', sha256: pin.sha256 }));
  assert.equal(sha(check().csvBytes), current.upload);
  assert.throws(() => checkedDelivery(dir, ref, '20260606-1234', digest));
  assert.throws(() => checkedDelivery(dir, ref, current.id, sha('other')));
  assert.throws(() => recordDelivery(dir, target, digest, current, pin));
  fs.appendFileSync(ref.reference, ' ');
  assert.throws(check, /Delivery receipt changed/);
  fs.renameSync(ref.reference, ref.reference + '.saved');
  assert.throws(check, { code: 'ENOENT' });
});
for (const [label, alter] of Object.entries({
  'identical new link to original target': ({ link, target }) => {
    fs.renameSync(link, link + '.old');
    fs.symlinkSync(path.basename(target), link);
  },
  'retarget to byte-identical sibling': ({ link, target }) => {
    fs.cpSync(target, target + 'B', { recursive: true });
    fs.renameSync(link, link + '.old');
    fs.symlinkSync(path.basename(target) + 'B', link);
  },
  'new target at the same path': ({ target }) => {
    fs.renameSync(target, target + '.old');
    fs.cpSync(target + '.old', target, { recursive: true });
  },
  'absolute target': ({ link, target }) => {
    fs.renameSync(link, link + '.old');
    fs.symlinkSync(target, link);
  },
  'target alias': ({ target }) => {
    fs.renameSync(target, target + 'B');
    fs.symlinkSync(target + 'B', target);
  },
  'missing delivery': ({ link }) => fs.renameSync(link, link + '.old'),
  'directory instead of a link': ({ link, target }) => {
    fs.renameSync(link, link + '.old');
    fs.renameSync(target, link);
  },
  'manifest bytes': ({ target }) => fs.appendFileSync(target + '/handoff.json', ' '),
  'summary bytes': ({ target }) => fs.appendFileSync(target + '/private/url-check-summary.json', ' '),
  'CSV bytes': ({ target }) => fs.appendFileSync(target + '/consumer/' + upload, ' '),
  'dated audit bytes': ({ audit }) => fs.appendFileSync(audit, ' '),
  'indirect file with identical bytes': ({ target }) => {
    const name = target + '/consumer/' + upload;
    fs.renameSync(name, name + '.old');
    fs.symlinkSync(name + '.old', name);
  },
}))
  test('reject changed delivery evidence — ' + label, (t) => {
    const x = fixture(t);
    alter(x);
    assert.throws(x.check);
  });

// Explicit evidence input. No command is read from the fixture or executed.
if (process.env.GDJ_PATH_REPLAY)
  test('recorded Dec 17 delivery, selected audit and scratch recovery', async (t) => {
    const e = pinned({
        reference: fs.realpathSync(process.env.GDJ_PATH_REPLAY),
        sha256: '5b75cdad1f02896645215cb2c86f8321c617349abb7b4db5558a8077fe010819',
      }),
      day = path.dirname(e.delivery);
    const root = path.resolve(e.datedAudit, '../../../../..');
    assert.equal(fs.realpathSync(e.delivery), e.target);
    const { current, audit } = json(day + '/accepted.json');
    const original = json(day + '/candidate.json');
    assert.equal(file(day + '/candidate.json').sha256, json(day + '/done.json').candidate);
    assert.equal(current.id, e.packageId);
    assert.equal(current.upload, e.csv);
    const resolved = datedAudit(root, current);
    assert.equal(resolved.pin.reference, e.datedAudit);
    assert.equal(resolved.pin.sha256, e.urlSummary);
    assert.deepEqual(resolved.audit, audit);
    assert.deepEqual(await reference(root, current, e.delivery), original.current);
    assert.equal(original.current.manifestSha256, e.handoff);
    const dir = scratch(t),
      link = dir + '/delivery',
      target = dir + '/' + path.basename(e.target);
    fs.cpSync(e.target, target, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    fs.symlinkSync(path.basename(target), link);
    recordDelivery(dir, target, e.handoff, current, resolved.pin);
    const receipt = deliveryPin(dir);
    const recover = () => reference(root, current, link, receipt, resolved.pin);
    const first = await recover();
    assert.deepEqual(first, { ...original.current, handoff: link, deliveryPin: receipt });
    assert.deepEqual(await recover(), first);
    fs.renameSync(link, link + '.old');
    fs.symlinkSync(path.basename(target), link);
    await assert.rejects(recover(), /Delivery identity changed/);
    t.diagnostic(
      JSON.stringify({
        id: current.id,
        rows: current.count,
        identity: original.handoffId,
        summary: e.urlSummary,
        manifest: e.handoff,
        upload: e.csv,
      }),
    );
  });

function declineFixture(t, previousMount) {
  const day = '2026-06-05';
  const x = fixture(t, day, previousMount);
  const { root, dir, current, ref, digest, value } = x;
  const { checkProfile, assertOpen, verify } = require('../lib/daily/decline');
  const { record } = require('../lib/fixture-trend-contract');
  const pin = (reference, data) => ({ reference, sha256: record(reference, data).sha256 });
  const base = { ...current, generation: 'generation', database: sha('db') };
  const audit = value.DailyPolicy;
  const receipt = { packageId: '20260604-1234' };
  const priorReceipt = pin(root + '/receipt.json', receipt);
  const prior = { receipt, receiptSha256: priorReceipt.sha256 };
  const baseline = pin(root + '/baseline.json', {
    production: { receipt: priorReceipt.reference, sha256: priorReceipt.sha256 },
  });
  const work = dir + '/preview-fixture';
  fs.mkdirSync(work);
  const comparison = pin(work + '/qa.json', {});
  const view = pin(dir + '/view.json', {});
  const accepted = pin(dir + '/accepted.json', { current: base, audit,
    ...(previousMount && { auditPin: json(ref.reference).auditPin }) });
  const request = pin(dir + '/request.json', { day });
  const source = pin(dir + '/candidate.json', {
    packageId: base.id, generation: base.generation, database: base.database, listingCount: base.count,
    state: 'QUALITY_REVIEW_REQUIRED', previousReceipt: prior.receiptSha256, audit, work,
    comparison: comparison.sha256, handoffId: 'fixture-handoff', manifestSha256: digest,
    current: { deliveryPin: ref, handoff: dir + '/delivery' },
  });
  const selection = pin(dir + '/done.json', {
    request: request.sha256, candidate: source.sha256, readers: view,
  });
  const decision = {
    recordType: 'private editorial decision', decidedBy: 'owner', decision: 'decline publication',
    recordedAt: '2026-06-05T19:00:00Z', retainLocally: true, publicationAuthorized: false,
    approvedOperations: [], softwareHold: 'QUALITY_REVIEW_REQUIRED',
    source, selection, accepted, view, priorReceipt, comparison, deliveryPin: ref,
    packageId: base.id, historyGeneration: base.generation, listingCount: base.count,
    handoffId: 'fixture-handoff', manifestSha256: digest, applicationRoutes: 1,
    routeHash: sha(JSON.stringify(['https://example.invalid/apply'])), auditDigest: sha(JSON.stringify(audit)),
  };
  const c = { root, state: root, baseline, version: 2, declinedPublications: {} };
  const marker = dir + '/declined.json';
  const set = (patch) => {
    const bytes = JSON.stringify({ ...decision, ...patch });
    fs.writeFileSync(marker, bytes, { mode: 0o600 });
    c.declinedPublications[day] = sha(bytes);
  };
  const observe = () => {
    checkProfile(c);
    return verify(c, { day, dir, done: true }, base, prior, view);
  };
  return { ...x, c, day, receipt, decision, set, observe, marker, pin, assertOpen, checkProfile };
}

test('a decline binds the selected view, delivery, receipt, comparison, audit and routes', (t) => {
  const { c, dir, root, day, receipt, decision, set, observe, marker, pin, assertOpen, checkProfile } = declineFixture(t);
  assert.throws(observe);
  set({});
  assert.equal(observe().sha256, c.declinedPublications[day]);
  assert.throws(() => assertOpen(c, dir), /declined/);
  assert.throws(() => checkProfile({ state: root, version: 1 }), /Unpinned/);
  fs.appendFileSync(marker, ' ');
  assert.throws(observe, /Evidence changed/);
  for (const patch of [
    { approvedOperations: ['run'] }, { operation: {} }, { publicationAuthorized: true },
    { decidedBy: 'scheduler' }, { retainLocally: false }, { recordedAt: 'invalid' },
    { packageId: receipt.packageId }, { handoffId: 'other' }, { historyGeneration: 'other' },
    { auditDigest: sha('other') }, { routeHash: sha('other') }, { applicationRoutes: 2 },
    ...['source', 'selection', 'view', 'accepted', 'priorReceipt', 'deliveryPin', 'comparison']
      .map((key) => ({ [key]: { ...decision[key], sha256: sha('other') } })),
  ]) {
    set(patch);
    assert.throws(observe);
  }
  set({});
  for (const stage of ['prepared', 'attempt', 'completion']) {
    const name = dir + '/' + stage + '.json';
    pin(name, {});
    assert.throws(observe, /Reconcile/);
    fs.unlinkSync(name);
  }
  assert.equal(observe().sha256, c.declinedPublications[day]);
  fs.renameSync(marker, marker + '.saved');
  assert.throws(observe);
  assert.throws(() => assertOpen(c, dir), /declined/);
});

function priorDevice(record) {
  const old = record.auditPin.device + 1;
  record.auditPin.device = old;
  record.linkId[0] = record.targetId[0] = String(old);
}

test('restart preserves only the closed, pinned decline and leaves the receipt unchanged', (t) => {
  const x = declineFixture(t, priorDevice);
  x.set({});
  const bytes = fs.readFileSync(x.ref.reference);
  assert.throws(x.check, /Dated audit changed/);
  assert.equal(x.observe().sha256, x.c.declinedPublications[x.day]);
  assert.deepEqual(fs.readFileSync(x.ref.reference), bytes);
  assert.throws(() => x.assertOpen(x.c, x.dir), /declined/);
  x.pin(x.dir + '/attempt.json', {});
  assert.throws(x.observe, /Reconcile/);
});

for (const [reason, change] of Object.entries({
  'different link device': p => p.linkId[0] = String(p.auditPin.device + 1),
  'different target device': p => p.targetId[0] = String(p.auditPin.device + 1),
  'mixed audit device': p => p.auditPin.device++,
  'changed inode': p => p.auditPin.inode++,
  'changed mode': p => p.auditPin.mode++,
  'changed birth time': p => p.linkId[2] = '0',
  'changed target time': p => p.targetId[3] = '0',
  'changed digest': p => p.auditPin.sha256 = sha('other'),
})) test('restart still refuses ' + reason, (t) => {
  const x = declineFixture(t, p => { priorDevice(p); change(p); });
  x.set({});
  assert.throws(x.observe);
});

for (const field of ['link', 'target', 'audit']) test('restart refuses replacement of ' + field, (t) => {
  const x = declineFixture(t, priorDevice);
  x.set({});
  assert.equal(x.observe().sha256, x.c.declinedPublications[x.day]);
  const name = x[field];
  fs.renameSync(name, name + '.previous');
  if (field === 'link') fs.symlinkSync(path.basename(x.target), name);
  else fs.cpSync(name + '.previous', name, { recursive: true });
  assert.throws(x.observe);
});
