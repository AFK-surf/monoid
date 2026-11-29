#!/bin/bash
# Check the native core's build cache, then type-check every target of this module (and mbui with it). The determinism
# lint (mbui's tools/detlint, with apps/mbui/detlint.json) reports errors before type-checking.
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
node --test "$D/waitfor.test.mjs" "$D/recording-privacy.test.mjs" "$D/rerecord.test.mjs" "$D/toolchain-env.test.mjs" "$D/e2e-local-cleanup.test.mjs" "$D/gen-topic-policy.test.mjs" || exit 1
# A warm native build must use the current checkout's core, including when several release runners share its outputs.
bash "$D/core-cache-test.sh" || exit 1
sh "$D/used-test.sh" || exit 1
# what the desktops hand this machine's station's installer (src/host/station_install.h)
mkdir -p "$A/out"
cc -Wall -I "$A/src/host" -I "$MBUI_DIR/src/host" "$D/station_install_test.c" -o "$A/out/station_install_test" && "$A/out/station_install_test" || exit 1
# what Windows' host and the app's uninstaller run to take it away: bin/stillfail.ps1's (src/host/station_uninstall.h)
cc -Wall -I "$A/src/host" "$D/station_uninstall_test.c" -o "$A/out/station_uninstall_test" && (cd "$A" && out/station_uninstall_test) || exit 1
"$MBUI_DIR/scripts/detlint" "$A" || exit 1
# Enforce zero raw .glass( / Glass::liquid( / Glass::frosted( in apps/mbui non-test sources (delegate to @sf/@glass).
raw_glass=$(grep -rnE '\.glass\(|Glass::liquid\(|Glass::frosted\(' "$A/src" --include='*.mbt' | grep -vE '_(wb)?test\.mbt:' || true)
if [ -n "$raw_glass" ]; then
  echo "apps/mbui: raw .glass(/Glass::liquid(/Glass::frosted( outside @sf/@glass:" >&2
  echo "$raw_glass" >&2
  exit 1
fi
# the web's files the app carries, as they are now (scripts/webassets.py)
python3 "$D/webassets.py" --check || exit 1
# the fonts the app carries, as the Android app's are (scripts/fontassets.py)
python3 "$D/fontassets.py" --check || exit 1
# every catalog key the sources say listed in its package's words.txt (scripts/words.py)
python3 "$D/words.py" --check || exit 1
# the app's topic policy matches client/core-ts/src/topic-policy.ts (scripts/gen-topic-policy.mjs)
node "$D/gen-topic-policy.mjs" --check || exit 1
# each package's strings_{zh,en}.mbt as scripts/strings writes them from the catalog: words change in the catalog,
# never in those files (a word changed only there showed in the app but not on the web or in a station's words)
said=$(mktemp -d)
for p in sfbase sfapp/settings; do mkdir -p "$said/$p" && cp "$A/src/$p"/strings_zh.mbt "$A/src/$p"/strings_zh_tw.mbt "$A/src/$p"/strings_en.mbt "$A/src/$p"/strings_ja.mbt "$A/src/$p"/strings_ko.mbt "$said/$p/"; done
"$D/strings" "$A/../.." || exit 1
for p in sfbase sfapp/settings; do
  for l in zh zh_tw en ja ko; do
    if ! cmp -s "$said/$p/strings_$l.mbt" "$A/src/$p/strings_$l.mbt"; then
      echo "apps/mbui: src/$p/strings_$l.mbt is not what client/i18n/catalog says (change the catalog, then scripts/strings; written again now):" >&2
      diff "$said/$p/strings_$l.mbt" "$A/src/$p/strings_$l.mbt" >&2
      rm -rf "$said"
      exit 1
    fi
  done
done
rm -rf "$said"
cd "$A"
for t in ${TARGETS:-native}; do
  echo "=== $t"
  moon check --target $t --output-json 2>&1 | "$MBUI_DIR/scripts/chk" errs
done
