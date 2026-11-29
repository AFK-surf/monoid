///|
test "wide: hovering 对话, 用量, Station, and Profile on the rail shows only their tip and no hover card" {
  let calls : Array[Made] = []
  let t = wide_tester(calls)
  t.host_says_finger(Some(false))
  let shown_tip = fn(tip_text : String) {
    t.words().filter(fn(w) { w.0 == tip_text && w.5 > 0.5 })
  }
  let places = [
    ("对话", "对话"),
    ("用量", "用量"),
    ("Station：" + @sfdesk.rail_stations_label(fixture("home"), "ws1"), "Station：" + @sfdesk.rail_stations_label(fixture("home"), "ws1")),
    ("Profile", "Profile"),
  ]
  for entry in places {
    let (label, tip_text) = entry
    let place = t.query(Button, label~).unwrap()
    let (x, y, w, h) = place.rect
    assert_eq(shown_tip(tip_text).length(), 0, msg=label + ": tip hidden before hover")
    t.move_to(x + w / 2.0, y + h / 2.0)
    t.run_for(@sf.tip_delay_ms * 2.0)
    assert_eq(shown_tip(tip_text).length(), 1, msg=label + ": tip shown")
    assert_true(t.find("3 个对话正在运行") is None, msg=label + ": no chats hover card")
    assert_true(t.find("近 7 天折合") is None, msg=label + ": no usage hover card")
    assert_true(t.find("分享卡片") is None, msg=label + ": no share button in hover card")
    assert_true(t.query(Button, label="分享卡片") is None, msg=label + ": no share button")
    assert_eq(t.corner_faults(), [], msg=label + ": corner_faults")
    assert_eq(t.contrast_faults(), [], msg=label + ": contrast_faults")
    assert_eq(t.squeeze_faults(), [], msg=label + ": squeeze_faults")
    t.move_to(x + w + 600.0, y + h / 2.0)
    t.run_for(@sf.tip_delay_ms * 2.0)
    assert_eq(shown_tip(tip_text).length(), 0, msg=label + ": tip gone")
  }
}
