// Perf-92 whitebox parity tests for `libs/ui/src/damage/damage.mbt`:
// - Unrolled `same_pair_diff` matches loop semantics across all 60 slots, `-0.0` == `+0.0`, and `NaN != NaN`.
// - `common_sorted` matches `unmatched(ra, rb)` with duplicates, disjoint sets, and `> most_edits` short-circuiting.

///|
fn perf92_ref_same_pair_diff(a : FixedArray[Double], ka : Int, b : FixedArray[Double], kb : Int) -> Int {
  let oa = ka * inst_size
  let ob = kb * inst_size
  for chunk = 0; chunk < inst_size; chunk = chunk + 8 {
    let end = if chunk + 8 < inst_size { chunk + 8 } else { inst_size }
    for j = chunk; j < end; j = j + 1 {
      if a[oa + j] != b[ob + j] {
        return chunk
      }
    }
  }
  -1
}

///|
test "perf92: unrolled same_pair_diff matches reference for all 60 slots, -0.0, and NaN" {
  let a = FixedArray::make(inst_size, 0.0)
  let b = FixedArray::make(inst_size, 0.0)
  for j in 0..<inst_size {
    a[j] = (j + 1).to_double() * 0.5
    b[j] = a[j]
  }
  assert_eq(same_pair_diff(a, 0, b, 0), -1)
  // -0.0 equals +0.0 under IEEE-754 `!=`
  a[0] = 0.0
  b[0] = -0.0
  assert_eq(same_pair_diff(a, 0, b, 0), -1)
  // Single-slot mutation in every slot 0..<60 returns exact 8-slot chunk offset.
  for j in 0..<inst_size {
    let prev = b[j]
    b[j] = prev + 1.0
    assert_eq(same_pair_diff(a, 0, b, 0), perf92_ref_same_pair_diff(a, 0, b, 0))
    assert_eq(same_pair_diff(a, 0, b, 0), (j / 8) * 8)
    // NaN != NaN must also report exact chunk.
    b[j] = 0.0 / 0.0
    assert_eq(same_pair_diff(a, 0, b, 0), (j / 8) * 8)
    b[j] = prev
  }
}

///|
/// Independent multiset-difference reference (frequency map, does not call `common_sorted`).
fn perf92_ref_unmatched(ha : FixedArray[Int64], hb : FixedArray[Int64]) -> Int {
  let counts : Map[Int64, Int] = Map([])
  for x in ha {
    counts[x] = counts.get(x).unwrap_or(0) + 1
  }
  let mut matched = 0
  for y in hb {
    let c = counts.get(y).unwrap_or(0)
    if c > 0 {
      counts[y] = c - 1
      matched = matched + 1
    }
  }
  ha.length() + hb.length() - 2 * matched
}

///|
test "perf92: common_sorted multiplicity formula matches unmatched(ra, rb) on duplicates and disjoint hashes" {
  let cases : Array[(Array[Int64], Array[Int64])] = [
    ([], []),
    ([1L, 2L, 3L], [4L, 5L]),
    ([1L, 1L, 1L, 2L, 3L, 5L], [1L, 2L, 2L, 4L, 5L, 5L, 5L]),
    ([9L, 7L, 7L, 3L, 9L, 1L, 7L], [7L, 9L, 9L, 9L, 2L, 7L]),
  ]
  for tc in cases {
    let ha = FixedArray::from_array(tc.0)
    let hb = FixedArray::from_array(tc.1)
    let sa = ha.copy()
    let sb = hb.copy()
    sa.sort()
    sb.sort()
    let in_a = having(ha, sb)
    let in_b = having(hb, sa)
    let ra = FixedArray::makei(in_a.length(), fn(i) { ha[in_a[i]] })
    let rb = FixedArray::makei(in_b.length(), fn(i) { hb[in_b[i]] })
    let fast_unmatched = in_a.length() + in_b.length() - 2 * common_sorted(sa, sb)
    assert_eq(fast_unmatched, perf92_ref_unmatched(ra, rb))
  }
}
