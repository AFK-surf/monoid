#!/usr/bin/env bash
# Extracted from .github/workflows/pipeline.yml (plan job `id: natives` step) to stay under the 500 KiB workflow limit.
set -euo pipefail
# Overlap full-tree fetch and check-base inline guards with native planning.
_ig_on=0
if [ "$GITHUB_REF" != refs/heads/main ] && [ "$GITHUB_EVENT_NAME" != workflow_dispatch ] && { [ "${PLAN_CHECK_BASE:-}" = false ] || [ "${PLAN_CHECK_LINUX:-}" = false ]; }; then
  source scripts/plan-inline-guards.sh
  trap plan_guards_cleanup EXIT
  _ig_on=1
  plan_guards_start "${PLAN_CHECK_BASE:-}" "${PLAN_CHECK_LINUX:-}"
fi
(
# >>> natives
# Match desktop-build's condition on every event, including dispatch and branch smoke builds.
if [ "${MAC_DESKTOP_BUILD:-false}" = true ]; then
  mac_shell_key=$(node scripts/native.ts key shell-apple darwin-arm64)
  mac_ghostty_vt_key=$(node scripts/native.ts key ghostty-vt darwin-arm64)
  [ -n "$mac_shell_key" ]
  [ -n "$mac_ghostty_vt_key" ]
  echo "mac_shell_key=$mac_shell_key" >> "$GITHUB_OUTPUT"
  echo "mac_ghostty_vt_key=$mac_ghostty_vt_key" >> "$GITHUB_OUTPUT"
fi
plan_raw=$'\n'"$(<"$RUNNER_TEMP/plan")"$'\n'
plan_has() { [[ $plan_raw == *$'\n'"$1=true"$'\n'* ]]; }
plan_any() { local f; for f in "$@"; do plan_has "$f" && return 0; done; return 1; }
norm_list() { local -a _n=(); read -r -d '' -a _n <<< "${1:-}" || true; printf '%s' "${_n[*]:-}"; }
pick() {
  local w=" $* " tok out=""
  for tok in $all; do
    [[ $w == *" $tok "* ]] && out+="${out:+$'\n'}$tok"
  done
  printf '%s' "$out"
}
needs_mini() { [[ ${missing_mac:-} =~ (^|[[:space:]])(mesh|rescue|shell-apple):darwin-arm64($|[[:space:]]) ]]; }
# (Apple's: native.ts's --mac, its targets darwin-* and ios-*, test/native-missing-plan.test.ts)
apple() {
  local tok out=""
  for tok in $all; do
    [[ $tok == *:darwin-* || $tok == *:ios-* ]] && out+="${out:+$'\n'}$tok"
  done
  printf '%s' "$out"
}
apple_except() {
  local w=" $* " tok out=""
  for tok in $all; do
    [[ $tok == *:darwin-* || $tok == *:ios-* ]] || continue
    [[ $w == *" $tok "* ]] || out+="${out:+$'\n'}$tok"
  done
  printf '%s' "$out"
}
non_apple() {
  local tok out=""
  for tok in $all; do
    [[ $tok == *:darwin-* || $tok == *:ios-* ]] || out+="${out:+$'\n'}$tok"
  done
  printf '%s' "$out"
}
# A list with the shells pion-station-main's wait-shell waits on for this tree (plan's pion_station_need_*),
# each once: they are built here, or wait-shell fails the run on natives skipped.
add_parts() {
  local l="$1" part
  shift
  for part in "$@"; do
    case " $l " in *" $part "*) ;; *) l="$l $part" ;; esac
  done
  printf '%s' "$l"
}
with_ps() {
  local l="$1" flag part
  for flag in x64:shell-station:linux-x64 arm64:shell-station:linux-arm64 e2e:mesh:linux-x64; do
    part=${flag#*:}
    if plan_has "pion_station_need_${flag%%:*}"; then
      case " $l " in *" $part "*) ;; *) l="$l $part" ;; esac
    fi
  done
  printf '%s' "$l"
}
if [ "$GITHUB_REF" = refs/heads/main ]; then
  all=$(node scripts/native.ts missing --linux --mac)
