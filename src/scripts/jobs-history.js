const { runHistory } = require('../lib/jobs-history');
const path = require('node:path');
const { fromRoot } = require('../lib/files');
const [mode, ...args] = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  const key = { '--root': 'root', '--database': 'database', '--format':'format' }[args[i]];
  if (!key || !args[i + 1]) throw new Error('Use --root PATH, --database PATH, and optional --format v1|v2');
  options[key] = args[i + 1];
}
const action = () => runHistory(mode, options);
const database = path.resolve(options.database || 'data/jobs/history/jobs-history.duckdb');
const liveWriter = database === fromRoot('data/jobs/history/jobs-history.duckdb') && ['build', 'update', 'compact'].includes(mode);
const result = liveWriter ? require('../lib/feed-refresh-lock').withRefreshLock(fromRoot(), action) : action();
result.then(value => console.log(JSON.stringify(value, null, 2))).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
