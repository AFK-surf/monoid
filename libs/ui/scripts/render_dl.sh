#!/bin/bash
# The draw list the renderer's references are of, goldens/render/controls.dl (kitdemo's controls page over its kept
# text, as a Tester printed it: src/kitdemo/gallery/dl_print_wbtest.mbt), copied into $1 (default
# out/render/controls.dl). Kept beside the references, not printed each run: they say what each renderer draws of one
# list, so only a renderer or the list's format (src/ui/drawlist.mbt) changes them, never a control drawn otherwise
# (#2259's dark segmented thumb turned main's mbui-render red, its own PR not running it). A PR that changes the
# format makes it again (render_dl_make) and the references with it. Sourced by the hosts' render scripts
# (scripts/render_android.sh, render_windows.sh, render_linux.sh, render_web.sh, render_offscreen.sh) from the
# repository's root.
# Build kitdemo/gallery's whitebox test program once per shell (skipping its empty internal/blackbox test programs and
# compiling its whitebox tests at -O0) and run dl_print_wbtest.mbt directly instead of re-entering `moon test` on every
# draw list print.
_render_dl_ensure_exe() {
  local exe="_build/native/release/test/kitdemo/gallery/gallery.whitebox_test.exe"
  local info="_build/native/release/test/kitdemo/gallery/__whitebox_test_info.json"
  if [ -z "${_RENDER_DL_EXE:-}" ] || [ ! -x "$_RENDER_DL_EXE" ] || [ -z "${_RENDER_DL_RANGE:-}" ]; then
    local empty="${MBC_EMPTY_TESTS:-}"
    case " $empty " in *" kitdemo/gallery/gallery.internal_test "*) ;; *) empty="${empty:+$empty }kitdemo/gallery/gallery.internal_test" ;; esac
    case " $empty " in *" kitdemo/gallery/gallery.blackbox_test "*) ;; *) empty="${empty:+$empty }kitdemo/gallery/gallery.blackbox_test" ;; esac
    local light="${MBC_LIGHT_TESTS:-}"
    case " $light " in *" kitdemo/gallery/gallery.whitebox_test "*) ;; *) light="${light:+$light }kitdemo/gallery/gallery.whitebox_test" ;; esac
    if ! MBC_EMPTY_TESTS="$empty" MBC_LIGHT_TESTS="$light" \
      moon_test_native --build-only src/kitdemo/gallery/dl_print_wbtest.mbt >/dev/null 2>&1; then
      MBC_EMPTY_TESTS="$empty" MBC_LIGHT_TESTS="$light" \
        moon_test_native --build-only src/kitdemo/gallery/dl_print_wbtest.mbt >&2 || return 1
    fi
    local count
    count=$(awk '
      { s = s $0 }
      END {
        p = index(s, "\"dl_print_wbtest.mbt\":[")
        if (!p) exit 1
        s = substr(s, p + 22)
        depth = 0; end = 0; in_str = 0; esc = 0
        for (i = 1; i <= length(s); i++) {
          ch = substr(s, i, 1)
          if (in_str) {
            if (esc) esc = 0
            else if (ch == "\\") esc = 1
            else if (ch == "\"") in_str = 0
          } else if (ch == "\"") in_str = 1
          else if (ch == "[") depth++
          else if (ch == "]") {
            depth--
            if (depth == 0) { end = i; break }
          }
        }
        if (!end) exit 1
        s = substr(s, 1, end)
        n = 0
        while (match(s, /"index":[0-9]+/)) {
          v = substr(s, RSTART + 8, RLENGTH - 8) + 0
          if (v + 1 > n) n = v + 1
          s = substr(s, RSTART + RLENGTH)
        }
        print n
      }
    ' "$info") || count=""
    [ -x "$exe" ] && [ -n "$count" ] && [ "$count" -gt 0 ] || {
      echo "render_dl: failed to prepare $exe ($info, count=${count:-empty})" >&2
      return 1
    }
    _RENDER_DL_EXE="$exe"
    _RENDER_DL_RANGE="dl_print_wbtest.mbt:0-$count"
  fi
}

# Print one draw list (MBUI_DL_PRINT=$1) into $2. Optional $3 saves the raw test output (e.g. for DLFRAMES).
render_dl_print() {
  local kind=$1 out=$2 raw=${3:-} tmp=""
  _render_dl_ensure_exe || return 1
  if [ -n "$raw" ]; then
    MBUI_DL_PRINT="$kind" "$_RENDER_DL_EXE" "$_RENDER_DL_RANGE" > "$raw" || return 1
    awk '/^DLEND/{p=0} p{print} /^DLBEGIN/{p=1}' "$raw" > "$out"
  else
    tmp=$(mktemp)
    if ! MBUI_DL_PRINT="$kind" "$_RENDER_DL_EXE" "$_RENDER_DL_RANGE" > "$tmp"; then
      cat "$tmp" >&2
      rm -f "$tmp"
      return 1
    fi
    awk '/^DLEND/{p=0} p{print} /^DLBEGIN/{p=1}' "$tmp" > "$out"
    rm -f "$tmp"
  fi
  [ -s "$out" ] || { echo "render_dl: no $kind draw list"; return 1; }
}

render_dl_make() {
  local out=${1:-goldens/render/controls.dl}
  render_dl_print 1 "$out" || { echo "render_dl_make: no draw list"; return 1; }
}

