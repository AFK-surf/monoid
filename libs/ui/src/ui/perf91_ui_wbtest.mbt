// Perf-91 parity tests for `libs/ui/src/ui/{by_node,shape,view_ride}.mbt`:
// - `ByNode::{is_empty, length, get_at, contains_at, remove_at, each, swap}` parity.
// - `seg_inst_put` full-6 partial blit matches reference over pre-dirtied destination buffers.
// - `ride_put` axis-masked zero-moves loops, narrow-mask Y/X loops, and specialized `else`
//   (rounded/outer clip) Y-only/X-only paths match reference bit-for-bit across all move bit
//   combinations and NaN clip bounds.

///|
test "perf91: ByNode at-based accessors and each match NodeId operations" {
  let m : ByNode[Int] = ByNode::new()
  assert_true(m.is_empty())
  assert_eq(m.length(), 0)
  let id1 : @view.NodeId = { at: 2, gen: 1 }
  let id2 : @view.NodeId = { at: 5, gen: 3 }
  let stale : @view.NodeId = { at: 2, gen: 0 }
  m[id1] = 10
  m[id2] = 20
  assert_false(m.is_empty())
  assert_eq(m.length(), 2)
  assert_eq(m.get_at(2, 1), Some(10))
  assert_eq(m.get_at(2, 0), None)
  assert_eq(m.get_at(-1, 0), None)
  assert_eq(m.get_at(99, 0), None)
  assert_true(m.contains_at(5, 3))
  assert_false(m.contains_at(5, 2))
  assert_false(m.contains(stale))
  let pairs : Array[(Int, Int, Int)] = []
  m.each(fn(id, v) { pairs.push((id.at, id.gen, v)) })
  assert_eq(pairs, [(2, 1, 10), (5, 3, 20)])
  m.remove_at(2, 0)
  assert_eq(m.length(), 2)
  m.remove_at(2, 1)
  assert_eq(m.length(), 1)
  assert_eq(m.get(id1), None)
  let other : ByNode[Int] = ByNode::new()
  m.swap(other)
  assert_true(m.is_empty())
  assert_eq(other.get_at(5, 3), Some(20))
}

///|
test "perf91: seg_inst_put full-6 and partial tail match reference over dirty buffer" {
  let segs : Array[Double] = []
  for i in 0..<(9 * 4) {
    segs.push((i + 1).to_double() * 0.125)
  }
  let n = 9
  let fast = FixedArray::make(2 * inst_size, 777.0)
  let ref_ = FixedArray::make(2 * inst_size, 777.0)
  for j in 0..<2 {
    let b = j * inst_size
    seg_inst_put(fast, b, segs, j, n)
    seg_inst.blit_to(ref_, len=inst_size, dst_offset=b)
    let first = j * 6
    let stop = if first + 6 < n { first + 6 } else { n }
    for i in first..<stop {
      let o = b + seg_slots[i - first] * 4
      let p = 4 * i
      ref_[o] = segs[p]
      ref_[o + 1] = segs[p + 1]
      ref_[o + 2] = segs[p + 2]
      ref_[o + 3] = segs[p + 3]
    }
  }
  for i in 0..<(2 * inst_size) {
    assert_eq(fast[i].reinterpret_as_int64(), ref_[i].reinterpret_as_int64(), msg="slot \{i}")
  }
}

