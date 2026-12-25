const { publishStatic } = require('../lib/static-publication');

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  while (args.length) {
    const name = args.shift();
    if (name === '--dry-run') options.dryRun = true;
    else if (['--package-dir', '--output-dir'].includes(name) && args.length && !args[0].startsWith('--')) {
      const key = name === '--package-dir' ? 'packageDir' : 'outputDir';
      if (options[key]) throw new Error('Duplicate option: ' + name);
      options[key] = args.shift();
    } else throw new Error('Usage: node src/scripts/export-static-publication.js --package-dir PATH --output-dir NEW_PATH [--dry-run]');
  }
  console.log(JSON.stringify(await publishStatic(options), null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
