const assert = require('assert/strict');
const { submissionStatus } = require('./review-package-evidence');
const role = { URL: 'https://example.com/job' };
const submissions = { Submissions: [{ Id: 'one', URL: role.URL }] };
const health = { GeneratedAt: '2026-09-24T11:00:00Z', Entries: [{ Id: 'one', Status: 'APPROVED', Included: true, HTTPStatus: 200, VerifiedURL: role.URL }] };
assert.equal(submissionStatus(role, [], null, submissions, health.GeneratedAt).SourceStatus, 'NOT_CHECKED');
assert.equal(submissionStatus(role, [], health, submissions, health.GeneratedAt).PackageStatus, 'NOT_INCLUDED');
assert.equal(submissionStatus(role, [{ 'Apply Link': role.URL }], health, submissions, health.GeneratedAt).PackageStatus, 'INCLUDED');
assert.equal(submissionStatus(role, [], health, submissions, 'new').SourceStatus, 'PREVIOUS_CHECK');
assert.equal(submissionStatus(role, [], { ...health, Entries: [{ Id: 'one', Status: 'APPROVED', Included: false }] }, submissions, health.GeneratedAt).SourceStatus, 'FAILED');
assert.equal(submissionStatus(role, [], { ...health, Entries: [{ ...health.Entries[0], UsedLastVerifiedRecord: true }] }, submissions, health.GeneratedAt).SourceStatus, 'CACHED_FALLBACK');
assert.equal(submissionStatus(role, [], { ...health, GeneratedAt: undefined }, submissions, undefined).SourceStatus, 'PREVIOUS_CHECK');
const { applyUserReview } = require('./review-package-evidence');
const row = { ApplyLink: role.URL, JobOpenStatus: 'UNVERIFIED' };
const old = { ApplyLink: role.URL, PackageRun: 'old', ReviewedAt: '2026-09-23', Status: 'USER_CONFIRMED_OPEN', Note: 'Opened' };
assert.equal(applyUserReview(row, [old], 'new').UserReviewStatus, 'PREVIOUS_REVIEW');
assert.equal(applyUserReview(row, [old], 'new').JobOpenStatus, 'UNVERIFIED');
assert.equal(applyUserReview(row, [old, { ...old, PackageRun: 'new', ReviewedAt: '2026-09-24' }], 'new').JobOpenStatus, 'USER_CONFIRMED_OPEN');
assert.equal(applyUserReview(row, [{ ...old, ApplyLink: 'other' }], 'new').UserReviewStatus, 'NOT_REVIEWED');
assert.equal(applyUserReview(row, [{ ...old, Status: 'USER_REPORTED_OUTAGE' }], 'new').JobOpenStatus, 'UNVERIFIED');
assert.equal(applyUserReview(row, [{ ...old, FlagForWritingReview: true }], 'new').FlagForWritingReview, true);

const { packageEligibility } = require('../lib/public-package-eligibility');
const carvana = { Title: 'Loan Document Specialist', Company: 'Carvana', URL: 'https://www.carvana.com/careers/apply?gh_jid=8144035' };
const other = { ...carvana, URL: carvana.URL.replace('8144035', '999') };
const selection = packageEligibility([carvana, { ...carvana }, other]);
assert.equal(selection.excluded.length, 2);
assert.deepEqual(selection.included, [other]);
assert.match(selection.excluded[0].Reason, /not writing/);
assert.equal(carvana.Title, 'Loan Document Specialist');