elif [ "$GITHUB_EVENT_NAME" = pull_request ]; then
  # pion-station-main still needs the ARM64 shell for its portable host tests.
  if plan_any station_tests station_tests_pr station mac_build_macos release_smoke side_core; then
    want="$BRANCH_NATIVES"
  else
    want=""
    if plan_has bundle; then want=$(add_parts "$want" iroh-wasm:wasm32); fi
    if plan_has check_linux; then want=$(add_parts "$want" iroh-wasm:wasm32 cli:linux-x64); fi
    if plan_has station_host_sessions; then want=$(add_parts "$want" shell-station:linux-x64 runner:linux-x64 cli:linux-x64); fi
    if plan_has check_base_g3; then want=$(add_parts "$want" shell-station:linux-x64 pion-reader:linux-x64 mesh:linux-x64 runner:linux-x64 station-pion:linux-x64); fi
  fi
  if plan_has station; then
    want="$want screen-linux:linux-x64 pion-reader:linux-x64 station-pion:linux-x64 shell-station:linux-arm64"
  fi
  # check-base's G3 (station/side/pion-station-sessions-host-e2e.test.ts) runs station-pion: one main has not
  # published yet is built here with its caches, never cold inside check-base's 5 minutes.
  if plan_has check_base_g3; then
    case " $want " in *" station-pion:linux-x64 "*) ;; *) want="$want station-pion:linux-x64" ;; esac
  fi
  want=$(with_ps "$want")
  check_want="$want"
  if [ -n "${check_want// /}" ]; then
    all=$(node scripts/native.ts missing $check_want)
  else
    all=""
  fi
else
  if plan_any station_tests station_tests_pr station mac_build_macos release_smoke side_core; then
    base_linux_want="$BRANCH_NATIVES"
  else
    base_linux_want=""
    if plan_has bundle; then base_linux_want=$(add_parts "$base_linux_want" iroh-wasm:wasm32); fi
    if plan_has check_linux; then base_linux_want=$(add_parts "$base_linux_want" iroh-wasm:wasm32 cli:linux-x64); fi
    if plan_has station_host_sessions; then base_linux_want=$(add_parts "$base_linux_want" shell-station:linux-x64 runner:linux-x64 cli:linux-x64); fi
    if plan_has check_base_g3; then base_linux_want=$(add_parts "$base_linux_want" shell-station:linux-x64 pion-reader:linux-x64 mesh:linux-x64 runner:linux-x64 station-pion:linux-x64); fi
  fi
  want="$base_linux_want"
  if plan_has station; then
    want="$want screen-linux:linux-x64 rescue:linux-arm64 cli:linux-arm64 updater:linux-arm64 pion-reader:linux-x64 pion-reader:linux-arm64 station-pion:linux-x64 station-pion:linux-arm64 shell-station:linux-arm64 shell-station:win32-x64 $BRANCH_WIN_NATIVES $BRANCH_WIN_READER $BRANCH_WIN_ARM64 $BRANCH_MAC_SHELL_STATION $BRANCH_MAC_STATION_PION"
  elif plan_any mac_build_macos release_smoke; then
    want="$want screen-linux:linux-x64 station-pion:linux-x64 $BRANCH_MAC_SHELL_STATION $BRANCH_MAC_STATION_PION"
  fi
  if plan_has station_windows_test; then
    want="$want shell-station:win32-x64 $BRANCH_WIN_NATIVES $BRANCH_WIN_READER $BRANCH_WIN_ARM64"
  fi
  if plan_has station_win_arm64_tests; then
    want=$(add_parts "$want" runner:win32-arm64 pion-reader:win32-arm64 cli:win32-arm64)
  fi
  if plan_has station_host_macos; then
    want="$want $BRANCH_MAC_SHELL_STATION"
  fi
  if plan_has check_base_g3; then
    case " $want " in *" station-pion:linux-x64 "*) ;; *) want="$want station-pion:linux-x64" ;; esac
  fi
  want=$(with_ps "$want")
  if plan_any check_mac station mac_build_macos release_smoke; then want="$want --mac"; fi
  if [ -n "${want// /}" ]; then
    all=$(node scripts/native.ts missing $want)
  else
    all=""
  fi
