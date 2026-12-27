#!/bin/sh
# Run after pionc's wasm-opt, before Vite hashes the package. Keep the original for fallback.
#   sh split-web-core.sh DIR --instrument /path/to/instrumented.wasm
#   STILLFAIL_WEB_CORE_PROFILE=/path/to/merged.prof sh split-web-core.sh DIR
# Collect __write_profile from the instrumented core at sign-in, the chat list and an open chat.
# Merge the runs with wasm-split --merge-profiles. Binaryen checks the profile against the input.
set -eu
dir=${1:?expected the web bundle directory}
split=${WASM_SPLIT:-wasm-split}
if ! "$split" --version | grep -Eq '^wasm-split version 134([^[:alnum:]_]|$)'; then
  echo "split-web-core.sh: set WASM_SPLIT to Binaryen 134's wasm-split" >&2
  exit 1
fi

# Enable just the features pionc uses. --all-features can produce compact imports.
run_split() {
  "$split" "$dir/core.wasm" --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
    --enable-nontrapping-float-to-int --enable-multivalue --enable-reference-types --enable-simd \
    --strip-debug "$@"
}
if [ "${2:-}" = --instrument ]; then
  run_split --instrument -o "${3:?expected an output path outside the web bundle}"
  exit 0
fi

profile=${STILLFAIL_WEB_CORE_PROFILE:?expected a profile for the optimized core.wasm}
stage=$(mktemp -d "$dir/.split-core.XXXXXX")
trap 'rm -rf "$stage"' EXIT
set -- --profile "$profile" --import-namespace primary --placeholder-namespace deferred --export-prefix __s_
if [ -n "${STILLFAIL_WEB_CORE_KEEP:-}" ]; then
  set -- "$@" --keep-funcs "@$STILLFAIL_WEB_CORE_KEEP"
fi
run_split "$@" -o1 "$stage/core.hot.wasm" -o2 "$stage/core.cold.wasm"
mv "$stage/core.hot.wasm" "$stage/core.cold.wasm" "$dir/"