const roleReview = require('../config/public-package-role-exclusions.json');
const approvedRoles = [
  { Title: 'Web Developer, Technical SEO', Company: 'Keepersecurity', URL: 'https://job-boards.greenhouse.io/keepersecurity/jobs/4444326009' },
  { Title: 'Senior Manager, Technical Program Management', Company: 'Airbnb', URL: 'https://careers.airbnb.com/positions/8231975?gh_jid=8231975' },
  { Title: 'Senior Information Security Architect', Company: 'Verisign', URL: 'https://job-boards.greenhouse.io/verisign/jobs/8011544003' },
  { Title: 'Information Security Architect', Company: 'Sumup', URL: 'https://sumup.com/careers/positions/8644927002?gh_jid=8644927002' },
  { Title: 'Technical Program Manager, Developer Velocity', Company: 'Openai', URL: 'https://jobs.ashbyhq.com/openai/ad958934-fd89-4033-8b13-1a4871d8073c' },
  { Title: 'Technical Program Manager, API Platform', Company: 'Anthropic', URL: 'https://job-boards.greenhouse.io/anthropic/jobs/5256303008' },
];
const validSpecialists = [
  { Title: 'Documentation Specialist', Company: 'Amtechsoftware', URL: 'https://job-boards.greenhouse.io/amtechsoftware/jobs/4406360009' },
  { Title: 'Documentation Specialist', Company: 'Parloa', URL: 'https://job-boards.eu.greenhouse.io/parloa/jobs/4767450101' },
];
const reviewedRoles = roleReview.ExcludedListings.map(({ Title, Company, URL }) => ({
  Title, Company, URL, WriterFitScore: 85, TitleReviewBucket: 'STRONG_MATCH',
}));
assert.equal(reviewedRoles.length, 50, 'Include every reviewed posting, including the two grouped links.');
assert.equal(new Set(reviewedRoles.map(item => item.URL)).size, 50);
const differentPosting = { ...reviewedRoles[0], URL: `${reviewedRoles[0].URL}-different-posting` };
const retainedRoles = [...approvedRoles, ...validSpecialists, differentPosting];
const reviewedInputs = [carvana, ...reviewedRoles, ...retainedRoles];
const originalReviewedInputs = JSON.stringify(reviewedInputs);
const reviewedSelection = packageEligibility(reviewedInputs);
assert.deepEqual(reviewedSelection.included, retainedRoles, 'Keep the six approved roles, valid specialists, and unreviewed posting URLs.');
assert.equal(reviewedSelection.excluded.length, 51);
assert.equal(JSON.stringify(reviewedInputs), originalReviewedInputs, 'Preserve source records and scores.');
for (const item of reviewedSelection.excluded.slice(1)) {
  assert.equal(item.ReviewedAt, '2026-10-12');
  assert.equal(item.SourcePackage, '20261012-0604');
  assert.match(item.Reason, /User review: outside search scope/);
}
for (const field of ['URL', 'ApplyURL', 'RawJobURL']) {
  assert.equal(packageEligibility([{ Title: 'Changed title', [field]: reviewedRoles[0].URL }]).excluded.length, 1,
    `Retain the exact-role decision through the ${field} field and a title change.`);
}
const latticeUrl = 'https://careers-latticesemi.icims.com/jobs/3692/sw-technical-publications-intern/job';
const lattice = { URL: latticeUrl, Title: 'SW Technical Publications Intern', Company: 'Latticesemi' };
const latticeKey = { ATS: 'icims', CatalogSlug: 'latticesemi', CompanyKey: 'latticesemi', RawJobId: '3692', JobKey: 'icims:3692' };
const newSlug = latticeUrl.replace('sw-technical-publications-intern', 'updated') + '?hub=10#apply';
const changedHost = latticeUrl.replace('latticesemi', 'unrelated');
const otherLattice = { ...lattice, URL: latticeUrl.replace('3692', '36920') };
const retained = [otherLattice, { ...latticeKey, URL: changedHost }, { ...latticeKey, ATS: 'greenhouse' },
  { ...latticeKey, CatalogSlug: 'unrelated' }, { ...latticeKey, CompanyKey: 'unrelated' },
  { ...latticeKey, RawJobId: '36920' }, { ...latticeKey, JobKey: 'icims:36920' }, { JobKey: 'icims:3692' },
  { ...lattice, URL: latticeUrl.replace('.com/', '.com.example.org/') }, { URL: latticeUrl.replace('3692/', '3692-extra/') },
  { URL: 'https://example.org/?next=' + latticeUrl }, { URL: 'invalid-3692' }];
const denied = [lattice, latticeKey, { ...latticeKey, RawJobId: '' }, ...['URL', 'ApplyURL', 'RawJobURL', 'Apply Link'].map(field => ({
  Title: 'Changed title', [field]: newSlug,
}))];
const grouped = { 'Apply Link': changedHost, 'Additional Apply Links': newSlug + ' | ' + otherLattice.URL };
assert.throws(() => packageEligibility([{ 'Apply Link': newSlug, 'Additional Apply Links': changedHost }]),
  /Rebuild the mixed Lattice 3692 group/);
assert.equal(packageEligibility([{ 'Apply Link': latticeUrl, 'Additional Apply Links': newSlug }]).included.length, 0);
const sources = [...denied, ...retained, grouped];
const untouched = JSON.stringify(sources);
const result = packageEligibility(sources);
assert.equal(JSON.stringify(sources), untouched);
assert.deepEqual(result.included, [...retained, { ...grouped, 'Additional Apply Links': otherLattice.URL }]);
assert.equal(result.excluded.length, denied.length + 1);
for (const decision of result.excluded) {
  assert.equal(decision.URL, latticeUrl);
  assert.equal(decision.ReviewedAt, '2026-12-18');
  assert.equal(decision.SourcePackage, '20261218-1029');
}

