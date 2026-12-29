'use strict';

// One outstanding request on the direct child's IPC connection.
function writerChannel(invocation) {
  const pid = process.pid;
  function request(type, extra = {}, timeout = 10000) {
    return new Promise((resolve,reject) => {
      const stop = () => finish(Error('Report owner disconnected or timed out'));
      const message = msg => {
        if (msg.type !== type+'-ack' || msg.invocation !== invocation) finish(Error('Unexpected report grant or acknowledgement'));
        else finish(null,msg);
      };
      const timer = setTimeout(stop,type.startsWith('regression-startup-third-')?120000:timeout);
      function finish(err,msg) {
        clearTimeout(timer);
        process.off('disconnect',stop); process.off('message',message);
        if (err) reject(err); else resolve(msg);
      }
      process.once('disconnect',stop); process.once('message',message);
      process.send({type,invocation,pid,...extra});
    });
  }
  return request;
}
// The owner captures both pipes through child close, then checks each closed
// stream against the identity and digest of its exclusive log file.
function captureLogs(dir,verify = require('./fixture-trend-contract').match) {
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const {file} = require('./fixture-trend-contract');
  const streams = {};
  function close() { for (const s of Object.values(streams)) fs.closeSync(s.fd); }
  try {
    for (const name of ['stdout','stderr']) {
      const target = path.join(dir,name+'.log');
      const fd = fs.openSync(target,'wx',0o600);
      streams[name] = {fd,target,initial:file(target),hash:crypto.createHash('sha256')};
    }
  } catch (error) { close(); throw error; }
  function attach(child,abort) {
    for (const [name,s] of Object.entries(streams)) child[name].on('data',chunk => {
      try { fs.writeFileSync(s.fd,chunk); s.hash.update(chunk); } catch (error) { abort(error); }
    });
  }
  function seal() {
    const logs = {};
    for (const [name,s] of Object.entries(streams)) {
      fs.fsyncSync(s.fd);
      logs[name] = file(s.target);
      verify(logs[name],{...s.initial,sha256:s.hash.digest('hex')},name+' after close');
    }
    return logs;
  }
  return {attach,seal,close};
}
module.exports = {writerChannel,captureLogs};
