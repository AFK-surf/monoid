#!/usr/bin/env bash
# Capture real apps/mbui offscreen WebP screenshots for the v3 classic still.fail / youdid.wtf site.
# Usage:
#   bash website/stillfail/shots.sh
# Environment:
#   MBUI_MEDIA_RUNTIME  Optional path to a prebuilt sffilm executable (skips wasm-film-build.sh).
set -euo pipefail

export PATH="/opt/homebrew/bin:$PATH:$HOME/.moon/bin"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MBUI="$ROOT/apps/mbui"
OUT="$ROOT/website/stillfail/shots"

command -v cwebp >/dev/null || { echo "shots.sh: cwebp is required" >&2; exit 1; }
command -v sips >/dev/null || { echo "shots.sh: sips is required" >&2; exit 1; }
command -v ffmpeg >/dev/null || { echo "shots.sh: ffmpeg is required" >&2; exit 1; }
command -v swift >/dev/null || { echo "shots.sh: swift is required" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/stillfail-shots.XXXXXXXX")"
trap 'rm -rf "$WORK"' EXIT

DRIVE="$WORK/drive"
cat > "$DRIVE" <<'EOF'
timeout 8000
wait 1200
exit
EOF

# Scroll chat-md up slightly so the first message header sits cleanly below the
# floating Liquid Glass top bar without pulling the preceding message behind it,
# then wait past scrollbar_hold_ms (900ms) + scrollbar_fade_ms (200ms) so the
# scrollbar has fully faded out.
DRIVE_CHAT="$WORK/drive-chat"
cat > "$DRIVE_CHAT" <<'EOF'
timeout 10000
wait 800
wheelat -12 对比了三种做法
wait 1500
exit
EOF

if [ -n "${MBUI_MEDIA_RUNTIME:-}" ]; then
  RUNTIME="$MBUI_MEDIA_RUNTIME"
else
  bash "$MBUI/scripts/wasm-film-build.sh" "$MBUI/out/wasm-film"
  RUNTIME="$MBUI/out/wasm-film/sffilm"
fi

mkdir -p "$OUT"
rm -f "$OUT"/*.webp "$OUT/sizes.txt"

encode_pair() {
  local name=$1 src_png=$2 half_w=$3 fixture=$4
  local png1x="$WORK/${name}-1x.png"
  cwebp -quiet -q 88 -m 6 "$src_png" -o "$OUT/${name}.webp"
  sips --resampleWidth "$half_w" "$src_png" --out "$png1x" >/dev/null
  cwebp -quiet -q 86 -m 6 "$png1x" -o "$OUT/${name}-1x.webp"

  local dims bytes2x bytes1x
  dims="$(sips -g pixelWidth -g pixelHeight "$src_png" | awk '/pixelWidth/{w=$2} /pixelHeight/{h=$2} END{printf "%sx%s", w, h}')"
  bytes2x="$(stat -f%z "$OUT/${name}.webp")"
  bytes1x="$(stat -f%z "$OUT/${name}-1x.webp")"
  printf "%-22s %-12s 2x=%7dB  1x=%7dB  fixture=%s\n" "$name" "$dims" "$bytes2x" "$bytes1x" "$fixture" | tee -a "$OUT/sizes.txt"
}

capture() {
  local name=$1 fixture=$2 dark=$3 win=$4 scale=$5 platform=$6 input=$7 half_w=$8
  local drive=${9:-$DRIVE}
  local png="$WORK/${name}.png"
  echo "→ capturing $name (fixture=$fixture dark=$dark win=$win @${scale}x)"
  env MBUI_MEDIA_RUNTIME="$RUNTIME" \
    MBUI_FIXTURE="$fixture" \
    MBUI_DARK="$dark" \
    MBUI_LOCALE="zh-CN" \
    MBUI_FILM_ALLOW_CORNER_FAULTS="1" \
    MBUI_WIN="$win" \
    MBUI_FILM_SCALE="$scale" \
    MBUI_FILM_PLATFORM="$platform" \
    MBUI_NATIVE_INPUT="$input" \
    bash "$MBUI/scripts/media.sh" picture "$png" "$drive" >/dev/null
  encode_pair "$name" "$png" "$half_w" "$fixture"
}

capture_right_crop() {
  local name=$1 fixture=$2 dark=$3 win=$4 crop_expr=$5 half_w=$6
  local raw_png="$WORK/${name}-raw.png"
  local crop_png="$WORK/${name}.png"
  echo "→ capturing $name (fixture=$fixture dark=$dark win=$win @2x crop=$crop_expr)"
  env MBUI_MEDIA_RUNTIME="$RUNTIME" \
    MBUI_FIXTURE="$fixture" \
    MBUI_DARK="$dark" \
    MBUI_LOCALE="zh-CN" \
    MBUI_FILM_ALLOW_CORNER_FAULTS="1" \
    MBUI_WIN="$win" \
    MBUI_FILM_SCALE="2" \
    MBUI_FILM_PLATFORM="0" \
    MBUI_NATIVE_INPUT="mouse" \
    bash "$MBUI/scripts/media.sh" picture "$raw_png" "$DRIVE" >/dev/null
  ffmpeg -v error -y -i "$raw_png" -vf "crop=${crop_expr}" -frames:v 1 "$crop_png"
  encode_pair "$name" "$crop_png" "$half_w" "${fixture}:crop"
}

# 1. Hero Tab 1: chat-md (1120x700 @2x = 2240x1400, 1x = 1120w)
capture "chat-dark"     "chat-md"              1 "1120x700" 2 0 "mouse" 1120 "$DRIVE_CHAT"
capture "chat-light"    "chat-md"              0 "1120x700" 2 0 "mouse" 1120 "$DRIVE_CHAT"

# 2. Hero Tab 2: chat-view-side-mbui (1120x700 @2x = 2240x1400, 1x = 1120w)
capture "viz-dark"      "chat-view-side-mbui"  1 "1120x700" 2 0 "mouse" 1120
capture "viz-light"     "chat-view-side-mbui"  0 "1120x700" 2 0 "mouse" 1120

# 3. Hero Tab 3: settings-station (1120x700 @2x = 2240x1400, 1x = 1120w)
capture "station-dark"  "settings-station"     1 "1120x700" 2 0 "mouse" 1120
capture "station-light" "settings-station"     0 "1120x700" 2 0 "mouse" 1120

# 4. Bento Card 1: 1:1 right-pane terminal crop (1160x620 @2x = 2320x1240 -> crop 714x1240 from x=1606, y=0 = 357x620 logical)
capture_right_crop "crop-terminal-dark"  "chat-terminal-side" 1 "1160x620" "714:1240:1606:0" 357
capture_right_crop "crop-terminal-light" "chat-terminal-side" 0 "1160x620" "714:1240:1606:0" 357

# 5. Bento Card 2: 1:1 right-pane station telemetry crop (1160x620 @2x = 2320x1240 -> crop 714x1240 from x=1606, y=0 = 357x620 logical)
capture_right_crop "crop-station-dark"   "chat-station-side"  1 "1160x620" "714:1240:1606:0" 357
capture_right_crop "crop-station-light"  "chat-station-side"  0 "1160x620" "714:1240:1606:0" 357

# Prepend a 54pt (@3x = 162px) iOS status bar + Dynamic Island safe area above a
# 390x666 (@3x = 1170x1998) phone capture so the total stays 390x720 (@3x = 1170x2160)
# and the floating Liquid Glass top pills sit cleanly below the phone bezel's rounded corners.
add_ios_status_bar() {
  local src_png=$1 dst_png=$2 dark=$3
  swift - "$src_png" "$dst_png" "$dark" <<'SWIFT'
import AppKit
import CoreGraphics
import Foundation

let args = CommandLine.arguments
let srcPath = args[1], dstPath = args[2], isDark = args[3] == "1"

guard let srcImg = NSImage(contentsOfFile: srcPath),
      let srcCG = srcImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  fputs("shots.sh: failed to load \(srcPath)\n", stderr)
  exit(1)
}

let w = srcCG.width
let appH = srcCG.height
let s: CGFloat = CGFloat(w) / 390.0
let barH = Int(round(54.0 * s))
let totalH = appH + barH

// Sample top-left pixel from the captured app so the status bar shares the exact canvas ground.
var px: [UInt8] = [0, 0, 0, 255]
let sampleCtx = CGContext(
  data: &px, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
  space: CGColorSpaceCreateDeviceRGB(),
  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
)!
sampleCtx.draw(srcCG, in: CGRect(x: 0, y: -(appH - 1), width: w, height: appH))
let bgColor = CGColor(
  colorSpace: CGColorSpaceCreateDeviceRGB(),
  components: [CGFloat(px[0]) / 255.0, CGFloat(px[1]) / 255.0, CGFloat(px[2]) / 255.0, 1.0]
)!
let fgColor = isDark
  ? NSColor(calibratedRed: 0.96, green: 0.96, blue: 0.97, alpha: 0.94)
  : NSColor(calibratedRed: 0.11, green: 0.11, blue: 0.12, alpha: 0.92)
let fgCG = fgColor.cgColor

let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: totalH,
  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
  colorSpaceName: .calibratedRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
rep.size = NSSize(width: w, height: totalH)

NSGraphicsContext.saveGraphicsState()
let nsCtx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = nsCtx
let ctx = nsCtx.cgContext

// Fill background and draw app below the 54pt status bar (CGContext origin is bottom-left).
ctx.setFillColor(bgColor)
ctx.fill(CGRect(x: 0, y: 0, width: w, height: totalH))
ctx.draw(srcCG, in: CGRect(x: 0, y: 0, width: w, height: appH))

// Switch to top-left flipped coordinates (in logical points) for crisp status bar drawing.
ctx.saveGState()
ctx.translateBy(x: 0, y: CGFloat(totalH))
ctx.scaleBy(x: s, y: -s)

// Dynamic Island pill centered at top (122x35pt, y=11pt).
let islandW: CGFloat = 122.0, islandH: CGFloat = 35.0
let islandRect = CGRect(x: (390.0 - islandW) / 2.0, y: 11.0, width: islandW, height: islandH)
let islandPath = CGPath(roundedRect: islandRect, cornerWidth: islandH / 2.0, cornerHeight: islandH / 2.0, transform: nil)
ctx.setFillColor(CGColor(colorSpace: CGColorSpaceCreateDeviceRGB(), components: [0.03, 0.03, 0.04, 1.0])!)
ctx.addPath(islandPath)
ctx.fillPath()
// Subtle hairline ring in dark mode so the island reads cleanly against #191a1d.
if isDark {
  ctx.setStrokeColor(CGColor(colorSpace: CGColorSpaceCreateDeviceRGB(), components: [1.0, 1.0, 1.0, 0.08])!)
  ctx.setLineWidth(0.75)
  ctx.addPath(islandPath)
  ctx.strokePath()
}

// Left time: "9:41" centered vertically with Dynamic Island (cy = 28.5pt).
let timeStr = NSAttributedString(string: "9:41", attributes: [
  .font: NSFont.systemFont(ofSize: 15.5, weight: .semibold),
  .foregroundColor: fgColor,
])
let timeSize = timeStr.size()
let leftEarCenter: CGFloat = (390.0 - islandW) / 4.0
ctx.saveGState()
ctx.translateBy(x: leftEarCenter - timeSize.width / 2.0 + 3.0, y: 28.5 + timeSize.height / 2.0 - 1.0)
ctx.scaleBy(x: 1, y: -1)
timeStr.draw(at: .zero)
ctx.restoreGState()

// Right status icons (signal bars + Wi-Fi + battery) centered in right ear.
let rightEarStart: CGFloat = (390.0 + islandW) / 2.0
let rightEarW: CGFloat = (390.0 - islandW) / 2.0
let iconsW: CGFloat = 68.0
let ix: CGFloat = rightEarStart + (rightEarW - iconsW) / 2.0 - 2.0
let cy: CGFloat = 28.5

// 4 cellular bars
ctx.setFillColor(fgCG)
let barHeights: [CGFloat] = [4.5, 6.5, 8.8, 11.2]
for (idx, bh) in barHeights.enumerated() {
  let bx = ix + CGFloat(idx) * 4.4
  let r = CGRect(x: bx, y: cy + 5.6 - bh, width: 3.0, height: bh)
  ctx.addPath(CGPath(roundedRect: r, cornerWidth: 1.0, cornerHeight: 1.0, transform: nil))
  ctx.fillPath()
}

// Wi-Fi arcs
let wx = ix + 27.5
let wy = cy + 4.4
ctx.setStrokeColor(fgCG)
ctx.setLineCap(.round)
for (rad, lw) in [(3.6, 1.5), (6.4, 1.5), (9.2, 1.5)] as [(CGFloat, CGFloat)] {
  ctx.setLineWidth(lw)
  ctx.addArc(center: CGPoint(x: wx, y: wy), radius: rad, startAngle: -.pi * 0.76, endAngle: -.pi * 0.24, clockwise: false)
  ctx.strokePath()
}
ctx.setFillColor(fgCG)
ctx.fillEllipse(in: CGRect(x: wx - 1.2, y: wy - 1.2, width: 2.4, height: 2.4))

// Battery outline + fill + cap
let batX = ix + 41.0
let batY = cy - 6.0
let batW: CGFloat = 23.0, batH: CGFloat = 12.0
ctx.setStrokeColor(fgColor.withAlphaComponent(0.45).cgColor)
ctx.setLineWidth(1.2)
ctx.addPath(CGPath(roundedRect: CGRect(x: batX, y: batY, width: batW, height: batH), cornerWidth: 3.4, cornerHeight: 3.4, transform: nil))
ctx.strokePath()
ctx.setFillColor(fgCG)
ctx.addPath(CGPath(roundedRect: CGRect(x: batX + 2.0, y: batY + 2.0, width: batW - 5.2, height: batH - 4.0), cornerWidth: 1.6, cornerHeight: 1.6, transform: nil))
ctx.fillPath()
ctx.setFillColor(fgColor.withAlphaComponent(0.45).cgColor)
ctx.addPath(CGPath(roundedRect: CGRect(x: batX + batW + 1.4, y: cy - 2.1, width: 1.6, height: 4.2), cornerWidth: 0.8, cornerHeight: 0.8, transform: nil))
ctx.fillPath()

ctx.restoreGState()
NSGraphicsContext.restoreGraphicsState()

guard let pngData = rep.representation(using: .png, properties: [:]) else {
  fputs("shots.sh: failed to encode png\n", stderr)
  exit(1)
}
try pngData.write(to: URL(fileURLWithPath: dstPath))
SWIFT
}

capture_mobile() {
  local name=$1 fixture=$2 dark=$3
  local raw_png="$WORK/${name}-raw.png"
  local full_png="$WORK/${name}.png"
  echo "→ capturing $name (fixture=$fixture dark=$dark win=390x666 + 54pt iOS status bar @3x)"
  env MBUI_MEDIA_RUNTIME="$RUNTIME" \
    MBUI_FIXTURE="$fixture" \
    MBUI_DARK="$dark" \
    MBUI_LOCALE="zh-CN" \
    MBUI_FILM_ALLOW_CORNER_FAULTS="1" \
    MBUI_WIN="390x666" \
    MBUI_FILM_SCALE="3" \
    MBUI_FILM_PLATFORM="1" \
    MBUI_NATIVE_INPUT="finger" \
    bash "$MBUI/scripts/media.sh" picture "$raw_png" "$DRIVE" >/dev/null
  add_ios_status_bar "$raw_png" "$full_png" "$dark"
  encode_pair "$name" "$full_png" 390 "$fixture"
}

# 6. Mobile phone shots: webdemo (390x666 + 54pt iOS status bar = 390x720 @3x = 1170x2160, 1x = 390w)
capture_mobile "mobile-dark"  "webdemo" 1
capture_mobile "mobile-light" "webdemo" 0

echo "✓ done: $OUT/sizes.txt"
