#!/bin/bash
# The renderer against the host (macOS): kitdemo's controls page as the host draws it in its window (MBUI_SCRIPT=shot),
# its run kept as it goes (its text and frames); that run drawn again in a Tester (src/kitdemo/gallery/dl_print_wbtest.mbt), its
# last frame as a draw list, drawn offscreen by mbui-render (src/render): the two pictures of that frame the same to
# the byte.
#   scripts/render_check.sh            out/render-check/{controls.dl,render.png,host.png}
set -e
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
. "$D/render_dl.sh"
cd "$D/.."
O=out/render-check
rm -rf $O; mkdir -p $O
if [ "${MBUI_SKIP_BUILD:-0}" != 1 ] || [ ! -x ./_build/native/release/build/render/render.exe ] || [ ! -x ./_build/native/release/build/kitdemo/kitdemo.exe ]; then
  bash scripts/mac.sh build render kitdemo >/dev/null
fi
# the host's run: its picture, and its tape (its text, its frames: MBUI_TEXT_RECORD, MBUI_DRAW_LOG)
MBUI_BENCH=-1 MBUI_SCREEN=controls MBUI_WIN=960x720 MBUI_SCRIPT=shot MBUI_SHOT_NAME=host MBUI_SHOT_DIR=$PWD/$O \
  MBUI_TEXT_RECORD=1 MBUI_DRAW_LOG=1 on_screen ./_build/native/release/build/kitdemo/kitdemo.exe > $O/host.log 2>&1 || true
[ -s $O/host.png ] || { echo "render_check: the host took no picture"; grep -a 'SETTLE' $O/host.log | tail -2; exit 1; }
# the same run drawn again in a Tester from its tape: its last frame's draw list (each frame the host's: DLFRAMES),
# followed by all other draw lists printed directly from the single built gallery whitebox test binary
MBUI_DL_TAPE=$PWD/$O/host.log render_dl_print 1 "$O/controls.dl" "$O/print.txt"
unset MBUI_DL_TAPE
grep -a '^DLFRAMES' $O/print.txt || true
for k in lines shapes contained partial-a partial-b clip-cut clip-box; do
  render_dl_print "$k" "$O/$k.dl"
done
render_strips_dl "$O"
render_matte_dl "$O"
# Run the independent offscreen Metal renders in parallel (each writes its own PNG and log, then logs print in order).
jobs=${MBUI_RENDER_JOBS:-$(sysctl -n hw.ncpu 2>/dev/null || echo 3)}
case "$jobs" in ''|*[!0-9]*) jobs=3 ;; esac
[ "$jobs" -gt 4 ] && jobs=4
[ "$jobs" -ge 1 ] || jobs=1
render_tasks=(
  "render:plain:controls.dl:render.png"
  "lines:plain:lines.dl:lines.png"
  "shapes:plain:shapes.dl:shapes.png"
  "contained:plain:contained.dl:contained.png"
  "partial:from:partial-a.dl:partial-b.dl:partial.png"
  "strips:plain:strips.dl:strips.png"
  "strips-whole:nostrips:strips.dl:strips.whole.png"
  "clip-cut:plain:clip-cut.dl:clip-cut.png"
  "clip-box:plain:clip-box.dl:clip-box.png"
  "matte-fill:plain:matte-fill.dl:matte-fill.png"
  "matte-fill-reference:plain:matte-fill-reference.dl:matte-fill-reference.png"
  "matte-contain:plain:matte-contain.dl:matte-contain.png"
  "matte-contain-reference:plain:matte-contain-reference.dl:matte-contain-reference.png"
  "matte-inset:plain:matte-inset.dl:matte-inset.png"
  "matte-inset-reference:plain:matte-inset-reference.dl:matte-inset-reference.png"
)
rc=0
printf '%s\n' "${render_tasks[@]}" | xargs -P "$jobs" -n 1 sh -c '
  exe=$1; dir=$2; spec=$3
  IFS=: read -r name mode a b c <<EOF
$spec
EOF
  log="$dir/.render-$name.log"
  case "$mode" in
    plain)
      MBUI_DL="$dir/$a" MBUI_DL_PNG="$dir/$b" "$exe" > "$log" 2>&1 ;;
    nostrips)
      MBUI_STRIPS=0 MBUI_DL="$dir/$a" MBUI_DL_PNG="$dir/$b" "$exe" > "$log" 2>&1 ;;
    from)
      MBUI_DL_FROM="$dir/$a" MBUI_DL="$dir/$b" MBUI_DL_PNG="$dir/$c" "$exe" > "$log" 2>&1 ;;
    *)
      echo "render_check: unknown render mode $mode" > "$log"; exit 2 ;;
  esac
' _ "$PWD/_build/native/release/build/render/render.exe" "$PWD/$O" || rc=$?
for spec in "${render_tasks[@]}"; do
  name=${spec%%:*}
  [ -f "$O/.render-$name.log" ] && cat "$O/.render-$name.log"
done
rm -f "$O"/.render-*.log
[ "$rc" -eq 0 ] || exit "$rc"
# lines (src/kitdemo/gallery/dl_print_wbtest.mbt lines_shown) drawn as they are: no reference, checked (scripts/chk lines)
"$D/chk" lines $O/lines.png
# shapes (src/kitdemo/gallery/dl_print_wbtest.mbt shapes_shown) drawn as they are: checked (scripts/chk shapes)
"$D/chk" shapes $O/shapes.png
"$D/chk" contained $O/contained.png
# partial redraw: a spinner's two moments (src/kitdemo/gallery/dl_print_wbtest.mbt
# partial_shown), the second drawn only where it differs from the first, the same picture as the second drawn whole,
# to the byte
if cmp -s $O/partial.png $O/partial.whole.png; then
  echo "render_check: a frame drawn only where it differs is the frame drawn whole, to the byte"
else
  echo "render_check: a frame drawn only where it differs is not the frame drawn whole ($O/partial.png, partial.whole.png)"
  exit 1
fi
render_strips check "$O"
# a rounded clip: a box filled by what it cuts drawn offscreen as the box filled itself, to the byte
if cmp -s $O/clip-cut.png $O/clip-box.png; then
  echo "render_check: what a rounded clip cuts is the box's own rounded ground, to the byte ($(md5 -q $O/clip-cut.png))"
else
  echo "render_check: what a rounded clip cuts is not the box's own rounded ground ($(md5 -q $O/clip-cut.png) / $(md5 -q $O/clip-box.png))"
  exit 1
fi
render_matte mac "$O"
if cmp -s $O/render.png $O/host.png; then
  echo "render_check: the draw list drawn offscreen is the host's picture, to the byte ($(md5 -q $O/render.png))"
else
  echo "render_check: the draw list drawn offscreen is not the host's picture ($(md5 -q $O/render.png) / $(md5 -q $O/host.png))"
  exit 1
fi
