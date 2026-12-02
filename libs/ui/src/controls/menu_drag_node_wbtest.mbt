///|
test "iOS menu tracks the opening finger and cancels outside the menu" {
  let picked = Ref("")
  let t = @ui.Tester::new(fn(_) {  }, platform=1)
  @ui.set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    let opener = chooser_node(root, fn() { "Duration" }, fn() { [("a", "One hour"), ("b", "Eight hours")] },
      fn() { picked.val }, fn(k) { picked.val = k })
    menu_drag_button(opener) |> ignore
  }, theme=ui_theme_now)
  t.draw()
  let (x, y) = t.find("Duration").unwrap()
  for cancel in [true, false] {
    t.touch(0, x, y)
    t.touch(1, x, y + 20.0)
    t.draw()
    let (rx, ry) = t.find("Eight hours").unwrap()
    t.touch(1, rx, ry)
    assert_eq(picked.val, "")
    t.touch(2, if cancel { 380.0 } else { rx }, ry)
    t.draw()
    assert_true(t.find("Eight hours") is None)
  }
  assert_eq(picked.val, "b")
}

///|
test "a drag lights only enabled rows and a called-off finger leaves the menu open" {
  let opened = @signals.signal(false)
  let picks = Ref(0)
  let cancels = Ref(0)
  let tracked : Ref[MenuDrag?] = Ref(None)
  let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=844.0, platform=1)
  @ui.set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    let opener = button_opens_node(root, fn() { "Choices" }, fn(_) { opened.set(true) })
    menu_drag_button(opener, count=fn() { 2 }) |> ignore
    tracked.val = opener.lent(menu_drag_lent)
    menu_node(root, fn() { opened.get() }, fn(_) { opener }, fn() {
      [Some(menu_item_of("Available", fn() {  })), Some(menu_item_of("Disabled", fn() {  }, disabled=true))]
    }, "", Start, 0.0, false, false, fn(_) { picks.val += 1 }, fn() { cancels.val += 1; opened.set(false) })
    presented_nodes(root)
  }, theme=ui_theme_now)
  t.draw()
  let (x, y) = t.find("Choices").unwrap()
  let drag = tracked.val.unwrap()
  t.touch(0, x, y)
  t.touch(1, x, y + 20.0)
  t.draw()
  let (rx, ry) = t.find("Available").unwrap()
  t.touch(1, rx, ry)
  assert_true(drag.over.untracked() is Some(_))
  let (dx, dy) = t.find("Disabled").unwrap()
  t.touch(1, dx, dy)
  assert_true(drag.over.untracked() is None)
  confirm("Leave the menu?", "", "Continue", fn() { picks.val += 1 })
  let over = last_presented()
  t.draw()
  t.touch(3, dx, dy)
  t.draw()
  assert_true(presented_open_of(over))
  close_presented_of(over)
  t.run_for(@ui.move_most_ms)
  assert_true(opened.get())
  assert_eq((picks.val, cancels.val), (0, 0))
  opened.set(false)
  t.run_for(@ui.move_most_ms)
  t.touch(0, x, y)
  t.touch(1, x, y + 20.0)
  t.draw()
  opened.set(false)
  t.draw()
  t.touch(2, rx, ry)
  t.run_for(@ui.move_most_ms)
  assert_eq((picks.val, cancels.val), (0, 0))
  assert_true(drag.layer is None)
}

///|
test "a Small menu takes a drag only where the presenter opens a popover" {
  for top in [true, false] {
    let calls = Ref(0)
    let trigger : Ref[@view.View?] = Ref(None)
    let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=844.0, platform=1)
    @ui.set_view_app(fn(root) {
      root.grow(Is(1.0)).lines_up(Is(Some(Start))).lies_along(Is(if top { Start } else { End })) |> ignore
      let button = button_opens_node(root, fn() { "Show choices" }, fn(_) { calls.val += 1 })
      menu_drag_button(button, count=fn() { 12 }, search=false) |> ignore
      trigger.val = Some(button)
    }, theme=ui_theme_now)
    t.draw()
    let button = trigger.val.unwrap()
    assert_eq(menu_drag_pick_fits(button, 12, search=false), top)
    assert_false(menu_drag_pick_fits(button, 12, search=true))
    assert_false(menu_drag_pick_fits(button, 13, search=false))
    let (x, y) = t.find("Show choices").unwrap()
    t.touch(0, x, y)
    t.touch(1, x, y + 16.0)
    t.touch(3, x, y + 16.0)
    assert_eq(calls.val, if top { 1 } else { 0 })
  }
}

