#!/usr/bin/env bash
# LIBRARY_PATH points to the release station shell archive. Keep generated
# lockfiles, scratch data and binaries outside both production workspaces.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
pion=$(cd "$here/../../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir src
cp "$here/main.pion" src/
cat >pion.toml <<MANIFEST
[package]
name = "zstd_contract"
version = "0.1.0"
[dependencies]
host_shim = { path = "$pion/station/packages/host_shim" }
[link.linux]
c_sources = ["$pion/station/packages/host_shim/native/station_host.c"]
libs = ["stillfail_shell", "pthread", "dl", "m"]
MANIFEST
pionc build --release -o driver .
python3 "$here/contract.py"
