#!/usr/bin/env bash
# The whole `pion/plugin_sdk` gate: format, check, release-mode tests, then the example plugins
# built for `--target wasm32 --wasm-plugin` and verified by `monoid-plugin verify`.
#
# usage: pion/plugin_sdk/scripts/ci.sh [<out-dir>]
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="${1:-$(mktemp -d)}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

ENV_OUT="$(sh "$repo/pion/station/scripts/ensure-pionc.sh" --print-env)"
eval "$ENV_OUT"
export PIONC

"$PIONC" fmt --check "$here"
"$PIONC" check --locked --json "$here" > "$out/check.json" || {
  cat "$out/check.json"
  exit 1
}
"$PIONC" test --release --locked --json "$here" > "$out/test.json" || {
  cat "$out/test.json"
  exit 1
}
grep -q '"failed":0' "$out/test.json" || {
  cat "$out/test.json"
  exit 1
}
bash "$here/scripts/examples.sh" "$out"
# Verify the three committed runtime Wasm artifacts (Pion ACP, Pion HTTP+SSE, zero-WASI Rust template)
# plus a minimal documented provider.runtime manifest against `monoid-plugin verify --json`.
for pair in \
  "$here/examples/runtime_acp_demo/manifest.json:$out/runtime_acp_demo.wasm" \
  "$here/examples/runtime_http_sse_demo/manifest.json:$out/runtime_http_sse_demo.wasm" \
  "$here/templates/runtime_rust/manifest.json:$repo/pion/station-host/host_plugins/testdata/runtime_rust_demo.wasm"
do
  m="${pair%%:*}"
  w="${pair#*:}"
  if [ ! -f "$w" ]; then
    echo "missing runtime wasm artifact: $w" >&2
    exit 1
  fi
  "$out/monoid-plugin" verify --json "$m" "$w" > "$out/verify-$(basename "$w").json" || {
    cat "$out/verify-$(basename "$w").json"
    exit 1
  }
  grep -q '"pionRtImports":0' "$out/verify-$(basename "$w").json"
done
doc_sha="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$out/runtime_http_sse_demo.wasm")"
cat > "$out/doc_runtime_manifest.json" <<EOF
{
  "schema": 1,
  "id": "monoid.doc.runtime-example",
  "version": "0.1.0",
  "name": "Doc runtime example",
  "summary": "Minimal documented provider.runtime manifest checked by CI.",
  "abi": "monoid-plugin-v1",
  "apiVersions": { "provider.runtime": "v1alpha1" },
  "wasm": { "file": "runtime_http_sse_demo.wasm", "sha256": "${doc_sha}", "profile": "core1+bulk+signext" },
  "contributes": {
    "provider": {
      "kind": "runtime",
      "label": "Doc Runtime",
      "transports": ["http_sse"],
      "framing": "sse",
      "capabilities": ["cancel", "usage"]
    }
  },
  "capabilities": {
    "http": { "outbound": ["https://runtime.example.com/*"] },
    "secrets": [
      {
        "key": "api_key",
        "label": "API Key",
        "mode": "inject",
        "inject": {
          "hosts": ["runtime.example.com"],
          "header": "Authorization",
          "prefix": "Bearer "
        }
      }
    ]
  },
  "limits": { "maxMemoryPages": 256, "fuelPerCall": 20000000, "maxAsyncSteps": 4, "maxConcurrentOps": 2 }
}
EOF
"$out/monoid-plugin" verify --json "$out/doc_runtime_manifest.json" "$out/runtime_http_sse_demo.wasm" > "$out/verify-doc-runtime.json" || {
  cat "$out/verify-doc-runtime.json"
  exit 1
}
grep -q '"pionRtImports":0' "$out/verify-doc-runtime.json"
# Rebuild the zero-WASI Rust template when cargo + wasm32-unknown-unknown + pinned wasm-opt are present
# and assert byte-for-byte identity with the committed testdata fixture.
cache_opt="${XDG_CACHE_HOME:-$HOME/.cache}/pion-plugin-sdk/binaryen-version_125/bin/wasm-opt"
rust_opt=""
if [ -n "${WASM_OPT:-}" ] && [ -x "$WASM_OPT" ]; then
  rust_opt="$WASM_OPT"
elif [ -x "$here/scripts/wasm-opt.sh" ] && opt_found="$(bash "$here/scripts/wasm-opt.sh" 2>/dev/null)" && [ -x "$opt_found" ]; then
  rust_opt="$opt_found"
elif [ -x "$cache_opt" ]; then
  rust_opt="$cache_opt"
fi
has_wasm32=0
if command -v rustc >/dev/null 2>&1; then
  sysroot="$(rustc --print sysroot 2>/dev/null || true)"
  if [ -n "$sysroot" ] && [ -d "$sysroot/lib/rustlib/wasm32-unknown-unknown" ]; then
    has_wasm32=1
  fi
fi
if command -v cargo >/dev/null 2>&1 && [ "$has_wasm32" = "1" ] && [ -n "$rust_opt" ]; then
  WASM_OPT="$rust_opt" bash "$here/templates/runtime_rust/build.sh" "$out/runtime_rust_demo.rebuilt.wasm"
  cmp "$out/runtime_rust_demo.rebuilt.wasm" "$repo/pion/station-host/host_plugins/testdata/runtime_rust_demo.wasm" || {
    echo "FAIL: rebuilt Rust template wasm differs from committed testdata/runtime_rust_demo.wasm" >&2
    exit 1
  }
fi
# (the app's tests run the view example as a copy of its own)
python3 "$here/scripts/check-app-fixture.py" "$out"
