#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/../../.." && pwd)
output=${1:-"$PWD/monoid-tui"}
case "$output" in /*) ;; *) output="$PWD/$output";; esac
shell=${MONOID_TUI_SHELL_LIB:-}
if [ -z "$shell" ]; then
    case "$(uname -sm)" in
        'Linux x86_64') part=shell-station; target=linux-x64 ;;
        'Linux aarch64') part=shell-station; target=linux-arm64 ;;
        'Darwin arm64') part=shell-apple-station; target=darwin-arm64 ;;
        *) echo "Set MONOID_TUI_SHELL_LIB to the native still.fail shell archive." >&2; exit 1 ;;
    esac
    shell=$(cd "$root" && node scripts/native.ts path "$part" "$target")/libstillfail_shell.a
fi
if [ ! -f "$shell" ]; then
    echo "Missing shell archive: $shell. Set MONOID_TUI_SHELL_LIB to a prebuilt archive." >&2
    exit 1
fi

LIBRARY_PATH="$(dirname -- "$shell")${LIBRARY_PATH:+:$LIBRARY_PATH}" \
    "${PIONC:-pionc}" build --release --locked -o "$output" -l stillfail_shell "$root/pion/tui/packages/monoid_app"
