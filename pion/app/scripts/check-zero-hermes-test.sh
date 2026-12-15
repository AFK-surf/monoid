#!/bin/sh
# check-zero-hermes.sh held to what it must refuse, on this machine's own programs (macOS's Mach-O with otool and nm,
# Linux's ELF with readelf, nm and nm -D), made here with cc in a directory of their own:
#   sh pion/app/scripts/check-zero-hermes-test.sh
# A clean program passes, stripped too. Each of these fails: one in a directory holding core.hbc or a Hermes
# framework, one loading a libhermes, a library or a program naming sf_engine_* (in its dynamic or its own symbol
# table), an empty file, a file that is no program, a missing one, and a program its tools cannot read (a tool
# missing, one that fails, one that says it read nothing): the gate fails closed.
set -eu
GATE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)/check-zero-hermes.sh"
case "$(uname -s)" in
  Darwin) P=macos DEP=OTOOL SHARED=-dynamiclib LIBHERMES=libhermes.dylib ;;
  *) P=linux DEP=READELF SHARED="-shared -fPIC" LIBHERMES=libhermes.so ;;
esac
CC=${CC:-cc}
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
for d in clean stripped hbc fw loads names names_exe names_stripped jsi icon empty junk missing lib tools; do mkdir -p "$T/$d"; done
echo 'int main(void){return 0;}' > "$T/m.c"
echo 'int h(void){return 1;}' > "$T/h.c"
echo 'int h(void);int main(void){return h();}' > "$T/l.c"
echo 'int sf_engine_start(void){return 0;}int main(void){return sf_engine_start();}' > "$T/n.c"
echo 'int _ZN8facebook3jsi7RuntimeEv(void){return 0;}' > "$T/jsi.c"
echo 'const int pion_pkg_0L24_comma_uicons_u_u50b00fb5_const_outlined_facebook = 1;' > "$T/icon.c"
# Compile independent fixture binaries in parallel, then dependents (loads, stripped copies).
"$CC" -o "$T/clean/app" "$T/m.c" &
p_clean=$!
"$CC" -o "$T/jsi/app" "$T/m.c" "$T/jsi.c" &
p_jsi=$!
"$CC" -o "$T/icon/app" "$T/m.c" "$T/icon.c" &
p_icon=$!
# shellcheck disable=SC2086 # the platform's flags for a shared library, a word each
"$CC" $SHARED -o "$T/lib/$LIBHERMES" "$T/h.c" $([ "$P" != macos ] || echo "-install_name @rpath/libhermes.dylib") &
p_libhermes=$!
# shellcheck disable=SC2086 # (a library: its symbols in its dynamic table, which nm -D reads on Linux)
"$CC" $SHARED -o "$T/names/app" "$T/n.c" &
p_names=$!
# (a program with sf_engine_start linked in, named only in its own symbol table, not its dynamic one)
"$CC" -o "$T/names_exe/app" "$T/n.c" &
p_names_exe=$!
wait "$p_libhermes"
"$CC" -o "$T/loads/app" "$T/l.c" -L"$T/lib" -lhermes &
p_loads=$!
wait "$p_clean"
cp "$T/clean/app" "$T/hbc/app" && : > "$T/hbc/core.hbc"
cp "$T/clean/app" "$T/fw/app" && mkdir -p "$T/fw/Frameworks/hermes.framework"
# (a clean program stripped: its own table gone, nm saying so on Linux, its dynamic one read)
(cp "$T/clean/app" "$T/stripped/app" && strip "$T/stripped/app") &
p_strip_clean=$!
wait "$p_names"
# (a library naming sf_engine_start stripped as the apps strip theirs: on Linux named in its dynamic table alone; on
# macOS `strip -x`, mac-app.sh's, keeping its global symbols)
(
  cp "$T/names/app" "$T/names_stripped/app"
  if [ "$P" = macos ]; then strip -x "$T/names_stripped/app"; else strip "$T/names_stripped/app"; fi
) &
p_strip_names=$!
wait "$p_jsi"
wait "$p_icon"
wait "$p_names_exe"
wait "$p_loads"
wait "$p_strip_clean"
wait "$p_strip_names"
: > "$T/empty/app"
echo 'no program' > "$T/junk/app"
# tools that take anything as clean, failing, or saying they read nothing
printf '#!/bin/sh\necho "$2:"\necho "  libc"\n' > "$T/tools/clean"
printf '#!/bin/sh\necho "0000 T main"\n' > "$T/tools/nm_clean"
printf '#!/bin/sh\nexit 1\n' > "$T/tools/fail"
printf '#!/bin/sh\n[ "$1" = -D ] || exit 1\necho "0000 T main"\n' > "$T/tools/nm_own_fails"
printf '#!/bin/sh\necho "$2: is not an object file"\n' > "$T/tools/notobj"
chmod +x "$T/tools/"*
idx=0
pids=""
want() { # pass|fail name dir [env...]
  idx=$((idx + 1))
  w=$1 name=$2 dir=$3
  shift 3
  printf '%s\n' "$w" > "$T/case.$idx.want"
  printf '%s\n' "$name" > "$T/case.$idx.name"
  (
    if env "$@" sh "$GATE" "$P" "$T/$dir" "$T/$dir/app" > "$T/case.$idx.out" 2>&1; then
      printf '%s\n' pass > "$T/case.$idx.rc"
    else
      printf '%s\n' fail > "$T/case.$idx.rc"
    fi
  ) &
  pids="$pids $!"
}
want pass "a clean program" clean
want fail "a program naming facebook::jsi::Runtime" jsi
want pass "a program with the Comma Facebook icon" icon
want fail "core.hbc beside it" hbc
want fail "a Hermes framework beside it" fw
want fail "a program loading libhermes" loads
want fail "a library naming sf_engine_*" names
want fail "a program with sf_engine_* linked in" names_exe
want fail "a stripped library naming sf_engine_*" names_stripped
want pass "a clean program, stripped" stripped
want fail "an empty file" empty
want fail "an empty file, its tools saying it is clean" empty "$DEP=$T/tools/clean" "NM=$T/tools/nm_clean"
want fail "a file that is no program" junk
want fail "no program at all" missing
want fail "no dependency tool" clean "$DEP=$T/nonexistent"
want fail "no symbol tool" clean "NM=$T/nonexistent"
want fail "a dependency tool that fails" clean "$DEP=$T/tools/fail" "NM=$T/tools/nm_clean"
want fail "a symbol tool that fails" clean "$DEP=$T/tools/clean" "NM=$T/tools/fail"
want fail "a symbol tool that fails on its own table alone" clean "$DEP=$T/tools/clean" "NM=$T/tools/nm_own_fails"
[ "$P" != macos ] || want fail "otool saying it is no object" clean "OTOOL=$T/tools/notobj" "NM=$T/tools/nm_clean"
want pass "a clean program, its tools saying so" clean "$DEP=$T/tools/clean" "NM=$T/tools/nm_clean"
for pid in $pids; do
  wait "$pid" || true
done
ok=0 bad=0
i=1
while [ "$i" -le "$idx" ]; do
  w=$(cat "$T/case.$i.want")
  name=$(cat "$T/case.$i.name")
  got=$(cat "$T/case.$i.rc" 2>/dev/null || printf 'missing')
  if [ "$got" = "$w" ]; then
    ok=$((ok + 1))
  else
    bad=$((bad + 1))
    echo "check-zero-hermes-test.sh: $name: $got, not $w" >&2
    cat "$T/case.$i.out" >&2
  fi
  i=$((i + 1))
done
[ "$bad" = 0 ] || { echo "check-zero-hermes-test.sh: $bad of $((ok + bad)) cases wrong" >&2; exit 1; }
echo "check-zero-hermes-test.sh: all $ok cases ($P)"
