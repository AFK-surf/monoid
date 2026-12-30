#!/usr/bin/env bash
# Builds `monoid-plugin` and the example plugins (`--target wasm32 --wasm-plugin`), then verifies
# each against its committed manifest: manifest validation, SHA-256 (the build is reproducible,
# so the committed hash must match), import/export audit with zero `pion_rt` imports, and a size
# budget. Modules are optimised by the pinned `wasm-opt` (scripts/wasm-opt.sh). `--stamp` rewrites the manifests' `wasm.sha256` instead (after changing the SDK or an
# example, or bumping the toolchain).
#
# usage: scripts/examples.sh [--stamp] <out-dir>
set -euo pipefail

stamp=0
if [ "${1:-}" = "--stamp" ]; then
  stamp=1
  shift
fi
out="${1:?usage: scripts/examples.sh [--stamp] <out-dir>}"
here="$(cd "$(dirname "$0")/.." && pwd)"
pionc="${PIONC:-pionc}"
max_bytes=81920
# (a plugin people use, not a demonstration: four pages in two languages beside the ~44 KB every module carries)
max_bytes_view_github_pr=118784
# (full Telegram MarkdownV2/UTF-16/parse vector parity + long-poll/card/media handlers beside the ~53 KB v2 base)
max_bytes_connect_telegram=118784
examples="sched_vn_affinity sched_model_router tool_linear_demo connect_echo_demo connect_discord connect_telegram kv_counter hook_audit tool_crypto_demo chat_store_demo chat_relay_demo view_counter_demo view_main_page_demo view_board_demo view_signin_demo view_list_demo view_github_pr view_chat_list_demo provider_cred_demo provider_stt_stream_demo provider_stt_batch_demo provider_stt_dashscope provider_stt_gemini provider_stt_grok runtime_acp_demo runtime_http_sse_demo"
# Examples targeting extension points declared in plugin_proto but not yet hosted by an app/station release:
# built, stamped, size-checked, and asserted to fail verify with `unsupported_point`.
unshipped_examples=""

mkdir -p "$out"
# (assigned before it is exported: a failure inside `export` would pass, and the modules go unoptimised)
PION_WASM_OPT="${PION_WASM_OPT:-$(bash "$here/scripts/wasm-opt.sh")}"
export PION_WASM_OPT
"$pionc" build --release "$here/packages/plugin_cli" -o "$out/monoid-plugin"

pids=()
for ex in $examples $unshipped_examples; do
  "$pionc" build --release --no-provenance --target wasm32 --wasm-plugin "$here/examples/$ex" -o "$out/$ex.wasm" &
  pids+=("$!")
done
for p in "${pids[@]}"; do
  wait "$p"
done

for ex in $examples; do
  manifest="$here/examples/$ex/manifest.json"
  wasm="$out/$ex.wasm"
  if [ "$stamp" = 1 ]; then
    "$out/monoid-plugin" stamp "$manifest" "$wasm"
  fi
  "$out/monoid-plugin" verify --json "$manifest" "$wasm" > "$out/$ex.verify.json" || {
    cat "$out/$ex.verify.json"
    echo "FAIL: $ex does not verify (run scripts/examples.sh --stamp after an intended change)" >&2
    exit 1
  }
  "$out/monoid-plugin" verify "$manifest" "$wasm"
  bytes=$(wc -c < "$wasm" | tr -d ' ')
  own="max_bytes_$ex"
  most="${!own:-$max_bytes}"
  if [ "$bytes" -ge "$most" ]; then
    echo "FAIL: $ex.wasm is $bytes bytes (budget < $most)" >&2
    exit 1
  fi
  grep -q '"pionRtImports":0' "$out/$ex.verify.json"
done

for ex in $unshipped_examples; do
  manifest="$here/examples/$ex/manifest.json"
  wasm="$out/$ex.wasm"
  if [ "$stamp" = 1 ]; then
    "$out/monoid-plugin" stamp "$manifest" "$wasm"
  fi
  if "$out/monoid-plugin" verify --json "$manifest" "$wasm" > "$out/$ex.verify.json"; then
    echo "FAIL: unshipped example $ex unexpectedly passed verify" >&2
    exit 1
  fi
  grep -q '"code":"api_unsupported_point"' "$out/$ex.verify.json" || {
    cat "$out/$ex.verify.json"
    echo "FAIL: unshipped example $ex failed for an unexpected reason" >&2
    exit 1
  }
  "$out/monoid-plugin" audit --json "$manifest" "$wasm" > "$out/$ex.audit.json"
  grep -q '"sha256Match":true' "$out/$ex.audit.json"
  grep -q '"pionRtImports":0' "$out/$ex.audit.json"
  bytes=$(wc -c < "$wasm" | tr -d ' ')
  own="max_bytes_$ex"
  most="${!own:-$max_bytes}"
  if [ "$bytes" -ge "$most" ]; then
    echo "FAIL: $ex.wasm is $bytes bytes (budget < $most)" >&2
    exit 1
  fi
done
