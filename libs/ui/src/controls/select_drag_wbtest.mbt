///|
test "form picker commits a release through the presenter" {
  let value = @signals.signal("System")
  let t = @ui.Tester::new(fn(_) {  }, platform=1, w=390.0, h=844.0)
  @ui.set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    select_node(root, fn() { value.get() }, fn() { [("System", "System"), ("English", "English")] },
      fn(v) { value.set(v) })
    presented_nodes(root)
  }, theme=ui_theme_now)
  t.draw()
  let (x, y) = t.find("System").unwrap()
  t.touch(0, x, y)
  t.touch(1, x, y + 20.0)
  t.draw()
  let (a, b) = t.find("English").unwrap()
  t.touch(1, a, b)
  assert_eq(value.get(), "System")
  t.touch(2, a, b)
  t.draw()
  assert_eq(value.get(), "English")
}
