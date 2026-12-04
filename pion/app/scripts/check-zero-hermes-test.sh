#!/bin/sh
# check-zero-hermes.sh held to what it must refuse, on this machine's own programs (macOS's Mach-O with otool and nm,
# Linux's ELF with readelf and nm -D), made here with cc in a directory of their own:
#   sh pion/app/scripts/check-zero-hermes-test.sh
# A clean program passes; one in a directory holding core.hbc or a Hermes framework, one loading a libhermes, one
# naming sf_engine_*, an empty file, a file that is no program, a missing one, and a program its tools cannot read (a
# tool missing, one that fails, one that says it read nothing) each fail: the gate fails closed.
set -eu
GATE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)/check-zero-hermes.sh"
case "$(uname -s)" in
  Darwin) P=macos DEP=OTOOL SHARED=-dynamiclib LIBHERMES=libhermes.dylib ;;
  *) P=linux DEP=READELF SHARED="-shared -fPIC" LIBHERMES=libhermes.so ;;
esac
CC=${CC:-cc}
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
for d in clean hbc fw loads names empty junk missing lib tools; do mkdir -p "$T/$d"; done
echo 'int main(void){return 0;}' > "$T/m.c"
echo 'int h(void){return 1;}' > "$T/h.c"
echo 'int h(void);int main(void){return h();}' > "$T/l.c"
echo 'int sf_engine_start(void){return 0;}int main(void){return sf_engine_start();}' > "$T/n.c"
"$CC" -o "$T/clean/app" "$T/m.c"
cp "$T/clean/app" "$T/hbc/app" && : > "$T/hbc/core.hbc"
cp "$T/clean/app" "$T/fw/app" && mkdir -p "$T/fw/Frameworks/hermes.framework"
# shellcheck disable=SC2086 # the platform's flags for a shared library, a word each
"$CC" $SHARED -o "$T/lib/$LIBHERMES" "$T/h.c" $([ "$P" != macos ] || echo "-install_name @rpath/libhermes.dylib")
"$CC" -o "$T/loads/app" "$T/l.c" -L"$T/lib" -lhermes
# shellcheck disable=SC2086 # (a library: its symbols in its dynamic table, which nm -D reads on Linux)
"$CC" $SHARED -o "$T/names/app" "$T/n.c"
: > "$T/empty/app"
echo 'no program' > "$T/junk/app"
# tools that take anything as clean, failing, or saying they read nothing
printf '#!/bin/sh\necho "$2:"\necho "  libc"\n' > "$T/tools/clean"
printf '#!/bin/sh\necho "0000 T main"\n' > "$T/tools/nm_clean"
printf '#!/bin/sh\nexit 1\n' > "$T/tools/fail"
printf '#!/bin/sh\necho "$2: is not an object file"\n' > "$T/tools/notobj"
chmod +x "$T/tools/"*
ok=0 bad=0
want() { # pass|fail name dir [env...]
  w=$1 name=$2 dir=$3
  shift 3
  if env "$@" sh "$GATE" "$P" "$T/$dir" "$T/$dir/app" > "$T/out" 2>&1; then got=pass; else got=fail; fi
  if [ "$got" = "$w" ]; then ok=$((ok + 1)); else bad=$((bad + 1)); echo "check-zero-hermes-test.sh: $name: $got, not $w" >&2; cat "$T/out" >&2; fi
}
want pass "a clean program" clean
want fail "core.hbc beside it" hbc
want fail "a Hermes framework beside it" fw
want fail "a program loading libhermes" loads
want fail "a program naming sf_engine_*" names
want fail "an empty file" empty
want fail "an empty file, its tools saying it is clean" empty "$DEP=$T/tools/clean" "NM=$T/tools/nm_clean"
want fail "a file that is no program" junk
want fail "no program at all" missing
want fail "no dependency tool" clean "$DEP=$T/nonexistent"
want fail "no symbol tool" clean "NM=$T/nonexistent"
want fail "a dependency tool that fails" clean "$DEP=$T/tools/fail" "NM=$T/tools/nm_clean"
want fail "a symbol tool that fails" clean "$DEP=$T/tools/clean" "NM=$T/tools/fail"
[ "$P" != macos ] || want fail "otool saying it is no object" clean "OTOOL=$T/tools/notobj" "NM=$T/tools/nm_clean"
want pass "a clean program, its tools saying so" clean "$DEP=$T/tools/clean" "NM=$T/tools/nm_clean"
[ "$bad" = 0 ] || { echo "check-zero-hermes-test.sh: $bad of $((ok + bad)) cases wrong" >&2; exit 1; }
echo "check-zero-hermes-test.sh: all $ok cases ($P)"
