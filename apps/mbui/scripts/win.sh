#!/bin/bash
# The Windows apps: mbui's scripts/win.sh (build | run | script NAME | shot) on this module's apps (APP=stillfail by
# default; sffix), in Git Bash on Windows with MoonBit and MSVC (a Developer Command Prompt's environment).
# stillfail has the still.fail core in it (src/stillfail/win_engine.c → src/host/win_core.c): the engine and the shell
# prebuilt for Windows (this checkout's scripts/native.ts parts `engine` and `shell`, win32-x64: from the release
# native-artifacts, or built here, as only Windows can), the engine's C API (engine/engine.h) and import library found
# through cl's and link's own variables (CL, LIB), and the core as Hermes bytecode (scripts/core.sh hermes, with the
# engine's own hermesc). After a build all three are put beside the app's .exe, which finds them there.
# The build in parts, for CI to make the core while cl compiles the app (it needs no node_modules; the core does):
#   MBUI_WIN_CORE=0 scripts/win.sh build   the app alone, the engine and the shell put beside it
#   scripts/win.sh core                    the core's bytecode (out/core/core.hbc)
#   scripts/win.sh put                     the core's bytecode, the engine and the shell put beside the app
#   scripts/win.sh collate                 the host's order of names (src/host/win_collate.h) checked
#   scripts/win.sh engine-sync             synchronous host answers across the engine DLL checked
#   scripts/win.sh sealed                  the desktop app's sealed values opened (src/host/win_electron_sealed.h) checked
#   scripts/win.sh hello                   Windows Hello as secure.* asks it (src/host/win_hello.h) checked
#   scripts/win.sh reports                 PostHog reports payload and reports.json logic (src/host/win_reports.c) checked
#   scripts/win.sh setup                   the installer (windows/setup.c) with the app built and put packed after it
#   scripts/win.sh setup-bare              the installer's own program alone (out/setup-bare), which setup packs the app with
# Its identity (as mac-app.sh's Info.plist has the Mac app's), in the program's resources: its icon
# (windows/AppIcon-<mac-icon.swift's hash>.ico: that script draws it on a Mac, `--ico`), its version (0.1.<MBUI_BUILD>,
# else the commits in still.fail's history), its name, and its own environment (RCDATA MBUI_ENV, which mbui's host
# reads as what the process's environment does not say: src/host/win_life.h): MBUI_APP_ID, MBUI_APP_NAME,
# MBUI_SCHEMES, MBUI_OWN, MBUI_BETA. MBUI_VARIANT, which app it is built as (as mac-app.sh's): preview (the default) still.fail
# preview, an app beside still.fail's desktop app (fail.still.mbui, the test channel's, no links of that app's); stable and
# beta still.fail's desktop app itself, to take its place (apps/desktop/package.json, build.sh): its id
# (fail.still.desktop, .beta: its AppUserModelID, its pinned shortcuts'), its name (still.fail, youdid.wtf: its
# userData, %APPDATA%\<name>, whose data, sign-in and sealed keys it takes: src/host/win_core.c), its links (stillfail,
# stillfail-beta), MBUI_OWN; the beta's core a beta's.
# MBUI_WIN_ARCH=arm64: the app for Windows on ARM64, cross-built on x64 Windows (mbui's win.sh says how), in
# out/win-arm64: the engine, the shell and ghostty-vt win32-arm64's; the core's bytecode made by win32-x64's hermesc
# (the same Hermes, the same bytecode whatever machine compiles it: the ARM64 engine carries none), its updates on its
# own feeds (win-arm64, win-arm64/beta, win-arm64/mbui); its installer's program built for ARM64 and packed by x64's
# (setup.c --pack --stub), every file checked for ARM64 (check_machine) and for needing no Visual C++ redistributable.
AD="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$AD/env.sh"
# Every app build, including release variants, picks the same compiler before mbc looks up its objects.
if [ -z "${MBUI_IN_WIN_SH:-}" ] && [ "${1:-build}" = build ]; then . "$AD/win-compiler.sh"; fi
export APP=${APP:-stillfail}
ARCH=${MBUI_WIN_ARCH:-x64}
case $ARCH in
  x64) WIN_OUT=out/win SETUP_OUT=out/setup MACHINE='8664 machine (x64)' ;;
  arm64) WIN_OUT=out/win-arm64 SETUP_OUT=out/setup-arm64 MACHINE='AA64 machine (ARM64)' ;;
  *) echo "win.sh: MBUI_WIN_ARCH is x64 or arm64, not $ARCH" >&2; exit 1 ;;
