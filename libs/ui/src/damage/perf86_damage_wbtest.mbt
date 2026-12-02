// Perf-86 parity tests for `libs/ui/src/damage/damage.mbt`:
// - `same_pair` pointer-advance loop vs element-wise equality.
// - `same_pieces` hoisted `base_a`/`base_b` across multi-group segment spans.
// - `inst_hash` pointer-advance 4-way FNV-1a determinism and sensitivity.
// - `having` binary search with empty, boundary, duplicate, and miss cases.

///|
test "perf86: same_pair detects all 60 slots and core inst_hash detects slots 0..<24" {
  let a = FixedArray::make(inst_size * 2, 0.0)
  let b = FixedArray::make(inst_size * 2, 0.0)
  for j in 0..<inst_size {
    let v = (j + 1).to_double() * 1.25
    a[j] = v
    b[inst_size + j] = v
  }
  assert_true(same_pair(a, 0, b, 1))
  let h_base = inst_hash(a, 0)
  assert_eq(h_base, inst_hash(b, 1))
  for j in 0..<inst_size {
    let orig = b[inst_size + j]
    b[inst_size + j] = orig + 0.5
    assert_false(same_pair(a, 0, b, 1))
    if j < 24 {
      assert_true(inst_hash(b, 1) != h_base)
    }
    b[inst_size + j] = orig
  }
  assert_true(same_pair(a, 0, b, 1))
}

///|
test "perf86: same_pieces matches across multiple 6-segment groups and detects tail diffs" {
  let a = FixedArray::make(inst_size * 4, 0.0)
  let b = FixedArray::make(inst_size * 4, 0.0)
  // Fill 15 segments starting at group 1 (seg_a = 1, seg_b = 1) across 3 instances.
  for s in 0..<15 {
    let grp = s / 6
    let rem = s % 6
    let off = (1 + grp) * inst_size + seg_slots[rem] * 4
    for c in 0..<4 {
      let v = (s * 4 + c + 1).to_double()
      a[off + c] = v
      b[off + c] = v
    }
  }
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 0, 15))
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 4, 9))
  // Mutate segment 14 (last segment in 3rd group).
  let last_off = (1 + 2) * inst_size + seg_slots[2] * 4 + 3
  b[last_off] = b[last_off] + 1.0
  assert_false(same_pieces(a, 1, 4, b, 1, 4, 0, 15))
  assert_true(same_pieces(a, 1, 4, b, 1, 4, 0, 14))
}

///|
test "perf86: having binary search handles empty, boundary, and unsorted probes" {
  let empty : FixedArray[Int64] = []
  let probe : FixedArray[Int64] = [10L, -5L, 42L, 0L, 100L, 42L]
  assert_eq(having(probe, empty), [])
  let sorted : FixedArray[Int64] = [-5L, 0L, 42L, 99L]
  assert_eq(having(probe, sorted), [1, 2, 3, 5])
  assert_eq(having(empty, sorted), [])
}
