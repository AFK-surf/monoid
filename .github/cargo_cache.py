"""Keep only the units a successful Cargo build used in a native Cargo target cache, and pack/unpack it.

Cargo names each unit it builds by a 16-hex-digit hash, the same across the unit's outputs (`deps/libiroh-<hash>.rlib`,
`.rmeta`, a proc macro's `.so`), its build script's directory (`build/ring-<hash>/`) and its fingerprint
(`.fingerprint/ring-<hash>/`). A target restored by prefix and built again keeps the units of every earlier Cargo.lock,
vendor/ tree and feature set beside the current ones: main's mesh-linux-x64 target saved 290.8 MB where a clean build of
the same inputs saves 157.7 MB (2026-12-18). Cargo looks up only the units of the graph it builds, so every entry of a
profile's deps/, build/ and .fingerprint/ whose hash the build's own report does not name goes. Nothing goes unless the
report is one whole successful build that names its final product and at least one unit, and no entry to delete is a
link or outside the target.

`pack` stores a target directory as one sorted `tar | zstd -T0 -9 --long=27` archive (`cargo-cache.tar.zst`) inside
the same cache path so `libfoo-<hash>.rlib` and `libfoo-<hash>.rmeta` sit adjacent in the stream and zstd deduplicates
the embedded `.rmeta` payload and cross-crate bitcode. `unpack` extracts that archive back into the target directory
and removes it; a raw directory without the archive (such as a `v3` fallback) is left untouched. Missing `zstd` fails
open (leaves the raw directory on `pack`; removes the archive on `unpack` so Cargo cold-builds cleanly).
"""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

# A unit's file or directory: <name>-<16 hex>[.<extensions>] (libiroh-….rlib, iroh-….d, ring-…, foo-….dll.a).
UNIT = re.compile(r".+-([0-9a-f]{16})(?:\.[^/]+)?", re.ASCII)
HASH = re.compile(r"-([0-9a-f]{16})(?=\.|$)", re.ASCII)
PART = re.compile(r"shell(-station|-apple-(station|(darwin|ios|ios-sim)-arm64))?|(mesh|rescue)-(darwin-arm64|(linux|win32)-(x64|arm64))")
PROFILES = ("release", "release-client")
KINDS = ("deps", "build", ".fingerprint")
ARCHIVE = "cargo-cache.tar.zst"
ZSTD_PACK_ARGS = ("-T0", "-9", "--long=27", "-c")
ZSTD_UNPACK_ARGS = ("-d", "--long=27", "-c")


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


def native_root(target, part):
    if not PART.fullmatch(part):
        raise ValueError("invalid native part")
    target = Path(target).resolve()
    parent = target / "native"
    root = parent / part
    if ".." in target.parts or not target.is_absolute() or root.parent != parent:
        raise ValueError("invalid target directory")
    return parent, root


def trim(target, part):
    parent, root = native_root(target, part)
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


def find_tar():
    return shutil.which("gtar") or shutil.which("tar")


def tar_no_recurse_flag(tar_bin):
    try:
        out = subprocess.run([tar_bin, "--version"], capture_output=True, text=True).stdout
    except OSError:
        return None
    if "GNU tar" in out:
        return "--no-recursion"
    if "bsdtar" in out:
        return "-n"
    return None


def clear_dir(root, keep=None):
    with os.scandir(root) as it:
        for entry in it:
            if keep is not None and entry.name == keep:
                continue
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.path)
            else:
                os.unlink(entry.path)


def collect_entries(root, include_empty_dirs):
    entries = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        rel_dir = os.path.relpath(dirpath, root)
        sub_dirs = []
        for name in dirnames:
            full = os.path.join(dirpath, name)
            # Symlinked directories appear in dirnames when followlinks=False; archive them as links, not trees.
            if os.path.islink(full):
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                entries.append(rel)
            else:
                sub_dirs.append(name)
        dirnames[:] = sorted(sub_dirs)
        for name in filenames:
            if rel_dir == "." and name == ARCHIVE:
                continue
            rel = os.path.relpath(os.path.join(dirpath, name), root).replace(os.sep, "/")
            entries.append(rel)
        if include_empty_dirs and rel_dir != "." and not dirnames and not filenames:
            entries.append(rel_dir.replace(os.sep, "/"))
    entries.sort()
    return entries


