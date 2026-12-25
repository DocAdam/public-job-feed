'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const {gunzipSync} = require('node:zlib');
const sha = b => createHash('sha256').update(b).digest('hex');

function execution(rows, receipt, project) {
  const starts = rows.filter(r => r.type === 'start' && !r.threadId);
  const edges = rows.filter(r => ['spawn','sync'].includes(r.type));
  assert.equal(starts[0].pid,receipt.pid);
  assert.equal(starts[0].ppid,receipt.runnerPid);
  assert.deepEqual(starts[0].argv.slice(2),['run','jobs:test-history-backup']);
  assert.ok(rows.every(r => r.invocation === receipt.invocation));
  assert.deepEqual(rows.filter(r => r.type === 'cleanup-request').map(r=>r.project),[project]);
  const aliases = new Map();
  for (const r of rows.filter(r=>r.type==='temporary' && r.target!==project)) {
    assert.equal(r.target.slice(0,-6),r.prefix);
    assert.match(r.target.slice(-6),/^[A-Za-z0-9]{6}$/);
    aliases.set(r.target,r.prefix+'<allocation-'+aliases.size+'>');
  }
  const roles = new Map(starts.map(r=>[r.pid,r.execArgv.includes('-e')?'node -e':path.basename(r.argv[1]||'node')]));
  const allocations=[...aliases].reverse();
  function normalize(value) {
    let s=JSON.stringify(value);
    for(const [from,to] of allocations)s=s.replaceAll(from,to);
    for(const pid of roles.keys())s=s.replaceAll('.'+pid+'.','.<pid>.');
    return s;
  }
  for(const r of starts) {
    const exits=rows.filter(x=>x.type==='exit' && x.pid===r.pid && !x.threadId);
    assert.equal(exits.length,1);
    if(r.pid!==receipt.pid)assert.ok(edges.some(x=>x.child===r.pid && x.pid===r.ppid));
  }
  let negativeRestore=0;
  const processes=edges.map(r=>{
    const close=r.type==='sync'?r:rows.find(x=>x.type==='close' && x.child===r.child && x.pid===r.pid);
    assert.ok(close && Number.isInteger(close.code) && !close.signal);
    if(close.code!==0) {
      if(r.file==='lsof')assert.deepEqual([r.args.slice(0,3),close.code],[['lsof','-t','--'],1]);
      else {
        assert.equal(path.basename(r.args[1]),'restore-history-backup.js');
        assert.equal(close.code,1);
        negativeRestore++;
      }
    }
    if(roles.has(r.child))assert.equal(rows.find(x=>x.type==='exit'&&x.pid===r.child&&!x.threadId).code,close.code);
    return normalize([roles.get(r.pid),r.file,r.args,close.code]);
  });
  assert.equal(negativeRestore,1);
  const writes=rows.filter(r=>r.type==='fs' && !(r.method==='mkdtemp' && r.paths[0]===project.slice(0,-6)))
    .map(r=>normalize([roles.get(r.pid),r.method,r.paths]));
  // Keep counts for repeated operations without duplicating thousands of long paths.
  function counts(values) {
    const result={};
    for(const v of values)result[v]=(result[v]||0)+1;
    return result;
  }
  return {processes:counts(processes),writes:counts(writes)};
}
// Prove run-dependent hashes from the leaves up. A report, journal or manifest
// can use a translated digest only after its source content has compared equal.
function compare(actual,expected,root,control) {
  assert.deepEqual(actual.databases,expected.databases,'backup DuckDB logical rows');
  assert.equal(Object.keys(actual.databases).length,3);
  const shape=files=>Object.fromEntries(Object.entries(files).map(([p,{sha256,...v}])=>[p,v]));
  assert.deepEqual(shape(actual.files),shape(expected.files),'backup paths and modes');
  const hashes=new Map(),pending=new Map(),sizes=new Map(),fingerprints=[];
  function bind(a,b) {
    if(hashes.has(a))assert.equal(hashes.get(a),b,'inconsistent reference');
    hashes.set(a,b);
  }
  for(const n of Object.keys(actual.databases))bind(actual.files[n].sha256,expected.files[n].sha256);
  function pair(n,a,b) {
    const h=sha(a),k=sha(b);
    if(sizes.has(h))assert.deepEqual(sizes.get(h),[a.length,b.length]);
    sizes.set(h,[a.length,b.length]);
    if(pending.has(h))assert.equal(pending.get(h).k,k,'inconsistent file pair '+n);
    if(h===k || hashes.get(h)===k || pending.has(h))return;
    const data={n,h,k};
    pending.set(h,data);
    if(a[0]===31 && a[1]===139) {
      if(n==='metadata-cases/changed/payload/000000.gz') {
        for(const body of [a,b])assert.equal(body.subarray(-7).toString(),'changed');
        a=a.subarray(0,-7);b=b.subarray(0,-7);
      }
      const x=gunzipSync(a),y=gunzipSync(b);
      data.gzip=[sha(x),sha(y)];
      pair(n+' (decompressed)',x,y);
    } else {
      data.a=a.toString('utf8');data.b=b.toString('utf8');
      assert.ok(Buffer.from(data.a).equals(a) && Buffer.from(data.b).equals(b),'unexpected binary change '+n);
      if(n.endsWith('/manifest.json')) {
        const x=JSON.parse(data.a),y=JSON.parse(data.b);
        if(x.files && x.fingerprint) {
          const members=m=>m.files.map(({path,bytes,sha256})=>({path,bytes,sha256}));
          const left=members(x),right=members(y);
          if(sha(JSON.stringify(left))===x.fingerprint && sha(JSON.stringify(right))===y.fingerprint)
            fingerprints.push({left,right,a:x.fingerprint,b:y.fingerprint});
        }
      }
    }
  }
  for(const [n,v] of Object.entries(actual.files)) {
    const prior=expected.files[n];
    if(v.type!=='file' || v.sha256===prior.sha256)continue;
    const a=fs.readFileSync(path.join(root,n)),b=fs.readFileSync(path.join(control,n));
    assert.equal(sha(a),v.sha256);assert.equal(sha(b),prior.sha256);
    pair(n,a,b);
  }
  function translate(s) {return s.replace(/[0-9a-f]{64}/g,h=>hashes.get(h)||h);}
  function mappedMembers(rows) {
    return rows.map(r=>{
      const size=sizes.get(r.sha256);
      return {...r,bytes:size && size[0]===r.bytes?size[1]:r.bytes,sha256:hashes.get(r.sha256)||r.sha256};
    });
  }
  while(pending.size) {
    const before=pending.size;
    for(const f of fingerprints)if(JSON.stringify(mappedMembers(f.left))===JSON.stringify(f.right))bind(f.a,f.b);
    for(const [h,d] of pending) {
      if(d.gzip) {
        const [a,b]=d.gzip;
        if((hashes.get(a)||a)!==b)continue;
      } else {
        let source=d.a;
        if(translate(source)!==d.b) {
          if(!source.startsWith('{'))continue;
          const x=JSON.parse(source),y=JSON.parse(d.b);
          if(!x.files || !Array.isArray(x.files))continue;
          x.files=mappedMembers(x.files);
          if(translate(JSON.stringify(x))!==JSON.stringify(y))continue;
        }
        if(source.startsWith('{'))bind(sha(JSON.stringify(JSON.parse(source))),sha(JSON.stringify(JSON.parse(d.b))));
      }
      bind(h,d.k);pending.delete(h);
    }
    assert.ok(pending.size<before,'unexplained control bytes: '+Array.from(pending.values(),d=>d.n).slice(0,8).join(', '));
  }
}
module.exports={execution,compare};
