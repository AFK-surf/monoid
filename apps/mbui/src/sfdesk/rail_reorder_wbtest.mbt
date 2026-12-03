// Guards RailReorder's rows against a row let go removing a newer row made for the same key, and its lift ended only
// by the row that holds it.

///|
test "a row of a reordered list let go keeps a newer row for the same key, and sets a lifted key down only as its own row goes" {
  let show_first = @signals.signal(true)
  let row2_ref : Ref[@view.View?] = Ref(None)
  let rr_ref : Ref[RailReorder?] = Ref(None)
  let t = @ui.Tester::tree(
    fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      let scroll = @view.Scroll::new()
      let rr = RailReorder::new(root, root, scroll, fn() { ["ws1"] }, pitch=36.0, side=30.0, save=fn(_, _, _) {  })
      rr_ref.val = Some(rr)
      root.show(fn() { show_first.get() }, fn(v) {
        v.box(fn(row1) { row1.box(fn(key1) { rr.row("ws1", row1, key1, key1, fn() { true }) }) |> ignore }) |> ignore
      })
      root.box(fn(row2) {
        row2_ref.val = Some(row2)
        row2.box(fn(key2) { rr.row("ws1", row2, key2, key2, fn() { true }) }) |> ignore
      })
      |> ignore
    },
    w=400.0,
    h=400.0,
    platform=2,
  )
  t.draw()
  let rr = rr_ref.val.unwrap()
  let row2 = row2_ref.val.unwrap()
  match rr.rows.get("ws1") {
    Some(r) => assert_true(physical_equal(r.row, row2))
    None => fail("expected the second row to be ws1's")
  }
  rr.held.set("ws1")
  show_first.set(false)
  t.draw()
  match rr.rows.get("ws1") {
    Some(r) => assert_true(physical_equal(r.row, row2), msg="the older row let go must not remove the newer one")
    None => fail("the older row let go removed the newer row for ws1")
  }
  assert_eq(rr.held.get(), "", msg="ws1's lift ended as a row of it went")
  rr.held.set("")
}
