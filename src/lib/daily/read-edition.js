'use strict';
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { file } = require('../fixture-trend-contract');
const { settings, profile, pinned } = require('./settings');
const readers = require('./readers');

function marker(c) {
  const last = require('./workflow').days(c.state).findLast(d => d.done || d.recovered);
  const name = last
    ? last.dir + (last.recovered ? '/published-recovery.json' : '/done.json')
    : c.state + '/initial-readers.json';
  const identity = file(name);
  const ref = pinned({ reference: name, sha256: identity.sha256 }).readers;
  const view = pinned(ref);
  return { name, identity, ref, id: view.id, generation: view.generation };
}

// Only buffer results here. A write, notification or launch must never be replayed.
async function readEdition(host, read) {
  const config = profile(host);
  const identity = file(config);
  const c = settings(host);
  const sameProfile = () => assert.deepEqual(file(config), identity, 'Reader profile changed');
  let start = marker(c);
  for (let attempt = 0; attempt < 2; attempt++) {
    sameProfile();
    let value, failure, complete = false;
    try {
      const selected = await readers.select(host, 'edition');
      assert.equal(selected.current.root + '/view.json', start.ref.reference);
      const release = { ...selected, ...selected.current, pending: false };
      value = await read(release);
      await selected.check();
      complete = true;
    } catch (error) {
      failure = error;
    }
    const end = marker(c);
    sameProfile();
    if (isDeepStrictEqual(start, end)) {
      if (!complete) throw failure;
      return value;
    }
    assert.deepEqual(file(start.name), start.identity, 'Previous reader marker changed');
    assert(end.name !== start.name && end.id > start.id && end.generation !== start.generation,
      'Reader selection did not advance');
    start = end;
  }
  throw Error('Reader selection changed twice. Run the command again.');
}

module.exports = { readEdition, marker };
