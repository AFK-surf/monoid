// Experimental selection intent inference (实验性功能 › 选中文本自动推测意图):
// off by default (selection pill/bar unchanged); when enabled, selecting text in a chat shows 推测意图 beside 引用,
// calls `chat.selectionIntent`, and displays the inferred intent and direct reply in a panel.

///|
test "选中文本自动推测意图: off by default; when enabled, finger selection offers 推测意图 and opens the reply panel" {
  new_run()
  let calls : Array[(String, Json)] = []
  let src = fixture("chat")
  let reply = "## 步骤\n\n1. 改版本号\n2. 写更新说明\n3. 打包并上传"
  let orig_call = src.call
  let src : Source = {
    ..src,
    call: fn(name, params, cb) {
      calls.push((name, params))
      if name == "chat.selectionIntent" {
        cb(Ok({ "reply": Json::string(reply) }))
      } else {
        orig_call(name, params, cb)
      }
    },
  }
  open_fixture_over("chat", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  t.run_for(@ui.move_most_ms)

  // Locate a message with words to select.
  for _ in 0..<12 {
    match t.run_rects("高度先按 90 估") {
      [(_, py, _, _), ..] if py > 180.0 && py < 680.0 => break
      _ => {
        t.wheel(195.0, 400.0, -200.0)
        t.run_for(@ui.move_most_ms)
      }
    }
  }
  guard t.run_rects("高度先按 90 估") is [(px, py, _, ph), ..] else { fail("message words not drawn") }

  // 1. Default off: no 推测意图 button.
  t.press_at(px + 6.0, py + ph / 2.0)
  t.run_for(@ui.long_press_ms)
  t.release(px + 6.0, py + ph / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Button, label="引用") is Some(_))
  assert_true(t.query(Button, label="戳一下") is None)
  @ui.picked_let_go()
  t.run_for(@ui.move_most_ms)

  // 2. Turn on the experimental switch.
  exp_set(t, src, ["selectionIntent"], true)
  assert_true(@sfbase.selection_intent_feature.get())

  // 3. Long-press again: 戳一下 appears beside 引用.
  t.press_at(px + 6.0, py + ph / 2.0)
  t.run_for(@ui.long_press_ms)
  t.release(px + 6.0, py + ph / 2.0)
  t.run_for(@ui.move_most_ms)
  guard t.query(Button, label="戳一下") is Some(btn) else { fail("no 戳一下 button when feature is enabled") }
  let (bx, by, bw, bh) = btn.rect
  t.tap(bx + bw / 2.0, by + bh / 2.0)
  t.run_for(@ui.move_most_ms)

  // 4. `chat.selectionIntent` was called and the panel shows the direct reply with Pin and Copy actions.
  let asked = calls.filter(fn(c) { c.0 == "chat.selectionIntent" })
  assert_eq(asked.length(), 1, msg="expected one chat.selectionIntent call")
  assert_true(t.find("打包并上传") is Some(_), msg="reply not shown")
  assert_true(t.find("## 步骤") is None, msg="the heading renders without its markers")
  let drawn = @ui.view_tree().unwrap().drawn()
  guard drawn.iter().find_first(fn(d) { d.words.contains("打包并上传") }) is Some(reply_d) else {
    fail("reply node not drawn")
  }
  guard drawn.iter().find_first(fn(d) { d.words == "戳一下" }) is Some(title_d) else {
    fail("title node not drawn")
  }
  assert_eq(reply_d.words_look.size, @sf.theme().t.meta, msg="poke reply uses meta size")
  assert_eq(title_d.words_look.size, @sf.theme().t.meta, msg="poke title uses meta size")
  assert_true(reply_d.words_look.size < @sfpages.body_size, msg="poke reply smaller than chat body prose")
  assert_true(t.query(Button, label="固定") is Some(_))
  assert_true(t.query(Button, label="复制") is Some(_))

  assert_true(drawn.iter().any(fn(d) {
    match d.glass {
      Some(g) => g.ground_only && (g.solid & 0xFFL) == 0xFFL && d.w >= 300.0
      None => false
    }
  }), msg="phone sheet hides the chat underneath")

  // 5. Clicking 固定 pins the reply into the chat, closes the panel, and supports collapse/unpin.
  t.click(Button, label="固定")
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfbase.pinned_intents_for("ws1/st1:s-c1").length(), 1)
  assert_true(t.find("打包并上传") is Some(_), msg="pinned card not visible in chat")
  assert_eq(@sfbase.pinned_intents_for("ws1/st1:s-c1")[0].reply, reply)
  t.click(Button, label="收起")
  t.run_for(@ui.move_most_ms)
  assert_true(@sfbase.pinned_intents_for("ws1/st1:s-c1")[0].collapsed)
  assert_true(t.find("## 步骤") is None, msg="the preview renders the first Markdown block")
  t.click(Button, label="展开")
  t.run_for(@ui.move_most_ms)
  assert_false(@sfbase.pinned_intents_for("ws1/st1:s-c1")[0].collapsed)
  t.click(Button, label="取消固定")
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfbase.pinned_intents_for("ws1/st1:s-c1").length(), 0)
}

