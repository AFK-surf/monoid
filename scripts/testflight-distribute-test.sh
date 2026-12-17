#!/bin/bash
# Offline: a curl of its own answers as App Store Connect does and says what it was asked. No Apple calls, no secrets.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
mkdir "$W/bin"
cat > "$W/bin/curl" <<'C'
#!/bin/bash
url=${*: -1}
method=GET
for a in "$@"; do case $a in POST|PATCH) method=$a ;; esac; done
echo "$method ${url#https://api.appstoreconnect.apple.com/v1/}" >> "$FAKE/calls"
case $url in
  */apps/*/betaAppLocalizations*)
    if [[ $url = */apps/6818750243/* && $RELEASE_PRODUCT = monoid ]]; then cat "$FAKE/source-localizations"; else cat "$FAKE/localizations"; fi ;;
  */apps/*/betaAppReviewDetail*)
    if [[ $url = */apps/6818750243/* ]]; then cat "$FAKE/source-contact"; else cat "$FAKE/contact"; fi ;;
  */betaAppReviewDetails/*) cat > "$FAKE/contact-write"; echo '{}' ;;
  */betaAppLocalizations|*/betaAppLocalizations/*)
    cat > "$FAKE/description"
    [ -z "${DESCRIPTION_REFUSE:-}" ] || { echo '{"errors":[{"detail":"description refused"}]}'; exit 22; }
    echo '{}' ;;
  */apps/*) echo "{\"data\":{\"type\":\"apps\",\"id\":\"${ANSWER_APP:-$IOS_ASC_APP_ID}\",\"attributes\":{\"bundleId\":\"${ANSWER_BUNDLE:-$IOS_BUNDLE_ID}\"}}}" ;;
  */builds/*/buildBetaDetail*)
    echo "$*" | grep -o -- '--max-time [0-9]*' >> "$FAKE/detail-limit"
    [ -z "${DETAIL_DOWN:-}" ] || exit 22
    if [ -n "${DETAIL:-}" ]; then printf '%s\n' "$DETAIL"; else
      echo '{"data":{"type":"buildBetaDetails","id":"b1","attributes":{"internalBuildState":"PROCESSING","externalBuildState":"PROCESSING","autoNotifyEnabled":true}}}'
    fi ;;
  */builds\?*)
    n=$(cat "$FAKE/polls" 2>/dev/null || echo 0); echo $((n + 1)) > "$FAKE/polls"
    state=$(sed -n "$((n + 1))p" "$FAKE/states")
    case $state in
      '') state=$(tail -1 "$FAKE/states") ;;
    esac
    case $state in
      DOWN) exit 22 ;;
      NONE) echo '{"data":[]}' ;;
      *) echo "{\"data\":[{\"id\":\"b1\",\"attributes\":{\"processingState\":\"$state\"}}]}" ;;
    esac ;;
  *betaGroups\?*Internal*) cat "$FAKE/internal" ;;
  *betaGroups\?*external*) cat "$FAKE/external" ;;
  */betaGroups)
    cat > "$FAKE/created"
    [ -z "${CREATE_REFUSE:-}" ] || { echo '{"errors":[{"detail":"creation refused"}]}'; exit 22; }
    jq --argjson internal "${CREATE_INTERNAL:-false}" '.data.id = "ge-new" | .data.attributes.isInternalGroup = $internal' "$FAKE/created" ;;
  */relationships/builds)
    cat > /dev/null
    if [ -n "${REFUSE_422:-}" ] && [[ $url = */betaGroups/$REFUSE_422/* ]]; then
      if [ -n "${BODY_422:-}" ]; then printf '%s\n' "$BODY_422"; else
        echo '{"errors":[{"id":"x","status":"422","code":"ENTITY_UNPROCESSABLE","title":"The request entity is not processable.","detail":"Cannot add internal group to a build."}]}'
      fi
      echo 'curl: (22) The requested URL returned error: 422' >&2
      exit 22
    fi
    if [ -e "$FAKE/not-ready" ] && { [ -z "${NOT_READY_ONLY:-}" ] || [[ $url = */betaGroups/$NOT_READY_ONLY/* ]]; }; then
      left=$(cat "$FAKE/not-ready")
      if [ "$left" = always ] || [ "$left" -gt 0 ]; then
        [ "$left" = always ] || echo $((left - 1)) > "$FAKE/not-ready"
        echo '{"errors":[{"status":"404","code":"NOT_FOUND","detail":"There is no resource of type '\''builds'\'' with id '\''b1'\''"}]}'
        exit 22
      fi
    fi
    [ ! -e "$FAKE/refuse" ] || { echo '{"errors":[{"detail":"refused"}]}'; exit 22; } ;;
  */betaGroups/*)
    [ -z "${GROUP_AGAIN_DOWN:-}" ] || exit 22
    if [ -n "${GROUP_AGAIN:-}" ]; then printf '%s\n' "$GROUP_AGAIN"; else
      echo '{"data":{"type":"betaGroups","id":"gi","attributes":{"isInternalGroup":true,"hasAccessToAllBuilds":true}}}'
    fi ;;
  *) [ ! -e "$FAKE/refuse" ] || { echo '{"errors":[{"detail":"refused"}]}'; exit 22; }; cat > /dev/null ;;
esac
C
cat > "$W/bin/gh" <<'C'
#!/bin/bash
echo "gh $*" >> "$FAKE/dispatched"
C
cat > "$W/bin/sleep" <<'C'
#!/bin/bash
echo "$*" >> "$FAKE/sleeps"
C
chmod +x "$W/bin/curl" "$W/bin/gh" "$W/bin/sleep"
export PATH=$W/bin:$PATH RUNNER_TEMP=$W GITHUB_STEP_SUMMARY=$W/summary ASC_POLL_SECONDS=0 ASC_POLL_TRIES=6 GITHUB_REPOSITORY=AFK-surf/monoid
export RELEASE_BUILD=5 RELEASE_VERSION=0.1.0 ASC_KEY_ID=ABCDE12345 ASC_ISSUER_ID=issuer
export RELEASE_PRODUCT=stillfail
export ASC_PRIVATE_KEY_B64=$(openssl ecparam -name prime256v1 -genkey -noout | openssl base64 -A)
good_internal='{"data":[{"id":"gi","attributes":{"isInternalGroup":true}}]}'
good_external='{"data":[{"id":"ge","attributes":{"isInternalGroup":false}}]}'
good_localizations='{"data":[{"id":"en","attributes":{"locale":"en-US","description":"Existing description"}}]}'
run() {
  export FAKE=$W/fake
  rm -rf "$FAKE"; mkdir "$FAKE"
  printf '%s\n' $1 > "$FAKE/states"
  echo "${INTERNAL_ANSWER:-$good_internal}" > "$FAKE/internal"
  echo "${EXTERNAL_ANSWER:-$good_external}" > "$FAKE/external"
  echo "${LOCALIZATIONS:-$good_localizations}" > "$FAKE/localizations"
  echo '{"data":[{"attributes":{"feedbackEmail":"feedback@example.com"}}]}' > "$FAKE/source-localizations"
  echo "${CONTACT:-{\"data\":{\"id\":\"review\",\"attributes\":{\"contactFirstName\":\"Keep\"}}}}" > "$FAKE/contact"
  echo "${SOURCE_CONTACT:-{\"data\":{\"attributes\":{\"contactFirstName\":\"Source\",\"contactLastName\":\"Person\",\"contactPhone\":\"+15555550123\",\"contactEmail\":\"review@example.com\",\"demoAccountName\":\"never-copy\"}}}}" > "$FAKE/source-contact"
  [ -z "${REFUSE:-}" ] || touch "$FAKE/refuse"
  [ -z "${NOT_READY:-}" ] || echo "$NOT_READY" > "$FAKE/not-ready"
  touch "$FAKE/calls" "$FAKE/sleeps"
  RELEASE_ROUND=${ROUND:-1} RELEASE_EXTERNAL=${2:-false} bash -c '. "$1/../pion/app/scripts/testflight-product.sh"; export IOS_ASC_APP_ID IOS_BUNDLE_ID; bash "$1/testflight-distribute.sh"' _ "$D" > "$W/out" 2>&1
}
posts() { grep '^POST' "$FAKE/calls" || true; }
expect_posts() { [ "$(posts)" = "$1" ] || { echo "expected posts: $1"$'\n'"got: $(posts)" >&2; cat "$W/out" >&2; exit 1; }; }
refuses() { if run "$@"; then echo "unexpected success: $*" >&2; exit 1; fi; }

# Waits through not visible yet, processing and a failed request; internal alone by default.
run 'NONE PROCESSING DOWN VALID'
expect_posts 'POST betaGroups/gi/relationships/builds'
[ "$(cat "$FAKE/polls")" = 4 ]
# The switch: the external group too, then the review.
run VALID true
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaAppReviewSubmissions'
# Still processing as a round's wait ends: the next round, with what it was given, nothing added.
run PROCESSING true
expect_posts ''
grep -q 'external=true -f round=2' "$FAKE/dispatched"
# Apple refused the build, or never finished, or the requests keep failing: nothing added.
refuses INVALID; expect_posts ''
refuses FAILED; expect_posts ''
ROUND=10 refuses PROCESSING; expect_posts ''
refuses DOWN; expect_posts ''
# A group of the wrong kind or duplicate name is never used; missing internal groups are not created.
INTERNAL_ANSWER=$good_external refuses VALID; expect_posts ''
INTERNAL_ANSWER='{"data":[]}' refuses VALID; expect_posts ''
EXTERNAL_ANSWER=$good_internal refuses VALID true; expect_posts 'POST betaGroups/gi/relationships/builds'
EXTERNAL_ANSWER='{"data":[{"id":"a"},{"id":"b"}]}' refuses VALID true; expect_posts 'POST betaGroups/gi/relationships/builds'
# Apple refusing the addition fails the job immediately without retrying or sleeping.
REFUSE=1 refuses VALID
grep -q refused "$W/out"
expect_posts 'POST betaGroups/gi/relationships/builds'
[ "$(wc -l < "$FAKE/sleeps")" -eq 0 ]
# A VALID build that returns 404 "no resource of type 'builds'" retries with sleep inside the round's budget.
NOT_READY=2 ASC_POLL_SECONDS=30 run VALID true
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups/gi/relationships/builds
POST betaGroups/gi/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaAppReviewSubmissions'
[ ! -e "$FAKE/dispatched" ]
[ "$(cat "$FAKE/sleeps")" = $'30\n30' ]
# Persistent 404 spends the whole round budget before dispatching the next round.
NOT_READY=always ASC_POLL_SECONDS=30 run VALID true
[ "$(posts | wc -l)" -eq 6 ]
[ "$(wc -l < "$FAKE/sleeps")" -eq 5 ]
grep -q 'external=true -f round=2' "$FAKE/dispatched"
# Processing polls and add_to_group 404 retries share one round budget so a job never overruns its limit.
NOT_READY=always ASC_POLL_SECONDS=30 run 'NONE PROCESSING PROCESSING VALID' true
[ "$(cat "$FAKE/polls")" = 4 ]
[ "$(posts | wc -l)" -eq 3 ]
[ "$(wc -l < "$FAKE/sleeps")" -eq 5 ]
grep -q 'external=true -f round=2' "$FAKE/dispatched"
# On round 10, exhausting the round budget fails without dispatching round 11.
ROUND=10 NOT_READY=always refuses VALID true
[ "$(posts | wc -l)" -eq 6 ]
[ "$(wc -l < "$FAKE/sleeps")" -eq 5 ]
[ ! -e "$FAKE/dispatched" ]
grep -q 'after ten rounds' "$W/out"
# An internal group with access to all builds gets the build from App Store Connect: never added by hand.
auto_internal='{"data":[{"id":"gi","attributes":{"isInternalGroup":true,"hasAccessToAllBuilds":true}}]}'
INTERNAL_ANSWER=$auto_internal run VALID
expect_posts ''
grep -q 'has access to all builds, so App Store Connect distributes it automatically; not added by hand' "$W/summary"
! grep -q 'added to "Internal Testers"' "$W/summary"
# External testing and its review are as before.
INTERNAL_ANSWER=$auto_internal run VALID true
expect_posts 'POST betaGroups/ge/relationships/builds
POST betaAppReviewSubmissions'
# Only a strict true is automatic: false, a string or a missing field is added by hand.
for a in false '"true"' null; do
  INTERNAL_ANSWER="{\"data\":[{\"id\":\"gi\",\"attributes\":{\"isInternalGroup\":true,\"hasAccessToAllBuilds\":$a}}]}" run VALID
  expect_posts 'POST betaGroups/gi/relationships/builds'
  grep -q 'added to "Internal Testers"' "$W/summary"
done
# An external group with access to all builds is no internal group: still refused.
INTERNAL_ANSWER='{"data":[{"id":"gi","attributes":{"isInternalGroup":false,"hasAccessToAllBuilds":true}}]}' refuses VALID; expect_posts ''
# Apple's 422 adding to the internal group: success only once the same internal group is read again with access to all builds.
REFUSE_422=gi run VALID true
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaAppReviewSubmissions'
grep -qx 'GET betaGroups/gi' "$FAKE/calls"
grep -q 'refused adding it to "Internal Testers" (422) and the group was confirmed to have access to all builds' "$W/summary"
[ "$(wc -l < "$FAKE/sleeps")" -eq 0 ]
for again in \
  '{"data":{"type":"betaGroups","id":"gi","attributes":{"isInternalGroup":true,"hasAccessToAllBuilds":false}}}' \
  '{"data":{"type":"betaGroups","id":"gi","attributes":{"isInternalGroup":true}}}' \
  '{"data":{"type":"betaGroups","id":"gi","attributes":{"isInternalGroup":true,"hasAccessToAllBuilds":"true"}}}' \
  '{"data":{"type":"betaGroups","id":"other","attributes":{"isInternalGroup":true,"hasAccessToAllBuilds":true}}}' \
  '{"data":{"type":"betaGroups","id":"gi","attributes":{"isInternalGroup":false,"hasAccessToAllBuilds":true}}}'; do
  GROUP_AGAIN=$again REFUSE_422=gi refuses VALID true
  expect_posts 'POST betaGroups/gi/relationships/builds'
  grep -q 'which does not distribute it automatically' "$W/out"
done
GROUP_AGAIN_DOWN=1 REFUSE_422=gi refuses VALID true
expect_posts 'POST betaGroups/gi/relationships/builds'
# Any other 422, or the guide's words split across errors, is a refusal: the group is not read again.
for body in \
  '{"errors":[{"status":"422","code":"ENTITY_UNPROCESSABLE","detail":"Something else."}]}' \
  '{"errors":[{"status":"422","code":"ENTITY_UNPROCESSABLE.ATTRIBUTE.INVALID","detail":"Cannot add internal group to a build."}]}' \
  '{"errors":[{"status":"409","code":"ENTITY_UNPROCESSABLE","detail":"Cannot add internal group to a build."}]}' \
  '{"errors":[{"status":"422","code":"ENTITY_UNPROCESSABLE","detail":"Other."},{"status":"400","code":"X","detail":"Cannot add internal group to a build."}]}' \
  'Cannot add internal group to a build. "status":"422" "code":"ENTITY_UNPROCESSABLE"'; do
  BODY_422=$body REFUSE_422=gi refuses VALID true
  expect_posts 'POST betaGroups/gi/relationships/builds'
  ! grep -qx 'GET betaGroups/gi' "$FAKE/calls"
  [ "$(wc -l < "$FAKE/sleeps")" -eq 0 ]
done
# A 422 from the external group is a refusal as before: no review is submitted.
REFUSE_422=ge refuses VALID true
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups/ge/relationships/builds'
! grep -q 'GET betaGroups/ge$' "$FAKE/calls"
# A 404 asks Apple once for the build's beta states, says which group it was, and is never taken for success.
NOT_READY=always run VALID true
[ "$(grep -c 'buildBetaDetail' "$FAKE/calls")" -eq 1 ]
grep -q 'build b1 buildBetaDetail: internalBuildState=PROCESSING externalBuildState=PROCESSING' "$W/out"
[ "$(cat "$FAKE/detail-limit")" = '--max-time 5' ]
grep -q 'internal group gi: build b1 not yet to be added (404)' "$W/out"
! grep -q autoNotify "$W/out"
! grep -q 'added to' "$W/summary"
grep -q 'not yet to be added to the internal group: round 2 dispatched' "$W/summary"
NOT_READY=2 NOT_READY_ONLY=ge run VALID true
grep -q 'external group ge: build b1 not yet to be added (404)' "$W/out"
! grep -q 'internal group gi: build b1 not yet' "$W/out"
[ "$(grep -c 'buildBetaDetail' "$FAKE/calls")" -eq 1 ]
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaAppReviewSubmissions'
# The diagnosis failing or answering oddly changes nothing but what it says.
DETAIL_DOWN=1 NOT_READY=2 run VALID
grep -q 'build b1 buildBetaDetail: unavailable' "$W/out"
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups/gi/relationships/builds
POST betaGroups/gi/relationships/builds'
DETAIL='{"data":{"attributes":{"internalBuildState":"secret token here"}}}' NOT_READY=1 run VALID
grep -q 'internalBuildState=unavailable externalBuildState=unavailable' "$W/out"
! grep -q 'secret' "$W/out"
DETAIL='not json' NOT_READY=1 run VALID
grep -q 'build b1 buildBetaDetail: unavailable' "$W/out"
# monoid's build lookup and subsequent wait rounds stay on monoid; another app's record refuses before any write.
export RELEASE_PRODUCT=monoid
# Explicit first-time setup fills missing contact fields and feedback email only; the existing name is preserved.
RELEASE_PREPARE_MONOID=true run VALID true
grep -qF 'PATCH betaAppReviewDetails/review' "$FAKE/calls"
jq -e '.data.attributes == {contactLastName:"Person",contactPhone:"+15555550123",contactEmail:"review@example.com"}' "$FAKE/contact-write" >/dev/null
jq -e '.data.attributes == {feedbackEmail:"feedback@example.com"}' "$FAKE/description" >/dev/null
RELEASE_PREPARE_MONOID=true SOURCE_CONTACT='{"data":{"attributes":{}}}' refuses VALID true
expect_posts ''
grep -q 'review contact needs configuring' "$W/out"
# First external release: create a description for the verified app, or fill only descriptions that are missing.
LOCALIZATIONS='{"data":[]}' run VALID true
expect_posts 'POST betaAppLocalizations
POST betaGroups/gi/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaAppReviewSubmissions'
jq -e '.data.attributes.locale == "en-US" and (.data.attributes.description | startswith("monoid ")) and .data.relationships.app.data.id == "6832495462"' "$FAKE/description" >/dev/null
LOCALIZATIONS='{"data":[{"id":"en","attributes":{"locale":"en-US","description":"Existing description"}},{"id":"zh","attributes":{"locale":"zh-Hans"}}]}' run VALID true
grep -qF 'PATCH betaAppLocalizations/zh' "$FAKE/calls"
! grep -qF 'PATCH betaAppLocalizations/en' "$FAKE/calls"
jq -e '.data.id == "zh" and (.data.attributes | keys) == ["description"] and (.data.attributes.description | startswith("monoid "))' "$FAKE/description" >/dev/null
LOCALIZATIONS='{"data":[]}' DESCRIPTION_REFUSE=1 refuses VALID true
expect_posts 'POST betaAppLocalizations'
LOCALIZATIONS='{"data":[]}' run VALID false
expect_posts 'POST betaGroups/gi/relationships/builds'
! grep -q betaAppLocalizations "$FAKE/calls"
# The first external release creates its app's group, then adds the build and submits review.
EXTERNAL_ANSWER='{"data":[]}' run VALID true
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups
POST betaGroups/ge-new/relationships/builds
POST betaAppReviewSubmissions'
jq -e '.data.attributes == {name:"external default",isInternalGroup:false} and .data.relationships.app.data == {type:"apps",id:"6832495462"}' "$FAKE/created" >/dev/null
creation_refuses() {
  EXTERNAL_ANSWER='{"data":[]}' refuses VALID true
  expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups'
}
CREATE_REFUSE=1 creation_refuses
CREATE_INTERNAL=true creation_refuses
run VALID true
grep -qF 'GET builds?filter[app]=6832495462&filter[version]=5' "$FAKE/calls"
expect_posts 'POST betaGroups/gi/relationships/builds
POST betaGroups/ge/relationships/builds
POST betaAppReviewSubmissions'
run PROCESSING true
grep -q 'product=monoid' "$FAKE/dispatched"
ANSWER_BUNDLE=fail.still.iphone refuses VALID; expect_posts ''
ANSWER_APP=6818750243 refuses VALID; expect_posts ''
echo 'testflight-distribute: ok'
