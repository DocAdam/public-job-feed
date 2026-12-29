'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// The persistent firehose exceeds the single-buffer read limit. Hash the
// open descriptor in bounded chunks and reject a concurrent replacement.
function digestFile(name, expected) {
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const first = fs.fstatSync(fd, { bigint: true });
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(expected.size, 1024 * 1024)));
    let bytes = 0, count;
    while ((count = fs.readSync(fd, buffer))) {
      hash.update(buffer.subarray(0, count));
      bytes += count;
    }
    const end = fs.lstatSync(name, { bigint: true });
    if (expected.dev !== Number(first.dev) || expected.ino !== Number(first.ino) ||
        bytes !== expected.size || !first.isFile() ||
        ['dev','ino','size','mtimeNs','ctimeNs'].some(k => first[k] !== end[k]))
      throw Error('File changed during inventory: ' + name);
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// Fixture owner inventory. It is captured before promotion and checked again
// independently of the transaction library and its receipt.
function promotionInventory(file,root) {
  const result={};
  function visit(target,rel) {
    const s=fs.lstatSync(target),entry={device:s.dev,inode:s.ino,mode:s.mode&0o7777};
    if(s.isDirectory()&&!s.isSymbolicLink()) {
      entry.type='directory';result[rel]=entry;
      for(const name of fs.readdirSync(target).sort())visit(path.join(target,name),rel?rel+'/'+name:name);
    } else if(s.isFile()&&!s.isSymbolicLink()) {
      entry.type='file';entry.sha256=digestFile(target,s);result[rel]=entry;
    } else if(s.isSymbolicLink()) {
      entry.type='symlink';entry.target=fs.readlinkSync(target);
      const source=path.join(root,'data/jobs/public/public-job-feed-latest.csv');
      if(path.basename(target)!=='06_full_firehose.csv'||path.basename(path.dirname(target))!=='latest'||entry.target!==source||fs.realpathSync(target)!==source)throw Error('Unexpected promotion link: '+target);
      const targetStat=fs.lstatSync(source);
      if(!targetStat.isFile()||targetStat.isSymbolicLink())throw Error('Unsafe promotion link target');
      entry.resolvedTarget=source;entry.targetIdentity={device:targetStat.dev,inode:targetStat.ino,mode:targetStat.mode&0o7777};entry.targetSHA256=digestFile(source,targetStat);result[rel]=entry;
    } else throw Error('Unsafe promotion entry: '+target);
  }
  visit(file,'');return result;
}
function promotionFile(file) {
  const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink())throw Error('Unsafe promotion evidence: '+file);
  return {device:s.dev,inode:s.ino,mode:s.mode&0o7777,sha256:digestFile(file,s)};
}
function promotionDirectory(file) {
  const s=fs.lstatSync(file);if(!s.isDirectory()||s.isSymbolicLink()||fs.realpathSync(file)!==file)throw Error('Unsafe promotion directory: '+file);
  return {device:s.dev,inode:s.ino,mode:s.mode&0o7777};
}
module.exports = {promotionInventory, promotionDirectory, promotionFile};
