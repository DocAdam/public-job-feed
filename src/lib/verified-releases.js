'use strict';
// Local reader integration. Only the owner builds a fresh project. The publisher
// writes control files, readers write derivatives. No process reuses a project.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const { fromRoot } = require('./files');
const { directory, file, json, present, inventory, sha } = require('./fixture-trend-contract');
const { durableNew, syncDirectory } = require('./cooperative-claim');
const { verify, uuid } = require('./release-evidence');
const { resolveDispositions } = require('./package-snapshot-disposition');
const { readPackageTimestamp } = require('./package-time');
const storeName = '.verified-releases';
const profile = 'verified-readers.json';
const pack = (root) => path.join(root, 'data/jobs/gsheet-package');
const encode = (value) => JSON.stringify(value) + '\n';
const initial = 'initial';
const packageId = /^\d{8}-\d{4}$/;
const isPrivate = (root) =>
  path.basename(path.dirname(root)) === 'projects' &&
  path.basename(path.dirname(path.dirname(root))) === storeName;
const siteFor = (root) => path.resolve(root, '../../..');

function enrolled(root) {
  // Source-only legacy projects and existing isolated replays have neither file.
  // Once enrolled, missing or damaged control data always fails closed.
  if (
    !present(path.join(root, profile)) &&
    !present(path.join(root, storeName)) &&
    !present(path.join(root, 'launchers/Open Latest GSheet Package.command'))
  )
    return false;
  directory(root);
  const config = path.join(root, profile);
  file(config);
  assert.deepEqual(json(config), { format: 'gdj-local-readers/v1' });
  return true;
}
function control(host) {
  assert(enrolled(host), 'Verified readers are not enrolled');
  const base = path.join(host, storeName);
  for (const name of ['', 'projects', 'tickets', 'exports']) directory(path.join(base, name));
  return { base, head: path.join(base, 'selected.json') };
}
function project(host, name) {
  assert.match(name, uuid);
  const root = path.join(control(host).base, 'projects', name);
  directory(root);
  return root;
}
function checkWriterRoot(root) {
  if (isPrivate(root)) {
    assert.equal(project(siteFor(root), path.basename(root)), root);
    file(path.join(root, 'selection-plan.json'));
    assert(!present(path.join(root, 'selection-start.json')), 'This generation has already started');
  } else if (enrolled(root)) throw Error('Build only in a fresh, prepared release project');
}
function startPrivateRun(root, op) {
  if (!isPrivate(root)) return;
  const plan = path.join(root, 'selection-plan.json');
  durableNew(path.join(root, 'selection-start.json'), encode({ op, plan: file(plan) }));
}

