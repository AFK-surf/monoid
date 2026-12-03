// A new chat made as nodes (sfpages new_chat_node.mbt), where the chat's page and its composer are (sfbase's
// chat_page_nodes: 试用新对话页 on): the same
// page on a phone (窄排法: its scene over the band of its choices and composer at the foot) and in a desk's window
// (宽排法: the scene over the roomy composer, its choices in its row), what it is for, where it runs and on what picked
// through the presenters, and the old view none of it.

///|
/// A Tester of the app over the fixture's `mode` with the chat's page and its composer made as nodes, its new chat
/// opened (open_mode) and
/// at rest: a phone's window, or a desk's (`wide`: 1280 by 800, a mouse).
fn nodes_new_chat(mode : String, wide? : Bool = false) -> @ui.Tester {
  new_run()
  let src = fixture(mode)
  let t = if wide {
    @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  } else {
    @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  }
  open_mode(mode)
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
/// Where `words` are drawn now, seen (a node's): the first.
fn node_words_at(t : @ui.Tester, words : String) -> (Double, Double)? {
  for w in t.words() {
    if w.0 == words && w.5 > 0.5 {
      return Some((w.1, w.2))
    }
  }
  None
}

///|
test "a new chat made as nodes on a phone: its scene, where it runs and on what over the composer at the foot" {
  let t = nodes_new_chat("newchat")
  assert_true(app.nav.top() is NewChat)
  for words in ["新对话", "想让 agent 做什么？", "描述要做的事。它会在 Willow 上使用所选模型新建会话。", "Willow", "Opus 5.5", "做任何事"] {
    assert_true(node_words_at(t, words) is Some(_), msg="\{words}: \{runs(t)}")
  }
  assert_true(t.query(Link, label="取消") is Some(_), msg=t.semantics_dump())
  // the choices over the composer, both at the window's foot, the scene over them
  let (_, title_y) = node_words_at(t, "想让 agent 做什么？").unwrap()
  let (_, model_y) = node_words_at(t, "Opus 5.5").unwrap()
  let (_, field_y) = node_words_at(t, "做任何事").unwrap()
  assert_true(title_y < model_y && model_y < field_y && field_y > 700.0, msg="\{title_y} \{model_y} \{field_y}")
  assert_true(t.query(Button, label="预设") is Some(_), msg=t.semantics_dump())
}

///|
test "a new chat made as nodes: its station picked in the sheet, its model in the model's panel, cancelled" {
  let t = nodes_new_chat("newchat")
  let (sx, sy) = node_words_at(t, "Willow").unwrap()
  t.tap(sx + 4.0, sy + 4.0)
  assert_true(shows(t, "选择运行的 station"), msg=runs(t))
  presented_rested(t)
  let (mx, my) = t.find_last("Maple").unwrap()
  t.tap(mx, my)
  t.run_for(@ui.move_most_ms)
  assert_true(!@sf.presented_open_of(@sf.last_presented()))
  assert_eq(new_fix.station, "st2")
  assert_true(node_words_at(t, "描述要做的事。它会在 Maple 上使用所选模型新建会话。") is Some(_), msg=runs(t))
  let (ox, oy) = node_words_at(t, "Opus 5.5").unwrap()
  t.tap(ox + 4.0, oy + 4.0)
  t.run_for(@ui.move_most_ms)
  assert_true(shows(t, "思考深度"), msg=runs(t))
  run_to_sheet_rest(t)
  let (gx, gy) = t.find_last("GPT-6").unwrap()
  t.tap(gx, gy)
  t.run_for(@ui.move_most_ms)
  assert_true(!@sf.presented_open_of(@sf.last_presented()))
  assert_true(node_words_at(t, "GPT-6") is Some(_), msg=runs(t))
  // cancelled, it sinks back down
  t.click(Link, label="取消")
  t.run_for(@ui.move_most_ms)
  assert_eq(app.nav.depth(), 1)
}

///|
test "a new chat made as nodes: its preset's control opens the presets to pick" {
  let t = nodes_new_chat("newchat")
  press(t, "预设")
  t.run_for(@ui.move_most_ms)
  assert_false(shows(t, "不用预设"), msg=runs(t))
  assert_true(shows(t, "still.fail 开发") && shows(t, "新预设"), msg=runs(t))
}

///|
test "a new chat made as nodes in a desk's window: the scene over the roomy composer, its choices in its row, the composer in the middle" {
  let t = nodes_new_chat("newchat", wide=true)
  // (with keyboard and mouse and nothing focused, the composer says the key that brings the cursor to it)
  for words in ["想让 agent 做什么？", "描述要做的事。它会在 Willow 上使用所选模型新建会话。", "预设", "Willow", "Opus 5.5", "按空格输入"] {
    assert_true(node_words_at(t, words) is Some(_), msg="\{words}: \{runs(t)}")
  }
  let (_, title_y) = node_words_at(t, "想让 agent 做什么？").unwrap()
  let (_, field_y) = node_words_at(t, "按空格输入").unwrap()
  let (_, model_y) = node_words_at(t, "Opus 5.5").unwrap()
  // (its words over its row of choices, in the window's middle)
  assert_true(title_y < field_y && field_y < model_y, msg="\{title_y} \{field_y} \{model_y}")
  assert_true(field_y > 250.0 && model_y < 600.0, msg="\{field_y} \{model_y}")
}

///|
test "a new chat made as nodes sends its first message: the page is the chat in place, its scene gone once it has left" {
  let t = nodes_new_chat("newchat")
  let (fx, fy) = node_words_at(t, "做任何事").unwrap()
  t.tap(fx + 4.0, fy + 4.0)
  t.type_text("把发布说明写一下")
  t.draw()
  tap_send(t)
  t.draw()
  match app.nav.top() {
    Chat(r) => assert_eq(r.session, "new:1")
    _ => fail("not the chat")
  }
  t.run_for(@sfbase.new_leave_ms + @ui.move_most_ms)
  assert_true(node_words_at(t, "想让 agent 做什么？") is None, msg=runs(t))
  assert_true(shows(t, "把发布说明写一下"), msg=runs(t))
}

///|
test "a new chat made as nodes laid out narrow and wide again as its window changes: one field all along, the cursor and what is typed in it kept" {
  let t = nodes_new_chat("newchat", wide=true)
  let narrow_seen = Ref(false)
  t.tap_text("按空格输入")
  t.type_text("把发布说明写一下")
  t.run_for(@ui.move_most_ms)
  let field = fn() {
    match t.query(TextField) {
      Some(f) => (Some(f.id), f.value)
      None => (None, "")
    }
  }
  let (id, words) = field()
  assert_true(id is Some(_), msg=t.semantics_dump())
  assert_eq(words, "把发布说明写一下")
  // (the window 900 wide, still 大屏: the pane beside the sidebar under page_narrow_most, the page laid out narrow, its
  // choices in glass over the same field at its foot; then wide again)
  for size in [(900.0, 800.0), (1280.0, 800.0)] {
    t.resize(size.0, size.1)
    t.run_for(@ui.move_most_ms)
    let (now, said) = field()
    let (focused, typed, _, _) = t.ime()
    assert_eq((now, said, focused, typed), (id, words, true, words), msg="at \{size.0}")
    // (narrow: the band of glass across the pane's foot, its choices over the composer)
    if size.0 < 1000.0 {
      narrow_seen.val = t.drawn_glass().iter().any(fn(g) { g.2 > 500.0 && g.2 < 700.0 && g.1 > 500.0 })
    }
  }
  assert_true(narrow_seen.val, msg="the page not laid out narrow at 900")
  assert_true(node_words_at(t, "Opus 5.5") is Some(_), msg=runs(t))
}

///|
/// A new chat made as nodes on an Android phone drawn edge to edge (its bars said: 36 over, 24 under), three lines typed
/// in its field and the soft keyboard up, a Chinese input method's with its row of guesses (320 over the screen's
/// foot: the window 509 high, its foot the navigation bar's 24 over the keyboard): where its send button and its field
/// are, and where the window's foot over the keyboard is.
fn nodes_new_chat_keyboard_up() -> (@ui.Tester, (Double, Double, Double, Double), (Double, Double, Double, Double), Double) raise {
  new_run()
  let src = fixture("newchat")
  let (w, h, kb, bottom) = (351.0, 805.0, 320.0, 24.0)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform=2)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":36,\"bottom\":24,\"left\":0,\"right\":0}}")
  open_mode("newchat")
  t.draw()
  t.run_for(@ui.move_most_ms)
  t.tap_text("做任何事")
  t.type_text("从上面发的这几句话要长一些，长到在输入框里折成好几行，发出去以后这一条消息也比列表先估计的高，输入框随后变矮。")
  t.set_ime_inset(kb)
  t.resize_next(w, h - (kb - bottom))
  t.run_for(@ui.move_most_ms)
  let send = match t.query(Button, label=@sf.t("web-main.composer.send")) {
    Some(b) => b.rect
    None => fail("no send button: \{t.semantics_dump()}")
  }
  let field = match t.query(TextField) {
    Some(f) => f.rect
    None => fail("no field: \{t.semantics_dump()}")
  }
  (t, send, field, h - (kb - bottom) - bottom)
}

