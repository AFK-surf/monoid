#!/bin/bash
# pion/app/scripts/beta.sh's deltas-deadline: the seconds `publish` gives a release's deltas, STILLFAIL_DELTAS_SECONDS
# (60) and never past 35 s before the job's end (JOB_END), none at all (0 or less) when that leaves none, so the package
# and its feed go out within the job (.github/AGENTS.md: deltas never hold back a release). The cases of main
# 44efbac9's preview, 43981921907 (2026-11-17), each before its fix: linux x64 put with 60 s of the job left, all 60
# given to its deltas, cancelled 11 ms after its feed; the Windows app's with 24 s left, 25 given, its installer never put.
# And of main bd0f01ab's, 43990130513: the Windows app's deltas ended 25 s before the job's end, its put, upload and
# post steps took 19 s of them, and the job, all done, was cancelled at its end (its JOB_END 8 s late besides).
set -u
d=$(cd "$(dirname "$0")/.." && pwd)
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
fails=0
# expect WANT NOW [VAR=VALUE...]: deltas-deadline at NOW, with those set (and nothing else of the job's)
expect() {
  local want=$1 at=$2 got
  shift 2
  got=$(env -u JOB_END -u STILLFAIL_DELTAS_SECONDS STILLFAIL_CACHE="$t" "$@" bash "$d/pion/app/scripts/beta.sh" deltas-deadline "$at")
  if [ "$got" != "$want" ]; then
    echo "beta-deadline-test: at $at with ${*:-nothing set}: $got s, not $want" >&2
    fails=$((fails + 1))
  fi
}
# no job's end: STILLFAIL_DELTAS_SECONDS, 60 when unset
expect 60 1000
expect 25 1000 STILLFAIL_DELTAS_SECONDS=25
# room enough (200 s left: 165 after the put's 35)
expect 60 1000 JOB_END=1200
expect 25 1000 JOB_END=1200 STILLFAIL_DELTAS_SECONDS=25
# just enough, and one short
expect 60 1000 JOB_END=1095
expect 59 1000 JOB_END=1094
# linux x64 of 43981921907: 60 s left, 25 to the deltas (was 60)
expect 25 1000 JOB_END=1060
# the Windows app's: 24 s left, none (was 25)
expect -11 1000 JOB_END=1024 STILLFAIL_DELTAS_SECONDS=25
# 36 s left: 1 (was 11)
expect 1 1000 JOB_END=1036
# exactly 35 s left: none
expect 0 1000 JOB_END=1035

# beta.sh changed ios [BEFORE_SHA]: excludes wbtest, CI planners, and docs; keeps app sources, build scripts, and preview workflow.
# Strip parent git hook env vars (GIT_DIR, GIT_INDEX_FILE, etc.) so temp repo operations never touch the caller's checkout.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR GIT_PREFIX
repo="$t/repo"
mkdir -p "$repo/pion/app/scripts" "$repo/pion/app/packages/sfapp/src" "$repo/pion/updater/packages/u/src" "$repo/pion/app/android" "$repo/pion/app/ios" "$repo/.github/workflows"
cp "$d/pion/app/scripts/beta.sh" "$repo/pion/app/scripts/beta.sh"
git -C "$repo" init -q
git -C "$repo" config user.email test@example.com
git -C "$repo" config user.name test
git -C "$repo" config commit.gpgsign false
printf 'base\n' > "$repo/pion/app/packages/sfapp/src/app.pion"
printf 'base\n' > "$repo/pion/app/packages/sfapp/src/app_wbtest.pion"
printf 'base\n' > "$repo/pion/app/scripts/ci_plan_pion_ui.py"
printf 'base\n' > "$repo/pion/app/scripts/ios.sh"
printf 'base\n' > "$repo/pion/app/scripts/win.sh"
printf 'base\n' > "$repo/pion/updater/packages/u/src/updater.pion"
printf 'base\n' > "$repo/pion/app/android/apk.json"
printf 'base\n' > "$repo/pion/app/ios/Info.plist"
printf 'base\n' > "$repo/.github/workflows/preview.yml"
git -C "$repo" add -A
git -C "$repo" commit -qm base

expect_ios_changed() {
  local want=$1 label=$2 before=$3 got
  got=$(STILLFAIL_CACHE="$t" bash "$repo/pion/app/scripts/beta.sh" changed ios "$before")
  if [ "$got" != "$want" ]; then
    echo "beta-deadline-test: changed ios ($label): $got, not $want" >&2
    fails=$((fails + 1))
  fi
}

# Non-build changes (wbtest, CI planner script) -> no.
base_sha=$(git -C "$repo" rev-parse HEAD)
printf 'v2\n' > "$repo/pion/app/packages/sfapp/src/app_wbtest.pion"
printf 'v2\n' > "$repo/pion/app/scripts/ci_plan_pion_ui.py"
git -C "$repo" commit -qam nonbuild
expect_ios_changed no "wbtest+ci_plan" "$base_sha"

# Missing, zero, or unknown BEFORE_SHA -> fail-open yes.
expect_ios_changed yes "empty before" ""
expect_ios_changed yes "zero before" "0000000000000000000000000000000000000000"
expect_ios_changed yes "unknown before" "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"

# Real app source change -> yes.
prev_sha=$(git -C "$repo" rev-parse HEAD)
printf 'v2\n' > "$repo/pion/app/packages/sfapp/src/app.pion"
git -C "$repo" commit -qam app
expect_ios_changed yes "app source" "$prev_sha"

# Whitelisted build script change -> yes.
prev_sha=$(git -C "$repo" rev-parse HEAD)
printf 'v2\n' > "$repo/pion/app/scripts/ios.sh"
git -C "$repo" commit -qam build-script
expect_ios_changed yes "build script" "$prev_sha"

# preview.yml change -> yes.
prev_sha=$(git -C "$repo" rev-parse HEAD)
printf 'v2\n' > "$repo/.github/workflows/preview.yml"
git -C "$repo" commit -qam preview-yml
expect_ios_changed yes "preview.yml" "$prev_sha"

# Other-platform-only changes (updater, android, win.sh) -> no.
prev_sha=$(git -C "$repo" rev-parse HEAD)
printf 'v2\n' > "$repo/pion/updater/packages/u/src/updater.pion"
printf 'v2\n' > "$repo/pion/app/android/apk.json"
printf 'v2\n' > "$repo/pion/app/scripts/win.sh"
git -C "$repo" commit -qam non-ios-platforms
expect_ios_changed no "updater+android+win.sh" "$prev_sha"

# iOS-specific file change -> yes.
prev_sha=$(git -C "$repo" rev-parse HEAD)
printf 'v2\n' > "$repo/pion/app/ios/Info.plist"
git -C "$repo" commit -qam ios-info-plist
expect_ios_changed yes "ios/Info.plist" "$prev_sha"

[ "$fails" = 0 ] || exit 1
echo "beta-deadline-test: 19 cases"
