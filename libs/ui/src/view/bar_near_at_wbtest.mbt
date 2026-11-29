// Unit tests for `Tree::bar_near_at` via `bar_cols` + `drawn_one`:
// verifies nested columns, overlapping stacked columns, hidden (`out`) columns, and `in_use(false)` columns.

///|
test "bar_near_at: nested and overlapping columns pick top drawn hit, skipping out and pressless" {
  let show_overlay = @signals.signal(false, same=fn(a, b) { a == b })
  let overlay_presses = @signals.signal(true, same=fn(a, b) { a == b })
  let outer_near = Ref(false)
  let inner_near = Ref(false)
  let overlay_near = Ref(false)

  let t = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore

    // Base outer column (0..200, 0..200), bar_near=16 along x in [184, 200)
    root.box(fn(outer) {
      outer.width(Is(Some(200.0))).height(Is(Some(200.0))) |> ignore
      outer.reacts(fn() { outer.bar_near(16.0) }, fn(v) { outer_near.val = v })
      // Nested inner column (0..120, 0..100), bar_near=16 along x in [104, 120)
      outer.box(fn(inner) {
        inner.width(Is(Some(120.0))).height(Is(Some(100.0))) |> ignore
        inner.reacts(fn() { inner.bar_near(16.0) }, fn(v) { inner_near.val = v })
      })
      |> ignore
    })
    |> ignore

    // Overlapping upper column (0..200, 0..200) drawn after outer
    root.show(fn() { show_overlay.get() }, at_once=true, fn(ov) {
      ov.over(Is(true), edges=(Some(0.0), None, None, Some(0.0))) |> ignore
      ov.width(Is(Some(200.0))).height(Is(Some(200.0))) |> ignore
      ov.presses(By(fn() { overlay_presses.get() })) |> ignore
      ov.reacts(fn() { ov.bar_near(16.0) }, fn(v) { overlay_near.val = v })
    })
  })

  t.frame(300.0, 200.0, now=10.0) |> ignore

  // Pointer near inner's right edge (x=112, y=50): inner wins over outer.
  t.point_at(112.0, 50.0)
  t.frame(300.0, 200.0, now=20.0) |> ignore
  assert_true(inner_near.val, msg="nested inner column should match its bar_near edge")
  assert_false(outer_near.val, msg="outer column should not match when pointer is in inner")
  assert_false(overlay_near.val)

  // Pointer inside inner but outside inner's edge (x=50, y=50): neither matches.
  t.point_at(50.0, 50.0)
  t.frame(300.0, 200.0, now=30.0) |> ignore
  assert_false(inner_near.val)
  assert_false(outer_near.val)

  // Pointer near outer's right edge (x=192, y=50) while overlay is hidden (out): outer matches.
  t.point_at(192.0, 50.0)
  t.frame(300.0, 200.0, now=40.0) |> ignore
  assert_true(outer_near.val, msg="outer column should match when overlay is out")
  assert_false(inner_near.val)
  assert_false(overlay_near.val)

  // Show overlapping upper column: upper drawn-order column wins at x=192, y=50.
  show_overlay.set(true)
  t.frame(300.0, 200.0, now=50.0) |> ignore
  assert_true(overlay_near.val, msg="overlapping upper column should win by draw order")
  assert_false(outer_near.val, msg="lower column should yield to upper overlapping column")

  // Disable upper column (`presses(false)` -> inert/pressless): falls through to outer column.
  overlay_presses.set(false)
  t.frame(300.0, 200.0, now=60.0) |> ignore
  assert_false(overlay_near.val, msg="pressless overlay should be skipped")
  assert_true(outer_near.val, msg="outer column should regain hit when overlay is pressless")

  // Hide overlay again (while overlay_near is false): outer still matches cleanly.
  show_overlay.set(false)
  overlay_presses.set(true)
  t.frame(300.0, 200.0, now=70.0) |> ignore
  assert_false(overlay_near.val)
  assert_true(outer_near.val)

  t.dispose()
}