esac
# (STILLFAIL_UI=pion, below, refused before anything is fetched or built for it unless APP=stillfail)
if [ "${STILLFAIL_UI:-mbui}" = pion ]; then
  [ "$APP" = stillfail ] || { echo "win.sh: STILLFAIL_UI=pion builds APP=stillfail alone" >&2; exit 1; }
fi
if [ -z "${MBUI_IN_WIN_SH:-}" ] && [ "$APP" = stillfail ]; then
  engine=$(cd "$SF_SRC" && node scripts/native.ts path engine win32-$ARCH) || exit 1
  shell=$(cd "$SF_SRC" && node scripts/native.ts path shell win32-$ARCH) || exit 1
  ghostty_vt=$(cd "$SF_SRC" && node scripts/native.ts path ghostty-vt win32-$ARCH) || exit 1
  # (the core's compiler: x64's, which this machine runs, whichever app it is for)
  hermesc=$engine
  [ "$ARCH" = x64 ] || hermesc=$(cd "$SF_SRC" && node scripts/native.ts path engine win32-x64) || exit 1
  # (the shell's import library too: the app asks the shell itself for a remote screen's frames, src/host/win_core.c;
  # libghostty-vt's static library for src/stillfail/terminal_ghostty.c)
  export LIB="$(cygpath -w "$engine");$(cygpath -w "$shell");$(cygpath -w "$ghostty_vt/lib");$LIB"
  export CL="/I$(cygpath -w "$A/engine") /I$(cygpath -w "$MBUI_DIR/src/host") /I$(cygpath -w "$ghostty_vt/include") ${CL:-}"
  export engine shell ghostty_vt hermesc
