'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {directory, file, json, present} = require('./fixture-trend-contract');
const {inventory} = require('./fixture-employment-snapshot');
const {previousPackageFromEntries} = require('./package-status');
const reference = require('./fixture-regression-roster.json');

const reports = new Map([
  ['jobs:test-release', ['test-release-results', ['PASS', 'WARN']]],
  ['jobs:test-gsheet-package', ['test-gsheet-package-results', ['PASS', 'WARN']]],
  ['jobs:test-scoring', ['test-scoring-results', ['PASS', 'WARN']]],
  ['jobs:test-greenhouse-normalize', ['test-greenhouse-normalize-results', ['PASS', 'WARN']]],
  ['jobs:compare-last-release', ['release-comparison', ['PASS', 'WARN', 'NOT_APPLICABLE']]],
  ['jobs:test-trends', ['test-trends-results', ['PASS', 'WARN']]],
]);
const temporary = new Set([4,5,6,7,8,11,16,20,21,22,23,25,27,30,31,41,43,44,45,46,47,48,49,50]);

function suitePolicy(position, name) {
  if (reports.has(name)) {
    const [basename, statuses] = reports.get(name);
    return {kind:'reports', basename, statuses};
  }
  if(position===16 || position===44)return {kind:'temporary',shell:true};
  return {kind:temporary.has(position) ? 'temporary' : 'read-only'};
}

// npm also resolves pre/post lifecycle names. An added hook changes the invocation.
function verifiedRoster(config) {
  const names = config.testSuites;
  assert.ok(Array.isArray(names), 'package.json.testSuites must be an array');
  function command(name, expected) {
    const actual = config.scripts?.[name];
    if (actual !== expected) throw Error('Regression script drift at '+name+': expected '+expected+', observed '+actual);
    for (const prefix of ['pre','post']) {
      if (Object.hasOwn(config.scripts, prefix+name)) throw Error('Regression script drift: unexpected '+prefix+name);
    }
    return actual;
  }
  command('jobs:test-all', reference.runner);
  for (let i = 0; i < Math.max(names.length, reference.suites.length); i++) {
    const expected = reference.suites[i]?.name;
    if (names[i] !== expected) throw Error('Regression roster drift at entry '+(i+1)+': expected '+expected+', observed '+names[i]);
  }
  return names.map((name,i) => ({name,script:command(name,reference.suites[i].script)}));
}

function verifyPackageReport(input, packageId, result) {
  assert.deepEqual([result.PackageRun, result.CopyConsistency], [packageId, 'PASS']);
  const root = path.join(input, 'data/jobs/gsheet-package');
  const latest = path.join(root, 'latest');
  directory(latest);
  const upload = '01_good_documentation_jobs.csv';
  const previous = previousPackageFromEntries(root, packageId, fs.readdirSync(root, {withFileTypes: true}));
  const expected = {
    PackageDir: latest,
    JobCsvPath: path.join(latest, upload),
    CompanyCoverageCsvPath: path.join(latest, '02_company_coverage.csv'),
    ManifestPath: path.join(latest, 'gsheet-package-manifest.json'),
    ReportRunDatePath: path.join(latest, '00_start_here.csv'),
    PreviousPackageDir: previous,
    PreviousJobCsvPath: previous ? path.join(previous, upload) : '',
  };
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(result[field], value, 'Package validation input differs: ' + field);
  }
}

