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
/// Left edge of the drawn icon shapes (e.g. a button's leading icon).
fn button_icon_x(t : @ui.Tester) -> Double {
  let mut best = 1.0e9
  for sh in t.drawn_shapes() {
    if sh.0 < best {
      best = sh.0
    }
  }
  best
}

///|
/// Left edge of the drawn stroke lines (e.g. a button's leading spinner or done tick).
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
/// Left edge of whichever leading mark is drawn (shape icon or stroke spinner/tick).
fn button_mark_x(t : @ui.Tester) -> Double {
  dmin(button_icon_x(t), button_line_x(t))
}

///|
/// True when `x` lies strictly between `a` and `b` (proving a mid-frame glide rather than snapping to either end).
fn strictly_between(x : Double, a : Double, b : Double) -> Bool {
  let lo = dmin(a, b)
  let hi = dmax(a, b)
  x > lo + 0.5 && x < hi - 0.5
}

///|
test "an icon button whose words change keeps its icon locked to its words on every reshape frame" {
  // Right-aligned button: shrinking or growing its label shifts both the leading icon and words horizontally.
  // Both must glide together (never teleporting the icon across or away from its label).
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
  let words_long_x = t.rect_of("复制这张长图片").unwrap().0
  let rest_gap = words_long_x - button_icon_x(t)
  assert_true(rest_gap > 10.0, msg="resting icon-to-words gap: \{rest_gap}")

  // Shrink: "复制这张长图片" -> "已复制"
  label.set("已复制")
  t.frame()
  let g0 = t.rect_of("已复制").unwrap().0 - button_icon_x(t)
  assert_true((g0 - rest_gap).abs() < 1.0, msg="shrink start gap drifted: \{g0} vs \{rest_gap}")
  let mut mid_wx = words_long_x
  for step in 0..<10 {
    t.run_for(@ui.move_most_ms / 10.0)
    let wx = t.rect_of("已复制").unwrap().0
    let ix = button_icon_x(t)
    let g = wx - ix
    assert_true((g - rest_gap).abs() < 1.0, msg="shrink frame gap drifted: \{g} vs \{rest_gap} (wx=\{wx}, ix=\{ix})")
    if step == 1 {
      mid_wx = wx
    }
  }
  t.run_for(@ui.move_most_ms)
  let words_short_x = t.rect_of("已复制").unwrap().0
  assert_true(words_short_x > words_long_x + 20.0, msg="expected right-aligned shrink to shift words right")
  assert_true(
    strictly_between(mid_wx, words_long_x, words_short_x),
    msg="shrink must glide, not teleport: start=\{words_long_x}, mid=\{mid_wx}, end=\{words_short_x}",
  )
  let g_end = words_short_x - button_icon_x(t)
  assert_true((g_end - rest_gap).abs() < 1.0, msg="shrink end gap drifted: \{g_end} vs \{rest_gap}")

  // Grow back: "已复制" -> "复制这张长图片"
  label.set("复制这张长图片")
  t.frame()
  let g1 = t.rect_of("复制这张长图片").unwrap().0 - button_icon_x(t)
  assert_true((g1 - rest_gap).abs() < 1.0, msg="grow start gap drifted: \{g1} vs \{rest_gap}")
  let mut grow_mid_wx = words_short_x
  for step in 0..<10 {
    t.run_for(@ui.move_most_ms / 10.0)
    let wx = t.rect_of("复制这张长图片").unwrap().0
    let ix = button_icon_x(t)
    let g = wx - ix
    assert_true((g - rest_gap).abs() < 1.0, msg="grow frame gap drifted: \{g} vs \{rest_gap} (wx=\{wx}, ix=\{ix})")
    if step == 1 {
      grow_mid_wx = wx
    }
  }
  t.run_for(@ui.move_most_ms)
  assert_true(
    strictly_between(grow_mid_wx, words_short_x, words_long_x),
    msg="grow must glide, not teleport: start=\{words_short_x}, mid=\{grow_mid_wx}, end=\{words_long_x}",
  )
}

