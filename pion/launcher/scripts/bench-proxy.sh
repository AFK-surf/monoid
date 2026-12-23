#!/usr/bin/env bash
# Compare the same loopback transfer through the Rust and C copy loops.
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/launcher-bench.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
cc -std=c11 -O2 -pthread -Wall -Wextra -Werror -DPROXY_BENCH -c tests/proxy_test.c -o "$work/proxy.o"
rustc --edition 2024 -C opt-level=s -C lto -C codegen-units=1 -C panic=abort \
  -C link-arg="$work/proxy.o" tests/proxy_bench.rs -o "$work/bench"
bash scripts/isolated.sh "$work/bench"
