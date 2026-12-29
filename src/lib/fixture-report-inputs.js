'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {directory,file,present,sha} = require('./fixture-trend-contract');

// Check physical parents even for absent optional files. A missing required
// input cannot fall through to the ordinary writer's optional CSV default.
function observeInputs(sources) {
  return Object.fromEntries(Object.entries(sources).map(([key,p]) => [key,{
    path:p,parent:directory(path.dirname(p)),identity:present(p) ? file(p) : null
  }]));
}
function boundReader(inputs,check) {
  const byPath = new Map(Object.values(inputs).map(item=>[item.path,item]));
  return p => {
    const item = byPath.get(p);
    if (!item) throw Error('Unbound report input: '+p);
    check(directory(path.dirname(p)),item.parent,'input parent '+p);
    if (!item.identity) {
      check(present(p),false,'absent input '+p);
      throw Object.assign(Error('Optional input absent: '+p),{code:'ENOENT'});
    }
    try {
      check(file(p),item.identity,'input identity '+p);
      const bytes = fs.readFileSync(p);
      check(sha(bytes),item.identity.sha256,'input bytes '+p);
      return bytes.toString('utf8');
    } catch (cause) { throw Error('Cannot use bound report input: '+p,{cause}); }
  };
}
module.exports = {observeInputs,boundReader};
