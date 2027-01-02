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
# (Discord Gateway v2 WS/cards/addressed bridge)
max_bytes_connect_discord=122880
max_bytes_view_team_views=102400
# (full Telegram MarkdownV2/UTF-16/parse vector parity + long-poll/card/media/poison-skip handlers beside the ~53 KB v2 base)
max_bytes_connect_telegram=122880
# (Weixin iLink v2 long-poll/filter/card/typing/zero-copy media hook bridge)
max_bytes_connect_weixin=122880
# (Slack Socket Mode v2 WS/3s-ACK/cards/typing/zero-copy media bridge)
max_bytes_connect_slack=122880
# (Feishu/Lark v2 binary pbbp2 WS/post/mention/card/zero-copy media bridge)
max_bytes_connect_feishu=122880
examples="sched_vn_affinity sched_model_router tool_linear_demo connect_echo_demo connect_discord connect_telegram connect_weixin connect_slack connect_feishu kv_counter hook_audit tool_crypto_demo chat_store_demo chat_relay_demo view_counter_demo view_main_page_demo view_board_demo view_signin_demo view_list_demo view_github_pr view_chat_list_demo view_team_views provider_cred_demo provider_stt_stream_demo provider_stt_batch_demo provider_stt_dashscope provider_stt_gemini provider_stt_grok runtime_acp_demo runtime_http_sse_demo"
# Examples targeting extension points declared in plugin_proto but not yet hosted by an app/station release:
# built, stamped, size-checked, and asserted to fail verify with `unsupported_point`.
unshipped_examples=""

# Keep connect_telegram's vectors_test.pion strictly aligned with station/test/fixtures/telegram-vectors.json.
tg_fixture="$here/../../station/test/fixtures/telegram-vectors.json"
tg_vectors="$here/examples/connect_telegram/src/vectors_test.pion"
if [ ! -f "$tg_fixture" ]; then
  echo "FAIL: missing telegram-vectors fixture at $tg_fixture" >&2
  exit 1
fi
python3 - "$tg_fixture" "$tg_vectors" <<'PY'
import json, re, sys
src = json.load(open(sys.argv[1]))
vt = open(sys.argv[2]).read()
expected_keys = {k for k in src if k != "note"}
audited_keys = set(re.findall(r"^// AUDIT:\s*([A-Za-z0-9_]+)\s*->", vt, re.M))
if audited_keys != expected_keys:
    missing = sorted(expected_keys - audited_keys)
    extra = sorted(audited_keys - expected_keys)
    sys.exit(f"FAIL: telegram-vectors.json audit mismatch (missing={missing}, extra={extra})")
for name in ("markdown", "chunks", "fallbacks", "pollActions", "tokenRefusals", "retryAfterHeaders", "addresses", "cards"):
    m = re.search(r"fn tg_vec_" + name + r"\(\) -> proto::Json \{\s*vec_parse\((\"(?:\\.|[^\"])*\")\)\s*\}", vt)
    if not m:
        sys.exit(f"FAIL: missing tg_vec_{name}() in vectors_test.pion")
    if json.loads(json.loads(m.group(1))) != src[name]:
        sys.exit(f"FAIL: drift detected in tg_vec_{name}() vs telegram-vectors.json")
m_bot = re.search(r"fn tg_vec_parse_bot\(\) -> proto::Json \{ vec_parse\((\"(?:\\.|[^\"])*\")\) \}", vt)
m_usr = re.search(r"fn tg_vec_parse_users\(\) -> proto::Json \{ vec_parse\((\"(?:\\.|[^\"])*\")\) \}", vt)
if not m_bot or json.loads(json.loads(m_bot.group(1))) != src["parse"]["bot"]:
    sys.exit("FAIL: drift detected in tg_vec_parse_bot()")
if not m_usr or json.loads(json.loads(m_usr.group(1))) != src["parse"]["users"]:
    sys.exit("FAIL: drift detected in tg_vec_parse_users()")
chunks = re.findall(r"for x in proto::json_items\(vec_parse\((\"(?:\\.|[^\"])*\")\)\)", vt)
cases = []
for c in chunks:
    cases.extend(json.loads(json.loads(c)))
if cases != src["parse"]["cases"]:
    sys.exit(f"FAIL: drift detected in tg_vec_parse_cases() ({len(cases)} vs {len(src['parse']['cases'])})")
print(f"OK  telegram-vectors drift check ({len(audited_keys)}/20 groups audited, 9 embedded groups verbatim)")
PY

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

# Keep the station-host embedded built-in Telegram Wasm module and testdata copy in exact sync.
tg_wasm="$out/connect_telegram.wasm"
tg_testdata="$here/../station-host/host_plugins/testdata/connect_telegram.wasm"
tg_embedded="$here/../station-host/host_connects/src/builtin_telegram_wasm.pion"
if [ "$stamp" = 1 ]; then
  cp "$tg_wasm" "$tg_testdata"
