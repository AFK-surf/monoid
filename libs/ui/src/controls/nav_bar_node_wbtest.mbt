// The bar as nodes (nav_bar_node): back only where it says where to. With nowhere back (a folder's page in a pane beside
// its list on 中屏: files_page_node's narrow_folder_node, its frame's back None) it has none: no chevron saying nothing,
// pressed to go nowhere, unnamed to a screen reader (Tester::hold_named stopped every frame of it, switches_still's
// 中屏 drive and the player's pages, main 2026-11-17).

///|
test "nav bar node: back where it says where to; with nowhere back, no back at all and nothing unnamed to press; the title where it was" {
  let back = @signals.signal("文件")
  let t = @ui.Tester::new(fn(_) {  }, w=400.0, h=200.0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) { nav_bar_node(root, fn() { back.get() }, fn() { "文档" }, fn() {  }) })
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Link, label="文件") is Some(_))
  let title = t.locate("文档")
  @ui.view_tree().unwrap().event(t.time(), fn() { back.set("") })
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Link) is None)
  assert_true(t.find("文件") is None)
  assert_eq(t.locate("文档"), title)
  // (somewhere to go again: back as it was)
  @ui.view_tree().unwrap().event(t.time(), fn() { back.set("文件") })
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Link, label="文件") is Some(_))
  // (icon-only 40x40 circular back button matching narrow_page_node and chat_bar_node: no visible back text)
  let rect = t.get(Link, label="文件").rect
  assert_true((rect.0 - pg_back_pill_x).abs() < 0.5, msg="back x=\{rect.0}")
  assert_true((rect.1 - pg_back_top).abs() < 0.5, msg="back y=\{rect.1}")
  assert_true((rect.2 - pg_back_pill_h).abs() < 0.5 && (rect.3 - pg_back_pill_h).abs() < 0.5, msg="back circle=\{Repr(rect)}")
  assert_true(t.find("文件") is None, msg="no visible text inside circular back button")
}

///|
test "nav bar node: dismiss=true draws close icon (×) instead of chevron-left (<) and keeps Link label" {
  for dismiss in [false, true] {
    let t = @ui.Tester::new(fn(_) {  }, w=390.0, h=844.0, platform=2)
    @ui.set_view_app(fn(root) {
      nav_bar_node(root, fn() { if dismiss { "取消" } else { "文件" } }, fn() { "新对话" }, fn() {  }, dismiss~)
    })
    t.draw()
    let label = if dismiss { "取消" } else { "文件" }
    let rect = t.get(Link, label~).rect
    assert_true((rect.0 - pg_back_pill_x).abs() < 0.5 && (rect.1 - pg_back_top).abs() < 0.5, msg="dismiss=\{dismiss}: \{Repr(rect)}")
    assert_true((rect.2 - pg_back_pill_h).abs() < 0.5 && (rect.3 - pg_back_pill_h).abs() < 0.5, msg="dismiss=\{dismiss}: \{Repr(rect)}")
    assert_true(t.find(label) is None, msg="dismiss=\{dismiss}: no visible text")
    assert_eq(t.locate("icon:close").length(), if dismiss { 1 } else { 0 }, msg="dismiss=\{dismiss}: close icon")
    assert_eq(t.locate("icon:chevron-left").length(), if dismiss { 0 } else { 1 }, msg="dismiss=\{dismiss}: chevron-left icon")
  }
}
