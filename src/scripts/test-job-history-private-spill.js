'use strict';
// Local temporary files and child-only workloads. No feed, network, or drive.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const exec = require('../lib/cooperative-history-exec');
const { estimate } = require('../lib/daily/capacity');
const child = (body, opts = {}) => exec.execPrivateAudit('history-inspect', ['-e',
  "const fs=require('node:fs'),path=require('node:path');" +
  "const p=process.argv.at(-1), d=path.join(p,'spill');" + body, 'fixture'], opts);
async function isolated(action) {
  const old = process.env.TMPDIR;
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'private audit fixture ')));
  process.env.TMPDIR = temp;
  try { await action(temp); }
  finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
test('each overlapping caller gets its own folder and only empty directories are removed', () =>
  isolated(async temp => {
    const results = await Promise.all([1,2].map(() => child("fs.mkdirSync(d);setTimeout(()=>console.log(p),100)")));
    assert.equal(new Set(results.map(x => x.stdout.trim())).size, 2);
    assert.deepEqual(fs.readdirSync(temp), []);
  }));
test('unknown arguments and preexisting grants are refused', async () => {
  await assert.rejects(exec.execPrivateAudit('other', [], {}), /scope/);
  await assert.rejects(child('', { roots: ['/'] }), /scope/);
});
test('a low space test uses no child or scratch folder', t => isolated(async temp => {
  t.mock.method(fs, 'statfsSync', () => ({ bavail: 32n * 1024n ** 3n + BigInt(exec.auditSpillBytes) - 1n, bsize: 1n }));
  await assert.rejects(child(''), /Insufficient temporary space/);
  assert.deepEqual(fs.readdirSync(temp), []);
}));
test('a timeout removes empty scratch only after child close', () => isolated(async temp => {
  await assert.rejects(child('setInterval(()=>{},100)', { timeout: 150 }), e => e.killed === true);
  assert.deepEqual(fs.readdirSync(temp), []);
}));
test('retain diagnostic and residual bytes after failure', () => isolated(async temp => {
  await assert.rejects(child("fs.mkdirSync(d);fs.writeFileSync(path.join(d,'residue'),'saved');process.exitCode=9"),
    e => e instanceof AggregateError && e.cause.code === 9 && e.errors[1].code === 'ENOTEMPTY');
  assert.equal(fs.readFileSync(path.join(temp,fs.readdirSync(temp)[0],'spill/residue'),'utf8'), 'saved');
}));
test('wrong owner directory identity blocks cleanup', () => isolated(async temp => {
  await assert.rejects(child("fs.renameSync(p,p+'.kept');fs.mkdirSync(p,{mode:0o700})"), /mismatch/);
  assert.equal(fs.readdirSync(temp).length,2);
}));
test('do not follow a substituted spill link', () => isolated(async temp => {
  await assert.rejects(child("fs.symlinkSync(p,d)"), /Unsafe promotion directory/);
  assert(fs.lstatSync(path.join(temp,fs.readdirSync(temp)[0],'spill')).isSymbolicLink());
}));
test('explicit private spill cap with canonical temporary root and restrictive permissions', () =>
  isolated(async temp => {
    const root = fs.mkdtempSync(path.join(temp,'job-history-audit-'));
    const options = exec.auditReadOptions(root);
    assert.equal(options.temp_directory,path.join(root,'spill'));
    assert.equal(options.max_temp_directory_size,'512MiB');
    assert.equal(exec.auditSpillBytes,512*1024**2);
    assert.deepEqual(exec.auditReadOptions(),{});
    fs.chmodSync(root,0o755);
    assert.throws(() => exec.auditReadOptions(root), /Invalid/);
    assert.throws(() => exec.auditReadOptions(temp), /Invalid/);
  }));
test('history and restore reserve space for one bounded spill', () => {
  const GiB = 1024**3;
  const args={database:3*GiB,payload:8*GiB,exportsBytes:GiB,support:8*1024**2,local:80*GiB,working:10*GiB,external:70*GiB};
  const next=args.database+Math.ceil(args.database/20);
  const before=args.database+2*next+args.support;
  const p=estimate(args);
  assert.equal(p.historyTarget, before+exec.auditSpillBytes);
  assert(estimate({...args,working:before}).issues.includes('history working limit'));
  assert.equal(p.thresholds.restore,32*GiB+Math.ceil(GiB*1.05)+2*GiB+next+args.payload+Math.ceil(args.payload/20)+exec.auditSpillBytes);
});
