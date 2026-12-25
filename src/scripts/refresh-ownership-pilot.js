'use strict';

const args = process.argv.slice(2);
const ordinary = args[0] === '--ordinary';
if (ordinary) args.shift();
if (args.shift() !== '--launcher' || !args.length) {
  console.error('The refresh launcher is required');
  process.exitCode = 1;
} else {
  const launcher = args.shift();
  const run = ordinary ? require('../lib/ordinary-refresh').runOrdinary : require('../lib/refresh-cooperative-pilot').run;
  run(launcher, args).then(value => ordinary ? value : 0, error => {
    console.error(error.stack || error.message);
    return error.exitCode || 1;
  }).then(async code => {
    if (ordinary) {
      const { spawn } = require('node:child_process');
      await new Promise(resolve => {
        const env = Object.fromEntries(Object.entries(process.env)
          .filter(([name]) => !/^(?:BASH_ENV$|ENV$|BASH_FUNC_|DYLD_|LD_)/.test(name)));
        const presentation = spawn('/bin/bash', [launcher, '--ordinary-finished', String(code)], { env, stdio: 'inherit' });
        presentation.once('error', error => { console.error(error.message); resolve(); });
        presentation.once('close', resolve);
      });
    }
    process.exitCode = code;
  }).finally(() => {
    if (process.connected) process.disconnect();
  });
}
