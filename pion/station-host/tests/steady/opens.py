"""Count opens of the private fixture's files and directories, without tracing the host."""
import ctypes
import json
import os
import select
import struct
import sys

libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
if fd < 0:
    raise OSError(ctypes.get_errno(), "inotify_init1")
# Include close events too, so successive reads don't coalesce into one IN_OPEN.
OPEN, CLOSE, MOVE_SELF, DELETE_SELF, OVERFLOW, IGNORED = 32, 24, 2048, 1024, 16384, 32768
paths = {}
counts = {}


def watch(name, path):
    wd = libc.inotify_add_watch(fd, os.fsencode(path), OPEN | CLOSE | MOVE_SELF | DELETE_SELF)
    if wd < 0:
        raise OSError(ctypes.get_errno(), path)
    paths[wd] = name
    counts[name] = 0


def drain():
    while True:
        try:
            events = os.read(fd, 65536)
        except BlockingIOError:
            break
        i = 0
        while i < len(events):
            wd, mask, _, size = struct.unpack_from("iIII", events, i)
            if mask & (OVERFLOW | IGNORED | MOVE_SELF | DELETE_SELF):
                raise RuntimeError(f"unreliable watch {wd}, mask {mask}")
            if not size and mask & OPEN:
                counts[paths[wd]] += 1
            i += 16 + size


# `root config` (the incoming directory and config.json), then any `--watch name=path` more.
args = sys.argv[1:]
plain = []
named = []
while args:
    arg = args.pop(0)
    if arg == "--watch":
        if not args or "=" not in args[0]:
            raise SystemExit("usage: opens.py [root config] [--watch name=path ...]")
        named.append(args.pop(0).split("=", 1))
    else:
        plain.append(arg)
if len(plain) not in (0, 2) or not (plain or named):
    raise SystemExit("usage: opens.py [root config] [--watch name=path ...]")
if plain:
    watch("directory", plain[0])
    watch("config", plain[1])
for name, path in named:
    watch(name, path)
print("ready", flush=True)
while True:
    ready, _, _ = select.select([fd, sys.stdin], [], [])
    if fd in ready:
        drain()
    if sys.stdin in ready:
        cmd = sys.stdin.readline()
        if not cmd:
            break
        drain()
        print(json.dumps(counts), flush=True)
