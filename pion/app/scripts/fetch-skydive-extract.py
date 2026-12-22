#!/usr/bin/env python3
"""Validate and selectively extract pinned Skydive helper binaries (fail-closed).

Rejects path traversal (`..`), absolute paths, Windows drive prefixes, backslashes,
null bytes, symlinks, hardlinks, devices/FIFOs/non-regular entries, and duplicate
target members. Only writes the exact requested host binary and RTC library into
`dest_dir` with mode 0755.
"""

import os
import posixpath
import re
import stat
import sys
import tarfile
import zipfile

DRIVE_RE = re.compile(r"^[A-Za-z]:")


def validate_member_name(name: str) -> str:
    if not name or "\x00" in name:
        raise ValueError(f"invalid archive member name: {name!r}")
    if "\\" in name:
        raise ValueError(f"backslash in archive member name: {name!r}")
    if name.startswith("/") or DRIVE_RE.match(name):
        raise ValueError(f"absolute archive member path: {name!r}")
    parts = [p for p in name.split("/") if p]
    if any(p == ".." for p in parts):
        raise ValueError(f"path traversal in archive member name: {name!r}")
    if not parts:
        raise ValueError(f"empty archive member path: {name!r}")
    return posixpath.basename(parts[-1])


def write_binary(dest_dir: str, filename: str, data: bytes) -> None:
    out_path = os.path.join(dest_dir, filename)
    tmp_path = out_path + f".tmp.{os.getpid()}"
    try:
        with open(tmp_path, "wb") as f:
            f.write(data)
        os.chmod(tmp_path, 0o755)
        os.replace(tmp_path, out_path)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise


def extract_tar_gz(archive: str, want: set[str], dest_dir: str) -> None:
    picked: dict[str, tarfile.TarInfo] = {}
    with tarfile.open(archive, "r:gz") as tf:
        members = tf.getmembers()
        for m in members:
            if m.name in (".", "./"):
                continue
            base = validate_member_name(m.name)
            if m.issym() or m.islnk() or m.ischr() or m.isblk() or m.isfifo():
                raise ValueError(f"disallowed non-regular tar entry: {m.name!r}")
            if m.isdir():
                continue
            if not m.isreg():
                raise ValueError(f"disallowed tar entry type for: {m.name!r}")
            if base in want:
                if base in picked:
                    raise ValueError(f"duplicate target member in archive: {base!r}")
                picked[base] = m
        missing = sorted(want - set(picked.keys()))
        if missing:
            raise ValueError(f"archive missing required file(s): {', '.join(missing)}")
        for target_name in sorted(want):
            src = tf.extractfile(picked[target_name])
            if src is None:
                raise ValueError(f"could not read regular tar entry: {target_name!r}")
            with src:
                write_binary(dest_dir, target_name, src.read())


def extract_zip(archive: str, want: set[str], dest_dir: str) -> None:
    picked: dict[str, zipfile.ZipInfo] = {}
    with zipfile.ZipFile(archive, "r") as zf:
        for info in zf.infolist():
            if info.filename in (".", "./"):
                continue
            base = validate_member_name(info.filename)
            unix_type = (info.external_attr >> 16) & 0o170000
            if unix_type != 0 and unix_type not in (stat.S_IFREG, stat.S_IFDIR):
                raise ValueError(f"disallowed non-regular zip entry: {info.filename!r}")
            if info.is_dir() or unix_type == stat.S_IFDIR:
                continue
            if base in want:
                if base in picked:
                    raise ValueError(f"duplicate target member in archive: {base!r}")
                picked[base] = info
        missing = sorted(want - set(picked.keys()))
        if missing:
            raise ValueError(f"archive missing required file(s): {', '.join(missing)}")
        for target_name in sorted(want):
            with zf.open(picked[target_name], "r") as src:
                write_binary(dest_dir, target_name, src.read())


def main() -> int:
    if len(sys.argv) != 5:
        print(
            "usage: fetch-skydive-extract.py <archive> <host-bin> <rtc-lib> <dest-dir>",
            file=sys.stderr,
        )
        return 2
    archive, host_bin, rtc_lib, dest_dir = sys.argv[1:5]
    if os.path.basename(host_bin) != host_bin or os.path.basename(rtc_lib) != rtc_lib:
        print("fetch-skydive-extract.py: target binary names must be basenames", file=sys.stderr)
        return 2
    os.makedirs(dest_dir, exist_ok=True)
    want = {host_bin, rtc_lib}
    try:
        if archive.endswith(".tar.gz"):
            extract_tar_gz(archive, want, dest_dir)
        elif archive.endswith(".zip"):
            extract_zip(archive, want, dest_dir)
        else:
            raise ValueError(f"unsupported archive format: {archive!r}")
    except Exception as exc:
        print(f"fetch-skydive-extract.py: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
