#!/usr/bin/env bash
# Runs a command on a Mac with the SQLite the apps carry, the one CI's tests load (ci-sqlite.sh). The tests link
# `-lsqlite3`, on a Mac Apple's own: it keeps a closed database's WAL files and counts pages and steps another way,
# and tests that pass in CI fail on it.
#
#   mac-sqlite.sh pionc test --release pion/client-core
#
# The command is started as it is: one behind a program of the system's (`env`, `sh`) loads Apple's again, since macOS
# takes DYLD_LIBRARY_PATH from those.
set -euo pipefail

[ "$(uname -s)" = Darwin ] || { echo "mac-sqlite.sh: for a Mac (Linux: ci-sqlite.sh build)" >&2; exit 2; }
[ "$#" -gt 0 ] || { echo "usage: mac-sqlite.sh COMMAND [ARG...]" >&2; exit 2; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
key="$( { bash "$here/ci-sqlite.sh" key; cat "${BASH_SOURCE[0]}"; } | shasum -a 256 | cut -c1-32)"
out="$HOME/.cache/pion-core-sqlite-mac/$key-$(uname -m)"
if [ ! -f "$out/libsqlite3.dylib" ]; then
  read -r version sum < <(awk '
    $0 == "name = \"libsqlite3-sys\"" { found = 1; next }
    found && $1 == "version" { v = $3 }
    found && $1 == "checksum" { print v, $3; exit }
  ' "$here/../../../client/Cargo.lock" | tr -d '"') || true
  # (the options ci-sqlite.sh builds with)
  options=()
  while read -r option; do options+=("$option"); done < <(sed -n '/^    cc /,/sqlite3\.c"/p' "$here/ci-sqlite.sh" | grep -oE -- '-D[A-Z0-9_]+(=[0-9]+)?')
  [ "${#options[@]}" -gt 0 ] || { echo "mac-sqlite.sh: ci-sqlite.sh names no options" >&2; exit 1; }
  mkdir -p "$out"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -sSfL --retry 3 --max-time 60 -o "$tmp/crate" "https://static.crates.io/crates/libsqlite3-sys/libsqlite3-sys-$version.crate"
  echo "$sum  $tmp/crate" | shasum -a 256 -c - > /dev/null
  tar xzf "$tmp/crate" -C "$tmp"
  cc -O3 -dynamiclib -install_name /usr/lib/libsqlite3.dylib -compatibility_version 9.0.0 -current_version 9.0.0 \
    "${options[@]}" "$tmp/libsqlite3-sys-$version/sqlite3/sqlite3.c" -o "$tmp/lib"
  # (whole or not at all, for another run beside this one)
  mv "$tmp/lib" "$out/.part.$$"
  mv "$out/.part.$$" "$out/libsqlite3.dylib"
  rm -rf "$tmp"
  trap - EXIT
fi
DYLD_LIBRARY_PATH="$out${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}" exec "$@"
