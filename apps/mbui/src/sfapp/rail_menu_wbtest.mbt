// The rail's right-click menu stays by what opened it, including as it closes and near the window's edges.

///|
test "the rail's menu keeps its contents and place while it closes" {
  for outside in [false, true] {
    let t = wide_tester([])
    t.host_says_finger(Some(false))
    let (x, y, w, h) = t.query(Button, label="文件").unwrap().rect
    t.right_click(x + w / 2.0, y + h / 2.0)
    t.run_for(@motion.pop_ms)
    let before = t.rect_of("自定义侧边条").unwrap()
    // (drawn back into its corner beside the place as it goes, kit's glass_pop_out: its words no further from where they
    // were than its 6% shrink toward that corner (glass_pop_out scale 0.94) carries them, a pixel more)
    let (mx, my, _, _) = t.query(Menu).unwrap().rect
    let (reach_x, reach_y) = (1.0 + 0.06 * (before.0 - mx).abs(), 1.0 + 0.06 * (before.1 - my).abs())
    if outside {
      t.touch_at(0, 640.0, 400.0, t.time())
      t.touch_at(2, 640.0, 400.0, t.time())
    } else {
      t.key_told(@ui.key_escape, 0, t.time())
    }
    for step in 0..<3 {
      t.run_for(@motion.pop_out_ms / 4.0)
      // (its words fade before its ground as it goes, kit's pop_out: drawn where they were for as long as they show)
      guard t.rect_of("自定义侧边条") is Some(during) else {
        if step == 0 {
          fail("the menu's words disappeared as it began to close")
        }
        continue
      }
      assert_true(
        (during.0 - before.0).abs() <= reach_x && (during.1 - before.1).abs() <= reach_y,
        msg="the menu moved while closing: \{Repr(before)} to \{Repr(during)}",
      )
      assert_true(t.query(MenuItem, label="自定义侧边条") is None, msg="the closing menu cannot be chosen")
    }
    t.run_for(@motion.pop_out_ms)
    assert_true(t.rect_of("自定义侧边条") is None, msg="the menu is gone after its exit")
  }
}

///|
test "right clicking a workspace opens the rail's menu beside it and inside the window" {
  for size in [(1280.0, 800.0), (1280.0, 500.0), (1280.0, 320.0), (1280.0, 220.0), (720.0, 800.0)] {
    for name in ["星火工作室", "个人"] {
      let t = wide_tester([])
      t.host_says_finger(Some(false))
      t.resize(size.0, size.1)
      t.frame()
      // The open page stays in front when resizing into Medium; open the sidebar to use its workspace menu.
      if @sfdesk.wide.tape.get() && @sfdesk.wide.tape_at.get() != @sfdesk.TapePane::Side {
        t.click(Button, label="展开侧边栏")
        t.run_for(@ui.move_most_ms)
      }
      let held = t.audit()
      let (x, y, w, h) = rail_workspace_shown(t, name)
      t.right_click(x + w / 2.0, y + h / 2.0)
      t.run_for(@motion.pop_ms)
      let (mx, my, mw, mh) = t.query(Menu).unwrap().rect
      assert_true(mx >= x + w && my <= y + h && my + mh >= y, msg="\{name} \{Repr(size)}: workspace \{Repr((x, y, w, h))}, menu \{Repr((mx, my, mw, mh))}")
      assert_true(mx >= 0.0 && my >= 0.0 && mx + mw <= size.0 && my + mh <= size.1, msg="\{name} \{Repr(size)}: menu outside window \{Repr((mx, my, mw, mh))}")
      assert_true(t.query(MenuItem, label="自定义侧边条") is Some(_), msg="the menu is reachable")
      assert_eq(t.audit().filter(fn(f) { !held.contains(f) }), [], msg="\{name} \{Repr(size)}")
    }
  }
}

