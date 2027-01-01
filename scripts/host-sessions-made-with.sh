#!/bin/bash
# Say as one hash all that decides what the `host_sessions` tests answer on this machine (a Mac or Linux) and that their
# snapshot (`pionc test --write-reach`) does not hold: the system and its C compiler and libraries (on a Mac, Xcode and its
# SDK), Node and the other programs the tests start, the prebuilt native parts, and the files they read that are not Pion.
# A snapshot made with another hash is no baseline: `--affected-from` would skip a test that this machine never ran. The
# compiler (and the Mac's shell) are in the caches' own keys. Both systems read one list of files.
# `station-host-macos` as an argument: the system alone, for that job's tests, which start no `cli` and whose own files
# `pipeline.yml` and `macos-pion-cache.yml` list.
# The parts go to stderr. One that cannot be read fails it (`&&`: bash 3.2 has no errexit in a substitution).
set -euo pipefail
case "${1-}" in
  '' | station-host-macos) ;;
  *) echo "host-sessions-made-with.sh: unknown tests: $1" >&2; exit 1 ;;
esac
# Fail closed to the whole directory if host_sessions/src references any file outside the explicit list
# (or uses a dynamic path prefix under that directory). Pure POSIX tools so stubbed test PATHs still work.
list_checked() {
  local label=$1 dir=$2 ref_prefix=$3 pattern=$4 dyn_pattern=$5
  shift 5
  local refs fallback=0 ref listed item
  if grep -rqE "$dyn_pattern" pion/station-host/host_sessions/src/*.pion; then
    echo "host-sessions-made-with.sh: dynamic $label reference found; hashing all of $dir" >&2
    fallback=1
  else
    refs=$(grep -rohE "$pattern" pion/station-host/host_sessions/src/*.pion | LC_ALL=C sort -u || true)
    for ref in $refs; do
      listed=0
      for item in "$@"; do
        if [ "$item" = "${ref_prefix}${ref}" ]; then listed=1; break; fi
      done
      if [ "$listed" -eq 0 ]; then
        echo "host-sessions-made-with.sh: unlisted $label reference '$ref'; hashing all of $dir" >&2
        fallback=1
        break
      fi
    done
  fi
  if [ "$fallback" -eq 1 ]; then
    find "$dir" -type f -print0
  else
    printf '%s\0' "$@"
  fi
}
files() {
  local host_plugins_wasm=(
    pion/station-host/host_plugins/testdata/connect_discord.wasm
    pion/station-host/host_plugins/testdata/connect_echo_demo.wasm
    pion/station-host/host_plugins/testdata/connect_telegram.wasm
    pion/station-host/host_plugins/testdata/hook_audit.wasm
    pion/station-host/host_plugins/testdata/provider_cred_demo.wasm
    pion/station-host/host_plugins/testdata/runtime_acp_demo.wasm
    pion/station-host/host_plugins/testdata/runtime_http_sse_demo.wasm
    pion/station-host/host_plugins/testdata/runtime_rust_demo.wasm
  )
  local sched_plugin_wasm=(
    pion/sched/packages/sched_plugin/testdata/sched_model_router.wasm
    pion/sched/packages/sched_plugin/testdata/sched_vn_affinity.wasm
  )
  local plugin_sdk_manifests=(
    pion/plugin_sdk/examples/chat_relay_demo/manifest.json
    pion/plugin_sdk/examples/connect_discord/manifest.json
    pion/plugin_sdk/examples/connect_echo_demo/manifest.json
    pion/plugin_sdk/examples/connect_telegram/manifest.json
    pion/plugin_sdk/examples/hook_audit/manifest.json
    pion/plugin_sdk/examples/provider_cred_demo/manifest.json
    pion/plugin_sdk/examples/runtime_acp_demo/manifest.json
    pion/plugin_sdk/examples/runtime_http_sse_demo/manifest.json
    pion/plugin_sdk/examples/sched_model_router/manifest.json
    pion/plugin_sdk/examples/sched_vn_affinity/manifest.json
    pion/plugin_sdk/templates/runtime_rust/manifest.json
  )
  {
    find \
      station/test/golden-corpus \
      station/test/golden-corpus-gates.test.ts \
      station/side/pion-scale-gate.test.ts \
      station/test/fixtures/agy-kept.json \
      station/test/fixtures/claude-left-by-pion.json \
      station/test/fixtures/mention-vectors.json \
      station/test/fixtures/notice-reader-page.json \
      station/test/fixtures/thumbs \
      station/test/fake/generic-acp.mjs \
      station/test/fake/fx.mjs \
      station/assets/agents/dsh-bridge.mjs \
      pion/sched/packages/sched_cli/testdata/station_shadow_samples.ndjson \
      -type f -print0
    # domain_move_drive_replica_part1_test.pion reads top-level *.md skills only.
    find station/assets/skills -maxdepth 1 -type f -name '*.md' -print0
    list_checked host_plugins/testdata pion/station-host/host_plugins/testdata pion/station-host/ \
      'host_plugins/testdata/[A-Za-z0-9._/-]*[A-Za-z0-9._-]' \
      'host_plugins/testdata/"' \
      "${host_plugins_wasm[@]}"
    list_checked sched_plugin/testdata pion/sched/packages/sched_plugin/testdata pion/sched/packages/ \
      'sched_plugin/testdata/[A-Za-z0-9._/-]*[A-Za-z0-9._-]' \
      'sched_plugin/testdata/"' \
      "${sched_plugin_wasm[@]}"
    list_checked plugin_sdk pion/plugin_sdk pion/ \
      'plugin_sdk/[A-Za-z0-9._/-]*[A-Za-z0-9._-]' \
      'plugin_sdk/(examples|templates)/"' \
      "${plugin_sdk_manifests[@]}"
  } | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256
}
mac_system() {
  uname -m &&
    sw_vers &&
    xcode=$(xcode-select -p) &&
    plutil -extract ProductBuildVersion raw "$xcode/../version.plist" &&
    xcrun --sdk macosx --show-sdk-build-version &&
    node -v &&
    node scripts/native.ts key runner darwin-arm64
}
mac() {
  mac_system &&
    node scripts/native.ts key cli darwin-arm64
}
linux() {
  uname -m &&
    cat /etc/os-release &&
    ldd --version &&
    cc --version &&
    git --version &&
    python3 --version &&
    sqlite3 --version &&
    node -v &&
    node scripts/native.ts key shell-station linux-x64 &&
    node scripts/native.ts key runner linux-x64 &&
    node scripts/native.ts key cli linux-x64
}
case $(uname -s) in
  Darwin) system=mac ;;
  Linux) system=linux ;;
  *) echo "host-sessions-made-with.sh: neither a Mac nor Linux" >&2; exit 1 ;;
esac
if [ "${1-}" = station-host-macos ]; then
  [ "$system" = mac ] || { echo "host-sessions-made-with.sh: station-host-macos is a Mac's" >&2; exit 1; }
  parts=$(mac_system)
else
  listed=$(files)
  parts=$(printf 'files %s\n' "$listed" && "$system")
fi
printf '%s tests are made with:\n%s\n' "${1:-host_sessions}" "$parts" >&2
printf '%s\n' "$parts" | shasum -a 256 | cut -c1-64
