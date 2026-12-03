// subchats_list_node: which sub-chats the 已完成 group folds away, and what the list leads with: those at work (已完成
// and 已归档 folded under them), else the latest done or archived ones with the rest behind a press.

///|
fn subchat_of(
  session : String,
  mark? : String = "",
  lead? : String = "",
  state_text? : String = "",
  archived? : Bool = false,
) -> @sfbase.OpenedChat {
  {
    chat: { station: "ws1/st1", session, title: "子会话 " + session, station_name: "" },
    mark,
    state_lead: lead,
    state_text,
    archived,
    note: "",
    led: true,
    tone: "",
    state_lead_text: "",
    state_rest: "",
    last: "",
    station_emoji: "",
    station_icon: "",
    agents: [],
  }
}

///|
fn done_label() -> String {
  @sf.t("web-pages.chat.subchatsDone")
}

///|
/// A window holding the list of `opened` in a column 360 wide; at rest.
fn subchats_tester(opened : @signals.Signal[Array[@sfbase.OpenedChat]]) -> @ui.Tester {
  let t = @ui.Tester::new(fn(_c) {  }, w=400.0, h=800.0, platform=0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    root.box(fn(h) {
      h.width(Is(Some(360.0))) |> ignore
      subchats_list_node(h, fn() { opened.get() })
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "subchat_is_done: ended (done, idle, stopped) folds; at work, waiting on its work, asking or failed stays" {
  assert_true(subchat_is_done(subchat_of("a", lead="done")))
  assert_true(subchat_is_done(subchat_of("b")), msg="idle without a state")
  assert_false(subchat_is_done(subchat_of("c", mark="run")))
  assert_false(subchat_is_done(subchat_of("d", lead="wait")), msg="waiting on its own work")
  assert_false(subchat_is_done(subchat_of("e", lead="watch")))
  assert_false(subchat_is_done(subchat_of("f", lead="need")))
  assert_false(subchat_is_done(subchat_of("g", lead="decision")))
  assert_false(subchat_is_done(subchat_of("h", mark="block")))
  assert_false(subchat_is_done(subchat_of("i", mark="failed")))
  assert_false(subchat_is_done(subchat_of("j", lead="done", archived=true)), msg="archived has its own group")
}

///|
fn archived_label() -> String {
  @sf.t("web-pages.chat.subchatsArchived")
}

///|
/// What the audit finds of the list's layout (the words here are the catalog's keys, longer than any of its words: what
/// they cut is not the list's).
fn list_faults(t : @ui.Tester) -> Array[String] {
  t.audit().filter(fn(f) { !f.contains("cut short") })
}

///|
fn shown(t : @ui.Tester, session : String) -> Bool {
  t.query(Button, label="子会话 " + session) is Some(_)
}

///|
test "some at work: they lead, 已完成 and 已归档 folded under them till pressed, no 暂无进行中" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([])
  let t = subchats_tester(opened)
  assert_true(t.find(@sf.t("web-pages.chat.subchatsNone")) is Some(_))
  opened.set([subchat_of("r", mark="run"), subchat_of("d", lead="done"), subchat_of("i"), subchat_of("a", archived=true)])
  t.run_for(@ui.move_most_ms)
  assert_true(shown(t, "r"))
  assert_eq(t.query(Button, label=done_label()).unwrap().expanded, Some(false))
  assert_eq(t.query(Button, label=archived_label()).unwrap().expanded, Some(false))
  assert_true(!shown(t, "d") && !shown(t, "i") && !shown(t, "a"), msg="done, idle and archived folded")
  assert_true(t.find(@sf.t("web-pages.chat.subchatsIdle")) is None)
  t.click(Button, label=done_label())
  t.run_for(@ui.move_most_ms)
  assert_eq(t.query(Button, label=done_label()).unwrap().expanded, Some(true))
  assert_true(shown(t, "d") && shown(t, "i"))
  assert_true(!shown(t, "a"), msg="archived stays folded")
  t.click(Button, label=done_label())
  t.run_for(@ui.move_most_ms)
  assert_true(!shown(t, "d"))
  t.click(Button, label=archived_label())
  t.run_for(@ui.move_most_ms)
  assert_true(shown(t, "a"))
  assert_eq(list_faults(t), [])
}

///|
test "none at work, 3 done or fewer: all of them led with, no 已完成 head nor more to show, 暂无进行中 said, 已归档 folded" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_of("d", lead="done"),
    subchat_of("i"),
    subchat_of("e", lead="done"),
    subchat_of("a", archived=true),
  ])
  let t = subchats_tester(opened)
  assert_true(shown(t, "d") && shown(t, "i") && shown(t, "e"))
  assert_true(t.query(Button, label=done_label()) is None, msg="no 已完成 head over what it leads with")
  assert_true(t.query(Button, label=subchats_more_words(0, false)) is None)
  assert_true(t.find(@sf.t("web-pages.chat.subchatsIdle")) is Some(_))
  assert_eq(t.query(Button, label=archived_label()).unwrap().expanded, Some(false))
  assert_true(!shown(t, "a"))
  assert_eq(list_faults(t), [])
}

