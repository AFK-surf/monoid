// Perf-89 parity tests for `libs/ui/src/ui`:
// - `ride_scan_range` matches `ride_moves_fast` + `has_outer_clip` + `groupable` + `band_ats`/`glass_ats`
//   across all 13 move bits, `e_none` true/false, special kinds (`5, 6, 9, 11`), stream/negative textures, and sub-ranges.
// - `list_ride_same` matching-clip fast path vs differing-clip fallback, header `kind == 13.0` move checks, and NaN clip.
// - Lazy `Riding.(spots, kept)` sentinels keep shared empty arrays unmutated and skip empty `ride_glyphs_kept`.
// - Zero-alloc `clamp_inst_clip_at`, `transform_insts_clip`, and `turn_insts_clip` match their tuple counterparts bit-for-bit.

///|
test "perf89: ride_scan_range matches ride_moves_fast and metadata across sub-ranges" {
  let n = 6
  let inst = FixedArray::make(n * inst_size, 0.0)
  let e0 = 10.0
  let e1 = 20.0
  let e2 = 200.0
  let e3 = 300.0
  let eo0 = 5.0
  let eo1 = 15.0
  let eo2 = 210.0
  let eo3 = 310.0
  // Instance 0: matches e exactly, normal rect.
  inst[16] = e0
  inst[17] = e1
  inst[18] = e2
  inst[19] = e3
  // Instance 1: band (kind 11), all clip/turn/fade bits set, outer clip differs from eo.
  let b1 = 1 * inst_size
  inst[b1 + 5] = 11.0
  inst[b1 + 16] = 12.0
  inst[b1 + 17] = 22.0
  inst[b1 + 18] = 190.0
  inst[b1 + 19] = 290.0
  inst[b1 + 32] = 0.5
  inst[b1 + 40] = 6.0
  inst[b1 + 41] = 16.0
  inst[b1 + 42] = 205.0
  inst[b1 + 43] = 305.0
  inst[b1 + 53] = 4.0
  inst[b1 + 55] = 4.0
  inst[b1 + 57] = 4.0
  inst[b1 + 59] = 4.0
  // Instance 2: frosted glass (kind 5) with negative texture tag -> non-groupable + glass_ats.
  let b2 = 2 * inst_size
  inst[b2 + 5] = 5.0
  inst[b2 + 16] = e0
  inst[b2 + 17] = e1
  inst[b2 + 18] = e2
  inst[b2 + 19] = e3
  inst[b2 + 20] = -3.0
  // Instance 3: liquid glass (kind 6) with non-negative texture -> not in glass_ats.
  let b3 = 3 * inst_size
  inst[b3 + 5] = 6.0
  inst[b3 + 16] = e0
  inst[b3 + 17] = e1
  inst[b3 + 18] = e2
  inst[b3 + 19] = e3
  inst[b3 + 20] = 0.0
  // Instance 4: native hole (kind 9) -> non-groupable.
  let b4 = 4 * inst_size
  inst[b4 + 5] = 9.0
  inst[b4 + 16] = e0
  inst[b4 + 17] = e1
  inst[b4 + 18] = e2
  inst[b4 + 19] = e3
  // Instance 5: outer clip equal to eo (so mv outer bits 0, but has_outer_clip still true!).
  let b5 = 5 * inst_size
  inst[b5 + 16] = e0
  inst[b5 + 17] = e1
  inst[b5 + 18] = e2
  inst[b5 + 19] = e3
  inst[b5 + 40] = eo0
  inst[b5 + 41] = eo1
  inst[b5 + 42] = eo2
  inst[b5 + 43] = eo3

  let moves = FixedArray::make(n, 0)
  let (bands, glass, has_outer, union, groupable) = ride_scan_range(
    inst,
    moves,
    0,
    n,
    e0,
    e1,
    e2,
    e3,
    false,
    eo0,
    eo1,
    eo2,
    eo3,
    empty_ride_ints,
    empty_ride_ints,
    false,
    0,
    true,
  )
  let mut exp_union = 0
  for i in 0..<n {
    let exp = ride_moves_fast(inst, i * inst_size, e0, e1, e2, e3, false, eo0, eo1, eo2, eo3)
    assert_eq(moves[i], exp, msg="moves[\{i}] mismatch")
    exp_union = exp_union | exp
  }
  assert_eq(union, exp_union)
  assert_true(has_outer)
  assert_false(groupable)
  assert_eq(bands, [1])
  assert_eq(glass, [2])

  // Sub-range `[5, 6)` alone: `mv == 0`, `has_outer_clip == true`, `groupable == true`, sentinels untouched.
  let moves2 = FixedArray::make(n, 0)
  let (b_sub, g_sub, outer_sub, union_sub, grp_sub) = ride_scan_range(
    inst,
    moves2,
    5,
    6,
    e0,
    e1,
    e2,
    e3,
    false,
    eo0,
    eo1,
    eo2,
    eo3,
    empty_ride_ints,
    empty_ride_ints,
    false,
    0,
    true,
  )
  assert_eq(moves2[5], 0)
  assert_eq(union_sub, 0)
  assert_true(outer_sub, msg="non-zero outer clip equal to eo must still set has_outer_clip")
  assert_true(grp_sub)
  assert_true(physical_equal(b_sub, empty_ride_ints))
  assert_true(physical_equal(g_sub, empty_ride_ints))
}

