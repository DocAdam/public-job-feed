'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {fromRoot} = require('./files');
const {fixtureRoot,syncDirectory} = require('../../prototypes/cooperative-operation-ownership/coordinator');
const {writerChannel} = require('./fixture-report-channel');
const {file,directory,sha,present,json,ownership,record} = require('./fixture-trend-contract');

const extensions = ['json','csv','md'];
function destinations(reports,basename,formats=extensions) {
  return Object.fromEntries(formats.map(ext => [ext,path.join(reports,basename+'.'+ext)]));
}
function temporaries(reports,pid,invocation,basename,formats=extensions) {
  return Object.fromEntries(Object.entries(destinations(reports,basename,formats)).map(([ext,p]) =>
    [ext,path.join(reports,'.'+path.basename(p)+'.'+pid+'.'+invocation+'.tmp')]));
}
async function registerInvocation({stage,scope,selected,invocation,check}) {
  const root = fixtureRoot(fromRoot());
  if (!selected || !process.connected || !/^[a-f0-9]{48}$/.test(invocation) ||
      !present(path.join(root,'data/jobs/.cooperative-refresh-pilot.json')) || process.argv.length!==2) {
    throw Error('A live fixture '+stage+' invocation is required');
  }
  const claim = json(path.join(root,'operation.lock')), pid = process.pid;
  check([claim.pid,claim.operation],[process.ppid,'refresh'],'direct refresh owner');
  const dir = path.join(root,'operation-'+claim.runId,stage+'-'+invocation), origin = directory(dir);
  const request = writerChannel(invocation);
  const ack = await request(stage+'-register');
  const grantPath = path.join(dir,'grant.json');
  check(file(grantPath),ack.grant,'IPC grant');
  const grant = json(grantPath), plan = grant.plan;
  check([plan.scope,plan.invocation,plan.operation,plan.ownerPid,plan.script,grant.pid],
    [scope,invocation,claim.runId,process.ppid,process.argv[1],pid],'grant scope');
  check(plan.receipt,path.join(dir,'writer-receipt.json'),'receipt destination');
  function verify() {
    if (!process.connected || process.ppid!==claim.pid) throw Error('Report owner disconnected');
    check(directory(dir),origin,'invocation directory');
    check(file(grantPath),ack.grant,'live grant');
    check(file(path.join(dir,'registered.json')),grant.registration,'registration');
    check(file(path.join(dir,'delegation.json')),grant.delegation,'delegation');
    ownership(root,plan.ownership);
  }
  verify();
  return {verify,root,dir,request,grant,plan,grantIdentity:ack.grant};
}
async function registerReport({stage,scope,basename,selected,invocation,check,verifyInputs,formats=extensions}) {
  const channel = await registerInvocation({stage,scope,selected,invocation,check});
  const {root,dir,plan,grant,request} = channel, pid = process.pid;
  const reports = path.join(root,'data/jobs/reports'), written = {};
  check(plan.destinations,destinations(reports,basename,formats),'final destinations');
  check(grant.temporaries,temporaries(reports,pid,invocation,basename,formats),'temporary destinations');
  function verify() {
    channel.verify();
    check(directory(reports),plan.reportDirectory,'reports directory');
    verifyInputs({root,dir,plan});
  }
  async function install(ext,bytes) {
    verify();
    if (!formats.includes(ext)) throw Error('Ungrantable report format: '+ext);
    const temp = grant.temporaries[ext], target = plan.destinations[ext];
    check(present(target),false,'fresh destination '+ext);
    const handle = await fs.promises.open(temp,'wx',0o666);
    let expected;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      const st = await handle.stat();
      expected = {device:st.dev,inode:st.ino,mode:st.mode&0o7777,sha256:sha(bytes)};
    } finally { await handle.close(); }
    verify();
    check(file(temp),expected,'staged '+ext);
    check(present(target),false,'destination before rename '+ext);
    fs.renameSync(temp,target);
    check(file(target),expected,'installed '+ext);
    written[ext] = expected;
  }
  async function finish(generatedAt,selection) {
    verify();
    for (const ext of formats) {
      check(file(plan.destinations[ext]),written[ext],ext);
      check(present(grant.temporaries[ext]),false,'temporary '+ext);
    }
    const receipt = record(plan.receipt,{invocation,pid,grant:channel.grantIdentity,input:plan.input,generatedAt,written,selection});
    await request(stage+'-receipt',{receipt});
  }
  verify();
  return {verify,plan,install,finish,sync:()=>syncDirectory(reports)};
}
module.exports = {registerInvocation,registerReport,extensions,destinations,temporaries};
