// A chat's composer's history (sfpages' composer_recall.mbt): ↑ from the field's first line what the viewer said
// before, ↓ from its last line what they said after, then the draft as it was left; each message's change kept apart,
// undone within it alone; sent as it shows with the draft's files and quotes, the draft back once it goes; nothing
// before it (the input method, the `@` and `/` menus, a selection, a modifier) loses its key.

///|
/// The fixture's chat (s-c1: what 林, the viewer, said there is 2, 6, 7 and on), opened wide, `w` wide; the calls made
/// kept in `calls`, the history's (`chat.said.mine`) answered as `said` says where it says (None: the fixture's).
fn recall_tester(
  calls : Array[Made],
  w? : Double = 1280.0,
  said? : (Json) -> Result[Json, Json]? = fn(_) { None },
) -> (@ui.Tester, Source) {
  new_run()
  let base = fixture("chat")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      if name == "chat.said.mine" {
        match said(params) {
          Some(r) => {
            done(r)
            return
          }
          None => ()
        }
      }
      (base.call)(name, params, done)
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h=800.0)
  t.run_for(@ui.move_most_ms)
  t.draw()
  t.tap_text("发消息")
  t.run_for(@ui.move_most_ms)
  (t, src)
}

///|
let recall_key : String = "ws1/st1:s-c1"

///|
fn recall_field(src : Source) -> @ui.Field {
  // (the draft as its page reads it: by the source it keeps, page_source_for_chat)
  let r : ChatRef = { station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" }
  let page = @sfbase.page_source_for_chat(src, r)
  @signals.untracked(fn() { @sfbase.writing(page, recall_key).field })
}

///|
fn recall_up(t : @ui.Tester) -> Unit {
  t.key(@ui.key_code_up)
  t.run_for(@motion.pop_ms)
}

///|
fn recall_down(t : @ui.Tester) -> Unit {
  t.key(@ui.key_code_down)
  t.run_for(@motion.pop_ms)
}

///|
test "composer history: ↑ ↓ through what the viewer said, each change kept apart, Esc the draft back whole" {
  let calls : Array[Made] = []
  let (t, src) = recall_tester(calls)
  let f = recall_field(src)
  t.type_text("草稿 D")
  // (the draft's own edits, to undo once it is back)
  t.type_text("，还没写完")
  let d = f.text()
  // ↑ from the draft: what was said last, the caret at the end of its (only) line; its foot says when
  recall_up(t)
  assert_eq(f.text(), "还有深色模式也看一下")
  assert_eq(f.selection(), (f.text().length(), f.text().length()))
  assert_true(t.find("历史 · ") is Some(_), msg="its foot says it is the history: \{Repr(t.words().map(fn(x) { x.0 }))}")
  assert_true(t.find("Esc 回草稿") is Some(_), msg="the draft holds words: Esc's way back said")
  // changed: kept as that message's change, never the draft's words
  t.type_text("，顺便")
  let b2 = f.text()
  assert_true(t.find("已改") is Some(_))
  assert_eq(named(calls, "composer.text").filter(fn(c) { text(Some(c.params), "text") == b2 }).length(), 0, msg="the draft's words not told the change")
  // ↑ again: the one before; ↓ back: the change still there
  recall_up(t)
  assert_eq(f.text(), "这里的高度是怎么估的？")
  recall_down(t)
  assert_eq(f.text(), b2)
  // ⌘Z within it alone: back to its words as said, then forward to the change, never past it to the draft
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd)
  assert_eq(f.text(), "还有深色模式也看一下")
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd)
  assert_eq(f.text(), "还有深色模式也看一下", msg="undo stays in the message")
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd | @ui.mod_shift_key)
  assert_eq(f.text(), b2)
  // Esc: the draft whole, its caret where it was, its own edits to undo
  t.key(@ui.key_escape)
  t.run_for(@motion.pop_ms)
  assert_eq(f.text(), d)
  assert_eq(f.selection(), (d.length(), d.length()))
  assert_true(t.find("历史 · ") is None, msg="nothing said of the history once the draft shows")
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd)
  assert_true(f.text() != d && d.has_prefix(f.text()), msg="the draft's own edit undone: \{f.text()}")
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd | @ui.mod_shift_key)
  assert_eq(f.text(), d)
  // ↑ again: the change kept, shown with the one step to undo back to its words
  recall_up(t)
  assert_eq(f.text(), b2)
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd)
  assert_eq(f.text(), "还有深色模式也看一下")
  // ↓ past the newest: the draft
  recall_down(t)
  assert_eq(f.text(), d)
}

