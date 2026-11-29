// The list stays with the sidebar when it changes between its open and floating looks.

///|
test "大屏 on a Mac: pinning and floating the sidebar keep the list at its position at the cause" {
  let calls : Array[Made] = []
  let t = wide_tester(calls, mode="chat", window_corner=16.0, window_inset=true)
  let press_lit = fn() {
    let (x, y, w, h) = t.query(Button, label="对话").unwrap().rect
    t.tap(x + w / 2.0, y + h / 2.0)
  }
  let list_y = fn() { t.rect_of("今天").unwrap().1 }
  // The press starts the move at this same moment; its first frame must still have the list where it was.
  let open = list_y()
  press_lit()
  assert_true(@sfdesk.wide.folded.get() && @sfdesk.wide.peeking.get())
  let floating_start = list_y()
  assert_true((floating_start - open).abs() < 0.5, msg="open \{open}, floating starts \{floating_start}")
  t.run_for(@ui.move_most_ms)
  let floating = list_y()
  press_lit()
  assert_false(@sfdesk.wide.folded.get())
  let open_start = list_y()
  assert_true((open_start - floating).abs() < 0.5, msg="floating \{floating}, open starts \{open_start}")
}

///|
/// The bell, two places and settings, as read out with their full room to press.
fn floating_rail_places(t : @ui.Tester) -> Array[(Double, Double)] {
  ["待处理", "对话", "文件", @sf.t("web-pages.settings.title")].map(fn(label) {
    let (x, y, _, _) = t.query(Button, label~).unwrap().rect
    (x, y)
  })
}

///|
/// The rail at each of the declared moments over the move, including its first frame and its end.
fn floating_rail_trace(t : @ui.Tester) -> Array[Array[(Double, Double)]] {
  let start = t.time()
  let seen = [floating_rail_places(t)]
  for i in 1..=100 {
    t.frame_at(start + i.to_double() * 5.0)
    seen.push(floating_rail_places(t))
  }
  seen
}

///|
/// Each icon stays between its two ends throughout the move, without a detour and snap back.
fn floating_rail_stays_between(seen : Array[Array[(Double, Double)]]) -> Unit raise {
  let first = seen[0]
  let last = seen[seen.length() - 1]
  for frame, places in seen {
    for i, p in places {
      let a = first[i]
      let b = last[i]
      assert_true(
        p.0 >= dmin(a.0, b.0) - 0.75 && p.0 <= dmax(a.0, b.0) + 0.75 &&
        p.1 >= dmin(a.1, b.1) - 0.75 && p.1 <= dmax(a.1, b.1) + 0.75,
        msg="icon \{i}, frame \{frame}: \{Repr(p)}, endpoints \{Repr(a)} and \{Repr(b)}",
      )
    }
  }
}

///|
test "大屏 on a Mac: the bell and rail icons move continuously between open and floating, in both directions" {
  let t = wide_tester([], mode="chat", window_corner=16.0, window_inset=true)
  let press_lit = fn() {
    let (x, y, w, h) = t.query(Button, label="对话").unwrap().rect
    t.tap(x + w / 2.0, y + h / 2.0)
  }
  press_lit()
  assert_true(@sfdesk.wide.folded.get() && @sfdesk.wide.peeking.get())
  floating_rail_stays_between(floating_rail_trace(t))
  press_lit()
  assert_false(@sfdesk.wide.folded.get())
  floating_rail_stays_between(floating_rail_trace(t))
}

///|
fn with_glass_solid(solid : Bool, body : () -> Unit raise) -> Unit raise {
  @ui.set_glass_solid(Some(solid))
  defer @ui.set_glass_solid(None)
  body()
}

///|
fn sidebar_drawn_in(file_part : String) -> Array[@view.Drawn] {
  let tree = @ui.view_tree().unwrap()
  tree.drawn().filter(fn(d) { tree.source_of(d.id).0.contains(file_part) })
}