///|
test "a workspace's menu in a short window scrolls to its last action" {
  let t = wide_tester([], h=220.0)
  t.host_says_finger(Some(false))
  let (x, y, w, h) = rail_workspace_shown(t, "个人")
  t.right_click(x + w / 2.0, y + h / 2.0)
  t.run_for(@motion.pop_ms)
  let (mx, my, mw, mh) = t.query(Menu).unwrap().rect
  for _ in 0..<5 {
    t.wheel(mx + mw / 2.0, my + mh / 2.0, 120.0)
    t.run_for(@ui.move_most_ms)
  }
  let (ix, iy, iw, ih) = t.query(MenuItem, label="自定义侧边条").unwrap().rect
  assert_true(iy >= my && iy + ih <= my + mh, msg="last action \{Repr((ix, iy, iw, ih))}, menu \{Repr((mx, my, mw, mh))}")
  t.tap(ix + iw / 2.0, iy + ih / 2.0)
  assert_true(@sfdesk.wide.editing.get(), msg="the last action can be chosen")
}

///|
test "the rail's menu can reopen beside another workspace while its previous exit is playing" {
  let t = wide_tester([])
  t.host_says_finger(Some(false))
  let (x, y, w, h) = t.query(Button, label="文件").unwrap().rect
  t.right_click(x + w / 2.0, y + h / 2.0)
  t.run_for(@motion.pop_ms)
  t.key_told(@ui.key_escape, 0, t.time())
  t.draw()
  let (wx, wy, ww, wh) = t.query(Button, label="个人").unwrap().rect
  t.right_click(wx + ww / 2.0, wy + wh / 2.0)
  t.run_for(@motion.pop_ms)
  let (mx, my, _, mh) = t.query(Menu).unwrap().rect
  assert_true(mx >= wx + ww && my <= wy + wh && my + mh >= wy, msg="workspace \{Repr((wx, wy, ww, wh))}, menu \{Repr((mx, my, mh))}")
  assert_true(t.query(MenuItem, label="从侧边条移除文件") is None)
  assert_true(t.query(MenuItem, label="自定义侧边条") is Some(_))
}

///|
test "choosing a rail action keeps the menu's old contents in place during its exit" {
  let calls : Array[Made] = []
  let t = wide_tester(calls)
  t.host_says_finger(Some(false))
  let (x, y, w, h) = t.query(Button, label="文件").unwrap().rect
  t.right_click(x + w / 2.0, y + h / 2.0)
  t.run_for(@motion.pop_ms)
  let before = t.rect_of("从侧边条移除文件").unwrap()
  let (mx, my, _, _) = t.query(Menu).unwrap().rect
  let (reach_x, reach_y) = (1.0 + 0.06 * (before.0 - mx).abs(), 1.0 + 0.06 * (before.1 - my).abs())
  t.tap_text("从侧边条移除文件")
  t.run_for(@motion.pop_out_ms / 2.0)
  guard t.rect_of("从侧边条移除文件") is Some(during) else { fail("the chosen row disappeared while its menu closed") }
  assert_true(
    (during.0 - before.0).abs() <= reach_x && (during.1 - before.1).abs() <= reach_y,
    msg="the chosen row moved while closing: \{Repr(before)} to \{Repr(during)}",
  )
  assert_eq(named(calls, "prefs.set").length(), 1)
}

///|
test "customizing the rail replaces its menu immediately, leaving the new panel reachable" {
  let calls : Array[Made] = []
  let t = wide_tester(calls)
  t.host_says_finger(Some(false))
  let (x, y, w, h) = t.query(Button, label="文件").unwrap().rect
  t.right_click(x + w / 2.0, y + h / 2.0)
  t.run_for(@motion.pop_ms)
  t.tap_text("自定义侧边条")
  assert_true(t.rect_of("从侧边条移除文件") is None, msg="the old menu is not over the new panel")
  t.frame()
  t.tap_text("我参与的")
  assert_true(named(calls, "prefs.set").length() > 0, msg="the panel takes the press")
}

