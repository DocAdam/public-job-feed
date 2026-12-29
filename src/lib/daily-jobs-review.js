const { jobKey } = require('./us-remote-daily-report');
const { categorizeTitle } = require('./title-category');
const { normalizeCompanyKey } = require('./company-key');

const sheetUrl = 'https://docs.google.com/spreadsheets/d/1rECWXCGhDKUiB3-LIwEEe1teaPWaGxgSK28AZADFF4g/edit?usp=sharing';
const text = value => String(value || '').replace(/\s+/g, ' ').trim();
const md = value => text(value).replace(/[\\`*_[\]<>|]/g, '\\$&');
const unique = rows => [...new Map(rows.map(row => [jobKey(row), row])).values()];
const company = row => normalizeCompanyKey(row.Company) || jobKey(row);
const companyCount = rows => new Set(rows.map(company)).size;
const { countries, regions, locationPlaces, createReportLocationLookup, isIncompleteLocation } = require("./work-arrangement");
const locate = (value) => locationPlaces({ Location: value });
function plainDescription(value) {
  return text(String(value || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'"));
}
const topics = [
  ['API documentation', /\b(?:API documentation|document(?:ing)? APIs?|API reference)\b/i],
  ['Docs as code', /\b(?:docs[ -]as[ -]code|documentation[ -]as[ -]code)\b/i],
  ['Knowledge bases', /\bknowledge bases?\b/i],
  ['Content design and UX writing', /\b(?:content design|UX writing|user experience writing)\b/i],
  ['Developer education', /\b(?:developer education|developer tutorials?|developer training)\b/i],
  ['Localization', /\b(?:localization|localisation|multilingual content)\b/i],
  ['Structured authoring', /\b(?:DITA|structured authoring|structured content)\b/i],
  ['Accessibility', /\b(?:WCAG|accessible content|content accessibility)\b/i],
];
// Counts use the same posting-text matcher as the existing topic views.
const contentTopics = [
  ['AI mentions', /\b(?:AI|artificial intelligence|generative AI|gen AI|genAI|large language models?|LLMs?|conversational AI|machine learning)\b/i],
  ['API mentions', /\b(?:APIs?|application programming interfaces?)\b/i],
  ['Docs-as-code mentions', topics.find(([label]) => label === 'Docs as code')[1]],
];
function matchTopics(rows, definitions = topics) {
  return definitions.map(([label, regex]) => ({ label, regex, rows: rows.filter(row => regex.test(row.description)) }));
}
function enrich(rows, details) {
  const lookup = createReportLocationLookup(details);
  return unique(rows).map((row, index) => {
    const { sources, primary, complete } = lookup(row);
    const locations = isIncompleteLocation(row.Location) && complete
      ? [...new Set(sources.map(r => text(r.Location)).filter(Boolean))].join(' | ') : row.Location;
    const places = complete && sources.every(source => source.Location || source.LocationMetadata)
      ? [...new Map(sources.flatMap(locationPlaces).map(place => [place.code || place.name, place])).values()]
      : locationPlaces({ ...row, Location: locations });
    return { ...row, id: `job-${index + 1}`, category: categorizeTitle(row.Title), sources,
      places, fullLocation: locations,
      description: plainDescription(primary?.Description),
    };
  });
}
function group(rows, getKeys) {
  const result = new Map();
  for (const row of rows) for (const key of new Set(getKeys(row))) {
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(row);
  }
  return [...result].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}
function variedExamples(rows, limit = 5) {
  const selected = [], seenCountries = new Set(), seenCompanies = new Set();
  for (const row of rows) {
    const codes = row.places.filter(p => p.code).map(p => p.code);
    if (codes.some(code => !seenCountries.has(code)) && !seenCompanies.has(company(row))) {
      selected.push(row); codes.forEach(code => seenCountries.add(code)); seenCompanies.add(company(row));
      if (selected.length === limit) return selected;
    }
  }
  for (const row of rows) {
    if (!seenCompanies.has(company(row))) { selected.push(row); seenCompanies.add(company(row)); }
    if (selected.length === limit) break;
  }
  return selected;
}
const refs = rows => rows.map(r => `- [${md(r.Title)} - ${md(r.Company)}](#${r.id}) · ${md(r.fullLocation)} · ${md(r['Work Arrangement'] || 'Unknown')}`).join('\n');
function buildDailyReview({ generatedAt, currentSnapshot, previousSnapshot, currentRows, previousRows, baselineRows, baselineSnapshot, details = [] }) {
  const rows = enrich(currentRows, details);
  const previous = unique(previousRows), baseline = unique(baselineRows);
  const previousKeys = new Set(previous.map(jobKey)), baselineKeys = new Set(baseline.map(jobKey));
  const currentKeys = new Set(rows.map(jobKey));
  const added = rows.filter(r => !previousKeys.has(jobKey(r)));
  const removed = previous.filter(r => !currentKeys.has(jobKey(r)));
  const categoryGroups = group(rows, r => [r.category]);
  const regionGroups = group(rows, r => r.places.map(p => p.region));
  const candidates = categoryGroups.filter(([name, jobs]) => !['Adjacent Roles', 'Unknown'].includes(name) && companyCount(jobs) >= 3);
  const countryCount = jobs => new Set(jobs.flatMap(r => r.places.filter(p => p.code).map(p => p.code))).size;
  const topicGroups = topics.map(([label, regex]) => ({ label, regex, jobs: rows.filter(r => regex.test(r.description)) })).filter(t => companyCount(t.jobs) >= 3);
  const out = ['# Daily Jobs Review', '', `Generated: ${generatedAt}`, '',
    `Current package: \`${currentSnapshot}\` · Previous package: \`${previousSnapshot}\``,
    `Weekly comparison baseline: \`${baselineSnapshot}\` (actual saved package; not a claim of first posting date).`, '',
    `[Open Good Documentation Jobs: full active list and other views](${sheetUrl})`, '',
    'Derived review material for choosing Substack subjects. Uses the saved daily package and its existing link checks; this command does not fetch jobs or recheck links.', '',
    '## Contents', '',
    '- [Possible post subjects](#post-subjects)', '- [Similar roles across countries](#similar-roles)',
    '- [Regional view](#regional-view)', '- [Common topics in posting text](#common-topics)',
    '- [Changes this week](#weekly-changes)', '- [All supporting jobs](#supporting-jobs)',
    '- [Remote comparison](#remote-comparison)', '',
    '## At a glance', '',
    `${rows.length} unique current application URLs · ${companyCount(rows)} normalized company labels · ${added.length} added since previous package · ${removed.length} removed from this output.`, '',
    ...group(rows, r => [r['Work Arrangement'] || 'Unknown']).map(([name, jobs]) => `- ${name}: ${jobs.length}`), '',
    'Counts describe this feed, not the whole job market. Company counts use normalized source labels; an intermediary is not proof of a distinct end employer. Multi-country jobs can occur in several groups. Overall counts count each primary application URL once.', '',
    'Country groups are browsing aids, not eligibility claims. City/state mappings are marked as derived. Source restrictions remain in each entry. Unknown or incomplete locations stay in review. Title groups suggest similar roles, not identical duties.', '',
    '<a id="post-subjects"></a>', '## Possible post subjects', '',
  ];
  for (const [name, jobs] of candidates.slice(0,6)) {
    const categoryIndex = categoryGroups.findIndex(([label]) => label === name);
    out.push(`### ${name}: roles to compare`, '',
      `**Pattern:** ${jobs.length} jobs across ${companyCount(jobs)} company labels and ${countryCount(jobs)} resolved countries.`, '',
      `**Possible post:** Compare ${name.toLowerCase()} openings by location and work arrangement.`, '',
      `**Evidence:** [Browse this role group](#role-${categoryIndex + 1}).`, '', refs(variedExamples(jobs)), '');
  }
  for (const [region, jobs] of regionGroups.filter(([name]) => Object.hasOwn(regions, name)).slice(0,4)) {
    const index = regionGroups.findIndex(([name]) => name === region);
    out.push(`### ${region}: compare work arrangements`, '',
      `**Pattern:** ${jobs.length} jobs across ${companyCount(jobs)} company labels. ${group(jobs, r => [r['Work Arrangement'] || 'Unknown']).map(([name, matches]) => `${name}: ${matches.length}`).join('; ')}.`, '',
      `**Possible post:** A selection of writing and related jobs in ${region}, grouped by country and work arrangement.`, '',
      `[Browse supporting jobs](#region-${index + 1}).`, '');
  }
  for (const t of topicGroups.slice(0,3)) out.push(`- **Posting-text subject:** ${t.label} appears in ${t.jobs.length} jobs across ${companyCount(t.jobs)} company labels. [See excerpts](#common-topics).`);
  if (!candidates.length) out.push('No role group meets the three-company threshold.');
  out.push('', '<a id="similar-roles"></a>', '## Similar roles across countries', '', 'Groups use the existing automated title categories, which can include false matches. Original titles and seniority remain visible. Counts include unresolved locations.', '');
  categoryGroups.forEach(([name, jobs], index) => {
    out.push(`<a id="role-${index + 1}"></a>`, `### ${name}`, '', `${jobs.length} jobs · ${companyCount(jobs)} company labels · ${countryCount(jobs)} resolved countries.`, '');
    const repeated = group(jobs, r => [text(r.Title).toLowerCase()]).filter(([, matches]) => companyCount(matches) >= 2);
    if (repeated.length) out.push('Repeated titles across company labels:', '', ...repeated.slice(0,8).map(([title, matches]) => `- ${md(title)}: ${matches.length} jobs, ${companyCount(matches)} company labels.`), '');
    for (const [place, matches] of group(jobs, r => r.places.map(p => p.name))) out.push(`#### ${place}`, '', refs(matches), '');
  });
  out.push('<a id="regional-view"></a>', '## Regional view', '', 'Within each region: country, then work arrangement. Jobs in several countries are repeated for browsing.', '');
  for (const [region, jobs] of regionGroups) {
    out.push(`<a id="region-${regionGroups.findIndex(([name]) => name === region) + 1}"></a>`, `### ${region}`, '', `${jobs.length} jobs · ${companyCount(jobs)} company labels. Main title groups: ${group(jobs, r => [r.category]).slice(0,3).map(([name, matches]) => `${name} (${matches.length})`).join('; ')}.`, '');
    for (const [country, matches] of group(jobs, r => r.places.filter(p => p.region === region).map(p => p.name))) {
      out.push(`#### ${country}`, '');
      for (const [arrangement, subset] of group(matches, r => [r['Work Arrangement'] || 'Unknown'])) out.push(`##### ${arrangement} (${subset.length})`, '', refs(subset), '');
    }
  }
  out.push('<a id="common-topics"></a>', '## Common topics in posting text', '',
    `Posting text matched to ${rows.filter(r => r.description).length} of ${rows.length} current jobs by primary application URL in the same saved package.`, '',
    'These are phrase matches in posting text, not confirmed requirements or a claim of growing demand. Each group needs at least three normalized company labels. Excerpts are short, HTML-stripped source text; context can include company background. Read the linked entry before making a stronger claim.', '');
  for (const {label, regex, jobs} of topicGroups) {
    out.push(`### ${label}`, '', `${jobs.length} jobs · ${companyCount(jobs)} company labels.`, '');
    for (const row of jobs) {
      const match = regex.exec(row.description), start = Math.max(0, match.index - 65);
      const excerpt = row.description.slice(start, match.index + match[0].length + 100);
      out.push(`- [${md(row.Title)} - ${md(row.Company)}](#${row.id}) · ${md(row.fullLocation)}`, `  > …${md(excerpt)}…`, '');
    }
  }
  if (!topicGroups.length) out.push('No supported topic meets the three-company threshold.', '');
  out.push('<a id="weekly-changes"></a>', '## Changes this week', '',
    `Comparison: ${baselineSnapshot} to ${currentSnapshot}. Counts compare membership in these two packages. They do not measure hiring, closure, or first publication.`, '',
    '| Title group | Baseline | Current | Net change |', '| --- | ---: | ---: | ---: |');
  const categories = new Set([...categoryGroups.map(([name]) => name), ...baseline.map(r => categorizeTitle(r.Title))]);
  for (const name of categories) {
    const before = baseline.filter(r => categorizeTitle(r.Title) === name).length, now = rows.filter(r => r.category === name).length;
    out.push(`| ${name} | ${before} | ${now} | ${now - before >= 0 ? '+' : ''}${now - before} |`);
  }
  out.push('', '### In the current package, absent from the weekly baseline', '', refs(rows.filter(r => !baselineKeys.has(jobKey(r)))) || 'None.', '',
    '### Added since the previous package', '', refs(added) || 'None.', '',
    '### Continuing jobs to consider', '', 'One example per title group, in existing sheet order. These are not ranked recommendations.', '',
    refs(categoryGroups.map(([, jobs]) => jobs.find(r => baselineKeys.has(jobKey(r)))).filter(Boolean)), '',
    '<a id="supporting-jobs"></a>', '## All supporting jobs', '', 'Full current candidate list in sheet order. Metadata comes from the saved package.', '');
  for (const row of rows) {
    out.push(`<a id="${row.id}"></a>`, `### ${md(row.Title)} - ${md(row.Company)}`, '',
      `- **Location:** ${md(row.fullLocation) || 'Not stated'}`,
      `- **Work arrangement:** ${md(row['Work Arrangement']) || 'Unknown'} · **Title group:** ${row.category}`,
      `- **Salary:** ${md(row.Salary) || 'Not published in package'}`,
      `- **Posted:** ${md(row['Posted Date']) || 'Not published in package'} · **Last seen in feed:** ${md(row['Last Checked']) || 'Not recorded'}`,
      `- **List status:** ${previousKeys.has(jobKey(row)) ? 'Continuing since previous package' : 'Added since previous package'}`,
      `- [Apply](${text(row['Apply Link'])})`);
    if (row['Additional Apply Links']) out.push(`- **Other location links:** ${md(row['Additional Apply Links'])}`);
    if (row.places.some(p => p.inferred)) out.push('- **Derived location:** Country mapped from city/state text. Source location above remains authoritative.');
    if (row.places.some(p => p.region === 'Needs location review')) out.push('- **Location review:** Country grouping is unresolved or incomplete.');
    out.push('');
  }
  out.push(`[Open Good Documentation Jobs: full active list and other views](${sheetUrl})`, '');
  return out.join('\n');
}
module.exports = { buildDailyReview, locate, enrich, plainDescription, group, variedExamples, topics, contentTopics, matchTopics, company, companyCount, sheetUrl, countries, regions };
