#!/bin/bash
# The Linux app: the pure-Pion UI carrying both cores (pion/app/packages/stillfail_host_dual, STILLFAIL_CORE=dual:
# still.fail's core in Hermes unless the person turns 纯 Pion 核心 on, falling back to it by itself; ts: Hermes's alone,
# packages/stillfail_host_ts), the Hermes core (client/hermes-host/linux_core.c, built -DSTILLFAIL_CORE_DUAL for dual,
# over the engine and the shell prebuilt for Linux, this checkout's scripts/native.ts parts `engine` and `shell`,
# linux-x64 or linux-arm64, this machine's: from the release native-artifacts, or built here; the desktop's Secret
# Service through libsecret), linked by link-stillfail.sh into out/pion-ui/linux/stillfail with the engine's
# libraries, the shell and the core's bytecode (scripts/core.sh hermes, with the engine's own hermesc) beside it, found
# there as it loads ($ORIGIN): what preview.yml's linux job tars with its installer (beta.sh linux).
#   scripts/linux.sh [build]                   the app, the core's bytecode made first (MBUI_LINUX_CORE=0: not)
#   scripts/linux.sh run | core | put          run it; the core's bytecode alone; the libraries and bytecode put beside it
# STILLFAIL_CORE=pion (opt-in; dual, above, is what ships): the app on pion/client-core's core alone instead
# (packages/stillfail_host, link-stillfail.sh linux) into out/pion-ui/linux-pion/stillfail with the shell alone beside
# it: no core.hbc, no engine, no Hermes, held to that by check-zero-hermes.sh. Its files where linux_core.c keeps the
# Hermes core's (stillfail_host_glue.c, core_data_dir.h). `core` has nothing to make for it.
# STILLFAIL_RERECORD=1 (with ts): the app scripts/rerecord.sh records traces with (packages/stillfail_host_rerecord:
# scripted runs opted into) into out/pion-ui/linux-rerecord, never one a release ships.
AD="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$AD/env.sh"
STILLFAIL_CORE=${STILLFAIL_CORE:-dual}
case $STILLFAIL_CORE in ts | pion | dual) ;; *) echo "linux.sh: STILLFAIL_CORE is ts, pion or dual, not $STILLFAIL_CORE" >&2; exit 1 ;; esac
t=linux-$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
[ "$STILLFAIL_CORE" = pion ] || engine=$(cd "$SF_SRC" && node scripts/native.ts path engine $t) || exit 1
shell=$(cd "$SF_SRC" && node scripts/native.ts path shell $t) || exit 1
dir=$A/out/pion-ui/linux
if [ "${STILLFAIL_RERECORD:-}" = 1 ]; then
  [ "$STILLFAIL_CORE" = ts ] || { echo "linux.sh: STILLFAIL_RERECORD=1 is the ts app's, not $STILLFAIL_CORE's" >&2; exit 1; }
  dir=$A/out/pion-ui/linux-rerecord
fi
core() { HERMESC="$engine/hermesc" bash "$AD/core.sh" hermes; }
if [ "$STILLFAIL_CORE" = pion ]; then
  dir=$A/out/pion-ui/linux-pion
  case ${1:-build} in
    build)
      # (made anew: nothing of a build before left beside it)
      rm -rf "$dir" && mkdir -p "$dir"
      STILLFAIL_CORE=pion sh "$A/scripts/link-stillfail.sh" linux "$dir/stillfail" -L"$shell" -lstillfail_shell \
        '-Wl,-rpath,$ORIGIN' || exit 1
      cp "$shell/libstillfail_shell.so" "$dir/" || exit 1
      sh "$AD/check-zero-hermes.sh" linux "$dir" "$dir/stillfail" "$dir/libstillfail_shell.so" || exit 1
      ls -la "$dir" ;;
    run) cd "$dir" && exec ./stillfail ;;
    core) echo "linux.sh: the Pion core has no bytecode to make (STILLFAIL_CORE=pion)" ;;
    put)
      cp "$shell/libstillfail_shell.so" "$dir/" || exit 1
      sh "$AD/check-zero-hermes.sh" linux "$dir" "$dir/stillfail" "$dir/libstillfail_shell.so" || exit 1
      ls -la "$dir" ;;
    *) echo "linux.sh: build, run, core or put, not $1" >&2; exit 1 ;;
  esac
  exit 0
fi
case ${1:-build} in
  build)
    [ "${MBUI_LINUX_CORE:-1}" = 0 ] || core || exit 1
    mkdir -p "$dir"
    # (dual: the Hermes core under its own names, hermes_mb_core_*, beside the Pion core's in one program)
    obj=linux_core def=
    [ "$STILLFAIL_CORE" != dual ] || { obj=linux_core_dual def=-DSTILLFAIL_CORE_DUAL; }
    # shellcheck disable=SC2046,SC2086 # pkg-config's flags, each a word; def one flag or none
    ${CC:-cc} -O2 $def -c "$HERMES_HOST/linux_core.c" -I"$HERMES_HOST" -I"$HERMES_HOST/engine" $(pkg-config --cflags libsecret-1) \
      -o "$dir/$obj.o" || exit 1
    # shellcheck disable=SC2046
    STILLFAIL_CORE=$STILLFAIL_CORE sh "$A/scripts/link-stillfail.sh" linux "$dir/stillfail" "$dir/$obj.o" \
      -L"$engine" -L"$shell" -lstillfail_engine -lstillfail_shell $(pkg-config --libs libsecret-1) \
      '-Wl,-rpath,$ORIGIN' || exit 1
    # (both cores in the program, and the switch that chooses)
    [ "$STILLFAIL_CORE" != dual ] || sh "$AD/check-dual-symbols.sh" "$dir/stillfail" nm || exit 1
    # (the engine's libraries, ICU's it carries, and the shell, found beside the program as it loads)
    cp "$engine"/lib*.so* "$shell/libstillfail_shell.so" "$dir/" || exit 1
    [ "${MBUI_LINUX_CORE:-1}" = 0 ] || cp "$A/out/core/core.hbc" "$dir/" || exit 1
    ls -la "$dir" ;;
  run) cd "$dir" && exec ./stillfail ;;
  core) core ;;
  put)
    cp "$engine"/lib*.so* "$shell/libstillfail_shell.so" "$A/out/core/core.hbc" "$dir/" || exit 1
    ls -la "$dir" ;;
  *) echo "linux.sh: build, run, core or put, not $1" >&2; exit 1 ;;
esac
