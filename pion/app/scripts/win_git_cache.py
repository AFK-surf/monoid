"""Split the Windows Pion git cache on the same volume as pionc's checkouts."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import tomllib

INVAR = "https://github.com/AFK-surf/invar.git"
LOCKS = ("pion/app/pion.lock", "pion/ui/pion.lock")


def pins(locks=LOCKS):
    # The app's checkout includes the SDK. A UI-only rev need not have it.
    sdk, revs, other = set(), set(), set()
    for i, path in enumerate(locks):
        for p in tomllib.loads(Path(path).read_text(encoding="utf-8"))["package"]:
            if "git" not in p:
                continue
            rev = p["rev"]
            if not re.fullmatch("[0-9a-f]{40}", rev):
                raise ValueError(f"invalid git revision in {path}")
            if p["git"] == INVAR:
                revs.add(rev)
                if i == 0:
                    sdk.add(rev)
            else:
                other.add((p["git"], rev, p.get("subdir", "")))
    if not sdk or revs.intersection(item[1] for item in other):
        raise ValueError("missing or ambiguous Invar checkout")
    return sorted(sdk), sorted(revs), sorted(other)


def keys(locks=LOCKS):
    sdk, revs, other = pins(locks)
    for name, inputs in (("invar", [sdk, revs]), ("deps", other)):
        digest = hashlib.sha256(json.dumps(inputs).encode()).hexdigest()
        print(f"{name}={digest}")


def move(root, split, locks=LOCKS):
    sdk, revs, _ = pins(locks)
    stage = root / "win-invar" / "checkouts"
    live = root / "git" / "checkouts"
    src, dst = (live, stage) if split else (stage, live)
    dst.mkdir(parents=True, exist_ok=True)
    paths = []
    for rev in revs:
        tree = src / rev
        if not tree.is_dir() or tree.is_symlink():
            raise ValueError(f"missing checkout {tree}")
        if rev in sdk:
            base = tree / "packages/host/native/webview2"
            if not any(all((p / arch / "WebView2LoaderStatic.lib").is_file() for arch in ("x64", "arm64"))
                       and (p / "include/WebView2.h").is_file() for p in base.glob("*/build/native")):
                raise ValueError(f"missing WebView2 SDK in {tree}")
        paths.append(tree)
        marker = src / (rev + ".ro")
        if marker.exists():
            paths.append(marker)
    for path in paths:
        if (dst / path.name).exists():
            raise FileExistsError(dst / path.name)
    for path in paths:
        path.rename(dst / path.name)


def start(temp, bash):
    # The next Actions step has a different shell. Keep a native process ID and a
    # success marker so it can also tell how a child that already exited ended.
    (temp / "invar.ok").unlink(missing_ok=True)
    with (temp / "invar.log").open("wb") as log:
        proc = subprocess.Popen([
            bash, "-ec", '''
            if command -v cygpath >/dev/null 2>&1; then
              ENSURE_WIN_UNZIP_DIR="$(cygpath -u "$RUNNER_TEMP")/invar-shim"
            else
              ENSURE_WIN_UNZIP_DIR="$RUNNER_TEMP/invar-shim"
            fi
            export ENSURE_WIN_UNZIP_DIR ENSURE_WIN_UNZIP_NO_GITHUB_PATH=1
            . .github/ensure-win-unzip.sh
            export PATH="$ENSURE_WIN_UNZIP_DIR:$PATH"
            bash pion/app/scripts/pion_git_checkouts.sh --repo "$1" --webview2 "$2" \
              "$HOME/.cache/pion/win-invar" "$RUNNER_TEMP/git-mirrors" "$2" "$3"
            echo "Phase Windows Invar and SDK: ${SECONDS}s"
            touch "$RUNNER_TEMP/invar.ok"
            ''', "invar", INVAR, *LOCKS,
        ], stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
    (temp / "invar.pid").write_text(str(proc.pid), encoding="ascii")


def join(temp):
    import _winapi

    started = time.monotonic()
    pid = int((temp / "invar.pid").read_text(encoding="ascii"))
    try:
        handle = _winapi.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    except OSError as exc:
        if exc.winerror != 87:  # Process already exited.
            raise
    else:
        try:
            _winapi.WaitForSingleObject(handle, _winapi.INFINITE)
        finally:
            _winapi.CloseHandle(handle)
    print((temp / "invar.log").read_text(encoding="utf-8", errors="replace"))
    print(f"Phase Windows wait for Invar: {time.monotonic() - started:.3f}s")
    if not (temp / "invar.ok").is_file():
        raise SystemExit("Invar checkout or SDK preparation failed")


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "keys":
        keys()
    elif command == "start":
        start(Path(os.environ["RUNNER_TEMP"]), sys.argv[2])
    elif command in ("publish", "split", "join"):
        if command == "join":
            join(Path(os.environ["RUNNER_TEMP"]))
        move(Path.home() / ".cache/pion", command == "split")
    else:
        raise SystemExit(f"unknown command {command}")