///|
test "a done button without static icon keeps its tick locked to its words on every reshape frame" {
  // Right-aligned button without a static icon (`icon == ""`): while done is open, changing its label shifts both the
  // conditional leading tick room and words together on every reshape frame.
  let label = @signals.signal("已保存到本地工作区")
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
  let words_long_x = t.rect_of("已保存到本地工作区").unwrap().0
  let rest_gap = words_long_x - button_line_x(t)
  assert_true(rest_gap > 10.0, msg="resting done-tick-to-words gap: \{rest_gap}")

  // Shrink: "已保存到本地工作区" -> "已完成"
  label.set("已完成")
  t.frame()
  let g0 = t.rect_of("已完成").unwrap().0 - button_line_x(t)
  assert_true((g0 - rest_gap).abs() < 1.0, msg="done shrink start gap drifted: \{g0} vs \{rest_gap}")
  let mut mid_wx = words_long_x
  for step in 0..<10 {
    t.run_for(@ui.move_most_ms / 10.0)
    let wx = t.rect_of("已完成").unwrap().0
    let lx = button_line_x(t)
    let g = wx - lx
    assert_true((g - rest_gap).abs() < 1.0, msg="done shrink frame gap drifted: \{g} vs \{rest_gap} (wx=\{wx}, lx=\{lx})")
    if step == 1 {
      mid_wx = wx
    }
  }
  t.run_for(@ui.move_most_ms)
  let words_short_x = t.rect_of("已完成").unwrap().0
  assert_true(
    strictly_between(mid_wx, words_long_x, words_short_x),
    msg="done shrink must glide, not teleport: start=\{words_long_x}, mid=\{mid_wx}, end=\{words_short_x}",
  )

  // Grow back: "已完成" -> "已保存到本地工作区"
  label.set("已保存到本地工作区")
  t.frame()
  let g1 = t.rect_of("已保存到本地工作区").unwrap().0 - button_line_x(t)
  assert_true((g1 - rest_gap).abs() < 1.0, msg="done grow start gap drifted: \{g1} vs \{rest_gap}")
  for _ in 0..<10 {
    t.run_for(@ui.move_most_ms / 10.0)
    let wx = t.rect_of("已保存到本地工作区").unwrap().0
    let lx = button_line_x(t)
    let g = wx - lx
    assert_true((g - rest_gap).abs() < 1.0, msg="done grow frame gap drifted: \{g} vs \{rest_gap} (wx=\{wx}, lx=\{lx})")
  }
}

///|
test "a button switching words and busy together keeps its new spinner attached to its words" {
  // Right-aligned button without a static icon: toggling `busy` in the same batch as a label change (shrink or grow)
  // mounts the spinner room on that tick. Because `lead` wraps both room and words, the new spinner rides the same
  // reshape glide and never crosses over or detaches from its words.
  let cases = [
    ("shrink+busy-on", false, "发布到云端吧", "发布中", true),
    ("grow+busy-on", false, "发布", "正在发布到云端", true),
    ("shrink+busy-off", true, "正在发布到云端", "已发布", false),
  ]
  for c in cases {
    let (name, busy0, from, to, busy1) = c
    let label = @signals.signal(from)
    let busy = @signals.signal(busy0)
    let t = @ui.Tester::new(fn(_c) {  })
    t.check_looks(false)
    @ui.set_view_app(fn(root) {
      @ui.set_tree_theme(ui_theme_now)
      root.box(fn(row) {
        row.row(Is(true)).padding(Is((40.0, 40.0, 40.0, 40.0))).width(Is(Some(400.0))) |> ignore
        row.box(fn(sp) { sp.grow(Is(1.0)) |> ignore }) |> ignore
        button_node(row, fn() { label.get() }, fn() {  }, tone=Primary, busy=fn() { busy.get() }) |> ignore
      })
      |> ignore
    })
    t.draw()
    t.run_for(@ui.move_most_ms)
    let start_wx = t.rect_of(from).unwrap().0
    @signals.start_batch()
    {
      label.set(to)
      busy.set(busy1)
    }
    @signals.end_batch()
    t.frame()
    let mut mid_wx = start_wx
    let mut saw_mark = false
    for step in 0..<10 {
      if step > 0 {
        t.run_for(@ui.move_most_ms / 10.0)
      }
      let wx = t.rect_of(to).unwrap().0
      if step == 2 {
        mid_wx = wx
      }
      let mx = button_mark_x(t)
      if mx < 1.0e8 {
        saw_mark = true
        let gap = wx - mx
        // Spinner sits strictly left of words (never overlapping/negative) and within its open slot width (~22pt).
        assert_true(
          gap >= 0.0 && gap <= button_icon + 12.0,
          msg="\{name} step \{step}: spinner detached or overlapped words (gap=\{gap}, wx=\{wx}, mx=\{mx})",
        )
      }
    }
    t.run_for(@ui.move_most_ms)
    let end_wx = t.rect_of(to).unwrap().0
    assert_true(saw_mark, msg="\{name}: expected to observe spinner strokes during transition")
    assert_true(
      strictly_between(mid_wx, start_wx, end_wx),
      msg="\{name}: expected glide, not teleport (start=\{start_wx}, mid=\{mid_wx}, end=\{end_wx})",
    )
  }
}

