///|
test "a suggested follow-up fills the draft only after Tab, Right, or a tap" {
  for key in [Some(@ui.key_tab), Some(@ui.key_code_right), None] {
    new_run()
    let src = fixture("chat")
    let r : ChatRef = { station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" }
    open_chat(r)
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=700.0, h=844.0, platform=0)
    t.draw()
    t.run_for(@ui.move_most_ms)
    let prompt = "给我看看更新后的截图"
    assert_true(t.find(prompt) is None)
    exp_set(t, src, ["promptSuggestions"], true)
    assert_true(t.find(prompt) is Some(_))
    let input = t.semantics().filter(fn(s) { s.role == @ui.Role::TextField }).last().unwrap()
    t.tap(input.rect.0 + input.rect.2 / 2.0, input.rect.1 + input.rect.3 / 2.0)
    t.run_for(@ui.move_most_ms)
    t.type_text("x")
    assert_eq(t.ime().1, "x")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find(prompt) is None)
    t.ime_state("", 0, 0)
    t.draw()
    t.compose("给我")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find(prompt) is None)
    t.key(@ui.key_code_right)
    assert_true(t.ime().1 != prompt)
    t.ime_state("", 0, 0)
    t.type_text("给我")
    t.run_for(@ui.move_most_ms)
    assert_eq(t.ime().1, "给我")
    assert_true(t.find(prompt) is Some(_))
    t.key(@ui.key_code_left)
    assert_eq(t.ime().2, 1)
    t.key(@ui.key_code_right)
    assert_eq(t.ime().1, "给我")
    assert_eq(t.ime().2, 2)
    match key {
      Some(k) => t.key(k)
      None => t.tap_text(prompt)
    }
    assert_eq(t.ime().1, prompt)
    assert_true(t.ime().0)
    t.type_text("。")
    assert_eq(t.ime().1, prompt + "。")
    assert_true(t.find(prompt) is None)
  }
}
