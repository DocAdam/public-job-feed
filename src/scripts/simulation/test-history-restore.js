'use strict';

// Standalone macOS test. The ordinary backup suite uses unsupervised workers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fixture, job, exported } = require('../test-job-history-lifecycle');
const { runHistory, inspect } = require('../../lib/job-history-runtime');
const { withLease } = require('../../lib/job-history-access');
const { fileHash } = require('../../lib/job-history-bounded-storage');
const { createBackup } = require('../../lib/daily-history-backup');
const { verifyBundle } = require('../../lib/history-backup-files');
const { leafProfile } = require('../../lib/cooperative-leaf');
const { withOperation } = require('../../lib/cooperative-operation');
const { withHistoryWorkers } = require('../../lib/cooperative-history-exec');

test('supervised backup verifies the restored report through a macOS temporary path alias',
  { skip: process.platform !== 'darwin' }, async (t) => {
    const repo = path.resolve(__dirname, '../../..');
    const alias = await fs.mkdtemp('/tmp/feed restore-');
    const project = await fs.realpath(alias);
    assert.notEqual(project, alias);
    const previous = process.env.TMPDIR;
    t.after(async () => {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      await fs.rm(project, { recursive: true, force: true });
    });
    for (const name of ['src', 'launchers', 'package.json', 'package-lock.json',
      ...require('../../lib/work-arrangement').referenceFiles]) {
      await fs.cp(path.join(repo, name), path.join(project, name), { recursive: true });
    }
    await fs.symlink(path.join(repo, 'node_modules'), path.join(project, 'node_modules'));
    const source = path.join(project, 'snapshots');
    const database = path.join(project, 'history/jobs-history.duckdb');
    await fixture(source, '20260101-1200', [job], [exported]);
    await runHistory('build', { root: source, database, format: 'v2' });
    const audit = (await inspect(database, source)).result;
    const digest = await fileHash(database);
    process.env.TMPDIR = alias;
    let evidence;
    const result = await withOperation(project, 'refresh', async owner => {
      evidence = owner.evidence;
      return withHistoryWorkers(owner, () => withLease(database, lease => createBackup({
        project, source, database, lease, audit, directory: path.join(project, 'archive'),
        checkDrive: async () => ({ FreeSpace: 1024 ** 4 }),
      })));
    }).catch(error => {
      if (error.cause?.stderr) t.diagnostic(error.cause.stderr);
      throw error;
    });
    const reports = (await fs.readdir(evidence)).filter(name => name.startsWith('history-restore-report-'));
    assert.equal(reports.length, 1);
    const { argv } = JSON.parse(await fs.readFile(path.join(evidence, reports[0], 'grant.json')));
    const lock = argv.at(-3) + '.history-lock';
    assert.ok(lock.startsWith(project + path.sep));
    assert.equal(argv[1], leafProfile({
      offline: true, literals: [lock], subpaths: [path.join(argv.at(-1), 'spill')],
    }));
    assert.equal(result.status, 'PASS');
    const bundle = await verifyBundle(result.folder);
    assert.equal(bundle.databaseHash, digest);
    assert.equal(await fileHash(database), digest);
    assert.equal(bundle.proof.fullRestore, true);
    assert.equal(bundle.proof.reportMatches, true);
    assert.deepEqual(bundle.proof.audit, audit);
    await assert.rejects(fs.stat(database + '.history-lock'), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(project, 'operation.lock')), { code: 'ENOENT' });
  });
