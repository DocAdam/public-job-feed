'use strict';
const { fromRoot } = require('../lib/files');
const site = require('../lib/verified-releases');

async function main([action, ...args]) {
  if (action === 'prepare' && [1, 3].includes(args.length)) return site.prepare(fromRoot(), ...args);
  if (action === 'publish' && args.length === 2) {
    console.log(JSON.stringify(await site.publish(fromRoot(), ...args)));
    return;
  }
  if (action === 'folder' && args.length === 0) {
    const selected = await site.select();
    if (selected.daily) {
      console.log(await require('../lib/daily/readers').folder(selected));
      return;
    }
    const { current } = selected;
    if (current.simulated) console.error('Offline simulation only. Do not publish or upload.');
    console.log(current.root + '/data/jobs/gsheet-package/latest');
    return;
  }
  throw Error('Use prepare PROJECT [SEED_ID SEED_HASH], publish PROJECT ID, or folder');
}
main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
