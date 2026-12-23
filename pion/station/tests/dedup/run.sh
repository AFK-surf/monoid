#!/usr/bin/env bash
# Run from a reflink-capable volume with LIBRARY_PATH pointing to libstillfail_shell.a.
set -euo pipefail
pkg=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "$PWD/.dedup-test.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
tmp=$(mktemp -d /dev/shm/dedup-test.XXXXXXXX)
trap 'rm -rf "$work" "$tmp"' EXIT
pionc build --release "$pkg" -o "$work/check"
cd "$work"
./check "$tmp"
