// Offline comparison with the catalog workflow at the qualified baseline.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { fromRoot } = require('../lib/files');

const baseline = 'd00e531ae3fb5f022030ebda4eeba493adefbd65';
const changed = ['src/lib/catalog-refresh.js', 'src/scripts/download-catalogs.js',
  'src/scripts/refresh-catalogs.js', 'src/scripts/normalize-catalogs.js',
  'src/scripts/analyze-catalogs.js', 'src/scripts/build-crawl-queue.js'];
const scenarios = [
  { name: 'download', args: ['--force', 'true'] },
  { name: 'http-fallback', response: 'http', args: ['--force', 'true'] },
  { name: 'malformed-fallback', response: 'malformed', args: ['--force', 'true'] },
  { name: 'http-no-source', response: 'http', saved: 'missing', args: ['--force', 'true'] },
  { name: 'malformed-saved', response: 'http', saved: 'malformed', args: ['--force', 'true'] },
  { name: 'force-false', args: ['--force', 'false', '--max-age-hours', '0'] },
  { name: 'fresh-skip', fresh: true, args: ['--force', 'false'] },
  { name: 'drop-denied', response: 'small', args: ['--force', 'true'] },
  { name: 'drop-allowed', response: 'small', args: ['--force', 'true', '--allow-large-drop', 'true'] },
  { name: 'strict-isolated', response: 'http', args: ['--force', 'true', '--strict', 'true'] },
  { name: 'timeout-isolated', args: ['--force', 'true', '--timeout-ms', '1'] },
  { name: 'ratio-isolated', response: 'small', args: ['--force', 'true', '--maximum-drop-ratio', '1'] },
  { name: 'invalid-force', args: ['--force', 'nonsense', '--allow-large-drop', 'nonsense'], response: 'small' },
  { name: 'missing-force', args: ['--force'] },
  { name: 'missing-allow', response: 'small', args: ['--force', 'true', '--allow-large-drop'] },
  { name: 'flag-as-value', response: 'http', args: ['--force', '--strict', 'true'] },
  { name: 'direct-default', direct: true },
  { name: 'direct-strict', direct: true, response: 'http', args: ['--strict', 'true'] },
  { name: 'direct-overrides', direct: true, response: 'small', args: ['--force', 'true', '--timeout-ms', '123', '--maximum-drop-ratio', '1'] },
  { name: 'direct-large-drop', direct: true, response: 'small', args: ['--allow-large-drop', 'true'] },
  { name: 'direct-invalid', direct: true, args: ['--timeout-ms', 'bad', '--maximum-drop-ratio', 'bad', '--force', 'bad'] },
  { name: 'direct-missing', direct: true, args: ['--timeout-ms'] },
];

