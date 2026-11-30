// The draft can wait for an input method to finish without inferring its state from the text it displays.

///|
test "a field tells composition start, commit, cancellation and app writes with its text as one change" {
  let f = Field::new()
  let t = Tester::new(fn(_) {  }, w=300.0, h=100.0, platform=0)
  set_view_app(fn(root) { field(root, f) |> ignore })
  t.draw()
  f.focus()
  let seen : Array[(Bool, String, String)] = []
  let stop = @signals.effect(fn() { seen.push((f.composing(), f.text(), f.composed_said())) })
  on_text(1, "中", 1, 0)
  on_text(2, "", 0, 0)
  assert_eq(seen, [(false, "", ""), (true, "", "中"), (false, "中", "中")], msg="commit: the same displayed words still end composing")
  on_text(1, "x", 1, 0)
  on_text(1, "", 0, 0)
  assert_eq(seen.last(), Some((false, "中", "中")), msg="cancel: composing ends without a committed edit")
  on_text(1, "y", 1, 0)
  f.set("server")
  assert_eq(seen.last(), Some((false, "server", "server")), msg="set: the text and composition change together")
  on_text(1, "z", 1, 0)
  let before = seen.length()
  assert_eq(f.take(), "serverz")
  assert_eq(seen.length(), before + 1)
  assert_eq(seen.last(), Some((false, "", "")), msg="take: the committed text and its removal are one change")
  stop()
}

///|
test "an Android composing region tells when its state is applied and when it is committed" {
  let field = Field::new(text="a")
  let t = Tester::new(fn(c) { c.editor("field", field~) |> ignore }, w=300.0, h=100.0, platform=2)
  t.tap(20.0, 20.0)
  let seen : Array[(Bool, String, String)] = []
  let stop = @signals.effect(fn() { seen.push((field.composing(), field.text(), field.composed_said())) })
  t.ime_state("a你", 2, 2, ca=1, cb=2)
  t.ime_state("a你", 2, 2)
  assert_eq(seen, [(false, "a", "a"), (true, "a", "a你"), (false, "a你", "a你")])
  stop()
}

///|
test "Field::commit_composing commits an Android underlined composition and tells the host to let it go" {
  let field = Field::new()
  let t = Tester::new(fn(c) { c.editor("field", field~) |> ignore }, w=300.0, h=100.0, platform=2)
  t.tap(20.0, 20.0)
  // committed prefix plus underlined English word
  t.ime_state("say world", 9, 9, ca=4, cb=9)
  assert_eq(field.text(), "say ")
  assert_eq(field.composed_said(), "say world")
  assert_true(field.composing())
  assert_eq(t.ime_let_go(), 0)
  assert_eq(field.commit_composing(), "say world")
  assert_false(field.composing())
  assert_eq(field.text(), "say world")
  t.draw()
  assert_eq(t.ime_let_go(), 1)
  assert_eq(t.ime(), (true, "say world", 9, 9))
  // calling again with nothing composing does not tell the host again
  assert_eq(field.commit_composing(), "say world")
  t.draw()
  assert_eq(t.ime_let_go(), 1)
  // empty field with only an underlined word, committed then cleared (as composer send does)
  field.set("")
  t.draw()
  t.ime_state("world", 5, 5, ca=0, cb=5)
  assert_eq(field.text(), "")
  assert_eq(field.composed_said(), "world")
  assert_eq(field.commit_composing(), "world")
  field.set("")
  t.draw()
  assert_eq(t.ime_let_go(), 2)
  assert_eq(t.ime(), (true, "", 0, 0))
}

///|
test "the field caret and IME window follow the end of the selected range in marked text" {
  let f = Field::new()
  let t = field_in(true, f, 200.0, [])
  let caret = fn() {
    let drawn = t.drawn_rects().filter(fn(r) { r.4 == f.st.caret_color })
    (drawn, t.ime_rect())
  }
  // Record the same positions in committed text, including a caret inside the pinyin.
  f.set("前leisi后", caret=6)
  t.draw()
  let end = caret()
  f.pick(3, 3)
  t.draw()
  let middle = caret()
  assert_true(end.0.length() == 1 && middle.0.length() == 1 && end.1.0 > middle.1.0)
  f.set("前后", caret=1)
  for (start, length, expected) in [(0, 5, end), (1, 1, middle), (2, 0, middle)] {
    on_text(1, "leisi", start, length)
    t.draw()
    assert_eq(caret(), expected)
    assert_eq(f.selection(), (1, 1))
  }
  t.type_text("类似")
  assert_eq((f.text(), f.selection()), ("前类似后", (3, 3)))
}

///|
test "a narrow field scrolls to the IME caret when only the marked selection changes" {
  for lines in [1, 2] {
    let f = Field::new()
    let t = field_in(true, f, 30.0, [], max_lines=lines)
    let marked = "leisi leisi leisi leisi"
    on_text(1, marked, 0, marked.length())
    t.draw()
    assert_true(f.st.scroll_x > 0.0 || f.st.scroll > 0.0)
    on_text(1, marked, 0, 0)
    t.draw()
    assert_eq((f.st.scroll_x, f.st.scroll), (0.0, 0.0))
  }
}