render_dl() {
  local out=${1:-out/render/controls.dl}
  mkdir -p "$(dirname "$out")"
  cp goldens/render/controls.dl "$out"
  # and lines' (src/kitdemo/gallery/dl_print_wbtest.mbt lines_shown) beside it, lines.dl: no reference, its picture checked by
  # scripts/chk lines
  render_dl_print lines "$(dirname "$out")/lines.dl" || return 1
  # and shapes' (src/kitdemo/gallery/dl_print_wbtest.mbt shapes_shown), shapes.dl, checked by scripts/chk shapes
  render_dl_print shapes "$(dirname "$out")/shapes.dl" || return 1
  # The contained blur's straight-edge detail and rounded corners (checked by scripts/chk contained).
  render_dl_print contained "$(dirname "$out")/contained.dl" || return 1
  # and a spinner's two moments' (src/kitdemo/gallery/dl_print_wbtest.mbt partial_shown), partial-a.dl and
  # partial-b.dl: the second drawn only where it differs from the first (mbui-render's MBUI_DL_FROM), render_partial
  local k
  for k in partial-a partial-b; do
    render_dl_print "$k" "$(dirname "$out")/$k.dl" || return 1
  done
  render_strips_dl "$(dirname "$out")"
  render_matte_dl "$(dirname "$out")"
  render_words_dl "$(dirname "$out")"
}

# Words the hosts' text is weighed by (src/kitdemo/gallery/dl_print_wbtest.mbt words_shown), words.dl in $1: drawn for
# people by scripts/render_words.sh, nothing checked.
render_words_dl() {
  render_dl_print words "$1/words.dl" || return 1
}

# What the renderers draw in strips (src/host/bands.h; src/kitdemo/gallery/dl_print_wbtest.mbt strips_shown), strips.dl
# in $1: drawn in strips and drawn whole (MBUI_STRIPS=0), strips.png and strips.whole.png, render_strips.
render_strips_dl() {
  render_dl_print strips "$1/strips.dl" || return 1
}

# out/render/strips.png the same to the byte as strips.whole.png ($1: the host's name, said; $2 the directory).
render_strips() {
  local dir=${2:-out/render}
  if cmp -s "$dir/strips.png" "$dir/strips.whole.png"; then
    echo "render_$1: what is drawn in strips is what is drawn whole, to the byte"
  else
    echo "render_$1: what is drawn in strips is not what is drawn whole ($dir/strips.png, strips.whole.png)"
    return 1
  fi
}

# Light pictures over a matte, filling a rounded frame or letterboxed, and references with the same appearance.
render_matte_dl() {
  local dir=$1 k
  for k in matte-fill matte-fill-reference matte-contain matte-contain-reference matte-inset matte-inset-reference; do
    render_dl_print "$k" "$dir/$k.dl" || return 1
  done
}

render_matte() {
  local host=$1 dir=${2:-out/render} k
  for k in matte-fill matte-contain matte-inset; do
    if ! cmp -s "$dir/$k.png" "$dir/$k-reference.png"; then
      echo "render_$host: $k differs from its reference frame"
      return 1
    fi
  done
  echo "render_$host: pictures and mattes share their rounded frames"
}

# Partial redraw: out/render/partial.png, partial-b.dl drawn only where it differs from
# partial-a.dl drawn before it, the same to the byte as partial.whole.png, partial-b.dl drawn whole ($1: the host's
# name, said).
render_partial() {
  if cmp -s out/render/partial.png out/render/partial.whole.png; then
    echo "render_$1: a frame drawn only where it differs is the frame drawn whole, to the byte"
  else
    echo "render_$1: a frame drawn only where it differs is not the frame drawn whole (out/render/partial.png, partial.whole.png)"
    return 1
  fi
}

# The picture against its reference, on the machine the references were made on: goldens/render/$1.txt's lines
# whose key is one of $2 (space separated: what draws the picture there, emulator, browser, fonts…) the same in
# out/render/machine.txt, and
# out/render/controls.png the same as goldens/render/$1-controls.png to the byte. Either not: a failure saying what
# to do (a new machine: every reference of the host made again in one PR, from the workflow's artifact).
render_against() {
  local host=$1 keys=$2 ref=goldens/render/$1.txt bad=0 k want have
  if [ ! -f "$ref" ] || [ ! -f "goldens/render/$host-controls.png" ]; then
    echo "no reference for $host yet: commit this run's artifact (render-$host) as goldens/render/$host-controls.png and $host.txt"
    return 1
  fi
  for k in $keys; do
    # (a key may have several lines: each a machine the references were checked on, the same to the byte there)
    want=$(sed -n "s/^$k //p" "$ref")
    have=$(sed -n "s/^$k //p" out/render/machine.txt)
    if ! printf '%s\n' "$want" | grep -Fxq -- "$have"; then
      echo "$k: this run's is \"$have\", the references were made on \"$want\": make them all again in one PR (this run's artifact), saying so"
      bad=1
    fi
  done
  [ $bad = 0 ] || return 1
  if cmp -s out/render/controls.png "goldens/render/$host-controls.png"; then
    echo "the same to the byte"
  else
    echo "goldens/render/$host-controls.png: not what this runner draws now (this run's artifact has it)"
    return 1
  fi
}
