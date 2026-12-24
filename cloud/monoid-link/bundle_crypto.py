#!/usr/bin/env python3
"""Authenticated encryption and safe tar extraction for monoid.link bundle artifacts.

Shared by `.github/workflows/deploy-link.yml` and `.github/workflows/pitr-drill-link.yml`.
Uses only stdlib and system `gpg` (`--batch --symmetric --cipher-algo AES256 --force-mdc`):
  - Passphrase is read from an environment variable (default `MONOID_LINK_BUNDLE_KEY`), validated
    non-empty and single-line, passed exclusively via `--passphrase-fd`, stripped from the `gpg`
    child environment, and scrubbed from error diagnostics. It never appears on argv, logs, or disk.
  - Encryption validates the source bundle with `deploy.validate_and_stage_bundle`, packs a
    deterministic tar of allowlisted regular files only, and writes ciphertext atomically.
  - Decryption runs in an isolated `0700` temp homedir, requires exit code 0 plus `gpg --status-fd`
    proof of AES256 integrity-protected decryption (`DECRYPTION_INFO` + `DECRYPTION_OKAY` +
    `GOODMDC` or AEAD, with no failure/error/nodata tokens), checks all tar members before
    extracting a single byte (rejecting traversal, non-canonical names, duplicates, symlinks,
    hardlinks, devices, FIFOs, and non-allowlisted paths), extracts regular files with `O_NOFOLLOW`
    and `0600` permissions, and re-runs `deploy.validate_and_stage_bundle`.
"""
from __future__ import annotations

import argparse
import importlib.util
import io
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent

_DEPLOY_SPEC = importlib.util.spec_from_file_location("monoid_link_deploy_crypto_shared", HERE / "deploy.py")
assert _DEPLOY_SPEC and _DEPLOY_SPEC.loader
deploy = importlib.util.module_from_spec(_DEPLOY_SPEC)
_DEPLOY_SPEC.loader.exec_module(deploy)

DEFAULT_PASSPHRASE_ENV = "MONOID_LINK_BUNDLE_KEY"
MAX_PASSPHRASE_BYTES = 4096
MAX_TAR_MEMBERS = 1024
MAX_TAR_TOTAL_BYTES = 512 * 1024 * 1024
GPG_CIPHER_AES256 = "9"
GPG_MDC_SHA1 = "2"
FORBIDDEN_STATUS_KEYWORDS = frozenset({
    "BADMDC",
    "DECRYPTION_FAILED",
    "ERROR",
    "FAILURE",
    "MISSING_PASSPHRASE",
    "NO_SECKEY",
    "NODATA",
    "UNEXPECTED",
})


def fail(message: str) -> None:
    deploy.fail(message)


def _scrub_secret(text: str, passphrase: bytes) -> str:
    if not passphrase:
        return text
    pw_text = passphrase.decode("utf-8", errors="replace")
    return text.replace(pw_text, "[REDACTED]") if pw_text else text


def read_passphrase(env_name: str) -> bytes:
    raw = os.environ.get(env_name)
    if raw is None or not raw.strip():
        fail(f"passphrase env var {env_name} is missing or empty; refusing plaintext fallback")
    if "\n" in raw or "\r" in raw or "\x00" in raw:
        fail(f"passphrase env var {env_name} must not contain CR, LF, or NUL bytes")
    data = raw.encode("utf-8")
    if len(data) > MAX_PASSPHRASE_BYTES:
        fail(f"passphrase env var {env_name} exceeds {MAX_PASSPHRASE_BYTES} bytes")
    return data


def _build_gpg_cmd(gnupg_home: Path, passphrase_fd: int, status_fd: int, extra_args: list[str]) -> list[str]:
    return [
        "gpg",
        "--no-options",
        "--homedir",
        str(gnupg_home),
        "--batch",
        "--yes",
        "--no-tty",
        "--pinentry-mode",
        "loopback",
        "--passphrase-fd",
        str(passphrase_fd),
        "--status-fd",
        str(status_fd),
        *extra_args,
    ]


