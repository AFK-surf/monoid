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