function reportOutputs(grant, packageId) {
  const {policy,reports,previousReport}=grant;
  directory(reports);
  const names=[policy.basename+'.json',policy.basename+'.md'];
  for(const name of names) file(path.join(reports,name));
  if(previousReport) {
    names.push('test-gsheet-package-results.json','run-summaries');
    assert.equal(file(path.join(reports,'test-gsheet-package-results.json')).sha256,previousReport.sha256);
    directory(path.join(reports,'run-summaries'));
    assert.deepEqual(fs.readdirSync(path.join(reports,'run-summaries')),[packageId+'.json']);
    const run=path.join(reports,'run-summaries',packageId+'.json');
    file(run);
    assert.equal(json(run).PackageRun,packageId);
  }
  assert.deepEqual(fs.readdirSync(reports).sort(),names.sort());
  const result=json(path.join(reports,policy.basename+'.json'));
  assert.ok(policy.statuses.includes(result.Status),JSON.stringify(result));
  for(const key of ['Failures','CriticalFailures'])if(key in result)assert.deepEqual(result[key],[]);
  if (grant.name === 'jobs:test-gsheet-package') verifyPackageReport(grant.input, packageId, result);
  assert.ok(fs.readFileSync(path.join(reports,policy.basename+'.md'),'utf8').trim());
  return inventory(reports);
}

// Walk the actual tree without resolving a manifest path through a link.
// Reject unknown names before inspecting their contents.
function verifyProject(root, entries, position) {
  const seen = new Set();
  function visit(target, relative) {
    assert.ok(Object.hasOwn(entries, relative), 'Unlisted project item: ' + relative);
    seen.add(relative);
    const info = entries[relative];
    const stat = fs.lstatSync(target);
    assert.equal(stat.mode & 0o7777, info.mode);
    if (stat.isDirectory()) {
      assert.deepEqual(info, {mode: info.mode, directory: true});
      for (const name of fs.readdirSync(target)) visit(path.join(target, name), path.join(relative, name));
    } else if (stat.isSymbolicLink()) {
      assert.deepEqual(info, {mode: info.mode, link: fs.readlinkSync(target)});
    } else {
      assert.ok(stat.isFile() && stat.nlink === 1, 'Unsupported or shared project item');
      assert.equal(stat.size, info.size);
      if (info.sampledZero) {
        assert.equal(position, 49);
        assert.ok(['capacity/history.duckdb.operations/usage.bin','capacity/candidate.duckdb','capacity/scratch/spill.tmp'].includes(relative));
        assert.ok(stat.size > 64*1024*1024 && stat.blocks <= 4096);
        assert.deepEqual(info, {mode: info.mode, size: stat.size, blocks: stat.blocks, sampledZero: true});
        const fd = fs.openSync(target, 'r');
        try {
          const bytes = Buffer.alloc(4096);
          for (const offset of [0, Math.floor(stat.size/2), stat.size-bytes.length]) {
            assert.equal(fs.readSync(fd, bytes, 0, bytes.length, offset), bytes.length);
            assert.ok(!bytes.some(Boolean));
          }
        } finally { fs.closeSync(fd); }
      } else {
        assert.ok(stat.size <= 64*1024*1024);
        const expected = {mode: info.mode, size: stat.size, sha256: file(target).sha256};
        if (info.native) expected.native = info.native;
        assert.deepEqual(info, expected);
      }
    }
  }
  visit(root, '');
  assert.equal(seen.size, Object.keys(entries).length, 'Missing project item');
}

function verifyFiles(entries) {
  for (const [target, identity] of Object.entries(entries)) assert.deepEqual(file(target), identity, target);
}

