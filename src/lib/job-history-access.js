// Shared access gate. Reads are serialized too: a file swap must have no readers.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {syncDirectory}=require('./batch-maintenance');
const active=new WeakSet();
async function regular(file,{missing=false}={}){
  const absolute=path.resolve(file);
  let cursor=path.parse(absolute).root;
  for(const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)){
    cursor=path.join(cursor,part);
    try{if((await fs.lstat(cursor)).isSymbolicLink()){
      const systemAlias=process.platform==='darwin'&&((cursor==='/var'&&await fs.realpath(cursor)==='/private/var')||(cursor==='/tmp'&&await fs.realpath(cursor)==='/private/tmp'));
      if(!systemAlias)throw new Error('History path contains a symlink');
    }}
    catch(e){if(e.code==='ENOENT'&&missing)return absolute;throw e;}
  }
  const s=await fs.stat(absolute);if(!s.isFile())throw new Error('History file must be regular');return absolute;
}
async function exists(file){try{await fs.lstat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function noWal(database){if(await exists(database+'.wal'))throw new Error('Pending WAL: close/recover the database before replacement');}
async function pending(database){
  const f=database+'.history-operation.json';if(!await exists(f))return;
  await regular(f);const j=JSON.parse(await fs.readFile(f,'utf8'));
  if(!['accepted','rolled_back'].includes(j.state))throw new Error('Unfinished history operation; explicit recovery required');
}
async function assertLease(lease,database){
  if(!active.has(lease)||lease.database!==path.resolve(database))throw new Error('Invalid history lease');
  const saved=JSON.parse(await fs.readFile(lease.database+'.history-lock','utf8'));
  if(saved.pid!==process.pid||saved.nonce!==lease.nonce)throw new Error('History lease changed');
}
async function withLease(database,fn,{lease,recovery=false}={}){
  database=path.resolve(database);
  if(lease){await assertLease(lease,database);return fn(lease);}
  await regular(database,{missing:true});
  await fs.mkdir(path.dirname(database),{recursive:true});
  const file=database+'.history-lock',guard=database+'.history-recovery-lock';let recoveryHandle;
  if(recovery){
    recoveryHandle=await fs.open(guard,'wx',0o600);
    try{
      if(await exists(file)){
        await regular(file);const old=JSON.parse(await fs.readFile(file,'utf8'));
        if(old.continuityCutover)throw new Error('Use continuity rollback for the interrupted cutover lock');
        if(!Number.isSafeInteger(old.pid)||old.pid<=0||typeof old.nonce!=='string')throw new Error('Unknown lock owner; manual review required');
        try{process.kill(old.pid,0);throw new Error('History owner is still active');}catch(e){if(e.code!=='ESRCH')throw e;}
        if(JSON.parse(await fs.readFile(file,'utf8')).nonce!==old.nonce)throw new Error('History lease changed');
        await fs.unlink(file);
      }
    }catch(e){await recoveryHandle.close();await fs.unlink(guard);throw e;}
  }
  let handle,claim;
  try{
    if(!recovery&&await exists(guard))throw new Error('History recovery is active');
    handle=await fs.open(file,'wx',0o600);
    claim={database,nonce:crypto.randomUUID()};active.add(claim);
    await handle.writeFile(JSON.stringify({pid:process.pid,nonce:claim.nonce}));await handle.sync();
    if(!recovery)await pending(database);
    return await fn(claim);
  }finally{
    if(handle){await handle.close();await assertLease(claim,database);active.delete(claim);await fs.unlink(file);}
    if(recoveryHandle){await recoveryHandle.close();await fs.unlink(guard);}
  }
}
// Used only inside the continuity transaction's kernel lock. Publish the
// complete owner record atomically so a killed process leaves a usable receipt.
async function claimContinuityLock(file, owner) {
  const temp = file + '.claim-' + crypto.randomUUID();
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); }
    finally { await handle.close(); }
    await fs.link(temp, file);
    await syncDirectory(path.dirname(file));
  } finally { await fs.unlink(temp); }
}

async function reclaimContinuityLock(file, operationId) {
  if (!await exists(file)) return;
  await regular(file);
  const old = JSON.parse(await fs.readFile(file, 'utf8'));
  if (old.continuityCutover !== operationId || !Number.isSafeInteger(old.pid) || old.pid < 1 ||
      typeof (old.nonce ?? old.token) !== 'string') throw new Error('Unrelated or invalid lock owner; preserve the lock for review');
  try { process.kill(old.pid, 0); }
  catch (error) {
    if (error.code !== 'ESRCH') throw error;
    // The kernel cutover lock serializes reclaimers. Other paths use exclusive
    // creation and cannot replace this owner while its lock is still present.
    await fs.unlink(file);
    return;
  }
  throw new Error('Continuity lock owner is still active');
}

async function withContinuityLease(database, operationId, action, { rollback = false } = {}) {
  await regular(database);
  const file = database + '.history-lock';
  const guard = database + '.history-recovery-lock';
  if (await exists(guard)) throw new Error('History recovery is active');
  if (rollback) await reclaimContinuityLock(file, operationId);
  const lease = { database, nonce: crypto.randomUUID() };
  await claimContinuityLock(file, { pid: process.pid, nonce: lease.nonce, continuityCutover: operationId });
  active.add(lease);
  try {
    if (await exists(guard)) throw new Error('History recovery is active');
    if (!rollback) await pending(database);
    return await action(lease);
  } finally {
    await assertLease(lease, database);
    active.delete(lease);
    await fs.unlink(file);
  }
}
module.exports={regular,exists,noWal,pending,withLease,assertLease,withContinuityLease,claimContinuityLock,reclaimContinuityLock};
