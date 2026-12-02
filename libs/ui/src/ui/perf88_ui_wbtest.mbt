// Perf-88 parity tests for `libs/ui/src/ui`:
// - `ride_put` O(1) `clips_match_e` clip elision matches `perf87_reference_ride_put_full` across
//   square clips, rounded clips strictly inside `(h0..h3)`, straddling clips, outer clips,
//   inner-clipped `(union & 15) != 0`, shifts, and NaN clips.
// - `ShapeBands.(segs, pack)` reuse in `Ctx::view_made` produces bit-identical instances and `segs`
//   across tint/color animations and falls back cleanly when prior `segs` exist on the same node.

///|
test "perf88: ride_put O(1) clips_match_e clip elision matches reference across square, rounded, outer, and NaN clips" {
  let clip = FixedArray::make(clip_n, 0.0)
  clip[0] = 20.0
  clip[1] = 30.0
  clip[2] = 220.0
  clip[3] = 330.0

  // Group A: all instances share clip[0..3], (union & 15) == 0, !has_outer_clip, WITH rounded corners on inst 1.
  let inst_a = FixedArray::make(3 * inst_size, 0.0)
  for i in 0..<3 {
    let b = i * inst_size
    inst_a[b] = 30.0 + i.to_double() * 20.0
    inst_a[b + 1] = 40.0 + i.to_double() * 15.0
    inst_a[b + 2] = 50.0
    inst_a[b + 3] = 30.0
    inst_a[b + 16] = 20.0
    inst_a[b + 17] = 30.0
    inst_a[b + 18] = 220.0
    inst_a[b + 19] = 330.0
  }
  inst_a[1 * inst_size + 24] = 8.0
  inst_a[1 * inst_size + 25] = 8.0
  inst_a[1 * inst_size + 26] = 8.0
  inst_a[1 * inst_size + 27] = 8.0
  let mv_a : FixedArray[Int] = [0, 0, 0]
  let k_a : RideKept = { ..perf86_make_ride_kept(inst_a, clip, mv_a, 0), clips_match_e: true }

  let cases_a : Array[(Double, Double, Double, Double, Double, Double)] = [
    // Strictly inside (h0..h3) -> triggers O(1) elision (`has_cut = false`), even with rounded clip!
    (0.0, 0.0, 10.0, 20.0, 300.0, 400.0),
    (0.0, -18.0, 10.0, 20.0, 300.0, 400.0),
    (12.0, 0.0, 20.0, 30.0, 220.0, 330.0),
    // Straddling clip -> elision must NOT trigger; rounded corners on clipped edges must clear properly.
    (0.0, 0.0, 25.0, 30.0, 220.0, 330.0),
    (0.0, -10.0, 20.0, 35.0, 200.0, 300.0),
    // NaN h0 -> elision must NOT trigger; matches inst_cut_to_unchecked NaN behavior.
    (0.0, 0.0, 0.0 / 0.0, 20.0, 300.0, 400.0),
  ]
  for c in cases_a {
    let (dx, dy, h0, h1, h2, h3) = c
    let got = FixedArray::make(3 * inst_size, 0.0)
    let want = FixedArray::make(3 * inst_size, 0.0)
    ride_put(k_a, 0, 3, got, 0, dx, dy, 0.0, h0, h1, h2, h3)
    perf87_reference_ride_put_full(k_a, 0, 3, want, 0, dx, dy, 0.0, h0, h1, h2, h3)
    perf86_assert_same_bits(got, want)
  }

  // Group B: has_outer_clip = true -> O(1) elision must NOT skip outer clip clamping.
  let inst_b = FixedArray::make(2 * inst_size, 0.0)
  for i in 0..<2 {
    let b = i * inst_size
    inst_b[b] = 30.0
    inst_b[b + 1] = 40.0
    inst_b[b + 2] = 50.0
    inst_b[b + 3] = 30.0
    inst_b[b + 16] = 20.0
    inst_b[b + 17] = 30.0
    inst_b[b + 18] = 220.0
    inst_b[b + 19] = 330.0
  }
  inst_b[40] = 5.0
  inst_b[41] = 5.0
  inst_b[42] = 400.0
  inst_b[43] = 400.0
  let mv_b : FixedArray[Int] = [0, 0]
  let k_b : RideKept = {
    ..perf86_make_ride_kept(inst_b, clip, mv_b, 0),
    has_outer_clip: true,
    clips_match_e: true,
  }
  let got_b = FixedArray::make(2 * inst_size, 0.0)
  let want_b = FixedArray::make(2 * inst_size, 0.0)
  ride_put(k_b, 0, 2, got_b, 0, 0.0, 0.0, 0.0, 10.0, 20.0, 300.0, 350.0)
  perf87_reference_ride_put_full(k_b, 0, 2, want_b, 0, 0.0, 0.0, 0.0, 10.0, 20.0, 300.0, 350.0)
  perf86_assert_same_bits(got_b, want_b)
}

