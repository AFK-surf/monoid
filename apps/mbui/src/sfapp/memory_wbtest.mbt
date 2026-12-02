// 记忆 as a place of the bottom bar (the page itself: src/sfpages memory_wbtest.mbt): the top bar names it.

///|
test "记忆 as a place of the bottom bar: the top bar names it, no title of its own" {
  new_run()
  let src = fixture("settings")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=900.0, platform=2)
  t.draw()
  app.nav.replace(Place("memories"))
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("发布流程") is Some(_))
  // no large title of its own under the top bar's
  assert_false(t.words().any(fn(w) { w.0 == "记忆" && w.4 > 30.0 && w.5 > 0.5 }), msg=t.drawn_text())
}

///|
test "记忆, 关于, 更新日志, 一台 station 的记忆, 归档, 一台 station 的归档 and 自动决策 as places of the bottom bar, made once: the top bar names each and has settings, what it holds under it; the window wider, the same place still shows" {
  // (each place's words read in its own run, once it has begun: read before, they are the run before's)
  let cases : Array[(String, () -> String)] = [
    ("memories", fn() { "发布流程" }),
    ("about", fn() { "服务条款" }),
    ("changelog", fn() { "10 月 19 日" }),
    ("memory:ws1/st1", fn() { "发布流程" }),
    ("archiving", fn() { "Willow" }),
    ("archiving:ws1/st1", fn() { "按模型判断" }),
    ("decisions-settings", fn() { @sf.t("web-pages.automaticDecisions.completion") }),
  ]
  for case in cases {
    let (place, said) = case
    new_run()
    let src = fixture("settings")
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=900.0, platform=2)
    let words = said()
    t.draw()
    app.nav.replace(Place(place))
    t.draw()
    t.run_for(@ui.move_most_ms)
    guard t.rect_of(words) is Some((_, y, _, _)) else { fail("\{place}: \{words} not shown") }
    // (the top bar: the place's name and settings, what the page holds under it)
    let label = place_label(place)
    guard t.words().search_by(fn(w) { w.0 == label && w.5 > 0.5 }) is Some(i) else { fail("\{place}: no top bar's name") }
    let name_y = t.words()[i].2
    assert_true(name_y < y, msg="\{place}: the bar over what it holds: \{name_y} \{y}")
    let settings = t.get(Button, label=tr("android-chat.home.settings"))
    assert_true(settings.rect.1 < y, msg="\{place}: settings in the bar")
    // (no large title of its own under the bar's)
    assert_false(t.words().any(fn(w) { w.0 == label && w.4 > 30.0 && w.5 > 0.5 }), msg="\{place}: \{t.drawn_text()}")
    // (wider: on the tape, then beside the sidebar, the place shown still)
    for w in [600.0, 1280.0] {
      t.resize(w, 900.0)
      t.run_for(@ui.move_most_ms)
      assert_true(app.nav.top() == Place(place), msg="\{place} at \{w}")
      assert_true(t.find(words) is Some(_), msg="\{place} at \{w}: \{t.drawn_text()}")
    }
  }
}

///|
test "一台 station 的记忆 as a place, become another station's in its place, on each screen: that station's memory asked for, its name and rows the tree's" {
  for w in [390.0, 700.0, 1280.0] {
    new_run()
    let asked : Array[String] = []
    let src = topic_asked(fixture("settings"), "memory", "station", asked)
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h=900.0, platform=2)
    t.draw()
    app.nav.replace(Place("memory:ws1/st1"))
    t.draw()
    t.run_for(@ui.move_most_ms)
    let first = (asked.last(), tree_words_drawn().iter().any(fn(o) { o.contains("发布流程") }))
    app.nav.become(Place("memory:ws1/st2"))
    t.run_for(@ui.move_most_ms)
    let own = tree_words_drawn()
    assert_eq(
      (first, asked.last(), own.iter().any(fn(o) { o.contains("发布流程") })),
      ((Some("ws1/st1"), true), Some("ws1/st2"), true),
      msg="at \{w}: \{Repr(own)}",
    )
  }
}

///|
test "一台 station 的记忆 as a place over another place, on the tape and wide: no back over it, in the page nor in the tape's bar (a place of the rail's has none, whatever is under it)" {
  for w in [700.0, 1280.0] {
    new_run()
    let src = fixture("settings")
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h=900.0, platform=0)
    t.draw()
    let back = @sfbase.back_label(Place("memories"))
    let backs = fn() { t.semantics().filter(fn(s) { s.label == back && !s.hidden }).length() }
    app.nav.replace(Place("memories"))
    t.run_for(@ui.move_most_ms)
    @sfdesk.bring_page()
    t.run_for(@ui.move_most_ms)
    let alone = backs()
    app.nav.push(Place("memory:ws1/st1"))
    t.run_for(@ui.move_most_ms)
    // (on the tape, its panel the one in use: what its bar says read out)
    @sfdesk.bring_page()
    t.run_for(@ui.move_most_ms)
    assert_true(tree_words_drawn().iter().any(fn(o) { o.contains("发布流程") }), msg="at \{w}: \{Repr(tree_words_drawn())}")
    assert_eq(backs(), alone, msg="a back over it at \{w}")
  }
}