///|
test "a drag on a separate control in a menu row leaves the row alone" {
  for wide in [false, true] {
    let opens = Ref(0)
    let t = @ui.Tester::new(fn(_) {  }, w=if wide { 1024.0 } else { 390.0 }, h=844.0, platform=1)
    @ui.set_view_app(fn(root) {
      if wide { root.lends(part_at, { look: Wide, section: false, list: false, card: false }) |> ignore }
      row_box_node(root, fn() { "Menu row" }, opener=fn(row) {
        menu_drag_button(row, count=fn() { 2 }) |> ignore
        fn() { opens.val += 1 }
      }, fn(parts) {
        parts.control(fn(c) { button_node(c, fn() { "Separate" }, fn() {  }) |> ignore })
      })
    }, theme=ui_theme_now)
    t.draw()
    let (x, y) = t.find("Separate").unwrap()
    t.touch(0, x, y)
    t.touch(1, x, y + 20.0)
    t.touch(3, x, y + 20.0)
    assert_eq(opens.val, 0)
    let (rx, ry) = t.find("Menu row").unwrap()
    t.tap(rx, ry)
    assert_eq(opens.val, 1)
    t.touch(0, rx, ry)
    t.touch(1, rx, ry + 20.0)
    assert_eq(opens.val, 2)
    t.touch(3, rx, ry + 20.0)
  }
}

///|
test "a direct chooser above a low trigger tracks an upward drag on Small" {
  let result = Ref("")
  let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=844.0, platform=1)
  @ui.set_view_app(fn(root) {
    root.grow(Is(1.0)).lines_up(Is(Some(Start))).lies_along(Is(End)) |> ignore
    let button = capsule_chooser_node(root, fn() { "Options" }, fn() { [("a", "One"), ("b", "Two")] },
      fn() { result.val }, fn(k) { result.val = k }, side=Top)
    menu_drag_button(button, side=Top, presented=false) |> ignore
  }, theme=ui_theme_now)
  t.draw()
  let (x, y) = t.find("Options").unwrap()
  assert_true(y > 422.0)
  t.touch(0, x, y)
  t.touch(1, x, y - 20.0)
  t.draw()
  let (rx, ry) = t.find("Two").unwrap()
  t.touch(1, rx, ry)
  t.touch(2, rx, ry)
  assert_eq(result.val, "b")
}

///|
test "Android menu pull-down drag selects items and emits one TextHandleMove haptic per crossed enabled item" {
  let picked = Ref("")
  let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=844.0, platform=2)
  @ui.set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    let opener = chooser_node(
      root,
      fn() { "Duration" },
      fn() { [("a", "One hour"), ("b", "Four hours"), ("c", "Eight hours")] },
      fn() { picked.val },
      fn(k) { picked.val = k },
    )
    menu_drag_button(opener, count=fn() { 3 }, presented=false) |> ignore
  }, theme=ui_theme_now)
  t.draw()
  let ticks = fn() { t.haptics().filter(fn(h) { h == @ui.Haptic::TextHandleMove }).length() }
  let (x, y) = t.find("Duration").unwrap()
  let before = ticks()
  t.touch(0, x, y)
  t.touch(1, x, y + 20.0)
  t.draw()
  let (ax, ay) = t.find("One hour").unwrap()
  let (bx, by) = t.find("Four hours").unwrap()
  let (cx, cy) = t.find("Eight hours").unwrap()
  // Enter item 0 -> 1 tick; move inside item 0 -> no duplicate tick
  t.touch(1, ax, ay)
  assert_eq(ticks() - before, 1, msg="entering first item emits 1 TextHandleMove haptic")
  t.touch(1, ax + 4.0, ay)
  assert_eq(ticks() - before, 1, msg="moving within same item must not duplicate haptic")
  // Cross to item 1 -> 2nd tick; cross to item 2 -> 3rd tick
  t.touch(1, bx, by)
  assert_eq(ticks() - before, 2, msg="crossing to second item emits 2nd haptic")
  t.touch(1, cx, cy)
  assert_eq(ticks() - before, 3, msg="crossing to third item emits 3rd haptic")
  // Move outside menu -> no haptic; re-enter item 1 -> 4th tick; release -> no duplicate haptic
  t.touch(1, 380.0, cy)
  assert_eq(ticks() - before, 3, msg="leaving menu must not emit haptic")
  t.touch(1, bx, by)
  assert_eq(ticks() - before, 4, msg="re-entering item emits haptic")
  t.touch(2, bx, by)
  t.draw()
  assert_eq(picked.val, "b")
  assert_eq(ticks() - before, 4, msg="releasing on already-felt item must not duplicate haptic")
}