///|
test "大屏: peeking liquid-glass sidebar drops tinted scrim, fades list edges, tracks open<->floating clip without drawn_off drift, and clears rail badge rings" {
  let t = wide_tester([], mode="chat", window_corner=16.0, window_inset=true)
  let side_scrims = fn() {
    sidebar_drawn_in("sfdesk/side_node.mbt").filter(fn(d) { d.glass is Some(_) && d.h < 200.0 })
  }
  let drawer_glass = fn() {
    sidebar_drawn_in("sfdesk/frame.mbt").filter(fn(d) { d.glass is Some(_) && d.h > 400.0 })
  }
  let side_lists_nodes = fn() {
    let tree = @ui.view_tree().unwrap()
    sidebar_drawn_in("sfdesk/side_node.mbt").filter(fn(d) {
      d.h > 400.0 && tree.fades_of(d.id).1 > 0.0
    })
  }
  // 1. Docked open sidebar: opaque ground keeps top scroll-edge scrim, zero drawer glass, zero list fade.
  assert_true(side_scrims().length() >= 1, msg="docked open sidebar should keep its top scroll-edge scrim")
  assert_eq(drawer_glass().length(), 0, msg="docked open sidebar must not emit liquid drawer glass")
  assert_eq(side_lists_nodes().length(), 0, msg="docked open sidebar list must not apply glass edge fade")
  // Docked open rail hung rings (red dot on 对话 / workspace blue dot) paint opaque ground (alpha == 0xFF).
  let open_rings = sidebar_drawn_in("sfdesk/rail_node.mbt").filter(fn(d) {
    d.w >= 10.0 && d.w <= 16.0 && d.h >= 10.0 && d.h <= 16.0 && d.ground != 0L
  })
  assert_true(open_rings.length() >= 1, msg="docked open rail must have at least one opaque badge ring")
  for r in open_rings {
    assert_eq(r.ground & 0xFFL, 0xFFL, msg="docked open rail badge ring must be opaque")
  }

  // 2. Step frame-by-frame across open -> floating transition: verify visual clip edge tracks band without double drawn_off shift.
  let (bx, by, bw, bh) = t.query(Button, label="对话").unwrap().rect
  t.tap(bx + bw / 2.0, by + bh / 2.0)
  assert_true(@sfdesk.wide.folded.get() && @sfdesk.wide.peeking.get())
  let mut checked_frames = 0
  let fold_start = t.time()
  for i in 1..=24 {
    t.frame_at(fold_start + i.to_double() * (@ui.move_most_ms / 24.0))
    let faded = side_lists_nodes()
    if faded.length() > 0 {
      checked_frames += 1
      let d = faded[0]
      let new_r = t.rect_of("新建对话").unwrap()
      // Clip top (`d.y`) must stay at or below the bottom of the 新建对话 button text (zero overlap during fold)
      // and must never drift far below the band due to double-applied `drawn_off`.
      assert_true(
        d.y >= new_r.1 + new_r.3 - 1.5 && d.y <= new_r.1 + new_r.3 + 16.0,
        msg="lists clip top (\{d.y}) drifted from 新建对话 bottom (\{new_r.1 + new_r.3}) during fold",
      )
    }
  }
  assert_true(checked_frames >= 12, msg="expected >= 12 animated glass frames checked during fold, got \{checked_frames}")
  t.run_for(@ui.move_most_ms)

  // 3. Settled peeking liquid-glass drawer: single-layer drawer glass, zero tinted scrim, 10pt top fade, transparent rail badge rings.
  assert_eq(drawer_glass().length(), 1, msg="peeking sidebar must emit its single-layer liquid drawer glass")
  assert_eq(side_scrims().length(), 0, msg="peeking liquid-glass sidebar must not paint a tinted scroll-edge scrim")
  let tree = @ui.view_tree().unwrap()
  let faded = side_lists_nodes()
  assert_eq(faded.length(), 1, msg="expected exactly 1 faded sidebar lists node")
  let f = tree.fades_of(faded[0].id)
  assert_true((f.1 - 10.0).abs() < 0.01, msg="expected 10pt mouse top fade, got \{Repr(f)}")
  let peek_opaque_rings = sidebar_drawn_in("sfdesk/rail_node.mbt").filter(fn(d) {
    d.w >= 10.0 && d.w <= 16.0 && d.h >= 10.0 && d.h <= 16.0 && d.ground != 0L
  })
  assert_eq(peek_opaque_rings.length(), 0, msg="peeking liquid-glass rail badge rings must fade to transparent (0L)")
  let new_y = t.rect_of("新建对话").unwrap()
  let today_y = t.rect_of("今天").unwrap()
  assert_true(today_y.1 > new_y.1 + new_y.3, msg="今天 (\{today_y.1}) must stay below 新建对话 (\{new_y.1 + new_y.3})")
  let audit = t.audit().filter(fn(f) { !f.has_prefix("apart:") })
  assert_eq(audit, [], msg="peeking glass sidebar audit: \{Repr(audit)}")

  // 4. Scroll the peeking sidebar down: clip top stays pinned below 新建对话 and scrolled rows stay clipped below it.
  let clip_y_before = faded[0].y
  t.wheel(180.0, 260.0, 280.0)
  t.run_for(@ui.move_most_ms)
  let faded_after = side_lists_nodes()
  assert_eq(faded_after.length(), 1)
  assert_true((faded_after[0].y - clip_y_before).abs() < 0.5, msg="lists clip top must not move on scroll")
  let new_after = t.rect_of("新建对话").unwrap()
  assert_true(
    faded_after[0].y >= new_after.1 + new_after.3 - 1.5,
    msg="scrolled clip top (\{faded_after[0].y}) must not intrude into 新建对话 (\{new_after.1 + new_after.3})",
  )
  let audit_scrolled = t.audit().filter(fn(f) { !f.has_prefix("apart:") })
  assert_eq(audit_scrolled, [], msg="scrolled peeking glass sidebar audit: \{Repr(audit_scrolled)}")

  // 5. Under MBUI_GLASS=solid, peeking drawer degrades cleanly: zero glass, zero list fade, opaque rail badge rings.
  let ts = wide_tester([], mode="chat", window_inset=true)
  with_glass_solid(true, fn() raise {
    ts.draw()
    let (sbx, sby, sbw, sbh) = ts.query(Button, label="对话").unwrap().rect
    ts.tap(sbx + sbw / 2.0, sby + sbh / 2.0)
    ts.run_for(@ui.move_most_ms)
    assert_true(@sfdesk.wide.folded.get() && @sfdesk.wide.peeking.get())
    assert_eq(ts.drawn_glass(), [], msg="solid glass mode must emit zero glass")
    assert_eq(side_lists_nodes().length(), 0, msg="solid glass mode must disable glass list fade")
    let solid_rings = sidebar_drawn_in("sfdesk/rail_node.mbt").filter(fn(d) {
      d.w >= 10.0 && d.w <= 16.0 && d.h >= 10.0 && d.h <= 16.0 && d.ground != 0L
    })
    assert_true(solid_rings.length() >= 1, msg="solid glass mode must restore opaque rail badge rings")
  })
}

