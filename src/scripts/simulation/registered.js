'use strict';
// Use a real cooperative owner and the registered sandbox, including observer and capture verification.
// This is a selected suite ledger. It must never look like a production test-all summary.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { project, privateDir } = require('./contract');
const { withOperation, isOperationOwner } = require('../../lib/cooperative-operation');
const { verifiedRoster, suitePolicy, verifyCaptures } = require('../../lib/fixture-suite-policy');
const { execute, verifyTrace } = require('../../lib/fixture-suite-process');
const { directory, json, record, file } = require('../../lib/fixture-trend-contract');
const { sandbox } = require('../../lib/cooperative-leaf');
const replay = 'jobs:test-standalone-replay';
const suites = [
  'jobs:test-provider-response-integrity',
  'jobs:test-pagination-completeness',
  replay,
];
async function registered(dir, task, notify, signal) {
  const results = await runSelected(dir, { simulation: true, notify, signal });
  return { drained: true, result: { records: results.length, suites: results }, attemptId: task.attemptId };
}

async function standaloneReplay() {
  const base = fs.realpathSync(require('node:os').tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'replay-owner-'));
  console.log('Standalone replay evidence:', dir);
  await runSelected(dir, { simulation: false, signal: new AbortController().signal });
}

async function runSelected(dir, { simulation, notify, signal }) {
  const input = project,
    config = input + '/package.json',
    configHash = file(config);
  const roster = verifiedRoster(json(config));
  const root = privateDir(dir + '/suite', true);
  const results = [];
  let replayOutput;
  await withOperation(root, 'refresh', async (owner) => {
    assert(isOperationOwner(owner, root));
    const ledger = privateDir(owner.evidence + '/regression', true);
    for (const name of simulation ? suites : [replay]) {
      signal.throwIfAborted();
      owner.verify();
      assert.deepEqual(file(config), configHash);
      const position = roster.findIndex((s) => s.name === name) + 1,
        policy = suitePolicy(position, name);
      assert(position && policy.kind === 'temporary');
      const entry = privateDir(ledger + '/entry-' + position, true),
        work = privateDir(entry + '/work', true);
      const cache = privateDir(work + '/cache', true),
        retired = privateDir(work + '/retired', true),
        capture = privateDir(entry + '/capture', true);
      const tmp = fs.mkdtempSync(dir + '/pjf-replay-');
      assert.equal(directory(tmp).device, directory(ledger).device);
      const grant = {
        ...roster[position - 1],
        position,
        policy,
        args: [],
        input,
        work,
        tmp,
        retired,
        capture,
        reports: privateDir(entry + '/reports', true),
        writeRoots: [cache, tmp, retired, capture],
        observer: input + '/src/lib/fixture-suite-observer.js',
        trace: entry + '/events.jsonl',
        node: process.execPath,
        npm: fs.realpathSync(path.join(path.dirname(process.execPath), 'npm')),
        sandbox,
        runnerPid: process.pid,
        ownerPid: process.pid,
        invocation: randomUUID(),
        workIdentity: directory(work),
        tmpIdentity: directory(tmp),
        timeout: 300000,
        environment: { FEED_RUN_ID: owner.runId },
      };
      const put = (p, data) => owner.retain(p, record(p, data));
      put(entry + '/grant.json', grant);
      if (simulation) notify(null, name);
      const result = await execute(grant, entry, AbortSignal.any([signal, owner.signal]));
      put(entry + '/closed.json', result);
      const evidence = {
        pid: result.pid,
        code: result.code,
        signal: result.signal,
        drained: result.groupAlive === false && !result.incomplete,
      };
      if (result.error || !evidence.drained || result.code !== 0 || result.signal) {
        throw Object.assign(
          Error(
            name +
              ' ' +
              (result.error ||
                fs.readFileSync(entry + '/stderr.log', 'utf8').slice(-1000) ||
                'unresolved suite'),
          ),
          { evidence },
        );
      }
      owner.verify();
      owner.retain(grant.trace, result.trace);
      for (const stream of ['stdout', 'stderr'])
        owner.retain(entry + '/' + stream + '.log', result.logs[stream]);
      const rows = fs.readFileSync(grant.trace, 'utf8').trim().split('\n').map(JSON.parse);
      const trace = verifyTrace(grant, result, rows);
      assert.deepEqual(directory(tmp), grant.tmpIdentity);
      assert.deepEqual(fs.readdirSync(tmp), []);
      fs.renameSync(tmp, work + '/tmp');
      const moved = { ...grant, tmp: work + '/tmp', originalTmp: tmp };
      const artifacts = await verifyCaptures(moved, rows, async (source, folder) => {
        const audited = await owner.leaf({
          scope: 'suite-native-audit',
          command: process.execPath,
          register: true,
          args: [source, folder],
          sources: [source],
          policy: { offline: true },
          timeout: 60000,
        });
        assert.equal(audited.exit.code, 0);
        return fs.readFileSync(audited.stdoutPath, 'utf8');
      });
      owner.beforeRelease(name, () => verifyCaptures(moved, rows, null, artifacts));
      put(entry + '/accepted.json', { simulation, trace, artifacts, invocation: grant.invocation });
      if (!simulation) replayOutput = fs.readFileSync(entry + '/stdout.log');
      results.push({ name, position, ...evidence, trace, projects: Object.keys(artifacts.projects).length });
    }
  });
  if (!simulation) process.stdout.write(replayOutput);
  return results;
}
module.exports = { registered, standaloneReplay };