///|
test "a new chat made as nodes on an Android phone edge to edge, the keyboard up under three lines typed: its composer and send button over the keyboard, the scene over the band" {
  let (t, send, field, foot) = nodes_new_chat_keyboard_up()
  let send_bottom = send.1 + send.3
  let field_bottom = field.1 + field.3
  assert_true(send.3 > 0.0 && send_bottom <= foot - 4.0, msg="send \{@ui.rect_text(send)} under \{foot - 4.0}")
  assert_true(field.3 > 0.0 && field_bottom <= foot, msg="field \{@ui.rect_text(field)} under \{foot}")
  let (_, model_y) = node_words_at(t, "Opus 5.5").unwrap()
  assert_true(model_y < field.1 && model_y > 36.0, msg="model at \{model_y}, field from \{field.1}")
  // (the scene's words over the band's top, or kept out of the window where there is no room for them)
  match node_words_at(t, "想让 agent 做什么？") {
    Some((_, y)) => assert_true(y < model_y, msg="title at \{y}, the choices from \{model_y}")
    None => ()
  }
}

///|
test "wide new-chat composer keeps choosers, attach and send on one footer row when model label is long" {
  // Test wide (roomy) new-chat composer across full 720pt width (1280x800) and narrower wide panes (1060x800, 960x800),
  // at both 1.0x and 1.3x text scale.
  for scale in [1.0, 1.3] {
    for win_w in [1280.0, 1060.0, 960.0] {
      new_run()
      let src = fixture("newchat")
      let n = @sffixture.new_fix
      n.crowded = true
      n.preset = "p-tc"
      n.d_profile = "alex.lin@example.com · Ultra 20x · team"
      n.effort = "high"
      let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=win_w, h=800.0, platform=3)
      t.set_font_scale(scale)
      open_mode("newchat")
      t.draw()
      t.run_for(@ui.move_most_ms)
      let tag = "w=\{win_w} scale=\{scale}"
      let send = match t.query(Button, label=@sf.t("web-main.composer.send")) {
        Some(b) => b.rect
        None => fail("\{tag}: no send button: \{t.semantics_dump()}")
      }
      let attach = match t.query(Button, label="发送文件") {
        Some(b) => b.rect
        None => fail("\{tag}: no attach button: \{t.semantics_dump()}")
      }
      let preset = match t.query(Button, label="web-app + backend") {
        Some(b) => b.rect
        None => fail("\{tag}: no preset button: \{t.semantics_dump()}")
      }
      let model = match t.all(Button).iter().find_first(fn(b) { b.label.contains("Opus 5.5") }) {
        Some(b) => b.rect
        None => fail("\{tag}: no model button: \{t.semantics_dump()}")
      }
      let send_mid = send.1 + send.3 / 2.0
      let attach_mid = attach.1 + attach.3 / 2.0
      let preset_mid = preset.1 + preset.3 / 2.0
      let model_mid = model.1 + model.3 / 2.0
      assert_true(
        (preset_mid - send_mid).abs() < 4.0 &&
        (model_mid - send_mid).abs() < 4.0 &&
        (attach_mid - send_mid).abs() < 4.0,
        msg="\{tag}: footer wrapped onto a third line: preset=\{@ui.rect_text(preset)} model=\{@ui.rect_text(model)} attach=\{@ui.rect_text(attach)} send=\{@ui.rect_text(send)}",
      )
      assert_true(
        preset.0 >= attach.0 + attach.2 + 3.5 && model.0 + model.2 <= send.0 - 3.5,
        msg="\{tag}: choosers crowd or overlap attach or send: preset=\{@ui.rect_text(preset)} model=\{@ui.rect_text(model)} attach=\{@ui.rect_text(attach)} send=\{@ui.rect_text(send)}",
      )
      let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
      assert_eq(faults, [], msg="\{tag}: audit faults: \{Repr(faults)}")
    }
  }
  // When nothing more can be dropped (narrowest wide pane + 1.3x text + long model name without a short name),
  // the choosers row `r` must shrink so `model_triple_node` receives the constrained width and truncates
  // instead of running into the send button.
  new_run()
  let base = fixture("newchat")
  let n = @sffixture.new_fix
  n.crowded = true
  n.preset = ""
  n.d_profile = "alex.lin@example.com · Ultra 20x · team"
  n.effort = "high"
  let long_name = "Anthropic Claude Opus 5.5 Extended Thinking Preview Very Long Model Name"
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let tv = (base.topic_read)(name, params)
      if name != "newChat" {
        return tv
      }
      match tv.value {
        Some(Object(root)) => {
          let next_root : Map[String, Json] = Map([])
          root.each(fn(k, v) { next_root[k] = v })
          match next_root.get("pick") {
            Some(Object(pick)) => {
              let next_pick : Map[String, Json] = Map([])
              pick.each(fn(k, v) { next_pick[k] = v })
              next_pick["modelText"] = Json::string(long_name)
              next_pick["modelShort"] = Json::string("")
              match next_pick.get("valueOption") {
                Some(Object(vo)) => {
                  let next_vo : Map[String, Json] = Map([])
                  vo.each(fn(k, v) { next_vo[k] = v })
                  next_vo["name"] = Json::string(long_name)
                  next_vo["shortName"] = Json::string("")
                  next_pick["valueOption"] = Json::object(next_vo)
                }
                _ => ()
              }
              next_root["pick"] = Json::object(next_pick)
            }
            _ => ()
          }
          { ..tv, value: Some(Json::object(next_root)) }
        }
        _ => tv
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=960.0, h=800.0, platform=3)
  t.set_font_scale(1.3)
  open_mode("newchat")
  t.draw()
  t.run_for(@ui.move_most_ms)
  let send = match t.query(Button, label=@sf.t("web-main.composer.send")) {
    Some(b) => b.rect
    None => fail("1.3x long model: no send button: \{t.semantics_dump()}")
  }
  let attach = match t.query(Button, label="发送文件") {
    Some(b) => b.rect
    None => fail("1.3x long model: no attach button: \{t.semantics_dump()}")
  }
  let preset = match t.query(Button, label="预设") {
    Some(b) => b.rect
    None => fail("1.3x long model: no preset button: \{t.semantics_dump()}")
  }
  let model = match t.all(Button).iter().find_first(fn(b) { b.label.contains(long_name) }) {
    Some(b) => b.rect
    None => fail("1.3x long model: no model button: \{t.semantics_dump()}")
  }
  let send_mid = send.1 + send.3 / 2.0
  let attach_mid = attach.1 + attach.3 / 2.0
  let preset_mid = preset.1 + preset.3 / 2.0
  let model_mid = model.1 + model.3 / 2.0
  assert_true(
    (preset_mid - send_mid).abs() < 4.0 &&
    (model_mid - send_mid).abs() < 4.0 &&
    (attach_mid - send_mid).abs() < 4.0,
    msg="1.3x long model: footer wrapped: preset=\{@ui.rect_text(preset)} model=\{@ui.rect_text(model)} attach=\{@ui.rect_text(attach)} send=\{@ui.rect_text(send)}",
  )
  assert_true(
    preset.0 >= attach.0 + attach.2 + 3.5 && model.0 + model.2 <= send.0 - 3.5,
    msg="1.3x long model: model ran into send button: preset=\{@ui.rect_text(preset)} model=\{@ui.rect_text(model)} attach=\{@ui.rect_text(attach)} send=\{@ui.rect_text(send)}",
  )
  let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
  assert_eq(faults, [], msg="1.3x long model: audit faults: \{Repr(faults)}")
}
