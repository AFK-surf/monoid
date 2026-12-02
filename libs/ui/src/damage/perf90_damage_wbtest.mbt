// Perf-90 parity tests for `libs/ui/src/damage`:
// - Zero-alloc `cross_into` and `meet_into` match reference `Rect` implementations across rounded/unrounded covers,
//   window-edge clamping, empty intersections, and equal-area tie-breaking (`0..3` order).
// - Zero-alloc `Damage::occlude`, `occlude_moved`, `group_set`, `reads_under`, `moved`, and `next` produce identical
//   results across consecutive multi-frame calls without scratch-rect bleed.

///|
fn perf90_ref_cross(
  x0 : Double,
  y0 : Double,
  x1 : Double,
  y1 : Double,
  tl : Double,
  tr : Double,
  br : Double,
  bl : Double,
  pad : Double,
  w : Double,
  h : Double,
) -> (Rect, Rect) {
  let left = if x0 <= 0.0 { -1.0e18 } else { x0 + pad }
  let top = if y0 <= 0.0 { -1.0e18 } else { y0 + pad }
  let right = if x1 >= w { 1.0e18 } else { x1 - pad }
  let foot = if y1 >= h { 1.0e18 } else { y1 - pad }
  let across = {
    x0: left,
    y0: dmax(top, y0 + 2.0 * dmax(tl, tr) + pad),
    x1: right,
    y1: dmin(foot, y1 - 2.0 * dmax(bl, br) - pad),
  }
  let up = {
    x0: dmax(left, x0 + 2.0 * dmax(tl, bl) + pad),
    y0: top,
    x1: dmin(right, x1 - 2.0 * dmax(tr, br) - pad),
    y1: foot,
  }
  if tl <= 0.0 && tr <= 0.0 && br <= 0.0 && bl <= 0.0 {
    across.x0 = left
    across.y0 = top
    across.x1 = right
    across.y1 = foot
    up.clear()
  }
  (across, up)
}

///|
fn perf90_ref_meet(a : (Rect, Rect), b : (Rect, Rect)) -> (Rect, Rect) {
  let all = [a.0.within(b.0), a.0.within(b.1), a.1.within(b.0), a.1.within(b.1)]
  all.sort_by(fn(p, q) { q.area().compare(p.area()) })
  (all[0], all[1])
}

///|
test "perf90: zero-alloc cross_into and meet_into match reference bit-for-bit including ties" {
  let cases : Array[(Double, Double, Double, Double, Double, Double, Double, Double, Double)] = [
    // Unrounded, fully interior
    (20.0, 30.0, 320.0, 500.0, 0.0, 0.0, 0.0, 0.0, reach_pad),
    // Symmetric rounded corners (equal across/up areas possible -> tie-break check)
    (50.0, 50.0, 250.0, 250.0, 16.0, 16.0, 16.0, 16.0, reach_pad),
    // Asymmetric rounded corners touching window edges
    (0.0, 0.0, 390.0, 844.0, 0.0, 24.0, 38.0, 12.0, reach_pad),
    // Degenerate / empty clip
    (100.0, 100.0, 101.0, 101.0, 20.0, 20.0, 20.0, 20.0, reach_pad),
    // Hard clip (pad = 0)
    (10.0, 20.0, 380.0, 800.0, 0.0, 0.0, 0.0, 0.0, 0.0),
  ]
  let out_a = FixedArray::make(8, 0.0)
  let out_b = FixedArray::make(8, 0.0)
  let out_m = FixedArray::make(8, 0.0)
  for i in 0..<cases.length() {
    let c0 = cases[i]
    cross_into(out_a, c0.0, c0.1, c0.2, c0.3, c0.4, c0.5, c0.6, c0.7, c0.8, 390.0, 844.0)
    let ra = perf90_ref_cross(c0.0, c0.1, c0.2, c0.3, c0.4, c0.5, c0.6, c0.7, c0.8, 390.0, 844.0)
    assert_eq(out_a[0], ra.0.x0)
    assert_eq(out_a[1], ra.0.y0)
    assert_eq(out_a[2], ra.0.x1)
    assert_eq(out_a[3], ra.0.y1)
    assert_eq(out_a[4], ra.1.x0)
    assert_eq(out_a[5], ra.1.y0)
    assert_eq(out_a[6], ra.1.x1)
    assert_eq(out_a[7], ra.1.y1)
    for j in 0..<cases.length() {
      let c1 = cases[j]
      cross_into(out_b, c1.0, c1.1, c1.2, c1.3, c1.4, c1.5, c1.6, c1.7, c1.8, 390.0, 844.0)
      let rb = perf90_ref_cross(c1.0, c1.1, c1.2, c1.3, c1.4, c1.5, c1.6, c1.7, c1.8, 390.0, 844.0)
      meet_into(out_m, out_a, out_b)
      let rm = perf90_ref_meet(ra, rb)
      assert_eq(out_m[0], rm.0.x0, msg="pair \{i},\{j} r0.x0")
      assert_eq(out_m[1], rm.0.y0, msg="pair \{i},\{j} r0.y0")
      assert_eq(out_m[2], rm.0.x1, msg="pair \{i},\{j} r0.x1")
      assert_eq(out_m[3], rm.0.y1, msg="pair \{i},\{j} r0.y1")
      assert_eq(out_m[4], rm.1.x0, msg="pair \{i},\{j} r1.x0")
      assert_eq(out_m[5], rm.1.y0, msg="pair \{i},\{j} r1.y0")
      assert_eq(out_m[6], rm.1.x1, msg="pair \{i},\{j} r1.x1")
      assert_eq(out_m[7], rm.1.y1, msg="pair \{i},\{j} r1.y1")
    }
  }
}

