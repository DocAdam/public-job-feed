import { lstatSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const { PJF_LEAF_INVOCATION: invocation, PJF_LEAF_OWNER_PID: ownerPid,
  PJF_LEAF_CLAIM: claim, PJF_LEAF_CLAIM_SHA256: digest } = process.env;
const { pid } = process;
if (!invocation || !process.connected || Number(ownerPid) !== process.ppid) {
  throw Error('The cooperative leaf requires its live owner');
}

function checkClaim() {
  const stat = lstatSync(claim);
  const bytes = readFileSync(claim);
  if (!stat.isFile() || stat.nlink !== 1 || createHash('sha256').update(bytes).digest('hex') !== digest ||
      JSON.parse(bytes).pid !== process.ppid) throw Error('The cooperative owner claim differs');
}

checkClaim();
await new Promise((resolve, reject) => {
  const stop = () => finish(Error('The cooperative owner did not grant this invocation'));
  const timer = setTimeout(stop, 10000);
  const receive = message => {
    if (message?.type !== 'leaf-grant' || message.invocation !== invocation || message.pid !== pid) stop();
    else finish();
  };
  function finish(error) {
    clearTimeout(timer);
    process.off('disconnect', stop);
    process.off('message', receive);
    if (error) reject(error); else resolve();
  }
  process.once('message', receive);
  process.once('disconnect', stop);
  process.send({ type: 'leaf-register', invocation, pid }, error => { if (error) finish(error); });
});
checkClaim();
Object.defineProperty(process, Symbol.for('pjf.cooperativeLeaf'), { value: invocation });