///|
test "none at work, more than 3 done: the latest 3, 展开其余 N 个 shows the rest in place, 收起其余 N 个 folds them back" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_of("d1", lead="done"),
    subchat_of("d2", lead="done"),
    subchat_of("d3", lead="done"),
    subchat_of("d4", lead="done"),
    subchat_of("d5", lead="done"),
  ])
  let t = subchats_tester(opened)
  assert_true(shown(t, "d1") && shown(t, "d2") && shown(t, "d3"))
  assert_true(!shown(t, "d4") && !shown(t, "d5"))
  guard t.query(Button, label=subchats_more_words(2, false)) is Some(more) else { fail("expected the press to show 2 more") }
  assert_eq(more.expanded, Some(false))
  t.click(Button, label=subchats_more_words(2, false))
  t.run_for(@ui.move_most_ms)
  assert_true(shown(t, "d4") && shown(t, "d5"))
  guard t.query(Button, label=subchats_more_words(2, true)) is Some(less) else { fail("expected the press to fold 2 back") }
  assert_eq(less.expanded, Some(true))
  assert_eq(list_faults(t), [])
  t.click(Button, label=subchats_more_words(2, true))
  t.run_for(@ui.move_most_ms)
  assert_true(!shown(t, "d4") && !shown(t, "d5"))
  assert_true(t.query(Button, label=subchats_more_words(2, false)) is Some(_))
}

///|
test "all archived, more than 3: the latest 3 led with, the rest shown and folded back in place" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_of("a1", archived=true),
    subchat_of("a2", archived=true),
    subchat_of("a3", archived=true),
    subchat_of("a4", archived=true),
  ])
  let t = subchats_tester(opened)
  assert_true(shown(t, "a1") && shown(t, "a3") && !shown(t, "a4"))
  assert_true(t.query(Button, label=archived_label()) is None, msg="no 已归档 head over what it leads with")
  t.click(Button, label=subchats_more_words(1, false))
  t.run_for(@ui.move_most_ms)
  assert_true(shown(t, "a4"))
  t.click(Button, label=subchats_more_words(1, true))
  t.run_for(@ui.move_most_ms)
  assert_true(!shown(t, "a4"))
}

///|
test "the last at work finishing: the list turns to the latest 3 done, not all of them" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_of("r", mark="run"),
    subchat_of("d1", lead="done"),
    subchat_of("d2", lead="done"),
    subchat_of("d3", lead="done"),
    subchat_of("d4", lead="done"),
  ])
  let t = subchats_tester(opened)
  assert_true(shown(t, "r") && !shown(t, "d1"))
  opened.set([
    subchat_of("r", lead="done"),
    subchat_of("d1", lead="done"),
    subchat_of("d2", lead="done"),
    subchat_of("d3", lead="done"),
    subchat_of("d4", lead="done"),
  ])
  t.run_for(@ui.move_most_ms)
  assert_true(shown(t, "r") && shown(t, "d1") && shown(t, "d2"))
  assert_true(!shown(t, "d3") && !shown(t, "d4"))
  assert_true(t.query(Button, label=subchats_more_words(2, false)) is Some(_))
  assert_true(t.query(Button, label=done_label()) is None)
  assert_true(t.find(@sf.t("web-pages.chat.subchatsIdle")) is Some(_))
}