fi
if [ "$GITHUB_REF" = refs/heads/main ]; then
  all_linux=$(non_apple)
  missing="" missing_win=""
  for tok in $all_linux; do
    case "$tok" in
      pion-reader:win32-x64|station-pion:win32-x64) missing_win+="${missing_win:+$'\n'}$tok" ;;
      *) missing+="${missing:+$'\n'}$tok" ;;
    esac
  done
  all_mac=$(apple)
  missing_mac="" missing_mac_reader="" missing_mac_shell_station="" missing_mac_station_pion=""
  for tok in $all_mac; do
    case "$tok" in
      pion-reader:darwin-arm64|cli:darwin-arm64|updater:darwin-arm64) missing_mac_reader+="${missing_mac_reader:+$'\n'}$tok" ;;
      shell-apple-station:darwin-arm64) missing_mac_shell_station+="${missing_mac_shell_station:+$'\n'}$tok" ;;
      station-pion:darwin-arm64) missing_mac_station_pion+="${missing_mac_station_pion:+$'\n'}$tok" ;;
      *) missing_mac+="${missing_mac:+$'\n'}$tok" ;;
    esac
  done
  missing_mac_main=""
elif [ "$GITHUB_EVENT_NAME" = pull_request ]; then
  if [ -n "${want// /}" ]; then missing=$(pick $want); else missing=""; fi
  missing_win=""
  missing_mac=""
  missing_mac_reader=""
  missing_mac_shell_station=""
  missing_mac_station_pion=""
  missing_mac_main=""
else
  missing_want="$base_linux_want"
  missing_win=""
  missing_mac_shell_station=""
  missing_mac_station_pion=""
  if plan_has station; then
    missing_want="$missing_want screen-linux:linux-x64 rescue:linux-arm64 cli:linux-arm64 updater:linux-arm64 pion-reader:linux-x64 pion-reader:linux-arm64 station-pion:linux-x64 station-pion:linux-arm64 shell-station:linux-arm64 shell-station:win32-x64 $BRANCH_WIN_NATIVES $BRANCH_WIN_ARM64"
    missing_win=$(pick $BRANCH_WIN_READER)
    missing_mac_shell_station=$(pick $BRANCH_MAC_SHELL_STATION)
    missing_mac_station_pion=$(pick $BRANCH_MAC_STATION_PION)
  elif plan_any mac_build_macos release_smoke; then
    missing_want="$missing_want screen-linux:linux-x64 station-pion:linux-x64"
    missing_mac_shell_station=$(pick $BRANCH_MAC_SHELL_STATION)
    missing_mac_station_pion=$(pick $BRANCH_MAC_STATION_PION)
  fi
  if plan_has station_windows_test; then
    missing_want="$missing_want shell-station:win32-x64 $BRANCH_WIN_NATIVES $BRANCH_WIN_ARM64"
    [ -n "$missing_win" ] || missing_win=$(pick $BRANCH_WIN_READER)
  fi
  if plan_has station_win_arm64_tests; then
    missing_want=$(add_parts "$missing_want" runner:win32-arm64 pion-reader:win32-arm64 cli:win32-arm64)
  fi
  if [ -z "$missing_mac_shell_station" ] && plan_has station_host_macos; then
    missing_mac_shell_station=$(pick $BRANCH_MAC_SHELL_STATION)
  fi
  if plan_has check_base_g3; then
    case " $missing_want " in *" station-pion:linux-x64 "*) ;; *) missing_want="$missing_want station-pion:linux-x64" ;; esac
  fi
  missing_want=$(with_ps "$missing_want")
  if [ -n "${missing_want// /}" ]; then missing=$(pick $missing_want); else missing=""; fi
  missing_mac=""
  missing_mac_reader=""
  if plan_any check_mac station mac_build_macos release_smoke; then
    missing_mac=$(pick $BRANCH_MAC_NATIVES)
    missing_mac_reader=$(pick $BRANCH_MAC_READER)
  fi
  # Only plan natives-mac-main when a branch Mac native job ran AND extra --mac parts (or lightweight
  # natives-mac parts built on GitHub macos-26 instead of Mini1) remain missing from Mini1's cache.
  if [ -n "$missing_mac$missing_mac_reader$missing_mac_shell_station$missing_mac_station_pion" ]; then
    covered="$missing_mac_reader $missing_mac_shell_station $missing_mac_station_pion"
    if [ "${MINI1:-}" != off ] && needs_mini; then
      covered="$missing_mac $covered"
    fi
    missing_mac_main=$(apple_except $covered)
  else
    missing_mac_main=""
  fi
