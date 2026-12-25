'use strict';
// Read-only comparison. The reviewed history sequence owns the recovery decision.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { uuid } = require('../release-evidence');
const evidence = require('./evidence');
const { continuity } = require('./admission');
const daily = require('../daily-history-backup');
const files = require('../history-backup-files');
const { NAME } = require('../history-backup-retention');
const same = assert.deepStrictEqual;
const hex = /^[0-9a-f]{64}$/;
const archiveRoot = mount => path.join(mount, 'Public Job Feed Archives', 'daily-history-v1');

function closureFor(input, b) {
  const { archive, generation, after, before, history, backup } = input.closure;
  same([generation.id, generation.databaseHash, after.journalHash, history, backup],
    [b.generation, b.databaseHash, input.current.journal, 'PASS', b.status]);
  same([archive.folder, archive.databaseHash, archive.fullRestore, archive.reportMatches],
    [b.folder, b.databaseHash, true, true]);
  for (const key of ['manifestHash', 'manifestFileHash', 'verificationHash', 'stateHash']) assert.match(archive[key], hex);
  assert(Number.isSafeInteger(archive.members) && archive.members > 0);
  const name = path.basename(b.folder);
  assert(after.archives.includes(name));
  if (b.status === 'UNCHANGED') {
    assert(before.archives.includes(name));
    same(input.previous.bundle, { ...b, status: 'PASS' });
    const { stateHash, ...original } = input.previous.archive;
    assert.match(stateHash, hex);
    same({ ...original, stateHash: archive.stateHash }, archive);
  } else {
    assert(!before.archives.includes(name));
  }
}

function reviewed(input, result) {
  const { history: h, saved } = require('./history-sequence').historyEvidence(input || {});
  if (h.state === 'UNREVIEWED' || h.simulation) return 'UNREVIEWED';
  Object.assign(result, { source: h.source, original: h.original, history: h.history === 'RECOVERED' ? h.history : h.state,
    prior: { sha256: input.review.prior.sha256 } });
  if (h.state !== 'RECOVERED' && !saved) {
    result.next = h.next;
    const step = h.steps?.at(-1);
    if (step) Object.assign(result, { package: step.id, generation: step.generation, historyRun: step.run });
    if (h.state === 'BACKUP_REQUIRED') return 'BACKUP_REQUIRED';
    if (h.history === 'RECOVERED') return h.state;
    return 'HISTORY_REQUIRED';
  }
  const { pinned } = require('./settings');
  const { root, snapshot, review } = input;
  const base = snapshot || root;
  const { current, report, archive, closure } = saved;
  if (review.certificate) {
    same([closure.archive.verificationHash, closure.archive.manifestFileHash],
      [archive.proof, archive.manifest]);
  }
  const head = h.state === 'RECOVERED' ? h.reader : h.steps.at(-1);
  same([current.generation, current.id, current.count, report.RunId, report.Imported, report.Backup, report.Warnings],
    [head.generation, head.id, h.count, review.certificate ? archive.report : h.steps.at(-1).run, 1, 'PASS', []]);
  const b = evidence.link(current, report);
  closureFor({ closure, current }, b);
  const state = pinned({ reference: base + '/data/jobs/history/daily-backup-state.json', sha256: closure.archive.stateHash });
  same(state.lastVerified, b);
  Object.assign(result, { saved: b.status, historyRun: report.RunId, backupRun: report.RunId,
    package: current.id, generation: current.generation, database: current.database, verifiedAt: b.verifiedAt,
    reportedAt: report.GeneratedAt, count: current.count, manifest: closure.archive.manifestFileHash,
    verification: closure.archive.verificationHash, pending: closure.after.backup.length });
  if (h.state !== 'RECOVERED') {
    result.next = h.next;
    return h.state;
  }
}

function localDirectory(name) {
  same(fs.realpathSync(name), name);
  const s = fs.lstatSync(name);
  assert(s.isDirectory());
  return [s.dev, s.ino, s.birthtimeMs];
}

async function device(fixture) {
  const root = fixture.root;
  assert(path.dirname(root) === fs.realpathSync(require('node:os').tmpdir()));
  const identity = localDirectory(root);
  const mount = root + '/drive';
  const info = await fixture.probe();
  same(fixture.root, root);
  if (!info) return null;
  const { device, localDevice, VolumeUUID } = info;
  assert(Number.isSafeInteger(device) && Number.isSafeInteger(localDevice));
  daily.validateDrive(info, mount, localDevice, device);
  return { mount, device, localDevice, VolumeUUID, identity, directory: localDirectory(mount) };
}

