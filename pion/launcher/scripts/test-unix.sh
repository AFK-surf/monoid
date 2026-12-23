#!/usr/bin/env bash
# No signal tests on the host. Each invocation gets its own init and procfs.
set -euo pipefail
base="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/launcher-test.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
cd "$work"
for mode in release sanitized; do
  flags=(-O2 -Wall -Wextra -Werror -std=c11 -DSF_SPARSE_MAPS)
  if [[ "$mode" == sanitized ]]; then flags+=(-fno-omit-frame-pointer -fsanitize=address,undefined -fno-sanitize-recover=all -no-pie); fi
  cc "${flags[@]}" "$base/tests/unix_test.c" -o "$mode"
  cc "${flags[@]}" -pthread "$base/tests/proxy_test.c" -o "proxy-$mode"
  "$base/scripts/isolated.sh" "./$mode"
  "$base/scripts/isolated.sh" "./proxy-$mode"
done