///|
/// 戳一下 asked of `src` whose `chat.selectionIntent` fails with `message`: the words picked, 戳一下 pressed.
fn intent_failed_tester(message : String, calls : Array[String]) -> @ui.Tester raise {
  new_run()
  let src = fixture("chat")
  let orig_call = src.call
  let src : Source = {
    ..src,
    call: fn(name, params, cb) {
      if name == "chat.selectionIntent" {
        calls.push(name)
        cb(Err({ "message": Json::string(message) }))
      } else {
        orig_call(name, params, cb)
      }
    },
  }
  open_fixture_over("chat", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  for _ in 0..<12 {
    match t.run_rects("高度先按 90 估") {
      [(_, py, _, _), ..] if py > 180.0 && py < 680.0 => break
      _ => {
        t.wheel(195.0, 400.0, -200.0)
        t.run_for(@ui.move_most_ms)
      }
    }
  }
  guard t.run_rects("高度先按 90 估") is [(px, py, _, ph), ..] else { fail("message words not drawn") }
  t.press_at(px + 6.0, py + ph / 2.0)
  t.run_for(@ui.long_press_ms)
  t.release(px + 6.0, py + ph / 2.0)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="戳一下")
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "戳一下 failed: says so in words, 重试 in the foot in place of 复制 and 固定, the raw error under it" {
  let calls : Array[String] = []
  let t = intent_failed_tester("timeout", calls)
  assert_true(t.find("没能拿到回复") is Some(_))
  assert_true(t.find("timeout") is Some(_))
  assert_true(t.query(Button, label="复制") is None)
  assert_true(t.query(Button, label="固定") is None)
  t.click(Button, label="重试")
  t.run_for(@ui.move_most_ms)
  assert_eq(calls.length(), 2)
}

///|
test "戳一下 on a station that predates it: says to update the station, no raw route, nothing to retry" {
  let calls : Array[String] = []
  let t = intent_failed_tester("no route POST /threads/1/selection-intent", calls)
  assert_true(t.find("这台 station 还不支持「戳一下」") is Some(_))
  assert_true(t.find("no route") is None)
  assert_true(t.query(Button, label="重试") is None)
  assert_true(t.query(Button, label="复制") is None)
}

///|
test "大屏, 戳一下 kept on the words picked: they stay lit, its answer a note in the margin at the right of their message, the column narrowed for it; 关闭 takes both off" {
  new_run()
  @sf.presenters_reset()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  let (px, py, pw, ph) = quote_nodes_words(t, "高度先按 90 估")
  // (the right of the line its words are in, the message's whole line: as far right as the column reaches)
  let line_right = fn() {
    match t.words().filter(fn(w) { w.0.has_prefix("高度先按 90 估，") }).last() {
      Some(w) => w.1 + w.3
      None => 0.0
    }
  }
  let column_right = line_right()
  t.drag(px + 1.0, py + ph / 2.0, px + pw - 1.0, py + ph / 2.0)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="戳一下")
  t.run_for(@ui.move_most_ms)
  let notes = @sfbase.intent_notes_for("ws1/st1:s-c1")
  assert_eq(notes.length(), 1, msg="one note")
  assert_eq(notes[0].selection, "高度先按 90 估")
  assert_false(@sf.presented_drawn(), msg="no panel opened")
  guard t.words().filter(fn(w) { w.0.contains("轻量模型结合当前对话上下文") }).last() is Some(answer) else {
    fail("the answer not drawn")
  }
  let (nx, ny) = (answer.1, answer.2)
  guard t.run_rects("高度先按 90 估") is [(wx, wy, _, _), ..] else { fail("the words not drawn") }
  let narrowed = line_right()
  assert_true(narrowed < column_right, msg="the column narrowed: \{column_right} to \{narrowed}")
  assert_true(nx > narrowed, msg="the note at the column's right: \{nx} past \{narrowed}")
  assert_true(ny >= wy - 40.0 && ny < wy + 120.0, msg="the note by its message: \{ny} by \{wy}")
  assert_true(wx > 0.0)
  for dark in [false, true] {
    t.set_dark(dark)
    t.run_for(@ui.move_most_ms)
    let card = @ui.view_tree().unwrap().drawn().iter().find_first(fn(d) {
      d.radius == @sf.card_corner && d.x < nx && nx < d.x + d.w && d.y < ny && ny < d.y + d.h
    })
    guard card is Some(surface) else { fail("missing note card") }
    assert_true(surface.glass is None)
    assert_eq(surface.ground, @sf.panel_ground())
    assert_eq(surface.ground & 0xFFL, 0xFFL)
  }
  t.click(Button, label="关闭")
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfbase.intent_notes_for("ws1/st1:s-c1").length(), 0, msg="taken off")
  assert_true(t.words().filter(fn(w) { w.0.contains("轻量模型结合当前对话上下文") }).is_empty(), msg="the note gone")
}

