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

# Composite a 402x815 @3x (1206x2445) real apps/mbui capture with a 59pt iPhone 18 Pro
# status bar + Dynamic Island + home indicator into Apple's official iPhone 18 Pro
# hardware shell (phone11.devicechrome + continuous-curvature squircle display mask),
# outputting a transparent-background 912x1820 (2x of 456x910) PNG ready for WebP.
frame_real_iphone() {
  local src_png=$1 dst_png=$2 dark=$3
  swift - "$src_png" "$dst_png" "$dark" <<'SWIFT'
import AppKit
import CoreGraphics
import Foundation

let args = CommandLine.arguments
let srcPath = args[1], dstPath = args[2], isDark = args[3] == "1"

let chromeDir = "/Library/Developer/DeviceKit/Chrome/phone11.devicechrome/Contents/Resources"
let devDir = "/Library/Developer/CoreSimulator/Profiles/DeviceTypes/iPhone 18 Pro.simdevicetype/Contents/Resources"

guard let srcImg = NSImage(contentsOfFile: srcPath),
      let srcCG = srcImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  fputs("shots.sh: failed to load \(srcPath)\n", stderr)
  exit(1)
}

func loadPDF(_ path: String) -> CGPDFPage {
  guard let doc = CGPDFDocument(URL(fileURLWithPath: path) as CFURL),
        let page = doc.page(at: 1) else {
    fputs("shots.sh: missing Xcode iPhone hardware chrome PDF: \(path)\n", stderr)
    exit(1)
  }
  return page
}

func drawPDF(_ ctx: CGContext, _ page: CGPDFPage, in rect: CGRect) {
  let box = page.getBoxRect(.mediaBox)
  ctx.saveGState()
  ctx.clip(to: rect)
  ctx.translateBy(x: rect.minX, y: rect.minY)
  ctx.scaleBy(x: rect.width / box.width, y: rect.height / box.height)
  ctx.drawPDFPage(page)
  ctx.restoreGState()
}

// Logical geometry (exact Apple iPhone 18 Pro + phone11.devicechrome):
// Screen: 402 x 874 pt (@3x = 1206 x 2622), top safe area = 59 pt, bezel = 18 pt all sides
// -> phone body 438 x 910 pt; side button margin = 6 pt left/right -> canvas 450 x 910 pt.
let screenW: CGFloat = 402.0
let screenH: CGFloat = 874.0
let safeTop: CGFloat = 59.0
let bezel: CGFloat = 18.0
let padX: CGFloat = 6.0
let bodyW: CGFloat = screenW + 2.0 * bezel           // 438
let bodyH: CGFloat = screenH + 2.0 * bezel           // 910
let totalW: CGFloat = bodyW + 2.0 * padX             // 450
let totalH: CGFloat = bodyH                          // 910
let s: CGFloat = 2.0 // output 900 x 1820 (@2x, crisp up to 3x Retina at 300px wide)
let pxW = Int(round(totalW * s))
let pxH = Int(round(totalH * s))

// Sample top-left pixel of the real app capture so status bar shares exact canvas ground.
let appW = srcCG.width, appH = srcCG.height
var px: [UInt8] = [0, 0, 0, 255]
let sampleCtx = CGContext(
  data: &px, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
  space: CGColorSpaceCreateDeviceRGB(),
  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
)!
sampleCtx.draw(srcCG, in: CGRect(x: 0, y: -(appH - 1), width: appW, height: appH))
let bgCG = CGColor(
  colorSpace: CGColorSpaceCreateDeviceRGB(),
  components: [CGFloat(px[0]) / 255.0, CGFloat(px[1]) / 255.0, CGFloat(px[2]) / 255.0, 1.0]
)!
let fgNS = isDark
  ? NSColor(calibratedRed: 0.96, green: 0.96, blue: 0.97, alpha: 0.94)
  : NSColor(calibratedRed: 0.11, green: 0.11, blue: 0.12, alpha: 0.92)