fi
# Windows x64 readers only need to wait for natives-build when it rebuilds their static shell.
if [ -n "${missing_win:-}" ] && ! [[ ${missing:-} =~ (^|[[:space:]])shell-station:win32-x64($|[[:space:]]) ]]; then
  missing="${missing:+$missing$'\n'}$missing_win"
  missing_win=""
fi
# A station merge also runs ui-windows. Only there can the bundle wait for the host
# tests without putting those tests on the path of smaller smoke checks. Keep the
# host in "covered" above so Mini1 does not build it again.
mac_bundle_from_host=false
if [ "$GITHUB_EVENT_NAME" = merge_group ] && [ "$GITHUB_REF" != refs/heads/main ] &&
   [ -n "$missing_mac_station_pion" ] && plan_has station && plan_has station_host_macos_build; then
  mac_bundle_from_host=true
  missing_mac_station_pion=""
fi
echo "mac_bundle_from_host=$mac_bundle_from_host" >> "$GITHUB_OUTPUT"
json_esc() { local s=$1; s=${s//\\/\\\\}; s=${s//\"/\\\"}; printf '%s' "$s"; }
checkout_for() {
  local p has_u=0 has_sp=0
  for p in $1; do
    case "${p%%:*}" in
      updater) has_u=1 ;;
      station-pion|pion-reader) has_sp=1 ;;
      *) printf 'full'; return ;;
    esac
  done
  if [ "$has_sp" = 1 ]; then printf 'station-pion'
  elif [ "$has_u" = 1 ]; then printf 'updater'
  else printf 'full'
  fi
}
json_entry() {
  printf '{"target":"%s","slot":"%s","label":"%s","parts":"%s","checkout":"%s"}' "$(json_esc "$1")" "$(json_esc "$2")" "$(json_esc "$3")" "$(json_esc "$4")" "$(checkout_for "$4")"
}
json_reader() {
  printf '{"target":"%s","parts":"%s"}' "$(json_esc "$1")" "$(json_esc "$2")"
}
json_include() {
  local out="" item
  for item in "$@"; do out+="${out:+,}$item"; done
  printf '{"include":[%s]}' "$out"
}
targets=()
for tok in $missing; do
  t=${tok#*:}
  seen=0
  for prev in "${targets[@]+"${targets[@]}"}"; do
    if [ "$prev" = "$t" ]; then seen=1; break; fi
  done
  if [ "$seen" = 0 ]; then targets+=("$t"); fi
done
# Sort targets in byte order (same as LC_ALL=C sort -u).
if (( ${#targets[@]} > 1 )); then
  _old_lc_set=${LC_ALL+1}
  _old_lc=${LC_ALL:-}
  LC_ALL=C
  for ((i = 1; i < ${#targets[@]}; i++)); do
    cur=${targets[$i]}
    j=$((i - 1))
    while (( j >= 0 )) && [[ ${targets[$j]} > $cur ]]; do
      targets[$((j + 1))]=${targets[$j]}
      j=$((j - 1))
    done
    targets[$((j + 1))]=$cur
  done
  if [ -n "$_old_lc_set" ]; then LC_ALL=$_old_lc; else unset LC_ALL; fi
fi
host_matrix_entries=()
android_matrix_entries=()
wasm_matrix_entries=()
host_reader_entries=()
matrix_entries=()
reader_entries=()
host_bm=() wasm_bm=() android_bm=() host_reader_bm=() cross_bm=() cross_reader_bm=()
for target in "${targets[@]+"${targets[@]}"}"; do
  t_entries=() t_bm=()
  t_readers=() tr_bm=()
  has_shell="" has_mesh="" has_rescue=""
  t_parts=() t_readers_parts=() t_other_shell=() t_non_reader=()
  for tok in $missing; do
    [ "${tok#*:}" = "$target" ] || continue
    t_parts+=("$tok")
    case "$tok" in
      "shell-station:$target") has_shell=$tok ;;
      "mesh:$target") has_mesh=$tok ;;
      "rescue:$target") has_rescue=$tok ;;
      "pion-reader:$target"|"station-pion:$target") t_readers_parts+=("$tok") ;;
      *)
        t_other_shell+=("$tok")
        t_non_reader+=("$tok")
        ;;
    esac
  done
  if [ -n "$has_shell" ]; then
    t_entries+=("$(json_entry "$target" shell "$target · shell" "$has_shell")")
    t_bm+=("natives-$target-shell")
    if [ -n "$has_mesh" ]; then
      t_entries+=("$(json_entry "$target" mesh "$target · mesh" "$has_mesh")")
      t_bm+=("natives-$target-mesh")
    fi
    if [ -n "$has_rescue" ]; then
      t_entries+=("$(json_entry "$target" rescue "$target · rescue" "$has_rescue")")
      t_bm+=("natives-$target-rescue")
    fi
    if [ "${#t_readers_parts[@]}" -gt 0 ]; then
      t_readers+=("$(json_reader "$target" "${t_readers_parts[*]}")")
      tr_bm+=("natives-$target-readers")
    fi
    if [ "${#t_other_shell[@]}" -gt 0 ]; then
      t_entries+=("$(json_entry "$target" other "$target · other" "${t_other_shell[*]}")")
      t_bm+=("natives-$target-other")
    fi
  elif [ -n "$has_mesh" ] || [ -n "$has_rescue" ]; then
    if [ "${#t_readers_parts[@]}" -gt 0 ] || [ "${#t_non_reader[@]}" -gt 0 ]; then
      rest_mr=""
      for tok in "${t_parts[@]}"; do
        case "$tok" in "mesh:$target"|"rescue:$target") ;; *) rest_mr+="${rest_mr:+ }$tok" ;; esac
      done
    else
      rest_mr=""
    fi
    if [ -n "$has_mesh" ]; then
      t_entries+=("$(json_entry "$target" mesh "$target · mesh" "$has_mesh")")
      t_bm+=("natives-$target-mesh")
    fi
    if [ -n "$has_rescue" ]; then
      t_entries+=("$(json_entry "$target" rescue "$target · rescue" "$has_rescue")")
      t_bm+=("natives-$target-rescue")
    fi
    if [ -n "$rest_mr" ]; then
      t_entries+=("$(json_entry "$target" default "$target" "$rest_mr")")
      t_bm+=("natives-$target")
    fi
  else
    if [ "$GITHUB_REF" != refs/heads/main ] && [ "$target" = linux-x64 ] && [ "${#t_non_reader[@]}" -eq 0 ]; then
      t_readers+=("$(json_reader "$target" "${t_parts[*]}")")
      tr_bm+=("natives-$target-readers")
    else
      t_entries+=("$(json_entry "$target" default "$target" "${t_parts[*]}")")
      t_bm+=("natives-$target")
    fi
  fi
  case "$target" in
    linux-x64)
      host_matrix_entries+=("${t_entries[@]+"${t_entries[@]}"}")
      host_bm+=("${t_bm[@]+"${t_bm[@]}"}")
      host_reader_entries+=("${t_readers[@]+"${t_readers[@]}"}")
      host_reader_bm+=("${tr_bm[@]+"${tr_bm[@]}"}")
      ;;
    wasm32)
      wasm_matrix_entries+=("${t_entries[@]+"${t_entries[@]}"}")
      wasm_bm+=("${t_bm[@]+"${t_bm[@]}"}")
      ;;
    android-arm64)
      android_matrix_entries+=("${t_entries[@]+"${t_entries[@]}"}")
      android_bm+=("${t_bm[@]+"${t_bm[@]}"}")
      ;;
    *)
      matrix_entries+=("${t_entries[@]+"${t_entries[@]}"}")
      cross_bm+=("${t_bm[@]+"${t_bm[@]}"}")
      reader_entries+=("${t_readers[@]+"${t_readers[@]}"}")
      cross_reader_bm+=("${tr_bm[@]+"${tr_bm[@]}"}")
      ;;
  esac