async function inspect(input, result, fixture) {
  const conflict = { state: 'DRIVE_CONFLICT', drive: 'UNVERIFIED', archive: 'UNVERIFIED',
    next: 'Check device identity and mount path. Preserve the prior view.' };
  try {
    const before = await device(fixture);
    if (!before) return null;
    let checked;
    try {
      checked = await archive(input, path.dirname(before.mount));
    } catch {
      // Still require the second device observation when inspection fails.
    }
    same(await device(fixture), before);
    let observations;
    if (checked) {
      try { observations = checked.conclude(); } catch { /* Changed during the final drive check. */ }
    }
    if (observations) return { ...result, ...observations, drive: 'PASS', archive: 'PASS', checkedAt: new Date().toISOString(),
      state: 'RESTORE_UNAVAILABLE', next: 'A fresh isolated restore requires separate authorization.' };
    return { ...result, drive: 'PASS', archive: 'UNVERIFIED', state: 'ARCHIVE_REQUIRED',
      next: 'Check the archive membership, source inventory and saved restore audit.' };
  } catch {
    return { ...result, ...conflict };
  }
}

function localFile(name) {
  same(fs.realpathSync(name), name);
  same(fs.lstatSync(name).nlink, 1);
  return require('../fixture-trend-contract').file(name);
}

async function archive(input, root) {
  const { current, records } = input;
  const b = records.backupState.lastVerified;
  const expected = input.closure.archive;
  const project = root + '/feed';
  const jobs = project + '/data/jobs';
  const db = jobs + '/history/jobs-history.duckdb';
  const state = jobs + '/history/daily-backup-state.json';
  const directory = archiveRoot(root + '/drive');
  const folder = directory + '/' + path.basename(b.folder);
  localDirectory(project);
  const key = localDirectory(folder);
  const roots = [folder, project, directory + '/OWNER.json'];
  const initial = observeTree(roots);
  assert(await files.managedRoot(directory));
  const directories = name => fs.readdirSync(name, { withFileTypes: true }).filter(x => x.isDirectory());
  same(directories(folder).map(entry => entry.name), ['payload']);
  same(directories(folder + '/payload'), []);
  checkPending(directory, input);
  const pins = () => [localFile(state).sha256, localFile(folder + '/manifest.json').sha256,
    localFile(folder + '/VERIFIED.json').sha256];
  const wanted = [expected.stateHash, expected.manifestFileHash, expected.verificationHash];
  same(pins(), wanted);
  const v = await files.verifyBundle(folder);
  const { proof } = v;
  assert(!proof.scope && !proof.simulated && !proof.Simulation);
  same([v.generation, v.databaseHash, v.latestSnapshot, proof.verifiedAt, proof.manifestHash, v.files.length],
    [current.generation, current.database, current.id, b.verifiedAt, expected.manifestHash, expected.members]);
  assert(Date.parse(v.createdAt) <= Date.parse(b.verifiedAt));
  same(b.metadata, { policy: v.metadataPolicy || null, count: v.metadataFiles.length,
    digest: files.digest(v.metadataFiles) });
  const { status, generation, database_sha256, source_manifest_hash, ...audit } = records.validation;
  same(proof.audit, audit);
  const inputs = await daily.inputs(project, db, jobs + '/gsheet-package');
  same(inputs.sourceManifest, records.journal.sources);
  same(inputs.fingerprint, v.fingerprint);
  same(v.files.map(({ stored, storedHash, ...item }) => item), inputs.selected.map(({ from, ...item }) => item));
  for (const member of v.files) await comparePayload(folder, member);
  const members = new Map(v.files.map(item => [item.path, item.sha256]));
  same(members.get('metadata/accepted-operation.json'), current.journal);
  same(members.get('metadata/validation'), current.validation);
  for (const [name, entry] of Object.entries(records.journal.companions)) {
    same(members.get('metadata/' + name), entry.newHash);
  }
  for (const [name, h] of Object.entries(inputs.sourceManifest.files)) same(members.get('snapshots/' + name), h);
  checkPending(directory, input);
  same(localDirectory(folder), key);
  same(pins(), wanted);
  return {
    conclude() {
      same(localDirectory(folder), key);
      same(observeTree(roots), initial);
      checkPending(directory, input);
      return { manifest: expected.manifestFileHash, verification: expected.verificationHash, members: v.files.length };
    },
  };
}

function checkPending(directory, { current, pending = [] }) {
  const names = fs.readdirSync(directory).filter(name => /^\.(pending|retired)-daily-/.test(name)).sort();
  same(names, pending.map(item => item.name).sort());
  for (const item of pending) {
    assert(item.name.startsWith('.pending-') && NAME.test(item.name.slice(9)));
    assert.match(item.generation, uuid);
    assert.match(item.snapshot, /^\d{8}-\d{4}$/);
    assert(item.snapshot < current.id && item.generation !== current.generation);
    const name = directory + '/' + item.name + '/manifest.json';
    same(localFile(name).sha256, item.manifest);
    const manifest = require('./settings').pinned({ reference: name, sha256: item.manifest });
    same([manifest.generation, manifest.latestSnapshot], [item.generation, item.snapshot]);
  }
}

