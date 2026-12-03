///|
test "chat page (大屏, a mouse): ⌘A over a message's words picks nothing more, Edit › Select All not offered, no row lit as the chat scrolls; with the composer focused, the composer's" {
  @ui.host_image_bytes_known([("src/sfapp/select_all_chat_wbtest.mbt", 159102)])
  new_run()
  let src = fixture("chat")
  open_fixture_over("chat", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0)
  t.run_for(@ui.move_most_ms)
  let mut found : (Double, Double, Double, Double)? = None
  for _ in 0..<12 {
    match t.run_rects("高度先按 90 估") {
      [r, ..] if r.1 > 180.0 && r.1 < 620.0 => {
        found = Some(r)
        break
      }
      _ => {
        t.wheel(640.0, 400.0, -200.0)
        t.run_for(@ui.move_most_ms)
      }
    }
  }
  guard found is Some((px, py, _, ph)) else { fail("message words not drawn") }
  // (the composer focused, as a chat opens: ⌘A its own, what the click picked as it was)
  t.tap(px + 6.0, py + ph / 2.0)
  t.draw()
  let clicked = t.ctx().selected_text()
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.draw()
  assert_false(@ui.picked_is_all())
  assert_eq(t.ctx().selected_text(), clicked)
  // (the composer let go of, a message's words pressed: ⌘A picks nothing more, as before)
  t.ctx().blur()
  t.draw()
  t.tap(px + 6.0, py + ph / 2.0)
  t.draw()
  let clicked = t.ctx().selected_text()
  assert_eq(t.edit_can() & @hostapi.text_menu_select_all, 0, msg="Select All not offered over a chat's words")
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.draw()
  assert_false(@ui.picked_is_all())
  assert_eq(t.ctx().selected_text(), clicked, msg="what the click picked, nothing more")
  let lit = fn() {
    let mut n = 0
    for d in @ui.view_tree().unwrap().drawn() {
      if d.runs_picked.0 < d.runs_picked.1 {
        n = n + 1
      }
    }
    n
  }
  assert_true(lit() <= 1, msg="no more lit than the paragraph clicked")
  for _ in 0..<6 {
    t.wheel(640.0, 400.0, -500.0)
    t.run_for(@ui.move_most_ms)
  }
  assert_true(lit() <= 1, msg="no row scrolled in lit")
  t.key(@ui.key_code_copy, mods=@ui.mod_cmd)
  assert_eq(t.ctx().selected_text(), clicked, msg="what is copied what the click picked")
}
