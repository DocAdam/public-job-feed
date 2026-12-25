'use strict';

const fs = require('node:fs');
const { writerChannel } = require('./fixture-report-channel');

// A fork-restricted controller can ask its live owner for an explicit child.
// The caller retains ordinary behavior when it is outside an owned invocation.
function requestCommand(command, args) {
  if (process.env.PJF_LEAF_COMMANDS !== '1') return null;
  const invocation = process.env.PJF_LEAF_INVOCATION;
  if (!invocation || !process.connected || process.ppid !== Number(process.env.PJF_LEAF_OWNER_PID)) {
    throw Error('The cooperative command owner is absent');
  }
  return writerChannel(invocation)('leaf-command', { command, args }, 7200000);
}

function runCommandController(owner, specification, select) {
  let pending = false;
  return owner.leaf({
    ...specification, register: true,
    env: { ...specification.env, PJF_LEAF_COMMANDS: '1' },
    receive(message, child, invocation) {
      if (message?.type !== 'leaf-command' && specification.receive) {
        return specification.receive(message, child, invocation);
      }
      if (pending || message?.type !== 'leaf-command' || message.invocation !== invocation || message.pid !== child.pid ||
          typeof message.command !== 'string' || !Array.isArray(message.args) ||
          !message.args.every(arg => typeof arg === 'string') || JSON.stringify(message.args).length > 16384) {
        throw Error('Invalid command controller request');
      }
      pending = true;
      Promise.resolve().then(() => select(message.command, message.args)).then(result => {
        owner.verify();
        if (!child.connected) throw Error('Command controller disconnected with a pending child');
        pending = false;
        child.send({ type: 'leaf-command-ack', invocation, ...result });
      }).catch(error => {
        owner.fail(error);
        child.kill('SIGKILL');
      });
    }
  }).then(result => {
    if (pending) throw owner.fail(Error('Command controller exited before its granted child closed'));
    return result;
  });
}

function commandResult(closed, buffer = 0) {
  const result = { code: closed.exit.code };
  if (buffer) for (const name of ['stdout', 'stderr']) {
    const target = closed[name + 'Path'];
    if (fs.statSync(target).size > buffer) throw Error('Command output exceeded its capture limit');
    result[name] = fs.readFileSync(target, 'utf8');
  }
  return result;
}

module.exports = { requestCommand, runCommandController, commandResult };
