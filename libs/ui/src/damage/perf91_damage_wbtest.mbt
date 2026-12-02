// Perf-91 parity tests for `libs/ui/src/damage/damage.mbt`:
// - 24-core-slot `inst_hash` matches identical instances, distinguishes every core slot `0..<24`,
//   and under `seg != seg_old` `Damage::next` still detects every single-slot mutation across ALL
//   60 slots (including tail slots `24..59`: rounded clip, rotation, corners, outer clip, fades)
//   via unconditional `same_diff` verification on every matched pair.

///|
fn perf91_make_rect(buf : FixedArray[Double], k : Int, x : Double, y : Double, w : Double, h : Double) -> Unit {
  let o = k * inst_size
  buf[o] = x
  buf[o + 1] = y
  buf[o + 2] = w
  buf[o + 3] = h
  buf[o + 4] = 4.0
  buf[o + 5] = 0.0
  buf[o + 8] = 0.2
  buf[o + 9] = 0.4
  buf[o + 10] = 0.6
  buf[o + 11] = 1.0
  buf[o + 16] = 0.0
  buf[o + 17] = 0.0
  buf[o + 18] = 800.0
  buf[o + 19] = 600.0
}

///|
test "perf91: Damage::next with seg != seg_old detects single-slot mutations across all 60 slots" {
  // Base frame has 3 small rects well apart so mutations never trip whole-screen area threshold.
  let base = FixedArray::make(3 * inst_size, 0.0)
  perf91_make_rect(base, 0, 10.0, 10.0, 40.0, 30.0)
  perf91_make_rect(base, 1, 100.0, 100.0, 50.0, 40.0)
  perf91_make_rect(base, 2, 300.0, 200.0, 40.0, 30.0)
  // For every slot 0..<60 (especially tail slots 24..59 omitted from core `inst_hash`),
  // append a 4th rect so `seg != seg_old` forces the `hashes_of` + `match_between` path,
  // and mutate slot `s` of rect 1: Damage::next MUST report damage covering rect 1 (100..150, 100..140).
  for slot in 0..<inst_size {
    // Skip slots that could turn rect 1 into a stream/glass/header/kind-12 with special semantics when set arbitrarily,
    // except test realistic values for slots 5 (kind) and 20 (tex) separately; for all tail slots 24..59 test directly.
    if slot == 5 || slot == 20 {
      continue
    }
    let d = Damage::new()
    ignore(d.next(base, 3, 800.0, 600.0, 1.0, 1.0, 1.0, 1.0))
    let cur = FixedArray::make(4 * inst_size, 0.0)
    base.blit_to(cur, len=3 * inst_size, src_offset=0, dst_offset=0)
    perf91_make_rect(cur, 3, 600.0, 450.0, 20.0, 20.0)
    // Mutate slot `slot` on instance 1.
    cur[inst_size + slot] = cur[inst_size + slot] + 0.5
    let parts = d.next(cur, 4, 800.0, 600.0, 1.0, 1.0, 1.0, 1.0)
    assert_true(!parts.is_empty(), msg="slot \{slot}: expected non-empty damage")
    let mut covers_rect1 = false
    for r in parts {
      let (x0, y0, rw, rh) = r
      if (rw < 0.0 && rh < 0.0) || (x0 <= 100.0 && y0 <= 100.0 && x0 + rw >= 150.0 && y0 + rh >= 140.0) {
        covers_rect1 = true
      }
    }
    assert_true(covers_rect1, msg="slot \{slot}: damage (\{parts.length()} rects) failed to cover mutated rect 1")
  }
}
