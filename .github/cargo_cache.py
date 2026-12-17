"""Drop superseded dependency pairs from a successful native Cargo cache save."""

import json
import os
from pathlib import Path
import re
import sys

# A crate can have several active versions and feature sets. Keep every hash
# that Cargo reports, even when it reports only one file of the pair.
LIB = re.compile(r"lib(\w+)-([0-9a-f]{16})\.(rlib|rmeta)", re.ASCII)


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
    active = {}
    protected = set()
    final = False
    for message in messages:
        reason = message["reason"]
        if reason == "build-script-executed":
            protected.add(checked(message["out_dir"]))
        elif reason == "compiler-artifact":
            files = message["filenames"]
            if not isinstance(files, list) or not files or type(message["fresh"]) is not bool:
                raise ValueError("invalid artifact")
            for name in files:
                path = checked(name)
                if path.parent.name in ("release", "release-client"):
                    final = True
                match = LIB.fullmatch(path.name)
                if match and path.parent.name == "deps":
                    active.setdefault(path.parent, {}).setdefault(match[1], set()).add(match[2])
        elif reason != "compiler-message":
            raise ValueError("unknown Cargo message")
    if not final or not active:
        raise ValueError("incomplete artifact list")

    remove = []
    for deps, crates in active.items():
        # Look only in host and target profile directories. Never descend into
        # build scripts' output, fingerprints or procedural macro directories.
        parts = deps.relative_to(root).parts
        if len(parts) not in (2, 3) or parts[-2] not in ("release", "release-client"):
            continue
        if any(deps.is_relative_to(out) or out.is_relative_to(deps) for out in protected):
            continue
        for lib in deps.iterdir():
            match = LIB.fullmatch(lib.name)
            if not match or match[3] != "rlib":
                continue
            hashes = crates.get(match[1])
            if not hashes or match[2] in hashes:
                continue
            meta = lib.with_suffix(".rmeta")
            if lib.is_file() and meta.is_file():
                remove.extend((checked(lib), checked(meta)))
    return remove


def trim(target, part):
    parent = target / "native"
    root = parent / part
    if root.parent != parent or not re.fullmatch(r"shell(-station)?|(mesh|rescue)-(linux|win32)-(x64|arm64)", part):
        raise ValueError("invalid native part")
    reports = list(parent.glob(f"{part}.*.jsonl"))
    # No build (a prebuilt part), or several invocations with different graphs.
    if len(reports) != 1:
        return
    try:
        files = candidates(root, reports[0].read_bytes())
        for path in files:
            path.unlink()
        print(f"{part}: removed {len(files)} superseded Cargo files")
    except (OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        print(f"{part}: skipped Cargo cache cleanup ({error})", file=sys.stderr)


if __name__ == "__main__":
    for name in sys.argv[1:]:
        try:
            trim(Path(os.environ["CARGO_TARGET_DIR"]), name)
        except (KeyError, ValueError, OSError, RuntimeError) as error:
            print(f"{name}: skipped Cargo cache cleanup ({error})", file=sys.stderr)
