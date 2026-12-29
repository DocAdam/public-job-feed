'use strict';
// Plan and validate the same inputs as a worker start, without creating a session.
const assert = require('node:assert/strict');
const { names, plan, inputs, digest } = require('./contract');
function preflight() {
  const scenarios = {};
  let baseline;
  for (const scenario of Object.keys(names)) {
    const recipe = plan(scenario === 'archive' ? { scenario, package: '2026-12-14' } : { scenario });
    const pin = inputs(recipe);
    const shared = { code: pin.code, titles: pin.titles, registry: pin.registry, baseline: pin.baseline };
    baseline ??= shared;
    assert.deepEqual(shared, baseline, 'Inputs changed during preflight');
    assert.equal(recipe.scenario, scenario);
    assert(recipe.schedule.length && recipe.schedule.every((s, i, a) => !i || s.id >= a[i - 1].id));
    scenarios[scenario] = { days: recipe.days, stages: recipe.schedule.length, digest: digest(pin) };
  }
  return { scope: 'input verification only', authority: false, ...baseline, scenarios };
}
module.exports = { preflight };