///|
test "大屏, two 戳一下 on words of one message: each lit, each a note of its own, in the order the words stand; the pointer on one lights its words deeper" {
  new_run()
  @sf.presenters_reset()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0, corners_held=false)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  let poke = fn(words : String) raise {
    let (px, py, pw, ph) = quote_nodes_words(t, words)
    t.drag(px + 1.0, py + ph / 2.0, px + pw - 1.0, py + ph / 2.0)
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="戳一下")
    t.run_for(@ui.move_most_ms)
  }
  // (the later words first)
  poke("深色模式我一起看")
  poke("高度先按 90 估")
  let notes = @sfbase.intent_notes_for("ws1/st1:s-c1")
  assert_eq(notes.length(), 2)
  assert_eq(notes[0].row, notes[1].row, msg="both of one message")
  assert_eq(@sfbase.intent_notes_on("ws1/st1:s-c1", notes[0].row).map(fn(n) { n.selection }), ["高度先按 90 估", "深色模式我一起看"])
  // (each passage on its ground, as a quote's flash lights one: two grounds drawn)
  let ground = @sf.alpha(@sf.theme().p.accent, @sfbase.picked_alpha)
  let deeper = @sf.alpha(@sf.theme().p.accent, 2.0 * @sfbase.picked_alpha)
  assert_eq(t.drawn_rects().filter(fn(r) { r.4 == ground }).length(), 2, msg="both lit")
  let card_of = fn(words : String) {
    t.words().filter(fn(w) { w.0.contains("关于「" + words + "」") }).last()
  }
  guard (card_of("高度先按 90 估"), card_of("深色模式我一起看")) is (Some(first), Some(second)) else { fail("two cards") }
  assert_true(first.2 < second.2, msg="the first words' note above: \{first.2} over \{second.2}")
  // (the pointer on the second's card: its words deeper, the first's as they were)
  t.move_to(second.1 + 20.0, second.2 + second.4 / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_eq(t.drawn_rects().filter(fn(r) { r.4 == deeper }).length(), 1, msg="the pointed one deeper")
  assert_eq(t.drawn_rects().filter(fn(r) { r.4 == ground }).length(), 1, msg="the other as it was")
  t.move_to(700.0, 700.0)
  t.run_for(@ui.move_most_ms)
  assert_eq(t.drawn_rects().filter(fn(r) { r.4 == ground }).length(), 2, msg="both as they were once it is off")
}

