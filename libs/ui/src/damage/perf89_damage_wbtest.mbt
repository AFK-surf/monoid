// Perf-89 parity tests for `libs/ui/src/damage/damage.mbt`:
// - 8-way unrolled `inst_hash` matches the 4-way reference bit-for-bit and detects every
//   single-slot mutation across all 60 slots plus adjacent lane swaps.
// - Pointer-advance `Damage::units_of` matches reference across empty, plain, single-header,
//   multi-header, consecutive-header, and trailing-header frames.
// - Pointer-advance `pieces_from` matches reference across count=0, none, all, trailing,
//   and non-trailing kind-12 instances.

///|
fn perf89_ref_inst_hash(a : FixedArray[Double], k : Int) -> Int64 {
  let o = k * inst_size
  let prime = 1099511628211L
  let mut h0 = -3750763034362895579L
  let mut h1 = -3750763034362895579L ^ 0x9e3779b97f4a7c15L
  let mut h2 = -3750763034362895579L ^ 0x517cc1b727220a95L
  let mut h3 = -3750763034362895579L ^ 0x2545f4914f6cdd1dL
  let end = o + inst_size
  let mut p = o
  while p + 3 < end {
    h0 = (h0 ^ a[p].reinterpret_as_int64()) * prime
    h1 = (h1 ^ a[p + 1].reinterpret_as_int64()) * prime
    h2 = (h2 ^ a[p + 2].reinterpret_as_int64()) * prime
    h3 = (h3 ^ a[p + 3].reinterpret_as_int64()) * prime
    p = p + 4
  }
  while p < end {
    h0 = (h0 ^ a[p].reinterpret_as_int64()) * prime
    p = p + 1
  }
  let mut h = (h0 ^ h1) * prime
  h = (h ^ h2) * prime
  (h ^ h3) * prime
}

///|
test "perf89: 8-way inst_hash matches 4-way reference bit-for-bit and detects every slot mutation" {
  let a = FixedArray::make(3 * inst_size, 0.0)
  for k in 0..<3 {
    for j in 0..<inst_size {
      a[k * inst_size + j] = (k * 100 + j).to_double() * 1.375 - 12.5
    }
    assert_eq(inst_hash(a, k), perf89_ref_inst_hash(a, k), msg="instance \{k} hash mismatch")
  }
  let base_h = inst_hash(a, 1)
  for j in 0..<inst_size {
    let b = a.copy()
    b[inst_size + j] = b[inst_size + j] + 0.000125
    let h = inst_hash(b, 1)
    assert_eq(h, perf89_ref_inst_hash(b, 1), msg="mutated slot \{j} hash mismatch")
    assert_true(h != base_h, msg="mutated slot \{j} did not change inst_hash")
  }
  // Swapping adjacent slots across lane boundaries must also change hash and match reference.
  let c = a.copy()
  let tmp = c[inst_size + 3]
  c[inst_size + 3] = c[inst_size + 4]
  c[inst_size + 4] = tmp
  assert_eq(inst_hash(c, 1), perf89_ref_inst_hash(c, 1))
  assert_true(inst_hash(c, 1) != base_h)
}

///|
test "perf89: pointer-advance units_of matches reference across header layouts" {
  let d = Damage::new()
  // Empty frame.
  let empty = FixedArray::make(0, 0.0)
  d.heads_at.clear()
  let (_, n0) = d.units_of(empty, 0)
  assert_eq(n0, 0)
  assert_eq(d.heads_at.length(), 0)

  // Layout: [0: normal, 1: normal, 2: header(span=3 -> skips 3,4), 5: header(span=1), 6: normal, 7: header(span=2 -> skips 8)]
  let count = 9
  let inst = FixedArray::make(count * inst_size, 0.0)
  for k in 0..<count {
    inst[k * inst_size] = k.to_double()
    inst[k * inst_size + 5] = 0.0
  }
  inst[2 * inst_size + 5] = 13.0
  inst[2 * inst_size + 14] = 3.0
  inst[5 * inst_size + 5] = 13.0
  inst[5 * inst_size + 14] = 1.0
  inst[7 * inst_size + 5] = 13.0
  inst[7 * inst_size + 14] = 2.0

  d.heads_at.clear()
  let (u, n) = d.units_of(inst, count)
  // Expected kept unit slots: original indices [0, 1, 2, 5, 6, 7] => 6 units.
  assert_eq(n, 6)
  let expected_x = [0.0, 1.0, 2.0, 5.0, 6.0, 7.0]
  for i in 0..<n {
    assert_eq(u[i * inst_size], expected_x[i], msg="unit \{i} x mismatch")
  }
  assert_eq(d.heads_at, [(2, 2), (5, 3), (7, 5)])
}

///|
test "perf89: pointer-advance pieces_from matches reference across edge layouts" {
  assert_eq(pieces_from(FixedArray::make(0, 0.0), 0), 0)

  let a = FixedArray::make(5 * inst_size, 0.0)
  // No kind-12 instances.
  assert_eq(pieces_from(a, 5), 5)

  // Trailing 2 kind-12 instances.
  a[3 * inst_size + 5] = 12.0
  a[4 * inst_size + 5] = 12.0
  assert_eq(pieces_from(a, 5), 3)

  // Non-trailing kind-12 at index 0 must not be crossed past non-12 index 2.
  a[0 * inst_size + 5] = 12.0
  assert_eq(pieces_from(a, 5), 3)

  // All kind-12 instances.
  a[1 * inst_size + 5] = 12.0
  a[2 * inst_size + 5] = 12.0
  assert_eq(pieces_from(a, 5), 0)
}