///|
test "composer history: the earliest stays and says so; with nothing said before nothing happens" {
  let calls : Array[Made] = []
  let (t, src) = recall_tester(calls)
  let f = recall_field(src)
  recall_up(t)
  recall_up(t)
  recall_up(t)
  assert_eq(f.text(), "帮我把聊天页的列表做成虚拟列表，几千条消息也要滚得顺。")
  // (the pages before: 林's 好，继续。 between Claude's, a run of the same words, one)
  recall_up(t)
  assert_eq(f.text(), "好，继续。")
  recall_up(t)
  assert_eq(f.text(), "好，继续。", msg="no wrapping round")
  assert_true(t.find("最早一条") is Some(_))
  // an empty draft: no Esc said, its way back by ↓
  assert_true(t.find("Esc 回草稿") is None)
  let (t2, src2) = recall_tester([], said=fn(_) { Some(Ok({ "items": [], "first": true, "ceiling": 11 })) })
  recall_up(t2)
  assert_eq(recall_field(src2).text(), "")
  assert_true(t2.find("历史 · ") is None && t2.find("最早一条") is None)
}

///|
test "composer history: the input method, the @ menu, a selection, a modifier and a caret off the first line keep ↑" {
  let calls : Array[Made] = []
  let (t, src) = recall_tester(calls)
  let f = recall_field(src)
  // two lines: ↑ on the second moves the caret, the field's own
  t.type_text("第一行")
  t.key(@ui.key_code_enter, mods=@ui.mod_shift_key)
  t.type_text("第二行")
  recall_up(t)
  assert_eq(f.text(), "第一行\n第二行")
  assert_true(f.selection().1 <= "第一行".length(), msg="the caret on the first line: \{Repr(f.selection())}")
  // a selection
  f.pick(0, 2)
  t.key(@ui.key_code_up)
  assert_eq(f.text(), "第一行\n第二行")
  f.pick(0, 0)
  // what the input method composes
  t.compose("zhong")
  t.key(@ui.key_code_up)
  assert_eq(f.text(), "第一行\n第二行")
  assert_true(f.composing(), msg="still composing")
  f.commit_composing() |> ignore
  // ⌥↑: the chat before, never the history
  let before = named(calls, "chat.said.mine").length()
  t.key(@ui.key_code_up, mods=@ui.mod_alt)
  t.run_for(@ui.move_most_ms)
  assert_eq(named(calls, "chat.said.mine").length(), before)
  ignore(src)
}

///|
test "composer history: the @ menu open keeps ↑ for its choices, a / or @ in a message shown opens no menu" {
  let calls : Array[Made] = []
  let said = fn(_p : Json) -> Result[Json, Json]? {
    Some(
      Ok({
        "items": [
          { "key": "s:3", "seq": 3, "text": "/release-check 跑一下", "when": "14:05" },
          { "key": "s:5", "seq": 5, "text": "看 @发布 那条", "when": "14:06" },
        ],
        "first": true,
        "ceiling": 9,
      }),
    )
  }
  let (t, src) = recall_tester(calls, said~)
  let f = recall_field(src)
  t.type_text("@")
  t.run_for(@motion.pop_ms)
  assert_true(t.find("引用对话") is Some(_))
  t.key(@ui.key_code_up)
  assert_eq(f.text(), "@", msg="↑ is the @ menu's")
  t.key(@ui.key_escape)
  t.run_for(@motion.pop_out_ms)
  t.backspace()
  recall_up(t)
  assert_eq(f.text(), "看 @发布 那条")
  t.run_for(@motion.pop_ms)
  assert_true(t.find("引用对话") is None, msg="no @ menu of words nobody typed")
  recall_up(t)
  assert_eq(f.text(), "/release-check 跑一下")
  t.run_for(@motion.pop_ms)
  assert_true(t.find("调用 Skill") is None, msg="no / menu of words nobody typed")
}

