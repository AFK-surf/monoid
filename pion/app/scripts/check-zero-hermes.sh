#!/bin/sh
# The gate of an app built on the Pion core (STILLFAIL_CORE=pion): nothing of the Hermes core in what ships.
#   sh pion/app/scripts/check-zero-hermes.sh <macos|ios|linux|windows> <dir> <program>...
# Fails where <dir> (the app's directory or bundle, whole) holds Hermes or the TypeScript core's parts by name
# (`*hermes*`, `core.hbc`, `*stillfail_engine*`, `libmbui_core*`, `fbjni`, `jsi`), or where a program links or names
# them: a library it loads (otool -L, readelf/objdump's NEEDED, a PE's imported DLLs) or a symbol it defines or asks
# for (`sf_engine_*`, the engine's; `hermes`, `facebook`, `jsi`). Said whole, every offence listed, before it fails.
# NM / OBJDUMP / READELF name the tools (default: the system's, else LLVM's on PATH).
set -eu
[ "$#" -ge 3 ] || { echo "usage: $0 <macos|ios|linux|windows> <dir> <program>..." >&2; exit 2; }
PLATFORM=$1 DIR=$2
shift 2
case "$PLATFORM" in macos | ios | linux | windows) ;; *) echo "check-zero-hermes.sh: no platform $PLATFORM" >&2; exit 2 ;; esac
[ -d "$DIR" ] || { echo "check-zero-hermes.sh: no $DIR" >&2; exit 1; }
tool() { for t in "$@"; do command -v "$t" > /dev/null 2>&1 && { echo "$t"; return 0; }; done; return 1; }
NM=${NM:-$(tool nm llvm-nm || true)}
bad=0
files=$(find "$DIR" \( -iname '*hermes*' -o -name 'core.hbc' -o -iname '*stillfail_engine*' -o -name 'libmbui_core*' \
  -o -iname '*fbjni*' -o -iname 'libjsi*' \) -print)
if [ -n "$files" ]; then
  printf '%s\n' "$files" | sed 's/^/check-zero-hermes.sh: ships /' >&2
  bad=1
fi
for p in "$@"; do
  [ -f "$p" ] || { echo "check-zero-hermes.sh: no program $p" >&2; exit 1; }
  case "$PLATFORM" in
    macos | ios) libs=$(otool -L "$p" | tail -n +2) ;;
    linux)
      if r=$(tool "${READELF:-readelf}" llvm-readelf); then libs=$("$r" -d "$p" | grep NEEDED || true)
      else libs=$("${OBJDUMP:-$(tool objdump llvm-objdump)}" -p "$p" | grep NEEDED || true); fi ;;
    windows)
      if command -v dumpbin.exe > /dev/null 2>&1; then libs=$(dumpbin.exe -nologo -dependents "$(cygpath -w "$p")")
      else libs=$("${OBJDUMP:-$(tool llvm-objdump objdump)}" -p "$p" | grep -i 'DLL Name' || true); fi ;;
  esac
  hits=$(printf '%s\n' "$libs" | grep -Ei 'hermes|stillfail_engine|mbui_core|fbjni|libjsi|c\+\+_shared' || true)
  if [ -n "$hits" ]; then
    printf '%s\n' "$hits" | sed "s|^|check-zero-hermes.sh: $(basename "$p") loads |" >&2
    bad=1
  fi
  if [ -n "$NM" ]; then
    syms=$("$NM" "$p" 2> /dev/null | awk '{print $NF}' | grep -E '(^|_)sf_engine_|[Hh]ermes|facebook|jsi::' | head -20 || true)
    if [ -n "$syms" ]; then
      printf '%s\n' "$syms" | sed "s|^|check-zero-hermes.sh: $(basename "$p") names |" >&2
      bad=1
    fi
  fi
done
[ "$bad" = 0 ] || { echo "check-zero-hermes.sh: $DIR is no app on the Pion core alone (STILLFAIL_CORE=pion)" >&2; exit 1; }
echo "check-zero-hermes.sh: $DIR: no Hermes, no core.hbc, no engine ($(basename "$1")$( [ "$#" -gt 1 ] && echo " and $(($# - 1)) more"))"