///|
test "大屏, 戳一下 on words its message has more than once: the time picked lit alone, its note placed by it" {
  new_run()
  @sf.presenters_reset()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0, corners_held=false)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  // (「一起」 is in 「深色模式我一起看」 and 「也一起换掉」: the second picked, its two letters in the middle of four)
  let (px, py, pw, ph) = quote_nodes_words(t, "也一起换")
  t.drag(px + pw / 4.0 + 1.0, py + ph / 2.0, px + pw * 3.0 / 4.0 - 1.0, py + ph / 2.0)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="戳一下")
  t.move_to(700.0, 700.0)
  t.run_for(@ui.move_most_ms)
  let notes = @sfbase.intent_notes_for("ws1/st1:s-c1")
  assert_eq(notes.length(), 1)
  assert_eq(notes[0].selection, "一起")
  let text = "高度先按 90 估，量过一次就记住。深色模式我一起看。要不要把旧的截图也一起换掉？"
  assert_eq(Some(notes[0].anchor.2), text.find("一起换"), msg="placed where the time picked stands")
  let ground = @sf.alpha(@sf.theme().p.accent, @sfbase.picked_alpha)
  let lit = t.drawn_rects().filter(fn(r) { r.4 == ground })
  assert_eq(lit.length(), 1, msg="lit once")
  guard t.run_rects("也一起换") is [(qx, _, qw, _), ..] else { fail("the words not drawn") }
  assert_true(lit[0].0 >= qx && lit[0].0 + lit[0].2 <= qx + qw + 1.0, msg="lit on the time picked: \{lit[0].0} in \{qx}+\{qw}")
}

///|
test "戳一下 open beside the words picked with the mouse, the list too narrow for notes: the wheel over the chat scrolls it, the answer staying open" {
  new_run()
  @sf.presenters_reset()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  // (a window whose chat list is narrower than notes need (intent_notes_fit): 戳一下 opens in its popover)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1000.0, h=800.0, platform=0)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  let (px, py, pw, ph) = quote_nodes_words(t, "高度先按 90 估")
  t.drag(px + 1.0, py + ph / 2.0, px + pw - 1.0, py + ph / 2.0)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="戳一下")
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.presented_drawn(), msg="the popover opened")
  assert_true(t.find("轻量模型结合当前对话上下文") is Some(_), msg="the answer shown")
  let (dx, dy, dw, dh) = t.query(Dialog).unwrap().rect
  assert_true(@ui.view_tree().unwrap().drawn().iter().any(fn(d) {
    d.x == dx && d.y == dy && d.w == dw && d.h == dh && d.glass is None && d.ground == @sf.panel_ground()
  }), msg="anchored Poke panel hides the chat underneath")
  // (over the words picked, clear of the panel under them: the chat moves under the pointer)
  t.wheel(px + 1.0, py + ph / 2.0, -40.0)
  t.run_for(@ui.move_most_ms)
  guard t.run_rects("高度先按 90 估") is [(_, moved, _, _), ..] else { fail("words not drawn") }
  assert_true(moved > py + 20.0, msg="the chat scrolled: \{py} to \{moved}")
  assert_true(t.find("轻量模型结合当前对话上下文") is Some(_), msg="the answer stays open")
}