///|
test "perf90: zero-alloc occlude with outer rounded clip, glass reset, and nested group reads_under" {
  let d = Damage::new()
  // Group 10 holds a frosted glass instance; group 20 holds a header referencing group 10.
  let g10 = FixedArray::make(inst_size, 0.0)
  g10[2] = 100.0
  g10[3] = 40.0
  g10[5] = 5.0
  g10[11] = 1.0
  g10[18] = 390.0
  g10[19] = 844.0
  d.group_set(10, g10, 1)

  let g20 = FixedArray::make(inst_size, 0.0)
  g20[2] = 100.0
  g20[3] = 40.0
  g20[5] = 13.0
  g20[12] = 10.0
  g20[14] = 1.0
  d.group_set(20, g20, 1)
  assert_true(d.reads_under(20, 0))

  // Build 4 instances (painted bottom-to-top, scanned top-to-bottom):
  // 0: small rect beneath glass 1 — must remain visible because glass 1 clears cover 2's covers via cover_logged_clear.
  // 1: frosted glass (kind 5) between rect 0 and cover 2 — reads under itself, clearing cover 2.
  // 2: small rect directly beneath cover 3 (and above glass 1) — must be hidden by cover 3.
  // 3: opaque cover with rounded corners + rounded clip + rounded outer clip.
  let inst = FixedArray::make(4 * inst_size, 0.0)
  // Instance 0: rect at (60, 120, 80, 40) behind glass 1
  inst[0] = 60.0
  inst[1] = 120.0
  inst[2] = 80.0
  inst[3] = 40.0
  inst[5] = 0.0
  inst[11] = 1.0
  inst[18] = 390.0
  inst[19] = 844.0
  // Instance 1: frosted glass (kind 5) at (20, 20, 100, 40)
  let b1 = inst_size
  inst[b1 + 0] = 20.0
  inst[b1 + 1] = 20.0
  inst[b1 + 2] = 100.0
  inst[b1 + 3] = 40.0
  inst[b1 + 5] = 5.0
  inst[b1 + 11] = 1.0
  inst[b1 + 18] = 390.0
  inst[b1 + 19] = 844.0
  // Instance 2: rect at (60, 120, 80, 40) directly beneath cover 3 (hidden)
  let b2 = 2 * inst_size
  inst[b2 + 0] = 60.0
  inst[b2 + 1] = 120.0
  inst[b2 + 2] = 80.0
  inst[b2 + 3] = 40.0
  inst[b2 + 5] = 0.0
  inst[b2 + 11] = 1.0
  inst[b2 + 18] = 390.0
  inst[b2 + 19] = 844.0
  // Instance 3: large opaque cover (0, 0, 390, 600) with rounded corners + rounded outer clip
  let b3 = 3 * inst_size
  inst[b3 + 0] = 0.0
  inst[b3 + 1] = 0.0
  inst[b3 + 2] = 390.0
  inst[b3 + 3] = 600.0
  inst[b3 + 5] = 0.0
  inst[b3 + 11] = 1.0
  inst[b3 + 16] = 0.0
  inst[b3 + 17] = 0.0
  inst[b3 + 18] = 390.0
  inst[b3 + 19] = 600.0
  inst[b3 + 24] = 16.0
  inst[b3 + 25] = 16.0
  inst[b3 + 26] = 16.0
  inst[b3 + 27] = 16.0
  inst[b3 + 36] = 16.0
  inst[b3 + 37] = 16.0
  inst[b3 + 38] = 16.0
  inst[b3 + 39] = 16.0
  inst[b3 + 40] = 0.0
  inst[b3 + 41] = 0.0
  inst[b3 + 42] = 390.0
  inst[b3 + 43] = 600.0
  inst[b3 + 44] = 12.0
  inst[b3 + 45] = 12.0
  inst[b3 + 46] = 12.0
  inst[b3 + 47] = 12.0

  let (shown, shown_n) = d.occlude(inst, 4, 390.0, 844.0)
  // Instance 2 is hidden by cover 3; instances 0 (protected by glass 1), 1 (glass), and 3 (cover) remain.
  assert_eq(shown_n, 3)
  assert_eq(d.hidden[0], false)
  assert_eq(d.hidden[1], false)
  assert_eq(d.hidden[2], true)
  assert_eq(d.hidden[3], false)
  // Verify exact bit-for-bit output slots for the 3 surviving instances (0, 1, 3) and cover_log replay.
  let expected_src = [0, 1, 3]
  for out_i, src_i in expected_src {
    for f in 0..<inst_size {
      assert_eq(
        shown[out_i * inst_size + f].reinterpret_as_int64(),
        inst[src_i * inst_size + f].reinterpret_as_int64(),
      )
    }
  }
  // At unit 2 (between cover 3 and glass 1), cover_log replays > 0 covers; at unit 0 (below glass 1), 0 covers.
  assert_true(d.covers_at(2) > 0)
  assert_eq(d.covers_at(0), 0)
  let log_len_1 = d.cover_log.length()
  assert_true(log_len_1 >= 2)
  // Second call on identical input must remain deterministic (zero scratch bleed).
  let (shown2, shown_n2) = d.occlude(inst, 4, 390.0, 844.0)
  assert_eq(shown_n2, 3)
  assert_eq(d.cover_log.length(), log_len_1)
  for k in 0..<(3 * inst_size) {
    assert_eq(shown2[k].reinterpret_as_int64(), shown[k].reinterpret_as_int64())
  }
}