///|
test "composer history: on a narrow field ↑ lands at the end of a long message's first line and goes on from there" {
  let calls : Array[Made] = []
  let long = "这一条说得很长：先把发布清单从头到尾过一遍，签名、更新日志、商店截图、深色模式，还有夜里的构建，再分人去做，最后统一验收"
  let said = fn(_p : Json) -> Result[Json, Json]? {
    Some(
      Ok({
        "items": [
          { "key": "s:3", "seq": 3, "text": "更早的一句", "when": "14:05" },
          { "key": "s:5", "seq": 5, "text": long, "when": "14:06" },
        ],
        "first": true,
        "ceiling": 9,
      }),
    )
  }
  let (t, src) = recall_tester(calls, w=390.0, said~)
  let f = recall_field(src)
  recall_up(t)
  assert_eq(f.text(), long)
  let (a, c) = f.selection()
  assert_eq(a, c)
  assert_true(c > 0 && c < long.length(), msg="the end of its first line, not of all of it: \{c}")
  assert_eq(f.caret_lines(), (true, false), msg="shown on its first line")
  // ↑ from there: the one before, the caret never dropping to its second line
  recall_up(t)
  assert_eq(f.text(), "更早的一句")
  // ↓: the long one, the caret at its end (its last line), ↓ again the draft
  recall_down(t)
  assert_eq(f.text(), long)
  assert_eq(f.selection(), (long.length(), long.length()))
  assert_eq(f.caret_lines().1, true)
  recall_down(t)
  assert_eq(f.text(), "")
}

///|
test "composer history: sent from a message shown, it goes as it shows and the draft comes back, its words never told" {
  let calls : Array[Made] = []
  let (t, src) = recall_tester(calls)
  let f = recall_field(src)
  t.type_text("草稿 D")
  recall_up(t)
  t.type_text("！")
  let b2 = f.text()
  t.enter()
  t.run_for(@ui.move_most_ms)
  let took = named(calls, "composer.take")
  assert_eq(took.length(), 1)
  assert_eq(text(Some(took[0].params), "text"), b2, msg="taken with the words shown")
  assert_eq(named(calls, "chat.send").map(fn(c) { text(Some(c.params), "text") }), [b2])
  assert_eq(named(calls, "composer.text").filter(fn(c) { text(Some(c.params), "text") == b2 }).length(), 0)
  // the draft back, the history over; what was changed let go of once sent
  assert_eq(f.text(), "草稿 D")
  assert_true(t.find("历史 · ") is None)
  let kept = named(calls, "composer.recall").filter(fn(c) { field(Some(c.params), "edits") is Some(_) })
  assert_true(kept.length() >= 2, msg="kept as changed, then let go of")
  assert_eq(field(Some(kept[kept.length() - 1].params), "edits"), Some(Json::object({})))
}

///|
test "composer history: older ones read while the station is not reached say to go on once it is, never the earliest" {
  let calls : Array[Made] = []
  let said = fn(_p : Json) -> Result[Json, Json]? { Some(Ok({ "items": [], "first": false, "ceiling": 40, "waiting": true })) }
  let (t, src) = recall_tester(calls, said~)
  recall_up(t)
  assert_eq(recall_field(src).text(), "")
  assert_true(t.find("连接后再按 ↑ 继续") is Some(_), msg="\{Repr(t.words().map(fn(x) { x.0 }))}")
  assert_true(t.find("最早一条") is None)
}

///|
test "composer history: another chat in its pane lets it go, the draft back whole and the change kept; a resize keeps it" {
  let calls : Array[Made] = []
  let (t, src) = recall_tester(calls)
  let f = recall_field(src)
  t.type_text("草稿 D")
  t.type_text("，还没写完")
  let d = f.text()
  recall_up(t)
  t.type_text("！")
  let b2 = f.text()
  // (another width: its page laid out anew, the same chat showing all along: still the message shown)
  t.resize(900.0, 800.0)
  t.run_for(@ui.move_most_ms)
  assert_eq(f.text(), b2, msg="the same chat showing keeps its history")
  t.resize(1280.0, 800.0)
  t.run_for(@ui.move_most_ms)
  assert_eq(f.text(), b2)
  // another chat in its pane, then back: the draft, its caret and its own edits to undo; the change kept
  open_chat({ station: "ws1/st1", session: "s-c2", title: "首页的列表改成按天分组", station_name: "Willow" })
  t.run_for(@ui.move_most_ms)
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  t.run_for(@ui.move_most_ms)
  assert_eq(f.text(), d, msg="back to the draft as the chat comes again")
  assert_eq(f.selection(), (d.length(), d.length()))
  assert_true(t.find("Esc 回草稿") is None, msg="nothing said of the history")
  if !f.focused() {
    t.tap_text("草稿 D")
    t.run_for(@ui.move_most_ms)
  }
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd)
  assert_true(f.text() != d && d.has_prefix(f.text()), msg="the draft's own edit undone: \{f.text()}")
  t.key(@ui.key_of_char('z'), mods=@ui.mod_cmd | @ui.mod_shift_key)
  assert_eq(f.text(), d)
  f.pick(d.length(), d.length())
  recall_up(t)
  assert_eq(f.text(), b2, msg="the change still there")
}
