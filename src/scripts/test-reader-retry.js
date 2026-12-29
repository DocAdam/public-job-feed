'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sha } = require('../lib/fixture-trend-contract');

function put(name, value) {
  fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  fs.writeFileSync(name, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
}
function setup(t, twice = false) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reader-retry-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = base + '/feed', state = base + '/state', site = base + '/site';
  fs.mkdirSync(site);
  const project = path.resolve(__dirname, '../..');
  fs.cpSync(project + '/src', root + '/src', { recursive: true });
  fs.mkdirSync(root + '/data/config', { recursive: true });
  for (const name of require('../lib/work-arrangement').referenceFiles) {
    fs.copyFileSync(project + '/' + name, root + '/' + name);
  }
  fs.symlinkSync(project + '/node_modules', root + '/node_modules');
  put(root + '/.gdj-daily.json', { root, state, site, version: 1, mode: 'supervised' });
  put(root + '/verified-readers.json', { format: 'gdj-local-readers/v1' });
  for (const d of (twice ? [17, 18, 19] : [17, 18])) {
    const dir = state + '/2026-12-' + d, view = dir + '/view', files = {};
    const id = '202612' + d + '-0900', generation = 'run-' + d;
    const dates = [d - 1, d].map(day => ({
      id: '202612' + day + '-0900', recordedUTC: '2026-12-' + day + 'T09:00:00Z',
    }));
    for (const entry of dates) {
      const n = 'data/jobs/gsheet-package/' + entry.id + '/01_good_documentation_jobs.csv';
      const bytes = 'Title,Company,Location,Apply Link,Work Arrangement\n';
      put(view + '/' + n, bytes);
      files[n] = sha(bytes);
    }
    const latest = 'data/jobs/gsheet-package/latest/01_good_documentation_jobs.csv';
    const upload = 'Title,Company,Location,Apply Link,Work Arrangement\n';
    put(view + '/' + latest, upload);
    files[latest] = sha(upload);
    const titleText = '# IC Roles\n- Technical Writer\n';
    const titles = require('../lib/job-titles').parseJobTitlesMarkdown(titleText);
    const rows = [{ JobKey: 'key-' + d, RawJobId: '00' + d, Title: 'Technical Writer', Company: 'Example',
      ATS: 'greenhouse', RemoteStatus: 'Remote', URL: 'https://example.test/' + d }];
    const selected = require('../lib/job-finder-consumer').selectJobFinderConsumerRows(rows, titles);
    assert.equal(selected.jobs[0].rawJobId, '00' + d);
    const feed = 'public-job-feed-latest.json';
    const cache = state + '/reader-cache-' + (d % 2) + '/';
    const fire = 'ID\n00' + d + '\n';
    if (d !== 19) {
      put(cache + feed, rows);
      put(cache + 'public-job-feed-latest.csv', fire);
    }
    const generatedAt = dates.at(-1).recordedUTC;
    const retained = { schemaVersion: 1, generatedAt, jobs: selected.jobs, summary: selected.summary,
      source: { name: 'public-job-feed', feedGeneratedAt: generatedAt,
        inputPath: root + '/data/jobs/public/' + feed, titlePolicyPath: base + '/job-finder/job-titles.md',
        titlePolicySha256: sha(titleText), titleCount: 1 } };
    for (const [name, data] of Object.entries({
      'data/config/job-titles.md': titleText,
      'data/jobs/public/public-job-feed-latest-summary.json': { GeneratedAt: generatedAt, TotalRows: 1 },
      'data/jobs/consumers/job-finder/latest.json': retained,
    })) {
      put(view + '/' + name, data);
      files[name] = sha(fs.readFileSync(view + '/' + name));
    }
    const reference = view + '/view.json';
    const current = { id, generation, journal: sha(id), upload: sha(generation) };
    put(reference, { ...current, run: generation, dates, files, view, feed: sha(JSON.stringify(rows)), fire: sha(fire), host: root, slot: d % 2 });
    put(dir + '/accepted.json', { current, run: generation });
    put(dir + '/request.json', { day: d });
    put(dir + '/candidate.json', { packageId: id, generation });
    const digest = name => sha(fs.readFileSync(name));
    put(dir + (d === 17 ? '/done.json' : '/ready'), {
      readers: { reference, sha256: digest(reference) },
      request: digest(dir + '/request.json'), candidate: digest(dir + '/candidate.json'),
    });
  }
  return { root, state };
}
function run(f, command, mode, ...args) {
  const script = f.root + '/src/scripts/' + command + '.js';
  fs.mkdirSync(path.dirname(script), { recursive: true });
  return spawnSync(process.execPath, ['--require', __filename, script, ...args], {
    cwd: f.root, encoding: 'utf8', env: { ...process.env, RETRY_FIXTURE: f.state, RETRY_CASE: mode },
  });
}