function verifyCaptures(grant, rows, readNative, accepted) {
  assert.deepEqual(directory(grant.work),grant.workIdentity);
  for (const target of [grant.tmp,grant.retired,grant.capture,path.join(grant.work,'cache')]) {
    assert.equal(directory(target).mode,0o700,'Private suite directory required');
  }
  assert.deepEqual(fs.readdirSync(grant.work).sort(),['cache','retired','tmp']);
  assert.deepEqual(fs.readdirSync(path.join(grant.work,'cache')),[],'Unexpected npm cache contents');
  if(grant.tmpIdentity) assert.deepEqual(directory(grant.tmp),grant.tmpIdentity);
  if(accepted) verifyFiles(accepted.projects);
  const allocated=rows.filter(row=>row.type==='temporary');
  const captured=rows.filter(row=>row.type==='capture');
  const retired=rows.filter(row=>row.type==='retired');
  const expected=allocated.map(row=>row.target).sort();
  assert.equal(new Set(expected).size,expected.length);
  if(grant.policy.kind==='temporary')assert.ok(expected.length,'No observed test project');
  else assert.equal(expected.length,0);
  assert.deepEqual(captured.map(row=>row.target).sort(),expected);
  assert.deepEqual(retired.map(row=>row.target).sort(),expected);
  assert.deepEqual(fs.readdirSync(grant.tmp),[],'Temporary projects remain');
  assert.deepEqual(fs.readdirSync(grant.retired).sort(),expected.map(p=>path.basename(p)).sort());
  const saved={},native=new Set();
  for(const item of captured) {
    const origin=allocated.find(row=>row.target===item.target);
    assert.equal(path.dirname(item.target),grant.originalTmp || grant.tmp);
    assert.deepEqual(item.identity,origin.identity);
    assert.equal(item.manifest,path.join(grant.capture,path.basename(item.target)+'.json'));
    const moved=retired.find(row=>row.target===item.target);
    assert.equal(moved.saved,path.join(grant.retired,path.basename(item.target)));
    assert.deepEqual(moved.identity,origin.identity);
    const retained=directory(moved.saved);
    assert.deepEqual([retained.device,retained.inode],[origin.identity.dev,origin.identity.ino]);
    assert.deepEqual([origin.pid,moved.pid],[item.pid,item.pid]);
    assert.ok(rows.indexOf(origin)<rows.indexOf(item)&&rows.indexOf(item)<rows.indexOf(moved));
    assert.equal(present(item.target),false);
    saved[item.manifest]=file(item.manifest);
    const entries=json(item.manifest);
    verifyProject(moved.saved,entries,grant.position);
    for(const info of Object.values(entries)) {
      if(!info.native)continue;
      assert.ok(info.native===info.sha256+'.duckdb'||info.native===info.sha256+'.sqlite');
      const blob=path.join(grant.capture,info.native);
      assert.equal(file(blob).sha256,info.sha256);
      native.add(info.native);
    }
  }
  const names=[...Object.keys(saved).map(p=>path.basename(p)),...native].sort();
  assert.deepEqual(fs.readdirSync(grant.capture).sort(),names);
  if(grant.position===4) {
    const messages=rows.filter(row=>row.type==='overlap');
    assert.deepEqual(messages.map(row=>[row.message,row.phase||null]),['active-directory-checked','active-file-opened','active-entries-listed']
      .flatMap(phase=>[['boundary',phase],['continue',null],['result',null]]));
    for(let i=0;i<messages.length;i+=3) {
      const {child,lease}=messages[i];
      assert.ok(messages.slice(i,i+3).every(row=>row.child===child));
      assert.equal(lease.pid,child);
      assert.ok(lease.nonce);
      const edge=rows.find(row=>row.type==='spawn'&&row.child===child);
      assert.equal(edge.args[1],path.join(grant.input,'src/scripts/test-package-snapshot-disposition.js'));
      assert.equal(edge.args[2],i===3?'--activate-overlap':'--capture-overlap');
    }
  }
  if(accepted) {
    assert.deepEqual(saved,accepted.projects);
    assert.deepEqual(Object.keys(accepted.databases).sort(),[...native].sort());
    return accepted;
  }
  if(!native.size)return {projects:saved,databases:{}};
  const source=path.join(grant.input,'src/lib/fixture-suite-native.js');
  function databaseEvidence(stdout) {
    const databases=JSON.parse(stdout);
    assert.deepEqual(Object.keys(databases).sort(),[...native].sort());
    return {projects:saved,databases};
  }
  const result=readNative(source,grant.capture);
  return result.then ? result.then(databaseEvidence) : databaseEvidence(result);
}

module.exports = {suitePolicy, verifiedRoster, reportOutputs, verifyCaptures, verifyFiles};
