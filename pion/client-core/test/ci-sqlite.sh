#!/usr/bin/env bash
# The SQLite the client core's tests link in CI: the one the apps carry (the `libsqlite3-sys` that client/Cargo.lock
# names, its source checked against the lock), built with the options that crate's build.rs gives it. The runner's own is
# years older, plans and writes some reads another way, and is slower.
#
#   ci-sqlite.sh key         a cache key's last part: this script's and the locked crate's
#   ci-sqlite.sh build DIR   makes DIR/libsqlite3.so.0, whole or not at all
#
# The tests link `-lsqlite3` as ever; LD_LIBRARY_PATH=DIR has them load this one.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
read -r version sum < <(awk '
  $0 == "name = \"libsqlite3-sys\"" { found = 1; next }
  found && $1 == "version" { v = $3 }
  found && $1 == "checksum" { print v, $3; exit }
  found && /^\[\[package\]\]/ { exit }
' "$root/client/Cargo.lock" | tr -d '"') || true
[[ "${version:-}" =~ ^[0-9A-Za-z.+-]+$ && "${sum:-}" =~ ^[0-9a-f]{64}$ ]] || {
  echo "ci-sqlite.sh: client/Cargo.lock names no libsqlite3-sys with a checksum" >&2
  exit 1
}

case "${1:-}" in
  key)
    { echo "$sum"; cat "${BASH_SOURCE[0]}"; } | sha256sum | cut -c1-32
    ;;
  build)
    out="${2:?a directory}"
    mkdir -p "$out"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    curl -sSfL --retry 3 --max-time 60 -o "$tmp/crate" "https://static.crates.io/crates/libsqlite3-sys/libsqlite3-sys-$version.crate"
    echo "$sum  $tmp/crate" | sha256sum -c --quiet -
    tar xzf "$tmp/crate" -C "$tmp"
    # (build.rs's options for `bundled`)
    cc -O3 -fPIC -shared -Wl,-soname,libsqlite3.so.0 -Wl,-Bsymbolic -fno-semantic-interposition -fno-plt \
      -DSQLITE_CORE -DSQLITE_DEFAULT_FOREIGN_KEYS=1 -DSQLITE_ENABLE_API_ARMOR -DSQLITE_ENABLE_COLUMN_METADATA \
      -DSQLITE_ENABLE_DBSTAT_VTAB -DSQLITE_ENABLE_FTS3 -DSQLITE_ENABLE_FTS3_PARENTHESIS -DSQLITE_ENABLE_FTS5 \
      -DSQLITE_ENABLE_JSON1 -DSQLITE_ENABLE_LOAD_EXTENSION=1 -DSQLITE_ENABLE_MEMORY_MANAGEMENT -DSQLITE_ENABLE_RTREE \
      -DSQLITE_ENABLE_STAT4 -DSQLITE_SOUNDEX -DSQLITE_THREADSAFE=1 -DSQLITE_USE_URI -DHAVE_USLEEP=1 -DHAVE_ISNAN \
      -DHAVE_LOCALTIME_R -D_POSIX_THREAD_SAFE_FUNCTIONS \
      "$tmp/libsqlite3-sys-$version/sqlite3/sqlite3.c" -o "$tmp/lib" -lm
    mv "$tmp/lib" "$out/.libsqlite3.so.0.part"
    mv "$out/.libsqlite3.so.0.part" "$out/libsqlite3.so.0"
    ;;
  *)
    echo "usage: ci-sqlite.sh key | build DIR" >&2
    exit 2
    ;;
esac