///|
test "大屏: project-grouped peeking glass sidebar uses glass surface ground for sticky headers and seals top cap cleanly" {
  let t = sticky_tester("projects-sticky", 1280.0, 800.0, 0)
  // Switch into peeking liquid-glass drawer and scroll past the first group so sticky headers dock.
  let (bx, by, bw, bh) = t.query(Button, label="对话").unwrap().rect
  t.tap(bx + bw / 2.0, by + bh / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(@sfdesk.wide.folded.get() && @sfdesk.wide.peeking.get())
  sticky_scroll_by(t, 180.0, 400.0, 620.0)
  let tree = @ui.view_tree().unwrap()
  let bg = @sf.theme().p.bg
  // No sticky section heading or cap in sidebar_node.mbt may paint opaque warm-beige `p.bg` over the glass drawer.
  let beige_sidebar_chrome = sidebar_drawn_in("sfpages/sidebar_node.mbt").filter(fn(d) {
    d.w > 120.0 && d.ground == bg
  })
  assert_eq(
    beige_sidebar_chrome.length(),
    0,
    msg="grouped peeking glass sidebar must not paint opaque p.bg (\{bg}) on sticky headers or cap",
  )
  // While top sticky header is docked, `lists` suppresses its top fade so `cap` seals [top_inset, top_edge] at 100% opacity.
  let faded_top = sidebar_drawn_in("sfdesk/side_node.mbt").filter(fn(d) {
    d.h > 400.0 && tree.fades_of(d.id).1 > 0.0
  })
  assert_eq(faded_top.length(), 0, msg="top fade must drop to 0 while a grouped sticky header is docked")
  let audit = t.audit().filter(fn(f) { !f.has_prefix("apart:") })
  assert_eq(audit, [], msg="grouped peeking glass sidebar audit: \{Repr(audit)}")
}
