const { getPublicJobUrl } = require('./public-job-url-overrides');
const roleReview = require('../config/public-package-role-exclusions.json');
// Exact role decisions only. Do not match a whole company, title, or URL prefix.
const exclusions = [{
  URL: 'https://www.carvana.com/careers/apply?gh_jid=8144035',
  ReviewedAt: '2026-09-23',
  Reason: 'User review: loan-documentation review, not writing.',
}, ...roleReview.ExcludedListings.map(listing => ({
  ...listing,
  ReviewedAt: roleReview.ReviewedAt,
  SourcePackage: roleReview.SourcePackage,
}))];
// This iCIMS posting can change slugs. A numeric job ID alone is not unique.
const latticeDecision = {
  URL: 'https://careers-latticesemi.icims.com/jobs/3692/sw-technical-publications-intern/job',
  ReviewedAt: '2026-12-18',
  SourcePackage: '20261218-1029',
  Reason: 'Owner excluded Lattice Semiconductor iCIMS posting 3692 from current and future editions.',
};

function latticePosting(value) {
  if (typeof value !== 'string' || !value.includes('3692') || !URL.canParse(value)) return false;
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.port &&
    url.hostname === 'careers-latticesemi.icims.com' && /^\/jobs\/3692(?:\/|$)/.test(url.pathname);
}

function latticeSource(row, urls) {
  if (urls.some(latticePosting)) return true;
  // Never override an explicit destination based on a possibly stale board key.
  if (urls.some(Boolean)) return false;
  if (row.ATS !== 'icims' || row.CatalogSlug !== 'latticesemi' || row.CompanyKey !== 'latticesemi') return false;
  if (!row.RawJobId) return row.JobKey === 'icims:3692';
  return String(row.RawJobId) === '3692' && (!row.JobKey || row.JobKey === 'icims:3692');
}

function packageEligibility(rows) {
  const included = [], excluded = [];
  for (const row of rows) {
    const urls = [getPublicJobUrl(row), row.URL, row.ApplyURL, row.RawJobURL];
    const primary = [...urls, row['Apply Link']];
    const decision = latticeSource(row, primary) ? latticeDecision : exclusions.find(item => urls.includes(item.URL));
    const additional = row['Additional Apply Links'];
    if (decision === latticeDecision && additional && !additional.split(' | ').every(latticePosting)) {
      // Regroup from the unfiltered source so each surviving role retains its own evidence.
      throw new Error('Rebuild the mixed Lattice 3692 group from its original source rows.');
    }
    if (decision) {
      excluded.push({ Title: row.Title, Company: row.Company, ...decision });
      continue;
    }
    // The standard export groups links after eligibility. Preserve unrelated
    // routes if the input is already a grouped public row.
    if (typeof additional === 'string' && additional.includes('3692')) {
      const links = additional.split(' | ');
      const retained = links.filter(link => !latticePosting(link));
      if (retained.length !== links.length) {
        excluded.push({ Title: row.Title, Company: row.Company, ...latticeDecision });
        included.push({ ...row, 'Additional Apply Links': retained.join(' | ') });
        continue;
      }
    }
    included.push(row);
  }
  return { included, excluded };
}
module.exports = { packageEligibility };
