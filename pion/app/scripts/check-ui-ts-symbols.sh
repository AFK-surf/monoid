#!/bin/sh
# Symbol gate for the `STILLFAIL_CORE=ts` UI library (`packages/stillfail_host_ts`, `build-stillfail.sh` with
# `STILLFAIL_CORE=ts`): what it leaves for the app's core to define is `apps/mbui/src/host/core_api.h`'s names alone
# (plus `mb_core_data_dir`, the Linux / Windows / Android core's place for its files), and it neither defines nor
# references `pion/client-core` (`pion_core_runtime_*`, `pion_core_secure_*`, `mb_core_attach_pion_runtime`) or the
# Rust shell (`sf_shell_*`, `sf_free`, `bsh_*`).
#
# Usage: sh pion/app/scripts/check-ui-ts-symbols.sh <staticlib> [nm]
set -eu

[ "$#" -ge 1 ] || { echo "usage: $0 <staticlib> [nm]" >&2; exit 2; }
LIB="$1"
NM="${2:-nm}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# (Mach-O names carry a leading underscore: dropped, so one list serves every platform.)
"$NM" -g --defined-only "$LIB" 2>/dev/null | awk 'NF >= 3 {print $NF}' | sed 's/^_//' | sort -u > "$TMP/defined"
"$NM" -u "$LIB" 2>/dev/null | awk 'NF >= 1 && $0 !~ /:$/ {print $NF}' | sed 's/^_//' | sort -u > "$TMP/undefined"
comm -23 "$TMP/undefined" "$TMP/defined" > "$TMP/external"

FORBIDDEN='^(pion_core_runtime_|pion_core_secure_|mb_core_attach_pion_runtime$|sf_shell_|sf_free$|bsh_)'
bad="$(cat "$TMP/defined" "$TMP/undefined" | grep -E "$FORBIDDEN" | sort -u || true)"
if [ -n "$bad" ]; then
  echo "check-ui-ts-symbols.sh: $LIB names pion/client-core or the shell:" >&2
  echo "$bad" >&2
  exit 1
fi
ALLOWED='^mb_core_(start|send|stop|screen_ack|screen_ack_wait|screen_input|route_media|data_dir)$'
core="$(grep -E '^mb_core_' "$TMP/external" || true)"
extra="$(printf '%s\n' "$core" | grep -vE "$ALLOWED" | grep -v '^$' || true)"
if [ -n "$extra" ]; then
  echo "check-ui-ts-symbols.sh: $LIB asks its core for more than core_api.h:" >&2
  echo "$extra" >&2
  exit 1
fi
[ -n "$core" ] || { echo "check-ui-ts-symbols.sh: $LIB asks nothing of a core (not the UI library?)" >&2; exit 1; }
echo "OK: $(basename "$LIB") leaves for its core only: $(printf '%s' "$core" | tr '\n' ' ')"
echo "OK: 0 pion_core_runtime_* / pion_core_secure_* / sf_shell_* / bsh_* symbols defined or referenced ($(wc -l < "$TMP/defined" | tr -d ' ') global defined, $(wc -l < "$TMP/external" | tr -d ' ') external)"