done
host_matrix=$(json_include "${host_matrix_entries[@]+"${host_matrix_entries[@]}"}")
android_matrix=$(json_include "${android_matrix_entries[@]+"${android_matrix_entries[@]}"}")
wasm_matrix=$(json_include "${wasm_matrix_entries[@]+"${wasm_matrix_entries[@]}"}")
host_readers_matrix=$(json_include "${host_reader_entries[@]+"${host_reader_entries[@]}"}")
matrix=$(json_include "${matrix_entries[@]+"${matrix_entries[@]}"}")
readers_matrix=$(json_include "${reader_entries[@]+"${reader_entries[@]}"}")
echo "linux_host_matrix=$host_matrix" >> "$GITHUB_OUTPUT"
echo "linux_android_matrix=$android_matrix" >> "$GITHUB_OUTPUT"
echo "linux_wasm_matrix=$wasm_matrix" >> "$GITHUB_OUTPUT"
echo "linux_host_readers_matrix=$host_readers_matrix" >> "$GITHUB_OUTPUT"
echo "linux_matrix=$matrix" >> "$GITHUB_OUTPUT"
echo "linux_readers_matrix=$readers_matrix" >> "$GITHUB_OUTPUT"
echo "missing (linux host jobs): $host_matrix"
echo "missing (linux android jobs): $android_matrix"
echo "missing (linux wasm jobs): $wasm_matrix"
echo "missing (linux host readers): $host_readers_matrix"
echo "missing (cross jobs): $matrix"
echo "missing (cross readers): $readers_matrix"
for kind in mac mac_reader mac_shell_station mac_station_pion mac_main win_reader; do
  case "$kind" in
    mac) list=$missing_mac; list_output=missing_mac_list ;;
    mac_reader) list=$missing_mac_reader; list_output=missing_mac_reader_list ;;
    mac_shell_station) list=$missing_mac_shell_station; list_output=missing_mac_shell_station_list ;;
    mac_station_pion) list=$missing_mac_station_pion; list_output=missing_mac_station_pion_list ;;
    mac_main) list=$missing_mac_main; list_output=missing_mac_main_list ;;
    win_reader) list=$missing_win; list_output=missing_win_list ;;
  esac
  list=$(norm_list "$list")
  echo "$list_output=$list" >> "$GITHUB_OUTPUT"
  echo "missing ($kind): ${list:-none}"
  echo "natives_$kind=$([ -n "$list" ] && echo needed || echo ready)" >> "$GITHUB_OUTPUT"
