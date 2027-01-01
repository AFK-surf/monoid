#!/usr/bin/env python3
"""Share newly compiled Pion CAS files across serial macOS warm-combined slots.

Subcommands:
  snapshot-manifest <cas_dir> <out_manifest>
      Record relative file paths already present in the allowed CAS subdirectories.
  extract-delta <cas_dir> <before_manifest> <delta_dir>
      Hardlink (or copy on cross-device error) newly added non-ephemeral CAS files
      into <delta_dir>, and write matching rows from index.tsv into <delta_dir>/index.tsv.
  overlay-delta <cas_dir> <delta_dir> [--stamp-ts <ms>]
      Hardlink (or copy on cross-device error) files from <delta_dir> missing in
      <cas_dir>, and atomically merge <delta_dir>/index.tsv keeping the max timestamp
      per key (column 1). When --stamp-ts is given, newly added index rows are
      stamped with <ms> and existing rows are left untouched so a subsequent
      `pack-ci --used-since` drops overlaid entries that the slot never hits.
"""
from __future__ import annotations

import errno
import json
import os
import shutil
import sys
import tempfile
from typing import Dict, Iterable, List, Optional, Set, Tuple

KEEP_DIRS: Tuple[str, ...] = (
    "obj",
    "sig",
    "ccver",
    "hstat",
    "reachfp",
    "bin",
    "rt",
    "prov",
    "testmeta",
)

SKIP_INDEX_PREFIXES: Tuple[str, ...] = (
    "testbin:",
    "ssa:",
    "pack:",
    "testres:",
    "usig:",
    "pins:",
    "inflight:",
    "ssa_tmp:",
    "ws_stage:",
)


def _should_skip_file(name: str) -> bool:
    if not name or name.startswith("."):
        return True
    if name == ".lock" or name.endswith(".lock"):
        return True
    if ".tmp." in name or name.endswith(".tmp"):
        return True
    return False


def _iter_keep_files(cas_dir: str) -> Iterable[Tuple[str, str]]:
    """Yield (rel_posix_path, abs_path) for regular non-ephemeral files in KEEP_DIRS."""
    if not os.path.isdir(cas_dir):
        return
    for top in KEEP_DIRS:
        top_dir = os.path.join(cas_dir, top)
        if not os.path.isdir(top_dir):
            continue
        for root, dirs, files in os.walk(top_dir, followlinks=False):
            dirs[:] = sorted(d for d in dirs if not _should_skip_file(d))
            for fname in sorted(files):
                if _should_skip_file(fname):
                    continue
                abs_path = os.path.join(root, fname)
                if os.path.islink(abs_path) or not os.path.isfile(abs_path):
                    continue
                rel = os.path.relpath(abs_path, cas_dir).replace(os.sep, "/")
                yield rel, abs_path


def _link_or_copy(src: str, dst: str, replace: bool = False) -> None:
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if replace and os.path.lexists(dst):
        os.unlink(dst)
    try:
        os.link(src, dst)
    except OSError as exc:
        if exc.errno in (errno.EXDEV, errno.EPERM, errno.EACCES, errno.EMLINK, errno.ENOSYS, errno.EOPNOTSUPP):
            shutil.copy2(src, dst)
        else:
            raise


def _atomic_write_text(path: str, content: str, mode: int = 0o644) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".cas-merge.tmp.", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
            fh.flush()
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _parse_index_line(raw: str) -> Optional[Tuple[str, Optional[int], str]]:
    line = raw.rstrip("\r\n")
    if not line:
        return None
    parts = line.split("\t")
    if len(parts) < 2:
        return None
    key = parts[0]
    if not key:
        return None
    ts: Optional[int] = None
    if len(parts) >= 3 and parts[2]:
        try:
            ts = int(parts[2])
        except ValueError:
            ts = None
    return key, ts, line


def _ts_rank(ts: Optional[int]) -> Tuple[int, int]:
    return (1, ts) if ts is not None else (0, 0)


def _with_timestamp(line: str, ts: int) -> str:
    parts = line.split("\t")
    if len(parts) >= 3:
        parts[2] = str(ts)
    elif len(parts) == 2:
        parts.append(str(ts))
    return "\t".join(parts)


def _read_index(index_path: str) -> Dict[str, Tuple[Optional[int], str]]:
    rows: Dict[str, Tuple[Optional[int], str]] = {}
    if not os.path.isfile(index_path):
        return rows
    with open(index_path, "r", encoding="utf-8", errors="surrogateescape") as fh:
        for raw in fh:
            parsed = _parse_index_line(raw)
            if parsed is None:
                continue
            key, ts, line = parsed
            prev = rows.get(key)
            if prev is None or _ts_rank(ts) > _ts_rank(prev[0]):
                rows[key] = (ts, line)
    return rows


def _candidate_keys_for_rel(rel: str) -> Set[str]:
    top, rest = rel.split("/", 1)
    base = rest.rsplit("/", 1)[-1]
    stem = base.split(".", 1)[0]
    if top == "obj":
        return {stem, base, f"obj:{base}", f"obj:{stem}"}
    if top == "testmeta":
        return {f"testmeta:{base}", f"testmeta:{rest}"}
    if top == "reachfp":
        return {f"reachfp:{base}", f"reachfp:{rest}"}
    if top == "bin":
        return {f"nativebin:{base}", f"nativebin:{rest}", f"bin:{base}", f"bin:{rest}"}
    return {f"{top}:{base}", f"{top}:{stem}", f"{top}:{rest}", stem}


