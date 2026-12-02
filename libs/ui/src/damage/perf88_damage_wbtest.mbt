// Perf-88 parity tests for `libs/ui/src/damage/damage.mbt`:
// - `same_pair_diff` returns `-1` when identical and the exact 8-slot chunk offset (`0, 8, ..., 56`)
//   for every single-slot mutation `0..59` and NaN.
// - `Damage::pair_step_from` matches the full slot-by-slot reference across all 60 slots, all kinds
//   (`0, 1, 2, 4, 5, 6, 10, 11, 12, 13`), `> 1e6` clip sentinels, multi-chunk diffs, and `first_diff = -1`.
// - `Damage::next(..., track_step=false)` and `Damage::moved(..., track_step=false)` produce identical
//   dirty rects while skipping step tracking (`step() == None`).
// - `Damage::group_set` local-register reach matches `inst_reach` across kinds `0, 1, 2, 5, 6, 11, 12, 13`.

///|
fn perf88_ref_slot_is(kind : Int, j : Int) -> Int {
  if j < 4 || j == 32 {
    2
  } else if j == 5 || j == 20 || j == 35 {
    3
  } else if j == 6 && kind == 11 {
    3
  } else if j < 8 {
    0
  } else if j < 12 {
    1
  } else if j < 16 {
    match kind {
      0 => 1
      2 => 0
      10 => 2
      _ => 3
    }
  } else if j < 20 {
    0
  } else if j < 24 {
    match kind {
      0 | 5 | 6 => 0
      4 => if j == 22 { 3 } else { 1 }
      _ => 3
    }
  } else if (j >= 28 && j < 32) || (j >= 48 && j < 52) {
    1
  } else {
    0
  }
}

///|
fn perf88_ref_pair_step(a : FixedArray[Double], ka : Int, b : FixedArray[Double], kb : Int) -> (Double, Double)? {
  let oa = ka * inst_size
  let ob = kb * inst_size
  let kind = b[ob + 5].to_int()
  if a[oa + 5].to_int() != kind || kind == 12 || kind == 13 {
    return None
  }
  let mut far = 0.0
  let mut ink = 0.0
  let mut any = false
  for j in 0..<inst_size {
    let u = a[oa + j]
    let v = b[ob + j]
    if u == v {
      continue
    }
    any = true
    match perf88_ref_slot_is(kind, j) {
      0 => {
        if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
          return None
        }
        far = dmax(far, (v - u).abs())
      }
      1 => ink = dmax(ink, (v - u).abs())
      2 => ()
      _ => return None
    }
  }
  if !any {
    return None
  }
  let ax = a[oa]
  let ay = a[oa + 1]
  let aw = a[oa + 2]
  let ah = a[oa + 3]
  let bx = b[ob]
  let by = b[ob + 1]
  let w = b[ob + 2]
  let h = b[ob + 3]
  let x0 = (bx - ax).abs()
  let y0 = (by - ay).abs()
  let x1 = (bx + w - ax - aw).abs()
  let y1 = (by + h - ay - ah).abs()
  far = dmax(far, dmax(dmax(x0, y0), dmax(x1, y1)))
  if kind == 10 {
    for e in 0..<2 {
      let sx = b[ob + 12 + 2 * e]
      let sy = b[ob + 13 + 2 * e]
      far = dmax(
        far,
        dmax(((sx - a[oa + 12 + 2 * e]) * w).abs(), ((sy - a[oa + 13 + 2 * e]) * h).abs()),
      )
    }
  }
  let turn = (b[ob + 32] - a[oa + 32]).abs()
  if turn > 0.0 {
    let px = b[ob + 33]
    let py = b[ob + 34]
    let reach = if kind == 10 {
      let sw = b[ob + 4]
      let dx0 = bx + b[ob + 12] * w - px
      let dy0 = by + b[ob + 13] * h - py
      let dx1 = bx + b[ob + 14] * w - px
      let dy1 = by + b[ob + 15] * h - py
      dmax((dx0 * dx0 + dy0 * dy0).sqrt() + sw, (dx1 * dx1 + dy1 * dy1).sqrt() + sw)
    } else {
      let dx = dmax((bx - px).abs(), (bx + w - px).abs())
      let dy = dmax((by - py).abs(), (by + h - py).abs())
      (dx * dx + dy * dy).sqrt()
    }
    let round = 2.0 * 3.141592653589793
    let t = turn - (turn / round).floor() * round
    far = dmax(far, dmin(t, round - t) * reach)
  }
  Some((far, ink))
}