///|
fn check_poke_line(pieced : Bool) -> Unit raise {
  new_run()
  @sf.presenters_reset()
  let base = fixture("chat")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let snap = base.topic(name, params).get().snapshot()
      guard name == "chat" && snap.value is Some(v) else { return snap }
      let text = if pieced {
        "## 任务设置\n\n先准备训练数据。\n\n检查随机化参数。\n\n打开目录 `factory/` 查看配置。"
      } else {
        "开始检查。" + "先准备训练数据，核对每次运行的参数。".repeat(8) + "打开目录 factory/ 查看配置。"
      }
      let fields = [("text", Json::string(text))]
      if pieced {
        let md : Json = [
          ["p", [[3, 7]]], ["p", [[9, 17]]], ["p", [[19, 27]]],
          ["p", [[29, 34], ["code", { "content": [35, 43] }], [44, 50]]],
        ]
        fields.push(("md", md))
      } else {
        // Keep the message in one paragraph to exercise a later line within the same slice.
        let md : Json = [["p", [[0, Json::number(text.length().to_double())]]]]
        fields.push(("md", md))
      }
      { ..snap, value: Some(with_chat_message(v, 8.0, fields)) }
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  let (x, y, w, h) = quote_nodes_words(t, "factory/")
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="戳一下")
  t.run_for(@ui.move_most_ms)
  let check_line = fn() raise {
    guard t.run_rects("factory/") is [(x, y, _, h), ..] &&
      t.words().filter(fn(w) { w.0 == "戳一下" }).last() is Some(head) else { fail("missing passage or card") }
    assert_true(head.1 > x && (head.2 - y).abs() < h, msg="card title at \{head.2}, selected line at \{y}")
  }
  check_line()
  if !pieced {
    let distance = fn() raise {
      guard t.run_rects("开始检查") is [(_, first_y, _, _), ..] &&
        t.run_rects("factory/") is [(_, y, _, _), ..] else { fail("missing paragraph") }
      y - first_y
    }
    let title_offset = fn() raise {
      guard t.run_rects("factory/") is [(_, y, _, _), ..] &&
        t.words().filter(fn(w) { w.0 == "戳一下" }).last() is Some(title) else { fail("missing card") }
      title.2 - y
    }
    let before = distance()
    let offset = title_offset()
    t.resize(1080.0, 800.0)
    t.run_for(@ui.move_most_ms)
    assert_true(distance() > before + 10.0, msg="the selected words must move down a wrapped line")
    assert_true((title_offset() - offset).abs() < 1.0, msg="the card must follow the selected line")
    check_line()
  }
  t.wheel(x, y, -64.0)
  t.run_for(@ui.move_most_ms)
  check_line()
}


///|
test "Poke aligns the margin card with a later line after the margin opens" {
  check_poke_line(false)
}

///|
test "Poke on inline code in a later Markdown slice keeps its margin card beside that slice" {
  check_poke_line(true)
}

///|
test "A wide chat table scrolls within the message column while a Poke note is open" {
  new_run()
  let mode = "chat-poke-table"
  let src = fixture(mode)
  open_fixture_over(mode, src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=900.0, platform=0)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  let tree = @ui.view_tree().unwrap()
  let cell = fn() raise {
    guard tree.drawn().iter().find_first(fn(d) { d.runs.iter().any(fn(r) { r.text == "联合类型" }) }) is Some(cell) else {
      fail("missing table cell")
    }
    cell
  }
  let first = cell()
  guard t.find("轻量模型结合当前对话上下文") is Some((nx, ny)) &&
    tree.drawn().iter().find_first(fn(d) {
      d.radius == @sf.card_corner && d.x < nx && nx < d.x + d.w && d.y < ny && ny < d.y + d.h
    }) is Some(card) else { fail("missing Poke card") }
  assert_true(first.y < card.y + card.h && first.y + first.h > card.y, msg="the table and note share vertical space")
  let right = tree.draw_clip_bounds(first.id).2
  assert_true(right < card.x, msg="table clip ends at \{right}, card starts at \{card.x}")
  t.wheel_with(first.x + 12.0, first.y + first.h / 2.0, 72.0, 0.0, 0)
  t.run_for(@ui.move_most_ms)
  assert_true(cell().x < first.x, msg="the wide table still scrolls sideways")
  assert_eq(tree.draw_clip_bounds(cell().id).2, right)
  let note = @sfbase.intent_notes_for("ws1/st1:s-c1")[0]
  let second = @sfbase.intent_note_ask(src, note.draft, note.row, note.before, note.anchor, note.station, note.thread,
    note.selection, note.message_ts, note.author)
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfbase.intent_notes_for(note.draft).length(), 2)
  @sfbase.intent_note_remove(second)
  t.run_for(@ui.move_most_ms)
  assert_eq(tree.draw_clip_bounds(cell().id).2, right, msg="the table stays in the column while one note remains")
  t.click(Button, label="关闭")
  t.run_for(@ui.move_most_ms)
  assert_true(tree.draw_clip_bounds(cell().id).2 > card.x, msg="closing Poke restores the table's full width")
}

