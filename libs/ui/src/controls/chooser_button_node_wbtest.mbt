// chooser_button_node height scaling with system font scale: 1.0x and 1.3x keep exact button_height,
// 2.0x grows with zero fixed_outgrown or squeeze_faults.

///|
test "chooser_button_node: 1.0x and 1.3x keep exact button_height; 2.0x scales height with zero fixed_outgrown or squeeze_faults" {
  let picked = @signals.signal("a")
  let t = @ui.Tester::new(fn(_c) {  }, w=600.0, h=200.0, platform=0)
  t.check_looks(false)
  @ui.set_view_app(
    fn(root) {
      root.row(Is(true)).lines_up(Is(Some(Start))).padding(Is((20.0, 20.0, 20.0, 20.0))) |> ignore
      chooser_button_node(
        root,
        fn() { "Choose model" },
        fn() { [("a", "Choose model"), ("b", "Other")] },
        fn() { picked.get() },
        fn(v) { picked.set(v) },
      )
      |> ignore
    },
    theme=ui_theme_now,
  )
  let h0 = button_height()
  t.draw()
  assert_eq(t.get(Button, label="Choose model").rect.3, h0, msg="1.0x height")
  assert_eq(t.fixed_outgrown(), [], msg="1.0x fixed_outgrown")
  assert_eq(t.squeeze_faults(), [], msg="1.0x squeeze_faults")
  t.set_font_scale(1.3)
  t.draw()
  assert_eq(t.get(Button, label="Choose model").rect.3, h0, msg="1.3x height")
  assert_eq(t.fixed_outgrown(), [], msg="1.3x fixed_outgrown")
  assert_eq(t.squeeze_faults(), [], msg="1.3x squeeze_faults")
  t.set_font_scale(2.0)
  t.draw()
  let h2 = t.get(Button, label="Choose model").rect.3
  assert_true(h2 > h0, msg="2.0x height grew: \{h2}")
  assert_eq(t.fixed_outgrown(), [], msg="2.0x fixed_outgrown")
  assert_eq(t.squeeze_faults(), [], msg="2.0x squeeze_faults")
}

///|
test "chooser_button_node: chevron stays locked to words and group stays centered through grow, reversal, and language snap" {
  let label = @signals.signal("Short")
  let picked = @signals.signal("a")
  let t = @ui.Tester::new(fn(_c) {  }, w=360.0, h=120.0, platform=0)
  t.check_looks(false)
  @ui.set_view_app(
    fn(root) {
      @ui.set_tree_theme(ui_theme_now)
      root.box(fn(col) {
        col.width(Is(Some(320.0))).padding(Is((20.0, 20.0, 20.0, 20.0))).lines_up(Is(Some(End))) |> ignore
        chooser_button_node(
          col,
          fn() { label.get() },
          fn() { [("a", "Short"), ("b", "Choose a much longer option"), ("c", "Mid")] },
          fn() { picked.get() },
          fn(v) { picked.set(v) },
        )
        |> ignore
      })
      |> ignore
    },
    theme=ui_theme_now,
  )
  t.draw()
  t.run_for(@ui.move_most_ms)
  // Hover so the ghost pill ground is visible and reshapes during label changes
  let btn0 = t.get(Button, label="Short").rect
  t.move_to(btn0.0 + btn0.2 / 2.0, btn0.1 + btn0.3 / 2.0)
  t.run_for(@ui.move_most_ms)

  let chevron_bounds = fn() -> (Double, Double) {
    let mut lo = 1.0e9
    let mut hi = -1.0e9
    for sh in t.drawn_shapes() {
      if sh.0 < lo {
        lo = sh.0
      }
      if sh.0 + sh.2 > hi {
        hi = sh.0 + sh.2
      }
    }
    (lo, hi)
  }
  let pill_rect = fn() -> (Double, Double, Double, Double, Int64) raise {
    let rs = t.drawn_rects().filter(fn(rc) { (rc.3 - button_height()).abs() < 0.5 })
    assert_true(rs.length() >= 1, msg="chooser hover ground not drawn")
    rs[0]
  }

  let w0 = t.rect_of("Short").unwrap()
  let (c0_lo, c0_hi) = chevron_bounds()
  let rest_gap = c0_lo - (w0.0 + w0.2)
  assert_true(rest_gap > 2.0 && c0_hi > c0_lo, msg="initial chevron gap invalid: \{rest_gap}")
  let p0 = pill_rect()
  let rest_cx_bias = (w0.0 + c0_hi) / 2.0 - (p0.0 + p0.2 / 2.0)

  // Grow: "Short" -> "Choose a much longer option"
  @view.transition(fn() { label.set("Choose a much longer option") })
  t.frame()
  let mut saw_mid_grow = false
  let mut last_w = p0.2
  for step in 0..<4 {
    if step > 0 {
      t.run_for(@ui.move_most_ms / 8.0)
    }
    let pill = pill_rect()
    if pill.2 > p0.2 + 4.0 && pill.2 < 220.0 {
      saw_mid_grow = true
    }
    last_w = pill.2
    let w = t.rect_of("Choose a much longer option").unwrap()
    let (c_lo, c_hi) = chevron_bounds()
    let gap = c_lo - (w.0 + w.2)
    assert_true(
      (gap - rest_gap).abs() <= 0.5,
      msg="grow step \{step}: chevron detached from words (gap=\{gap}, rest=\{rest_gap})",
    )
    let group_cx = (w.0 + c_hi) / 2.0
    let pill_cx = pill.0 + pill.2 / 2.0
    assert_true(
      ((group_cx - pill_cx) - rest_cx_bias).abs() <= 1.5,
      msg="grow step \{step}: chooser group drifted off center (group_cx=\{group_cx}, pill_cx=\{pill_cx})",
    )
  }
  assert_true(saw_mid_grow, msg="chooser pill did not animate during grow (w=\{last_w})")

  // Mid-flight reversal: -> "Mid"
  @view.transition(fn() { label.set("Mid") })
  t.frame()
  for step in 0..<6 {
    if step > 0 {
      t.run_for(@ui.move_most_ms / 8.0)
    }
    let pill = pill_rect()
    let w = t.rect_of("Mid").unwrap()
    let (c_lo, c_hi) = chevron_bounds()
    let gap = c_lo - (w.0 + w.2)
    assert_true(
      (gap - rest_gap).abs() <= 0.5,
      msg="reversal step \{step}: chevron detached from words (gap=\{gap}, rest=\{rest_gap})",
    )
    let group_cx = (w.0 + c_hi) / 2.0
    let pill_cx = pill.0 + pill.2 / 2.0
    assert_true(
      ((group_cx - pill_cx) - rest_cx_bias).abs() <= 1.5,
      msg="reversal step \{step}: chooser group drifted off center (group_cx=\{group_cx}, pill_cx=\{pill_cx})",
    )
  }
  t.run_for(@ui.move_most_ms)

  // Global language() switch snaps immediately on frame 0 without animating
  let prev_lang = language()
  @view.transition(fn() {
    set_language(Some(if prev_lang == "ja" { "en" } else { "ja" }))
    label.set("Choose a much longer option")
  })
  t.frame()
  let pill_f0 = pill_rect()
  t.run_for(@ui.move_most_ms)
  let pill_settled = pill_rect()
  set_language(Some(prev_lang))
  assert_true(
    (pill_f0.2 - pill_settled.2).abs() <= 0.5,
    msg="language switch did not snap chooser pill immediately: f0=\{pill_f0.2}, settled=\{pill_settled.2}",
  )
}
