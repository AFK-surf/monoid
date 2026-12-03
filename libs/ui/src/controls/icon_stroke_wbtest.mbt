///|
test "an icon's strokes and points both go as its size" {
  let near = fn(a : Double, b : Double) { (a - b).abs() < 1.0e-9 }
  // (a 16: its 2 stroke drawn 16/24 as wide, its points where its size puts them)
  let k = 16.0 / 24.0
  let shapes = icon_shapes([0.0, 2.0, 2.0, 4.0, 4.0, 20.0, 20.0], k, 0x000000FFL)
  assert_eq(shapes.length(), 1)
  let width = shapes[0].width
  let pts = shapes[0].outlines[0].0
  assert_true(near(width, 2.0 * k), msg="its stroke \{width}")
  assert_true(near(pts[2], 20.0 * k), msg="its points \{Repr(pts)}")
}

///|
test "download-ring arrow stays inside coming_ring and ring_shapes matches the 24-grid circle" {
  let data = icon_numbers("download-ring").unwrap()
  let mut i = 0
  let mut pts_seen = 0
  while i + 2 < data.length() {
    let w = data[i + 1]
    let n = data[i + 2].to_int()
    assert_eq(w, icon_stroke)
    for p in 0..<n {
      let x = data[i + 3 + 2 * p]
      let y = data[i + 4 + 2 * p]
      let dx = x - 12.0
      let dy = y - 12.0
      let dist = (dx * dx + dy * dy).sqrt()
      assert_true(dist <= 5.0, msg="download-ring vertex (\{x}, \{y}) collides with ring: dist=\{dist}")
      pts_seen += 1
    }
    i = i + 3 + 2 * n
  }
  assert_true(pts_seen >= 5, msg="expected shaft + head points, got \{pts_seen}")
  let size = 20.0
  let shapes = ring_shapes(size, 0.25, 0xFFFFFFFFL)
  assert_eq(shapes.length(), 2)
  let expected_w = icon_stroke * stroke_k(size / 24.0)
  assert_true((shapes[0].width - expected_w).abs() < 1.0e-9, msg="ring_shapes width \{shapes[0].width} != \{expected_w}")
  let pts = shapes[0].outlines[0].0
  let r0 = ((pts[0] - size / 2.0) * (pts[0] - size / 2.0) + (pts[1] - size / 2.0) * (pts[1] - size / 2.0)).sqrt()
  assert_true((r0 - coming_ring / 2.0 * size / 24.0).abs() < 1.0e-6, msg="ring_shapes radius \{r0}")
}