///|
fn perf91_ref_ride_put(
  inst : FixedArray[Double],
  moves : FixedArray[Int],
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
  inst.blit_to(s, len=n * inst_size, src_offset=i0 * inst_size, dst_offset=at * inst_size)
  let has_shift = dx != 0.0 || dy != 0.0
  let has_cut = h0 != 0.0 || h1 != 0.0 || h2 != 0.0 || h3 != 0.0
  for i in 0..<n {
    let b = (at + i) * inst_size
    if has_shift {
      s[b] = s[b] + dx
      s[b + 1] = s[b + 1] + dy
      let m = moves[i0 + i]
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
fn perf91_make_kept(
  n : Int,
  raw_moves : FixedArray[Int],
  e : FixedArray[Double],
  has_outer_clip : Bool,
  round_r : Double,
  clips_match_e : Bool,
) -> RideKept {
  let inst = FixedArray::make(n * inst_size, 0.0)
  let moves = FixedArray::make(n, 0)
  let mut union = 0
  for i in 0..<n {
    let b = i * inst_size
    // Match `ride_scan_range` invariant: outer-clip move bits `16|32|64|128` only exist when `has_outer_clip` is true.
    let m = if has_outer_clip { raw_moves[i] } else { raw_moves[i] & (240).lnot() }
    moves[i] = m
    union = union | m
    inst[b] = 10.0 + i.to_double() * 7.0
    inst[b + 1] = 20.0 + i.to_double() * 11.0
    inst[b + 2] = 40.0
    inst[b + 3] = 25.0
    inst[b + 16] = if (m & 1) != 0 { e[0] + 5.0 } else { e[0] }
    inst[b + 17] = if (m & 2) != 0 { e[1] + 6.0 } else { e[1] }
    inst[b + 18] = if (m & 4) != 0 { e[2] - 5.0 } else { e[2] }
    inst[b + 19] = if (m & 8) != 0 { e[3] - 6.0 } else { e[3] }
    if round_r > 0.0 {
      inst[b + 24] = round_r
      inst[b + 25] = round_r
      inst[b + 26] = round_r
      inst[b + 27] = round_r
    }
    if has_outer_clip {
      inst[b + 40] = 2.0
      inst[b + 41] = 4.0
      inst[b + 42] = 190.0
      inst[b + 43] = 290.0
    }
    if (m & 256) != 0 {
      inst[b + 32] = 0.25
      inst[b + 33] = 30.0
      inst[b + 34] = 40.0
    }
    if (m & 512) != 0 {
      inst[b + 52] = 15.0
      inst[b + 53] = 8.0
    }
    if (m & 1024) != 0 {
      inst[b + 54] = 180.0
      inst[b + 55] = 8.0
    }
    if (m & 2048) != 0 {
      inst[b + 56] = 12.0
      inst[b + 57] = 6.0
    }
    if (m & 4096) != 0 {
      inst[b + 58] = 170.0
      inst[b + 59] = 6.0
    }
  }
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
    clip: e,
    inst,
    moves,
    segs: [],
    seg0: 0,
    pack: SegPack::new(),
    spots: empty_ride_spots,
    owners: empty_ride_owners,
    reach: (0.0, 0.0, 200.0, 300.0),
    inside_x: true,
    inside_y: true,
    nodes: n,
    kept: [],
    group: -1,
    heads: false,
    out: n,
    anew: false,
    pictures: empty_ride_spots,
    scrims: 0,
    band_ats: empty_ride_ints,
    glass_ats: empty_ride_ints,
    has_outer_clip,
    moves_union: union,
    clips_match_e,
    round_clip: -1,
  }
}

///|
test "perf91: ride_put axis-masked and outer/rounded-clip paths match reference bit-for-bit" {
  let e : FixedArray[Double] = [0.0, 0.0, 200.0, 300.0]
  let move_sets : Array[FixedArray[Int]] = [
    // X-only move bits (exercises Y-only zero-moves fast loop when dy != 0, dx == 0)
    [1, 4, 5, 16 | 64 | 2048 | 4096],
    // Y-only move bits (exercises X-only zero-moves fast loop when dx != 0, dy == 0, and narrow Y 2|8 loop)
    [2, 8, 10, 0],
    // Full Y high bits + X bits + rotation pivot 256
    [2 | 32 | 512, 8 | 128 | 1024, 256 | 1 | 4, 0],
    // All zero
    [0, 0, 0, 0],
  ]
  let shifts : Array[(Double, Double)] = [(0.0, 13.5), (-7.25, 0.0), (4.5, -9.5), (0.0, 0.0)]
  let cuts : Array[(Double, Double, Double, Double)] = [
    (0.0, 0.0, 0.0, 0.0),
    (5.0, 10.0, 195.0, 290.0),
    (0.0, 0.0, 250.0, 350.0),
    (@double.not_a_number, 10.0, 180.0, 280.0),
  ]
  for ms in move_sets {
    for cfg in [(false, 0.0, true), (false, 8.0, true), (true, 0.0, true), (false, 0.0, false)] {
      let (has_outer, round_r, match_e) = cfg
      let k = perf91_make_kept(4, ms, e, has_outer, round_r, match_e)
      for sh in shifts {
        let (dx, dy) = sh
        for ct in cuts {
          let (h0, h1, h2, h3) = ct
          let got = FixedArray::make(4 * inst_size, 0.0)
          let want = FixedArray::make(4 * inst_size, 0.0)
          ride_put(k, 0, 4, got, 0, dx, dy, 0.0, h0, h1, h2, h3)
          perf91_ref_ride_put(k.inst, k.moves, 0, 4, want, 0, dx, dy, h0, h1, h2, h3)
          for j in 0..<(4 * inst_size) {
            let gb = got[j].reinterpret_as_int64()
            let wb = want[j].reinterpret_as_int64()
            if !(got[j].is_nan() && want[j].is_nan()) {
              assert_eq(gb, wb, msg="mismatch at j=\{j} dx=\{dx} dy=\{dy} outer=\{has_outer} round=\{round_r}")
            }
          }
        }
      }
    }
  }
}
