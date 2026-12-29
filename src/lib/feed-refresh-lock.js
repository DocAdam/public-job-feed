const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const nodeFs = require('node:fs');
const { safeDirectory } = require('./batch-maintenance');
const fileFor = root => path.join(root, 'data/jobs/state/feed-refresh.lock');
function assertSharedOwner(root, ...options) {
  if (['operation.lock', 'operation.release'].some(name =>
    nodeFs.lstatSync(path.join(root, name), { throwIfNoEntry: false }))) {
    require('./cooperative-operation').assertOperationUse(root, ...options);
  }
}
function fixtureOwner(root) {
  const marker=path.join(root,'data/jobs/.cooperative-refresh-pilot.json');
  let marked=false;
  try { nodeFs.lstatSync(marker); marked=true; } catch(error) { if(error.code!=='ENOENT')throw error; }
  if(marked || process.env.PJF_R1A_REFRESH==='1' || process.env.PJF_R1A_NESTED==='1') {
    if(path.resolve(root)!==path.resolve(require('./files').fromRoot())) throw new Error('Refresh fixture root differs');
    if(!marked) throw new Error('Refresh fixture marker is missing');
    require('./board-cooperative-pilot').assertRefreshOwnerWrite();
    return true;
  }
  return false;
}
async function acquire(root, pid = process.pid) {
  const fixture = fixtureOwner(root);
  if (!fixture) assertSharedOwner(root);
  await safeDirectory(path.dirname(fileFor(root)), true);
  if (fixture) fixtureOwner(root);
  else assertSharedOwner(root);
  const token = crypto.randomUUID();
  const handle = await fs.open(fileFor(root), 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw Object.assign(new Error('A feed refresh lock exists. Wait for its owner; an interrupted run needs manual review.'), { code: 'FEED_LOCK_CONTENDED' });
    throw error;
  });
  const bytes = JSON.stringify({ pid, token, startedAt: new Date().toISOString() });
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    if (!fixture) {
      try { assertSharedOwner(root); }
      catch (error) {
        // No protected action ran. Remove only the lock this call just wrote.
        const opened = await handle.stat();
        const current = await fs.lstat(fileFor(root));
        if (current.isFile() && current.dev === opened.dev && current.ino === opened.ino &&
            await fs.readFile(fileFor(root), 'utf8') === bytes) {
          await fs.unlink(fileFor(root));
          require('./cooperative-claim').syncDirectory(path.dirname(fileFor(root)));
        }
        throw error;
      }
    }
  } finally { await handle.close(); }
  return token;
}
async function check(root, token) {
  const stat = await fs.lstat(fileFor(root));
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe refresh lock');
  const owner = JSON.parse(await fs.readFile(fileFor(root), 'utf8'));
  if (owner.token !== token || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Refresh lock owner changed');
  process.kill(owner.pid, 0);
  return owner;
}
async function release(root, token) {
  const fixture = fixtureOwner(root);
  const owner = await check(root, token);
  if (!fixture) assertSharedOwner(root, true, owner);
  await fs.unlink(fileFor(root));
}
async function withRefreshLock(root, action, token) {
  if (process.env.PJF_STAGE_COOPERATIVE === '1' && ['release','package','cleanup-first'].includes(process.env.PJF_STAGE_SCOPE)) {
    if (!token || path.resolve(root) !== path.resolve(require('./files').fromRoot())) throw new Error('Release delegation requires the fixture feed lock');
    require('./board-cooperative-pilot').assertStageWrite(process.env.PJF_STAGE_SCOPE);
  } else if (!fixtureOwner(root)) assertSharedOwner(root);
  if (token) { await check(root, token); return action(); }
  const owned = await acquire(root);
  try { return await action(); } finally { await release(root, owned); }
}
module.exports = { acquire, check, release, withRefreshLock, fileFor, assertSharedOwner, assertFixtureOwner: fixtureOwner };