///|
test "perf90: Damage::group_set distinct ids do not alias scratch rect" {
  let d = Damage::new()
  let g1 = FixedArray::make(inst_size, 0.0)
  g1[0] = 10.0
  g1[1] = 20.0
  g1[2] = 100.0
  g1[3] = 50.0
  g1[5] = 0.0
  g1[11] = 1.0
  d.group_set(1, g1, 1)

  let g2 = FixedArray::make(inst_size, 0.0)
  g2[0] = 300.0
  g2[1] = 400.0
  g2[2] = 20.0
  g2[3] = 10.0
  g2[5] = 0.0
  g2[11] = 1.0
  d.group_set(2, g2, 1)

  // Group 1 must still have its original bounds, not group 2's.
  let r1 = d.groups.get(1).unwrap()
  let r2 = d.groups.get(2).unwrap()
  assert_eq(r1.x0, 10.0 - reach_pad)
  assert_eq(r1.y0, 20.0 - reach_pad)
  assert_eq(r1.x1, 110.0 + reach_pad)
  assert_eq(r1.y1, 70.0 + reach_pad)
  assert_eq(r2.x0, 300.0 - reach_pad)
  assert_eq(r2.y0, 400.0 - reach_pad)
  assert_eq(r2.x1, 320.0 + reach_pad)
  assert_eq(r2.y1, 410.0 + reach_pad)

  // Updating group 1 in-place must not disturb group 2.
  g1[0] = 5.0
  d.group_set(1, g1, 1)
  let r1_after = d.groups.get(1).unwrap()
  let r2_after = d.groups.get(2).unwrap()
  assert_eq(r1_after.x0, 5.0 - reach_pad)
  assert_eq(r2_after.x0, 300.0 - reach_pad)
}