///|
test "already-open non-scrolling popover menu supports finger scrub with haptics on Android and skips disabled items" {
  let opened = @signals.signal(false)
  let picked = Ref("")
  let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=844.0, platform=2)
  @ui.set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    let opener = button_opens_node(root, fn() { "Actions" }, fn(_) { opened.set(true) })
    menu_node(
      root,
      fn() { opened.get() },
      fn(_) { opener },
      fn() {
        [
          Some(menu_item_of("Copy", fn() { picked.val = "copy" })),
          Some(menu_item_of("Disabled", fn() { picked.val = "disabled" }, disabled=true)),
          Some(menu_item_of("Share", fn() { picked.val = "share" })),
        ]
      },
      "",
      Start,
      0.0,
      false,
      false,
      fn(it) {
        (it.select)()
        opened.set(false)
      },
      fn() { opened.set(false) },
    )
  }, theme=ui_theme_now)
  t.draw()
  let ticks = fn() { t.haptics().filter(fn(h) { h == @ui.Haptic::TextHandleMove }).length() }
  // Tap to open menu first
  t.tap_text("Actions")
  t.draw()
  let (cx, cy) = t.find("Copy").unwrap()
  let (dx, dy) = t.find("Disabled").unwrap()
  let (sx, sy) = t.find("Share").unwrap()
  let before = ticks()
  // Press on Copy (0 tick on initial press-row), slide across Disabled (0 tick) onto Share (exact 1 tick)
  t.touch(0, cx, cy)
  t.touch(1, dx, dy)
  assert_eq(ticks() - before, 0, msg="initial press-row and disabled item must not emit haptic")
  t.touch(1, sx, sy)
  assert_eq(ticks() - before, 1, msg="crossing onto Share must emit exact 1 TextHandleMove haptic")
  // Slide back to Disabled -> no extra haptic; release outside -> nothing picked, menu stays open
  t.touch(1, dx, dy)
  assert_eq(ticks() - before, 1, msg="disabled item must not emit haptic")
  t.touch(1, 380.0, sy)
  t.touch(2, 380.0, sy)
  t.draw()
  assert_eq(picked.val, "")
  assert_true(opened.get(), msg="releasing scrub outside leaves already-open menu open")
  // Now scrub from Copy to Share and release on Share -> exact 1 haptic and selects Share
  let before2 = ticks()
  t.touch(0, cx, cy)
  t.touch(1, sx, sy)
  assert_eq(ticks() - before2, 1, msg="scrubbing from Copy to Share emits exact 1 haptic")
  t.touch(2, sx, sy)
  t.draw()
  assert_eq(picked.val, "share")
  assert_false(opened.get())
}

///|
test "round_key_opens_node with menu_drag_button tracks finger drag and emits haptic on Android" {
  let opened = @signals.signal(false)
  let picked = Ref("")
  let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=844.0, platform=2)
  @ui.set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    let opener = round_key_opens_node(root, "more", fn() { "More" }, fn(_) { opened.set(true) })
    menu_drag_button(opener, count=fn() { 2 }) |> ignore
    menu_node(
      root,
      fn() { opened.get() },
      fn(_) { opener },
      fn() {
        [
          Some(menu_item_of("Pin", fn() { picked.val = "pin" })),
          Some(menu_item_of("Archive", fn() { picked.val = "archive" })),
        ]
      },
      "",
      Start,
      0.0,
      false,
      false,
      fn(it) {
        (it.select)()
        opened.set(false)
      },
      fn() { opened.set(false) },
    )
  }, theme=ui_theme_now)
  t.draw()
  let r = t.get(Button, label="More").rect
  let (x, y) = (r.0 + r.2 / 2.0, r.1 + r.3 / 2.0)
  let ticks = fn() { t.haptics().filter(fn(h) { h == @ui.Haptic::TextHandleMove }).length() }
  let before = ticks()
  t.touch(0, x, y)
  t.touch(1, x, y + 20.0)
  t.draw()
  let (ax, ay) = t.find("Archive").unwrap()
  t.touch(1, ax, ay)
  assert_eq(ticks() - before, 1, msg="round_key_opens_node drag emits haptic on item")
  t.touch(2, ax, ay)
  t.draw()
  assert_eq(picked.val, "archive")
}

///|
test "already-open overflowing popover menu yields vertical finger drag to scroll without firing scrub haptics" {
  let opened = @signals.signal(false)
  let picked = Ref("")
  let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=300.0, platform=2)
  @ui.set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    let opener = button_opens_node(root, fn() { "Many" }, fn(_) { opened.set(true) })
    menu_node(
      root,
      fn() { opened.get() },
      fn(_) { opener },
      fn() {
        let out : Array[MenuItem?] = []
        for i = 0; i < 20; i = i + 1 {
          let label = "Option \{i}"
          out.push(Some(menu_item_of(label, fn() { picked.val = label })))
        }
        out
      },
      "",
      Start,
      0.0,
      false,
      false,
      fn(it) {
        (it.select)()
        opened.set(false)
      },
      fn() { opened.set(false) },
    )
  }, theme=ui_theme_now)
  t.draw()
  t.tap_text("Many")
  t.draw()
  let ticks = fn() { t.haptics().filter(fn(h) { h == @ui.Haptic::TextHandleMove }).length() }
  let (x0, y0) = t.find("Option 1").unwrap()
  let (_, y_before) = t.find("Option 0").unwrap()
  let before = ticks()
  // Drag upward inside the overflowing menu: must scroll, NOT fire scrub haptics or pick an item
  t.touch(0, x0, y0 + 60.0)
  t.touch(1, x0, y0 - 20.0)
  t.touch(2, x0, y0 - 20.0)
  t.draw()
  assert_eq(ticks() - before, 0, msg="overflowing menu vertical drag must scroll, not emit scrub haptics")
  assert_eq(picked.val, "", msg="scrolling drag must not activate an item")
  assert_true(opened.get(), msg="menu stays open after scrolling")
  let y_after = t.find("Option 0").map(fn(p) { p.1 }).unwrap_or(-999.0)
  assert_true(y_after < y_before - 10.0, msg="menu content must have scrolled upward: \{y_before} -> \{y_after}")
}