fi
python3 - "$stamp" "$tg_wasm" "$tg_testdata" "$tg_embedded" <<'PY'
import base64, hashlib, re, sys

stamp = sys.argv[1] == "1"
wasm_path, testdata_path, embedded_path = sys.argv[2], sys.argv[3], sys.argv[4]
wasm_bytes = open(wasm_path, "rb").read()
wasm_sha = hashlib.sha256(wasm_bytes).hexdigest()

if stamp:
    b64 = base64.b64encode(wasm_bytes).decode("ascii")
    lines = [
        "// Generated by `pion/plugin_sdk/scripts/examples.sh --stamp`. Do not edit by hand.",
        "// Embedded built-in `connect_telegram.wasm` for single-binary station distribution.",
        "",
        f'pub let BUILTIN_TG_WASM_SHA256 : String = "{wasm_sha}"',
        "",
        "pub fn builtin_telegram_wasm_b64() -> String {",
        "  let sb = StringBuilder()",
    ]
    for i in range(0, len(b64), 100):
        chunk = b64[i:i + 100]
        lines.append(f'  sb.write_string("{chunk}")')
    lines.append("  sb.to_string()")
    lines.append("}")
    lines.append("")
    open(embedded_path, "w", encoding="utf-8").write("\n".join(lines))
    print(f"OK  stamped {embedded_path} ({len(wasm_bytes)} B, sha256={wasm_sha})")
else:
    with open(testdata_path, "rb") as f:
        td_bytes = f.read()
    if td_bytes != wasm_bytes:
        sys.exit(
            f"FAIL: {testdata_path} drifted from built connect_telegram.wasm "
            "(run bash pion/plugin_sdk/scripts/examples.sh --stamp)"
        )
    src = open(embedded_path, "r", encoding="utf-8").read()
    m_sha = re.search(r'^pub let BUILTIN_TG_WASM_SHA256 : String = "([0-9a-f]{64})"$', src, re.M)
    if not m_sha:
        sys.exit(f"FAIL: missing BUILTIN_TG_WASM_SHA256 in {embedded_path}")
    chunks = re.findall(r'^\s*sb\.write_string\("([A-Za-z0-9+/=]+)"\)\s*$', src, re.M)
    if not chunks:
        sys.exit(f"FAIL: missing base64 chunks in {embedded_path}")
    decoded = base64.b64decode("".join(chunks), validate=True)
    decoded_sha = hashlib.sha256(decoded).hexdigest()
    if m_sha.group(1) != wasm_sha or decoded_sha != wasm_sha or decoded != wasm_bytes:
        sys.exit(
            f"FAIL: {embedded_path} drifted from built connect_telegram.wasm "
            f"(const={m_sha.group(1)}, decoded={decoded_sha}, built={wasm_sha}; "
            "run bash pion/plugin_sdk/scripts/examples.sh --stamp)"
        )
    print(f"OK  embedded builtin_telegram_wasm.pion matches ({len(decoded)} B, sha256={decoded_sha})")
PY

wx_wasm="$out/connect_weixin.wasm"
wx_embed="$here/../station-host/host_connects/src/builtin_weixin_wasm.pion"
python3 - "$wx_wasm" "$wx_embed" "$stamp" <<'PY'
import base64, hashlib, os, sys
wasm_path, embed_path, stamp = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
data = open(wasm_path, "rb").read()
sha = hashlib.sha256(data).hexdigest()
b64 = base64.b64encode(data).decode("ascii")
lines = [
    "// GENERATED by pion/plugin_sdk/scripts/examples.sh --stamp — do not edit by hand.",
    f'pub let BUILTIN_WX_WASM_SHA256 : String = "{sha}"',
    "pub let BUILTIN_WX_WASM_B64 : String =",
]
chunks = [b64[i:i+120] for i in range(0, len(b64), 120)]
for idx, c in enumerate(chunks):
    suffix = " +" if idx + 1 < len(chunks) else ""
    lines.append(f'"{c}"{suffix}')
expected = "\n".join(lines) + "\n"
if stamp:
    os.makedirs(os.path.dirname(embed_path), exist_ok=True)
    with open(embed_path, "w", encoding="utf-8") as f:
        f.write(expected)
    print(f"STAMP {embed_path} ({len(data)} B, sha256={sha})")
else:
    if not os.path.exists(embed_path):
        sys.exit(f"FAIL: missing embedded wasm {embed_path} (run scripts/examples.sh --stamp)")
    actual = open(embed_path, "r", encoding="utf-8").read()
    if actual != expected:
        sys.exit(f"FAIL: drift in {embed_path} vs connect_weixin.wasm (run scripts/examples.sh --stamp)")
    print(f"OK  builtin_weixin_wasm.pion ({len(data)} B, sha256={sha})")