// Read one open descriptor. A concurrent rename cannot redirect this read.
// A permanent, exclusive ticket for the predecessor both serializes publishers
// and binds the precise new file. Copying older JSON back cannot replay it.
function identity(fd) {
  const s = fs.fstatSync(fd, { bigint: true });
  assert(s.isFile() && (s.mode & 0o777n) === 0o600n);
  return [s.dev, s.ino, s.birthtimeNs].map(String);
}
function decision(host, bootstrap = false) {
  const { base, head } = control(host);
  if (bootstrap && !present(head)) {
    assert.equal(
      fs.readdirSync(path.join(base, 'tickets')).length,
      0,
      'Selection missing after initialization',
    );
    return { token: initial, releases: [] };
  }
  let fd;
  try {
    fd = fs.openSync(head, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const key = identity(fd),
      bytes = fs.readFileSync(fd);
    const record = JSON.parse(bytes),
      token = sha(bytes);
    assert.equal(record.format, 'gdj-decision/v1');
    assert.match(record.parent, /^(initial|[a-f0-9]{64})$/);
    assert(record.releases.length > 0);
    let parent = initial;
    for (const [index, release] of record.releases.entries()) {
      assert.equal(release.parent, parent, 'Invalid decision ancestry');
      const ticket = path.join(base, 'tickets', parent + '.json');
      const ticketFile = file(ticket);
      if (index + 1 < record.releases.length) {
        assert.deepEqual(record.releases[index + 1].previousTicket, ticketFile, 'Predecessor ticket changed');
      }
      const proof = json(ticket);
      assert.deepEqual(Object.keys(proof).sort(), ['key', 'token']);
      const expected = sha(
        encode({ format: record.format, parent, releases: record.releases.slice(0, index + 1) }),
      );
      assert.equal(proof.token, expected, 'Damaged decision chain');
      if (index === record.releases.length - 1) {
        assert.equal(record.parent, parent);
        assert.equal(token, expected);
        assert.deepEqual(proof.key, key, 'Stale or contradictory release selection');
      }
      parent = expected;
    }
    const successor = path.join(base, 'tickets', token + '.json');
    if (present(successor)) {
      // An outstanding ticket must still have its original proposal. If rename
      // won the race, our held descriptor is now unlinked and is safe to finish.
      try {
        const proof = json(successor);
        const pending = path.join(base, 'proposal-' + token + '.json');
        const next = fs.openSync(
          pending,
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
        );
        try {
          assert.deepEqual(proof.key, identity(next));
          assert.equal(proof.token, sha(fs.readFileSync(next)));
        } finally {
          fs.closeSync(next);
        }
      } catch (error) {
        if (fs.fstatSync(fd).nlink !== 0) throw error;
      }
    }
    assert(fs.fstatSync(fd).nlink <= 1, 'Unexpected selector alias');
    return { token, releases: record.releases };
  } catch (cause) {
    throw Error('No verifiable release decision. Preserve the store and reconcile it.', { cause });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

async function disposition(root, id, accepted = []) {
  // Enumerate for disposition validation only. Eligibility comes exclusively
  // from the accepted decision, never from these directory names.
  const known = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && packageId.test(e.name))
    .map((e) => e.name);
  assert(known.includes(id));
  const result = await resolveDispositions(root, known);
  assert(result.ids.includes(id), 'Excluded release');
  for (const [target, record] of result.records) {
    assert(target < id, 'Disposition targets a future or current release');
    const prior = accepted.find((r) => r.id === target);
    if (!prior) continue;
    // A same-named local folder is insufficient evidence about an accepted release.
    for (const item of record.evidence.files) {
      const original = path.join(pack(prior.root), target, item.path);
      assert.equal(file(original).sha256, item.sha256, 'Disposition differs from accepted release');
    }
  }
  return result;
}

async function inspect(host, name, id, accepted) {
  const root = project(host, name);
  const evidence = await verify(root, name, id);
  for (const asset of [
    ...require('./work-arrangement').referenceFiles,
    'src/config/company-display-names.json',
    'src/config/public-package-role-exclusions.json',
  ]) {
    assert.equal(
      file(path.join(host, asset)).sha256,
      file(path.join(root, asset)).sha256,
      'Reader configuration differs: ' + asset,
    );
  }
  const plan = path.join(root, 'selection-plan.json');
  const start = path.join(root, 'selection-start.json');
  file(start);
  assert.deepEqual(json(start), { op: evidence.op, plan: file(plan) });
  const settings = json(plan);
  assert.deepEqual([settings.name, settings.host], [name, host]);
  const dispositions = await disposition(pack(root), id, accepted);
  const base = control(host).base;
  // Separate offline stores from ordinary stores. A recorded simulation can
  // never serve as evidence in an ordinary installation.
  const marker = path.join(base, 'fixture-only.json');
  if (present(marker)) {
    file(marker);
    assert.deepEqual(json(marker), { host, purpose: 'offline simulation only' });
  }
  assert.equal(evidence.simulated, present(marker), 'Offline evidence cannot enter an ordinary store');
  const previousTicket = accepted.length
    ? file(path.join(base, 'tickets', accepted.at(-1).parent + '.json'))
    : null;
  return {
    ...evidence,
    previousTicket,
    parent: settings.parent,
    dispositions: dispositions.files,
    excluded: dispositions.skipped.map((r) => r.packageId),
  };
}
async function checkFixed(host, releases) {
  let last;
  const checked = [];
  for (const r of releases) {
    if (last) assert(last.id < r.id && last.recordedUTC < r.recordedUTC, 'Out of order release');
    assert.deepEqual(await inspect(host, r.name, r.id, checked), r, 'Release evidence changed');
    checked.push(r);
    last = r;
  }
  return last;
}
async function select(host = fromRoot(),scope='folder') {
  if (present(path.join(host, '.gdj-daily.json')))
    return require('./daily/readers').select(host,scope);
  const fixed = decision(host);
  const current = await checkFixed(host, fixed.releases);
  return { ...fixed, current, host, check: () => checkFixed(host, fixed.releases) };
}

// Bootstrap permits one independently identified comparison input only in the
// initial private report. This seed never enters the accepted public inventory.
async function seedRecord(root, id) {
  assert.match(id, packageId);
  const dir = path.join(pack(root), id);
  directory(dir);
  await disposition(pack(root), id);
  const recordedUTC = (await readPackageTimestamp(dir)).toISOString();
  return { id, recordedUTC, digest: sha(encode(inventory(dir, root))) };
}
async function prepare(host, name, seedId, seedDigest) {
  const root = project(host, name);
  const old = decision(host, true);
  await checkFixed(host, old.releases);
  assert(!present(path.join(root, 'selection-start.json')));
  let seed = null;
  if (!old.releases.length) {
    seed = await seedRecord(root, seedId);
    assert.equal(seed.digest, seedDigest, 'An independently verified comparison seed is required');
  } else assert(!seedId && !seedDigest, 'Do not substitute a historical directory');
  durableNew(path.join(root, 'selection-plan.json'), encode({ host, name, parent: old.token, seed }));
}
async function publish(host, name, id) {
  const { base, head } = control(host);
  const before = decision(host, true);
  const last = await checkFixed(host, before.releases);
  const candidate = await inspect(host, name, id, before.releases);
  assert.equal(candidate.parent, before.token, 'Stale predecessor');
  assert(!last || (last.id < id && last.recordedUTC < candidate.recordedUTC), 'Old or duplicate release');
  assert(!before.releases.some((r) => r.op === candidate.op || r.run === candidate.run || r.name === name));
  const releases = [...before.releases, candidate];
  const bytes = encode({ format: 'gdj-decision/v1', parent: before.token, releases });
  const temp = path.join(base, 'proposal-' + before.token + '.json');
  durableNew(temp, bytes);
  const fd = fs.openSync(temp, 'r');
  try {
    const key = identity(fd);
    assert.equal(fs.readFileSync(fd, 'utf8'), bytes);
    await checkFixed(host, releases);
    assert.equal(decision(host, true).token, before.token, 'Concurrent publication');
    // Never remove a reservation or a pending proposal on a failed attempt.
    // An interrupted reservation blocks further writes for explicit recovery.
    const tickets = path.join(base, 'tickets');
    const reservation = path.join(tickets, before.token + '.json');
    // The exclusive proposal above is the single writer for this predecessor.
    // Expose a complete ticket only. A partial file must never block A readers.
    const staged = path.join(tickets, before.token + '.pending');
    assert(!present(reservation), 'Publication already reserved');
    durableNew(staged, encode({ key, token: sha(bytes) }));
    fs.renameSync(staged, reservation);
    syncDirectory(tickets);
    fs.renameSync(temp, head);
    syncDirectory(base);
  } finally {
    fs.closeSync(fd);
  }
  return { id, op: candidate.op, token: sha(bytes) };
}

async function privateRead(root, scope) {
  const host = siteFor(root);
  assert.equal(root, project(host, path.basename(root)));
  require('./cooperative-operation').assertOperationUse(root);
  const claim = json(path.join(root, 'operation.lock'));
  assert.equal(claim.pid, process.ppid);
  assert.equal(claim.operation, 'refresh');
  const invocation = process.env.PJF_LEAF_INVOCATION;
  assert.match(invocation, uuid);
  const ledger = path.join(root, 'operation-' + claim.runId);
  const grant = json(path.join(ledger, scope + '-' + invocation, 'grant.json'));
  assert.deepEqual(
    [grant.scope, grant.runId, grant.cwd, grant.invocation, grant.ownerPid],
    [scope, claim.runId, root, invocation, claim.pid],
  );
  const planPath = path.join(root, 'selection-plan.json');
  assert.deepEqual(json(path.join(root, 'selection-start.json')), { op: claim.runId, plan: file(planPath) });
  const plan = json(planPath),
    before = decision(host, true);
  assert.equal(plan.parent, before.token, 'Stale private operation');
  const run = json(path.join(root, 'data/jobs/reports/refresh-run.json'));
  assert.deepEqual(
    [run.Status, run.RunId, run.OwnershipRelease.OperationId],
    ['RUNNING', process.env.FEED_RUN_ID, claim.runId],
  );
  const result = { pending: true, root, host, op: claim.runId, run: run.RunId };
  if (scope === 'job-finder') {
    await require('./feed-release-evidence').verifyRelease(path.join(root, 'data/jobs'), run.RunId);
    return result;
  }
  const pk = pack(root);
  const { packageIdentity, packageHash } = require('./package-status');
  const id = await packageIdentity(path.join(pk, 'latest'), { packageRoot: pk });
  const dated = path.join(pk, id);
  assert.equal(await packageIdentity(dated, { packageRoot: pk }), id);
  assert.equal(await packageHash(dated), await packageHash(path.join(pk, 'latest')));
  result.id = id;
  if (scope === 'all-remote') {
    await checkFixed(host, before.releases);
    let previous = before.releases;
    if (!previous.length) {
      assert.deepEqual(await seedRecord(root, plan.seed.id), plan.seed);
      previous = [{ ...plan.seed, root }];
    }
    const recordedUTC = (await readPackageTimestamp(dated)).toISOString();
    assert(previous.at(-1).id < id && previous.at(-1).recordedUTC < recordedUTC);
    const d = await disposition(pk, id, previous);
    result.releases = [
      ...previous,
      {
        id,
        root,
        recordedUTC,
        op: claim.runId,
        dispositions: d.files,
        excluded: d.skipped.map((r) => r.packageId),
      },
    ];
  }
  return result;
}

async function forReader(scope) {
  const host = fromRoot();
  if (isPrivate(host)) return privateRead(host, scope);
  if (process.env.PJF_DAILY_POLICY === '1') {
    // Only the owner's registered leaf may read pending persistent outputs.
    require('./daily/settings').grant(host, scope);
    if (scope === 'job-finder')
      await require('./feed-release-evidence').verifyRelease(path.join(host,'data/jobs'),process.env.FEED_RUN_ID);
    return null;
  }
  if (!present(path.join(host, '.gdj-daily.json')) && !enrolled(host)) return null;
  const fixed = await select(host, scope);
  if (fixed.current.simulated) console.error('Offline simulation only. Do not publish or upload.');
  return { ...fixed, ...fixed.current, pending: false };
}
// Ordinary and pending commands run once. Only the selected daily view may advance.
async function readFor(scope, read) {
  const host = fromRoot();
  if (!isPrivate(host) && process.env.PJF_DAILY_POLICY !== '1' && present(path.join(host, '.gdj-daily.json'))) {
    return require('./daily/read-edition').readEdition(host, read);
  }
  const selection = await forReader(scope);
  const result = await read(selection);
  if (selection && !selection.pending) await selection.check();
  return result;
}

function derivative(selection, requested) {
  const parent = path.join(selection.exportsDir || path.join(control(selection.host).base, 'exports'),selection.op);
  const dest = requested && path.resolve(requested);
  if (dest) assert.equal(path.dirname(dest), parent, 'Output generation differs from selection');
  if (!present(parent)) {
    try {
      fs.mkdirSync(parent, { mode: 0o700 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  directory(parent);
  if (!requested) return fs.mkdtempSync(path.join(parent, 'read-'));
  fs.mkdirSync(dest, { mode: 0o700 });
  return dest;
}
module.exports = {
  select,
  prepare,
  publish,
  forReader,
  readFor,
  derivative,
  checkWriterRoot,
  startPrivateRun,
  isPrivate,
};
