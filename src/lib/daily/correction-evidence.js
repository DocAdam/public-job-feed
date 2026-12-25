'use strict';
const assert = require('node:assert/strict');
const { htmlToText, decodeHtmlEntities } = require('../html-entities');
const { sha } = require('../fixture-trend-contract');
const { reviewedWorkEvidence } = require('../work-arrangement');
const { jobPostings, checkJobUrl } = require('../job-url-health');
const { getWorkdayFetchUrl, getWorkdayBoardUrl } = require('../ats/workday');
const { urlOutcome } = require('../url-check-outcomes');
const { identity } = require('./policy');
const windowMs = 3600000; // Existing package stage budget, not a policy renewal.
const norm = (value) =>
  htmlToText(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s*([,:])\s*/g, '$1');
const digest = (value) => sha(JSON.stringify(value));
function project(row, page, rendered = '', now = Date.now(), observationOnly = false) {
  const jobs = jobPostings(page);
  assert.equal(jobs.length, 1, 'One structured posting required');
  const j = jobs[0],
    employer = norm(j.hiringOrganization?.name),
    title = norm(j.title);
  assert(employer && title && title === norm(row.Title) && identity(row), 'Posting identity changed');
  if (j.validThrough) assert(Date.parse(j.validThrough) > now, 'Expired posting');
  const selector = j.identifier?.value ?? j.identifier;
  const route = new URL(row.URL);
  if (row.ATS === 'icims') {
    const headings = [...page.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
    assert(headings.length === 1 && norm(headings[0][1]) === title, 'Conflicting title');
    const docTitle = norm(page.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
    assert(docTitle.includes(title), 'Conflicting page title');
    const selectors = [
      ...htmlToText(page.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')).matchAll(
        /\b(?:Job ID|ID|Posting Number)\s+(\d{4}-(\d+))\b/gi,
      ),
    ];
    assert(selectors.length === 1 && selectors[0][2] === row.RawJobId, 'Conflicting job number');
    if (selector != null) assert([row.RawJobId, selectors[0][1]].includes(String(selector)));
    // The iCIMS canonical link can omit a display hub. Never change the application link.
    const canonical = new URL(route);
    canonical.searchParams.delete('hub');
    assert(j.url === row.URL || j.url === canonical.href, 'Changed canonical route');
    assert(!rendered);
    return {
      employer,
      title,
      jobNumber: selectors[0][1],
      canonical: j.url,
      work: reviewedWorkEvidence(j, page, '', { observationOnly }),
    };
  }
  if (observationOnly && row.ATS === 'greenhouse') {
    assert(j.url === row.URL && String(selector) === row.RawJobId);
    const headings = [...page.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
    assert(headings.length <= 1 && (!headings.length || norm(headings[0][1]) === title));
    return {
      employer,
      title,
      jobNumber: row.RawJobId,
      canonical: j.url,
      work: reviewedWorkEvidence(j, page, '', { observationOnly }),
    };
  }
  assert(row.ATS === 'workday' && String(selector) === row.RawJobId);
  const og = decodeHtmlEntities(
    page.match(/<meta\s+property=["']og:url["']\s+content=["']([^"']+)["']/i)?.[1],
  );
  assert((j.url || og) === row.URL && (!og || og === row.URL), 'Changed application route');
  assert(
    norm(rendered).includes(title) && norm(rendered).includes('job requisition id ' + row.RawJobId + ' '),
    'Unbound workplace evidence',
  );
  return {
    employer,
    title,
    jobNumber: row.RawJobId,
    canonical: row.URL,
    work: reviewedWorkEvidence(j, page, rendered),
  };
}
const transient = (c) =>
  ![403, 429].includes(+c?.httpStatus) &&
  !['Rate Limited', 'Policy Rejected'].includes(c?.status) &&
  (['Timeout', 'DNS Failure', 'Fetch Error'].includes(c?.status) || [502, 503, 504].includes(+c?.httpStatus));
const good = (result) =>
  result.exact && urlOutcome(result.check) === 'passed' && result.check.httpStatus === 200;
function iframe(row, html) {
  const u = new URL(row.URL);
  u.searchParams.set('in_iframe', '1');
  const matches = [...html.matchAll(/<iframe\b[^>]*\bsrc=["']([^"']+)["']/gi)]
    .map((m) => decodeHtmlEntities(m[1]))
    .filter((v) => v === u.href);
  return matches.length === 1 ? u.href : null;
}
function workdayDetail(row) {
  const base = getWorkdayBoardUrl(row.CatalogSlug);
  assert(row.URL.startsWith(base + '/job/'));
  return getWorkdayFetchUrl(row.CatalogSlug).replace(/\/jobs$/, '') + row.URL.slice(base.length);
}
// These two boards return a mixed-case site name in the detail response.
// Preserve the original application URL and compare the entire job path literally.
const workdaySiteNames = new Map([
  ['canadiansolar|wd5|canadiansolar', 'CanadianSolar'],
  ['canadiansolar|wd5|estorage', 'eStorage'],
]);
function matchesWorkdayDetail(row, job) {
  if (job.externalUrl === row.URL) return true;
  const site = workdaySiteNames.get(row.CatalogSlug);
  if (!site || job.jobPostingSiteId !== site) return false;
  const board = getWorkdayBoardUrl(row.CatalogSlug);
  const suffix = row.URL.slice(board.length);
  if (!suffix.startsWith('/job/') || /[?#]/.test(suffix)) return false;
  if (job.jobPostingId !== suffix.slice(suffix.lastIndexOf('/') + 1)) return false;
  return job.externalUrl === new URL(board).origin + '/' + site + suffix;
}
function workdayText(row, body) {
  const job = JSON.parse(body).jobPostingInfo;
  assert(
    job &&
      matchesWorkdayDetail(row, job) &&
      String(job.jobReqId) === row.RawJobId &&
      norm(job.title) === norm(row.Title) &&
      job.remoteType &&
      job.location,
  );
  return [
    job.title,
    'remote type',
    job.remoteType,
    'locations',
    job.location,
    'time type',
    job.timeType || '',
    'job requisition id',
    job.jobReqId,
    'end',
  ].join(' ');
}
// Capture once, share with the alternate observer, and never persist raw HTTP bodies.
function collection(
  registry,
  request = checkJobUrl,
  clock = Date.now,
  pause = (ms) => new Promise((r) => setTimeout(r, ms)),
) {
  const wanted = new Map(registry.records.flatMap((r) => r.routes.map((s) => [s.URL, s])));
  const watch = new Map(registry.reviewOnly.flatMap((r) => r.urls.map((u) => [u, r])));
  const tracked = (url) => wanted.has(url) || watch.has(url);
  const started = clock();
  const cache = new Map(),
    metrics = { additionalRequests: 0, retries: 0, additionalWaitMs: 0 };
  async function get(url, options = {}, extra = false) {
    if (cache.has(url)) return cache.get(url);
    const task = (async () => {
      let page = '',
        exact = false;
      const run = async () => {
        page = '';
        exact = false;
        const start = clock();
        if (extra) metrics.additionalRequests++;
        const check = await request(url, {
          ...options,
          captureEvidence: (s, same) => {
            page = s;
            exact = same === true;
          },
        });
        if (extra) metrics.additionalWaitMs += clock() - start;
        return check;
      };
      let check = await run();
      if (
        transient(check) &&
        (tracked(url) || extra) &&
        metrics.retries < 2 &&
        clock() - started < windowMs - 30000
      ) {
        metrics.retries++;
        extra = true;
        await pause(250);
        metrics.additionalWaitMs += 250;
        check = await run();
      }
      return { check, page, exact };
    })();
    cache.set(url, task);
    return task;
  }
  async function primary(url, opts) {
    if (!tracked(url)) return request(url, opts);
    return (await get(url, opts)).check;
  }
  async function observe(row, first) {
    const url = row.URL;
    let checkedAt = first.check.checkedAt;
    if (!good(first))
      return {
        error:
          urlOutcome(first.check) === 'confirmedInvalid'
            ? 'closed'
            : urlOutcome(first.check) === 'passed'
              ? 'contradictory'
              : 'inconclusive',
        checkedAt,
      };
    let body = first.page,
      rendered = '';
    if (row.ATS === 'icims' && !jobPostings(body).length) {
      const target = iframe(row, body);
      if (!target) return { error: 'missing', checkedAt };
      const detail = await get(target, {}, true);
      if (!good(detail)) return { error: 'inconclusive', checkedAt };
      body = detail.page;
    }
    if (row.ATS === 'workday') {
      const jobs = jobPostings(body);
      if (
        jobs.length !== 1 ||
        String(jobs[0].identifier?.value) !== row.RawJobId ||
        norm(jobs[0].title) !== norm(row.Title)
      )
        return { error: 'contradictory', checkedAt };
      rendered = htmlToText(body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''));
      if (!rendered.toLowerCase().includes('remote type')) {
        const target = workdayDetail(row),
          detail = await get(target, {}, true);
        if (!good(detail)) return { error: 'inconclusive', checkedAt };
        rendered = workdayText(row, detail.page);
      }
    }
    const postings = jobPostings(body);
    if (!postings.length) return { error: 'missing', checkedAt };
    const validThrough = postings[0].validThrough;
    if (validThrough && !(Date.parse(validThrough) > clock())) return { error: 'expired-posting', checkedAt };
    let facts;
    try {
      facts = project(row, body, rendered, clock());
    } catch (error) {
      return { error: /missing|no explicit/i.test(error.message) ? 'missing' : 'contradictory', checkedAt };
    }
    return {
      checkedAt,
      ...(validThrough ? { validThrough } : {}),
      route: sha(url),
      facts: digest(facts),
      sample: sha(body),
      ...(rendered ? { detail: sha(rendered) } : {}),
    };
  }
  async function finish(rows) {
    const start = performance.now(),
      waitBefore = metrics.additionalWaitMs,
      observations = new Map();
    const present = new Set(rows.flatMap((r) => require('./policy').routes(r)));
    for (const [url, row] of wanted) {
      if (!present.has(url)) continue;
      try {
        const first = await get(url, {}, true);
        observations.set(url, await observe(row, first));
      } catch {
        observations.set(url, { error: 'insufficient-or-conflicting' });
      }
    }
    // A grouped primary is never evidence for a different posting.
    for (const [url, r] of watch) {
      if (!present.has(url)) continue;
      try {
        const first = await get(url, {}, true);
        let detail = first;
        if (r.ats === 'icims' && good(first) && !jobPostings(first.page).length) {
          const target = iframe({ URL: url }, first.page);
          if (target) detail = await get(target, {}, true);
        }
        const jobs = jobPostings(detail.page);
        const job = jobs.length === 1 && jobs[0];
        const result = {
          route: sha(url),
          checkedAt: first.check.checkedAt,
          outcome: urlOutcome(first.check),
          verified: false,
        };
        observations.set(url, result);
        if (!good(first) || !good(detail) || !job || !job.title) continue;
        const s = {
          ATS: r.ats,
          CatalogSlug: r.company,
          CompanyKey: r.company,
          RawJobId: r.id,
          Title: job.title,
          URL: url,
        };
        try {
          const projection = project(s, detail.page, '', clock(), true);
          Object.assign(result, {
            verified: true,
            title: projection.title,
            facts: digest(projection),
            sample: sha(detail.page),
            ...(job.validThrough ? { validThrough: job.validThrough } : {}),
          });
        } catch {
          result.error = 'insufficient-or-conflicting';
        }
      } catch {
        observations.set(url, { route: sha(url), outcome: 'unchecked', verified: false });
      }
    }
    cache.clear();
    return {
      observations,
      metrics,
      elapsedMs: Math.max(0, performance.now() - start - (metrics.additionalWaitMs - waitBefore)),
    };
  }
  return {
    primary,
    finish,
    alternate: async (url, opts) => (tracked(url) ? (await get(url, opts, true)).check : request(url, opts)),
  };
}
module.exports = { project, collection, norm, digest, windowMs };
