"""Verify an inherited daily flock and transfer a failed pair without an outer gap."""
import ctypes
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path

if not __debug__ or sys.platform != 'darwin' or len(sys.argv) != 2:
    raise RuntimeError('Expected checked macOS execution')
action = sys.argv[1]
assert action in ('check', 'exchange', 'verify')
pins = json.load(sys.stdin)
run, prior = pins['runId'], pins['predecessor']
assert run != prior and all(re.fullmatch('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', v) for v in (run, prior))
root = Path.cwd()
outer = root / 'operation.lock'
inner = root / 'data/jobs/state/feed-refresh.lock'
ledger = root / ('operation-' + run)
previous = root / ('operation-' + prior)
saved_outer = ledger / 'original-outer'
saved_inner = ledger / 'original-inner'
barrier = root / 'operation.release'
daily = root / '.gdj-daily.lock'


def pin(path, directory=False):
    st = path.lstat()
    assert path.resolve() == path and st.st_uid == os.getuid()
    obj = dict(device=st.st_dev, inode=st.st_ino, mode=stat.S_IMODE(st.st_mode))
    if directory:
        assert stat.S_ISDIR(st.st_mode) and not st.st_mode & 0o022
    else:
        assert stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and obj['mode'] == 0o600 and st.st_size < 1024 ** 2
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
            assert os.path.samestat(st, os.fstat(f.fileno()))
            obj['sha256'] = hashlib.sha256(f.read()).hexdigest()
    return obj


def check():
    assert [pin(p, True) for p in (root, root/'data', root/'data/jobs', inner.parent, previous)] == pins['pins']
    assert pin(previous/'recovery.json') == pins['recovery']
    for name in ('released.json', 'release-intent.json', 'release-failed.json', 'selection-ready.json'):
        assert not os.path.lexists(previous/name)
    assert not os.path.lexists(inner.parent/'maintenance.lock')
    assert not os.path.lexists(root/'data/jobs/batches/.batch-maintenance.lock')
    assert pin(daily) == pins['latch'] and os.path.samestat(daily.lstat(), os.fstat(3))
    # A separate open must be unable to take even a shared lock, while the
    # inherited open descriptor must already own the exclusive one.
    with daily.open('rb') as probe:
        try:
            fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise RuntimeError('Daily guard is not exclusive')
    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if action == 'check':
        assert not os.path.lexists(ledger)
    else:
        assert pin(ledger, True) == pins['ledger'] and pin(ledger/'predecessor.json') == pins['link']
        link = json.loads((ledger/'predecessor.json').read_bytes())
        assert (link['runId'], link['ownerPid'], link['predecessor']) == (run, os.getppid(), prior)
    assert os.path.lexists(barrier) == (action == 'verify')


def sync(directory):
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def move(source, dest, flags):
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    if rename(bytes(source), bytes(dest), flags):
        raise OSError(ctypes.get_errno(), 'History claim handoff failed')
    sync(source.parent)
    sync(dest.parent)


check()
if action in ('check', 'exchange'):
    assert pin(outer) == pins['outer'] and pin(inner) == pins['inner']
    if action == 'check':
        sys.exit(0)
    assert pin(saved_outer) == pins['next'] and not os.path.lexists(saved_inner)
    owner = json.loads(saved_outer.read_bytes())
    assert (owner['operation'], owner['runId'], owner['pid']) == ('history-recovery', run, os.getppid())
    move(inner, saved_inner, 4)  # RENAME_EXCL. The predecessor still holds the outer claim.
    check()
    assert not os.path.lexists(inner) and pin(saved_inner) == pins['inner']
    assert pin(outer) == pins['outer'] and pin(saved_outer) == pins['next']
    move(saved_outer, outer, 2)  # RENAME_SWAP. A live claim is present at every step.
    check()
assert pin(outer) == pins['next'] and not os.path.lexists(inner)
assert pin(saved_outer) == pins['outer'] and pin(saved_inner) == pins['inner']
