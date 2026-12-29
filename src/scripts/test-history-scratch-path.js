'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createBoundedPrototype } = require('../lib/job-history-bounded-storage');
const { owner } = require('../lib/job-history-prototype-owner');

test('history storage and preparation use the same directory through a temporary path alias', async () => {
  const previous = process.env.TMPDIR;
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'history-path-test-'));
  const alias = path.join(root, 'temporary alias');
  const physical = path.join(root, 'physical root');
  try {
    await fs.mkdir(physical);
    await fs.symlink(physical, alias, 'dir');
    for (const base of [physical, alias]) {
      process.env.TMPDIR = base;
      const seed = await createBoundedPrototype();
      try {
        await seed.close();
        const grant = { ownedDirectory: seed.directory, ownerToken: seed.ownerToken };
        const requested = await owner(grant);
        assert.equal(requested, seed.directory, 'storage must grant the exact path requested by preparation');
        assert.equal(path.dirname(requested), physical);
        await assert.rejects(owner({ ...grant, ownerToken: 'wrong-owner' }), /token mismatch/);
      } finally {
        await seed.dispose();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
