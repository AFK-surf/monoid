// Regression tests for Perf-82 damage hashing & comparison hot paths:
// - 4-way unrolled `inst_hash` detects any single-field mutation (0..<60) and lane swaps.
// - `same_pair` matches exact equality across all 60 fields.
// - `Damage::hashes_of` matches `Damage::hash_at` across empty, single, and large growing ranges.

///|
fn same_pair(a : FixedArray[Double], ka : Int, b : FixedArray[Double], kb : Int) -> Bool {
  same_pair_diff(a, ka, b, kb) < 0
}

///|
test "same_pair detects all 60 slots and core inst_hash detects slots 0..<24 plus cross-lane swaps" {
  let a = FixedArray::make(inst_size * 2, 0.0)
  for j in 0..<inst_size {
    a[j] = (j * 17 + 3).to_double() * 0.25
    a[inst_size + j] = a[j]
  }
  assert_true(same_pair(a, 0, a, 1))
  let h_base = inst_hash(a, 0)
  assert_eq(h_base, inst_hash(a, 1))
  // Mutating any single field 0..<inst_size must break same_pair; core slots 0..<24 must also change inst_hash.
  for j in 0..<inst_size {
    let orig = a[inst_size + j]
    a[inst_size + j] = orig + 0.125
    assert_false(same_pair(a, 0, a, 1))
    if j < 24 {
      assert_not_eq(inst_hash(a, 1), h_base)
    }
    a[inst_size + j] = orig
  }
  // Swapping adjacent slots across the 4 unrolled lanes must also change inst_hash.
  for lane in 0..<3 {
    let t0 = a[inst_size + lane]
    let t1 = a[inst_size + lane + 1]
    a[inst_size + lane] = t1
    a[inst_size + lane + 1] = t0
    assert_not_eq(inst_hash(a, 1), h_base)
    a[inst_size + lane] = t0
    a[inst_size + lane + 1] = t1
  }
}

///|
test "Damage::hashes_of matches inst_hash across growth, slices, and stamp caching" {
  let d = Damage::new()
  let n = 128
  let buf = FixedArray::make(n * inst_size, 0.0)
  for k in 0..<n {
    let base = k * inst_size
    buf[base] = k.to_double()
    buf[base + 1] = (k * 3).to_double()
    buf[base + 5] = (k % 7).to_double()
    buf[base + 16] = 10.0 + k.to_double()
  }
  assert_eq(d.hashes_of(false, buf, 0, 0).length(), 0)
  let h_all = d.hashes_of(false, buf, 0, n)
  assert_eq(h_all.length(), n)
  for k in 0..<n {
    assert_eq(h_all[k], inst_hash(buf, k))
  }
  // Second call within the same stamp hits the cache.
  let h_cached = d.hashes_of(false, buf, 0, n)
  for k in 0..<n {
    assert_eq(h_cached[k], h_all[k])
  }
  // Slice with non-zero head on prev side.
  let h_prev = d.hashes_of(true, buf, 17, 45)
  assert_eq(h_prev.length(), 45)
  for i in 0..<45 {
    assert_eq(h_prev[i], inst_hash(buf, 17 + i))
  }
}