let fgCG = fgNS.cgColor

// 1. Render the 402x874 screen (@2x = 804x1748) with 59pt iOS status bar + Dynamic Island + home indicator.
let scrPxW = Int(round(screenW * s)), scrPxH = Int(round(screenH * s))
let scrRep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: scrPxW, pixelsHigh: scrPxH,
  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
  colorSpaceName: .calibratedRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
scrRep.size = NSSize(width: scrPxW, height: scrPxH)
NSGraphicsContext.saveGraphicsState()
let scrNS = NSGraphicsContext(bitmapImageRep: scrRep)!
NSGraphicsContext.current = scrNS
let sctx = scrNS.cgContext
sctx.interpolationQuality = .high
sctx.setFillColor(bgCG)
sctx.fill(CGRect(x: 0, y: 0, width: scrPxW, height: scrPxH))
// Draw the 402x815 app screen aligned to bottom (y=0 in CG bottom-left coords).
sctx.draw(srcCG, in: CGRect(x: 0, y: 0, width: CGFloat(scrPxW), height: (screenH - safeTop) * s))

// Draw top-left flipped iOS status bar + Dynamic Island + bottom home indicator.
sctx.saveGState()
sctx.translateBy(x: 0, y: CGFloat(scrPxH))
sctx.scaleBy(x: s, y: -s)

let islandW: CGFloat = 126.0, islandH: CGFloat = 37.0
let islandRect = CGRect(x: (screenW - islandW) / 2.0, y: 11.0, width: islandW, height: islandH)
let islandPath = CGPath(roundedRect: islandRect, cornerWidth: islandH / 2.0, cornerHeight: islandH / 2.0, transform: nil)
sctx.setFillColor(CGColor(colorSpace: CGColorSpaceCreateDeviceRGB(), components: [0.02, 0.02, 0.025, 1.0])!)
sctx.addPath(islandPath)
sctx.fillPath()
if isDark {
  sctx.setStrokeColor(CGColor(colorSpace: CGColorSpaceCreateDeviceRGB(), components: [1.0, 1.0, 1.0, 0.08])!)
  sctx.setLineWidth(0.75)
  sctx.addPath(islandPath)
  sctx.strokePath()
}

// "9:41" centered in left ear
let timeStr = NSAttributedString(string: "9:41", attributes: [
  .font: NSFont.systemFont(ofSize: 16.0, weight: .semibold),
  .foregroundColor: fgNS,
])
let timeSize = timeStr.size()
let leftEarCenter: CGFloat = (screenW - islandW) / 4.0
sctx.saveGState()
sctx.translateBy(x: leftEarCenter - timeSize.width / 2.0 + 4.0, y: 29.5 + timeSize.height / 2.0 - 1.0)
sctx.scaleBy(x: 1, y: -1)
timeStr.draw(at: .zero)
sctx.restoreGState()

// Right ear: cellular bars + Wi-Fi + battery
let rightEarStart: CGFloat = (screenW + islandW) / 2.0
let rightEarW: CGFloat = (screenW - islandW) / 2.0
let iconsW: CGFloat = 70.0
let ix: CGFloat = rightEarStart + (rightEarW - iconsW) / 2.0 - 3.0
let cy: CGFloat = 29.5

sctx.setFillColor(fgCG)
for (idx, bh) in ([4.5, 6.8, 9.2, 11.6] as [CGFloat]).enumerated() {
  let bx = ix + CGFloat(idx) * 4.5
  let r = CGRect(x: bx, y: cy + 5.8 - bh, width: 3.1, height: bh)
  sctx.addPath(CGPath(roundedRect: r, cornerWidth: 1.0, cornerHeight: 1.0, transform: nil))
  sctx.fillPath()
}
let wx = ix + 28.5, wy = cy + 4.6
sctx.setStrokeColor(fgCG)
sctx.setLineCap(.round)
for (rad, lw) in [(3.7, 1.55), (6.6, 1.55), (9.5, 1.55)] as [(CGFloat, CGFloat)] {
  sctx.setLineWidth(lw)
  sctx.addArc(center: CGPoint(x: wx, y: wy), radius: rad, startAngle: -.pi * 0.76, endAngle: -.pi * 0.24, clockwise: false)
  sctx.strokePath()
}
sctx.setFillColor(fgCG)
sctx.fillEllipse(in: CGRect(x: wx - 1.25, y: wy - 1.25, width: 2.5, height: 2.5))

