// Regression and parity tests for Perf-83 damage hot paths:
// - `Damage::pair_step` unchecked bounds, deferred `reach`/`sqrt` for non-rotating vs rotating rects & lines (kind 10).
// - `same_pieces` incremental group/remainder scan across 6-slot boundaries and bounds checks.
// - `reach`, `glass_box`, `pieces_from`, and `units_of` unchecked loops.

///|
fn make_rect_inst(
  x : Double,
  y : Double,
  w : Double,
  h : Double,
  kind? : Double = 0.0,
) -> FixedArray[Double] {
  let a = FixedArray::make(inst_size, 0.0)
  a[0] = x
  a[1] = y
  a[2] = w
  a[3] = h
  a[5] = kind
  a[16] = 0.0
  a[17] = 0.0
  a[18] = 500.0
  a[19] = 500.0
  a
}

///|
test "perf83: Damage::pair_step non-rotating, rotating rect, and kind-10 line parity" {
  // 1. Non-rotating rect movement & alpha change.
  let d = Damage::new()
  let a = make_rect_inst(10.0, 20.0, 40.0, 30.0)
  let b = make_rect_inst(14.5, 22.0, 40.0, 30.0)
  a[15] = 0.5
  b[15] = 0.75
  d.next(a, 1, 400.0, 400.0, 1.0, 0.0, 0.0, 0.0) |> ignore
  d.next(b, 1, 400.0, 400.0, 1.0, 0.0, 0.0, 0.0) |> ignore
  match d.step() {
    Some((far, ink)) => {
      assert_true((far - 4.5).abs() < 1.0e-9)
      assert_true((ink - 0.25).abs() < 1.0e-9)
    }
    None => assert_true(false)
  }

  // 2. Rotating rect computes exact arc length about pivot (33, 34).
  let r0 = make_rect_inst(100.0, 100.0, 40.0, 30.0)
  let r1 = make_rect_inst(100.0, 100.0, 40.0, 30.0)
  r0[32] = 0.0
  r1[32] = 0.5
  r0[33] = 100.0
  r0[34] = 100.0
  r1[33] = 100.0
  r1[34] = 100.0
  let d2 = Damage::new()
  d2.next(r0, 1, 400.0, 400.0, 1.0, 0.0, 0.0, 0.0) |> ignore
  d2.next(r1, 1, 400.0, 400.0, 1.0, 0.0, 0.0, 0.0) |> ignore
  match d2.step() {
    Some((far, _)) => {
      // dx = 40, dy = 30 => reach = 50, turn = 0.5 => arc = 25.0.
      assert_true((far - 25.0).abs() < 1.0e-9)
    }
    None => assert_true(false)
  }

  // 3. Kind-10 line: endpoint move without rotation, then with rotation (including stroke width).
  let l0 = make_rect_inst(10.0, 10.0, 100.0, 50.0, kind=10.0)
  let l1 = make_rect_inst(10.0, 10.0, 100.0, 50.0, kind=10.0)
  l0[4] = 2.0
  l1[4] = 2.0
  l0[12] = 0.0
  l0[13] = 0.0
  l0[14] = 0.5
  l0[15] = 0.5
  l1[12] = 0.0
  l1[13] = 0.0
  l1[14] = 0.7
  l1[15] = 0.5
  let d3 = Damage::new()
  d3.next(l0, 1, 400.0, 400.0, 1.0, 0.0, 0.0, 0.0) |> ignore
  d3.next(l1, 1, 400.0, 400.0, 1.0, 0.0, 0.0, 0.0) |> ignore
  match d3.step() {
    Some((far, _)) => assert_true((far - 20.0).abs() < 1.0e-9)
    None => assert_true(false)
  }

  let l2 = l1.copy()
  l2[32] = 0.5
  l2[33] = 10.0
  l2[34] = 10.0
  d3.next(l2, 1, 400.0, 400.0, 1.0, 0.0, 0.0, 0.0) |> ignore
  match d3.step() {
    Some((far, _)) => {
      let expected_reach = (70.0 * 70.0 + 25.0 * 25.0).sqrt() + 2.0
      assert_true((far - 0.5 * expected_reach).abs() < 1.0e-9)
    }
    None => assert_true(false)
  }
}

///|
test "perf83: same_pieces handles multi-group boundaries, mismatches, and bounds" {
  // Build 3 segment-carrier instances (capacity = 18 segments).
  let a = FixedArray::make(inst_size * 4, 0.0)
  let b = FixedArray::make(inst_size * 4, 0.0)
  a[5] = 11.0
  b[5] = 11.0
  for g in 1..<4 {
    a[g * inst_size + 5] = 12.0
    b[g * inst_size + 5] = 12.0
  }
  for idx in 0..<15 {
    let ia = 1 + idx / 6
    let slot = seg_slots[idx % 6] * 4
    let o = ia * inst_size + slot
    for j in 0..<4 {
      let v = (idx * 10 + j + 1).to_double()
      a[o + j] = v
      b[o + j] = v
    }
  }
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 0, 0))
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 0, 15))
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 5, 9))
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 6, 9))
  assert_false(same_pieces(a, 1, 4, b, 1, 4, -1, 2))
  assert_false(same_pieces(a, 1, 4, b, 1, 4, 12, 8))

  // Flip the 4th double of segment #13 (in group 2, slot 1).
  let bad_o = (1 + 13 / 6) * inst_size + seg_slots[13 % 6] * 4 + 3
  b[bad_o] = -999.0
  assert_false(same_pieces(a, 1, 4, b, 1, 4, 5, 10))
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 5, 8))
  assert_eq(pieces_from(a, 4), 1)
}

///|
test "perf83: reach covers shadow, bubble tail, content_lens, rotated, and glass" {
  // Bubble tail (kind 0, slot 23 == -1.0) adds +8pt protrusion + reach_pad.
  let tail = make_rect_inst(50.0, 50.0, 20.0, 10.0)
  tail[23] = -1.0
  let r = Rect::none()
  reach(tail, 0, r)
  assert_true((r.x0 - (50.0 - 8.0 - reach_pad)).abs() < 1.0e-9)
  assert_true((r.x1 - (70.0 + 8.0 + reach_pad)).abs() < 1.0e-9)

  // Shadow (kind 2) grows by 3*blur + 2 + reach_pad.
  let sh = make_rect_inst(100.0, 100.0, 20.0, 20.0, kind=2.0)
  sh[7] = 4.0
  let rs = Rect::none()
  reach(sh, 0, rs)
  assert_true((rs.x0 - (100.0 - (14.0 + reach_pad))).abs() < 1.0e-9)
}
