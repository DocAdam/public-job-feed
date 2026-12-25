#!/usr/bin/env python3
"""Keep the schedule lock on exec. Only the kernel releases a dead holder."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import stat
import sys


def main():
    os.umask(0o077)
    root = Path(__file__).resolve().parent.parent
    os.chdir(root)
    profile = root / ".gdj-daily.json"
    if not profile.is_file() or profile.is_symlink():
        raise RuntimeError("Daily operation is disabled. Check the supervised profile.")
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node is unavailable.")
    fd = os.open(root / ".gdj-daily.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("Unsafe schedule lock.")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print(json.dumps(dict(state="DEFERRED", detail="Daily operation in progress.")))
        return 75
    os.set_inheritable(fd, True)
    env = {k: v for k, v in os.environ.items() if not k.startswith(
        ("PJF_", "FEED_", "NODE_", "GIT_", "DYLD_", "LD_")) and k not in ("BASH_ENV", "ENV")}
    env.update(TZ="America/Chicago", GIT_OPTIONAL_LOCKS="0", NODE_DISABLE_COMPILE_CACHE="1")
    os.execve(node, [node, "src/scripts/gdj-daily.js", str(fd), *sys.argv[1:]], env)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(json.dumps(dict(state="FAILED", detail=str(exc))), file=sys.stderr)
        sys.exit(1)
