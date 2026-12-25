#!/bin/bash
# The Windows app: the pure-Pion UI on the pure-Pion core (pion/app/packages/stillfail_host, STILLFAIL_CORE=pion), in
# Git Bash on Windows with MSVC's environment (a Developer Command Prompt's) and Visual Studio's clang. The core's one
# part of its own is the Rust shell, prebuilt for Windows (this checkout's scripts/native.ts part `shell`, win32-x64:
# from the release native-artifacts, or built here), linked through its import library stillfail_shell.dll.lib. Linked
# by link-stillfail.sh with clang for x86_64-pc-windows-msvc and lld (CC, CXX; invar's host needs WebView2's SDK,
# fetched into its checkout by its tools/fetch-webview2.sh, run here) into out/pion-ui/windows/stillfail.exe, the shell
# and ghostty-vt.dll (the app's terminals, link-stillfail.sh: libghostty-vt's Windows build is MinGW's, a DLL the app
# imports, native.ts's ghostty-vt win32-x64 or win32-arm64) beside it: no engine, no core.hbc, nothing of Hermes, held
# to that by check-zero-hermes.sh at its build, `put` and `setup`.
#   scripts/win.sh [build]          the app
#   scripts/win.sh run | put        run it; the shell and ghostty-vt.dll put beside it
#   scripts/win.sh collate           the host's order of names (pion/client-core's win_collate.h) checked
#   scripts/win.sh sealed            the desktop app's sealed values opened (pion/app/native/win_electron_sealed.h) checked
#   scripts/win.sh hello             Windows Hello as secure.* asks it (pion/app/native/win_hello.h) checked
#   scripts/win.sh setup             the installer (windows/setup.c) with the app built and put packed after it
#   scripts/win.sh setup-bare        the installer's own program alone (out/setup-bare), which setup packs the app with
#   scripts/win.sh reports-build     the reports' test for ARM64 and x64 (out/reports-arm64), run on ARM64 Windows
# Its identity (as mac-app.sh's Info.plist has the Mac app's), in the program's resources: its icon
# (windows/AppIcon-<mac-icon.swift's hash>.ico: that script draws it on a Mac, `--ico`), its version (0.1.<INVAR_BUILD>,
# else the commits in still.fail's history), its name, and its own environment (RCDATA INVAR_ENV, which the host reads as
# what the process's environment does not say): INVAR_APP_ID, INVAR_APP_NAME, INVAR_SCHEMES, INVAR_OWN, STILLFAIL_APP_BETA.
# STILLFAIL_VARIANT, which app it is built as (as mac-app.sh's): preview (the default) still.fail preview, an app beside
# still.fail's desktop app (fail.still.mbui, the test channel's, no links of that app's); stable and beta still.fail's
# desktop app itself, to take its place (apps/desktop/package.json, build.sh): its id (fail.still.desktop, .beta: its
# AppUserModelID, its pinned shortcuts'), its name (still.fail, youdid.wtf: its userData, %APPDATA%\<name>, whose data,
# sign-in and sealed keys it takes: stillfail_host_win_dir.h, core_secure_win.c), its links (stillfail, stillfail-beta), INVAR_OWN; the
# beta's core a beta's.
# STILLFAIL_WIN_ARCH=arm64: the app for Windows on ARM64, cross-built on x64 Windows, for aarch64-pc-windows-msvc (pionc's
# arm64_win) into out/pion-ui/windows-arm64 with win32-arm64's shell: CC and CXX a clang that targets it by
# itself (pionc passes them no target), Visual Studio's ARM64 LLVM on ARM64 Windows, else
# aarch64-pc-windows-msvc-clang(++) on PATH (a copy of x64's clang under that name, beside it: clang takes its target
# from the prefix), its updates on its own feeds (win-arm64, win-arm64/beta, win-arm64/mbui); its installer's
# program built for ARM64 by clang-cl (win-compiler.sh's arm64_env) and packed by x64's (setup.c --pack --stub), every
# file checked for ARM64 (check_machine) and for needing no Visual C++ redistributable.
AD="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$AD/env.sh"
# (clang-cl, where Visual Studio has it, for the installer's ARM64 program: arm64_env)
. "$AD/win-compiler.sh"
ARCH=${STILLFAIL_WIN_ARCH:-x64}
case $ARCH in
  x64) WIN_OUT=out/win SETUP_OUT=out/setup MACHINE='8664 machine (x64)' ;;
  arm64) WIN_OUT=out/win-arm64 SETUP_OUT=out/setup-arm64 MACHINE='AA64 machine (ARM64)' ;;
  *) echo "win.sh: STILLFAIL_WIN_ARCH is x64 or arm64, not $ARCH" >&2; exit 1 ;;