PY

sl_wasm="$out/connect_slack.wasm"
sl_testdata="$here/../station-host/host_plugins/testdata/connect_slack.wasm"
sl_embed="$here/../station-host/host_connects/src/builtin_slack_wasm.pion"
if [ "$stamp" = 1 ]; then
  cp "$sl_wasm" "$sl_testdata"
fi
python3 - "$stamp" "$sl_wasm" "$sl_testdata" "$sl_embed" <<'PY'
import base64, hashlib, os, re, sys

stamp = sys.argv[1] == "1"
wasm_path, testdata_path, embed_path = sys.argv[2], sys.argv[3], sys.argv[4]
data = open(wasm_path, "rb").read()
sha = hashlib.sha256(data).hexdigest()
b64 = base64.b64encode(data).decode("ascii")
lines = [
    "// GENERATED by pion/plugin_sdk/scripts/examples.sh --stamp — do not edit by hand.",
    f'pub let BUILTIN_SLACK_WASM_SHA256 : String = "{sha}"',
    "pub fn builtin_slack_wasm_b64() -> String {",
    "  let sb = StringBuilder()",
]
for i in range(0, len(b64), 100):
    lines.append(f'  sb.write_string("{b64[i:i+100]}")')
lines.append("  sb.to_string()")
lines.append("}")
expected = "\n".join(lines) + "\n"
if stamp:
    os.makedirs(os.path.dirname(embed_path), exist_ok=True)
    with open(embed_path, "w", encoding="utf-8") as f:
        f.write(expected)
    print(f"STAMP {embed_path} ({len(data)} B, sha256={sha})")
else:
    with open(testdata_path, "rb") as f:
        td_bytes = f.read()
    if td_bytes != data:
        sys.exit(
            f"FAIL: {testdata_path} drifted from built connect_slack.wasm "
            "(run bash pion/plugin_sdk/scripts/examples.sh --stamp)"
        )
    if not os.path.exists(embed_path):
        sys.exit(f"FAIL: missing embedded wasm {embed_path} (run scripts/examples.sh --stamp)")
    actual = open(embed_path, "r", encoding="utf-8").read()
    if actual != expected:
        sys.exit(f"FAIL: drift in {embed_path} vs connect_slack.wasm (run scripts/examples.sh --stamp)")
    print(f"OK  builtin_slack_wasm.pion ({len(data)} B, sha256={sha})")
PY

fs_wasm="$out/connect_feishu.wasm"
fs_testdata="$here/../station-host/host_plugins/testdata/connect_feishu.wasm"
fs_embed="$here/../station-host/host_connects/src/builtin_feishu_wasm.pion"
if [ "$stamp" = 1 ]; then
  cp "$fs_wasm" "$fs_testdata"
fi
python3 - "$fs_wasm" "$fs_testdata" "$fs_embed" "$stamp" <<'PY'
import base64, hashlib, os, sys
wasm_path, testdata_path, embed_path, stamp = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"
data = open(wasm_path, "rb").read()
sha = hashlib.sha256(data).hexdigest()
b64 = base64.b64encode(data).decode("ascii")
lines = [
    "// GENERATED by pion/plugin_sdk/scripts/examples.sh --stamp — do not edit by hand.",
    f'pub let BUILTIN_FS_WASM_SHA256 : String = "{sha}"',
    "pub let BUILTIN_FS_WASM_B64 : String =",
]
chunks = [b64[i:i+120] for i in range(0, len(b64), 120)]
for idx, c in enumerate(chunks):
    suffix = " +" if idx + 1 < len(chunks) else ""
    lines.append(f'"{c}"{suffix}')
expected = "\n".join(lines) + "\n"
if stamp:
    os.makedirs(os.path.dirname(embed_path), exist_ok=True)
    with open(embed_path, "w", encoding="utf-8") as f:
        f.write(expected)
    print(f"STAMP {embed_path} ({len(data)} B, sha256={sha})")
else:
    if not os.path.exists(testdata_path) or open(testdata_path, "rb").read() != data:
        sys.exit(f"FAIL: drift in {testdata_path} vs connect_feishu.wasm (run scripts/examples.sh --stamp)")
    if not os.path.exists(embed_path):
        sys.exit(f"FAIL: missing embedded wasm {embed_path} (run scripts/examples.sh --stamp)")
    actual = open(embed_path, "r", encoding="utf-8").read()
    if actual != expected:
        sys.exit(f"FAIL: drift in {embed_path} vs connect_feishu.wasm (run scripts/examples.sh --stamp)")
    print(f"OK  builtin_feishu_wasm.pion ({len(data)} B, sha256={sha})")
PY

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
