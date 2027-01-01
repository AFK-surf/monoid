#!/usr/bin/env python3
"""Update scripts/native.ts's pinned MAR_VERSION and 5-platform SHA-256 sums
from an AFK-surf/agent-runtime GitHub Release.

stdlib-only; exits 0 whether an update was applied or already up to date.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.request

REPO = "AFK-surf/agent-runtime"
TARGETS = (
    ("darwin-arm64", "darwin-arm64.tar.gz"),
    ("linux-x64", "linux-x64.tar.gz"),
    ("linux-arm64", "linux-arm64.tar.gz"),
    ("win32-x64", "windows-x64.zip"),
    ("win32-arm64", "windows-arm64.zip"),
)

SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
MAR_VERSION_RE = re.compile(r'^(const MAR_VERSION = ")([^"]+)(";)$', re.MULTILINE)


def parse_semver(raw: str) -> tuple[int, int, int]:
    m = SEMVER_RE.match(raw.strip())
    if not m:
        raise ValueError(f"invalid mar version: {raw!r}")
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def fetch_bytes(url: str, token: str = "") -> bytes:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "monoid-bump-mar",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()


def fetch_release(version: str | None, token: str = "") -> tuple[str, str]:
    if version:
        tag = version if version.startswith("v") else f"v{version}"
        url = f"https://api.github.com/repos/{REPO}/releases/tags/{tag}"
    else:
        url = f"https://api.github.com/repos/{REPO}/releases/latest"
    rel = json.loads(fetch_bytes(url, token).decode("utf-8"))
    tag = str(rel.get("tag_name", "")).strip()
    parse_semver(tag)
    ver = tag.lstrip("v")
    sums_url = ""
    for asset in rel.get("assets") or []:
        if asset.get("name") == "SHA256SUMS":
            sums_url = str(asset.get("browser_download_url", ""))
            break
    if not sums_url:
        raise RuntimeError(f"release {tag} has no SHA256SUMS asset")
    sums_text = fetch_bytes(sums_url, token).decode("utf-8")
    return ver, sums_text


def parse_sha256sums(version: str, text: str) -> dict[str, str]:
    by_name: dict[str, str] = {}
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) < 2:
            continue
        digest, fname = parts[0].lower(), parts[1].lstrip("*")
        if SHA256_RE.match(digest):
            by_name[fname] = digest
    result: dict[str, str] = {}
    missing: list[str] = []
    for target, archive in TARGETS:
        fname = f"mar-v{version}-{archive}"
        digest = by_name.get(fname)
        if not digest:
            missing.append(fname)
        else:
            result[target] = digest
    if missing:
        raise RuntimeError(f"SHA256SUMS for v{version} missing entries: {', '.join(missing)}")
    return result


def update_native_ts(src: str, new_version: str, sums: dict[str, str], allow_downgrade: bool = False) -> tuple[str, str, bool]:
    m = MAR_VERSION_RE.search(src)
    if not m:
        raise RuntimeError("could not locate MAR_VERSION in scripts/native.ts")
    old_version = m.group(2)
    old_sv = parse_semver(old_version)
    new_sv = parse_semver(new_version)
    if new_sv == old_sv:
        return src, old_version, False
    if new_sv < old_sv and not allow_downgrade:
        return src, old_version, False

    out = MAR_VERSION_RE.sub(rf"\g<1>{new_version}\g<3>", src, count=1)
    for target, archive in TARGETS:
        digest = sums[target]
        pat = re.compile(
            rf'(  "{re.escape(target)}": \{{ url: MAR_URL\("{re.escape(archive)}"\), sha256: ")([0-9a-f]{{64}})(" \}},)'
        )
        out, n = pat.subn(rf"\g<1>{digest}\g<3>", out, count=1)
        if n != 1:
            raise RuntimeError(f"could not update MAR entry for {target} in scripts/native.ts")
    return out, old_version, True


def write_outputs(path: str | None, values: dict[str, str]) -> None:
    if not path:
        return
    with open(path, "a", encoding="utf-8") as f:
        for k, v in values.items():
            f.write(f"{k}={v}\n")


def main() -> int:
    ap = argparse.ArgumentParser(description="Bump bundled MAR version in scripts/native.ts")
    ap.add_argument("--native-ts", default="scripts/native.ts")
    ap.add_argument("--version", default="", help="Specific version (e.g. v0.1.27); defaults to latest release")
    ap.add_argument("--sums-file", default="", help="Local SHA256SUMS file (requires --version; skips network)")
    ap.add_argument("--allow-downgrade", action="store_true")
    ap.add_argument("--github-output", default="")
    args = ap.parse_args()

    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    if args.sums_file:
        if not args.version:
            ap.error("--sums-file requires --version")
        parse_semver(args.version)
        new_version = args.version.lstrip("v")
        with open(args.sums_file, "r", encoding="utf-8") as f:
            sums_text = f.read()
    else:
        new_version, sums_text = fetch_release(args.version.strip() or None, token)

    sums = parse_sha256sums(new_version, sums_text)
    with open(args.native_ts, "r", encoding="utf-8") as f:
        src = f.read()

    updated_src, old_version, changed = update_native_ts(src, new_version, sums, args.allow_downgrade)
    if changed:
        with open(args.native_ts, "w", encoding="utf-8") as f:
            f.write(updated_src)

    write_outputs(
        args.github_output or None,
        {
            "updated": "true" if changed else "false",
            "old_version": old_version,
            "new_version": new_version,
        },
    )
    print(f"updated={'true' if changed else 'false'} old_version={old_version} new_version={new_version}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