///|
test "关于 as a place of the bottom bar become 版本 in its place (another of its names): the same page, its top bar named anew" {
  new_run()
  let src = fixture("settings")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=900.0, platform=2)
  t.draw()
  app.nav.replace(Place("about"))
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(place_label("about")) is Some(_), msg="named 关于's")
  app.nav.replace(Place("version"))
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("服务条款") is Some(_), msg="the same page")
  if place_label("version") != place_label("about") {
    assert_true(t.find(place_label("version")) is Some(_), msg="named anew: \{t.drawn_text()}")
    assert_true(t.find(place_label("about")) is None, msg="the old name gone")
  }
}

///|
/// The global memory's page open in the whole app at `w` (`platform`): its settings first, then the page over them.
fn memory_doc_open(w : Double, h : Double, platform : Int) -> @ui.Tester {
  new_run()
  let src = fixture("settings")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
  t.draw()
  @sfbase.open_page(Settings)
  t.run_for(@ui.move_most_ms)
  @sfbase.open_page(Setting(MemoryDoc("ws1/st1", "", 0)))
  t.run_for(@ui.move_most_ms)
  // (on the tape, the page brought over, as choosing it in the sidebar does)
  if @sfdesk.wide.tape.get() {
    @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Page))
    t.run_for(@ui.move_most_ms)
  }
  t
}

///|
test "a memory page on every screen, the tape's (中屏, its title in the frame's bar) too: 编辑 there and editing" {
  for win in [(390.0, 844.0, 2), (800.0, 800.0, 0), (1280.0, 800.0, 0)] {
    let (w, h, platform) = win
    let t = memory_doc_open(w, h, platform)
    let at = "\{w}"
    assert_true(t.query(Button, label="编辑") is Some(_), msg="\{at}: 编辑")
    t.click(Button, label="编辑")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("MEMORY.md ·") is Some(_), msg="\{at}: editing: \{t.drawn_text()}")
  }
}

///|
/// The global memory's page being edited, a change not saved, at `w` (memory_doc_open's).
fn memory_doc_dirty(w : Double, h : Double, platform : Int) -> @ui.Tester {
  let t = memory_doc_open(w, h, platform)
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  t.click(TextField, label="全局记忆")
  t.type_text("x")
  t
}

///|
test "back while a memory page has changes not saved, the system's (a key, Android's gesture, the edge's swipe) and the shell's: asked first, the page kept till it is let go" {
  let doc : Page = Setting(MemoryDoc("ws1/st1", "", 0))
  for win in [(390.0, 844.0, 2), (800.0, 800.0, 0), (1280.0, 800.0, 0)] {
    let (w, h, platform) = win
    let at = "\{w}"
    // the system's back, as a key or a back button asks it
    let t = memory_doc_dirty(w, h, platform)
    t.back()
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("放弃修改？") is Some(_), msg="\{at}: back asked first")
    assert_true(app.nav.top() == doc, msg="\{at}: back: the page kept")
    t.click(Button, label="放弃修改")
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() != doc, msg="\{at}: back: gone once let go")
    // the system's back gesture, gone through
    let t = memory_doc_dirty(w, h, platform)
    t.back_gesture(w * 0.6, true)
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() == doc, msg="\{at}: gesture: the page kept")
    assert_true(t.find("放弃修改？") is Some(_), msg="\{at}: gesture asked first")
    // the shell's back (its bar, ⌘[)
    let t = memory_doc_dirty(w, h, platform)
    match @sfbase.back_step() {
      Some(go) => go()
      None => fail("\{at}: no back")
    }
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("放弃修改？") is Some(_) && app.nav.top() == doc, msg="\{at}: shell's back asked first")
    // nothing changed: back at once, nothing asked
    let t = memory_doc_open(w, h, platform)
    t.click(Button, label="编辑")
    t.run_for(@ui.move_most_ms)
    t.back()
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("放弃修改？") is None && app.nav.top() != doc, msg="\{at}: unchanged, gone at once")
  }
}

///|
test "a memory page's changes not saved stay as the window turns 中屏 from 小屏 (390 to 800): still editing, the same words, and they save" {
  let t = memory_doc_dirty(390.0, 844.0, 2)
  let typed = t.field_words()
  assert_true(typed.contains("x"), msg="typed: \{typed}")
  t.resize(800.0, 844.0)
  t.run_for(@ui.move_most_ms)
  if @sfdesk.wide.tape.get() {
    @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Page))
    t.run_for(@ui.move_most_ms)
  }
  assert_true(t.find("MEMORY.md ·") is Some(_), msg="still editing: \{t.drawn_text()}")
  t.click(TextField, label="全局记忆")
  assert_eq(t.field_words(), typed)
  t.click(Button, label="保存")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("MEMORY.md ·") is None, msg="saved: \{t.drawn_text()}")
  assert_true(t.find("放弃修改？") is None)
}
