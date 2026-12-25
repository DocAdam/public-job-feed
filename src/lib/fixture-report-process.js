'use strict';
const {fork} = require('node:child_process');
const {file,present} = require('./fixture-trend-contract');

// Register the direct Node child before it gets a grant. Drain its pipes through close.
async function runReportProcess({root,dir,stage,envKey,plan,saved,save,state,logs,ledger,boundary,fresh,check,notify,temporaryPaths,refreshRunId,continuation}) {
  const {invocation} = plan;
  let child,code,signal,phase=stage+'-register',fault,grant;
  const abort = error => { fault ||= error; child?.kill('SIGKILL'); };
  fresh(); ledger();
  child = fork(plan.script,[],{cwd:root,env:{...process.env,PJF_TIMINGS_OFF:'1',...(refreshRunId ? {FEED_RUN_ID:refreshRunId} : {}),[envKey]:invocation},
    stdio:['ignore','pipe','pipe','ipc']});
  logs.attach(child,abort);
  child.on('error',abort);
  child.on('message',msg => {
    try {
      if (fault) return;
      check([msg.type,msg.invocation,msg.pid],[phase,invocation,child.pid],'writer message');
      ledger(); boundary();
      let ack = {};
      if (phase===stage+'-register') {
        fresh();
        const registration=save('registered',{invocation,pid:child.pid,script:plan.script,delegation:saved.delegation});
        grant={plan,registration,delegation:saved.delegation,pid:child.pid,grantedAt:new Date().toISOString(),temporaries:temporaryPaths(child.pid)};
        for (const temp of Object.values(grant.temporaries)) check(present(temp),false,'fresh temporary');
        ack={grant:save('grant',grant)};
        notify({type:stage+'-granted',invocation,pid:child.pid,dir});
        ledger(); fresh();
        phase=stage+'-receipt';
      } else if (phase===stage+'-receipt') {
        check(file(plan.receipt),msg.receipt,'receipt identity');
        saved['writer-receipt']=msg.receipt;
        if (continuation) {
          ack.entryGrant=continuation.authorize(child.pid,grant);
          phase=stage+'-entry-receipt';
        } else phase='exit';
      } else if (continuation && phase===stage+'-entry-receipt') {
        ack.acceptance=continuation.accept(msg.receipt);
        phase=stage+'-next-dispatch';
      } else if (continuation && phase===stage+'-next-dispatch') {
        ack=continuation.stopBeforeNext(msg.acceptance);
        phase=ack.entryGrant ? stage+'-second-receipt' : 'exit';
      } else if (continuation && phase===stage+'-second-receipt') {
        ack.snapshot=continuation.verifySecond(msg.receipt);
        phase=stage+'-second-cleanup';
      } else if (continuation && phase===stage+'-second-cleanup') {
        ack=continuation.cleanSecond(msg.snapshot);
        phase=ack.entryGrant?stage+'-third-receipt':'exit';
      } else if (continuation && phase===stage+'-third-receipt') {
        ack.snapshot=continuation.verifyThird(msg.receipt);
        phase=stage+'-third-cleanup';
      } else if (continuation && phase===stage+'-third-cleanup') {
        ack=continuation.cleanThird(msg.snapshot);
        phase=ack.entryGrant?stage+'-suite-receipt':'exit';
      } else if (continuation && phase===stage+'-suite-receipt') {
        ack=continuation.acceptSuite(msg.position,msg.receipt);
        phase=stage+'-suite-next';
      } else if (continuation && phase===stage+'-suite-next') {
        ack=continuation.nextSuite(msg.position,msg.acceptance);
        phase=ack.entryGrant?stage+'-suite-receipt':ack.terminal?stage+'-terminal':'exit';
      } else if (continuation && phase===stage+'-terminal') {
        continuation.terminal(msg.summary);
        phase='exit';
      } else throw Error('Unexpected report message after receipt');
      child.send({type:msg.type+'-ack',invocation,...ack},err => { if (err) abort(err); });
    } catch (err) { abort(err); }
  });
  [code,signal] = await new Promise(resolve=>child.once('close',(...args)=>resolve(args)));
  const closedAt=new Date().toISOString();
  notify({type:stage+'-writer-closed',invocation,dir,pid:child.pid,code,signal});
  Object.assign(state,{pid:child.pid,phase,code,signal});
  if (fault) throw fault;
  check([phase,code,signal],['exit',0,null],'child exit and receipt');
  return {child,code,signal,grant,closedAt};
}
module.exports = {runReportProcess};