if (process.env.RETRY_FIXTURE) {
  // Finish the next synthetic day after the command reads its first input.
  const state = process.env.RETRY_FIXTURE;
  const read = fs.promises.readFile;
  assert.equal(state, path.resolve('../state'));
  const mode = process.env.RETRY_CASE;
  let day = 17;
  function advance() {
    const dir = state + '/2026-12-' + (++day);
    fs.renameSync(dir + '/ready', dir + '/done.json');
  }
  if (mode === 'write-error') {
    fs.promises.writeFile = async function(name) {
      fs.appendFileSync(state + '/attempts', path.basename(name) + '\n');
      advance();
      throw Error('Write stopped');
    };
  }
  const copy = fs.copyFileSync;
  fs.copyFileSync = function(source, ...args) {
    copy.call(this, source, ...args);
    if (day === 17 && source.endsWith('/public-job-feed-latest.csv')) advance();
  };
  fs.promises.readFile = async function(name, ...args) {
    const bytes = await read.call(this, name, ...args);
    if (name.startsWith(state + '/2026-12-' + day + '/') && name.endsWith('/01_good_documentation_jobs.csv')) {
      if (mode === 'write-error') return bytes;
      if (mode === 'stable-error') throw Error('Read stopped');
      if (mode === 'profile') fs.appendFileSync('.gdj-daily.json', ' ');
      if (mode === 'same') fs.appendFileSync(state + '/2026-12-17/done.json', ' ');
      else if (day === 17 || mode === 'twice') advance();
      if (mode === 'switch-error' && day === 18 && name.includes('2026-12-17/')) throw Error('Read stopped');
    }
    if (day === 17 && name.endsWith('/consumers/job-finder/latest.json')) {
      advance();
      if (mode === 'mixed') return read.call(this, name.replace('2026-12-17', '2026-12-18'), ...args);
    }
    return bytes;
  };
} else {
  const { test } = require('node:test');
  for (const mode of ['switch', 'switch-error']) test('combined report uses only the new edition: ' + mode, t => {
    const f = setup(t);
    const result = run(f, 'report-all-remote-daily', mode);
    assert.ok(fs.existsSync(f.state + '/2026-12-18/done.json'), result.stderr);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Current package: 20261218-0900/);
    assert.doesNotMatch(result.stdout, /Current package: 20261217-0900/);
    assert.deepEqual(fs.readdirSync(f.state + '/exports'), ['run-18']);
    const report = result.stdout.match(/^Report: (.*)$/m)[1];
    assert.match(fs.readFileSync(report, 'utf8'), /20261218-0900/);
  });
  for (const [mode, message] of [
    ['twice', /selection changed twice/],
    ['stable-error', /Read stopped/],
    ['same', /Previous reader marker changed/],
    ['profile', /Reader profile changed/],
  ]) test('refuse without output: ' + mode, t => {
    const f = setup(t, mode === 'twice');
    const result = run(f, 'report-all-remote-daily', mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
    assert.deepEqual(fs.readdirSync(f.state + '/exports'), []);
  });
  test('package review writes only the new edition', t => {
    const f = setup(t);
    const result = run(f, 'review-package-evidence', 'switch');
    assert.equal(result.status, 0, result.stderr);
    const dir = result.stdout.match(/^Review directory: (.*)$/m)[1];
    assert.deepEqual(fs.readdirSync(f.state + '/exports'), ['run-18']);
    const review = JSON.parse(fs.readFileSync(dir + '/package-evidence-review.json'));
    assert.equal(review.PackageRun, '20261218-0900');
    assert.equal(review.LiveChecks, false);
  });
  for (const mode of ['switch', 'mixed']) test('consumer keeps only the verified edition: ' + mode, t => {
    const f = setup(t);
    const result = run(f, 'export-job-finder-consumer', mode);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /2026-12-17/);
    const selected = result.stdout.match(/^Verified Job Finder consumer: (.*)$/m)[1];
    assert.equal(selected, f.state + '/2026-12-18/view/data/jobs/consumers/job-finder/latest.json');
    assert.equal(JSON.parse(fs.readFileSync(selected)).jobs[0].rawJobId, '0018');
  });
  test('folder discards the interrupted copy and exposes only the verified CSV', t => {
    const f = setup(t);
    const result = run(f, 'verified-release', 'switch', 'folder');
    assert.equal(result.status, 0, result.stderr);
    const dir = f.state + '/exports/package-run-18';
    assert.equal(result.stdout.trim(), dir);
    assert.deepEqual(fs.readdirSync(f.state + '/exports'), ['package-run-18']);
    assert.equal(fs.readFileSync(dir + '/06_full_firehose.csv', 'utf8'), 'ID\n0018\n');
  });
  test('a switch at output time does not repeat a failed write', t => {
    const f = setup(t);
    const result = run(f, 'report-all-remote-daily', 'write-error');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Write stopped/);
    assert.equal(result.stdout, '');
    assert.equal(fs.readFileSync(f.state + '/attempts', 'utf8').trim().split('\n').length, 1);
    assert.deepEqual(fs.readdirSync(f.state + '/exports'), ['run-17']);
  });
  test('a requested review directory cannot follow a new generation', t => {
    const f = setup(t);
    const requested = f.state + '/exports/run-17/requested';
    const result = run(f, 'review-package-evidence', 'switch', '--output-dir', requested);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Output generation differs/);
    assert.equal(result.stdout, '');
    assert.ok(!fs.existsSync(requested));
    assert.deepEqual(fs.readdirSync(f.state + '/exports'), []);
  });
  for (const ext of ['json', 'csv']) test('refuse a damaged ' + ext + ' cache on retry', t => {
    const f = setup(t);
    fs.appendFileSync(f.state + '/reader-cache-0/public-job-feed-latest.' + ext, ' ');
    const result = run(f, 'report-all-remote-daily', 'switch');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Reader cache changed/);
    assert.equal(result.stdout, '');
    assert.deepEqual(fs.readdirSync(f.state + '/exports'), []);
  });
}