let batX = ix + 42.5, batY = cy - 6.1, batW: CGFloat = 23.5, batH: CGFloat = 12.2
sctx.setStrokeColor(fgNS.withAlphaComponent(0.45).cgColor)
sctx.setLineWidth(1.2)
sctx.addPath(CGPath(roundedRect: CGRect(x: batX, y: batY, width: batW, height: batH), cornerWidth: 3.5, cornerHeight: 3.5, transform: nil))
sctx.strokePath()
sctx.setFillColor(fgCG)
sctx.addPath(CGPath(roundedRect: CGRect(x: batX + 2.0, y: batY + 2.0, width: batW - 5.2, height: batH - 4.0), cornerWidth: 1.6, cornerHeight: 1.6, transform: nil))
sctx.fillPath()
sctx.setFillColor(fgNS.withAlphaComponent(0.45).cgColor)
sctx.addPath(CGPath(roundedRect: CGRect(x: batX + batW + 1.4, y: cy - 2.1, width: 1.6, height: 4.2), cornerWidth: 0.8, cornerHeight: 0.8, transform: nil))
sctx.fillPath()

// Subtle iOS Home Indicator pill at bottom (139x5pt, 8pt from bottom edge)
let homeW: CGFloat = 139.0, homeH: CGFloat = 5.0
sctx.setFillColor(fgNS.withAlphaComponent(0.28).cgColor)
sctx.addPath(CGPath(roundedRect: CGRect(x: (screenW - homeW) / 2.0, y: screenH - 8.0 - homeH, width: homeW, height: homeH), cornerWidth: 2.5, cornerHeight: 2.5, transform: nil))
sctx.fillPath()

sctx.restoreGState()
NSGraphicsContext.restoreGraphicsState()
guard let screenCG = scrRep.cgImage else { exit(1) }

// 2. Render Apple's official iPhone 18 Pro continuous-curvature display mask.
let maskPage = loadPDF(devDir + "/4E5532ED-1470-47D1-BDF4-7AA90C26957A.pdf")
let maskCtx = CGContext(
  data: nil, width: scrPxW, height: scrPxH, bitsPerComponent: 8, bytesPerRow: 0,
  space: CGColorSpaceCreateDeviceRGB(),
  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
)!
drawPDF(maskCtx, maskPage, in: CGRect(x: 0, y: 0, width: scrPxW, height: scrPxH))
guard let maskCG = maskCtx.makeImage() else { exit(1) }

// 3. Assemble full transparent-background iPhone 18 Pro hardware chassis (912 x 1820).
let outRep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: pxW, pixelsHigh: pxH,
  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
  colorSpaceName: .calibratedRGB, bytesPerRow: 0, bitsPerPixel: 0
)!
outRep.size = NSSize(width: pxW, height: pxH)
NSGraphicsContext.saveGraphicsState()
let outNS = NSGraphicsContext(bitmapImageRep: outRep)!
NSGraphicsContext.current = outNS
let ctx = outNS.cgContext
ctx.interpolationQuality = .high
ctx.clear(CGRect(x: 0, y: 0, width: pxW, height: pxH))

// Draw side physical buttons behind the body (protruding ~3.5pt past body outer edge).
let muteBtn = loadPDF(chromeDir + "/Mute BTN.pdf")
let volBtn = loadPDF(chromeDir + "/Vol BTN.pdf")
let pwrBtn = loadPDF(chromeDir + "/X_Power BTN.pdf")