def _run_gpg(
    extra_args: list[str],
    passphrase: bytes,
    *,
    strip_env_names: tuple[str, ...] = (DEFAULT_PASSPHRASE_ENV,),
) -> tuple[int, list[tuple[str, list[str]]], str]:
    if not passphrase or b"\n" in passphrase or b"\r" in passphrase or b"\x00" in passphrase:
        fail("invalid empty or multiline passphrase")
    if len(passphrase) > MAX_PASSPHRASE_BYTES:
        fail(f"passphrase exceeds {MAX_PASSPHRASE_BYTES} bytes")
    gpg_bin = shutil.which("gpg")
    if not gpg_bin:
        fail("gpg binary not found in PATH")

    with tempfile.TemporaryDirectory(prefix="monoid-link-gnupg-") as gnupg_tmp:
        gnupg_home = Path(gnupg_tmp)
        os.chmod(gnupg_home, 0o700)
        pw_r, pw_w = os.pipe()
        st_r, st_w = os.pipe()
        try:
            with os.fdopen(pw_w, "wb") as wf:
                wf.write(passphrase + b"\n")
            cmd = _build_gpg_cmd(gnupg_home, pw_r, st_w, extra_args)
            cmd[0] = gpg_bin
            child_env = {
                k: v for k, v in os.environ.items()
                if k not in strip_env_names
            }
            child_env["GNUPGHOME"] = str(gnupg_home)
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    pass_fds=(pw_r, st_w),
                    env=child_env,
                )
            except OSError as err:
                os.close(st_w)
                os.close(st_r)
                fail(f"failed to start gpg: {err}")
            os.close(st_w)
            st_w = -1
            with os.fdopen(st_r, "rb") as sf:
                st_r = -1
                status_raw = sf.read()
            _, stderr_raw = proc.communicate()
        finally:
            if pw_r >= 0:
                os.close(pw_r)
            if st_w >= 0:
                os.close(st_w)
            if st_r >= 0:
                os.close(st_r)

    status_lines: list[tuple[str, list[str]]] = []
    for line in status_raw.decode("utf-8", errors="replace").splitlines():
        if line.startswith("[GNUPG:] "):
            parts = line[len("[GNUPG:] "):].split()
            if parts:
                status_lines.append((parts[0], parts[1:]))
    stderr_text = _scrub_secret(stderr_raw.decode("utf-8", errors="replace"), passphrase)
    return proc.returncode, status_lines, stderr_text


def _verify_encrypt_status(rc: int, status_lines: list[tuple[str, list[str]]], stderr_text: str) -> None:
    keywords = {k for k, _ in status_lines}
    bad = sorted(keywords & FORBIDDEN_STATUS_KEYWORDS)
    if rc != 0 or bad or "BEGIN_ENCRYPTION" not in keywords or "END_ENCRYPTION" not in keywords:
        if stderr_text.strip():
            print(stderr_text, end="" if stderr_text.endswith("\n") else "\n", file=sys.stderr, flush=True)
        fail(f"gpg encryption failed (exit={rc}, bad_status={bad})")


def _verify_decrypt_status(rc: int, status_lines: list[tuple[str, list[str]]], stderr_text: str) -> None:
    keywords = {k for k, _ in status_lines}
    bad = sorted(keywords & FORBIDDEN_STATUS_KEYWORDS)
    if rc != 0 or bad or "DECRYPTION_OKAY" not in keywords:
        if stderr_text.strip():
            print(stderr_text, end="" if stderr_text.endswith("\n") else "\n", file=sys.stderr, flush=True)
        fail(f"gpg decryption failed or integrity check failed (exit={rc}, bad_status={bad})")

    info_entries = [args for k, args in status_lines if k == "DECRYPTION_INFO"]
    if len(info_entries) != 1 or len(info_entries[0]) < 2:
        fail("gpg decryption missing valid DECRYPTION_INFO status")
    mdc_method = info_entries[0][0]
    cipher_algo = info_entries[0][1]
    aead_algo = info_entries[0][2] if len(info_entries[0]) >= 3 else "0"
    if cipher_algo != GPG_CIPHER_AES256:
        fail(f"unexpected gpg cipher algorithm id: {cipher_algo!r} (expected AES256={GPG_CIPHER_AES256!r})")
    has_mdc = mdc_method == GPG_MDC_SHA1 and "GOODMDC" in keywords
    has_aead = aead_algo not in ("", "0")
    if not (has_mdc or has_aead):
        fail("gpg decryption rejected: ciphertext lacks verified integrity protection (MDC or AEAD)")


