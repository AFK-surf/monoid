#!/usr/bin/env python3
"""Compute a deterministic 16-hex cache key suffix for `core.wasm` (`core_runtime` wasm32)."""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ci_src_hash

_PATH_RE = re.compile(r'path\s*=\s*"([^"]+)"')


def _is_wasm_dep_section(header: str) -> bool:
    return (
        header in ("[dependencies]", "[target.wasm32.dependencies]")
        or header.startswith("[dependencies.")
        or header.startswith("[target.wasm32.dependencies.")
    )


def package_closure(root_pkg: str, *, rev: str, cwd: Path | str | None = None) -> list[str]:
    seen: set[str] = set()
    stack = [root_pkg.replace("\\", "/").rstrip("/")]
    while stack:
        pkg = stack.pop()
        if pkg in seen:
            continue
        seen.add(pkg)
        toml_text = subprocess.check_output(
            ["git", "-c", "core.quotepath=false", "show", f"{rev}:{pkg}/pion.toml"],
            cwd=cwd,
            text=True,
        )
        in_dep = False
        for raw_line in toml_text.splitlines():
            line = raw_line.split("#", 1)[0].strip()
            if not line:
                continue
            if line.startswith("["):
                in_dep = _is_wasm_dep_section(line)
                continue
            if in_dep:
                m = _PATH_RE.search(line)
                if m:
                    dep = os.path.normpath(os.path.join(pkg, m.group(1))).replace("\\", "/")
                    stack.append(dep)
    return sorted(seen)


def compute_core_wasm_hash(
    *,
    rev: str = "HEAD",
    root_pkg: str = "pion/client-core/packages/core_runtime",
    lock_file: str = "pion/client-core/pion.lock",
    build_script: str = "pion/app/scripts/build-stillfail.sh",
    cwd: Path | str | None = None,
) -> str:
    pkgs = package_closure(root_pkg, rev=rev, cwd=cwd)
    paths = [lock_file.replace("\\", "/"), build_script.replace("\\", "/")] + pkgs
    raw = subprocess.check_output(
        ["git", "-c", "core.quotepath=false", "ls-tree", "-r", "-z", rev, "--", *paths],
        cwd=cwd,
    )
    kept: list[tuple[bytes, bytes]] = []
    seen_lock = False
    seen_script = False
    for rec in raw.split(b"\0"):
        if not rec:
            continue
        meta, sep, path_b = rec.partition(b"\t")
        if not sep:
            raise ValueError(f"malformed git ls-tree record: {rec!r}")
        path_s = path_b.decode("utf-8", "surrogateescape")
        if path_s == lock_file:
            seen_lock = True
            kept.append((path_b, meta))
        elif path_s == build_script:
            seen_script = True
            kept.append((path_b, meta))
        elif ci_src_hash.should_include_path(path_s):
            kept.append((path_b, meta))
    if not seen_lock:
        raise ValueError(f"missing lock file in {rev}: {lock_file}")
    if not seen_script:
        raise ValueError(f"missing build script in {rev}: {build_script}")
    if not kept:
        raise ValueError("no entries remained after filtering core_runtime closure")
    kept.sort(key=lambda item: item[0])
    h = hashlib.sha256()
    for path_b, meta in kept:
        h.update(meta)
        h.update(b"\t")
        h.update(path_b)
        h.update(b"\0")
    return h.hexdigest()[:16]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compute core.wasm cache hash from core_runtime non-dev closure.")
    parser.add_argument("--rev", default="HEAD")
    parser.add_argument("--print-closure", action="store_true")
    args = parser.parse_args(argv)
    if args.print_closure:
        for pkg in package_closure("pion/client-core/packages/core_runtime", rev=args.rev):
            print(pkg)
        return 0
    sys.stdout.write(compute_core_wasm_hash(rev=args.rev) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