def pack(target, part):
    _, root = native_root(target, part)
    if root.is_symlink() or not root.is_dir():
        return
    archive = root / ARCHIVE
    with os.scandir(root) as it:
        names = [e.name for e in it]
    if not names or names == [ARCHIVE]:
        return
    zstd_bin = shutil.which("zstd")
    tar_bin = find_tar()
    if not zstd_bin or not tar_bin:
        print(f"{part}: skipped Cargo cache pack (missing zstd or tar; saving raw dir)", file=sys.stderr)
        return
    no_recurse = tar_no_recurse_flag(tar_bin)
    entries = collect_entries(root, include_empty_dirs=no_recurse is not None)
    if not entries:
        return
    t0 = time.monotonic()
    raw_bytes = 0
    for rel in entries:
        full = root / rel
        if not full.is_symlink() and full.is_file():
            raw_bytes += full.stat().st_size
    list_fd, list_path = tempfile.mkstemp(dir=root.parent, prefix=f".{part}.", suffix=".list")
    tmp_fd, tmp_path = tempfile.mkstemp(dir=root.parent, prefix=f".{part}.", suffix=".tar.zst.tmp")
    os.close(tmp_fd)
    replaced = False
    try:
        with os.fdopen(list_fd, "wb") as lf:
            for rel in entries:
                lf.write(rel.encode("utf-8") + b"\0")
        tar_cmd = [tar_bin, "-C", str(root)]
        if no_recurse is not None:
            tar_cmd.append(no_recurse)
        tar_cmd.extend(["--null", "-T", list_path, "-cf", "-"])
        with open(tmp_path, "wb") as out_f:
            t_proc = subprocess.Popen(tar_cmd, stdout=subprocess.PIPE)
            try:
                z_proc = subprocess.Popen([zstd_bin, *ZSTD_PACK_ARGS], stdin=t_proc.stdout, stdout=out_f)
            except BaseException:
                t_proc.stdout.close()
                t_proc.kill()
                t_proc.wait()
                raise
            t_proc.stdout.close()
            rc_z = z_proc.wait()
            rc_t = t_proc.wait()
        out_size = os.path.getsize(tmp_path)
        if rc_t != 0 or rc_z != 0 or out_size == 0:
            raise RuntimeError(f"tar rc={rc_t}, zstd rc={rc_z}, size={out_size}")
        os.replace(tmp_path, archive)
        replaced = True
        clear_dir(root, keep=ARCHIVE)
        dt = time.monotonic() - t0
        print(
            f"{part}: packed {len(entries)} entries ({raw_bytes / 1048576:.1f} MiB -> "
            f"{out_size / 1048576:.1f} MiB {ARCHIVE}) in {dt:.2f}s"
        )
    except (OSError, RuntimeError, ValueError) as error:
        if replaced:
            try:
                archive.unlink()
            except OSError:
                pass
        print(f"{part}: skipped Cargo cache pack ({error})", file=sys.stderr)
    finally:
        for p in (list_path, tmp_path):
            if os.path.exists(p):
                try:
                    os.unlink(p)
                except OSError:
                    pass


def unpack(target, part):
    _, root = native_root(target, part)
    if root.is_symlink() or not root.is_dir():
        return
    archive = root / ARCHIVE
    if archive.is_symlink():
        archive.unlink()
        print(f"{part}: removed symlinked {ARCHIVE}", file=sys.stderr)
        return
    if not archive.is_file():
        return
    zstd_bin = shutil.which("zstd")
    tar_bin = find_tar()
    if not zstd_bin or not tar_bin:
        clear_dir(root)
        print(f"{part}: removed {ARCHIVE} (missing zstd or tar; falling back to cold build)", file=sys.stderr)
        return
    if archive.stat().st_size == 0:
        clear_dir(root)
        print(f"{part}: removed empty {ARCHIVE} (falling back to cold build)", file=sys.stderr)
        return
    t0 = time.monotonic()
    arch_size = archive.stat().st_size
    try:
        z_proc = subprocess.Popen([zstd_bin, *ZSTD_UNPACK_ARGS, str(archive)], stdout=subprocess.PIPE)
        try:
            t_proc = subprocess.Popen([tar_bin, "-C", str(root), "-xf", "-"], stdin=z_proc.stdout)
        except BaseException:
            z_proc.stdout.close()
            z_proc.kill()
            z_proc.wait()
            raise
        z_proc.stdout.close()
        rc_t = t_proc.wait()
        rc_z = z_proc.wait()
        if rc_z != 0 or rc_t != 0:
            raise RuntimeError(f"zstd rc={rc_z}, tar rc={rc_t}")
        archive.unlink()
        dt = time.monotonic() - t0
        print(f"{part}: unpacked {ARCHIVE} ({arch_size / 1048576:.1f} MiB) in {dt:.2f}s")
    except (OSError, RuntimeError, ValueError) as error:
        clear_dir(root)
        print(f"{part}: cleared corrupt {ARCHIVE} ({error}; falling back to cold build)", file=sys.stderr)


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] in ("trim", "pack", "unpack"):
        mode, names = args[0], args[1:]
    else:
        mode, names = "trim", args
    fn = {"trim": trim, "pack": pack, "unpack": unpack}[mode]
    for name in names:
        try:
            fn(Path(os.environ["CARGO_TARGET_DIR"]), name)
        except (KeyError, ValueError, OSError, RuntimeError) as error:
            print(f"{name}: skipped Cargo cache {mode} ({error})", file=sys.stderr)