///|
test "bar_near_at: full-width across scroller inside vertical column never shadows right edge off its foot" {
  let show_overlay = @signals.signal(false, same=fn(a, b) { a == b })
  let vert_near = Ref(false)
  let across_near = Ref(false)
  let overlay_near = Ref(false)

  let t = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore
    // Outer vertical list (0..300, 0..200), right edge [284, 300)
    root.box(fn(vert) {
      vert.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore
      vert.reacts(fn() { vert.bar_near(16.0) }, fn(v) { vert_near.val = v })
      // Inner full-width horizontal table scroller (0..300, 0..100), foot edge [84, 100)
      vert.box(fn(across) {
        across.width(Is(Some(300.0))).height(Is(Some(100.0))) |> ignore
        across.reacts(fn() { across.bar_near(16.0, across=true) }, fn(v) { across_near.val = v })
      })
      |> ignore
    })
    |> ignore
    // Upper vertical overlay drawn over the horizontal scroller (0..300, 0..200)
    root.show(fn() { show_overlay.get() }, at_once=true, fn(ov) {
      ov.over(Is(true), edges=(Some(0.0), None, None, Some(0.0))) |> ignore
      ov.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore
      ov.reacts(fn() { ov.bar_near(16.0) }, fn(v) { overlay_near.val = v })
    })
  })

  t.frame(300.0, 200.0, now=10.0) |> ignore

  // Right edge over the middle of the horizontal scroller: vertical scrollbar still wakes.
  t.point_at(292.0, 50.0)
  t.frame(300.0, 200.0, now=20.0) |> ignore
  assert_true(vert_near.val, msg="vertical bar_near must not be shadowed by full-width across scroller")
  assert_false(across_near.val)

  // Foot edge of the horizontal scroller: horizontal bar wakes.
  t.point_at(150.0, 92.0)
  t.frame(300.0, 200.0, now=30.0) |> ignore
  assert_true(across_near.val, msg="across bar_near should wake on its foot")
  assert_false(vert_near.val)

  // Upper vertical overlay covers the horizontal scroller: horizontal foot must not leak through.
  show_overlay.set(true)
  t.frame(300.0, 200.0, now=40.0) |> ignore
  assert_false(across_near.val, msg="upper vertical overlay must occlude lower across foot")
  assert_false(overlay_near.val)

  t.dispose()
}

///|
test "bar_near_at: sibling upper across overlay still occludes lower vertical right edge" {
  let vert_near = Ref(false)
  let across_near = Ref(false)

  let t = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore
    // Lower vertical list (0..300, 0..200), right edge [284, 300)
    root.box(fn(vert) {
      vert.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore
      vert.reacts(fn() { vert.bar_near(16.0) }, fn(v) { vert_near.val = v })
    })
    |> ignore
    // Sibling upper horizontal overlay (0..300, 0..100), foot edge [84, 100) — NOT a descendant of `vert`
    root.box(fn(ov_h) {
      ov_h.over(Is(true), edges=(Some(0.0), Some(0.0), None, None)) |> ignore
      ov_h.width(Is(Some(300.0))).height(Is(Some(100.0))) |> ignore
      ov_h.reacts(fn() { ov_h.bar_near(16.0, across=true) }, fn(v) { across_near.val = v })
    })
    |> ignore
  })

  t.frame(300.0, 200.0, now=10.0) |> ignore

  // Pointer at lower vertical's right edge under sibling horizontal overlay (off overlay's foot): occluded.
  t.point_at(292.0, 50.0)
  t.frame(300.0, 200.0, now=20.0) |> ignore
  assert_false(vert_near.val, msg="sibling across overlay must still occlude lower vertical right edge")
  assert_false(across_near.val)

  // Pointer on the sibling horizontal overlay's foot at the right corner: upper overlay's across bar wins.
  t.point_at(292.0, 92.0)
  t.frame(300.0, 200.0, now=25.0) |> ignore
  assert_true(across_near.val, msg="sibling across overlay should wake on its foot")
  assert_false(vert_near.val)

  // Pointer below the overlay at vertical's right edge: vertical bar wakes normally.
  t.point_at(292.0, 150.0)
  t.frame(300.0, 200.0, now=30.0) |> ignore
  assert_true(vert_near.val, msg="vertical right edge outside sibling overlay should wake")
  assert_false(across_near.val)

  t.dispose()
}