async function files(dir, prefix = '') {
  let result = {};
  for (const item of await fs.readdir(dir, { withFileTypes: true }).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e))) {
    const name = path.join(prefix, item.name);
    if (item.isDirectory()) Object.assign(result, await files(path.join(dir, item.name), name));
    else result[name] = await fs.readFile(path.join(dir, item.name), 'utf8');
  }
  return result;
}
async function run(root, scenario) {
  const data = path.join(root, 'data');
  await fs.rm(data, { recursive: true, force: true });
  await fs.mkdir(path.join(data, 'catalogs/raw'), { recursive: true });
  const rows = Array.from({ length: 10 }, (_, i) => ({ slug: `company-${i}`, name: `Company ${i}` }));
  if (scenario.saved !== 'missing') await fs.writeFile(path.join(data, 'catalogs/raw/fixture.json'), scenario.saved === 'malformed' ? 'invalid' : JSON.stringify(rows));
  await fs.writeFile(path.join(data, 'catalogs/catalog-manifest.json'), JSON.stringify({ Sources: [{ ATS: 'ashby', ETag: 'fixture-etag', LastModified: 'fixture-date', LastSuccessfulAt: '2026-01-01T00:00:00.000Z' }], ...(scenario.fresh ? {PipelineStatus:'complete',PipelineCompletedAt:'2026-12-09T11:00:00.000Z'} : {}) }));
  const env = { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(path.join(root, 'preload.cjs'))}`,
    FIXTURE_RESPONSE: scenario.response || 'ok', PJF_TIMINGS_OFF: '1' };
  const file = scenario.direct ? 'download-catalogs.js' : 'refresh-catalogs.js';
  const result = spawnSync(process.execPath, [path.join(root, 'src/scripts', file), ...(scenario.args || [])], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  const combined = result.stdout + result.stderr;
  const diagnostics = ['Catalog refresh has', 'Catalog refresh used fallback data', 'HTTP 503', 'not valid JSON', 'row count fell', 'Catalog pipeline complete:', 'Catalog refresh skipped:'].filter(value => combined.includes(value));
  return { status: result.status, output: await files(data), requests: await fs.readFile(path.join(root, 'requests.jsonl'), 'utf8').catch(() => ''), diagnostics };
}
async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-option-parity-'));
  try {
    for (const variant of ['old', 'new']) {
      const root = path.join(temp, variant);
      await fs.mkdir(root);
      await fs.cp(fromRoot('src'), path.join(root, 'src'), { recursive: true });
      if (variant === 'old') for (const file of changed) {
        await fs.writeFile(path.join(root, file), execFileSync('git', ['show', `${baseline}:${file}`], { cwd: fromRoot() }));
      }
      await fs.writeFile(path.join(root, 'src/config/catalog-sources.js'), "module.exports=[{ats:'ashby',filename:'fixture.json',url:'https://example.test/fixture'}];\n");
      await fs.writeFile(path.join(root, 'preload.cjs'), `
        const fs = require('fs'), path = require('path');
        const NativeDate = Date;
        global.Date = class extends NativeDate { constructor(...a) { super(...(a.length ? a : ['2026-12-09T12:00:00.000Z'])); } static now() { return new NativeDate('2026-12-09T12:00:00.000Z').valueOf(); } };
        require('./src/lib/outbound-http').request = async (url, options) => {
          fs.appendFileSync(path.join(__dirname, 'requests.jsonl'), JSON.stringify({url, timeoutMs:options.timeoutMs, headers:options.headers})+'\\n');
          const kind=process.env.FIXTURE_RESPONSE;
          const rows=Array.from({length:kind==='small'?2:10},(_,i)=>({slug:'new-'+i,name:'New '+i}));
          return {status:kind==='http'?503:200,ok:kind!=='http',statusText:'fixture',headers:{get:()=>null},text:async()=>kind==='malformed'?'invalid':JSON.stringify(rows)};
        };
      `);
    }
    for (const scenario of scenarios) {
      const results = [];
      for (const variant of ['old', 'new']) {
        const root = path.join(temp, variant);
        await fs.rm(path.join(root, 'requests.jsonl'), { force: true });
        results.push(await run(root, scenario));
      }
      assert.deepEqual(results[1], results[0], scenario.name);
      const result = results[1];
      const failed = ['http-no-source', 'malformed-saved', 'direct-strict'].includes(scenario.name);
      assert.equal(result.status, failed ? 1 : 0, scenario.name);
      if (!scenario.fresh) {
        const manifest = JSON.parse(result.output['catalogs/catalog-manifest.json']);
        const source = manifest.Sources[0];
        assert.equal(source.ATS, 'ashby');
        assert.equal(source.RawFile, 'fixture.json');
        assert.equal(source.URL, 'https://example.test/fixture');
        const raw = result.output['catalogs/raw/fixture.json'];
        if (source.Usable) {
          assert.equal(source.SHA256, createHash('sha256').update(raw).digest('hex'));
          assert.equal(source.RowCount, JSON.parse(raw).length);
        }
        if (['http-fallback','malformed-fallback','strict-isolated','drop-denied','ratio-isolated'].includes(scenario.name)) assert.equal(source.Status, 'fallback');
        if (['drop-allowed','direct-overrides','direct-large-drop'].includes(scenario.name)) assert.equal(source.RowCount, 2);
        const request = JSON.parse(result.requests.trim().split('\n')[0]);
        assert.equal(request.timeoutMs, scenario.name === 'direct-overrides' ? 123 : 30000);
        if (scenario.name === 'force-false') assert.equal(request.headers['if-none-match'], 'fixture-etag');
        if (scenario.name === 'strict-isolated') assert.equal(request.headers['if-none-match'], undefined);
        if (!scenario.direct && result.status === 0) {
          const normalized = JSON.parse(result.output['catalogs/normalized/ats-catalog-normalized.json']);
          const summary = JSON.parse(result.output['catalogs/analysis/catalog-summary.json']);
          const queue = JSON.parse(result.output['catalogs/crawl/crawl-queue.json']);
          const boards = JSON.parse(result.output['catalogs/crawl/board-catalog.json']);
          assert.deepEqual(normalized.map(row => row.CatalogSlug), JSON.parse(raw).map(row => row.slug));
          assert.equal(summary.TotalRows, normalized.length);
          assert.equal(queue.length, normalized.length);
          assert.deepEqual(boards.map(row => row.CatalogSlug).sort(), normalized.map(row => row.CatalogSlug).sort());
        }
      }
      console.log(`PASS parity ${scenario.name} exit=${results[0].status}`);
    }
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
