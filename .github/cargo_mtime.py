"""Carry the repository's Cargo path-source mtimes with a native Cargo target cache.

actions/checkout gives every file the time of the checkout, so a restored target
finds each path crate (vendor/*, libs/mesh-transport, the part's own crate) older
than its sources and Cargo rebuilds them and all that depend on them. `record`
writes, inside the cached target, the SHA-256 and mtime of each tracked source a
successful build read; `restore` gives a source its recorded mtime back only when
its bytes are the recorded ones. Anything else (no manifest, a bad one, a changed,
new, symlinked or escaping file) keeps the checkout's time: Cargo rebuilds it.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

NAME = ".source-mtimes.json"
PART = re.compile(r"shell(-station|-apple-(station|(darwin|ios|ios-sim)-arm64))?|(mesh|rescue)-(darwin-arm64|(linux|win32)-(x64|arm64))")


def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def inside(repo, rel):
    """The regular, non-symlinked file `rel` names inside `repo`, or None."""
    if not isinstance(rel, str) or not rel or rel.startswith("/") or "\\" in rel:
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    path = repo.joinpath(*parts)
    try:
        if path.resolve(strict=True) != path or not path.is_file():
            return None
    except OSError:
        return None
    return path


def dep_files(root):
    """Every file a rustc dep-info under the target names (sources, include_str!, #[path])."""
    out = set()
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d != "incremental"]
        for name in files:
            if not name.endswith(".d"):
                continue
            try:
                text = Path(dirpath, name).read_text(errors="replace")
            except OSError:
                continue
            for line in text.splitlines():
                if line.startswith("#") or ":" not in line:
                    continue
                _, _, deps = line.partition(": ")
                for dep in re.split(r"(?<!\\) ", deps):
                    if dep:
                        out.add(dep.replace("\\ ", " "))
    return out


def record(repo, root, report):
    messages = [json.loads(line) for line in report.read_bytes().splitlines()]
    if not messages or messages[-1] != {"reason": "build-finished", "success": True}:
        raise ValueError("no successful build")
    dirs = set()
    for m in messages:
        pid = m.get("package_id", "") if m.get("reason") == "compiler-artifact" else ""
        # Path packages only (registry and git sources are fingerprinted by version / revision).
        if pid.startswith("path+file://"):
            d = Path(m["manifest_path"]).parent.resolve()
            if d.is_relative_to(repo):
                dirs.add(d.relative_to(repo).as_posix())
    tracked = set()
    if dirs:
        out = subprocess.run(["git", "-C", str(repo), "ls-files", "-z", "--", *sorted(dirs)], check=True, capture_output=True).stdout
        tracked.update(p for p in out.decode().split("\0") if p)
    for dep in dep_files(root):
        p = Path(dep)
        if p.is_absolute():
            try:
                p = p.resolve()
            except OSError:
                continue
            if p.is_relative_to(repo):
                tracked.add(p.relative_to(repo).as_posix())
    files = {}
    for rel in sorted(tracked):
        path = inside(repo, rel)
        if path is None:
            continue
        files[rel] = [digest(path), path.stat().st_mtime_ns]
    tmp = root / (NAME + ".tmp")
    tmp.write_text(json.dumps({"v": 1, "files": files}, separators=(",", ":")))
    tmp.replace(root / NAME)
    return len(files)


def restore(repo, root):
    data = json.loads((root / NAME).read_text())
    if not isinstance(data, dict) or data.get("v") != 1 or not isinstance(data.get("files"), dict):
        raise ValueError("bad manifest")
    entries = data["files"].items()
    # The whole manifest is checked before any file is touched: a bad one changes nothing.
    for rel, entry in entries:
        if not (isinstance(rel, str) and isinstance(entry, list) and len(entry) == 2
                and isinstance(entry[0], str) and re.fullmatch(r"[0-9a-f]{64}", entry[0])
                and type(entry[1]) is int and entry[1] > 0):
            raise ValueError("bad manifest entry")
    kept = changed = 0
    utime_kw = {"follow_symlinks": False} if os.utime in os.supports_follow_symlinks else {}
    for rel, (sha, mtime) in entries:
        path = inside(repo, rel)
        if path is None or digest(path) != sha:
            changed += 1
            continue
        os.utime(path, ns=(mtime, mtime), **utime_kw)
        kept += 1
    return kept, changed


def main(argv):
    mode, parts = argv[0], argv[1:]
    repo = Path(subprocess.run(["git", "rev-parse", "--show-toplevel"], check=True, capture_output=True, text=True).stdout.strip()).resolve()
    if mode == "crate-record":
        root, report = Path(parts[0]).resolve(), Path(parts[1]).resolve()
        try:
            print(f"{parts[0]}: recorded {record(repo, root, report)} source mtimes")
        except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError) as error:
            print(f"{parts[0]}: crate-record skipped ({error})", file=sys.stderr)
        return
    if mode == "crate-restore":
        for raw in parts:
            root = Path(raw).resolve()
            try:
                kept, changed = restore(repo, root)
                print(f"{raw}: restored {kept} source mtimes, {changed} changed or gone (left to Cargo)")
            except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError) as error:
                print(f"{raw}: crate-restore skipped ({error})", file=sys.stderr)
        return
    native = Path(os.environ["CARGO_TARGET_DIR"]).resolve() / "native"
    for part in parts:
        try:
            if not PART.fullmatch(part):
                raise ValueError("invalid native part")
            root = native / part
            if mode == "record":
                reports = list(native.glob(f"{part}.*.jsonl"))
                if len(reports) != 1:
                    raise ValueError(f"{len(reports)} Cargo reports")
                print(f"{part}: recorded {record(repo, root, reports[0])} source mtimes")
            elif mode == "restore":
                kept, changed = restore(repo, root)
                print(f"{part}: restored {kept} source mtimes, {changed} changed or gone (left to Cargo)")
            else:
                raise ValueError(f"unknown mode {mode}")
        except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError) as error:
            # Fail closed: every source keeps the checkout's time and Cargo rebuilds what it must.
            print(f"{part}: {mode} skipped ({error})", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1:])
