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
