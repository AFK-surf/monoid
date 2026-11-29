#!/usr/bin/env bash
# Make website/stillfail/shots/mobile-{dark,light}{,-1x}.webp: the real apps/mbui list (fixture webdemo), filmed edge to
# edge at an iPhone 18 Pro Max's 440x956 with the safe area told to the app as the iOS host tells it (62 over it, 34
# under it), with the system's status bar and home indicator (phone-chrome.mjs), on Apple's own model of the phone
# (render-phone.py: Blender Cycles, straight on, on transparency).
# Usage: bash website/stillfail/phone.sh
# Environment:
#   MBUI_MEDIA_RUNTIME  Optional prebuilt sffilm executable (skips wasm-film-build.sh; the capture needs a Mac)
#   BLENDER_BIN         Blender 4.2+ (default: blender); a GPU (OptiX/CUDA) is used when present
#   CHROMIUM_BIN        Chromium (default: chromium)
#   MONOID_3D_CACHE     Where the downloaded model and HDRI are kept
set -euo pipefail

export PATH="/opt/homebrew/bin:$PATH:$HOME/.moon/bin"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MBUI="$ROOT/apps/mbui"
HERE="$ROOT/website/stillfail"
OUT="$HERE/shots"
CACHE="${MONOID_3D_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/monoid-3d-assets}"
BLENDER="${BLENDER_BIN:-blender}"

for c in "$BLENDER" "${CHROMIUM_BIN:-chromium}" ffmpeg node curl; do
  command -v "$c" >/dev/null || { echo "phone.sh: $c is required" >&2; exit 1; }
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/stillfail-phone.XXXXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$CACHE"

if [ -n "${MBUI_MEDIA_RUNTIME:-}" ]; then
  RUNTIME="$MBUI_MEDIA_RUNTIME"
else
  bash "$MBUI/scripts/wasm-film-build.sh" "$MBUI/out/wasm-film"
  RUNTIME="$MBUI/out/wasm-film/sffilm"
fi

cat > "$WORK/drive" <<'DR'
timeout 8000
system {"bars":{"top":62,"bottom":34,"left":0,"right":0}}
wait 1200
exit
DR

fetch() { [ -s "$1" ] || curl -fsSL "$2" -o "$1"; }
fetch "$CACHE/iphone-18-pro.usdz" \
  "https://www.apple.com/105/media/us/iphone-18-pro/2026/591df885-5ee2-4173-86e6-401021249f7c/ar/iphone-18-pro-e-sim.usdz"
fetch "$CACHE/studio_small_09_4k.exr" \
  "https://dl.polyhaven.org/file/ph-assets/HDRIs/exr/4k/studio_small_09_4k.exr"

grep -v '^mobile-' "$OUT/sizes.txt" > "$WORK/sizes" 2>/dev/null || true
for theme in dark:1 light:0; do
  name="${theme%%:*}"
  env MBUI_MEDIA_RUNTIME="$RUNTIME" MBUI_FIXTURE="webdemo" MBUI_DARK="${theme##*:}" MBUI_LOCALE="zh-CN" \
    MBUI_FILM_ALLOW_CORNER_FAULTS="1" MBUI_WIN="440x956" MBUI_FILM_SCALE="3" MBUI_FILM_PLATFORM="1" \
    MBUI_FILM_WINDOW_CORNER="62" MBUI_NATIVE_INPUT="finger" \
    bash "$MBUI/scripts/media.sh" picture "$WORK/$name-app.png" "$WORK/drive" >/dev/null
  node "$HERE/phone-chrome.mjs" "$WORK/$name-app.png" "$WORK/$name-screen.png" "$name"
  "$BLENDER" -b -P "$HERE/render-phone.py" -- --models "$CACHE" --screen "$WORK/$name-screen.png" \
    --out "$WORK/$name.png" --size 1290x2640 --samples "${SAMPLES:-512}"
  enc=(-c:v libwebp -pix_fmt yuva420p -quality 90 -compression_level 6)
  ffmpeg -nostdin -v error -y -i "$WORK/$name.png" "${enc[@]}" "$OUT/mobile-$name.webp"
  ffmpeg -nostdin -v error -y -i "$WORK/$name.png" -vf "scale=645:1320:flags=lanczos" "${enc[@]}" "$OUT/mobile-$name-1x.webp"
  printf "%-22s %-12s 2x=%7dB  1x=%7dB  fixture=webdemo\n" "mobile-$name" "1290x2640" \
    "$(wc -c < "$OUT/mobile-$name.webp")" "$(wc -c < "$OUT/mobile-$name-1x.webp")" >> "$WORK/sizes"
done
cp "$WORK/sizes" "$OUT/sizes.txt"
echo "✓ done"