fi
core() { HERMESC=$(cygpath -m "$hermesc/hermesc.exe") bash "$AD/core.sh" hermes; }
# the app as mbui's win.sh built it, for this machine (its directory); STILLFAIL_UI=pion's, below, where it links it
built_dir() {
  if [ "${STILLFAIL_UI:-mbui}" = pion ]; then
    if [ "$ARCH" = x64 ]; then echo "$A/out/pion-ui/windows"; else echo "$A/out/pion-ui/windows-$ARCH"; fi
    return 0
  fi
  echo "$MBUI_DIR/$WIN_OUT/app/$(cd "$MBUI_DIR/$WIN_OUT/app" && pkg_build $APP native ${MODE:-release})"
}
# the libraries put beside the app: the engine and the shell, and libghostty-vt where the app links it (mbui's
# src/stillfail/terminal_ghostty.c; the pure-Pion UI has no terminal of its own over it)
app_dlls() {
  echo stillfail_engine.dll stillfail_shell.dll
  [ "${STILLFAIL_UI:-mbui}" = pion ] || echo ghostty-vt.dll
}
# variant: what MBUI_VARIANT builds the app as (from apps/mbui/mbui.json): its id, its name, its program's name where
# it is put (the desktop app's own program's in its place; preview uses stillfail.exe on Windows), the folder it is put
# in (%LOCALAPPDATA%\Programs\<dir>: the desktop app's installer's, its package name), its company, and its own
# environment beyond those
variant() {
  local v=${MBUI_VARIANT:-preview} meta kv feed
  local MBUI_APP_ID MBUI_APP_NAME MBUI_EXECUTABLE MBUI_VERSION MBUI_BUILD MBUI_VARIANT \
    MBUI_RUNTIME MBUI_MODULE_DIR MBUI_ENTRY MBUI_SCHEMES MBUI_UPDATE_FEED MBUI_UPDATE_CHANNEL \
    MBUI_ENV_KV MBUI_MAC_MIN_VERSION MBUI_WIN_INSTALL_DIR MBUI_WIN_COMPANY
  # mbui meta builds tools/pack with moon; STILLFAIL_UI=pion Windows release jobs have no MoonBit, so fall back to
  # reading mbui.json directly with node (the variant deep-merged over the top level, matching tools/pack/manifest.mbt
  # and mac-app.sh's python3 fallback).
  if [ -n "${MBUI_REAL_MOON:-}" ]; then
    meta=$("$MBUI_DIR/scripts/ui" meta "$A/mbui.json" --variant "$v" --format sh)
  else
    local manifest_path
    manifest_path=$(cygpath -w "$A/mbui.json" 2>/dev/null || printf '%s' "$A/mbui.json")
    meta=$(node - "$manifest_path" "$v" <<'JS'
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
  ["MBUI_APP_ID", m.appId ?? ""],
  ["MBUI_APP_NAME", m.name ?? ""],
  ["MBUI_EXECUTABLE", m.executable ?? ""],
  ["MBUI_SCHEMES", Array.isArray(m.urlSchemes) ? m.urlSchemes.join(",") : ""],
  ["MBUI_UPDATE_FEED", obj("updater").feed ?? ""],
  ["MBUI_ENV_KV", Object.keys(env).sort().map((ek) => `${ek}=${env[ek]}`).join(";")],
  ["MBUI_MAC_MIN_VERSION", obj("macos").minVersion ?? "13.0"],
  ["MBUI_WIN_INSTALL_DIR", obj("windows").installDir ?? ""],
  ["MBUI_WIN_COMPANY", obj("windows").company ?? ""],
]) {
  process.stdout.write(`${k}=${quote(x)}\n`);
}
JS
)
  fi || {
    echo "win.sh: MBUI_VARIANT is preview, stable, beta, monoid or monoid-beta, not $v" >&2
    return 1
  }
  meta=${meta//$'\r'/}
  eval "$meta"
  id=$MBUI_APP_ID
  name=$MBUI_APP_NAME
  exe=$MBUI_EXECUTABLE
  [ "$v" != preview ] || exe=stillfail
  dir=$MBUI_WIN_INSTALL_DIR
  company=$MBUI_WIN_COMPANY
  schemes=$MBUI_SCHEMES
  # (ARM64's its own: win-arm64, win-arm64/beta, win-arm64/mbui, never x64's)
  feed=${MBUI_UPDATE_FEED/#mac/win}
  [ "$ARCH" = x64 ] || feed=${MBUI_UPDATE_FEED/#mac/win-$ARCH}
  case $feed in win/* | win | win-arm64 | win-arm64/*) ;; *) echo "win.sh: $v's feed $MBUI_UPDATE_FEED is not the Mac's to make Windows' of" >&2; return 1 ;; esac
  extra="MBUI_UPDATE_FEED=$feed"
  if [ -n "$MBUI_ENV_KV" ]; then
    local IFS=';'
    for kv in $MBUI_ENV_KV; do
      case "$kv" in
        MBUI_STATION_LABEL=*) ;;
        *=*) extra="$extra
$kv" ;;
      esac
    done
  fi
}
# res: the app's resources (out/win-res/app.res), for mbui's win.sh to link into it (MBUI_WIN_RES)
res() {
  local n=${MBUI_BUILD:-$(git -C "$SF_SRC" rev-list --count HEAD 2>/dev/null || echo 1)}
  local icon=$A/windows/AppIcon-$(sha256sum "$AD/mac-icon.swift" | cut -c1-12).ico
  [ -f "$icon" ] || { echo "win.sh: no $icon (scripts/mac-icon.swift changed: swift scripts/mac-icon.swift --ico $icon, on a Mac)" >&2; return 1; }
  local id name exe dir company schemes extra env_lines r=$A/out/win-res
  variant || return 1
  rm -rf "$r" && mkdir -p "$r"
  cp "$icon" "$r/app.ico"
  env_lines="MBUI_APP_ID=$id
MBUI_APP_NAME=$name
MBUI_VERSION=0.1.$n
MBUI_BUILD=$n"
  [ -z "$schemes" ] || env_lines="$env_lines
MBUI_SCHEMES=$schemes"
  env_lines="$env_lines
$extra"
  env_lines="$env_lines
MBUI_URL_SCHEMES=${MBUI_URL_SCHEMES:-comma,comma-staging,comma-dev,slack}"
  if [ -n "${STILLFAIL_POSTHOG:-}" ] && { [ "${MBUI_VARIANT:-preview}" = stable ] || [ "${MBUI_VARIANT:-preview}" = beta ]; }; then
    local ph_path ph_host ph_key
    ph_path=$(cygpath -w "$STILLFAIL_POSTHOG" 2>/dev/null || printf '%s' "$STILLFAIL_POSTHOG")
    ph_host=$(node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(typeof d.host === "string" ? d.host : "");' "$ph_path") || return 1
    ph_key=$(node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(typeof d.key === "string" ? d.key : "");' "$ph_path") || return 1
    [ -n "$ph_key" ] || { echo "win.sh: no PostHog key in $STILLFAIL_POSTHOG" >&2; return 1; }
    [ -z "$ph_host" ] || env_lines="$env_lines
STILLFAIL_POSTHOG_HOST=$ph_host"
    env_lines="$env_lines
STILLFAIL_POSTHOG_KEY=$ph_key"
  fi
  printf '%s\n' "$env_lines" > "$r/app.env"
  cat > "$r/app.rc" <<RC
1 ICON "app.ico"
MBUI_ENV RCDATA "app.env"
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
  # (one name whatever is in it, the app's link flags the same from one build to the next: named by its content, a
  # version's every commit made the app package's moon.pkg another and moon built all of it again, moonc and its C split
  # anew, ~45 s of a Windows preview with nothing of its MoonBit changed, 2026-11-05. moon links the program again only
  # as an input it knows changes, which these resources are not: where they are not what the program was linked with
  # (kept beside it), the program is taken away, and moon links it again alone; mbc's link goes by its inputs' content)
  local res=$r/app.linked.res
  . "$MBUI_DIR/scripts/env.sh"
  # (a build before this one's: none, nothing linked yet)
  if [ "${STILLFAIL_UI:-mbui}" != pion ] && [ -f "$MBUI_DIR/$WIN_OUT/app/moon.work" ]; then
    local built; built=$(built_dir)
    if ! cmp -s "$r/app.res" "$built/app.res"; then
      rm -f "$built/stillfail.exe"
      mkdir -p "$built" && cp "$r/app.res" "$built/app.res"
    fi
  fi
  cp "$r/app.res" "$res"
  export MBUI_WIN_RES=$res
  echo "win.sh: $name 0.1.$n ($id), its resources $(wc -c < "$res") bytes ($(basename "$res"))"
}
# put [core]: the engine and the shell beside the app's .exe, the core's bytecode too when asked
put() {
  . "$MBUI_DIR/scripts/env.sh"
  # (mbui's win.sh builds this module in its copy, out/win/app beside mbui's own; ARM64's out/win-arm64/app)
  dir=$(built_dir)
  cp "$engine/stillfail_engine.dll" "$shell/stillfail_shell.dll" "$dir/" || return 1
  [ "${STILLFAIL_UI:-mbui}" = pion ] || cp "$ghostty_vt/bin/ghostty-vt.dll" "$dir/" || return 1
  [ "${1:-}" != core ] || cp "$A/out/core/core.hbc" "$dir/" || return 1
  ls -la "$dir"
}
# collate: the order of names the core asks of the host (src/host/win_collate.h), checked by core/collate_test_win.c
collate() {
  local out=$A/out/collate
  mkdir -p "$out"
  (cd "$A" && cl.exe -nologo -O2 -W3 -Isrc/host core/collate_test_win.c -Fe"$(cygpath -w "$out/collate_test_win.exe")" \
    -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  "$out/collate_test_win.exe"
}
# The real engine DLL takes host answers through its C ABI (the host and the engine have separate CRTs).
engine_sync() {
  . "$MBUI_DIR/scripts/env.sh"
  [ "$ARCH" = x64 ] || { echo "win.sh: engine-sync runs the engine here: x64's alone" >&2; return 1; }
  local built out=$A/out/engine-sync
  built=$(built_dir)
  mkdir -p "$out/data"
  (cd "$A" && cl.exe -nologo -O2 -W3 -Iengine -Isrc/host core/engine_sync_test_win.c \
    -Fe"$(cygpath -w "$built/engine_sync_test.exe")" -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  "$built/engine_sync_test.exe" "$(cygpath -m "$out/data")"
}
# sealed: the desktop app's sealed values opened in its place (src/host/win_electron_sealed.h), checked by
# core/sealed_test_win.c
sealed() {
  local out=$A/out/sealed
  mkdir -p "$out"
  (cd "$A" && cl.exe -nologo -O2 -W3 -Isrc/host core/sealed_test_win.c -Fe"$(cygpath -w "$out/sealed_test_win.exe")" \
    -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  "$out/sealed_test_win.exe"
}
# hello: Windows Hello as the core's secure.* asks it (src/host/win_hello.h), checked by core/hello_test_win.c (pure C at
# -W4 -WX, as win_core.c takes it), and the program it makes needing no Visual C++ redistributable (check_crt: WinRT's
# runtimeobject.lib is the system's own)
hello() {
  local out=$A/out/hello
  mkdir -p "$out"
  (cd "$A" && cl.exe -nologo -O2 -W4 -WX -Isrc/host core/hello_test_win.c -Fe"$(cygpath -w "$out/hello_test_win.exe")" \
    -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  check_crt "$out/hello_test_win.exe" || return 1
  "$out/hello_test_win.exe"
}
# reports: Windows PostHog telemetry payload and reports.json logic (src/host/win_reports.c), checked by
# core/reports_test_win.c (pure C at -W4 -WX -utf-8) with zero Visual C++ redistributable dependency (check_crt)
reports() {
  local out=$A/out/reports
  mkdir -p "$out"
  (cd "$A" && cl.exe -nologo -O2 -W4 -WX -utf-8 -Isrc/host core/reports_test_win.c -Fe"$(cygpath -w "$out/reports_test_win.exe")" \
    -Fo"$(cygpath -w "$out/")" > "$out/build.log") || { cat "$out/build.log"; return 1; }
  check_crt "$out/reports_test_win.exe" || return 1
  "$out/reports_test_win.exe"
}
# reports-build: cross-build ARM64 and x64 reports_test_win executables (for windows-11-arm to run both native ARM64
# and x64-under-Prism watchdog stack capture tests without needing a compiler on the ARM64 runner). Skips compilation
# when the outputs are newer than their sources (e.g. restored from CI cache) while still verifying machine and CRT.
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
  local arch=$1 out=$A/out/reports-arm64 exe="$A/out/reports-arm64/reports_test_win-$1.exe"
  if ! { [ "$exe" -nt "$A/core/reports_test_win.c" ] && [ "$exe" -nt "$A/src/host/win_reports.c" ]; }; then
    local t0=$SECONDS
    if [ "$arch" = arm64 ]; then
      (. "$AD/win-compiler.sh" && arm64_env > /dev/null && cd "$A" && "$MBC_REAL_CC" -nologo -O2 -W4 -WX -utf-8 -Isrc/host \
        core/reports_test_win.c -Fe"$(cygpath -w "$exe.tmp.exe")" -Fo"$(cygpath -w "$out/arm64/")" \
        > "$out/build-arm64.log" 2>&1) || { cat "$out/build-arm64.log"; return 1; }
    else
      (cd "$A" && cl.exe -nologo -O2 -W4 -WX -utf-8 -Isrc/host core/reports_test_win.c \
        -Fe"$(cygpath -w "$exe.tmp.exe")" -Fo"$(cygpath -w "$out/x64/")" > "$out/build-x64.log" 2>&1) ||
        { cat "$out/build-x64.log"; return 1; }
    fi
    mv -f "$exe.tmp.exe" "$exe"
    echo "win.sh: reports_test_win.c compiled for $arch in $((SECONDS - t0)) s"
  fi
  if [ "$arch" = arm64 ]; then
    MACHINE='AA64 machine (ARM64)' check_machine "$exe" || return 1
  else
    MACHINE='8664 machine (x64)' check_machine "$exe" || return 1
  fi
  check_crt "$exe" || return 1
}
# setup: the installer (windows/setup.c) with the app as built and put (put: the program, its engine and shell, core.hbc)
# packed after it, as MBUI_VARIANT has it: <MBUI_SETUP_OUT, else out/setup>/<name> (MBUI_SETUP_NAME, else
# stillfail-setup-0.1.<n>.exe); with MBUI_SETUP_RAW (a path) its raw form (setup.c --raw's) written there as it is packed
# the installer's own program (windows/setup.c), bare: made once for its source, apart from the app (CI makes it while
# the app compiles: made in the installer's step, beside the e2e flow's app, it was 4 s alone and 15-56 s there,
# 2026-10-28). -utf-8: its Chinese words, read in the build machine's code page without it, were garbled in the program
# ARM64's (MBUI_WIN_ARCH=arm64): x64's, which packs, and out/setup-bare-arm64, the program the installer is, built by
# clang-cl for aarch64 with ARM64's libraries (mbui's win.sh arm64_env), never run here.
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
setup_bare_for() {
  local out=$A/out/setup-bare
  [ "$1" = x64 ] || out=$A/out/setup-bare-$1
  [ "$out/setup-bare.exe" -nt "$A/windows/setup.c" ] && [ "$out/setup-bare.exe" -nt "$A/src/host/station_uninstall.h" ] && return 0
  mkdir -p "$out"
  local t0=$SECONDS
  if [ "$1" = x64 ]; then
    (cd "$A" && cl.exe -nologo -O2 -W3 -utf-8 windows/setup.c -Fe"$(cygpath -w "$out/setup-bare.exe.tmp.exe")" -Fo"$(cygpath -w "$out/")" > "$out/build.log") ||
      { cat "$out/build.log"; return 1; }
  else
    (. "$AD/win-compiler.sh" && arm64_env > /dev/null && cd "$A" && "$MBC_REAL_CC" -nologo -O2 -W3 -utf-8 windows/setup.c \
      -Fe"$(cygpath -w "$out/setup-bare.exe.tmp.exe")" -Fo"$(cygpath -w "$out/")" > "$out/build.log" 2>&1) || { cat "$out/build.log"; return 1; }
  fi
  mv -f "$out/setup-bare.exe.tmp.exe" "$out/setup-bare.exe"
  echo "win.sh: setup.c compiled for $1 in $((SECONDS - t0)) s"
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
  local n=${MBUI_BUILD:-$(git -C "$SF_SRC" rev-list --count HEAD 2>/dev/null || echo 1)} id name exe dir company schemes extra
  variant || return 1
  . "$MBUI_DIR/scripts/env.sh"
  local built out=${MBUI_SETUP_OUT:-$A/$SETUP_OUT} bare=$A/out/setup-bare/setup-bare.exe stub=()
  built=$(built_dir)
  [ -f "$built/stillfail.exe" ] || { echo "win.sh: no app built (win.sh build, put)" >&2; return 1; }
  rm -rf "$out" && mkdir -p "$out/files"
  setup_bare || return 1
  # (ARM64's installer: its own program, packed by x64's, which runs here)
  [ "$ARCH" = x64 ] || { bare=$A/out/setup-bare-$ARCH/setup-bare.exe; stub=(--stub "$(cygpath -w "$bare")"); }
  # Build dedicated resources (`stub.res`) for the thin GUI stub launcher (`_launcher_stub.exe`) without touching
  # `$built/stillfail.exe`, giving Start Menu/Desktop shortcuts the exact app icon, FILEVERSION, and MBUI_ENV.
  local icon=$A/windows/AppIcon-$(sha256sum "$AD/mac-icon.swift" | cut -c1-12).ico
  [ -f "$icon" ] || { echo "win.sh: no $icon" >&2; return 1; }
  local stub_obj=$out/stub-obj
  mkdir -p "$stub_obj"
  cp "$icon" "$stub_obj/app.ico"
  printf 'MBUI_APP_ID=%s\nMBUI_APP_NAME=%s\nMBUI_VERSION=0.1.%s\nMBUI_BUILD=%s\n' "$id" "$name" "$n" "$n" > "$stub_obj/stub.env"
  cat > "$stub_obj/stub.rc" <<RC
1 ICON "app.ico"
MBUI_ENV RCDATA "stub.env"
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
  # Resolve `stillfail-updater.exe` (`win32-$ARCH`): prefer CI-prebuilt `MBUI_UPDATER_BIN`, else local cached output,
  # else build via `pion/updater/scripts/build.sh win32-$ARCH`.
  local updater_target="win32-$ARCH"
  local updater_bin="${MBUI_UPDATER_BIN:-}"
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
  local dlls=() d
  for d in $(app_dlls); do dlls+=("$built/$d"); done
  check_crt "$bare" "$out/files/_launcher_stub.exe" "$out/files/stillfail-updater.exe" "$built/stillfail.exe" "${dlls[@]}" || return 1
  check_machine "$bare" "$out/files/_launcher_stub.exe" "$out/files/stillfail-updater.exe" "$built/stillfail.exe" "${dlls[@]}" || return 1
  cp "$bare" "$out/setup-bare.exe"
  cp "$built/stillfail.exe" "$out/files/$exe.exe"
  cp "${dlls[@]}" "$built/core.hbc" "$out/files/"
  win_sign_pe "$out/files/$exe.exe" || return 1
  win_sign_pe "$out/files/_launcher_stub.exe" || return 1
  win_sign_pe "$out/files/stillfail-updater.exe" || return 1
  printf 'APP_NAME=%s\nAPP_ID=%s\nEXE=%s\nDIR=%s\nSCHEMES=%s\nVERSION=0.1.%s\n' "$name" "$id" "$exe" "$dir" "$schemes" "$n" > "$out/setup.env"
  local to=$out/${MBUI_SETUP_NAME:-stillfail-setup-0.1.$n.exe}
  local w=(); for f in "$out/files/"*; do w+=("$(cygpath -w "$f")"); done
  # (MBUI_SETUP_RAW: its raw form too, written by --pack from the files as read, the same bytes as --raw writes: a
  # Windows path, which the program's CreateFileW takes)
  MBUI_SETUP_RAW=${MBUI_SETUP_RAW:+$(cygpath -w "$MBUI_SETUP_RAW")} \
    "$A/out/setup-bare/setup-bare.exe" --pack "${stub[@]}" "$(cygpath -w "$to")" "$(cygpath -w "$out/setup.env")" "${w[@]}" || return 1
  win_sign_pe "$to" || return 1
  # (the installer itself: its program, what it carries after it, and no redistributable it needs)
  check_machine "$to" && check_crt "$to" || return 1
  echo "win.sh: $(basename "$to") $(wc -c < "$to") bytes ($name 0.1.$n, $ARCH)"
}
app_prebuild() {
  if [ "$APP" = stillfail ] && [ "${MBUI_WIN_CORE:-1}" != 0 ]; then core || exit 1; fi
  if [ "$APP" = stillfail ]; then res || exit 1; fi
}
app_postbuild() {
  if [ "$APP" = stillfail ]; then
    if [ "${MBUI_WIN_CORE:-1}" != 0 ]; then put core || exit 1; else put || exit 1; fi
  fi
}
app_cmd() {
  case "$1" in
    core) core ;;
    put) put core ;;
    collate) collate ;;
    engine-sync) engine_sync ;;
    sealed) sealed ;;
    hello) hello ;;
    reports) reports ;;
    reports-build) reports_build ;;
    setup) setup ;;
    setup-bare) setup_bare ;;
    *) echo "win.sh: no command $1" >&2; exit 1 ;;
  esac
}
[ -z "${MBUI_IN_WIN_SH:-}" ] || { return 0 2>/dev/null || exit 0; }
# STILLFAIL_UI=pion: the pure-Pion UI (pion/app/packages/stillfail_host_ts) on this app's core instead of mbui's build:
# src/host/win_core.c (its #pragma names the engine's and the shell's import libraries, found on -L as on LIB above)
# and the app's resources (res: its icon, version and RCDATA MBUI_ENV), linked by pion/app/scripts/link-stillfail-ts.sh
# with clang for x86_64-pc-windows-msvc and lld (CC, CXX; invar's host needs WebView2's SDK, fetched into its checkout
# by its tools/fetch-webview2.sh, run here) into out/pion-ui/windows/stillfail.exe, the engine, the shell and the core's
# bytecode beside it (build | run | core | put), and packed by setup (setup-bare | setup) as mbui's is: what the beta's
# release (pipeline.yml desktop-win, desktop-win-arm64: release.sh's MBUI_WIN_BUILT) and monoid's, relinked with its own
# resources, run. No libghostty-vt beside it: the UI links none. MBUI_WIN_ARCH=arm64 is the same for aarch64-pc-windows-msvc (pionc's arm64_win) into
# out/pion-ui/windows-arm64 with win32-arm64's engine and shell: CC and CXX a clang that targets it by itself (pionc
# passes them no target), Visual Studio's ARM64 LLVM on ARM64 Windows, else aarch64-pc-windows-msvc-clang(++) on PATH
# (a copy of x64's clang under that name, beside it: clang takes its target from the prefix).
case ${STILLFAIL_UI:-mbui} in
  mbui) ;;
  pion)
    dir=$A/out/pion-ui/windows
    if [ "$ARCH" = arm64 ]; then
      dir=$A/out/pion-ui/windows-arm64
      if [ -z "${CC:-}" ] && command -v aarch64-pc-windows-msvc-clang >/dev/null 2>&1; then
        export CC=aarch64-pc-windows-msvc-clang CXX=aarch64-pc-windows-msvc-clang++
      fi
    fi
    export MBUI_WIN_ARCH=$ARCH
    case ${1:-build} in
      build)
        [ "${MBUI_WIN_CORE:-1}" = 0 ] || core || exit 1
        res || exit 1
        mkdir -p "$dir"
        # invar's Windows host includes WebView2's SDK and links its static loader from its own checkout at the pin
        # (pionc fetch puts it in the git cache): fetched there once, as check-native-host.sh does
        fetched=$(cd "$SF_SRC" && "${PIONC:-pionc}" fetch pion/app) || exit 1
        invar_rev=$(sed -n '/AFK-surf\/invar\.git/,/^subdir/ s/^rev = "\([0-9a-f]\{40\}\)"/\1/p' "$SF_SRC/pion/app/pion.lock" | head -n 1)
        host_tools=$(printf '%s\n' "$fetched" | tr -d '\r' | grep -o "[^\"]*$invar_rev[^\"]*/packages/host" | head -n 1)
        [ -n "$host_tools" ] || host_tools="${PION_CACHE_DIR:-$HOME/.cache/pion}/git/checkouts/$invar_rev/packages/host"
        [ -f "$host_tools/tools/fetch-webview2.sh" ] || { echo "win.sh: no invar host at $host_tools (pionc fetch pion/app)" >&2; exit 1; }
        ls "$host_tools"/native/webview2/*/build/native/*/WebView2LoaderStatic.lib > /dev/null 2>&1 || sh "$host_tools/tools/fetch-webview2.sh" || exit 1
        # (Windows paths for clang's -I and -L: Git Bash turns a bare /c/… argument into one, not one after -I)
        ${CC:-clang} -O2 -D_CRT_SECURE_NO_WARNINGS -c "$A/src/host/win_core.c" -I"$(cygpath -m "$A/engine")" \
          -I"$(cygpath -m "$MBUI_DIR/src/host")" -o "$dir/win_core.obj" || exit 1
        # (linked with no LIB: given MSVC's environment's LIB, lld-link found none of the system's libraries under clang
        # for either machine; without it clang finds Visual Studio's and the SDK's for the target itself, as pion-ui.yml's
        # Windows jobs link. The engine's and the shell's import libraries are the -L below.)
        env -u LIB -u LIBPATH sh "$SF_SRC/pion/app/scripts/link-stillfail-ts.sh" windows "$dir/stillfail.exe" "$dir/win_core.obj" "$MBUI_WIN_RES" \
          -L"$(cygpath -m "$engine")" -L"$(cygpath -m "$shell")" || exit 1
        cp "$engine/stillfail_engine.dll" "$shell/stillfail_shell.dll" "$dir/" || exit 1
        [ "${MBUI_WIN_CORE:-1}" = 0 ] || cp "$A/out/core/core.hbc" "$dir/" || exit 1
        ls -la "$dir" ;;
      run) cd "$dir" && exec ./stillfail.exe ;;
      core) core; exit ;;
      # (as mbui's: through mbui's win.sh, whose environment ARM64's installer program is compiled in (arm64_env); what
      # they put and pack is built_dir's, this UI's)
      put | setup | setup-bare) ;;
      *) echo "win.sh: STILLFAIL_UI=pion has build, run, core, put, setup and setup-bare, not $1" >&2; exit 1 ;;
    esac
    [ "${1:-build}" != build ] || exit 0 ;;
  *) echo "win.sh: STILLFAIL_UI is mbui or pion, not $STILLFAIL_UI" >&2; exit 1 ;;
esac
export MBUI_IN_WIN_SH=1 MBUI_WIN_HOOK="$AD/win.sh"
exec bash "$MBUI_DIR/scripts/win.sh" "$@"