///|
test "Poke cards from adjacent Markdown blocks keep a gap and follow the first line of a selection across formatting" {
  new_run()
  @sf.presenters_reset()
  let base = fixture("chat")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let snap = base.topic(name, params).get().snapshot()
      guard name == "chat" && snap.value is Some(v) else { return snap }
      let text = "Prepare first.\n\nRead `code` here.\n\nThen finish."
      let md : Json = [
        ["p", [[0, 14]]], ["p", [[16, 21], ["code", { "content": [22, 26] }], [27, 33]]],
        ["p", [[35, 47]]],
      ]
      let messages = items(Some(v), "messages").filter(fn(m) {
        let seq = number(Some(m), "seq")
        seq == 7.0 || seq == 8.0
      })
      let thread = with_fields(v, [("messages", Json::array(messages))])
      { ..snap, value: Some(with_chat_message(thread, 8.0, [("text", Json::string(text)), ("md", md)])) }
    },
    call: fn(name, params, cb) {
      if name == "chat.selectionIntent" {
        cb(Ok({ "reply": "## 步骤\n\n1. 改版本号\n2. 写更新说明\n3. 打包并上传" }))
      } else {
        (base.call)(name, params, cb)
      }
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=1000.0, platform=0)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  let select = fn(first : String, last : String) raise {
    let _ = quote_nodes_words(t, first)
    guard t.run_rects(first) is [(x0, y0, _, h0), ..] && t.run_rects(last) is [(x1, y1, w1, h1), ..] else {
      fail("both selection endpoints must be visible")
    }
    t.drag(x0 + 1.0, y0 + h0 / 2.0, x1 + w1 - 1.0, y1 + h1 / 2.0)
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="戳一下")
    t.run_for(@ui.move_most_ms)
  }
  select("Read", "Then finish.")
  let first_note = @sfbase.intent_notes_for("ws1/st1:s-c1")[0]
  assert_true(first_note.selection.contains("Read code here.") && first_note.selection.contains("Then finish."))
  guard t.run_rects("Read") is [(_, start, _, line), ..] &&
    t.words().filter(fn(w) { w.0 == "戳一下" }).last() is Some(head) else { fail("missing first line or note") }
  assert_true((head.2 - start).abs() < line, msg="top-down selection must attach to its first paragraph")
  select("Prepare first.", "Prepare first.")
  let ordered = @sfbase.intent_notes_on("ws1/st1:s-c1", first_note.row)
  assert_eq(ordered.map(fn(n) { n.selection }), ["Prepare first.", first_note.selection])
  select("还有深色模式也看一下", "还有深色模式也看一下")
  let all = @sfbase.intent_notes_for("ws1/st1:s-c1")
  assert_eq(all.length(), 3)
  assert_true(all[2].row != first_note.row, msg="the third note belongs to the adjacent message")
  let heads = t.words().filter(fn(w) { w.0 == "戳一下" }).map(fn(w) { w.2 })
  let ends = t.words().filter(fn(w) { w.0.contains("打包并上传") }).map(fn(w) { w.2 + w.4 })
  heads.sort()
  ends.sort()
  assert_eq(heads.length(), 3)
  assert_eq(ends.length(), 3)
  for i in 1..<heads.length() {
    assert_true(heads[i] > ends[i - 1] + 8.0, msg="the next card's head must clear the preceding card's last line")
  }
}