func topRect(_ x: CGFloat, _ topY: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
  return CGRect(x: x * s, y: (totalH - topY - h) * s, width: w * s, height: h * s)
}
let leftBtnX: CGFloat = padX - 2.5
let rightBtnX: CGFloat = padX + bodyW - 16.0 + 2.5
drawPDF(ctx, muteBtn, in: topRect(leftBtnX, 160.0, 16.0, 34.0))
drawPDF(ctx, volBtn,  in: topRect(leftBtnX, 221.0, 16.0, 64.0))
drawPDF(ctx, volBtn,  in: topRect(leftBtnX, 300.0, 16.0, 64.0))
drawPDF(ctx, pwrBtn,  in: topRect(rightBtnX, 262.0, 16.0, 101.0))

// Draw Apple's official 9-slice phone11 hardware bezel inside x=[padX .. padX+bodyW].
let c: CGFloat = 110.0
drawPDF(ctx, loadPDF(chromeDir + "/Phone TL.pdf"),    in: topRect(padX, 0, c, c))
drawPDF(ctx, loadPDF(chromeDir + "/Phone Top.pdf"),   in: topRect(padX + c, 0, bodyW - 2*c, c))
drawPDF(ctx, loadPDF(chromeDir + "/Phone TR.pdf"),    in: topRect(padX + bodyW - c, 0, c, c))
drawPDF(ctx, loadPDF(chromeDir + "/Phone Left.pdf"),  in: topRect(padX, c, c, bodyH - 2*c))
drawPDF(ctx, loadPDF(chromeDir + "/Phone Right.pdf"), in: topRect(padX + bodyW - c, c, c, bodyH - 2*c))
drawPDF(ctx, loadPDF(chromeDir + "/Phone BL.pdf"),    in: topRect(padX, bodyH - c, c, c))
drawPDF(ctx, loadPDF(chromeDir + "/Phone Base.pdf"),  in: topRect(padX + c, bodyH - c, bodyW - 2*c, c))
drawPDF(ctx, loadPDF(chromeDir + "/Phone BR.pdf"),    in: topRect(padX + bodyW - c, bodyH - c, c, c))

// Clip and draw the masked screen inside the bezel opening.
let scrDest = topRect(padX + bezel, bezel, screenW, screenH)
ctx.saveGState()
ctx.clip(to: scrDest, mask: maskCG)
ctx.draw(screenCG, in: scrDest)
ctx.restoreGState()

NSGraphicsContext.restoreGraphicsState()

guard let pngData = outRep.representation(using: .png, properties: [:]) else {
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
  echo "→ capturing $name (fixture=$fixture dark=$dark win=402x815 + 59pt iOS status bar + iPhone 18 Pro shell)"
  env MBUI_MEDIA_RUNTIME="$RUNTIME" \
    MBUI_FIXTURE="$fixture" \
    MBUI_DARK="$dark" \
    MBUI_LOCALE="zh-CN" \
    MBUI_FILM_ALLOW_CORNER_FAULTS="1" \
    MBUI_WIN="402x815" \
    MBUI_FILM_SCALE="3" \
    MBUI_FILM_PLATFORM="1" \
    MBUI_NATIVE_INPUT="finger" \
    bash "$MBUI/scripts/media.sh" picture "$raw_png" "$DRIVE" >/dev/null
  frame_real_iphone "$raw_png" "$full_png" "$dark"
  encode_pair "$name" "$full_png" 450 "$fixture"
}

# 6. Mobile phone shots: webdemo in real iPhone 18 Pro shell (450x910 @2x = 900x1820, 1x = 450w)
capture_mobile "mobile-dark"  "webdemo" 1
capture_mobile "mobile-light" "webdemo" 0

echo "✓ done: $OUT/sizes.txt"
