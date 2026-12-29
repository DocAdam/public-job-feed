'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {fromRoot} = require('./files');
const {withLease} = require('./job-history-access');
const {fixtureRoot, syncDirectory} = require('../../prototypes/cooperative-operation-ownership/coordinator');
const {names,sha,present,json,match,record,ownership,paths,otherInputs,pair,treeInventory,file,directory,inventory} = require('./fixture-trend-contract');

async function register() {
  const root = fixtureRoot(fromRoot()), invocation = process.env.PJF_TREND_INVOCATION;
  if (process.env.PJF_R1BC_TREND !== '1' || !process.connected || !/^[a-f0-9]{48}$/.test(invocation) ||
      !present(path.join(root,'data/jobs/.cooperative-refresh-pilot.json')) || process.argv.length !== 2) {
    throw Error('A live fixture trend invocation is required');
  }
  const claim = json(path.join(root,'operation.lock'));
  match(claim.pid,process.ppid,'direct owner');
  match(claim.operation,'refresh','claim scope');
  const dir = path.join(root,'operation-'+claim.runId,'trend-'+invocation);
  const origin = directory(dir), pid = process.pid;
  const request = require('./fixture-report-channel').writerChannel(invocation);
  const ready = await request('trend-register');
  const grantPath = path.join(dir,'grant.json');
  match(file(grantPath),ready.grant,'grant identity');
  const grant = json(grantPath);
  const {plan} = grant;
  match([grant.invocation,plan.invocation,grant.pid,grant.ownerPid,plan.ownerPid,plan.operation,plan.script,plan.scope],
    [invocation,invocation,pid,process.ppid,process.ppid,claim.runId,process.argv[1],'trend-report'],'grant scope');
  match(plan.binding.Path,path.join(path.dirname(dir),'comparison-input-'+plan.transaction+'.json'),'comparison record path');
  const binding = json(plan.binding.Path), locations = paths(root,binding);
  match([binding.authority,binding.operation,binding.ownerPid,binding.transaction],['NONE',claim.runId,process.ppid,plan.transaction],'comparison evidence');
  match(plan.writerReceipt,path.join(dir,'writer-receipt.json'),'authorized receipt');
  match(plan.locations,locations,'authorized locations');
  match(plan.names,names,'authorized filenames');
  function authority() {
    if (!process.connected || process.ppid !== claim.pid) throw Error('Trend owner disconnected');
    match(directory(dir),origin,'invocation directory');
    match(file(grantPath),ready.grant,'live grant');
    match(file(path.join(dir,'registered.json')),grant.registration,'registration');
    match(file(path.join(dir,'delegation.json')),grant.delegation,'delegation');
    match(file(plan.binding.Path).sha256,plan.binding.SHA256,'comparison hash');
    ownership(root,binding);
    match(directory(locations.jobs),plan.jobsIdentity,'output parent');
  }
  function inputs() {
    authority();
    match(file(binding.seedPath).sha256,binding.seedSHA256,'seed record');
    match(otherInputs(root,binding),plan.inputs,'configuration and dispositions');
    for (const input of [binding.previous,binding.current]) match(inventory(input.path,root),input.inventory,input.id);
  }
  inputs();
  let selection, trendsIdentity = plan.trendsIdentity, activeTree;
  const written = {};
  async function discover(loadSnapshots) {
    inputs();
    const snapshots = await withLease(locations.database,async lease => {
      const held = file(locations.lease);
      match(json(locations.lease).pid,pid,'writer lease PID');
      await request('trend-lease-held',{held});
      const found = [];
      for (const input of [binding.previous,binding.current]) {
        const result = await loadSnapshots(path.dirname(input.path),{database:locations.database,lease});
        match([result.skippedPackages.length,result.snapshots.length],[0,1],'eligible snapshots');
        found.push(result.snapshots[0]);
      }
      match(file(locations.lease),held,'lease identity after discovery');
      return found.sort((a,b) => a.date-b.date || a.id.localeCompare(b.id));
    });
    match(present(locations.lease),false,'released writer lease');
    selection = snapshots.map(s => ({id:s.id,path:s.packageDir,recordedUTC:s.date.toISOString()}));
    match(selection,pair(binding),'selected dated pair');
    inputs();
    await request('trend-lease-released',{selection});
    return {snapshots,skippedPackages:[]};
  }
  function beginTree(tree) {
    inputs();
    match(present(locations.lease),false,'lease before output');
    match(tree,locations.trees[Object.keys(written).length],'tree order');
    if (!trendsIdentity) {
      fs.mkdirSync(locations.trends);
      trendsIdentity = directory(locations.trends);
    }
    match(directory(locations.trends),trendsIdentity,'trend root');
    fs.mkdirSync(tree);
    activeTree = tree;
    written[tree] = {'':{...directory(tree),type:'directory'}};
  }
  function writeFile(target, bytes) {
    authority();
    const name = path.basename(target);
    if (!names.includes(name) || path.dirname(target) !== activeTree) throw Error('Outside trend write grant');
    match(directory(locations.trends),trendsIdentity,'trend root');
    match({...directory(activeTree),type:'directory'},written[activeTree][''],'active output tree');
    const fd = fs.openSync(target,'wx');
    try {
      fs.writeFileSync(fd,bytes);
      fs.fsyncSync(fd);
      const st = fs.fstatSync(fd);
      written[activeTree][name] = {device:st.dev,inode:st.ino,mode:st.mode & 0o7777,type:'file',sha256:sha(bytes)};
    } finally { fs.closeSync(fd); }
  }
  async function finish() {
    inputs();
    for (const tree of locations.trees) {
      match(treeInventory(tree,root),written[tree],'writer output '+tree);
      syncDirectory(tree);
    }
    syncDirectory(locations.trends);
    const receipt = record(plan.writerReceipt,{invocation,pid,grant:ready.grant,selection,written,trendsIdentity});
    await request('trend-receipt',{receipt});
  }
  return {discover,beginTree,writeFile,writeManifest:(p,data) => writeFile(p,JSON.stringify(data,null,2)+'\n'),finish};
}
module.exports = {register};