///|
/// The button of the workspace `name`, its list (at the rail's foot, under the ＋, giving way and scrolling where the
/// window is short) wheeled over its ＋ till the button shows whole over the settings' key.
fn rail_workspace_shown(t : @ui.Tester, name : String) -> (Double, Double, Double, Double) {
  let (ax, ay, aw, ah) = t.query(Button, label=@sf.t("web-main.rail.addWorkspace")).unwrap().rect
  let gear = t.query(Button, label="设置").unwrap().rect.1
  for _ in 0..<8 {
    let (x, y, w, h) = t.query(Button, label=name).unwrap().rect
    if y + h <= gear {
      return (x, y, w, h)
    }
    t.wheel(ax + aw / 2.0, ay + ah / 2.0, 120.0)
    t.run_for(@ui.move_most_ms)
  }
  t.query(Button, label=name).unwrap().rect
}

///|
test "a workspace dragged by the mouse lands in the slot it is let go at (past the ＋, the first), switching to none" {
  let calls : Array[Made] = []
  let t = wide_tester(calls)
  t.host_says_finger(Some(false))
  t.run_for(@ui.move_most_ms)
  let center = fn(label : String) {
    let (x, y, w, h) = t.query(Button, label~).unwrap().rect
    (x + w / 2.0, y + h / 2.0)
  }
  let plus = @sf.t("web-main.rail.addWorkspace")
  let drag = fn(source : String, dest : (Double, Double)) {
    let (x, y) = center(source)
    t.move_to(x, y)
    t.frame()
    t.touch_at(0, x, y, t.time())
    t.frame()
    t.touch_at(1, x, y - 10.0, t.time())
    t.frame()
    t.touch_at(1, dest.0, dest.1, t.time())
    t.frame()
    t.touch_at(2, dest.0, dest.1, t.time())
    t.run_for(@ui.move_most_ms)
  }
  drag("个人", center("星火工作室"))
  assert_true(center("个人").1 < center("星火工作室").1)
  drag("个人", center(plus))
  assert_true(center("个人").1 < center("星火工作室").1, msg="dropping on add keeps both memberships in place")
  assert_false(named(calls, "prefs.set").iter().any(fn(c) { field(Some(c.params), "workspace") is Some(_) }))
}

///|
test "a finger swiping a rail workspace at once does not reorder it, and a mouse drag passing back over its start point stays lifted" {
  let calls : Array[Made] = []
  let t = wide_tester(calls)
  t.host_says_finger(Some(true))
  t.run_for(@ui.move_most_ms)
  let center = fn(label : String) {
    let (x, y, w, h) = t.query(Button, label~).unwrap().rect
    (x + w / 2.0, y + h / 2.0)
  }
  // (a finger moved at once, no long press first: no lift, no reorder, whatever frames come between)
  let (tx, ty) = center("个人")
  let (tdx, tdy) = center("星火工作室")
  t.touch_at(0, tx, ty, t.time())
  t.frame()
  for d in [-3.0, -6.0, -10.0, -14.0, -20.0, -28.0] {
    t.touch_at(1, tx, ty + d, t.time())
    t.frame()
  }
  t.touch_at(1, tdx, tdy, t.time())
  t.frame()
  t.touch_at(2, tdx, tdy, t.time())
  t.run_for(@ui.move_most_ms)
  assert_true(center("个人").1 > center("星火工作室").1, msg="touch drag must not reorder workspaces")
  assert_false(named(calls, "prefs.set").iter().any(fn(c) { field(Some(c.params), "workspaceOrder") is Some(_) }))

  // With a mouse, dragging past slop and passing back over the exact start point keeps it lifted.
  t.host_says_finger(Some(false))
  let (sx, sy) = center("个人")
  let (dx, dy) = center("星火工作室")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in [-3.0, -6.0, -10.0, -6.0, -3.0, 0.0] {
    t.touch_at(1, sx, sy + d, t.time())
    t.frame()
  }
  assert_eq(@sfdesk.wide.rail_drag.get() != "", true, msg="dragged workspace stays lifted over its start point")
  assert_true((center("个人").1 - sy).abs() < 0.01, msg="drawn where the pointer is, its start point")
  for d in [-10.0, -20.0, -30.0, dy - sy] {
    t.touch_at(1, sx, sy + d, t.time())
    t.frame()
  }
  t.touch_at(2, dx, dy, t.time())
  t.run_for(@ui.move_most_ms)
  assert_true(center("个人").1 < center("星火工作室").1, msg="completing mouse drag after returning to start reorders workspaces")
}
