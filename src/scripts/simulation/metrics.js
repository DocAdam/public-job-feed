'use strict';
// Observe completed whole-file API calls in this worker only. DuckDB, subprocess,
// streaming and archive reads have separate counters. Do not infer device traffic.
const fs = require('node:fs'),
  fsp = require('node:fs/promises');
function observe() {
  const counts = { filesRead: 0, bytesRead: 0, filesWritten: 0, bytesWritten: 0 };
  const paths = { Read: new Set(), Written: new Set() };
  const track = (kind, p, value, options) => {
    if (typeof p !== 'string' || !(typeof value === 'string' || ArrayBuffer.isView(value))) return;
    const encoding = typeof options === 'string' ? options : options?.encoding;
    counts['bytes' + kind] += Buffer.byteLength(value, encoding);
    paths[kind].add(p);
    counts['files' + kind] = paths[kind].size;
  };
  for (const [api, suffix] of [
    [fs, 'Sync'],
    [fsp, ''],
  ]) {
    for (const verb of ['readFile', 'writeFile']) {
      const method = verb + suffix,
        original = api[method];
      api[method] = function (...args) {
        const value = original.apply(this, args);
        const observed = (x) => {
          if (verb === 'readFile') track('Read', args[0], x, args[1]);
          else track('Written', args[0], args[1], args[2]);
          return x;
        };
        return suffix ? observed(value) : value.then(observed);
      };
    }
  }
  return counts;
}
module.exports = { observe };
