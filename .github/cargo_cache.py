"""Keep only the units a successful Cargo build used in a native Cargo target cache before it is saved.

Cargo names each unit it builds by a 16-hex-digit hash, the same across the unit's outputs (`deps/libiroh-<hash>.rlib`,
`.rmeta`, a proc macro's `.so`), its build script's directory (`build/ring-<hash>/`) and its fingerprint
(`.fingerprint/ring-<hash>/`). A target restored by prefix and built again keeps the units of every earlier Cargo.lock,
vendor/ tree and feature set beside the current ones: main's mesh-linux-x64 target saved 290.8 MB where a clean build of
the same inputs saves 157.7 MB (2026-12-18). Cargo looks up only the units of the graph it builds, so every entry of a
profile's deps/, build/ and .fingerprint/ whose hash the build's own report does not name goes. Nothing goes unless the
report is one whole successful build that names its final product and at least one unit, and no entry to delete is a
link or outside the target.
"""

import json
import os
from pathlib import Path
import re
import shutil
import sys

# A unit's file or directory: <name>-<16 hex>[.<extensions>] (libiroh-….rlib, iroh-….d, ring-…, foo-….dll.a).
UNIT = re.compile(r".+-([0-9a-f]{16})(?:\.[^/]+)?", re.ASCII)
HASH = re.compile(r"-([0-9a-f]{16})(?=\.|$)", re.ASCII)
PROFILES = ("release", "release-client")
KINDS = ("deps", "build", ".fingerprint")


def candidates(root, report):
    if ".." in root.parts or not root.is_absolute() or root.resolve(strict=True) != root:
        raise ValueError("invalid target directory")

    def checked(name):
        path = Path(name)
        if ".." in path.parts or not path.is_relative_to(root) or path.resolve(strict=True) != path:
            raise ValueError("unexpected Cargo output path")
        return path

    if not report.endswith(b"\n"):
        raise ValueError("incomplete Cargo report")
    messages = [json.loads(line) for line in report.splitlines()]
    if not messages or messages.pop() != {"reason": "build-finished", "success": True}:
        raise ValueError("no successful build")
    keep = set()
    final = False
    for message in messages:
        reason = message["reason"]
        if reason == "build-script-executed":
            names = [message["out_dir"]]
        elif reason == "compiler-artifact":
            names = message["filenames"]
            if not isinstance(names, list) or not names or type(message["fresh"]) is not bool:
                raise ValueError("invalid artifact")
            if message.get("executable"):
                names = [*names, message["executable"]]
        elif reason == "compiler-message":
            continue
        else:
            raise ValueError("unknown Cargo message")
        for name in names:
            path = checked(name)
            if path.parent.name in PROFILES:
                final = True
            for part in path.relative_to(root).parts:
                keep.update(HASH.findall(part))
    if not final or not keep:
        raise ValueError("incomplete artifact list")

    # The host's and the target's profile directories alone (<root>/<profile>, <root>/<triple>/<profile>).
    dirs = [root, *(d for d in root.iterdir() if d.is_dir() and not d.is_symlink() and d.name not in PROFILES)]
    remove = []
    for kind in (d / profile / kind for d in dirs for profile in PROFILES for kind in KINDS):
        if kind.is_symlink() or not kind.is_dir():
            continue
        checked(kind)
        for entry in kind.iterdir():
            match = UNIT.fullmatch(entry.name)
            if not match or match[1] in keep:
                continue
            if entry.is_symlink():
                raise ValueError("link among Cargo outputs")
            remove.append(checked(entry))
    return remove


def trim(target, part):
    parent = target / "native"
    root = parent / part
    if root.parent != parent or not re.fullmatch(r"shell(-station|-apple-(darwin|ios|ios-sim)-arm64)?|(mesh|rescue)-(linux|win32)-(x64|arm64)", part):
        raise ValueError("invalid native part")
    reports = list(parent.glob(f"{part}.*.jsonl"))
    # No build (a prebuilt part), or several invocations with different graphs.
    if len(reports) != 1:
        return
    try:
        entries = candidates(root, reports[0].read_bytes())
        for path in entries:
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()
        print(f"{part}: removed {len(entries)} Cargo outputs of units the build did not use")
    except (OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        print(f"{part}: skipped Cargo cache cleanup ({error})", file=sys.stderr)


if __name__ == "__main__":
    for name in sys.argv[1:]:
        try:
            trim(Path(os.environ["CARGO_TARGET_DIR"]), name)
        except (KeyError, ValueError, OSError, RuntimeError) as error:
            print(f"{name}: skipped Cargo cache cleanup ({error})", file=sys.stderr)
