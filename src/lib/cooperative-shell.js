'use strict';

// Only fixed sequence identifiers travel through these pipes. The owner
// defines the operations and keeps all protected write authority.
async function runShellController(owner, launcher, stages, env) {
  let position = 0;
  let pending = false;
  let terminalFailure = null;
  let buffer = '';
  let pendingTask;
  const task = owner.leaf({
    scope: 'refresh-shell', command: '/bin/bash',
    args: ['--noprofile', '--norc', launcher, '--ordinary-controller'],
    sources: [launcher], policy: { offline: true }, env, timeout: 4 * 60 * 60000,
    pipes: ['pipe', 'pipe'],
    stdout: chunk => process.stdout.write(chunk), stderr: chunk => process.stderr.write(chunk),
    attach(child, stop) {
      const replies = child.stdio[3], requests = child.stdio[4];
      replies.on('error', stop);
      requests.setEncoding('utf8');
      requests.on('error', stop);
      requests.on('end', () => {
        if (buffer) stop(Error('Incomplete refresh command frame'));
      });
      requests.on('data', chunk => {
        try {
          owner.verify();
          buffer += chunk;
          if (buffer.length > 128) throw Error('Overlong refresh stage request');
          const newline = buffer.indexOf('\n');
          if (newline < 0) return;
          if (pending || terminalFailure !== null || newline !== buffer.length - 1) throw Error('Concurrent refresh stage request');
          const stage = stages[position];
          if (!stage || buffer.slice(0, newline) !== (position + 1) + '\t' + stage.name) {
            throw Error('Unexpected refresh stage request');
          }
          buffer = '';
          pending = true;
          pendingTask = Promise.resolve().then(stage.run).then(code => {
            owner.verify();
            if (!Number.isInteger(code) || code < 0 || code > 255) throw Error('Invalid refresh stage result');
            position++;
            if (code !== 0 && !stage.continueOnFailure) terminalFailure = code;
            pending = false;
            replies.write(position + '\t' + code + '\n');
          }).catch(error => { owner.fail(error); stop(error); });
        } catch (error) { stop(error); }
      });
    }
  });
  const result = await task.finally(async () => {
    if (pending) {
      owner.fail(Error('Refresh controller closed with a stage still active'));
      owner.cancelActive();
      await pendingTask;
    }
  });
  if (pending || (terminalFailure === null && position !== stages.length) || result.exit.code !== (terminalFailure ?? 0)) {
    throw owner.fail(Error('Refresh controller closed outside its accepted sequence'));
  }
  return result.exit.code;
}

module.exports = { runShellController };
