'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { file, sha } = require('../../lib/fixture-trend-contract');
const { upload, review } = require('../../lib/daily/edition-paths');
const readers = require('../../lib/daily/readers');
const feed = 'public-job-feed-latest.json', csv = 'public-job-feed-latest.csv';
const summary = 'public-job-feed-latest-summary.json';
const top = '03_top_matches_full.csv';
const hash = name => file(name).sha256;
function put(name, data) {
  fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
  fs.writeFileSync(name, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
}

function readerView(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'select-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = temp + '/feed', site = temp + '/site', state = temp + '/state';
  fs.mkdirSync(site);
  const day = '2026-12-18', dir = state + '/' + day;
  const previous = '20261217-0900', id = '20261218-0900';
  const evidence = require('./daily-evidence')('REFRESH', id);
  const generation = evidence.journal.id;
  const run = evidence.refreshRun.RunId;
  const jobs = root + '/data/jobs/', source = jobs + 'public/', packages = jobs + 'gsheet-package/';
  const ids = [previous, id], files = {};
  for (const name of ids) {
    for (const [part, bytes] of Object.entries({
      [top]: 'Title\nWriter\n', [upload]: 'Title\nWriter\n',
      'README_GSHEET_PACKAGE.md': 'Generated: 2026-12-' + name.slice(6, 8) + ' 09:00 UTC',
      '00_start_here.csv': 'Good Documentation Jobs Count\n1\n',
    })) {
      put(packages + name + '/' + part, bytes);
      files[name + '/' + part] = sha(bytes);
    }
  }
  put(packages + id + '/gsheet-package-manifest.json', [{ FileName: upload, OutputPath: packages + id + '/' + upload }]);
  put(packages + id + '/PROJECT_STATUS_DASHBOARD.md', 'dashboard');
  fs.cpSync(packages + id, packages + 'latest', { recursive: true });
  fs.symlinkSync(source + csv, packages + 'latest/06_full_firehose.csv');
  put(packages + id + '/' + review, 'checked');
  const database = evidence.journal.newHash;
  const journal = jobs + 'history/jobs-history.duckdb.history-operation.json';
  put(journal, { id: generation, state: 'accepted', newHash: database, sources: { ids, files } });
  const current = { id, ids, generation, journal: hash(journal), upload: files[id + '/' + upload], database };
  const FeedGeneratedAt = '2026-12-18T09:00:00Z';
  put(source + feed, [{ Title: 'Writer', RawJobId: '007', RemoteStatus: 'Remote', ATS: 'greenhouse', URL: 'https://example.test/007' }]);
  put(source + csv, 'Title,RawJobId\nWriter,007\n');
  put(source + summary, { GeneratedAt: FeedGeneratedAt, TotalRows: 1 });
  const Outputs = Object.fromEntries([feed, csv, summary].map(n => [n, hash(source + n)]));
  put(jobs + 'reports/release-run-summary.json', { State: 'VALIDATED', RunId: run, Destination: source.slice(0,-1),
    FeedGeneratedAt, RowCount: 1, Outputs });
  put(jobs + 'reports/refresh-output-validation.json', { Status: 'PASS', PackageRun: id, Failures: [] });
  const policy = state + '/policy.json';
  put(policy, { version: 1, records: [] });
  const c = { root, site, state, version: 1, mode: 'supervised', policy: { reference: policy, sha256: hash(policy) },
    feedRevision: 'a'.repeat(40), siteRevision: 'b'.repeat(40) };
  put(root + '/.gdj-daily.json', c);
  put(root + '/verified-readers.json', { format: 'gdj-local-readers/v1' });
  return { c, current, run, evidence, day, dir, previous, jobs, packages, source, FeedGeneratedAt, Outputs };
}

module.exports = { readerView, put, hash, feed, csv };
