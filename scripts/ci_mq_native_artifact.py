#!/usr/bin/env python3
"""Pack and fetch verified merge_group native artifacts (`station-pion`, `pion-reader`, `updater`).

Security and correctness invariants:
  - Content-addressed by `scripts/native.ts key <part> <target>` (24-hex SHA-256
    prefix over all transitive sources, toolchain, and recipe): a matching `native_key`
    is strictly equivalent with zero staleness risk.
  - `fetch` accepts artifacts only from same-repo runs with `event == "merge_group"`,
    `status == "completed"`, and `conclusion == "success"` from the authoritative
    producer workflow (`pion-station-main.yml` for Linux `station-pion`, `pipeline.yml`
    for macOS/Windows `station-pion` and all `pion-reader`/`updater` targets).
  - Both `pack` and `fetch` validate binary header magic and CPU architecture
    (ELF64 LE x86_64/aarch64, Mach-O 64-bit LE arm64 or PE32+ x64/ARM64) and per-file SHA-256 digests
    with zero unexpected files, symlinks, or path traversal.
  - `fetch` writes a `scripts/native.ts` `unpack()`-compatible `.tar.gz` into
    `--inbox-dir` atomically so `STILLFAIL_NATIVE_INBOX` consumers can publish directly.
  - Strictly fail-open: any timeout, API error, miss, expired artifact, digest/magic
    mismatch, or `STILLFAIL_NO_MQ_REUSE=1` logs the reason, emits `hit=false`, and
    exits 0 so release jobs fall back to a full local build.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import struct
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

SCHEMA_VERSION = 1
PART_BIN_NAMES: dict[str, str] = {
    "station-pion": "stillfail-station-pion",
    "pion-reader": "stillfail-pion",
    "updater": "stillfail-updater",
}
SUPPORTED_PARTS = frozenset(PART_BIN_NAMES)
BIN_NAME = PART_BIN_NAMES["station-pion"]
KEY24_RE = re.compile(r"^[0-9a-f]{24}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

PIPELINE_SPEC: dict[str, str] = {
    "workflow_file": "pipeline.yml",
    "workflow_path": ".github/workflows/pipeline.yml",
}

TARGET_SPEC: dict[str, dict[str, str]] = {
    "linux-x64": {
        "workflow_file": "pion-station-main.yml",
        "workflow_path": ".github/workflows/pion-station-main.yml",
    },
    "linux-arm64": {
        "workflow_file": "pion-station-main.yml",
        "workflow_path": ".github/workflows/pion-station-main.yml",
    },
    "darwin-arm64": PIPELINE_SPEC,
    "win32-x64": PIPELINE_SPEC,
    "win32-arm64": PIPELINE_SPEC,
}


def bin_name_for(target: str, part: str = "station-pion") -> str:
    if part not in PART_BIN_NAMES:
        raise ValueError(f"unsupported part: {part!r}")
    base = PART_BIN_NAMES[part]
    return base + ".exe" if target.startswith("win32-") else base


def producer_spec_for(part: str, target: str) -> dict[str, str]:
    if part not in SUPPORTED_PARTS:
        raise ValueError(f"unsupported part: {part!r}")
    if target not in TARGET_SPEC:
        raise ValueError(f"unsupported target: {target!r}")
    if part == "station-pion":
        return TARGET_SPEC[target]
    return PIPELINE_SPEC


def validate_part_target_key(part: str, target: str, native_key: str) -> None:
    if part not in SUPPORTED_PARTS:
        raise ValueError(f"unsupported part: {part!r}")
    if target not in TARGET_SPEC:
        raise ValueError(f"unsupported target: {target!r}")
    if not KEY24_RE.match(native_key):
        raise ValueError(f"invalid native_key (expected 24 lowercase hex chars): {native_key!r}")


def asset_name_for(part: str, target: str, native_key: str) -> str:
    validate_part_target_key(part, target, native_key)
    return f"{part}-{target}-{native_key}.tar.gz"


def artifact_name_for(part: str, target: str, native_key: str) -> str:
    validate_part_target_key(part, target, native_key)
    return f"mq-native-{part}-{target}-{native_key}"


def verify_binary_magic(path: Path, target: str) -> None:
    if target not in TARGET_SPEC:
        raise ValueError(f"unsupported target: {target!r}")
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"binary missing or symlink: {path}")
    size = path.stat().st_size
    if size <= 0:
        raise ValueError(f"binary is empty: {path}")
    with path.open("rb") as f:
        header = f.read(64)
        if target.startswith("win32-"):
            if len(header) < 64 or header[:2] != b"MZ":
                raise ValueError("missing or truncated DOS header")
            offset = struct.unpack_from("<I", header, 0x3C)[0]
            # Signature, 20-byte COFF header, then the optional header's magic.
            if offset < 64 or offset + 26 > size:
                raise ValueError("invalid PE header offset")
            f.seek(offset)
            pe = f.read(26)
            if pe[:4] != b"PE\0\0":
                raise ValueError("missing PE signature")
            machine = struct.unpack_from("<H", pe, 4)[0]
            if machine != (0x8664 if target == "win32-x64" else 0xAA64):
                raise ValueError(f"PE machine mismatch for {target}: 0x{machine:04x}")
            optional_size = struct.unpack_from("<H", pe, 20)[0]
            if optional_size < 2 or offset + 24 + optional_size > size:
                raise ValueError("missing or truncated PE optional header")
            if struct.unpack_from("<H", pe, 24)[0] != 0x020B:
                raise ValueError("expected PE32+")
            return
    if target in ("linux-x64", "linux-arm64"):
        if len(header) < 20:
            raise ValueError(f"binary too small for ELF64 header ({len(header)} B)")
        if header[0:4] != b"\x7fELF":
            raise ValueError(f"not an ELF binary: magic={header[0:4]!r}")
        if header[4] != 2 or header[5] != 1:
            raise ValueError(f"expected ELF64 little-endian, got class={header[4]} data={header[5]}")
        e_machine = struct.unpack_from("<H", header, 18)[0]
        expected_machine = 62 if target == "linux-x64" else 183
        if e_machine != expected_machine:
            raise ValueError(f"ELF e_machine mismatch for {target}: got {e_machine}, expected {expected_machine}")
    elif target == "darwin-arm64":
        if len(header) < 8:
            raise ValueError(f"binary too small for Mach-O header ({len(header)} B)")
        if header[0:4] != b"\xcf\xfa\xed\xfe":
            raise ValueError(f"not a 64-bit little-endian Mach-O binary: magic={header[0:4].hex()}")
        cputype = struct.unpack_from("<I", header, 4)[0]
        if cputype != 0x0100000C:
            raise ValueError(f"Mach-O cputype mismatch for darwin-arm64: got 0x{cputype:08x}, expected 0x0100000c")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _validate_relpath(rel: str) -> Path:
    if not rel or rel.startswith("/") or "\\" in rel:
        raise ValueError(f"invalid relative path: {rel!r}")
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise ValueError(f"unsafe relative path: {rel!r}")
    return Path(*parts)


def pack_native_artifact(
    part: str,
    target: str,
    native_key: str,
    bin_path: Path,
    out_dir: Path,
) -> dict:
    validate_part_target_key(part, target, native_key)
    verify_binary_magic(bin_path, target)

    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    bin_name = bin_name_for(target, part)
    dst_bin = out_dir / bin_name
    shutil.copy2(bin_path, dst_bin)
    if not target.startswith("win32-"):
        os.chmod(dst_bin, 0o755)

    manifest = {
        "schema_version": SCHEMA_VERSION,
        "part": part,
        "target": target,
        "native_key": native_key,
        "asset_name": asset_name_for(part, target, native_key),
        "files": {
            bin_name: sha256_file(dst_bin),
        },
    }
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return manifest


def verify_extracted_dir(
    extracted_dir: Path,
    expected_part: str,
    expected_target: str,
    expected_native_key: str,
) -> dict:
    validate_part_target_key(expected_part, expected_target, expected_native_key)
    expected_asset = asset_name_for(expected_part, expected_target, expected_native_key)

    manifest_path = extracted_dir / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise ValueError("manifest.json missing")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("manifest.json is not a JSON object")

    if manifest.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"schema_version mismatch: {manifest.get('schema_version')!r}")
    if manifest.get("part") != expected_part:
        raise ValueError(f"part mismatch: {manifest.get('part')!r} != {expected_part!r}")
    if manifest.get("target") != expected_target:
        raise ValueError(f"target mismatch: {manifest.get('target')!r} != {expected_target!r}")
    if manifest.get("native_key") != expected_native_key:
        raise ValueError(f"native_key mismatch: {manifest.get('native_key')!r} != {expected_native_key!r}")
    if manifest.get("asset_name") != expected_asset:
        raise ValueError(f"asset_name mismatch: {manifest.get('asset_name')!r} != {expected_asset!r}")

    bin_name = bin_name_for(expected_target, expected_part)
    files = manifest.get("files")
    if not isinstance(files, dict) or set(files.keys()) != {bin_name}:
        raise ValueError(f"manifest.json files must contain exactly {bin_name!r}")

    actual_files: set[str] = set()
    for root, dirs, filenames in os.walk(extracted_dir, followlinks=False):
        root_path = Path(root)
        for d in dirs:
            if (root_path / d).is_symlink():
                raise ValueError(f"unexpected symlink directory: {root_path / d}")
        for name in filenames:
            p = root_path / name
            if p.is_symlink():
                raise ValueError(f"unexpected symlink file: {p}")
            rel = p.relative_to(extracted_dir).as_posix()
            if rel != "manifest.json":
                actual_files.add(rel)

    expected_digest = files[bin_name]
    if not isinstance(expected_digest, str) or not SHA256_RE.match(expected_digest):
        raise ValueError(f"invalid sha256 digest for {bin_name}")

    extra = sorted(actual_files - {bin_name})
    if extra:
        raise ValueError(f"unexpected unmanifested files: {', '.join(extra[:5])}")

    bin_path = extracted_dir / bin_name
    if not bin_path.is_file() or bin_path.is_symlink():
        raise ValueError(f"listed file missing: {bin_name}")
    actual_digest = sha256_file(bin_path)
    if actual_digest != expected_digest:
        raise ValueError(f"sha256 mismatch for {bin_name}: {actual_digest} != {expected_digest}")

    verify_binary_magic(bin_path, expected_target)
    return manifest


def write_native_inbox_tarball(
    bin_path: Path,
    part: str,
    target: str,
    native_key: str,
    inbox_dir: Path,
) -> Path:
    """Pack verified binary into `<inbox_dir>/<asset_name>` compatible with `scripts/native.ts unpack()`."""
    validate_part_target_key(part, target, native_key)
    verify_binary_magic(bin_path, target)
    inbox_dir.mkdir(parents=True, exist_ok=True)
    out_path = inbox_dir / asset_name_for(part, target, native_key)
    native_manifest = (
        json.dumps(
            {
                "part": part,
                "target": target,
                "key": native_key,
                "from": "merge_group",
            },
            indent=2,
        )
        + "\n"
    ).encode("utf-8")

    fd, tmp_name = tempfile.mkstemp(prefix=".mq-native-tar-", suffix=".tar.gz", dir=str(inbox_dir))
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with tarfile.open(tmp_path, "w:gz") as tf:
            bin_info = tf.gettarinfo(str(bin_path), arcname=bin_name_for(target, part))
            bin_info.mode = 0o644 if target.startswith("win32-") else 0o755
            bin_info.uid = 0
            bin_info.gid = 0
            bin_info.uname = ""
            bin_info.gname = ""
            with bin_path.open("rb") as f:
                tf.addfile(bin_info, f)

            mf_info = tarfile.TarInfo(name="manifest.json")
            mf_info.size = len(native_manifest)
            mf_info.mode = 0o644
            mf_info.mtime = int(time.time())
            tf.addfile(mf_info, io.BytesIO(native_manifest))
        os.replace(tmp_path, out_path)
        return out_path
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def safe_extract_zip(zip_path: Path, dest_dir: Path) -> None:
    dest_root = dest_dir.resolve()
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise ValueError(f"refusing symlink entry in zip: {info.filename}")
            rel_path = _validate_relpath(info.filename)
            out_path = (dest_root / rel_path).resolve()
            if dest_root not in out_path.parents:
                raise ValueError(f"zip entry escapes destination: {info.filename}")
            out_path.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, out_path.open("wb") as dst:
                shutil.copyfileobj(src, dst)


class _CrossHostStripAuthRedirect(urllib.request.HTTPRedirectHandler):
    """Strip Authorization on cross-host redirects (GitHub artifact zip -> Azure Blob)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        old_host = urllib.parse.urlsplit(req.full_url).hostname
        new_host = urllib.parse.urlsplit(new_req.full_url).hostname
        if old_host != new_host:
            new_req.remove_header("Authorization")
            new_req.remove_header("authorization")
        return new_req


