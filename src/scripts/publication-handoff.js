const { captureHandoff, verifyHandoff } = require('../lib/publication-handoff');

async function main() {
  const args = process.argv.slice(2), command = args.shift(), options = {};
  while (args.length) {
    const key = args.shift(), value = args.shift();
    if (!['--package-dir', '--output-dir', '--handoff-dir'].includes(key) || !value || value.startsWith('--') || options[key])
      throw new Error('Usage: publication-handoff.js capture --package-dir DIR --output-dir NEW_PATH | verify --handoff-dir PATH');
    options[key] = value;
  }
  if (command === 'capture' && options['--package-dir'] && options['--output-dir'] && !options['--handoff-dir'])
    console.log(JSON.stringify(await captureHandoff({ packageDir: options['--package-dir'], outputDir: options['--output-dir'] }), null, 2));
  else if (command === 'verify' && options['--handoff-dir'] && !options['--package-dir'] && !options['--output-dir']) {
    const handoff = await verifyHandoff(options['--handoff-dir']);
    console.log(JSON.stringify({ status: 'verified', packageId: handoff.packageId, handoffId: handoff.handoffId,
      listingCount: handoff.listingCount, contentKey: handoff.contentKey,
      limitation: 'Acceptance depends on trust in the producer receipt and captured evidence.' }, null, 2));
  } else throw new Error('Usage: publication-handoff.js capture --package-dir DIR --output-dir NEW_PATH | verify --handoff-dir PATH');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