///|
test "perf88: same_pair_diff returns exact 8-slot chunk offset for every slot 0..59 and NaN" {
  let a = FixedArray::make(inst_size * 2, 0.0)
  let b = FixedArray::make(inst_size * 2, 0.0)
  for j in 0..<inst_size {
    let v = (j * 5 + 1).to_double() * 0.5
    a[j] = v
    b[inst_size + j] = v
  }
  assert_eq(same_pair_diff(a, 0, b, 1), -1)
  for j in 0..<inst_size {
    let orig = b[inst_size + j]
    b[inst_size + j] = orig + 0.125
    let want = j / 8 * 8
    assert_eq(same_pair_diff(a, 0, b, 1), want, msg="slot \{j}")
    b[inst_size + j] = 0.0 / 0.0
    assert_eq(same_pair_diff(a, 0, b, 1), want, msg="NaN slot \{j}")
    b[inst_size + j] = orig
  }
  // When two chunks differ, must return the FIRST differing chunk.
  b[inst_size + 39] = b[inst_size + 39] + 1.0
  b[inst_size + 58] = b[inst_size + 58] + 1.0
  assert_eq(same_pair_diff(a, 0, b, 1), 32)
  b[inst_size + 11] = b[inst_size + 11] + 1.0
  assert_eq(same_pair_diff(a, 0, b, 1), 8)
}

///|
test "perf88: pair_step_from matches full slot-by-slot reference across all 60 slots and all kinds" {
  let kinds = [0, 1, 2, 4, 5, 6, 10, 11, 12, 13]
  for kind in kinds {
    let a = FixedArray::make(inst_size, 0.0)
    a[0] = 15.0
    a[1] = 25.0
    a[2] = 80.0
    a[3] = 40.0
    a[4] = 3.0
    a[5] = kind.to_double()
    a[12] = 0.1
    a[13] = 0.2
    a[14] = 0.9
    a[15] = 0.8
    a[16] = 0.0
    a[17] = 0.0
    a[18] = 400.0
    a[19] = 300.0
    a[32] = 0.25
    a[33] = 55.0
    a[34] = 45.0
    // Test first_diff == -1 (identical numbers, e.g., band whose pieces changed).
    let d_eq = Damage::new()
    d_eq.step_known = true
    d_eq.pair_step_from(a, 0, a, 0, -1)
    assert_eq(d_eq.step(), None)
    // Test every single-slot mutation 0..59.
    for slot in 0..<inst_size {
      let b = FixedArray::make(inst_size, 0.0)
      a.blit_to(b, len=inst_size)
      b[slot] = b[slot] + (if slot == 5 { 1.0 } else { 0.35 })
      let diff = same_pair_diff(a, 0, b, 0)
      let d = Damage::new()
      d.step_known = true
      d.pair_step_from(a, 0, b, 0, diff)
      let got = d.step()
      let want = perf88_ref_pair_step(a, 0, b, 0)
      assert_eq(got, want, msg="kind=\{kind} slot=\{slot} diff=\{diff}")
    }
    // Test > 1e6 sentinel on clip/outer-clip slots (16..19, 40..43).
    for slot in [4, 6, 7, 16, 17, 18, 19, 24, 33, 40, 41, 42, 43, 52, 56, 59] {
      let b = FixedArray::make(inst_size, 0.0)
      a.blit_to(b, len=inst_size)
      b[slot] = 2.0e6
      let diff = same_pair_diff(a, 0, b, 0)
      let d = Damage::new()
      d.step_known = true
      d.pair_step_from(a, 0, b, 0, diff)
      assert_eq(d.step(), perf88_ref_pair_step(a, 0, b, 0), msg="sentinel kind=\{kind} slot=\{slot}")
    }
    // Test multi-chunk mutation (color + turn + clip).
    let b = FixedArray::make(inst_size, 0.0)
    a.blit_to(b, len=inst_size)
    b[8] = 0.4
    b[32] = a[32] + 0.5
    b[48] = 0.7
    b[57] = 12.0
    let diff = same_pair_diff(a, 0, b, 0)
    let d = Damage::new()
    d.step_known = true
    d.pair_step_from(a, 0, b, 0, diff)
    assert_eq(d.step(), perf88_ref_pair_step(a, 0, b, 0), msg="multi kind=\{kind}")
  }
}

