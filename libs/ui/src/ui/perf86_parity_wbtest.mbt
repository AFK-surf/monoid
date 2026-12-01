// Perf-86 parity tests for `libs/ui/src/ui`:
// - `ride_put` specialized `!need_kind` fast paths (`moves_union == 0`, vertical/horizontal axis shifts, `fast_cut`
//   with `e_valid` & `cut_e_any` vs `clip_unchanged` vs `(m & 15) != 0` vs NaN `h0`).
// - `Ctx::view_blit` plain-clip fast path parity against `view_blit_fix_inst`.

///|
fn perf86_make_ride_kept(
  inst : FixedArray[Double],
  clip : FixedArray[Double],
  moves : FixedArray[Int],
  moves_union : Int,
) -> RideKept {
  {
    rev: 1,
    x: 0.0,
    y: 0.0,
    a: 1.0,
    ux: 0.0,
    uy: 0.0,
    scale: 1.0,
    zoom: 1.0,
    glyphs: 0,
    owned: false,
    clip,
    inst,
    moves,
    segs: [],
    seg0: 0,
    pack: SegPack::new(),
    spots: [],
    owners: [],
    reach: (0.0, 0.0, 200.0, 200.0),
    inside_x: true,
    inside_y: true,
    nodes: 1,
    kept: [],
    group: -1,
    heads: false,
    out: moves.length(),
    anew: false,
    pictures: [],
    scrims: 0,
    band_ats: empty_ride_ints,
    glass_ats: empty_ride_ints,
    has_outer_clip: false,
    moves_union,
    clips_match_e: true,
    round_clip: -1,
  }
}

///|
fn perf86_reference_ride_put(
  k : RideKept,
  i0 : Int,
  n : Int,
  s : FixedArray[Double],
  at : Int,
  dx : Double,
  dy : Double,
  h0 : Double,
  h1 : Double,
  h2 : Double,
  h3 : Double,
) -> Unit {
  k.inst.blit_to(s, len=n * inst_size, src_offset=i0 * inst_size, dst_offset=at * inst_size)
  let has_shift = dx != 0.0 || dy != 0.0
  let has_cut = h0 != 0.0 || h1 != 0.0 || h2 != 0.0 || h3 != 0.0
  for i in 0..<n {
    let b = (at + i) * inst_size
    if has_shift {
      s[b] = s[b] + dx
      s[b + 1] = s[b + 1] + dy
      let m = k.moves[i0 + i]
      if (m & 1) != 0 { s[b + 16] = s[b + 16] + dx }
      if (m & 2) != 0 { s[b + 17] = s[b + 17] + dy }
      if (m & 4) != 0 { s[b + 18] = s[b + 18] + dx }
      if (m & 8) != 0 { s[b + 19] = s[b + 19] + dy }
      if (m & 16) != 0 { s[b + 40] = s[b + 40] + dx }
      if (m & 32) != 0 { s[b + 41] = s[b + 41] + dy }
      if (m & 64) != 0 { s[b + 42] = s[b + 42] + dx }
      if (m & 128) != 0 { s[b + 43] = s[b + 43] + dy }
      if (m & 256) != 0 {
        s[b + 33] = s[b + 33] + dx
        s[b + 34] = s[b + 34] + dy
      }
      if (m & 512) != 0 { s[b + 52] = s[b + 52] + dy }
      if (m & 1024) != 0 { s[b + 54] = s[b + 54] + dy }
      if (m & 2048) != 0 { s[b + 56] = s[b + 56] + dx }
      if (m & 4096) != 0 { s[b + 58] = s[b + 58] + dx }
    }
    if has_cut {
      inst_cut_to_unchecked(s, b, h0, h1, h2, h3)
    }
  }
}

///|
fn perf86_assert_same_bits(a : FixedArray[Double], b : FixedArray[Double]) -> Unit raise {
  assert_eq(a.length(), b.length())
  for i in 0..<a.length() {
    let ba = a[i].reinterpret_as_int64()
    let bb = b[i].reinterpret_as_int64()
    if a[i] != a[i] && b[i] != b[i] {
      continue
    }
    assert_eq(ba, bb)
  }
}