///|
test "button_node with across and ends_give centers icon and words cleanly within the button" {
  let t = @ui.Tester::new(fn(_c) {  }, w=320.0, h=200.0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(ui_theme_now)
    root.box(fn(col) {
      col.width(Is(Some(300.0))).padding(Is((10.0, 10.0, 10.0, 10.0))).gap(Is(12.0)) |> ignore
      button_node(col, fn() { "继续执行" }, fn() {  }, tone=Primary, icon="share", across=true) |> ignore
      col.box(fn(row) {
        row.row(Is(true)).width(Is(Some(220.0))).gap(Is(8.0)).lends(ends_give_lent, true) |> ignore
        button_node(row, fn() { "保存到相册" }, fn() {  }, tone=Primary, icon="download") |> ignore
        button_node(row, fn() { "取消" }, fn() {  }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let across_btn = t.get(Button, label="继续执行").rect
  let across_w = t.rect_of("继续执行").unwrap()
  assert_eq(across_btn.2, 280.0)
  assert_true(across_w.0 > across_btn.0 + 40.0 && across_w.0 + across_w.2 < across_btn.0 + across_btn.2 - 40.0)
  let save_btn = t.get(Button, label="保存到相册").rect
  let save_w = t.rect_of("保存到相册").unwrap()
  assert_true(save_w.0 >= save_btn.0 && save_w.0 + save_w.2 <= save_btn.0 + save_btn.2 + 0.5)
  assert_eq(t.audit(), [])
}


///|
test "button_node keeps content centered inside its drawn pill on every frame across alignments" {
  let layouts : Array[(String, @view.Along, Bool)] = [
    ("right", End, false),
    ("left", Start, false),
    ("center", Middle, false),
    ("across", Start, true),
  ]
  for lay in layouts {
    let (name, align, across) = lay
    let label = @signals.signal("复制这张长图片")
    let t = @ui.Tester::new(fn(_c) {  }, w=400.0, h=140.0)
    t.check_looks(false)
    @ui.set_view_app(fn(root) {
      @ui.set_tree_theme(ui_theme_now)
      root.box(fn(col) {
        col.width(Is(Some(360.0))).padding(Is((20.0, 20.0, 20.0, 20.0))).lines_up(Is(Some(align))) |> ignore
        button_node(col, fn() { label.get() }, fn() {  }, tone=Primary, icon="copy", across~) |> ignore
      })
      |> ignore
    })
    t.draw()
    t.run_for(@ui.move_most_ms)
    label.set("已复制")
    t.frame()
    for step in 0..<10 {
      if step > 0 {
        t.run_for(@ui.move_most_ms / 10.0)
      }
      let rs = t.drawn_rects().filter(fn(r) { (r.3 - button_height()).abs() < 0.5 })
      assert_true(rs.length() >= 1, msg="\{name} step \{step}: button ground not drawn")
      let pill = rs[0]
      let pill_cx = pill.0 + pill.2 / 2.0
      let w = t.rect_of("已复制").unwrap()
      let mx = button_mark_x(t)
      assert_true(mx < 1.0e8, msg="\{name} step \{step}: icon not drawn")
      let content_cx = (mx + (w.0 + w.2)) / 2.0
      assert_true(
        (content_cx - pill_cx).abs() <= 2.5,
        msg="\{name} step \{step}: content off-center in drawn pill (content_cx=\{content_cx}, pill_cx=\{pill_cx}, delta=\{content_cx - pill_cx})",
      )
    }
  }
}


///|
test "button_node stays strictly centered inside its drawn pill through mid-flight label reversal" {
  let layouts : Array[(String, @view.Along, Bool)] = [
    ("right", End, false),
    ("left", Start, false),
    ("center", Middle, false),
    ("across", Start, true),
  ]
  for lay in layouts {
    let (name, align, across) = lay
    let label = @signals.signal("复制这张长图片")
    let t = @ui.Tester::new(fn(_c) {  }, w=440.0, h=140.0)
    t.check_looks(false)
    @ui.set_view_app(fn(root) {
      @ui.set_tree_theme(ui_theme_now)
      root.box(fn(col) {
        col.width(Is(Some(400.0))).padding(Is((20.0, 20.0, 20.0, 20.0))).lines_up(Is(Some(align))) |> ignore
        button_node(col, fn() { label.get() }, fn() {  }, tone=Primary, icon="copy", across~) |> ignore
      })
      |> ignore
    })
    t.draw()
    t.run_for(@ui.move_most_ms)
    label.set("已复制")
    t.frame()
    t.run_for(@ui.move_most_ms * 0.3)
    label.set("复制这张长图片并保存")
    t.frame()
    for step in 0..<10 {
      if step > 0 {
        t.run_for(@ui.move_most_ms / 10.0)
      }
      let rs = t.drawn_rects().filter(fn(r) { (r.3 - button_height()).abs() < 0.5 })
      assert_true(rs.length() >= 1, msg="\{name} reversal step \{step}: button ground not drawn")
      let pill = rs[0]
      let pill_cx = pill.0 + pill.2 / 2.0
      let w = t.rect_of("复制这张长图片并保存").unwrap()
      let mx = button_mark_x(t)
      assert_true(mx < 1.0e8, msg="\{name} reversal step \{step}: icon not drawn")
      let content_cx = (mx + (w.0 + w.2)) / 2.0
      assert_true(
        (content_cx - pill_cx).abs() <= 1.5,
        msg="\{name} reversal step \{step}: off-center (content_cx=\{content_cx}, pill_cx=\{pill_cx}, delta=\{content_cx - pill_cx})",
      )
    }
  }
}

///|
test "panel_button_node keeps words centered inside its drawn pill on shrink and grow" {
  let label = @signals.signal("复制分享链接")
  let t = @ui.Tester::new(fn(_c) {  }, w=320.0, h=100.0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(ui_theme_now)
    root.box(fn(col) {
      col.width(Is(Some(280.0))).padding(Is((20.0, 20.0, 20.0, 20.0))).lines_up(Is(Some(End))) |> ignore
      panel_button_node(col, fn() { label.get() }, fn() {  }, tone=Filled) |> ignore
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  for target in ["已复制", "复制分享链接并打开"] {
    label.set(target)
    t.frame()
    for step in 0..<8 {
      if step > 0 {
        t.run_for(@ui.move_most_ms / 8.0)
      }
      let rs = t.drawn_rects().filter(fn(r) { (r.3 - 24.0).abs() < 0.5 })
      assert_true(rs.length() >= 1, msg="\{target} step \{step}: panel_button ground not drawn")
      let pill = rs[0]
      let pill_cx = pill.0 + pill.2 / 2.0
      let w = t.rect_of(target).unwrap()
      let words_cx = w.0 + w.2 / 2.0
      assert_true(
        (words_cx - pill_cx).abs() <= 1.5,
        msg="\{target} step \{step}: off-center (words_cx=\{words_cx}, pill_cx=\{pill_cx}, delta=\{words_cx - pill_cx})",
      )
    }
  }
}

///|
test "hold_button_node keeps words centered inside its drawn pill when turning to undo and back" {
  let hold_ms = hold_test_ms
  let undo_ms = undo_test_ms
  let t = @ui.Tester::new(fn(_c) {  }, w=320.0, h=100.0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(ui_theme_now)
    root.box(fn(col) {
      col.width(Is(Some(280.0))).padding(Is((20.0, 20.0, 20.0, 20.0))).lines_up(Is(Some(End))) |> ignore
      hold_button_node(col, fn() { "长按删除工作区" }, fn() {  }, hold_ms~, undo=(fn() {  }, undo_ms), undo_label=fn() { "撤销" }) |> ignore
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  let r = t.get(Button, label="长按删除工作区").rect
  t.press_at(r.0 + r.2 / 2.0, r.1 + r.3 / 2.0)
  t.run_for(hold_ms + a_ms)
  t.release(r.0 + r.2 / 2.0, r.1 + r.3 / 2.0)
  t.frame()
  for step in 0..<8 {
    if step > 0 {
      t.run_for(@ui.move_most_ms / 8.0)
    }
    let rs = t.drawn_rects().filter(fn(rc) { (rc.3 - button_height()).abs() < 0.5 })
    assert_true(rs.length() >= 1, msg="undo step \{step}: hold_button ground not drawn")
    let pill = rs[0]
    let pill_cx = pill.0 + pill.2 / 2.0
    let w = t.rect_of("撤销").unwrap()
    let words_cx = w.0 + w.2 / 2.0
    assert_true(
      (words_cx - pill_cx).abs() <= 1.5,
      msg="undo step \{step}: off-center (words_cx=\{words_cx}, pill_cx=\{pill_cx}, delta=\{words_cx - pill_cx})",
    )
  }
}
