'use strict';

const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');

const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
function inventory(root) {
  const files={};
  function visit(p,n) {
    const s=fs.lstatSync(p),base={mode:s.mode&0o7777};
    if(s.isSymbolicLink()) files[n]={...base,type:'link',target:fs.readlinkSync(p)};
    else if(s.isDirectory()) {
      files[n]={...base,type:'directory'};
      for(const child of fs.readdirSync(p).sort())visit(path.join(p,child),path.join(n,child));
    } else if(s.isFile()) files[n]={...base,type:'file',sha256:hash(fs.readFileSync(p))};
    else throw Error('Unexpected object '+p);
  }
  visit(root,'');return files;
}
async function database(db) {
  const {DuckDBInstance}=require('@duckdb/node-api');
  const instance=await DuckDBInstance.create(db,{access_mode:'READ_ONLY'});
  const c=await instance.connect(),tables={};
  try {
    const query=async sql=>(await c.runAndReadAll(sql)).getRowObjectsJson();
    for(const {table_name:n} of await query("SELECT table_name FROM information_schema.tables WHERE table_type='BASE TABLE' ORDER BY table_name")) {
      if(!/^\w+$/.test(n))throw Error('Unexpected table '+n);
      const rows=await query('SELECT * FROM "'+n+'"');
      for(const row of rows) if('imported_at' in row) {
        if(!Number.isFinite(Date.parse(row.imported_at)))throw Error('Invalid import timestamp');
        row.imported_at='<import time>';
      }
      tables[n]={rows:rows.length,hash:hash(JSON.stringify(rows.map(row=>JSON.stringify(row)).sort()))};
    }
  } finally {c.closeSync();instance.closeSync();}
  return tables;
}
async function snapshot(root) {
  const files=inventory(root),databases={};
  for(const n of Object.keys(files).filter(n=>n.endsWith('.duckdb'))) {
    if(/^history\/jobs-history\.duckdb\.operations\/[a-f0-9-]+\/before\.duckdb$/.test(n) &&
      ['legacy keep','recent-before'].some(text=>files[n].sha256===hash(text)))continue;
    databases[n]=await database(path.join(root,n));
  }
  return {files,databases};
}
if(require.main===module)snapshot(process.argv[2]).then(v=>process.stdout.write(JSON.stringify(v))).catch(e=>{console.error(e);process.exitCode=1;});
module.exports={inventory,database};