///|
fn subchats_scroll_tester(opened : @signals.Signal[Array[@sfbase.OpenedChat]], cap? : Double = 320.0) -> @ui.Tester {
  let t = @ui.Tester::new(fn(_c) {  }, w=400.0, h=800.0, platform=0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    root.box(fn(h) {
      h.width(Is(Some(360.0))) |> ignore
      subchats_list_node(h, fn() { opened.get() }, scroll_most=fn() { cap })
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "pull-down search: tucked by default, revealed by pulling at top, filters done and archived, Escape clears" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_of("run-alpha", mark="run"),
    subchat_of("done-beta", lead="done"),
    subchat_of("arch-gamma", archived=true),
  ])
  let t = subchats_scroll_tester(opened)
  let ph = @sf.t("web-pages.chat.subchatsSearch")
  let row0 = t.query(Button, label="子会话 run-alpha").unwrap()
  let row0_y0 = row0.rect.1
  // Search bar is tucked above the scroll viewport top (`row0_y0`) on open and cannot be clicked through
  match t.find(ph) {
    Some((px0, py0)) => {
      assert_true(py0 < row0_y0, msg="search placeholder must be tucked above top on open: py0=\{py0} row0_y0=\{row0_y0}")
      t.tap(px0, py0)
      t.draw()
      assert_true(t.focused() is None, msg="tucked search input must not accept focus/clicks")
    }
    None => ()
  }
  assert_true(shown(t, "run-alpha"))
  assert_true(!shown(t, "done-beta") && !shown(t, "arch-gamma"))
  // Pull down at top reveals the search bar inside the scroll viewport
  let rx = row0.rect.0 + row0.rect.2 / 2.0
  let ry = row0.rect.1 + row0.rect.3 / 2.0
  t.wheel(rx, ry, -80.0)
  t.draw()
  guard t.find(ph) is Some((sx, sy)) else { fail("expected search box after pull down") }
  assert_true(sy >= row0_y0, msg="pulled search must appear inside viewport: sy=\{sy} row0_y0=\{row0_y0}")
  let row0_after = t.query(Button, label="子会话 run-alpha").unwrap()
  assert_true(row0_after.rect.1 > row0_y0 + 24.0, msg="first row must shift down when search is revealed")
  // Click search input and type to match archived item directly (unfolded)
  t.tap(sx, sy)
  t.draw()
  t.type_text("gamma")
  t.draw()
  assert_true(shown(t, "arch-gamma"), msg="archived sub-chat shown directly when filtering")
  assert_true(!shown(t, "run-alpha"))
  // Escape clears text and restores folded structure
  t.key(@ui.key_escape)
  t.draw()
  assert_true(shown(t, "run-alpha"))
  assert_true(!shown(t, "arch-gamma"))
  assert_eq(list_faults(t), [])
}

///|
fn subchats_tester_on(opened : @signals.Signal[Array[@sfbase.OpenedChat]], platform : Int) -> @ui.Tester {
  let t = @ui.Tester::new(fn(c) { @sf.begin(c) |> ignore }, w=400.0, h=800.0, platform~)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(@sf.ui_theme_now)
    root.box(fn(h) {
      h.width(Is(Some(360.0))) |> ignore
      subchats_list_node(h, fn() { opened.get() })
    })
    |> ignore
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
/// A sub-chat as the core says it now: its tone, its line's lead and what follows it, its last message, its agents.
fn subchat_told(
  session : String,
  tone? : String = "",
  mark? : String = "",
  lead? : String = "",
  state_text? : String = "",
  rest? : String = "",
  last? : String = "",
  agents? : Array[@sfbase.RowAgent] = [],
  archived? : Bool = false,
) -> @sfbase.OpenedChat {
  { ..subchat_of(session, mark~, lead~, state_text~, archived~), tone, state_rest: rest, last, agents }
}

///|
fn agent_of(maker : String, runtime : String, text : String) -> @sfbase.RowAgent {
  { key: maker + runtime, maker, runtime, text }
}

///|
test "a sub-chat's row is a chat list's row: as high as one on either input, its title and line where a list row has them" {
  for platform in [0, 1] {
    let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
      subchat_told("busy", tone="busy", mark="run"),
      subchat_told("asks", tone="wait", mark="block", lead="need", state_text="要你帮忙：磁盘满了", rest="磁盘满了"),
    ])
    let t = subchats_tester_on(opened, platform)
    // (a chat's row's height: the theme's, grown as its two lines' words are at this size of words, list_looks_at;
    // one with nothing under its title as high as one with its line)
    let row_h = @sf.theme().chat_list.row_h
    let busy = t.query(Button, label="子会话 busy").unwrap().rect
    let asks = t.query(Button, label="子会话 asks").unwrap().rect
    assert_true(busy.3 >= row_h - 0.5, msg="platform \{platform}: a row \{busy.3} high, a chat row's \{row_h} at least")
    assert_true((busy.3 - asks.3).abs() < 0.5, msg="platform \{platform}: \{busy.3} vs \{asks.3}")
    // (the line said whole after its bell: its lead a mark of its own, not words)
    assert_true(t.find("磁盘满了") is Some(_), msg="what follows the lead")
    assert_true(t.find("要你帮忙：磁盘满了") is None, msg="the lead drawn as words")
    assert_eq(list_faults(t), [])
  }
}