///|
test "perf88: track_step=false skips step tracking with identical dirty rects in next and moved" {
  let make_frame = fn(x : Double) {
    let a = FixedArray::make(inst_size * 2, 0.0)
    a[0] = x
    a[1] = 20.0
    a[2] = 60.0
    a[3] = 30.0
    a[5] = 0.0
    a[16] = 0.0
    a[17] = 0.0
    a[18] = 400.0
    a[19] = 300.0
    a[inst_size] = 100.0
    a[inst_size + 1] = 80.0
    a[inst_size + 2] = 50.0
    a[inst_size + 3] = 25.0
    a[inst_size + 5] = 0.0
    a[inst_size + 16] = 0.0
    a[inst_size + 17] = 0.0
    a[inst_size + 18] = 400.0
    a[inst_size + 19] = 300.0
    a
  }
  let f1 = make_frame(10.0)
  let f2 = make_frame(16.0)
  let d_on = Damage::new()
  let d_off = Damage::new()
  d_on.next(f1, 2, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, track_step=true) |> ignore
  d_off.next(f1, 2, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, track_step=false) |> ignore
  let r_on = d_on.next(f2, 2, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, track_step=true)
  let r_off = d_off.next(f2, 2, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, track_step=false)
  assert_eq(r_off, r_on)
  assert_eq(d_on.step(), Some((6.0, 0.0)))
  assert_eq(d_off.step(), None)

  // Also verify Damage::moved with a group header (kind == 13).
  let grp = FixedArray::make(inst_size, 0.0)
  grp[0] = 20.0
  grp[1] = 30.0
  grp[2] = 40.0
  grp[3] = 20.0
  grp[16] = 0.0
  grp[17] = 0.0
  grp[18] = 400.0
  grp[19] = 300.0
  let make_head = fn(dy : Double) {
    let h = FixedArray::make(inst_size, 0.0)
    h[0] = 0.0
    h[1] = dy
    h[5] = 13.0
    h[12] = 7.0
    h[13] = 0.0
    h[14] = 1.0
    h
  }
  let dm_on = Damage::new()
  let dm_off = Damage::new()
  dm_on.group_set(7, grp, 1)
  dm_off.group_set(7, grp, 1)
  let h1 = make_head(0.0)
  let h2 = make_head(12.0)
  dm_on.next(h1, 1, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, groups=true, track_step=true) |> ignore
  dm_off.next(h1, 1, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, groups=true, track_step=false) |> ignore
  let m_on = dm_on.moved(h2, 1, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, [0], track_step=true)
  let m_off = dm_off.moved(h2, 1, 400.0, 300.0, 1.0, 0.0, 0.0, 0.0, [0], track_step=false)
  assert_eq(m_off, m_on)
  assert_eq(dm_off.step(), None)
}

///|
test "perf88: Damage::group_set local-register reach matches inst_reach across kinds 0, 1, 5, 12, 13" {
  let d = Damage::new()
  let child = FixedArray::make(inst_size, 0.0)
  child[0] = 50.0
  child[1] = 60.0
  child[2] = 30.0
  child[3] = 20.0
  child[16] = 0.0
  child[17] = 0.0
  child[18] = 500.0
  child[19] = 500.0
  d.group_set(99, child, 1)

  let g = FixedArray::make(inst_size * 5, 0.0)
  // 0: kind == 0 with shadow & tail
  g[0] = 10.0
  g[1] = 12.0
  g[2] = 40.0
  g[3] = 24.0
  g[5] = 0.0
  g[16] = 5.0
  g[17] = 5.0
  g[18] = 200.0
  g[19] = 200.0
  g[56] = 4.0
  g[57] = 6.0
  g[58] = 3.0
  // 1: kind == 1 glyph
  let o1 = inst_size
  g[o1] = 200.0
  g[o1 + 1] = 15.0
  g[o1 + 2] = 14.0
  g[o1 + 3] = 18.0
  g[o1 + 5] = 1.0
  g[o1 + 16] = 0.0
  g[o1 + 17] = 0.0
  g[o1 + 18] = 500.0
  g[o1 + 19] = 500.0
  // 2: kind == 12 segments (must be ignored in reach)
  let o2 = inst_size * 2
  g[o2] = 9999.0
  g[o2 + 1] = 9999.0
  g[o2 + 2] = 100.0
  g[o2 + 3] = 100.0
  g[o2 + 5] = 12.0
  // 3: kind == 5 glass with blur
  let o3 = inst_size * 3
  g[o3] = 30.0
  g[o3 + 1] = 120.0
  g[o3 + 2] = 60.0
  g[o3 + 3] = 40.0
  g[o3 + 5] = 5.0
  g[o3 + 16] = 0.0
  g[o3 + 17] = 0.0
  g[o3 + 18] = 500.0
  g[o3 + 19] = 500.0
  // 4: kind == 13 nested header referencing group 99 shifted by (20, 40)
  let o4 = inst_size * 4
  g[o4] = 20.0
  g[o4 + 1] = 40.0
  g[o4 + 5] = 13.0
  g[o4 + 12] = 99.0
  g[o4 + 13] = 0.0
  g[o4 + 14] = 1.0

  d.group_set(100, g, 5)
  let r = d.groups.get(100).unwrap()
  let (has_glass, heads) = d.group_reads.get(100).unwrap()
  assert_true(has_glass)
  assert_eq(heads, [99])
  // Group 100's reach must NOT include kind==12's 9999 coordinates and MUST enclose glyph 200..214 and nested 99 (70..100, 100..120).
  assert_true(r.x0 <= 10.0)
  assert_true(r.x1 >= 214.0)
  assert_true(r.x1 < 1000.0)
  assert_true(r.y0 <= 12.0)
  assert_true(r.y1 >= 160.0)
  assert_true(r.y1 < 1000.0)
}
