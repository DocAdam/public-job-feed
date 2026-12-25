'use strict';
// P3.1 diagnostic. Only compare a validated decision against an independent edition.
const { routes, fields } = require('../../lib/daily/policy');
const links = (r) => routes({ ...r, 'Additional Apply Links': r['Additional Apply Links'] || '' });
// Only call this after the normal audit validation. A historical field match alone
// does not establish continuity of the source evidence or prior approval.
function exception(rule, before, after, decision, validatedItem) {
  const reused = Boolean(
    validatedItem &&
    decision &&
    validatedItem.identity === rule.identity &&
    validatedItem.decision === decision &&
    validatedItem.action === 'REUSE' &&
    !validatedItem.material &&
    !validatedItem.requiresDecision &&
    !validatedItem.reasons.length,
  );
  const select = (rows) => rows.filter((r) => links(r).some((u) => rule.urls.includes(u)));
  const a = select(before),
    b = select(after);
  const match = (x) =>
    JSON.stringify(x.flatMap(links).sort()) === JSON.stringify([...rule.urls].sort()) &&
    x.every((r) => r.Title === rule.title);
  if (
    !match(a) ||
    !match(b) ||
    b.length !== 1 ||
    !a.every(
      (r) =>
        r.Company === b[0].Company &&
        rule.inputs.some((i) => JSON.stringify(i) === JSON.stringify(fields(r))),
    ) ||
    JSON.stringify(fields(b[0])) !== JSON.stringify(rule.output) ||
    (a.length === 1 && JSON.stringify(fields(a[0])) === JSON.stringify(rule.output))
  )
    return null;
  return {
    identity: rule.identity,
    routeCount: rule.urls.length,
    company: b[0].Company,
    input: a.map(fields),
    output: fields(b[0]),
    flag: reused ? 'REUSED_APPROVAL_SECOND_EDITION' : 'RETROSPECTIVE_RULE_MATCH',
    reviewedAt: rule.reviewedAt,
  };
}
module.exports = { exception };