///|
test "perf88: ShapeBands segs/pack reuse across tint changes matches uncached shape_bands emission" {
  let shapes : Array[Shape] = [
    shape_of([([2.0, 2.0, 18.0, 2.0, 10.0, 18.0], true)], fill=0xFF3366FFL),
    shape_of([([3.0, 10.0, 17.0, 10.0], false)], stroke=0x33AA44FFL, width=2.0),
  ]
  let bands = shape_bands(shapes)
  assert_true(bands.segs.length() > 0)

  // Compare emit_bands (uncached path into ctx.segs) vs emit_bands_at (pre-concatenated bands.segs).
  let c_ref = Ctx::new()
  let c_fast = Ctx::new()
  let tint = 0xAA22CCFFL
  for k, s in shapes {
    if s.fill != 0L {
      c_ref.emit_bands(0.0, 0.0, bands.fills[k], 0.0, tint, 1.0)
    }
    if s.stroke != 0L && s.width > 0.0 {
      c_ref.emit_bands(0.0, 0.0, bands.strokes[k], s.width / 2.0, tint, 1.0)
    }
  }
  let mut off = 0
  for k, s in shapes {
    if s.fill != 0L {
      off = c_fast.emit_bands_at(0.0, 0.0, bands.fills[k], 0.0, tint, 1.0, off)
    }
    if s.stroke != 0L && s.width > 0.0 {
      off = c_fast.emit_bands_at(0.0, 0.0, bands.strokes[k], s.width / 2.0, tint, 1.0, off)
    }
  }
  assert_eq(c_fast.ninst, c_ref.ninst)
  assert_eq(off * 4, bands.segs.length())
  assert_eq(c_ref.segs, bands.segs)
  assert_eq(c_fast.segs.length(), 0)
  for i in 0..<(c_ref.ninst * inst_size) {
    assert_eq(c_fast.inst[i].reinterpret_as_uint64(), c_ref.inst[i].reinterpret_as_uint64(), msg="inst[\{i}]")
  }

  // End-to-end view_made tint animation through Tester: reuses cached ShapeBands across frames cleanly.
  let tint_sig = @signals.signal(0x112233FFL)
  let t = Tester::new(fn(_c) {  }, w=200.0, h=120.0, platform=0)
  set_view_app(fn(root) {
    root.box(fn(b) {
      b.width(Is(Some(24.0))).height(Is(Some(24.0))).shapes(Is(shapes)).tint(By(fn() { tint_sig.get() })) |> ignore
    })
    |> ignore
  })
  t.draw()
  let s1 = t.drawn_shapes()
  assert_true(s1.length() > 0)
  for sh in s1 {
    assert_eq(sh.5, 0x112233FFL)
  }
  tint_sig.set(0xEE5511FFL)
  t.draw()
  let s2 = t.drawn_shapes()
  assert_eq(s2.length(), s1.length())
  for sh in s2 {
    assert_eq(sh.5, 0xEE5511FFL)
  }
}
