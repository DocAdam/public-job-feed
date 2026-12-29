'use strict';
const fs = require('node:fs'),
  assert = require('node:assert/strict');
const { runDir, read, privateDir, project, site } = require('./contract');
async function main() {
  const dir = runDir(process.argv[2]),
    work = privateDir(dir + '/work'),
    tmp = privateDir(dir + '/tmp');
  assert.equal(process.env.HOME, tmp);
  assert.equal(process.env.TMPDIR, tmp);
  const job = read(dir + '/task.json');
  assert.equal(job.attemptId, process.argv[3]);
  assert(Number.isInteger(job.index) && job.index >= 0 && job.index < 5);
  assert(/^\d{8}-\d{4}$/.test(job.id));
  assert(!job.source || /^\d{8}-\d{4}$/.test(job.source));
  assert.equal(process.cwd(), tmp);
  const day = privateDir(work + '/day-' + job.index, true);
  const modules = {
    collect: 'provider',
    index: 'provider',
    merge: 'provider',
    staging: 'staging',
    regression: 'delivery',
    history: 'history',
    preview: 'delivery',
    incidents: 'incidents',
  };
  assert(Object.hasOwn(modules, job.stage));
  const cpu = process.cpuUsage(),
    start = performance.now();
  const action = require('./' + modules[job.stage])[job.stage];
  const io = require('./metrics').observe();
  const result = await action({ ...job, dir, work, project, site, tmp, day });
  fs.writeFileSync(
    tmp + '/out.json',
    JSON.stringify({
      attemptId: job.attemptId,
      result,
      io: { ...io },
      cpu: process.cpuUsage(cpu),
      durationMs: performance.now() - start,
      peakKiB: process.resourceUsage().maxRSS,
    }),
    { flag: 'wx', mode: 0o600 },
  );
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