///|
test "a sub-chat's mark says its tone as a chat list's row's does: at work, asking, failed; none ended or archived" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_told("busy", tone="busy", mark="run"),
    subchat_told("wait", tone="wait", lead="need", state_text="要你帮忙：看一下", rest="看一下"),
    subchat_told("fail", tone="alert", mark="failed", state_text="出错了"),
    // (a core before `tone`: worked out of its mark and lead)
    subchat_told("old-run", mark="run"),
    subchat_told("old-block", mark="block"),
  ])
  let t = subchats_tester_on(opened, 0)
  let said = fn(tone : String) { t.all(Image, label=@sf.t("web-main.chatMark." + tone)).length() }
  assert_eq(said("busy"), 2)
  assert_eq(said("wait"), 2)
  // (the failed one's red dot, and the bell leading the asking one's line, said so as a chat list's row says it)
  assert_eq(said("alert"), 2)
  opened.set([subchat_told("done", lead="done", state_text="做完了：好了", rest="好了"), subchat_told("arch", tone="busy", mark="run", archived=true)])
  t.run_for(@ui.move_most_ms)
  // (none at work: the done one leads; the archived one folded, then shown)
  t.click(Button, label=archived_label())
  t.run_for(@ui.move_most_ms)
  assert_true(shown(t, "done") && shown(t, "arch"))
  for tone in ["busy", "wait", "alert", "done"] {
    assert_eq(said(tone), 0, msg="no \{tone} mark on an ended or archived sub-chat")
  }
  assert_eq(list_faults(t), [])
}

///|
test "a sub-chat's agents stand at its row's end, a maker once, past three +N, read out by their models" {
  let agents = [
    agent_of("anthropic", "claude", "Claude Opus 5.5"),
    agent_of("anthropic", "claude", "Claude Sonnet 5.5"),
    agent_of("openai", "codex", "GPT-6.2 Astra"),
    agent_of("google", "gemini", "Gemini 4 Neon"),
    agent_of("deepseek", "dsh", "DeepSeek V5"),
    agent_of("qwen", "dsh", "Qwen 4 Max"),
  ]
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_told("many", tone="busy", mark="run", agents~),
    subchat_told("one", tone="busy", mark="run", agents=[agent_of("openai", "codex", "GPT-6.2 Astra")]),
  ])
  let t = subchats_tester_on(opened, 0)
  let named = agents.map(fn(a) { a.text }).join(@sf.t("web-main.list.separator"))
  guard t.query(Image, label=named) is Some(marks) else { fail("expected the agents' marks named by their models") }
  let row = t.query(Button, label="子会话 many").unwrap().rect
  // (five makers: three marks and +2, in the row's foot's end corner)
  assert_true(t.find("+2") is Some(_), msg="past three makers, +N")
  assert_true(marks.rect.0 + marks.rect.2 <= row.0 + row.2 && marks.rect.0 > row.0 + row.2 / 2.0, msg="at the row's end")
  assert_true(marks.rect.1 > row.1 + row.3 / 2.0 - 1.0, msg="in its second line")
  assert_true(t.query(Image, label="GPT-6.2 Astra") is Some(_), msg="one agent's mark read out by its model")
  assert_eq(list_faults(t), [])
}