def _make_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(_CrossHostStripAuthRedirect())


def _gh_json(api: str, path: str, token: str, deadline: float) -> dict:
    url = path if path.startswith("http://") or path.startswith("https://") else api + path
    opener = _make_opener()
    for attempt in range(2):
        left = deadline - time.monotonic()
        if left <= 0.5:
            raise TimeoutError("mq native artifact lookup deadline exceeded")
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with opener.open(req, timeout=min(10.0, max(1.0, left))) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            if attempt == 1 or e.code not in (429, 500, 502, 503, 504):
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
        except (TimeoutError, OSError, urllib.error.URLError):
            if attempt == 1:
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
    raise TimeoutError("mq native artifact lookup deadline exceeded")


def _gh_download(url: str, token: str, out_path: Path, deadline: float) -> None:
    opener = _make_opener()
    for attempt in range(2):
        left = deadline - time.monotonic()
        if left <= 0.5:
            raise TimeoutError("mq native artifact download deadline exceeded")
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with opener.open(req, timeout=max(1.0, left)) as resp, out_path.open("wb") as f:
                while True:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("mq native artifact download deadline exceeded")
                    chunk = resp.read(256 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
            return
        except urllib.error.HTTPError as e:
            if attempt == 1 or e.code not in (429, 500, 502, 503, 504):
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
        except (TimeoutError, OSError, urllib.error.URLError):
            if attempt == 1:
                raise
            rem = deadline - time.monotonic()
            if rem < 2.0:
                raise
            time.sleep(min(0.8, max(0.0, rem - 1.5)))
    raise TimeoutError("mq native artifact download deadline exceeded")


def _is_valid_mg_run(run: dict, repo: str, workflow_path: str) -> bool:
    return (
        isinstance(run, dict)
        and run.get("event") == "merge_group"
        and run.get("status") == "completed"
        and run.get("conclusion") == "success"
        and str(run.get("path") or "").split("@")[0] == workflow_path
        and (run.get("head_repository") or {}).get("full_name") == repo
        and isinstance(run.get("id"), int)
    )


def fetch_native_artifact(
    part: str,
    target: str,
    native_key: str,
    inbox_dir: Path,
    timeout: float = 30.0,
    repo: str | None = None,
    token: str | None = None,
    api: str | None = None,
    log=None,
    gh_json_fn=None,
    gh_download_fn=None,
) -> dict[str, str]:
    if log is None:
        log = lambda msg: print(msg, file=sys.stderr)
    if os.environ.get("STILLFAIL_NO_MQ_REUSE") == "1":
        log("mq-native-reuse: disabled via STILLFAIL_NO_MQ_REUSE=1")
        return {"hit": "false"}

    try:
        validate_part_target_key(part, target, native_key)
    except Exception as e:
        log(f"mq-native-reuse: invalid arguments ({e}); falling back")
        return {"hit": "false"}

    gh_json_fn = gh_json_fn or _gh_json
    gh_download_fn = gh_download_fn or _gh_download
    repo = repo or os.environ.get("GITHUB_REPOSITORY", "")
    token = token or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    api = (api or os.environ.get("GITHUB_API_URL") or "https://api.github.com").rstrip("/")

    if not repo or not token:
        log("mq-native-reuse: missing GITHUB_REPOSITORY or GITHUB_TOKEN; falling back")
        return {"hit": "false"}

    spec = producer_spec_for(part, target)
    wf_file = spec["workflow_file"]
    wf_path = spec["workflow_path"]
    want_name = artifact_name_for(part, target, native_key)
    deadline = time.monotonic() + max(1.0, float(timeout))

    try:
        art_resp = gh_json_fn(
            api,
            f"/repos/{repo}/actions/artifacts?name={urllib.parse.quote(want_name, safe='')}&per_page=10",
            token,
            deadline,
        )
    except Exception as e:
        log(f"mq-native-reuse: artifacts lookup for {want_name} failed ({type(e).__name__}: {e}); falling back")
        return {"hit": "false"}

    matching_arts = [
        art
        for art in (art_resp.get("artifacts") or [])
        if art.get("name") == want_name and not art.get("expired") and art.get("archive_download_url")
    ]
    matching_arts.sort(key=lambda a: int(a.get("id") or 0), reverse=True)
    if not matching_arts:
        log(f"mq-native-reuse: MISS {want_name} (no active artifacts found)")
        return {"hit": "false"}

    run_cache: dict[int, dict | None] = {}
    for matched_art in matching_arts:
        if time.monotonic() >= deadline:
            log("mq-native-reuse: deadline reached while verifying candidate artifacts")
            return {"hit": "false"}
        rid = (matched_art.get("workflow_run") or {}).get("id")
        if not isinstance(rid, int):
            continue

        if rid not in run_cache:
            try:
                run_cache[rid] = gh_json_fn(api, f"/repos/{repo}/actions/runs/{rid}", token, deadline)
            except Exception as e:
                log(f"mq-native-reuse: run {rid} lookup failed ({type(e).__name__}: {e})")
                run_cache[rid] = None
                continue
        run = run_cache[rid]
        if not _is_valid_mg_run(run, repo, wf_path):
            continue

        inbox_dir.mkdir(parents=True, exist_ok=True)
        stage_root = Path(tempfile.mkdtemp(prefix=f".mq-native-{target}-", dir=str(inbox_dir)))
        try:
            zip_path = stage_root / "artifact.zip"
            extract_dir = stage_root / "extracted"
            extract_dir.mkdir(parents=True, exist_ok=True)
            gh_download_fn(str(matched_art["archive_download_url"]), token, zip_path, deadline)
            safe_extract_zip(zip_path, extract_dir)
            verify_extracted_dir(extract_dir, part, target, native_key)
            tar_path = write_native_inbox_tarball(
                extract_dir / bin_name_for(target, part),
                part=part,
                target=target,
                native_key=native_key,
                inbox_dir=inbox_dir,
            )
            log(
                f"mq-native-reuse: HIT part={part} target={target} key={native_key} "
                f"run_id={rid} tarball={tar_path.name}"
            )
            return {
                "hit": "true",
                "run_id": str(rid),
                "artifact_name": want_name,
                "asset_name": tar_path.name,
            }
        except Exception as e:
            log(f"mq-native-reuse: artifact {want_name} from run {rid} rejected ({type(e).__name__}: {e})")
            continue
        finally:
            shutil.rmtree(stage_root, ignore_errors=True)

    log(f"mq-native-reuse: MISS {want_name} (no verified merge_group run of {wf_file})")
    return {"hit": "false"}


def _emit_outputs(values: dict[str, str], github_output: str | None) -> None:
    lines = [f"{k}={v}" for k, v in values.items()]
    if github_output:
        with open(github_output, "a", encoding="utf-8") as f:
            for line in lines:
                f.write(line + "\n")
    for line in lines:
        print(line)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pack or fetch verified merge_group native artifacts (station-pion, pion-reader, updater).")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_pack = sub.add_parser("pack", help="Verify binary magic and pack with manifest.json.")
    p_pack.add_argument("--part", required=True, choices=sorted(SUPPORTED_PARTS))
    p_pack.add_argument("--target", required=True, choices=sorted(TARGET_SPEC))
    p_pack.add_argument("--native-key", required=True)
    p_pack.add_argument("--bin", required=True, dest="bin_path")
    p_pack.add_argument("--out-dir", required=True)
    p_pack.add_argument("--github-output", default=None)

    p_fetch = sub.add_parser("fetch", help="Fetch verified merge_group artifact into native inbox; fail-open (exit 0).")
    p_fetch.add_argument("--part", required=True, choices=sorted(SUPPORTED_PARTS))
    p_fetch.add_argument("--target", required=True, choices=sorted(TARGET_SPEC))
    p_fetch.add_argument("--native-key", required=True)
    p_fetch.add_argument("--inbox-dir", required=True)
    p_fetch.add_argument("--timeout", type=float, default=30.0)
    p_fetch.add_argument("--repo", default=None)
    p_fetch.add_argument("--github-output", default=None)

    args = parser.parse_args(argv)
    if args.cmd == "pack":
        manifest = pack_native_artifact(
            part=args.part,
            target=args.target,
            native_key=args.native_key,
            bin_path=Path(args.bin_path),
            out_dir=Path(args.out_dir),
        )
        name = artifact_name_for(args.part, args.target, args.native_key)
        print(f"mq-native-reuse: packed {name} -> {args.out_dir}", file=sys.stderr)
        _emit_outputs(
            {
                "artifact_name": name,
                "native_key": args.native_key,
                "asset_name": manifest["asset_name"],
            },
            args.github_output,
        )
        return 0

    if args.cmd == "fetch":
        try:
            res = fetch_native_artifact(
                part=args.part,
                target=args.target,
                native_key=args.native_key,
                inbox_dir=Path(args.inbox_dir),
                timeout=args.timeout,
                repo=args.repo,
            )
        except Exception as e:
            print(f"mq-native-reuse: unexpected error ({type(e).__name__}: {e}); falling back", file=sys.stderr)
            res = {"hit": "false"}
        _emit_outputs(res, args.github_output)
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
