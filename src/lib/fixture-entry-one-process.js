'use strict';

// Loaded only in the two Node processes of an authorized fixture invocation.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const {file,json,ownership} = require('./fixture-trend-contract');

function processFiles(dir,role) {
  const names = role==='npm' ? ['npm-start','npm-exit','shell-start','shell-close'] : ['suite-start','suite-exit'];
  return names.map(n=>path.join(dir,n+'.json'));
}
function options(dir, role, observer) {
  const flags = ['--permission','--allow-fs-read=*',...processFiles(dir,role).map(p=>'--allow-fs-write='+p)];
  if (role==='npm') flags.push('--allow-child-process');
  return [...flags,'--require='+observer].map(s=>JSON.stringify(s)).join(' ');
}

function groupAlive(pid) {
  try { process.kill(-pid,0); return true; }
  catch (error) { if (error.code==='ESRCH') return false; throw error; }
}

function observe() {
  const dir = process.env.PJF_ENTRY_DIR, grantPath = path.join(dir,'grant.json');
  const grant = json(grantPath), root = grant.root;
  const assert = require('node:assert/strict');
  function verify() {
    ownership(root,grant.ownership);
    assert.equal(file(grantPath).sha256,process.env.PJF_ENTRY_GRANT);
    assert.deepEqual(file(path.join(root,'package.json')),grant.config);
    assert.deepEqual(file(grant.suite),grant.suiteFile);
    assert.deepEqual(file(grant.observer),grant.observerFile);
    assert.deepEqual(grant.writes.npm,processFiles(dir,'npm'));
    assert.deepEqual(grant.writes.suite,processFiles(dir,'suite'));
    assert.equal(process.execPath,grant.node);
    assert.equal(fs.realpathSync(process.cwd()),root);
  }
  // The runner fsyncs the exclusive process records after npm closes.
  const write = (name,fields) => fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify({
    invocation:grant.invocation,grant:process.env.PJF_ENTRY_GRANT,position:1,pid:process.pid,ppid:process.ppid,...fields})+'\n',{flag:'wx',mode:0o600});
  verify();
  const npm = process.argv[1]===grant.npm;
  if (npm) {
    assert.equal(process.ppid,grant.runnerPid);
    assert.deepEqual(process.argv.slice(2),grant.args);
  } else {
    assert.deepEqual(process.argv.slice(1),[grant.suite]);
    assert.equal(process.env.npm_lifecycle_event,grant.name);
    assert.equal(process.env.npm_lifecycle_script,grant.command);
    assert.equal(process.permission.has('child'),false);
  }
  const role = npm?'npm':'suite';
  write(role+'-start',{argv:process.argv});
  const deniedChildren=[];
  function deny(method) {
    deniedChildren.push(method);
    throw Error('Unexpected entry subprocess: '+method);
  }
  for (const method of ['exec','execFile','execSync','execFileSync','spawnSync','fork'])
    cp[method]=()=>deny(method);
  const rawSpawn=cp.ChildProcess.prototype.spawn;
  let authorized=false;
  cp.ChildProcess.prototype.spawn=function(...args) {
    if (!authorized) return deny('spawn');
    authorized=false;
    return rawSpawn.apply(this,args);
  };
  process.on('exit',code=>write(role+'-exit',{code,deniedChildren}));
  if (!npm) return;
  const spawn = cp.spawn;
  let dispatched = false;
  cp.spawn = function(shell,args,opts) {
    verify();
    assert.equal(process.ppid,grant.runnerPid);
    assert.equal(dispatched,false);
    assert.equal(shell,grant.shell);
    assert.deepEqual(args,['-c',grant.command]);
    assert.equal(fs.realpathSync(opts.cwd),root);
    assert.equal(opts.env.npm_lifecycle_event,grant.name);
    assert.equal(opts.env.npm_lifecycle_script,grant.command);
    const candidate = opts.env.PATH.split(path.delimiter).map(p=>path.join(p,'node')).find(p=>fs.existsSync(p));
    assert.equal(fs.realpathSync(candidate),grant.node);
    opts = {...opts,env:{...opts.env,NODE_OPTIONS:options(dir,'suite',grant.observer)}};
    dispatched = true;
    authorized=true;
    let child;
    try { child=spawn.call(this,shell,args,opts); } finally { authorized=false; }
    write('shell-start',{childPid:child.pid,shell,args});
    child.once('close',(code,signal)=>write('shell-close',{childPid:child.pid,code,signal}));
    return child;
  };
}
module.exports = {options,groupAlive,processFiles};
if (process.env.PJF_ENTRY_DIR && require.main===undefined) observe();