def snapshot_manifest(cas_dir: str, out_manifest: str) -> int:
    files = sorted(rel for rel, _ in _iter_keep_files(cas_dir))
    payload = {"version": 1, "files": files}
    _atomic_write_text(out_manifest, json.dumps(payload, separators=(",", ":")) + "\n")
    print(f"cas-merge snapshot-manifest: files={len(files)} -> {out_manifest}")
    return 0


def _load_manifest(manifest_path: str) -> Set[str]:
    with open(manifest_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("files"), list):
        raise ValueError(f"invalid manifest format: {manifest_path}")
    out: Set[str] = set()
    for item in data["files"]:
        if not isinstance(item, str):
            raise ValueError(f"invalid manifest entry: {item!r}")
        out.add(item)
    return out


def extract_delta(cas_dir: str, before_manifest: str, delta_dir: str) -> int:
    before_files = _load_manifest(before_manifest)
    os.makedirs(delta_dir, exist_ok=True)
    cand_keys: Set[str] = set()
    linked = 0
    for rel, src in _iter_keep_files(cas_dir):
        if rel in before_files:
            continue
        dst = os.path.join(delta_dir, *rel.split("/"))
        _link_or_copy(src, dst, replace=True)
        cand_keys.update(_candidate_keys_for_rel(rel))
        linked += 1

    index_path = os.path.join(cas_dir, "index.tsv")
    delta_index_path = os.path.join(delta_dir, "index.tsv")
    kept_lines: List[str] = []
    if cand_keys and os.path.isfile(index_path):
        rows = _read_index(index_path)
        for key, (_, line) in rows.items():
            if key.startswith(SKIP_INDEX_PREFIXES):
                continue
            if key in cand_keys:
                kept_lines.append(line)

    if kept_lines:
        _atomic_write_text(delta_index_path, "\n".join(kept_lines) + "\n")
    elif os.path.lexists(delta_index_path):
        os.unlink(delta_index_path)

    print(f"cas-merge extract-delta: files={linked} index_rows={len(kept_lines)} -> {delta_dir}")
    return 0


def overlay_delta(cas_dir: str, delta_dir: str, stamp_ts: Optional[int] = None) -> int:
    if not os.path.isdir(delta_dir):
        print(f"cas-merge overlay-delta: skipped (no delta dir: {delta_dir})")
        return 0

    os.makedirs(cas_dir, exist_ok=True)
    linked = 0
    skipped = 0
    for rel, src in _iter_keep_files(delta_dir):
        dst = os.path.join(cas_dir, *rel.split("/"))
        if os.path.lexists(dst):
            skipped += 1
            continue
        _link_or_copy(src, dst, replace=False)
        linked += 1

    delta_index_path = os.path.join(delta_dir, "index.tsv")
    added_rows = 0
    updated_rows = 0
    if os.path.isfile(delta_index_path):
        cas_index_path = os.path.join(cas_dir, "index.tsv")
        existing_mode = 0o644
        if os.path.isfile(cas_index_path):
            existing_mode = os.stat(cas_index_path).st_mode & 0o777
        merged = _read_index(cas_index_path)
        delta_rows = _read_index(delta_index_path)
        for key, (ts, line) in delta_rows.items():
            if key.startswith(SKIP_INDEX_PREFIXES):
                continue
            prev = merged.get(key)
            if prev is None:
                if stamp_ts is not None:
                    merged[key] = (stamp_ts, _with_timestamp(line, stamp_ts))
                else:
                    merged[key] = (ts, line)
                added_rows += 1
            elif stamp_ts is None and _ts_rank(ts) > _ts_rank(prev[0]):
                merged[key] = (ts, line)
                updated_rows += 1
        if added_rows > 0 or updated_rows > 0:
            body = "".join(f"{line}\n" for _, line in merged.values())
            _atomic_write_text(cas_index_path, body, mode=existing_mode)

    stamp_note = f" stamp_ts={stamp_ts}" if stamp_ts is not None else ""
    print(
        f"cas-merge overlay-delta: linked={linked} skipped={skipped} "
        f"index_added={added_rows} index_updated={updated_rows}{stamp_note} <- {delta_dir}"
    )
    return 0


def main(argv: List[str]) -> int:
    if len(argv) == 5 and argv[1] == "extract-delta":
        return extract_delta(argv[2], argv[3], argv[4])
    if len(argv) >= 4 and argv[1] == "overlay-delta":
        stamp_ts: Optional[int] = None
        if len(argv) == 6 and argv[4] == "--stamp-ts":
            try:
                stamp_ts = int(argv[5])
            except ValueError:
                print(f"invalid --stamp-ts value: {argv[5]!r}", file=sys.stderr)
                return 2
            if stamp_ts < 0:
                print(f"invalid negative --stamp-ts value: {stamp_ts}", file=sys.stderr)
                return 2
        elif len(argv) != 4:
            print(f"invalid overlay-delta arguments: {argv[2:]}", file=sys.stderr)
            return 2
        return overlay_delta(argv[2], argv[3], stamp_ts=stamp_ts)
    if len(argv) == 4:
        cmd, arg1, arg2 = argv[1], argv[2], argv[3]
        if cmd == "snapshot-manifest":
            return snapshot_manifest(arg1, arg2)
        print(f"unknown command: {cmd}", file=sys.stderr)
        return 2
    print(
        "usage:\n"
        "  macos-pion-cache-cas-merge.py snapshot-manifest <cas_dir> <out_manifest>\n"
        "  macos-pion-cache-cas-merge.py extract-delta <cas_dir> <before_manifest> <delta_dir>\n"
        "  macos-pion-cache-cas-merge.py overlay-delta <cas_dir> <delta_dir> [--stamp-ts <ms>]",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