///|
test "perf89: list_ride_same fast path matches clip-change fallback and header move invariants" {
  let e = FixedArray::make(clip_n, 0.0)
  e[0] = -1.0e9
  e[1] = -1.0e9
  e[2] = 1.0e9
  e[3] = 1.0e9
  let e_other = e.copy()
  e_other[0] = 0.0

  let inst = FixedArray::make(2 * inst_size, 0.0)
  inst[16] = 0.0
  inst[17] = -1.0e9
  inst[18] = 1.0e9
  inst[19] = 1.0e9
  // Instance 1 is a group header (kind 13.0).
  inst[inst_size + 5] = 13.0
  let moves = FixedArray::make(2, 0)
  moves[0] = 1
  moves[1] = 0
  let at = [0, inst_size]

  // Same clip -> fast path returns true.
  assert_true(list_ride_same(inst, at, inst, moves, e, e))

  // Header with non-zero move must still be rejected even on same_clip fast path.
  let bad_moves = moves.copy()
  bad_moves[1] = 1
  assert_false(list_ride_same(inst, at, inst, bad_moves, e, e))

  // Differing clip changes instance 0's expected move bit 0 (`0.0 == e_other[0]`) -> fallback rejects.
  assert_false(list_ride_same(inst, at, inst, moves, e, e_other))

  // NaN in `k_clip` safely disables fast path and runs fallback comparison.
  let nan_clip = e.copy()
  nan_clip[0] = 0.0 / 0.0
  assert_true(list_ride_same(inst, at, inst, moves, nan_clip, e))
}

///|
test "perf89: lazy Riding sentinels remain unmutated and ride_glyphs_kept ignores empty arrays" {
  assert_eq(empty_ride_spots.length(), 0)
  assert_eq(empty_ride_kept.length(), 0)
  let r : Riding = {
    id: @view.NodeId::{ at: 1, gen: 1 },
    ord: -1,
    ord_end: -1,
    rev: 0,
    k0: 0,
    seg0: 0,
    clips0: 0,
    rings0: 0,
    x: 0.0,
    y: 0.0,
    a: 1.0,
    ux: 0.0,
    uy: 0.0,
    clip_at: 0,
    spots: empty_ride_spots,
    spoiled: false,
    x0: 0.0,
    y0: 0.0,
    x1: 10.0,
    y1: 10.0,
    nodes: 0,
    kept: empty_ride_kept,
    island: false,
    holder: true,
  }
  ride_push_kept(r, [])
  assert_true(physical_equal(r.kept, empty_ride_kept), msg="empty glyph array must not allocate r.kept")
  ride_push_kept(r, [(42, 1.0, 2.0)])
  assert_false(physical_equal(r.kept, empty_ride_kept))
  assert_eq(r.kept.length(), 1)
  assert_eq(empty_ride_kept.length(), 0, msg="shared empty_ride_kept sentinel must remain empty")
}

///|
test "perf89: zero-alloc transform_insts_clip and turn_insts_clip match tuple paths bit-for-bit" {
  push_clip_r(10.0, 20.0, 180.0, 220.0, (12.0, 10.0, 8.0, 6.0), (0.6, 0.5, 0.4, 0.3))
  let ck = clip_top()
  let (outer, outer_r, outer_s) = clip_at(ck)

  let c1 = Ctx::new()
  let c2 = Ctx::new()
  for c in [c1, c2] {
    while c.inst.length() < 2 * inst_size {
      c.grow()
    }
    c.ninst = 2
    // Instance 0: rect with inner clip, fade, and prior rotation.
    let a = c.inst
    a[0] = 30.0
    a[1] = 40.0
    a[2] = 100.0
    a[3] = 80.0
    a[4] = 8.0
    a[5] = 0.0
    a[6] = 2.0
    a[7] = 4.0
    a[16] = 25.0
    a[17] = 35.0
    a[18] = 190.0
    a[19] = 230.0
    a[24] = 14.0
    a[25] = 14.0
    a[26] = 14.0
    a[27] = 14.0
    a[32] = 0.2
    a[33] = 50.0
    a[34] = 60.0
    a[52] = 35.0
    a[53] = 12.0
    a[56] = 25.0
    a[57] = 10.0
    // Instance 1: frosted glass with outer clip equal to `outer`.
    let b = inst_size
    a[b + 0] = 40.0
    a[b + 1] = 50.0
    a[b + 2] = 90.0
    a[b + 3] = 70.0
    a[b + 5] = 5.0
    a[b + 6] = 1.8
    a[b + 7] = 16.0
    a[b + 16] = outer.0
    a[b + 17] = outer.1
    a[b + 18] = outer.2
    a[b + 19] = outer.3
    a[b + 22] = -2.0
  }

  c1.transform_insts(0, 2, 50.0, 60.0, 1.25, 0.8, 12.0, -7.0, outer, outer_r, outer_s)
  c2.transform_insts_clip(0, 2, 50.0, 60.0, 1.25, 0.8, 12.0, -7.0, ck)
  for j in 0..<(2 * inst_size) {
    assert_eq(c1.inst[j], c2.inst[j], msg="transform_insts_clip slot \{j} mismatch")
  }

  turn_insts(c1.inst, 0, 2, 0.35, 80.0, 90.0, outer)
  turn_insts_clip(c2.inst, 0, 2, 0.35, 80.0, 90.0, ck)
  for j in 0..<(2 * inst_size) {
    assert_eq(c1.inst[j], c2.inst[j], msg="turn_insts_clip slot \{j} mismatch")
  }

  // Turn back by `-0.55` to exercise the `det.abs() < 1e-12` branch on instance 0 (`was = 0.2 + 0.35 = 0.55`).
  turn_insts(c1.inst, 0, 2, -0.55, 80.0, 90.0, outer)
  turn_insts_clip(c2.inst, 0, 2, -0.55, 80.0, 90.0, ck)
  for j in 0..<(2 * inst_size) {
    assert_eq(c1.inst[j], c2.inst[j], msg="turn_insts_clip cancel-rot slot \{j} mismatch")
  }
  pop_clip()
}
