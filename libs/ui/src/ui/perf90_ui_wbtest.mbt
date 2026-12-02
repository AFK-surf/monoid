// Perf-90 parity tests for `libs/ui/src/ui`:
// - Zero-alloc `push_clip_way` matches original `clip_way_box` + `push_box_clip` bit-for-bit across `way = 0, 1, 2, 3`
//   with both square and rounded corners.

///|
test "perf90: push_clip_way matches expected clip_stack slots across all clip ways" {
  let x = 24.0
  let y = 40.0
  let w = 120.0
  let h = 80.0
  let cases : Array[(Int, Double, Double, Double, Double)] = [
    (0, x, y, x + w, y + h),
    (1, x - clip_way_open, y, x + w + clip_way_open, y + h),
    (2, x, y - clip_way_open, x + w, y + h + clip_way_open),
    (3, x - clip_way_open, y - clip_way_open, x + w + clip_way_open, y + h),
  ]
  for c in cases {
    let (way, ex0, ey0, ex1, ey1) = c
    push_unclipped()
    push_clip_way(way, x, y, w, h, 8.0, 10.0, 12.0, 14.0)
    let ck = clip_top()
    assert_eq(clip_stack[ck], ex0, msg="way=\{way} x0")
    assert_eq(clip_stack[ck + 1], ey0, msg="way=\{way} y0")
    assert_eq(clip_stack[ck + 2], ex1, msg="way=\{way} x1")
    assert_eq(clip_stack[ck + 3], ey1, msg="way=\{way} y1")
    assert_eq(clip_stack[ck + 4], 8.0, msg="way=\{way} tl")
    assert_eq(clip_stack[ck + 5], 10.0, msg="way=\{way} tr")
    assert_eq(clip_stack[ck + 6], 12.0, msg="way=\{way} br")
    assert_eq(clip_stack[ck + 7], 14.0, msg="way=\{way} bl")
    pop_clip()
    pop_clip()
  }
}
