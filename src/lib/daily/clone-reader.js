'use strict';
// On the operating Mac, Node rejects COPYFILE_FICLONE_FORCE with ENOSYS.
// Native clonefile is exclusive and cannot fall back to copying the firehose.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const macClone = [
  'import ctypes, os, sys',
  'clone = ctypes.CDLL(None, use_errno=True).clonefile',
  'clone.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]',
  'if clone(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 1):',
  '    n = ctypes.get_errno()',
  '    raise OSError(n, os.strerror(n))',
].join('\n');

function cloneReader(source, temp) {
  const original = fs.lstatSync(source);
  assert(original.isFile() && fs.realpathSync(source) === source);
  assert.equal(fs.realpathSync(path.dirname(temp)), path.dirname(temp));
  assert(!fs.lstatSync(temp, { throwIfNoEntry: false }), 'Existing reader file');
  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/python3', ['-IB', '-c', macClone, source, temp], {
      timeout: 60000, env: { PATH: '/usr/bin:/bin' },
    });
  } else {
    assert(fs.constants.COPYFILE_FICLONE_FORCE);
    fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE);
  }
  const copy = fs.lstatSync(temp);
  assert(copy.isFile() && copy.dev === original.dev && copy.ino !== original.ino && copy.size === original.size);
}
module.exports = { cloneReader };