def _is_canonical_tar_path(raw_name: str, *, is_dir: bool) -> tuple[bool, str]:
    if not raw_name or "\x00" in raw_name or "\\" in raw_name:
        return False, ""
    if raw_name.startswith("/"):
        return False, ""
    if is_dir:
        if raw_name.endswith("//"):
            return False, ""
        name = raw_name[:-1] if raw_name.endswith("/") else raw_name
    else:
        if raw_name.endswith("/"):
            return False, ""
        name = raw_name
    if not deploy._is_safe_rel_path(name):
        return False, ""
    if is_dir:
        return deploy._is_allowed_bundle_dir(name), name
    return deploy._is_allowed_bundle_file(name), name


def create_bundle_tar(bundle_dir: Path, tar_path: Path) -> list[str]:
    """Validate `bundle_dir` and pack only allowlisted regular files into a deterministic tar."""
    deploy.validate_and_stage_bundle(bundle_dir, staging_dir=None)

    files: list[tuple[str, Path]] = []
    for current, dirnames, filenames in os.walk(bundle_dir, topdown=True, followlinks=False):
        cur = Path(current)
        dirnames.sort()
        filenames.sort()
        for dname in dirnames:
            full = cur / dname
            st = os.lstat(full)
            rel = full.relative_to(bundle_dir).as_posix()
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                fail(f"non-directory or symlink found while packing bundle: {rel}")
            if not deploy._is_allowed_bundle_dir(rel):
                fail(f"disallowed directory while packing bundle: {rel}")
        for fname in filenames:
            full = cur / fname
            st = os.lstat(full)
            rel = full.relative_to(bundle_dir).as_posix()
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                fail(f"non-regular file or symlink found while packing bundle: {rel}")
            if not deploy._is_allowed_bundle_file(rel):
                fail(f"disallowed file while packing bundle: {rel}")
            files.append((rel, full))

    files.sort(key=lambda item: item[0])
    if len(files) > MAX_TAR_MEMBERS:
        fail(f"bundle exceeds maximum member count ({MAX_TAR_MEMBERS})")

    total_bytes = 0
    fd = os.open(tar_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as raw_out:
        with tarfile.open(fileobj=raw_out, mode="w", format=tarfile.PAX_FORMAT) as tf:
            for rel, src in files:
                src_fd = os.open(src, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
                with os.fdopen(src_fd, "rb") as fh:
                    data = fh.read()
                total_bytes += len(data)
                if total_bytes > MAX_TAR_TOTAL_BYTES:
                    fail(f"bundle exceeds maximum uncompressed size ({MAX_TAR_TOTAL_BYTES} bytes)")
                info = tarfile.TarInfo(name=rel)
                info.type = tarfile.REGTYPE
                info.size = len(data)
                info.mode = 0o644
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                info.mtime = 0
                tf.addfile(info, io.BytesIO(data))
    return [rel for rel, _ in files]


def encrypt_tar_file(
    tar_path: Path,
    out_path: Path,
    passphrase: bytes,
    *,
    strip_env_names: tuple[str, ...] = (DEFAULT_PASSPHRASE_ENV,),
) -> None:
    if os.path.lexists(out_path):
        st = os.lstat(out_path)
        if stat.S_ISLNK(st.st_mode):
            fail(f"output path must not be a symlink: {out_path}")
        if stat.S_ISDIR(st.st_mode):
            fail(f"output path must be a file, not a directory: {out_path}")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_fd, tmp_name = tempfile.mkstemp(prefix=".bundle-enc-", suffix=".tmp", dir=out_path.parent)
    os.close(tmp_fd)
    tmp_path = Path(tmp_name)
    try:
        os.chmod(tmp_path, 0o600)
        rc, status_lines, stderr_text = _run_gpg(
            [
                "--symmetric",
                "--cipher-algo",
                "AES256",
                "--s2k-digest-algo",
                "SHA256",
                "--force-mdc",
                "--output",
                str(tmp_path),
                str(tar_path),
            ],
            passphrase,
            strip_env_names=strip_env_names,
        )
        _verify_encrypt_status(rc, status_lines, stderr_text)
        if tmp_path.stat().st_size == 0:
            fail("gpg produced empty ciphertext")
        os.replace(tmp_path, out_path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def decrypt_to_tar_file(
    enc_path: Path,
    tar_path: Path,
    passphrase: bytes,
    *,
    strip_env_names: tuple[str, ...] = (DEFAULT_PASSPHRASE_ENV,),
) -> None:
    try:
        st = os.lstat(enc_path)
    except OSError as err:
        fail(f"encrypted artifact unavailable: {enc_path} ({err})")
    if stat.S_ISLNK(st.st_mode):
        fail(f"encrypted artifact must not be a symlink: {enc_path}")
    if not stat.S_ISREG(st.st_mode):
        fail(f"encrypted artifact must be a regular file: {enc_path}")
    if st.st_size == 0:
        fail(f"encrypted artifact is empty: {enc_path}")

    rc, status_lines, stderr_text = _run_gpg(
        [
            "--decrypt",
            "--output",
            str(tar_path),
            str(enc_path),
        ],
        passphrase,
        strip_env_names=strip_env_names,
    )
    _verify_decrypt_status(rc, status_lines, stderr_text)
    if not tar_path.is_file() or tar_path.stat().st_size == 0:
        fail("gpg decryption produced empty tar output")


def _prepare_empty_out_dir(out_dir: Path) -> bool:
    """Return True if this function created `out_dir`."""
    if os.path.lexists(out_dir):
        st = os.lstat(out_dir)
        if stat.S_ISLNK(st.st_mode):
            fail(f"output directory must not be a symlink: {out_dir}")
        if not stat.S_ISDIR(st.st_mode):
            fail(f"output path exists and is not a directory: {out_dir}")
        if os.listdir(out_dir):
            fail(f"output directory must be empty: {out_dir}")
        os.chmod(out_dir, 0o700)
        return False
    out_dir.mkdir(parents=True, mode=0o700, exist_ok=False)
    os.chmod(out_dir, 0o700)
    return True


def _clear_dir_contents(directory: Path) -> None:
    for entry in list(directory.iterdir()):
        if entry.is_symlink() or not entry.is_dir():
            entry.unlink(missing_ok=True)
        else:
            shutil.rmtree(entry, ignore_errors=True)


def safe_extract_tar(tar_path: Path, out_dir: Path) -> list[str]:
    """Validate every tar member before extracting allowlisted regular files only."""
    created_root = _prepare_empty_out_dir(out_dir)
    out_root = out_dir.resolve()
    succeeded = False
    try:
        try:
            tf = tarfile.open(tar_path, mode="r:*")
        except (tarfile.TarError, OSError) as err:
            fail(f"invalid decrypted tar archive: {err}")
        with tf:
            members = tf.getmembers()
            if not members:
                fail("decrypted tar archive is empty")
            if len(members) > MAX_TAR_MEMBERS:
                fail(f"decrypted tar archive exceeds maximum member count ({MAX_TAR_MEMBERS})")

            seen_files: set[str] = set()
            seen_dirs: set[str] = set()
            file_members: list[tuple[str, tarfile.TarInfo]] = []
            total_bytes = 0

            for member in members:
                if member.issym():
                    fail(f"symlink not allowed in tar archive: {member.name!r}")
                if member.islnk():
                    fail(f"hardlink not allowed in tar archive: {member.name!r}")
                if member.isdev() or member.ischr() or member.isblk() or member.isfifo():
                    fail(f"special file not allowed in tar archive: {member.name!r}")
                if member.isdir():
                    ok, norm_dir = _is_canonical_tar_path(member.name, is_dir=True)
                    if not ok:
                        fail(f"disallowed or unsafe directory path in tar archive: {member.name!r}")
                    if norm_dir in seen_dirs:
                        fail(f"duplicate directory entry in tar archive: {norm_dir!r}")
                    seen_dirs.add(norm_dir)
                    continue
                if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
                    fail(f"unsupported tar entry type {member.type!r} for {member.name!r}")
                ok, norm_file = _is_canonical_tar_path(member.name, is_dir=False)
                if not ok:
                    fail(f"disallowed or unsafe file path in tar archive: {member.name!r}")
                if norm_file in seen_files:
                    fail(f"duplicate file entry in tar archive: {norm_file!r}")
                if member.size < 0:
                    fail(f"negative file size in tar archive: {norm_file!r}")
                total_bytes += member.size
                if total_bytes > MAX_TAR_TOTAL_BYTES:
                    fail(f"decrypted tar archive exceeds maximum uncompressed size ({MAX_TAR_TOTAL_BYTES} bytes)")
                seen_files.add(norm_file)
                file_members.append((norm_file, member))

            overlap = seen_files & seen_dirs
            if overlap:
                fail(f"tar archive contains conflicting file/directory names: {sorted(overlap)}")
            if not file_members:
                fail("decrypted tar archive contains no regular files")

            for norm_file, member in file_members:
                dest = out_root / norm_file
                parent = dest.parent
                if not parent.resolve().is_relative_to(out_root) or not dest.resolve().is_relative_to(out_root):
                    fail(f"tar extraction path escaped target directory: {norm_file!r}")
                parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                extracted = tf.extractfile(member)
                if extracted is None:
                    fail(f"failed to read regular file from tar archive: {norm_file!r}")
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(dest, flags, 0o600)
                written = 0
                with extracted, os.fdopen(fd, "wb") as out_fh:
                    while True:
                        chunk = extracted.read(65536)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > member.size:
                            fail(f"tar entry exceeded declared size: {norm_file!r}")
                        out_fh.write(chunk)
                if written != member.size:
                    fail(f"tar entry truncated: {norm_file!r} ({written} != {member.size})")

        verified, _, _ = deploy.validate_and_stage_bundle(out_root, staging_dir=None)
        succeeded = True
        return verified
    finally:
        if not succeeded:
            if created_root:
                shutil.rmtree(out_dir, ignore_errors=True)
            elif out_dir.is_dir() and not out_dir.is_symlink():
                _clear_dir_contents(out_dir)


def encrypt_bundle(bundle_dir: Path, out_path: Path, passphrase: bytes, passphrase_env: str) -> list[str]:
    with tempfile.TemporaryDirectory(prefix="monoid-link-pack-") as tmp:
        tar_path = Path(tmp) / "bundle.tar"
        packed = create_bundle_tar(bundle_dir, tar_path)
        encrypt_tar_file(tar_path, out_path, passphrase, strip_env_names=(DEFAULT_PASSPHRASE_ENV, passphrase_env))
    return packed


def decrypt_bundle(enc_path: Path, out_dir: Path, passphrase: bytes, passphrase_env: str) -> list[str]:
    with tempfile.TemporaryDirectory(prefix="monoid-link-unpack-") as tmp:
        tar_path = Path(tmp) / "bundle.tar"
        decrypt_to_tar_file(enc_path, tar_path, passphrase, strip_env_names=(DEFAULT_PASSPHRASE_ENV, passphrase_env))
        verified = safe_extract_tar(tar_path, out_dir)
    return verified


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Encrypt or decrypt monoid.link Actions bundle artifacts")
    sub = parser.add_subparsers(dest="command", required=True)

    enc = sub.add_parser("encrypt", help="Validate, tar, and symmetrically encrypt a bundle directory")
    enc.add_argument("--bundle-dir", required=True, type=Path, help="Verified bundle directory")
    enc.add_argument("--out", required=True, type=Path, help="Output ciphertext file path")
    enc.add_argument("--passphrase-env", default=DEFAULT_PASSPHRASE_ENV, help="Environment variable holding key")

    dec = sub.add_parser("decrypt", help="Decrypt, verify integrity, and safely extract a bundle archive")
    dec.add_argument("--in", dest="in_path", required=True, type=Path, help="Input ciphertext file path")
    dec.add_argument("--out-dir", required=True, type=Path, help="New or empty output directory")
    dec.add_argument("--passphrase-env", default=DEFAULT_PASSPHRASE_ENV, help="Environment variable holding key")

    args: Any = parser.parse_args(argv)
    passphrase = read_passphrase(args.passphrase_env)

    if args.command == "encrypt":
        packed = encrypt_bundle(args.bundle_dir, args.out, passphrase, args.passphrase_env)
        print(f"Encrypted bundle ({len(packed)} files) -> {args.out}", flush=True)
        return 0
    if args.command == "decrypt":
        verified = decrypt_bundle(args.in_path, args.out_dir, passphrase, args.passphrase_env)
        print(f"Decrypted and verified bundle ({len(verified)} files) -> {args.out_dir}", flush=True)
        return 0
    fail(f"unknown command: {args.command}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
