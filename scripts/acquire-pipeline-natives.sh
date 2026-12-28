#!/usr/bin/env bash
# Acquire a branch's own builds of native parts for pion-station-main.yml jobs: when the release lacks a part at this
# commit's source key, wait for the same-SHA pipeline.yml run's artifacts (`natives-<target>-`, `natives-<target>-readers-`)
# and restore that part's archive from them. Main publishes by key, so it never waits here. A part made of Rust is
# built by prebuild.yml alone, never waited for.
#
# Usage: bash scripts/acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...
# Expects JOB_END, RUNNER_TEMP, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, and GH_TOKEN. Archives land in <out-dir>
# (never the shell's inbox, which acquire-shell-station.sh may clear while both run): copy them into
# $STILLFAIL_NATIVE_INBOX before `native.ts ensure`. A part not restored by the deadline is left to `ensure`, whose
# error says what is missing. Linux x64 jobs can build the launcher, CLI and runner locally for tests only.
# When their sources are present, build all three with the host cc before polling the pipeline. No Zig is needed.
set -euo pipefail

# Check the receipt against the producer's commit before the archive is used.
restore_slot() {
  local producer=$1 artifact=$2 dest=$3 platform=$4
  gh run download "$producer" -R "$GITHUB_REPOSITORY" -n "$artifact" -D "$dest" &&
    node scripts/native-handoff.mjs get "$dest" "${artifact##*-}" --targets "$platform"
}

target="${1:?usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...}"
reserve="${2:?usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...}"
out="${3:?usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...}"
shift 3
if ! [[ "$reserve" =~ ^[0-9]+$ ]] || [ "$#" -eq 0 ]; then
  echo "usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>..." >&2
  exit 2
fi
: "${JOB_END:?JOB_END must be set}"
mkdir -p "$out"

specs=()
for part in "$@"; do specs+=("$part:$target"); done
missing="$(node scripts/native.ts missing "${specs[@]}")"
[ -z "$missing" ] && exit 0
missing_specs=()
assets=()
for spec in $missing; do
  part="${spec%%:*}"
  missing_specs+=("$spec")
  assets+=("$part-$target-$(node scripts/native.ts key "$part" "$target").tar.gz")
done
lacking() {
  local a
  for a in "${assets[@]}"; do [ -f "$out/$a" ] || return 0; done
  return 1
}
# The runner's archive built here, as native.ts unpacks one: its file at the archive's root.
runner_here() {
  local i spec a tmp vt
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = runner ] || continue
    [ -f pion/runner/scripts/build.sh ] || continue
    a="${assets[$i]}"
    [ -f "$out/$a" ] && continue
    if [ "$target" != linux-x64 ] || [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then continue; fi
    echo "runner:$target not published: building it here for this job alone"
    tmp="$out/.$a.tmp.$$"
    mkdir -p "$tmp.d"
    # path ensures the pinned VT archive. Use the host cc only for this job's private binary, as for cli_here.
    if vt="$(node scripts/native.ts path ghostty-vt "$target")" &&
       env -u PIONC -u PION_QBE -u PION_RT_DIR -u PION_REPO_URL -u PION_TOOLCHAIN_FILE -u ZIG_BIN -u RUNNER_OPT \
         GHOSTTY_VT_DIR="$vt" RUNNER_HOST_CC=1 PION_REQUIRE_PINNED=1 \
         bash pion/runner/scripts/build.sh linux-x64 "$tmp.d/stillfail-runner" &&
       tar -czf "$tmp" -C "$tmp.d" stillfail-runner; then
      mv -f "$tmp" "$out/$a"
    else
      rm -f "$tmp"
      echo "::warning::runner:$target could not be built here"
    fi
    rm -rf "$tmp.d"
  done
}
# Scope the private lockfile checkout to the compiler. Never write the header into the job's git config.
build_launcher() (
  if [ -n "${PION_TOKEN:-}" ]; then
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
    GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$PION_TOKEN" | base64 | tr -d '\n\r')"
    export GIT_CONFIG_VALUE_0
  fi
  env -u PIONC -u PION_QBE -u PION_RT_DIR -u PION_REPO_URL -u PION_TOOLCHAIN_FILE -u ZIG_BIN -u LAUNCHER_OPT \
    LAUNCHER_HOST_CC=1 PION_REQUIRE_PINNED=1 bash pion/launcher/scripts/build.sh linux-x64 "$1"
)
launcher_here() {
  local i spec a tmp
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = launcher ] || continue
    [ -f pion/launcher/scripts/build.sh ] || continue
    a="${assets[$i]}"
    [ -f "$out/$a" ] && continue
    if [ "$target" != linux-x64 ] || [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then continue; fi
    echo "launcher:$target not published: building it here for this job alone"
    tmp="$out/.$a.tmp.$$"
    mkdir -p "$tmp.d"
    if build_launcher "$tmp.d/stillfail-station" &&
       tar -czf "$tmp" -C "$tmp.d" stillfail-station; then
      mv -f "$tmp" "$out/$a"
    else
      rm -f "$tmp"
      echo "::warning::launcher:$target could not be built here"
    fi
    rm -rf "$tmp.d"
  done
}
# stillfail-cli's archive built here, as native.ts unpacks one (pure Pion, a few seconds with the pinned pionc).
cli_here() {
  local i spec a tmp
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = cli ] || continue
    [ -f pion/cli/scripts/build.sh ] || continue
    a="${assets[$i]}"
    [ -f "$out/$a" ] && continue
    if [ "$target" != linux-x64 ] || [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then continue; fi
    echo "cli:$target not published: building it here for this job alone"
    tmp="$out/.$a.tmp.$$"
    mkdir -p "$tmp.d"
    # (with the pinned pionc alone, as native.ts builds it; linked by this Linux x64 runner's own cc, CLI_HOST_CC=1, as
    # pion/cli/scripts/test.sh does: the binary is this job's alone and never published, so a job with no Zig cached
    # never fetches Zig and its sysroot inside its time budget)
    if env -u PIONC -u PION_QBE -u PION_RT_DIR -u PION_REPO_URL -u PION_TOOLCHAIN_FILE -u ZIG_BIN CLI_HOST_CC=1 PION_REQUIRE_PINNED=1 \
         bash pion/cli/scripts/build.sh linux-x64 "$tmp.d/stillfail-cli" && tar -czf "$tmp" -C "$tmp.d" stillfail-cli; then
      mv -f "$tmp" "$out/$a"
    else
      rm -f "$tmp"
      echo "::warning::cli:$target could not be built here"
    fi
    rm -rf "$tmp.d"
  done
}
launcher_here
cli_here
runner_here
lacking || exit 0
if [ "${GITHUB_REF:-}" = refs/heads/main ]; then
  non_runner=()
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = runner ] && continue
    [ -f "$out/${assets[$i]}" ] && continue
    non_runner+=("$spec")
  done
  if [ "${#non_runner[@]}" -gt 0 ]; then
    echo "main: waiting for published ${non_runner[*]}"
    deadline=$(( JOB_END - reserve ))
    poll_sleep="${ACQUIRE_POLL_SLEEP:-15}"
    if ! [[ "$poll_sleep" =~ ^[0-9]+$ ]]; then
      echo "acquire-pipeline-natives: invalid ACQUIRE_POLL_SLEEP: $poll_sleep" >&2
      exit 2
    fi
    t0=$SECONDS
    while [ "$(date +%s)" -lt "$deadline" ]; do
      rem=$(( deadline - $(date +%s) ))
      [ "$rem" -le 0 ] && break
      [ "$rem" -gt "$poll_sleep" ] && rem=$poll_sleep
      sleep "$rem"
      still_missing="$(node scripts/native.ts missing "${non_runner[@]}" 2>/dev/null || echo "${non_runner[*]}")"
      if [ -z "$still_missing" ]; then
        echo "(published ${non_runner[*]} after $((SECONDS - t0)) s)"
        break
      fi
    done
  fi
  exit 0