async function packageFixture() {
  const fs = require('fs/promises'), os = require('os'), path = require('path');
  const { buildSimpleTopFiles } = require('./build-gsheet-package');
  const { parseCsvRecords } = require('../lib/csv');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eligibility-test-'));
  try {
    const manifest = await buildSimpleTopFiles(dir, '2026-12-19T12:00:00Z', { exists: true, rows: [carvana, carvana, lattice, other] }, {
      simpleFileName: 'jobs.csv', formulaFileName: 'formulas.csv', includeStartHere: true, coveragePercent: 100,
    });
    for (const name of ['jobs.csv', 'formulas.csv']) {
      const text = await fs.readFile(path.join(dir, name), 'utf8');
      assert.doesNotMatch(text, /8144035|latticesemi/);
      assert.match(text, /999/);
      assert.equal(parseCsvRecords(text).rows.length, 1);
    }
    assert.ok(manifest.find(row => row.FileName === 'public-package-exclusions.csv').Exists);
    const firstAudit = parseCsvRecords(await fs.readFile(path.join(dir, 'public-package-exclusions.csv'), 'utf8')).rows;
    assert.equal(firstAudit.length, 3);
    assert.equal(firstAudit[2].URL, latticeUrl);

    await buildSimpleTopFiles(dir, '2026-10-12T11:04:00Z', { exists: true, rows: reviewedInputs }, {
      simpleFileName: 'jobs.csv', formulaFileName: 'formulas.csv', includeStartHere: true, coveragePercent: 100,
    });
    for (const name of ['jobs.csv', 'formulas.csv']) {
      const output = parseCsvRecords(await fs.readFile(path.join(dir, name), 'utf8')).rows;
      const field = name === 'jobs.csv' ? 'Apply Link' : 'Apply';
      const expected = retainedRoles.map(item => name === 'jobs.csv' ? item.URL : `=HYPERLINK("${item.URL}","Apply")`);
      assert.deepEqual(new Set(output.map(item => item[field])), new Set(expected));
      assert.equal(output.length, retainedRoles.length);
    }
    const audit = parseCsvRecords(await fs.readFile(path.join(dir, 'public-package-exclusions.csv'), 'utf8')).rows;
    assert.equal(audit.length, 51);
    assert.deepEqual(new Set(audit.map(item => item.URL)), new Set([carvana.URL, ...reviewedRoles.map(item => item.URL)]));
    assert.ok(audit.some(item => item.URL.endsWith('Documentation-Specialist_JR125540')));
    assert.ok(audit.some(item => item.URL.endsWith('Ocean-Freight-Export--Documentation-Specialist_JR118874')));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
packageFixture().then(() => console.log('Package exclusion fixture passed.')).catch(error => { console.error(error); process.exitCode = 1; });
const { reviewQueue } = require('./review-package-evidence');
const now = Date.parse('2026-09-25T12:00:00Z');
const dated = days => ({ Title: 'Writer', 'Apply Link': role.URL, 'Last Checked': new Date(now - days * 86400000).toISOString() });
const good = [{ 'Apply Link': role.URL, UrlCheckOk: 'Yes', UrlCheckStatus: 'Good' }];
assert.equal(reviewQueue([dated(7)], good, now).length, 0);
assert.equal(reviewQueue([dated(8)], good, now)[0].BoardAgeBand, 'OVER_7_DAYS');
assert.equal(reviewQueue([dated(15)], [], now).length, 1);
assert.equal(reviewQueue([dated(15)], [], now)[0].BoardAgeBand, 'OVER_14_DAYS');
assert.equal(reviewQueue([{ ...dated(0), 'Last Checked': '' }], good, now)[0].BoardAgeBand, 'UNKNOWN');

const { buildDashboard, buildMarkdown } = require('./build-status-dashboard');
const display = buildMarkdown(buildDashboard({ sourceReports: [{ Source: 'inventorySummary', GeneratedAt: '2026-08-24T12:00:00Z', Status: 'STALE' }], atsAnomaly: { Status: 'OK', AbsoluteStatus: 'HIGH', AlertCount: 0, ByATS: [] } }));
assert.match(display, /inventorySummary: 2026-08-24T12:00:00Z \(STALE\)/);
assert.match(display, /cleanupSummary: Unknown date/);
assert.match(display, /Absolute recent failure status: HIGH/);
assert.match(display, /No baseline alert does not mean low failures/);

assert.equal(reviewQueue([dated(14)], good, now)[0].BoardAgeBand, 'OVER_7_DAYS');
const newer = { ...old, ReviewedAt: '2026-09-24', Note: 'Latest observation' };
assert.equal(applyUserReview(row, [old, newer], 'new').UserReviewNote, newer.Note);
console.log('Review improvement fixtures passed.');
