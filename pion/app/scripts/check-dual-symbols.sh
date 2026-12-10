#!/bin/sh
# An app carrying both cores (`STILLFAIL_CORE=dual`) is one whose program defines both and what chooses between them:
# the Pion core's `core_api.h` (`mb_core_start`, `core_pion.c`), the Hermes one's under its own names
# (`hermes_mb_core_start`, `client/hermes-host/*_core.*` built `-DSTILLFAIL_CORE_DUAL`) and the switch
# (`core_mode_rt_choose`, `pion/app/native/core_mode_switch.c`). Read from the linked program where it keeps its symbols
# (macOS, iOS, Linux, before it is stripped), else from what it was linked of (Windows: the UI's library and the Hermes
# core's object): every name defined in one of the files given, or this fails.
#
#   sh pion/app/scripts/check-dual-symbols.sh <program-or-objects...> <nm>
#   (the last argument the nm to read them with: nm, llvm-nm, the NDK's llvm-nm)
set -eu
[ "$#" -ge 2 ] || { echo "usage: $0 <file>... <nm>" >&2; exit 2; }
eval "NM=\${$#}"
files=""
i=1
for f in "$@"; do
  [ "$i" -lt "$#" ] || break
  [ -f "$f" ] || { echo "check-dual-symbols.sh: no $f" >&2; exit 1; }
  files="$files
$f"
  i=$((i + 1))
done
defined=$(printf '%s\n' "$files" | while IFS= read -r f; do
  [ -z "$f" ] || "$NM" -g --defined-only "$f" 2>/dev/null
done | awk 'NF >= 2 { s = $NF; sub(/^_/, "", s); print s }' | tr -d '\r' | sort -u)
missing=""
for sym in mb_core_start mb_core_send mb_core_stop hermes_mb_core_start hermes_mb_core_send hermes_mb_core_stop \
  core_mode_rt_choose; do
  printf '%s\n' "$defined" | grep -qx "$sym" || missing="$missing $sym"
done
if [ -n "$missing" ]; then
  echo "check-dual-symbols.sh: not an app carrying both cores: nothing of$(printf '%s' "$files" | tr '\n' ' ')defines$missing" >&2
  exit 1
fi
echo "check-dual-symbols.sh: both cores and the switch (mb_core_*, hermes_mb_core_*, core_mode_rt_choose) in$(printf '%s' "$files" | tr '\n' ' ')"