esac
case ${STILLFAIL_UI:-pion} in pion) ;; *) echo "win.sh: the UI is pion's alone, not $STILLFAIL_UI" >&2; exit 1 ;; esac
STILLFAIL_CORE=${STILLFAIL_CORE:-pion}
[ "$STILLFAIL_CORE" = pion ] || { echo "win.sh: STILLFAIL_CORE is pion alone, not $STILLFAIL_CORE" >&2; exit 1; }
# (sourced with STILLFAIL_IN_WIN_SH=1, test/app-nomoon-fallbacks.test.ts: its functions alone, nothing fetched or built)
if [ -z "${STILLFAIL_IN_WIN_SH:-}" ]; then
  # (its commands, the dispatch's at its end: a word not among them refused before anything is fetched;
  # test/win-commands.test.ts holds the two to one list)
  WIN_COMMANDS="build run put collate sealed hello setup setup-bare reports-build"
  case "${1:-build}" in *[!a-z-]*) false ;; *) case " $WIN_COMMANDS " in *" ${1:-build} "*) ;; *) false ;; esac ;; esac || { echo "win.sh: one of $WIN_COMMANDS, not $1" >&2; exit 1; }
  shell=$(cd "$SF_SRC" && node scripts/native.ts path shell win32-$ARCH) || exit 1
  ghostty_vt=$(cd "$SF_SRC" && node scripts/native.ts path ghostty-vt win32-$ARCH | tr -d '\r') || exit 1
  # (link-stillfail.sh's: the one fetched here, not looked up again)
  export STILLFAIL_GHOSTTY_VT_DIR="$(cygpath -m "$ghostty_vt")" ghostty_vt
  export LIB="$(cygpath -w "$shell");$LIB"
  export shell
