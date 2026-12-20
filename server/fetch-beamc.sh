#!/usr/bin/env bash
# Install the pinned beamc release (compiler + runtimes) with SHA256SUMS verification.
# Never builds beamc from source.
set -euo pipefail

VERSION="v2026.12.18"
SUMS_SHA256="0ecd841253789c806fac8defcb5e254d91d196e2e85d2f6616cf9f4176095b34"
BASE_URL="https://github.com/AFK-surf/beamc/releases/download/${VERSION}"
DEST="${BEAMC_CACHE_DIR:-$HOME/.cache/monoid-server/beamc-${VERSION}}"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform="linux-x86_64" ;;
  Linux-aarch64|Linux-arm64) platform="linux-aarch64" ;;
  Darwin-arm64) platform="macos-aarch64" ;;
  *) echo "fetch-beamc.sh: unsupported platform $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

marker="$DEST/.installed-${platform}"
if [[ -f "$marker" && "$(cat "$marker")" == "$SUMS_SHA256" && -x "$DEST/bin/beamc" ]]; then
  echo "$DEST/bin/beamc"
  exit 0
fi

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

verify() {
  local actual
  actual="$(sha256 "$1")"
  if [[ "$actual" != "$2" ]]; then
    echo "fetch-beamc.sh: sha256 mismatch for $(basename "$1"): expected $2, got $actual" >&2
    exit 1
  fi
}

mkdir -p "$(dirname "$DEST")"
tmp="$(mktemp -d "$(dirname "$DEST")/.beamc-fetch.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

download() {
  curl --fail --silent --show-error --location --retry 5 --retry-all-errors \
    --connect-timeout 10 --speed-limit 10000 --speed-time 10 -o "$tmp/$1" "$BASE_URL/$1"
}

compiler="beamc-${VERSION}-${platform}.tar.gz"
runtimes="beamc-${VERSION}-runtimes.tar.gz"
download SHA256SUMS.txt
verify "$tmp/SHA256SUMS.txt" "$SUMS_SHA256"

download "$compiler" &
compiler_pid=$!
download "$runtimes"
wait "$compiler_pid"

for archive in "$compiler" "$runtimes"; do
  expected="$(awk -v name="$archive" '$2 == name { print $1 }' "$tmp/SHA256SUMS.txt")"
  verify "$tmp/$archive" "${expected:-missing}"
done

rm -rf "$DEST"
mkdir -p "$DEST"
tar -xzf "$tmp/$compiler" -C "$DEST" --strip-components=1
tar -xzf "$tmp/$runtimes" -C "$DEST" --strip-components=1
printf '%s\n' "$SUMS_SHA256" > "$marker"
test -x "$DEST/bin/beamc"
echo "$DEST/bin/beamc"
