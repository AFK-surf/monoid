#!/bin/sh
# Build both channels from full history, then put them once the release is out.
# CI splits these phases so each part can publish the same files from a shallow checkout.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
usage() { echo "usage: changelog-put.sh [--build DIR | --from DIR]" >&2; exit 2; }
case $# in
  0) mode=both ;;
  2) mode=$1; case "$mode" in --build|--from) ;; *) usage ;; esac; [ -n "$2" ] || usage ;;
  *) usage ;;
esac

if [ "$mode" = --build ]; then
  out=$2
  mkdir -p -- "$out"
else
  # release-put.sh uploads the whole directory. Never pass it an artifact directory.
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
fi
if [ "$mode" = --from ]; then
  for name in changelog changelog-stable; do
    file=$2/$name.json
    if [ ! -f "$file" ] || [ ! -s "$file" ] || [ -L "$file" ]; then
      echo "missing or invalid $file" >&2
      exit 1
    fi
    cp -- "$file" "$out/"
  done
else
  node "$root/scripts/changelog.ts" > "$out/changelog.json"
  node "$root/scripts/changelog.ts" --stable > "$out/changelog-stable.json"
fi
counts=$(node -e '
  const fs = require("node:fs");
  for (const name of ["changelog", "changelog-stable"]) {
    const entries = JSON.parse(fs.readFileSync(process.argv[1] + "/" + name + ".json", "utf8"));
    if (!Array.isArray(entries)) throw new Error(name + ".json must be an array");
    console.log(name + ": " + entries.length + " entries");
  }
' -- "$out")
if [ "$mode" != --build ]; then
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || (cd "$root/cloud" && pnpm install --frozen-lockfile --prefer-offline > /dev/null)
  sh "$root/scripts/release-put.sh" "$out"
fi
printf '%s\n' "$counts"
