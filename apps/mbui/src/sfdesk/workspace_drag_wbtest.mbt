// Guards workspace_drag teardown against removing a newer row registered under the same workspace id.

///|
test "workspace_drag owns keeps a newer row for the same id and ends dragging only for the owner" {
  let rows : Map[String, @view.View] = Map([])
  let dragging = @signals.signal("", same=fn(a, b) { a == b })
  let scroll = @view.Scroll::new()
  let src = @sfbase.made_source()
  let show_first = @signals.signal(true)
  let row2_ref : Ref[@view.View?] = Ref(None)
  let t = @ui.Tester::tree(
    fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      root.show(fn() { show_first.get() }, fn(v) {
        v.box(fn(row1) {
          row1.box(fn(key1) { workspace_drag(row1, key1, src, "ws1", rows, root, scroll, dragging) }) |> ignore
        })
        |> ignore
      })
      root.box(fn(row2) {
        row2_ref.val = Some(row2)
        row2.box(fn(key2) { workspace_drag(row2, key2, src, "ws1", rows, root, scroll, dragging) }) |> ignore
      })
      |> ignore
    },
    w=400.0,
    h=400.0,
    platform=2,
  )
  t.draw()
  let row2 = row2_ref.val.unwrap()
  match rows.get("ws1") {
    Some(v) => assert_true(physical_equal(v, row2))
    None => fail("expected second row to own ws1")
  }
  show_first.set(false)
  t.draw()
  match rows.get("ws1") {
    Some(v) => assert_true(physical_equal(v, row2), msg="retiring older row must not evict newer row for ws1")
    None => fail("older row owns removed newer row from rows map")
  }
}
