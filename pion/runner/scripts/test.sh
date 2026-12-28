#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here/../.."
eval "$(sh pion/station/scripts/ensure-pionc.sh --print-env)"
"$PIONC" fmt --check pion/runner
"$PIONC" check --json pion/runner
"$PIONC" test --json pion/runner
work="$(mktemp -d "$here/.test.XXXXXX")"
mkdir "$work/tmp" "$work/tmp/small"
# macOS' bash 3.2 leaves with 0 on an unbound variable: a run that did not reach the last line fails.
finished=
trap 'rc=$?; rm -rf "$work"; [ -n "$finished" ] || [ "$rc" -ne 0 ] || rc=1; exit "$rc"' EXIT
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=linux-x64 ;;
  Linux-aarch64) target=linux-arm64 ;;
  Darwin-arm64) target=darwin-arm64 ;;
  *) echo 'Run the native checks on Linux or macOS.' >&2; exit 2 ;;
esac
export GHOSTTY_VT_DIR="${GHOSTTY_VT_DIR:-$(node scripts/native.ts path ghostty-vt "$target")}"
src=("$here/tests/native.c" "$here/packages/stillfail_runner/native/runner_vt.c" "$GHOSTTY_VT_DIR/lib/libghostty-vt.a")
for mode in release sanitizer; do
  flags=(-O2)
  if [ "$mode" = sanitizer ]; then
    flags+=(-fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all)
    if [[ "$target" = linux-* ]]; then flags+=(-no-pie); fi
  fi
  cc -std=c11 -Wall -Wextra -Werror "${flags[@]}" "${src[@]}" -o "$work/native"
  "$work/native"
  echo "VT and job fence $mode passed"
done
bash "$here/scripts/build.sh" "$target" "$work/runner"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$work/target}"
# These tests send group signals. Keep their process IDs private on Linux.
isolate=()
if [[ "$target" = linux-* && "${GITHUB_ACTIONS:-}" = true ]]; then
  # Hosted Ubuntu blocks uid_map. Drop privilege before starting the test shell.
  isolate=(sudo -n -E unshare --pid --fork --mount-proc --mount bash -ec '
    test "$$" = 1
    mount --bind "$1" /tmp
    uid=$2 gid=$3
    mount -t tmpfs -o "size=256k,uid=$uid,gid=$gid" tmpfs /tmp/small
    shift 3
    exec setpriv --reuid="$uid" --regid="$gid" --clear-groups "$@"' bash "$work/tmp" "$(id -u)" "$(id -g)"
    env "HOME=$HOME" "PATH=$PATH" "CARGO_TARGET_DIR=$CARGO_TARGET_DIR" "GHOSTTY_VT_DIR=$GHOSTTY_VT_DIR"
    bash -ec '
      test "$$" = 1
      test "$(id -u)" = "$1"
      test "$(id -g)" = "$2"
      shift 2
      ps -ef
      "$@"' bash "$(id -u)" "$(id -g)")
elif [[ "$target" = linux-* ]]; then
  isolate=(unshare --user --map-current-user --keep-caps --pid --fork --mount-proc bash -ec '
    test "$$" = 1
    test "$(id -u)" = "$1"
    mount --bind "$2" /tmp
    mount -t tmpfs -o size=256k tmpfs /tmp/small
    shift 2
    ps -ef
    "$@"' bash "$(id -u)" "$work/tmp")
fi
runner_env=(env "STILLFAIL_RUNNER_TEST_BIN=$work/runner")
# A 256 KiB file system of the tests' own, which one of them fills.
if [[ "$target" = linux-* ]]; then runner_env+=("STILLFAIL_RUNNER_SMALL_DIR=/tmp/small"); fi
echo "Testing pion"
${isolate[@]+"${isolate[@]}"} "${runner_env[@]}" cargo test --manifest-path pion/runner/tests/blackbox/Cargo.toml --locked --tests
${isolate[@]+"${isolate[@]}"} "${runner_env[@]}" cargo test --manifest-path pion/runner/tests/blackbox/Cargo.toml --locked --tests -- --ignored
finished=1