///|
test "perf86: ride_put fast paths match reference bit-for-bit across moves, axes, and cuts" {
  let clip = FixedArray::make(clip_n, 0.0)
  clip[0] = 10.0
  clip[1] = 20.0
  clip[2] = 310.0
  clip[3] = 420.0

  // Case 1: moves_union == 0 (all instances share clip e).
  let inst0 = FixedArray::make(3 * inst_size, 0.0)
  for i in 0..<3 {
    let b = i * inst_size
    inst0[b] = 15.0 + i.to_double() * 10.0
    inst0[b + 1] = 25.0 + i.to_double() * 20.0
    inst0[b + 2] = 50.0
    inst0[b + 3] = 16.0
    inst0[b + 16] = 10.0
    inst0[b + 17] = 20.0
    inst0[b + 18] = 310.0
    inst0[b + 19] = 420.0
  }
  let k0 = perf86_make_ride_kept(inst0, clip, FixedArray::make(3, 0), 0)
  let cases : Array[(Double, Double, Double, Double, Double, Double)] = [
    (0.0, -48.0, 0.0, 0.0, 0.0, 0.0),
    (32.0, 0.0, 0.0, 0.0, 0.0, 0.0),
    (12.0, -24.0, 0.0, 0.0, 0.0, 0.0),
    (0.0, -48.0, 5.0, 10.0, 350.0, 450.0), // clip already inside h
    (0.0, -48.0, 20.0, 30.0, 200.0, 300.0), // h tightens all 4 edges
    (12.0, -24.0, 20.0, 10.0, 250.0, 500.0), // h tightens 2 edges
    (0.0, -10.0, 0.0 / 0.0, 30.0, 250.0, 350.0), // NaN h0 parity
  ]
  for c in cases {
    let (dx, dy, h0, h1, h2, h3) = c
    let got = FixedArray::make(3 * inst_size, 0.0)
    let want = FixedArray::make(3 * inst_size, 0.0)
    ride_put(k0, 0, 3, got, 0, dx, dy, 0.0, h0, h1, h2, h3)
    perf86_reference_ride_put(k0, 0, 3, want, 0, dx, dy, h0, h1, h2, h3)
    perf86_assert_same_bits(got, want)
  }

  // Case 2: mixed moves (0, inner-clip 15, pivot+fades 256|512|1024|2048|4096).
  let inst1 = FixedArray::make(3 * inst_size, 0.0)
  inst0.blit_to(inst1, len=3 * inst_size)
  // Instance 1 has tighter inner clip.
  inst1[inst_size + 16] = 40.0
  inst1[inst_size + 17] = 50.0
  inst1[inst_size + 18] = 200.0
  inst1[inst_size + 19] = 220.0
  // Instance 2 has rotation pivot + all 4 fades.
  let b2 = 2 * inst_size
  inst1[b2 + 32] = 0.5
  inst1[b2 + 33] = 80.0
  inst1[b2 + 34] = 90.0
  inst1[b2 + 52] = 20.0
  inst1[b2 + 53] = 8.0
  inst1[b2 + 54] = 100.0
  inst1[b2 + 55] = 8.0
  inst1[b2 + 56] = 10.0
  inst1[b2 + 57] = 6.0
  inst1[b2 + 58] = 200.0
  inst1[b2 + 59] = 6.0
  let mv1 : FixedArray[Int] = [0, 15, 256 | 512 | 1024 | 2048 | 4096]
  let k1 = perf86_make_ride_kept(inst1, clip, mv1, 15 | 256 | 512 | 1024 | 2048 | 4096)
  for c in cases {
    let (dx, dy, h0, h1, h2, h3) = c
    let got = FixedArray::make(3 * inst_size, 0.0)
    let want = FixedArray::make(3 * inst_size, 0.0)
    ride_put(k1, 0, 3, got, 0, dx, dy, 0.0, h0, h1, h2, h3)
    perf86_reference_ride_put(k1, 0, 3, want, 0, dx, dy, h0, h1, h2, h3)
    perf86_assert_same_bits(got, want)
  }
}

///|
test "perf86: Ctx::view_blit plain-clip fast path matches view_blit_fix_inst" {
  let inst = FixedArray::make(2 * inst_size, 0.0)
  // Instance 0: unrotated plain rect.
  inst[0] = 10.0
  inst[1] = 20.0
  inst[2] = 40.0
  inst[3] = 16.0
  inst[15] = 0.8
  // Instance 1: rotated rect with pivot (slots 32..34).
  let b1 = inst_size
  inst[b1] = 30.0
  inst[b1 + 1] = 40.0
  inst[b1 + 2] = 24.0
  inst[b1 + 3] = 24.0
  inst[b1 + 15] = 1.0
  inst[b1 + 32] = 0.5
  inst[b1 + 33] = 42.0
  inst[b1 + 34] = 52.0
  let blk : ViewBlock = {
    inst,
    cells: [],
    marks: [],
    segs: [],
    pack: SegPack::new(),
    glass_at: -1,
    glass_layer: 0,
    glass_merge: 0.0,
    glass_break_gap: 0.0,
    shares: false,
    solid: false,
    glass_material: glass_paint.material,
    glass_contrast: false,
    scale: 1.0,
    ux: 0.0,
    drawn_mid: (0.0, 0.0),
    ground_n: 0,
    edge_after: false,
    ring_at: -1,
    ring_n: 0,
    cut: (0, 0),
    w: 100.0,
    h: 100.0,
    glyphs: [],
    kept: [],
  }
  let c = Ctx::new()
  let prev_ink_r = glass_paint.ink_r
  glass_paint.ink_r = 0.0
  push_clip(10.0, 20.0, 300.0, 400.0)
  let k = clip_top()
  let dx = 15.0
  let dy = -25.0
  c.view_blit({ at: 1, gen: 1 }, blk, dx, dy, 1.0, dx, dy, can_cull=false)
  let want = FixedArray::make(2 * inst_size, 0.0)
  inst.blit_to(want, len=2 * inst_size)
  for i in 0..<2 {
    let b = i * inst_size
    want[b] = want[b] + dx
    want[b + 1] = want[b + 1] + dy
    view_blit_fix_inst(want, b, dx, dy, 1.0, 0.0, k, 0, false, 0.0, false, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
  }
  pop_clip()
  glass_paint.ink_r = prev_ink_r
  assert_eq(c.ninst, 2)
  let got = FixedArray::makei(2 * inst_size, fn(i) { c.inst[i] })
  perf86_assert_same_bits(got, want)
}
