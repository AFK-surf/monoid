#!/bin/bash
# What workflows/station-sign-parity.yml checks on a Mac: the station's darwin parts as rcodesign signed them
# (.github/sign_rcodesign.py) against the same parts of the released beta (codesign, .github/sign-station.sh), field by
# field, and that each verifies. A Markdown table on stdout; exit 1 on any difference that matters.
#   station-sign-parity.sh NEW_STILLFAIL_DIR SHIPPED_STILLFAIL_DIR
# Expected to differ, so not compared: the CDHash and the CodeDirectory's size and page count (rcodesign hashes 4 KB
# pages, codesign 16 KB), the signature's size and time, and the Helper's sealed resources' hashes (rcodesign signs
# the Mach-O in its Resources, stillfail-duo-hid, which codesign leaves ad hoc).
set -uo pipefail
new=$1 shipped=$2
h="station/still.fail Helper.app"
items=(mesh/target/release/stillfail-station station/stillfail-runner station/mesh.node rescue/stillfail-rescue
  station/stillfail-station-pion station/stillfail-cli "$h/Contents/MacOS/agent-desktop"
  "$h/Contents/MacOS/agent-desktop-macos-helper" "$h")
# (-dvvv's lines that say what a signature is, the CodeDirectory's line without its size and page count)
fields() {
  codesign -dvvv "$1" 2>&1 | grep -E '^(Identifier|Format|CodeDirectory|Hash type|Hash choices|Authority|TeamIdentifier|Info.plist|Runtime|Timestamp|Sealed Resources|Internal requirements count)' |
    sed -E 's/ size=[0-9]+//; s/ hashes=[0-9]+\+/ hashes=+/; s/ files=[0-9]+//'
}
bad=0
echo "| part | -dvvv fields | requirements | entitlements | verify --strict --deep |"
echo "|---|---|---|---|---|"
for f in "${items[@]}"; do
  d=$(diff <(fields "$shipped/$f") <(fields "$new/$f") | grep '^[<>]' | tr '\n' ' ')
  r=equal; [ "$(codesign -d -r- "$new/$f" 2>&1 | grep designated)" = "$(codesign -d -r- "$shipped/$f" 2>&1 | grep designated)" ] || r=DIFFERS
  e=equal; [ "$(codesign -d --entitlements - --xml "$new/$f" 2>/dev/null)" = "$(codesign -d --entitlements - --xml "$shipped/$f" 2>/dev/null)" ] || e=DIFFERS
  v=ok; codesign --verify --strict --deep "$new/$f" 2>/dev/null || v=FAILS
  [ -z "$d" ] && [ $r = equal ] && [ $e = equal ] && [ $v = ok ] || bad=1
  echo "| \`${f##*/}\` | ${d:-equal} | $r | $e | $v |"
done
echo
for f in "${items[@]}"; do
  echo "\`${f##*/}\`: $(codesign -d -r- "$new/$f" 2>&1 | grep designated)"
done
exit $bad