///|
/// 大屏 at `h` high: three 戳一下 on the three paragraphs of the chat's last message, each answered with a three-step
/// list; the cards' heads and the feet of their answers, top to bottom.
fn poke_stack(h : Double) -> (@ui.Tester, Array[Double], Array[Double]) raise {
  new_run()
  @sf.presenters_reset()
  let base = fixture("chat")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let snap = base.topic(name, params).get().snapshot()
      guard name == "chat" && snap.value is Some(v) else { return snap }
      let text = "First alpha.\n\nSecond beta.\n\nThird gamma."
      let md : Json = [["p", [[0, 12]]], ["p", [[14, 26]]], ["p", [[28, 40]]]]
      let messages = items(Some(v), "messages").filter(fn(m) {
        let seq = number(Some(m), "seq")
        seq == 7.0 || seq == 8.0
      })
      let thread = with_fields(v, [("messages", Json::array(messages))])
      { ..snap, value: Some(with_chat_message(thread, 8.0, [("text", Json::string(text)), ("md", md)])) }
    },
    call: fn(name, params, cb) {
      if name == "chat.selectionIntent" {
        cb(Ok({ "reply": "## 步骤\n\n1. 改版本号\n2. 写更新说明\n3. 打包并上传" }))
      } else {
        (base.call)(name, params, cb)
      }
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h~, platform=0)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  exp_set(t, src, ["selectionIntent"], true)
  let poke = fn(words : String) raise {
    let (x, y, w, h) = quote_nodes_words(t, words)
    t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="戳一下")
    t.run_for(@ui.move_most_ms)
  }
  poke("First alpha.")
  poke("Second beta.")
  poke("Third gamma.")
  let heads = t.words().filter(fn(w) { w.0 == "戳一下" }).map(fn(w) { w.2 })
  let ends = t.words().filter(fn(w) { w.0.contains("打包并上传") }).map(fn(w) { w.2 + w.4 })
  heads.sort()
  ends.sort()
  assert_eq(heads.length(), 3)
  assert_eq(ends.length(), 3)
  (t, heads, ends)
}

///|
test "大屏, stacking 戳一下 cards near the bottom shifts them up over the composer and the row of capsules on it, a gap kept between them" {
  let (t, heads, ends) = poke_stack(800.0)
  for i in 1..<heads.length() {
    assert_true(heads[i] > ends[i - 1] + 8.0, msg="cards keep gap: \{heads[i]} > \{ends[i - 1]}")
  }
  guard composer_edge(t) is Some(edge) else { fail("no composer") }
  let cards = @ui.view_tree().unwrap().drawn().filter(fn(d) { d.radius == @sf.card_corner && d.w > 200.0 && d.x > 900.0 })
  let feet = cards.map(fn(d) { d.y + d.h })
  feet.sort()
  guard feet.last() is Some(foot) else { fail("no cards drawn") }
  // (the row of capsules standing on the composer's top, as the desktop composer has it: its least top)
  let row = t
    .semantics()
    .filter(fn(s) { s.role == @ui.Role::Button && s.rect.0 > 296.0 && s.rect.1 >= edge - 40.0 && s.rect.1 < edge })
    .map(fn(s) { s.rect.1 })
  row.sort()
  guard row is [row_top, ..] else { fail("no capsule row over the composer") }
  assert_true(foot <= row_top, msg="the last card ends over the composer's capsule row (\{row_top}): \{foot}")
}

///|
/// The top of the composer's glass: the least of the glass grounds drawn round its words' field.
fn composer_edge(t : @ui.Tester) -> Double? {
  guard composer_top(t) is Some(field) else { return None }
  let mut edge : Double? = None
  let mut least = @double.infinity
  for d in @ui.view_tree().unwrap().drawn() {
    if d.glass is Some(_) && d.y < field && field < d.y + d.h && d.w * d.h < least {
      least = d.w * d.h
      edge = Some(d.y)
    }
  }
  edge
}

///|
test "大屏, a stack of 戳一下 cards too tall for a short window stays under the chat's bar" {
  poke_stack(450.0) |> ignore
  // (the cards' grounds, top to bottom: the first one's top under the bar's foot, 45, and the room under it)
  let cards = @ui.view_tree().unwrap().drawn().filter(fn(d) { d.radius == @sf.card_corner && d.w > 200.0 && d.x > 900.0 })
  let tops = cards.map(fn(d) { d.y })
  tops.sort()
  guard tops is [first, ..] else { fail("no cards drawn") }
  assert_true(first >= 45.0 + @ui.Space::S2.px() - 0.5, msg="the first card under the bar: \{first}")
}