done
if [ "${MINI1:-}" != off ] && { [ "$GITHUB_REF" = refs/heads/main ] || needs_mini; }; then
  natives_mac_runner='["self-hosted","quick"]'
else
  natives_mac_runner='"macos-26"'
fi
echo "natives_mac_runner=$natives_mac_runner" >> "$GITHUB_OUTPUT"
# natives-mac's matrix: on macos-26 each shell-apple target, mesh and rescue on a VM of its own
# (scripts/mac-natives-matrix.sh), and each entry's branch manifest for check-mac and desktop-build.
mac_plan=$(bash scripts/mac-natives-matrix.sh "$natives_mac_runner" $(norm_list "${missing_mac:-}"))
printf '%s\n' "$mac_plan" >> "$GITHUB_OUTPUT"
echo "missing (mac matrix): $mac_plan"
natives_mac_manifests=$(printf '%s\n' "$mac_plan" | sed -n 's/^natives_mac_manifests=//p')
branch_manifests=()
if [ "$GITHUB_REF" != refs/heads/main ]; then
  branch_manifests+=("${host_bm[@]+"${host_bm[@]}"}" "${wasm_bm[@]+"${wasm_bm[@]}"}" "${android_bm[@]+"${android_bm[@]}"}" "${host_reader_bm[@]+"${host_reader_bm[@]}"}" "${cross_bm[@]+"${cross_bm[@]}"}" "${cross_reader_bm[@]+"${cross_reader_bm[@]}"}")
  [ -n "${missing_win:-}" ] && branch_manifests+=(natives-win-reader)
  for m in $natives_mac_manifests; do branch_manifests+=("$m"); done
  [ -n "${missing_mac_reader:-}" ] && branch_manifests+=(natives-mac-reader)
  [ -n "${missing_mac_shell_station:-}" ] && branch_manifests+=(natives-mac-shell-station)
  [ -n "${missing_mac_station_pion:-}" ] && branch_manifests+=(natives-mac-station-pion)
fi
echo "branch_manifests=${branch_manifests[*]:-}" >> "$GITHUB_OUTPUT"
echo "branch manifests: ${branch_manifests[*]:-none}"
if [ "${MINI1:-}" != off ]; then
  echo 'natives_mac_reader_runner=["self-hosted","quick"]' >> "$GITHUB_OUTPUT"
else
  echo 'natives_mac_reader_runner="macos-26"' >> "$GITHUB_OUTPUT"
fi
# <<< natives
)
if [ "$_ig_on" -eq 1 ]; then
  plan_guards_finish "${PLAN_RANGE:-}" || exit 1
fi
