'use strict';

// Opt-in fixture pilot. A marker in the catalog root makes all supported
// catalog entry points fail closed unless this process was registered by the
// owner over its direct, private IPC channel. No production activation exists.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fromRoot } = require('./files');

const root = fromRoot();
const marker = fromRoot('data/catalogs/.cooperative-pilot.json');
let grant;

function active() {
  try {
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe catalog pilot marker');
    const value = JSON.parse(fs.readFileSync(marker, 'utf8'));
    const real = fs.realpathSync(root);
    if (value.version !== 1 || path.dirname(real) !== fs.realpathSync(os.tmpdir()) ||
        !path.basename(real).startsWith('pjf-coop-prototype-')) throw new Error('Catalog pilot is restricted to temporary fixtures');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' && !process.env.PJF_CATALOG_COOPERATIVE) return false;
    throw new Error('Catalog cooperative pilot marker is missing or invalid', { cause: error });
  }
}

function assertCatalogWrite() {
  if (!active()) return;
  if (!grant || grant.pid !== process.pid || !process.connected || process.ppid !== grant.ownerPid) {
    throw new Error('Catalog cooperative registration required');
  }
  const claimBytes = fs.readFileSync(fromRoot('operation.lock'));
  const evidence = fromRoot('operation-' + grant.runId);
  const delegationBytes = fs.readFileSync(path.join(evidence, 'delegation-' + grant.invocation + '.json'));
  const startBytes = fs.readFileSync(path.join(evidence, 'start-' + grant.invocation + '.json'));
  const claim=JSON.parse(claimBytes), delegation=JSON.parse(delegationBytes), start=JSON.parse(startBytes);
  const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
  if (process.env.PJF_M3_PARALLEL === '1' && (digest(claimBytes)!==grant.claimSHA256 || digest(delegationBytes)!==grant.delegationSHA256 || digest(startBytes)!==grant.startSHA256)) throw new Error('Catalog cooperative evidence changed');
  if (claim.runId !== grant.runId || claim.pid !== (grant.rootOwnerPid || grant.ownerPid) || (grant.rootOperation && claim.operation !== grant.rootOperation) ||
      delegation.ParentRunId !== grant.runId || delegation.InvocationId !== grant.invocation || delegation.Scope !== 'catalog' ||
      start.ParentRunId !== grant.runId || start.InvocationId !== grant.invocation || start.WriterPID !== process.pid || start.Scope !== 'catalog') {
    throw new Error('Catalog cooperative registration is inconsistent');
  }
  if (grant.rootOperation==='refresh') require('./board-cooperative-pilot').assertNestedEvidence(grant,grant.ownerPid);
}

async function enter() {
  if (!active()) return false;
  const runId = process.env.PJF_CATALOG_PARENT;
  const invocation = process.env.PJF_CATALOG_INVOCATION;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (process.env.PJF_CATALOG_COOPERATIVE !== '1' || !process.connected || !uuid.test(runId || '') || !uuid.test(invocation || '')) {
    throw new Error('Catalog cooperative registration required');
  }
  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Catalog registration timed out')); }, 5000);
    const onDisconnect = () => { cleanup(); reject(new Error('Catalog owner disconnected')); };
    const onMessage = message => {
      if (message?.type !== 'catalog-grant') return;
      cleanup(); resolve(message);
    };
    function cleanup() { clearTimeout(timer); process.off('disconnect', onDisconnect); process.off('message', onMessage); }
    process.on('disconnect', onDisconnect);
    process.on('message', onMessage);
    process.send({ type: 'catalog-register', runId, invocation, pid: process.pid, scope: 'catalog' }, error => {
      if (error) { cleanup(); reject(error); }
    });
  });
  if (received.runId !== runId || received.invocation !== invocation || received.pid !== process.pid || received.ownerPid !== process.ppid) {
    throw new Error('Catalog delegation does not match this process');
  }
  grant = received;
  assertCatalogWrite();
  return true;
}

module.exports = { active, enter, assertCatalogWrite };