///|
test "a sub-chat with nothing to say of where it stands says its last message; an archived one says neither" {
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([
    subchat_told("quiet", tone="busy", mark="run", last="我先把现状过一遍"),
    subchat_told("said", tone="wait", lead="need", state_text="要你帮忙：看一下", rest="看一下", last="不该显示"),
    subchat_told("gone", archived=true, state_text="归档前的残留", last="归档前的话"),
  ])
  let t = subchats_tester_on(opened, 0)
  assert_true(t.find("我先把现状过一遍") is Some(_))
  assert_true(t.find("不该显示") is None, msg="where it stands said over its last message")
  t.click(Button, label=archived_label())
  t.run_for(@ui.move_most_ms)
  assert_true(shown(t, "gone"))
  assert_true(t.find("归档前的残留") is None && t.find("归档前的话") is None)
  assert_eq(list_faults(t), [])
}

///|
test "a sub-chat's station mark stands at its first line's end and reads out its station's name" {
  let with_station : @sfbase.OpenedChat = {
    ..subchat_told("st", tone="busy", mark="run", agents=[agent_of("anthropic", "claude", "Claude Opus 5.5")]),
    chat: { station: "ws/maple", session: "st", title: "子会话 st", station_name: "Maple" },
    station_icon: "glyph:laptop:teal",
  }
  let plain = subchat_told("alone", tone="busy", mark="run")
  let opened : @signals.Signal[Array[@sfbase.OpenedChat]] = @signals.signal([with_station, plain])
  let t = subchats_tester_on(opened, 0)
  guard t.query(Image, label="Maple") is Some(mark) else { fail("expected station mark named Maple") }
  let row = t.query(Button, label="子会话 st").unwrap().rect
  assert_true(mark.rect.0 + mark.rect.2 <= row.0 + row.2 && mark.rect.0 > row.0 + row.2 / 2.0, msg="at the row's end")
  assert_true(mark.rect.1 < row.1 + row.3 / 2.0, msg="in its first line")
  assert_eq(list_faults(t), [])
}

///|
test "opened_summary_tone and subchats_summary_mark_node match top-level chat marks" {
  let run = subchat_told("r", tone="busy", mark="run")
  let card_wait = subchat_told("w", tone="wait")
  let run_with_card = subchat_told("rw", tone="wait", mark="run")
  let fail = subchat_told("f", tone="alert", mark="failed")
  assert_eq(opened_summary_tone([run]), "run")
  assert_eq(opened_summary_tone([run, card_wait]), "need")
  assert_eq(opened_summary_tone([run, card_wait, fail]), "fail")
  assert_eq(opened_summary_tone([subchat_told("done", lead="done")]), "")
  assert_eq(subchats_need_count([run, card_wait]), 1)
  assert_eq(subchats_running_count([run, card_wait]), 1)
  // A running sub-chat waiting on a card shows a wait mark, so it counts once under need and not under running.
  assert_eq(subchats_running_count([run_with_card]), 0)
  assert_eq(subchats_need_count([run_with_card]), 1)

  let tone : @signals.Signal[String] = @signals.signal("need")
  let t = @ui.Tester::new(fn(_c) {  }, w=120.0, h=40.0, platform=0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    root.row(Is(true)).lines_up(Is(Some(Middle))) |> ignore
    subchats_summary_mark_node(root, fn() { tone.get() })
  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  let blue = @ui.tree_theme().color(@sf.mark_blue)
  let red = @ui.tree_theme().color(@sf.mark_red)
  assert_true(t.drawn_rects().iter().any(fn(r) { r.4 == blue }), msg="need mark must use mark_blue")
  tone.set("fail")
  t.run_for(@ui.move_most_ms)
  assert_true(t.drawn_rects().iter().any(fn(r) { r.4 == red }), msg="fail mark must use mark_red")
  tone.set("run")
  t.run_for(@ui.move_most_ms)
  assert_true(t.drawn_lines().iter().any(fn(l) { l.5 == @sf.mark_yellow() }), msg="run mark must use mark_yellow spokes")
  tone.set("")
  t.run_for(@ui.move_most_ms)
  assert_eq(t.drawn_rects().filter(fn(r) { r.4 == blue || r.4 == red }).length(), 0)
  assert_eq(t.drawn_lines().filter(fn(l) { l.5 == @sf.mark_yellow() }).length(), 0)
}