fi
# Skip the prebuilt parts (scripts/native.ts `msvc`, `apart`): only prebuild.yml builds them, never pipeline.yml.
prebuilt_specs=()
pipe_specs=()
pipe_assets=()
for i in "${!missing_specs[@]}"; do
  spec="${missing_specs[$i]}"
  a="${assets[$i]}"
  [ -f "$out/$a" ] && continue
  case "${spec%%:*}" in
    shell|shell-tests-win|shell-station|shell-apple|shell-apple-station|mesh|rescue|screen|screen-linux|archive-rs|station-load|iroh-wasm) prebuilt_specs+=("$spec") ;;
    *) pipe_specs+=("$spec"); pipe_assets+=("$a") ;;
  esac
done
if [ "${#prebuilt_specs[@]}" -gt 0 ]; then
  echo "${prebuilt_specs[*]}: prebuilt by prebuild.yml (not pipeline.yml); returning immediately for native.ts ensure to report MISSING_PREBUILD"
fi
if [ "${#pipe_specs[@]}" -eq 0 ]; then
  exit 0
fi
missing_specs=("${pipe_specs[@]}")
assets=("${pipe_assets[@]}")
echo "not published: ${missing_specs[*]}; restoring from the same-SHA pipeline's natives-build artifacts"
# shellcheck source=/dev/null
source scripts/wait-shell.sh
deadline=$(( JOB_END - reserve ))
t0=$SECONDS
run=""
taken=" "
while lacking && [ "$(date +%s)" -lt "$deadline" ]; do
  [ -n "$run" ] || run="$(pipeline_run '.id // empty' || true)"
  if [ -n "$run" ]; then
    arts="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/artifacts?per_page=100" --jq '.artifacts[] | select(.expired | not) | .name' || true)"
    for slot in default readers; do
      lacking || break
      prefix="natives-$target"
      if [ "$slot" != default ]; then prefix="$prefix-$slot"; fi
      art="$(printf '%s\n' "$arts" | grep -m1 -E "^$prefix-[a-f0-9]{40}$" || true)"
      [ -n "$art" ] || continue
      case "$taken" in *" $art "*) continue ;; esac
      dir="$out/.$slot"
      rm -rf "$dir" && mkdir -p "$dir"
      if restore_slot "$run" "$art" "$dir" "$target"; then
        taken+="$art "
        for f in "$dir"/*.tar.gz; do
          if [ -e "$f" ] && [ ! -e "$out/${f##*/}" ]; then cp "$f" "$out/"; fi
        done
        echo "(restored $art after $((SECONDS - t0)) s: run $run)"
      fi
      rm -rf "$dir"
    done
  fi
  lacking || break
  sleep 5
done
if lacking; then
  echo "::warning::same-SHA pipeline natives for ${missing_specs[*]} not found before the deadline (run=${run:-none})"
fi
exit 0