fi
# the app's directory, for this machine
built_dir() {
  if [ -n "${STILLFAIL_WIN_BUILT_DIR:-}" ]; then
    echo "${STILLFAIL_WIN_BUILT_DIR%/}"
    return
  fi
  local d=$A/out/pion-ui/windows
  [ "$ARCH" = x64 ] || d=$d-$ARCH
  echo "$d"
}
# the libraries put beside the app: the shell and ghostty-vt.dll
app_dlls() {
  echo stillfail_shell.dll
  echo ghostty-vt.dll
}
# bundled pinned Skydive helper (v0.1.0, win32-x64 only) placed anonymously beside the app exe
skydive_fetch_into() {
  local dest=$1
  [ "${STILLFAIL_NO_SKYDIVE:-}" != 1 ] || return 0
  [ "$ARCH" = x64 ] || return 0
  bash "$AD/fetch-skydive.sh" windows-x64 "$dest" || return 1
}
# variant: what STILLFAIL_VARIANT builds the app as (from pion/app/variants.json): its id, its name, its program's name where
# it is put (the desktop app's own program's in its place; preview uses stillfail.exe on Windows), the folder it is put
# in (%LOCALAPPDATA%\Programs\<dir>: the desktop app's installer's, its package name), its company, and its own
# environment beyond those
variant() {
  local v=${STILLFAIL_VARIANT:-preview} meta kv feed
  local VARIANT_APP_ID VARIANT_APP_NAME STILLFAIL_EXECUTABLE STILLFAIL_APP_VERSION STILLFAIL_VARIANT \
    STILLFAIL_RUNTIME STILLFAIL_MODULE_DIR STILLFAIL_ENTRY VARIANT_SCHEMES STILLFAIL_UPDATE_FEED STILLFAIL_UPDATE_CHANNEL \
    STILLFAIL_ENV_KV STILLFAIL_MAC_MIN_VERSION STILLFAIL_WIN_INSTALL_DIR STILLFAIL_WIN_COMPANY
  # (variants.json read with node as its packager read it: the variant deep-merged over the top level, matching mac-app.sh's
  # python3)
  local manifest_path meta_js meta_js_path
  manifest_path=$(cygpath -w "$A/variants.json" 2>/dev/null || printf '%s' "$A/variants.json")
  # (the program in a file of its own, as macOS's bash 3.2 cannot parse a heredoc inside $( ): check-shell-syntax.py)
  meta_js=$(mktemp "${TMPDIR:-/tmp}/win-variant.XXXXXX")
  meta_js_path=$(cygpath -w "$meta_js" 2>/dev/null || printf '%s' "$meta_js")
  cat > "$meta_js" <<'JS'
const fs = require("node:fs");
const root = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const variants = root && typeof root.variants === "object" && !Array.isArray(root.variants) ? root.variants : {};
const v = variants[process.argv[3]];
if (!v || typeof v !== "object" || Array.isArray(v)) process.exit(1);
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const merge = (b, o) => {
  if (isObj(b) && isObj(o)) {
    const out = { ...b };
    for (const [k, x] of Object.entries(o)) out[k] = k in out ? merge(out[k], x) : x;
    return out;
  }
  return o;
};
const base = {};
for (const [k, x] of Object.entries(root)) if (k !== "variants") base[k] = x;
const m = merge(base, v);
const obj = (k) => (isObj(m[k]) ? m[k] : {});
const env = obj("env");
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
for (const [k, x] of [
  ["VARIANT_APP_ID", m.appId ?? ""],
  ["VARIANT_APP_NAME", m.name ?? ""],
  ["STILLFAIL_EXECUTABLE", m.executable ?? ""],
  ["VARIANT_SCHEMES", Array.isArray(m.urlSchemes) ? m.urlSchemes.join(",") : ""],
  ["STILLFAIL_UPDATE_FEED", obj("updater").feed ?? ""],
  ["STILLFAIL_ENV_KV", Object.keys(env).sort().map((ek) => `${ek}=${env[ek]}`).join(";")],
  ["STILLFAIL_MAC_MIN_VERSION", obj("macos").minVersion ?? "13.0"],
  ["STILLFAIL_WIN_INSTALL_DIR", obj("windows").installDir ?? ""],
  ["STILLFAIL_WIN_COMPANY", obj("windows").company ?? ""],
]) {
  process.stdout.write(`${k}=${quote(x)}\n`);
}
JS
  meta=$(node "$meta_js_path" "$manifest_path" "$v") || {
    rm -f "$meta_js"
    echo "win.sh: STILLFAIL_VARIANT is preview, stable, beta, monoid or monoid-beta, not $v" >&2
    return 1
  }
  rm -f "$meta_js"
  meta=${meta//$'\r'/}
  eval "$meta"
  id=$VARIANT_APP_ID
  name=$VARIANT_APP_NAME
  exe=$STILLFAIL_EXECUTABLE
  [ "$v" != preview ] || exe=stillfail
  dir=$STILLFAIL_WIN_INSTALL_DIR
  company=$STILLFAIL_WIN_COMPANY
  schemes=$VARIANT_SCHEMES
  # (ARM64's its own: win-arm64, win-arm64/beta, win-arm64/mbui, never x64's)
  feed=${STILLFAIL_UPDATE_FEED/#mac/win}
  [ "$ARCH" = x64 ] || feed=${STILLFAIL_UPDATE_FEED/#mac/win-$ARCH}
  case $feed in win/* | win | win-arm64 | win-arm64/*) ;; *) echo "win.sh: $v's feed $STILLFAIL_UPDATE_FEED is not the Mac's to make Windows' of" >&2; return 1 ;; esac
  extra="STILLFAIL_UPDATE_FEED=$feed"
  if [ -n "$STILLFAIL_ENV_KV" ]; then
    local IFS=';'
    for kv in $STILLFAIL_ENV_KV; do
      case "$kv" in
        STILLFAIL_STATION_LABEL=*) ;;
        *=*) extra="$extra
$kv" ;;
      esac
    done
  fi
}
# What the program's own RCDATA "INVAR_ENV" says (build n; variant read): Invar's host reads each as the environment
# does where the environment says none (win_life.h), its version people read INVAR_APP_VERSION (win_app.c)
app_env_lines() {
  printf 'INVAR_APP_ID=%s\nINVAR_APP_NAME=%s\nINVAR_APP_VERSION=0.1.%s\nINVAR_BUILD=%s\n' "$id" "$name" "$1" "$1"
  [ -z "$schemes" ] || printf 'INVAR_SCHEMES=%s\n' "$schemes"
  printf '%s\n' "$extra"
  printf 'INVAR_URL_SCHEMES=%s\n' "${INVAR_URL_SCHEMES:-comma,comma-staging,comma-dev,slack,monoid,monoid-beta}"
}
# What the thin stub launcher's own RCDATA "INVAR_ENV" says (launcher_stub.c reads its id and build)
stub_env_lines() {
  printf 'INVAR_APP_ID=%s\nINVAR_APP_NAME=%s\nINVAR_APP_VERSION=0.1.%s\nINVAR_BUILD=%s\n' "$id" "$name" "$1" "$1"
}
# res: the app's resources (out/win-res/app.res), linked into it (STILLFAIL_WIN_RES)
res() {
  local n=${INVAR_BUILD:-$(git -C "$SF_SRC" rev-list --count HEAD 2>/dev/null || echo 1)}
  local icon=$A/windows/AppIcon-$(sha256sum "$AD/mac-icon.swift" | cut -c1-12).ico
  [ -f "$icon" ] || { echo "win.sh: no $icon (scripts/mac-icon.swift changed: swift scripts/mac-icon.swift --ico $icon, on a Mac)" >&2; return 1; }
  local id name exe dir company schemes extra r=${STILLFAIL_WIN_RES_DIR:-$A/out/win-res}
  r=${r%/}
  variant || return 1
  rm -rf "$r" && mkdir -p "$r"
  cp "$icon" "$r/app.ico"
  app_env_lines "$n" > "$r/app.env"
  cat > "$r/app.rc" <<RC
1 ICON "app.ico"
INVAR_ENV RCDATA "app.env"
1 VERSIONINFO
 FILEVERSION 0,1,$n,0
 PRODUCTVERSION 0,1,$n,0
 FILEFLAGSMASK 0x3F
 FILEFLAGS 0
 FILEOS 0x40004
 FILETYPE 0x1
 FILESUBTYPE 0
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "CompanyName", "$company"
      VALUE "FileDescription", "$name"
      VALUE "FileVersion", "0.1.$n"
      VALUE "InternalName", "stillfail"
      VALUE "OriginalFilename", "$exe.exe"
      VALUE "ProductName", "$name"
      VALUE "ProductVersion", "0.1.$n"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
RC
  # (rc's options with -, not /: Git Bash hands /fo to Windows programs as a path)
  (cd "$r" && rc.exe -nologo -fo app.res app.rc) || return 1
  # (one name whatever is in it, the app's link flags the same from one build to the next)
  local res=$r/app.linked.res
  cp "$r/app.res" "$res"
  export STILLFAIL_WIN_RES=$res
  echo "win.sh: $name 0.1.$n ($id), its resources $(wc -c < "$res") bytes ($(basename "$res"))"
}
# put: the shell and ghostty-vt.dll beside the app's .exe
put() {
  dir=$(built_dir)
  cp "$shell/stillfail_shell.dll" "$ghostty_vt/bin/ghostty-vt.dll" "$dir/" || return 1
  skydive_fetch_into "$dir" || return 1
  local check_files=("$dir/stillfail.exe" "$dir/stillfail_shell.dll" "$dir/ghostty-vt.dll")
  [ ! -f "$dir/SkydiveHost.exe" ] || check_files+=("$dir/SkydiveHost.exe")
  [ ! -f "$dir/skydive_rtc.dll" ] || check_files+=("$dir/skydive_rtc.dll")
  sh "$AD/check-zero-hermes.sh" windows "$dir" "${check_files[@]}" || return 1
  ls -la "$dir"
}
# collate: the order of names the core asks of the host (pion/client-core/packages/core_runtime/native/win_collate.h),
# checked by win_collate_test.c beside it
collate() {
  local out=$A/out/collate
  mkdir -p "$out"
  (cd "$SF_SRC/pion/client-core/packages/core_runtime/native" && cl.exe -nologo -O2 -W3 -I. win_collate_test.c -Fe"$(cygpath -w "$out/collate_test_win.exe")" \
    -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  "$out/collate_test_win.exe"
}
# sealed: the desktop app's sealed values opened in its place (pion/app/native/win_electron_sealed.h), checked by
# pion/app/native/win_electron_sealed_test.c
sealed() {
  local out=$A/out/sealed
  mkdir -p "$out"
  (cd "$NATIVE" && cl.exe -nologo -O2 -W3 -I. win_electron_sealed_test.c -Fe"$(cygpath -w "$out/sealed_test_win.exe")" \
    -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  "$out/sealed_test_win.exe"
}
# hello: Windows Hello as the core's secure.* asks it (pion/app/native/win_hello.h), checked by
# pion/app/native/win_hello_test.c (pure C at -W4 -WX), and the program it makes needing no Visual C++ redistributable
# (check_crt: WinRT's runtimeobject.lib is the system's own)
hello() {
  local out=$A/out/hello
  mkdir -p "$out"
  (cd "$NATIVE" && cl.exe -nologo -O2 -W4 -WX -I. win_hello_test.c -Fe"$(cygpath -w "$out/hello_test_win.exe")" \
    -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  check_crt "$out/hello_test_win.exe" || return 1
  "$out/hello_test_win.exe"
}
# setup: the installer (windows/setup.c) with the app as built and put (put: the program, the shell, ghostty-vt.dll)
# packed after it, as STILLFAIL_VARIANT has it: <STILLFAIL_SETUP_OUT, else out/setup>/<name> (STILLFAIL_SETUP_NAME, else
# stillfail-setup-0.1.<n>.exe); with STILLFAIL_SETUP_RAW (a path) its raw form (setup.c --raw's) written there as it is packed
# the installer's own program (windows/setup.c), bare: made once for its source, apart from the app (CI makes it while
# the app compiles: made in the installer's step, beside the e2e flow's app, it was 4 s alone and 15-56 s there,
# 2026-10-28). -utf-8: its Chinese words, read in the build machine's code page without it, were garbled in the program
# ARM64's (STILLFAIL_WIN_ARCH=arm64): x64's, which packs, and out/setup-bare-arm64, the program the installer is, built by
# clang-cl for aarch64 with ARM64's libraries (win-compiler.sh's arm64_env), never run here.
setup_bare() {
  if [ "$ARCH" = x64 ]; then
    setup_bare_for x64
    return $?
  fi
  # x64 (out/setup-bare) and the target arch (out/setup-bare-<arch>) write to disjoint directories, so compile both
  # concurrently rather than paying cl.exe + clang-cl.exe back to back on ARM64 releases.
  local pid_x64 pid_arch rc_x64=0 rc_arch=0
  setup_bare_for x64 &
  pid_x64=$!
  setup_bare_for "$ARCH" &
  pid_arch=$!
  wait "$pid_x64" || rc_x64=$?
  wait "$pid_arch" || rc_arch=$?
  [ "$rc_x64" -eq 0 ] || return "$rc_x64"
  [ "$rc_arch" -eq 0 ] || return "$rc_arch"
}
write_asinvoker_manifest() {
  cat > "$1" <<'MANIFEST'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>
MANIFEST
}
setup_bare_for() {
  local out=$A/out/setup-bare
  [ "$1" = x64 ] || out=$A/out/setup-bare-$1
  [ "$out/setup-bare.exe" -nt "$A/windows/setup.c" ] && [ "$out/setup-bare.exe" -nt "$NATIVE/station_uninstall.h" ] && [ "$out/setup-bare.exe" -nt "$NATIVE/station_with_app.h" ] && [ "$out/setup-bare.exe" -nt "$NATIVE/setup_lang.h" ] && return 0
  mkdir -p "$out"
  local t0=$SECONDS
  # Embed an asInvoker UAC manifest so Windows Installer Detection does not
  # prompt for elevation or fail with ERROR_ELEVATION_REQUIRED (740) on per-user installs.
  write_asinvoker_manifest "$out/asinvoker.manifest"
  printf '1 24 "asinvoker.manifest"\n' > "$out/setup.rc"
  (cd "$out" && rc.exe -nologo -fo setup.res setup.rc) || return 1
  if [ "$1" = x64 ]; then
    (cd "$A" && cl.exe -nologo -O2 -W3 -utf-8 windows/setup.c "$(cygpath -w "$out/setup.res")" \
      -Fe"$(cygpath -w "$out/setup-bare.exe.tmp.exe")" -Fo"$(cygpath -w "$out/")" > "$out/build.log") ||
      { cat "$out/build.log"; return 1; }
  else
    (. "$AD/win-compiler.sh" && arm64_env > /dev/null && cd "$A" && "$MBC_REAL_CC" -nologo -O2 -W3 -utf-8 \
      windows/setup.c "$(cygpath -w "$out/setup.res")" \
      -Fe"$(cygpath -w "$out/setup-bare.exe.tmp.exe")" -Fo"$(cygpath -w "$out/")" > "$out/build.log" 2>&1) || { cat "$out/build.log"; return 1; }
  fi
  mv -f "$out/setup-bare.exe.tmp.exe" "$out/setup-bare.exe"
  echo "win.sh: setup.c compiled for $1 in $((SECONDS - t0)) s"
}
# reports-build: packages/stillfail_host/native/stillfail_reports_win_test.c (stillfail_reports_win.c's reports and its
# watchdog's stack capture) built for ARM64 by clang-cl (arm64_env) and for x64 by cl.exe, into out/reports-arm64, for
# preview.yml's windows-arm64-setup to run on windows-11-arm natively and x64's under Prism: no compiler is needed
# there. Both at once (disjoint directories, each written whole and moved in place); one newer than its sources (as a
# cache restores it) not built again, its machine and its runtime checked all the same.
reports_build() {
  local out=$A/out/reports-arm64 pid_arm64 pid_x64 rc_arm64=0 rc_x64=0
  mkdir -p "$out/arm64" "$out/x64"
  reports_build_for arm64 > "$out/out-arm64.log" 2>&1 &
  pid_arm64=$!
  reports_build_for x64 > "$out/out-x64.log" 2>&1 &
  pid_x64=$!
  wait "$pid_arm64" || rc_arm64=$?
  wait "$pid_x64" || rc_x64=$?
  cat "$out/out-arm64.log" "$out/out-x64.log"
  [ "$rc_arm64" -eq 0 ] || return "$rc_arm64"
  [ "$rc_x64" -eq 0 ] || return "$rc_x64"
}
reports_build_for() {
  local arch=$1 out=$A/out/reports-arm64 src=packages/stillfail_host/native exe
  exe=$out/reports_test_win-$arch.exe
  if ! { [ "$exe" -nt "$A/$src/stillfail_reports_win_test.c" ] && [ "$exe" -nt "$A/$src/stillfail_reports_win.c" ]; }; then
    local t0=$SECONDS
    if [ "$arch" = arm64 ]; then
      (. "$AD/win-compiler.sh" && arm64_env > /dev/null && cd "$A" && "$MBC_REAL_CC" -nologo -O2 -W3 -utf-8 \
        "$src/stillfail_reports_win_test.c" -Fe"$(cygpath -w "$exe.tmp.exe")" -Fo"$(cygpath -w "$out/arm64/")" \
        > "$out/build-arm64.log" 2>&1) || { cat "$out/build-arm64.log"; return 1; }
    else
      (cd "$A" && cl.exe -nologo -O2 -W3 -utf-8 "$src/stillfail_reports_win_test.c" \
        -Fe"$(cygpath -w "$exe.tmp.exe")" -Fo"$(cygpath -w "$out/x64/")" > "$out/build-x64.log" 2>&1) ||
        { cat "$out/build-x64.log"; return 1; }
    fi
    mv -f "$exe.tmp.exe" "$exe"
    echo "win.sh: stillfail_reports_win_test.c compiled for $arch in $((SECONDS - t0)) s"
  fi
  if [ "$arch" = arm64 ]; then
    MACHINE='AA64 machine (ARM64)' check_machine "$exe" || return 1
  else
    MACHINE='8664 machine (x64)' check_machine "$exe" || return 1
  fi
  check_crt "$exe" || return 1
}
# Check the actual programs that will be installed, not just the compiler options: a prebuilt DLL can bring its own
# runtime dependency. Windows 10 includes the UCRT, but not the Visual C++ redistributable.
# check_machine: each program or library is for this build's machine (MACHINE, as dumpbin -headers says it: x64's
# 8664, ARM64's AA64), not one of another's put beside it
check_machine() {
  local file h
  for file in "$@"; do
    [ -f "$file" ] || { echo "win.sh: no $file to check" >&2; return 1; }
    h=$(dumpbin.exe -nologo -headers "$(cygpath -w "$file")" | grep -m1 ' machine (') || return 1
    echo "$(basename "$file"):$h"
    case "$h" in *"$MACHINE"*) ;; *) echo "win.sh: $(basename "$file") is not $MACHINE:$h" >&2; return 1 ;; esac
  done
}
check_crt() {
  local file deps bad=0
  for file in "$@"; do
    [ -f "$file" ] || { echo "win.sh: no $file to check" >&2; return 1; }
    deps=$(dumpbin.exe -nologo -dependents "$(cygpath -w "$file")") || return 1
    printf '%s\n%s\n' "Dependencies of $(basename "$file"):" "$deps"
    if printf '%s\n' "$deps" | grep -Eiq '(^|[[:space:]])(MSVCP|VCRUNTIME)[0-9_]*\.dll([[:space:]]|$)'; then
      echo "win.sh: $(basename "$file") needs the Visual C++ redistributable" >&2
      bad=1
    fi
  done
  return "$bad"
}
# Optional Authenticode signing hook (`WIN_SIGN_CMD` receives the Windows path to the PE binary to sign).
win_sign_pe() {
  [ -n "${WIN_SIGN_CMD:-}" ] || return 0
  local target=$1
  echo "win.sh: signing $(basename "$target") via WIN_SIGN_CMD"
  eval "$WIN_SIGN_CMD \"$(cygpath -w "$target")\"" || return 1
}

setup() {
  local n=${INVAR_BUILD:-$(git -C "$SF_SRC" rev-list --count HEAD 2>/dev/null || echo 1)} id name exe dir company schemes extra
  variant || return 1
  local built out=${STILLFAIL_SETUP_OUT:-$A/$SETUP_OUT} bare=$A/out/setup-bare/setup-bare.exe stub=()
  built=$(built_dir)
  [ -f "$built/stillfail.exe" ] || { echo "win.sh: no app built (win.sh build, put)" >&2; return 1; }
  rm -rf "$out" && mkdir -p "$out/files"
  setup_bare || return 1
  # (ARM64's installer: its own program, packed by x64's, which runs here)
  [ "$ARCH" = x64 ] || { bare=$A/out/setup-bare-$ARCH/setup-bare.exe; stub=(--stub "$(cygpath -w "$bare")"); }
  # Build dedicated resources (`stub.res`) for the thin GUI stub launcher (`_launcher_stub.exe`) without touching
  # `$built/stillfail.exe`, giving Start Menu/Desktop shortcuts the exact app icon, FILEVERSION, and INVAR_ENV.
  local icon=$A/windows/AppIcon-$(sha256sum "$AD/mac-icon.swift" | cut -c1-12).ico
  [ -f "$icon" ] || { echo "win.sh: no $icon" >&2; return 1; }
  local stub_obj=$out/stub-obj
  mkdir -p "$stub_obj"
  cp "$icon" "$stub_obj/app.ico"
  write_asinvoker_manifest "$stub_obj/asinvoker.manifest"
  stub_env_lines "$n" > "$stub_obj/stub.env"
  cat > "$stub_obj/stub.rc" <<RC
1 ICON "app.ico"
1 24 "asinvoker.manifest"
INVAR_ENV RCDATA "stub.env"
1 VERSIONINFO
 FILEVERSION 0,1,$n,0
 PRODUCTVERSION 0,1,$n,0
 FILEFLAGSMASK 0x3F
 FILEFLAGS 0
 FILEOS 0x40004
 FILETYPE 0x1
 FILESUBTYPE 0
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "CompanyName", "$company"
      VALUE "FileDescription", "$name"
      VALUE "FileVersion", "0.1.$n"
      VALUE "InternalName", "stillfail"
      VALUE "OriginalFilename", "$exe.exe"
      VALUE "ProductName", "$name"
      VALUE "ProductVersion", "0.1.$n"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
RC
  (cd "$stub_obj" && rc.exe -nologo -fo stub.res stub.rc) || return 1
  if [ "$ARCH" = x64 ]; then
    (cd "$A" && cl.exe -nologo -O2 -W3 -utf-8 windows/launcher_stub.c "$(cygpath -w "$stub_obj/stub.res")" \
      -Fe"$(cygpath -w "$out/files/_launcher_stub.exe")" -Fo"$(cygpath -w "$stub_obj/")" > "$stub_obj/build.log") ||
      { cat "$stub_obj/build.log"; return 1; }
  else
    (. "$AD/win-compiler.sh" && arm64_env > /dev/null && cd "$A" && "$MBC_REAL_CC" -nologo -O2 -W3 -utf-8 \
      windows/launcher_stub.c "$(cygpath -w "$stub_obj/stub.res")" \
      -Fe"$(cygpath -w "$out/files/_launcher_stub.exe")" -Fo"$(cygpath -w "$stub_obj/")" > "$stub_obj/build.log" 2>&1) ||
      { cat "$stub_obj/build.log"; return 1; }
  fi
  # Resolve `stillfail-updater.exe` (`win32-$ARCH`): prefer CI-prebuilt `INVAR_UPDATER_BIN`, else local cached output,
  # else build via `pion/updater/scripts/build.sh win32-$ARCH`.
  local updater_target="win32-$ARCH"
  local updater_bin="${INVAR_UPDATER_BIN:-}"
  if [ -z "$updater_bin" ] || [ ! -f "$updater_bin" ]; then
    local cached_updater="$A/out/win-updater/stillfail-updater-$updater_target.exe"
    if [ -f "$cached_updater" ]; then
      updater_bin="$cached_updater"
    else
      mkdir -p "$A/out/win-updater"
      bash "$SF_SRC/pion/updater/scripts/build.sh" "$updater_target" "$cached_updater" || return 1
      updater_bin="$cached_updater"
    fi
  fi
  cp "$updater_bin" "$out/files/stillfail-updater.exe"
  # The station it carries (stillfail_station_win.c own_open), its channel's published release. STILLFAIL_NO_STATION=1:
  # none. STILLFAIL_STATION_DIR: pre-fetched by scripts/app-station.ts (station.zip + station.build, or .none).
  if [ "${STILLFAIL_NO_STATION:-}" != 1 ]; then
    if [ -n "${STILLFAIL_STATION_DIR:-}" ]; then
      if [ -f "$STILLFAIL_STATION_DIR/station.zip" ] && [ -s "$STILLFAIL_STATION_DIR/station.build" ]; then
        cp "$STILLFAIL_STATION_DIR/station.zip" "$STILLFAIL_STATION_DIR/station.build" "$out/files/" || return 1
      elif [ ! -f "$STILLFAIL_STATION_DIR/.none" ]; then
        echo "win.sh: STILLFAIL_STATION_DIR ($STILLFAIL_STATION_DIR) has no station.zip + station.build (nor .none)" >&2
        return 1
      fi
    else
      local channel=beta
      case ${STILLFAIL_VARIANT:-preview} in stable | monoid) channel=stable ;; esac
      (cd "$SF_SRC" && node scripts/app-station.ts "$(cygpath -w "$out/files" 2>/dev/null || echo "$out/files")" "win32-$ARCH" "$channel") || return 1
    fi
  fi
  local dlls=() d
  for d in $(app_dlls); do dlls+=("$built/$d"); done
  local checks=("$bare" "$out/files/_launcher_stub.exe" "$out/files/stillfail-updater.exe" "$built/stillfail.exe" "${dlls[@]}")
  local pid_crt pid_machine rc_crt=0 rc_machine=0
  check_crt "${checks[@]}" > "$out/check-crt.log" 2>&1 &
  pid_crt=$!
  check_machine "${checks[@]}" > "$out/check-machine.log" 2>&1 &
  pid_machine=$!
  wait "$pid_crt" || rc_crt=$?
  wait "$pid_machine" || rc_machine=$?
  cat "$out/check-crt.log" "$out/check-machine.log"
  rm -f "$out/check-crt.log" "$out/check-machine.log"
  [ "$rc_crt" = 0 ] || return "$rc_crt"
  [ "$rc_machine" = 0 ] || return "$rc_machine"
  cp "$bare" "$out/setup-bare.exe"
  cp "$built/stillfail.exe" "$out/files/$exe.exe"
  cp "${dlls[@]}" "$out/files/"
  if [ -f "$built/SkydiveHost.exe" ] && [ -f "$built/skydive_rtc.dll" ]; then
    cp "$built/SkydiveHost.exe" "$built/skydive_rtc.dll" "$out/files/"
  fi
  # (every program and library it packs: the app, its launcher, its updater, the shell, ghostty-vt.dll, and optional Skydive helper)
  sh "$AD/check-zero-hermes.sh" windows "$out/files" "$out/files/"*.exe "$out/files/"*.dll || return 1
  win_sign_pe "$out/files/$exe.exe" || return 1
  win_sign_pe "$out/files/_launcher_stub.exe" || return 1
  win_sign_pe "$out/files/stillfail-updater.exe" || return 1
  [ ! -f "$out/files/SkydiveHost.exe" ] || win_sign_pe "$out/files/SkydiveHost.exe" || return 1
  [ ! -f "$out/files/skydive_rtc.dll" ] || win_sign_pe "$out/files/skydive_rtc.dll" || return 1
  printf 'APP_NAME=%s\nAPP_ID=%s\nEXE=%s\nDIR=%s\nSCHEMES=%s\nVERSION=0.1.%s\n' "$name" "$id" "$exe" "$dir" "$schemes" "$n" > "$out/setup.env"
  local to=$out/${STILLFAIL_SETUP_NAME:-stillfail-setup-0.1.$n.exe}
  local w=(); for f in "$out/files/"*; do w+=("$(cygpath -w "$f")"); done
  # (STILLFAIL_SETUP_RAW: its raw form too, written by --pack from the files as read, the same bytes as --raw writes: a
  # Windows path, which the program's CreateFileW takes)
  STILLFAIL_SETUP_RAW=${STILLFAIL_SETUP_RAW:+$(cygpath -w "$STILLFAIL_SETUP_RAW")} \
    "$A/out/setup-bare/setup-bare.exe" --pack "${stub[@]}" "$(cygpath -w "$to")" "$(cygpath -w "$out/setup.env")" "${w[@]}" > "$out/pack.log" || { cat "$out/pack.log"; return 1; }
  cat "$out/pack.log"
  # (station.zip is a stored zip, for the installer alone to compress: scripts/app-station.ts)
  if grep -q '^setup: stored station\.zip' "$out/pack.log"; then
    echo "win.sh: the installer carries station.zip uncompressed: setup.c has to compress it" >&2
    return 1
  fi
  win_sign_pe "$to" || return 1
  # (the installer itself: its program, what it carries after it, and no redistributable it needs)
  check_machine "$to" && check_crt "$to" || return 1
  echo "win.sh: $(basename "$to") $(wc -c < "$to") bytes ($name 0.1.$n, $ARCH)"
}
dir=$(built_dir)
[ -z "${STILLFAIL_IN_WIN_SH:-}" ] || { return 0 2>/dev/null || exit 0; }
case ${1:-build} in
  build)
    if [ "$ARCH" = arm64 ] && [ -z "${CC:-}" ] && command -v aarch64-pc-windows-msvc-clang >/dev/null 2>&1; then
      export CC=aarch64-pc-windows-msvc-clang CXX=aarch64-pc-windows-msvc-clang++
    fi
    export STILLFAIL_WIN_ARCH=$ARCH
    res || exit 1
    mkdir -p "$dir"
    if [ -n "${STILLFAIL_PREBUILT_LIB:-}" ] && [ -s "${STILLFAIL_PREBUILT_LIB}" ] &&
      [ -n "${STILLFAIL_PREBUILT_RT:-}" ] && [ -s "${STILLFAIL_PREBUILT_RT}" ] &&
      [ -n "${STILLFAIL_PREBUILT_DIR:-}" ] && [ -f "${STILLFAIL_PREBUILT_DIR}/compat/moonbit.h" ] &&
      [ -f "${STILLFAIL_PREBUILT_DIR}/sys-args.txt" ]; then
      echo "win.sh: reusing prebuilt Windows $ARCH stillfail_host from $STILLFAIL_PREBUILT_DIR"
    else
      # invar's Windows host includes WebView2's SDK and links its static loader from its own checkout at the pin
      # (pionc fetch puts it in the git cache): fetched there once, as check-native-host.sh does
      fetched=$(cd "$SF_SRC" && "${PIONC:-pionc}" fetch pion/app) || exit 1
      invar_rev=$(sed -n '/AFK-surf\/invar\.git/,/^subdir/ s/^rev = "\([0-9a-f]\{40\}\)"/\1/p' "$SF_SRC/pion/app/pion.lock" | head -n 1)
      host_tools=$(printf '%s\n' "$fetched" | tr -d '\r' | grep -o "[^\"]*$invar_rev[^\"]*/packages/host" | head -n 1)
      [ -n "$host_tools" ] || host_tools="${PION_CACHE_DIR:-$HOME/.cache/pion}/git/checkouts/$invar_rev/packages/host"
      [ -f "$host_tools/tools/fetch-webview2.sh" ] || { echo "win.sh: no invar host at $host_tools (pionc fetch pion/app)" >&2; exit 1; }
      ls "$host_tools"/native/webview2/*/build/native/*/WebView2LoaderStatic.lib > /dev/null 2>&1 || sh "$host_tools/tools/fetch-webview2.sh" || exit 1
    fi
    # (made anew: nothing of a build before left beside it. Linked with no LIB: given MSVC's environment's LIB, lld-link
    # found none of the system's libraries under clang for either machine; without it clang finds Visual Studio's and
    # the SDK's for the target itself, as pion-ui.yml's Windows jobs link. The shell's import library named whole.)
    rm -rf "$dir" && mkdir -p "$dir"
    env -u LIB -u LIBPATH STILLFAIL_CORE=pion sh "$AD/link-stillfail.sh" windows "$dir/stillfail.exe" "$STILLFAIL_WIN_RES" \
      "$(cygpath -m "$shell/stillfail_shell.dll.lib")" || exit 1
    cp "$shell/stillfail_shell.dll" "$ghostty_vt/bin/ghostty-vt.dll" "$dir/" || exit 1
    skydive_fetch_into "$dir" || exit 1
    build_checks=("$dir/stillfail.exe" "$dir/stillfail_shell.dll" "$dir/ghostty-vt.dll")
    [ ! -f "$dir/SkydiveHost.exe" ] || build_checks+=("$dir/SkydiveHost.exe")
    [ ! -f "$dir/skydive_rtc.dll" ] || build_checks+=("$dir/skydive_rtc.dll")
    sh "$AD/check-zero-hermes.sh" windows "$dir" "${build_checks[@]}" || exit 1
    ls -la "$dir" ;;
  run) cd "$dir" && exec ./stillfail.exe ;;
  put) put ;;
  collate) collate ;;
  sealed) sealed ;;
  hello) hello ;;
  setup) setup ;;
  setup-bare) setup_bare ;;
  reports-build) reports_build ;;
  *) echo "win.sh: no command $1" >&2; exit 1 ;;
esac
