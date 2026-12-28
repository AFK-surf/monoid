#!/usr/bin/env python3
"""Validate and selectively extract the pinned Skydive helper binary (fail-closed).

Rejects path traversal (`..`), absolute paths, Windows drive prefixes, backslashes,
null bytes, symlinks, hardlinks, devices/FIFOs/non-regular entries, and duplicate
target members. Writes the required host binary into `dest_dir` with mode 0755
and an optional notice file (e.g. `THIRD_PARTY_NOTICES`) with mode 0644.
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


def validate_target_name(name: str) -> bool:
    if not name or "\x00" in name or "/" in name or "\\" in name:
        return False
    if DRIVE_RE.match(name) or name in (".", ".."):
        return False
    return os.path.basename(name) == name


def write_file(dest_dir: str, filename: str, data: bytes, mode: int) -> None:
    out_path = os.path.join(dest_dir, filename)
    tmp_path = out_path + f".tmp.{os.getpid()}"
    try:
        with open(tmp_path, "wb") as f:
            f.write(data)
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, out_path)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise


def extract_tar_gz(archive: str, host_bin: str, notice_file: str | None, dest_dir: str) -> None:
    want = {host_bin}
    if notice_file is not None:
        want.add(notice_file)
    picked: dict[str, tarfile.TarInfo] = {}
    with tarfile.open(archive, "r:gz") as tf:
        for m in tf.getmembers():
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
        if host_bin not in picked:
            raise ValueError(f"archive missing required file: {host_bin}")
        src = tf.extractfile(picked[host_bin])
        if src is None:
            raise ValueError(f"could not read regular tar entry: {host_bin!r}")
        with src:
            host_data = src.read()
        if not host_data:
            raise ValueError(f"archive contains empty required file: {host_bin!r}")
        notice_data: bytes | None = None
        if notice_file is not None and notice_file in picked:
            nsrc = tf.extractfile(picked[notice_file])
            if nsrc is None:
                raise ValueError(f"could not read regular tar entry: {notice_file!r}")
            with nsrc:
                notice_data = nsrc.read()
        write_file(dest_dir, host_bin, host_data, 0o755)
        if notice_file is not None and notice_data:
            write_file(dest_dir, notice_file, notice_data, 0o644)


def extract_zip(archive: str, host_bin: str, notice_file: str | None, dest_dir: str) -> None:
    want = {host_bin}
    if notice_file is not None:
        want.add(notice_file)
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
        if host_bin not in picked:
            raise ValueError(f"archive missing required file: {host_bin}")
        with zf.open(picked[host_bin], "r") as src:
            host_data = src.read()
        if not host_data:
            raise ValueError(f"archive contains empty required file: {host_bin!r}")
        notice_data: bytes | None = None
        if notice_file is not None and notice_file in picked:
            with zf.open(picked[notice_file], "r") as nsrc:
                notice_data = nsrc.read()
        write_file(dest_dir, host_bin, host_data, 0o755)
        if notice_file is not None and notice_data:
            write_file(dest_dir, notice_file, notice_data, 0o644)


def main() -> int:
    if len(sys.argv) not in (4, 5):
        print(
            "usage: fetch-skydive-extract.py <archive> <host-bin> <dest-dir> [notice-file]",
            file=sys.stderr,
        )
        return 2
    archive, host_bin, dest_dir = sys.argv[1:4]
    notice_file = sys.argv[4] if len(sys.argv) == 5 else None
    if not validate_target_name(host_bin):
        print("fetch-skydive-extract.py: target binary name must be a safe basename", file=sys.stderr)
        return 2
    if notice_file is not None and (not validate_target_name(notice_file) or notice_file == host_bin):
        print("fetch-skydive-extract.py: optional notice file must be a distinct safe basename", file=sys.stderr)
        return 2
    os.makedirs(dest_dir, exist_ok=True)
    try:
        if archive.endswith(".tar.gz"):
            extract_tar_gz(archive, host_bin, notice_file, dest_dir)
        elif archive.endswith(".zip"):
            extract_zip(archive, host_bin, notice_file, dest_dir)
        else:
            raise ValueError(f"unsupported archive format: {archive!r}")
    except Exception as exc:
        print(f"fetch-skydive-extract.py: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
