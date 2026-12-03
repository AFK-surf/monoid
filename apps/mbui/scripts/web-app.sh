#!/bin/bash
# still.fail's app in a browser, on the web's own core (web/mbui.html, web/src/mbui/core.ts): the app built and bundled
# for the browser (mbui's scripts/web.sh bundle, APP=stillfail) and the files it carries put where the web's build
# serves them, web/public/mbui (ignored); `pnpm run build:cloud` then makes it every page of the web app's
# (web/vite.config.ts), `pnpm dev:web` serves it at /mbui.html.
# STILLFAIL_UI=pion puts the pure-Pion app there instead (pion/app/scripts/build-stillfail.sh web: host.js and app.js,
# which web/src/mbui/core.ts loads as it loads mbui's, the wasm and the modules they import), beside the same carried
# files; mbui (the default) mbui's bundle. MBUI_WEB_OUT: another directory than web/public/mbui.
#   scripts/web-app.sh
set -e
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
out=${MBUI_WEB_OUT:-$SF_SRC/web/public/mbui}
case ${STILLFAIL_UI:-mbui} in
  mbui | pion) ;;
  *) echo "web-app.sh: STILLFAIL_UI is mbui or pion, not $STILLFAIL_UI" >&2; exit 1 ;;
esac
rm -rf "$out/assets"
mkdir -p "$out"
bash "$D/assets" "$MBUI_APP_MOD" "$out/assets" > /dev/null
if [ "${STILLFAIL_UI:-mbui}" = pion ]; then
  # (what the other UI's build left there goes: a page loads only one app.js beside one host.js)
  find "$out" -mindepth 1 -maxdepth 1 ! -name assets -exec rm -rf {} +
  sh "$SF_SRC/pion/app/scripts/build-stillfail.sh" web "$out"
  # (its index.html is the bundle's own page without still.fail's core: served at /mbui/ it would be an app that signs
  # no one in, where the single-page fallback gives the app's page)
  rm -f "$out/index.html"
  # Cloudflare's static assets take no file over 25 MiB: a deploy with one fails at upload, after the build
  big=$(find "$out" -type f -size +25600k)
  [ -z "$big" ] || { echo "web-app.sh: over Cloudflare's 25 MiB a file: $big" >&2; exit 1; }
  exit 0
fi
APP=stillfail exec bash "$MBUI_DIR/scripts/web.sh" bundle "$out"