// Retain file identities through the second observation without re-reading the database.
function observeTree(roots) {
  const entries = [];
  function visit(name) {
    const s = fs.lstatSync(name, { bigint: true });
    assert(s.isDirectory() || (s.isFile() && s.nlink === 1n));
    entries.push([name, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs]);
    if (s.isDirectory()) for (const child of fs.readdirSync(name).sort()) visit(name + '/' + child);
  }
  for (const name of roots) visit(name);
  return entries;
}

async function comparePayload(folder, member) {
  const hash = require('node:crypto').createHash('sha256');
  let bytes = 0;
  await require('node:stream/promises').pipeline(
    fs.createReadStream(folder + '/' + member.stored, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }),
    require('node:zlib').createGunzip(),
    async chunks => {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        assert(bytes <= member.bytes);
        hash.update(chunk);
      }
    },
  );
  same(bytes, member.bytes);
  same(hash.digest('hex'), member.sha256);
}

// Simulations use compact records. The validation and retention writers indent their JSON.
function matchSavedBytes(value, expected) {
  if (files.digest(value) === expected) return;
  const written = JSON.stringify(value, null, 2) + '\n';
  same(require('node:crypto').createHash('sha256').update(written).digest('hex'), expected);
}

function verifySaved(input, result) {
  const { records, source, current } = input;
  const { historyBackup: report, validation, journal } = records;
  Object.assign(result, { original: { history: report.History, backup: report.Backup },
    source, package: current.id, generation: current.generation, database: current.database });
  assert.match(source, uuid);
  const resolved = evidence.resolve(records, current);
  same(records.refreshRun.RunId, source);
  if (resolved.state === 'HISTORY_INCOMPLETE') return 'HISTORY_REQUIRED';
  same([validation.database_sha256, validation.generation, validation.latest.snapshot_id],
    [current.database, current.generation, current.id]);
  same(files.digest(journal), current.journal);
  matchSavedBytes(validation, current.validation);
  same(journal.sources.ids, current.ids);
  same(current.ids.at(-1), current.id);
  same(validation.source_manifest_hash, files.digest(journal.sources));
  same(continuity(validation), current.continuity);
  same(validation.latest.good_postings.toString(), String(current.count));
  if (report.RunType === 'PACKAGE_CORRECTION') same(report.Backup, 'PASS');
  if (resolved.state === 'BACKUP_REQUIRED') return 'BACKUP_REQUIRED';
  assert(resolved.report);
  same(resolved.source, source);
  const effective = resolved.report;
  same(records.backupState.operations.filter(op => op.state === 'prepared'), []);
  if (effective !== report) {
    assert(Date.parse(effective.GeneratedAt) > Date.parse(report.GeneratedAt));
    same(effective.Mode, 'BACKUP_ONLY');
  }
  const b = effective.LastVerified;
  same(path.dirname(b.folder), archiveRoot(daily.DRIVE));
  assert(NAME.test(path.basename(b.folder)));
  if (resolved.kind === 'PACKAGE_CORRECTION') {
    same(effective, report);
    same(report.Warnings, []);
  }
  if (input.closure || resolved.kind === 'PACKAGE_CORRECTION' || effective.Backup === 'UNCHANGED') {
    closureFor(input, b);
    matchSavedBytes(records.backupState, input.closure.archive.stateHash);
  }
  Object.assign(result, { saved: effective.Backup, backupRun: effective.RunId, verifiedAt: b.verifiedAt,
    historyRun: report.RunId, reportedAt: effective.GeneratedAt });
  return null;
}

async function compareBackup(input, fixture) {
  const result = { comparisonOnly: true, simulation: input?.simulation === true, saved: 'UNVERIFIED',
    drive: 'UNAVAILABLE', archive: 'UNAVAILABLE', freshRestore: 'UNAVAILABLE' };
  try {
    if (!result.simulation) {
      const hold = reviewed(input, result);
      if (hold) return { ...result, state: hold, next: result.next || 'Check the independently reviewed comparison inputs.' };
    } else {
      result.prior = input.prior;
      const hold = verifySaved(input, result);
      if (hold) return { ...result, state: hold, next: hold === 'HISTORY_REQUIRED'
        ? 'Check the history failure before evaluating backup coverage.'
        : 'Preserve the import. Check for a separate later backup record.' };
    }
    if (result.simulation && fixture) {
      const checked = await inspect(input, result, fixture);
      if (checked) return checked;
    }
    return { ...result, state: 'DRIVE_UNAVAILABLE', next: 'Check the expected drive before relying on the archive.' };
  } catch {
    return { ...result, state: 'SAVED_REQUIRED', next: 'Compare history and backup records for this generation.' };
  }
}

module.exports = { compareBackup };
