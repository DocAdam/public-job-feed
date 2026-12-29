'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {createHash}=require('node:crypto');
const {database}=require('./fixture-employment-snapshot');

function sqlite(file) {
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1',{readOnly:true});
  try {
    if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('SQLite integrity check failed');
    const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
    return Object.fromEntries(tables.map(({name})=>{
      const statement=db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"');
      statement.setReadBigInts(true);
      const rows=statement.all().map(row=>JSON.stringify(row,(_key,value)=>typeof value==='bigint'?value.toString():value)).sort();
      return [name,{rows:rows.length,hash:createHash('sha256').update(JSON.stringify(rows)).digest('hex')}];
    }));
  } finally {db.close();}
}
async function main(dir) {
  const result={};
  for(const name of fs.readdirSync(dir).sort()) {
    const file=path.join(dir,name);
    if(name.endsWith('.duckdb'))result[name]=await database(file);
    else if(name.endsWith('.sqlite'))result[name]=sqlite(file);
  }
  process.stdout.write(JSON.stringify(result)+'\n');
}
main(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1;});
