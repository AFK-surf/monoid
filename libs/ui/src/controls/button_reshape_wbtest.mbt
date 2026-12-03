// A button whose words change goes to its new width over a Move, its words with it, not at once (the user,
// 2026-10-30: 按钮的变长应该也有过渡; 分享图片's 复制图片 to 已复制).

///|
/// The button's ground as drawn: its width (the rectangle as high as a button is).
fn button_ground_w(t : @ui.Tester) -> Double {
  let rs = t.drawn_rects().filter(fn(r) { (r.3 - button_height()).abs() < 0.5 })
  if rs.is_empty() {
    -1.0
  } else {
    rs[0].2
  }
}

///|
test "a button whose words change: its ground from the width it had to the new one, not at once" {
  let label = @signals.signal("复制图片")
  let t = @ui.Tester::new(fn(_c) {  })
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(ui_theme_now)
    root.box(fn(col) {
      col.padding(Is((40.0, 40.0, 40.0, 40.0))).lines_up(Is(Some(Start))) |> ignore
      button_node(col, fn() { label.get() }, fn() {  }, tone=Primary) |> ignore
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  let long = button_ground_w(t)
  label.set("已复制")
  t.frame()
  // as the move sets out, still near the width it had (not jumped at once); half way, between; at its end, the new one
  let start = button_ground_w(t)
  // (well on its way: no way takes less than a Move of nothing far)
  t.run_for(@ui.move_least_ms / 2.0)
  let mid = button_ground_w(t)
  t.run_for(@ui.move_most_ms)
  let short = button_ground_w(t)
  assert_true(short < long, msg="\{short} after, \{long} before")
  assert_true(start <= long && start > short + 0.5, msg="start \{start}, from \{long} to \{short}")
  assert_true(mid > short + 0.5 && mid < start - 0.5, msg="half way \{mid}, from \{start} to \{short}")
}

///|
/// Left edge of the first drawn icon shape inside a button (the leading icon's ink left edge).
fn button_icon_x(t : @ui.Tester) -> Double {
  let mut best = 1.0e9
  for s in t.drawn_shapes() {
    if s.0 < best {
      best = s.0
    }
  }
  best
}

///|
test "an icon button whose words change keeps its icon locked to its words on every reshape frame" {
  // Right-aligned button: shrinking and growing shifts both icon and words left/right by the full width delta.
  let label = @signals.signal("复制这张长图片")
  let t = @ui.Tester::new(fn(_c) {  })
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(ui_theme_now)
    root.box(fn(row) {
      row.row(Is(true)).padding(Is((40.0, 40.0, 40.0, 40.0))).width(Is(Some(400.0))) |> ignore
      row.box(fn(sp) { sp.grow(Is(1.0)) |> ignore }) |> ignore
      button_node(row, fn() { label.get() }, fn() {  }, tone=Primary, icon="copy") |> ignore
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  let rest_gap = t.rect_of("复制这张长图片").unwrap().0 - button_icon_x(t)
  assert_true(rest_gap > 10.0 && rest_gap < 40.0, msg="resting icon-to-words gap: \{rest_gap}")

  // Shrink: icon and words must stay locked at rest_gap on frame 1, midpoint, and rest.
  label.set("已复制")
  t.frame()
  let shrink_start_gap = t.rect_of("已复制").unwrap().0 - button_icon_x(t)
  assert_true((shrink_start_gap - rest_gap).abs() < 0.5, msg="shrink start gap drifted: \{shrink_start_gap} vs \{rest_gap}")
  t.run_for(@ui.move_least_ms / 2.0)
  let shrink_mid_gap = t.rect_of("已复制").unwrap().0 - button_icon_x(t)
  assert_true((shrink_mid_gap - rest_gap).abs() < 0.5, msg="shrink mid gap drifted: \{shrink_mid_gap} vs \{rest_gap}")
  t.run_for(@ui.move_most_ms)
  let shrink_end_gap = t.rect_of("已复制").unwrap().0 - button_icon_x(t)
  assert_true((shrink_end_gap - rest_gap).abs() < 0.5, msg="shrink end gap drifted: \{shrink_end_gap} vs \{rest_gap}")

  // Grow back: icon and words must still stay locked on frame 1, midpoint, and rest.
  label.set("复制这张长图片")
  t.frame()
  let grow_start_gap = t.rect_of("复制这张长图片").unwrap().0 - button_icon_x(t)
  assert_true((grow_start_gap - rest_gap).abs() < 0.5, msg="grow start gap drifted: \{grow_start_gap} vs \{rest_gap}")
  t.run_for(@ui.move_least_ms / 2.0)
  let grow_mid_gap = t.rect_of("复制这张长图片").unwrap().0 - button_icon_x(t)
  assert_true((grow_mid_gap - rest_gap).abs() < 0.5, msg="grow mid gap drifted: \{grow_mid_gap} vs \{rest_gap}")
  t.run_for(@ui.move_most_ms)
  let grow_end_gap = t.rect_of("复制这张长图片").unwrap().0 - button_icon_x(t)
  assert_true((grow_end_gap - rest_gap).abs() < 0.5, msg="grow end gap drifted: \{grow_end_gap} vs \{rest_gap}")
}

///|
/// Left edge of the drawn stroke lines (e.g. a button's leading done tick).
fn button_line_x(t : @ui.Tester) -> Double {
  let mut best = 1.0e9
  for l in t.drawn_lines() {
    if l.0 < best {
      best = l.0
    }
    if l.2 < best {
      best = l.2
    }
  }
  best
}

///|
test "a done button without static icon keeps its tick locked to its words on every reshape frame" {
  // Right-aligned button without a static icon: while its leading tick room is mounted (`done=true`), changing its
  // label shifts both tick and words together instead of teleporting the tick across the label.
  let label = @signals.signal("已发布到云端")
  let t = @ui.Tester::new(fn(_c) {  })
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(ui_theme_now)
    root.box(fn(row) {
      row.row(Is(true)).padding(Is((40.0, 40.0, 40.0, 40.0))).width(Is(Some(400.0))) |> ignore
      row.box(fn(sp) { sp.grow(Is(1.0)) |> ignore }) |> ignore
      button_node(row, fn() { label.get() }, fn() {  }, tone=Primary, done=fn() { true }) |> ignore
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  let rest_gap = t.rect_of("已发布到云端").unwrap().0 - button_line_x(t)
  assert_true(rest_gap > 10.0 && rest_gap < 40.0, msg="resting tick-to-words gap: \{rest_gap}")

  label.set("已发布")
  t.frame()
  let shrink_start_gap = t.rect_of("已发布").unwrap().0 - button_line_x(t)
  assert_true((shrink_start_gap - rest_gap).abs() < 0.5, msg="done shrink start gap drifted: \{shrink_start_gap} vs \{rest_gap}")
  t.run_for(@ui.move_least_ms / 2.0)
  let shrink_mid_gap = t.rect_of("已发布").unwrap().0 - button_line_x(t)
  assert_true((shrink_mid_gap - rest_gap).abs() < 0.5, msg="done shrink mid gap drifted: \{shrink_mid_gap} vs \{rest_gap}")
  t.run_for(@ui.move_most_ms)
  let shrink_end_gap = t.rect_of("已发布").unwrap().0 - button_line_x(t)
  assert_true((shrink_end_gap - rest_gap).abs() < 0.5, msg="done shrink end gap drifted: \{shrink_end_gap} vs \{rest_gap}")

  label.set("已发布到云端")
  t.frame()
  let grow_start_gap = t.rect_of("已发布到云端").unwrap().0 - button_line_x(t)
  assert_true((grow_start_gap - rest_gap).abs() < 0.5, msg="done grow start gap drifted: \{grow_start_gap} vs \{rest_gap}")
  t.run_for(@ui.move_least_ms / 2.0)
  let grow_mid_gap = t.rect_of("已发布到云端").unwrap().0 - button_line_x(t)
  assert_true((grow_mid_gap - rest_gap).abs() < 0.5, msg="done grow mid gap drifted: \{grow_mid_gap} vs \{rest_gap}")
  t.run_for(@ui.move_most_ms)
  let grow_end_gap = t.rect_of("已发布到云端").unwrap().0 - button_line_x(t)
  assert_true((grow_end_gap - rest_gap).abs() < 0.5, msg="done grow end gap drifted: \{grow_end_gap} vs \{rest_gap}")
}
