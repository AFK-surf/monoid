#!/bin/sh
# Run after pionc's wasm-opt, before Vite hashes the package. Keep the original for fallback.
#   sh split-web-core.sh DIR --instrument /path/to/instrumented.wasm
#   STILLFAIL_WEB_CORE_PROFILE=/path/to/merged.prof sh split-web-core.sh DIR
# For the page, use DIR --app [--instrument OUT] and STILLFAIL_WEB_APP_PROFILE.
# Collect __write_profile from the instrumented module at sign-in, the chat list and an open chat.
# Merge the runs with wasm-split --merge-profiles. Binaryen checks the profile against the input.
set -eu
dir=${1:?expected the web bundle directory}
shift
name=core
profile=${STILLFAIL_WEB_CORE_PROFILE:-}
keep=${STILLFAIL_WEB_CORE_KEEP:-}
if [ "${1:-}" = --app ]; then
  shift
  name=stillfail_web
  profile=${STILLFAIL_WEB_APP_PROFILE:-}
  keep=${STILLFAIL_WEB_APP_KEEP:-}
fi
split=${WASM_SPLIT:-wasm-split}
if ! "$split" --version | grep -Eq '^wasm-split version 134([^[:alnum:]_]|$)'; then
  echo "split-web-core.sh: set WASM_SPLIT to Binaryen 134's wasm-split" >&2
  exit 1
fi

# Enable just the features pionc uses. --all-features can produce compact imports.
run_split() {
  "$split" "$dir/$name.wasm" --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
    --enable-nontrapping-float-to-int --enable-multivalue --enable-reference-types --enable-simd \
    --strip-debug "$@"
}
if [ "${1:-}" = --instrument ]; then
  run_split --instrument -o "${2:?expected an output path outside the web bundle}"
  exit 0
fi

if [ "$#" != 0 ] || [ -z "$profile" ]; then
  echo "split-web-core.sh: expected a profile for the optimized $name.wasm" >&2
  exit 1
fi
stage=$(mktemp -d "$dir/.split-$name.XXXXXX")
trap 'rm -rf "$stage"' EXIT
set -- --profile "$profile" --import-namespace primary --placeholder-namespace deferred --export-prefix __s_
if [ -n "$keep" ]; then
  set -- "$@" --keep-funcs "@$keep"
fi
run_split "$@" -o1 "$stage/$name.hot.wasm" -o2 "$stage/$name.cold.wasm"
mv "$stage/$name.hot.wasm" "$stage/$name.cold.wasm" "$dir/"
