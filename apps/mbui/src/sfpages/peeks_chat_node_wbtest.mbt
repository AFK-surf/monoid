// What a chat's card holds as nodes (peeks_chat_node.mbt's chat_card_node) set beside the old view's (peeks.mbt
// chat_card) in the same room, as the same core reads the link and the list: the words where they were and the
// rectangles drawn the same, in each state it shows (a chat alone, where it stands; the one message its link names,
// said, read, gone; its agent's execution history; another station's; one archived; one gone; its bones while the link
// is read; its bones while its whole row is read); and a chat the workspace's list does not show (one another chat
// leads, one hidden, one far down) found by its whole row alone, the list never asked.

///|
/// The source the card reads: the fixture's, the message its link names as `said` says it (its value, its error), the
/// core's reading of links never answered where `parsed` is false, a chat's whole row (`chatRow`) never answered where
/// `whole` is false.
fn pc_src(
  said : (Json?, Json?),
  parsed : Bool,
  whole~ : Bool = true,
  peek~ : (Json?, Json?) = (Some(Json::null()), None),
) -> Source {
  @sfbase.reset()
  @sf.set_words(@sfbase.fill)
  // (what the core said of each link, asked again in each: chats_named is kept across runs)
  chats_named.clear()
  pc_asked.clear()
  let made = @sffixture.fixture("rich-chat")
  {
    ..made,
    topic_read: fn(name, params) {
      pc_asked.push(name)
      if name == "messagePeek" {
        let (value, error) = said
        { value, error, version: if value is None && error is None { 0 } else { 1 } }
      } else if name == "chatPeek" {
        let (value, error) = peek
        { value, error, version: if value is None && error is None { 0 } else { 1 } }
      } else if name == "chatRow" && !whole {
        { value: None, error: None, version: 0 }
      } else if name == "chatRow" && @settings.text(Some(Json::object(params)), "session") == pc_unlisted {
        // (a chat the list does not show: s-c2's row as another, as the core gives one it reads by its key)
        let of = params.copy()
        of["session"] = Json::string("s-c2")
        let row = match made.topic(name, of).get().value {
          Some(Object(m)) => {
            let r = m.copy()
            r["id"] = Json::string(pc_unlisted)
            r["session"] = Json::string(pc_unlisted)
            r["title"] = Json::string(pc_unlisted_title)
            Some(Json::object(r))
          }
          v => v
        }
        { value: row, error: None, version: if row is None { 0 } else { 1 } }
      } else {
        made.topic(name, params).get().snapshot()
      }
    },
    call: fn(name, params, done) {
      if name == "link.parse" && !parsed {
        ()
      } else {
        (made.call)(name, params, done)
      }
    },
  }
}

///|
/// The topics the card's source was asked, by name, in the order asked.
// kept across runs: cleared as each source is made (pc_src)
let pc_asked : Array[String] = []

///|
/// A chat the workspace's list does not show (its session, its title): one another chat leads (`chat_create`'s
/// `for: me`), one hidden, one far down the list; its whole row the core reads by its key.
let pc_unlisted : String = "s-led"

///|
let pc_unlisted_title : String = "子对话：整理构建日志"

///|
/// The nodes' card (chat_card_node) of `href` read in a chat of `here`, as its message says it (`linked`).
fn pc_new(
  here : String,
  href : String,
  linked : LinkedChat?,
  said : (Json?, Json?),
  parsed : Bool,
  whole : Bool,
  peek~ : (Json?, Json?) = (Some(Json::null()), None),
  link_label~ : String = "",
) -> @ui.Tester {
  let src = pc_src(said, parsed, whole~, peek~)
  let t = @ui.Tester::new(
    fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
    tree=fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      root.box(fn(f) {
        @sf.style_node(f, fn() { pf_frame })
        f.box(fn(inner) {
          @sf.style_node(inner, fn() { pf_inner })
          chat_card_node(inner, src, "pc-node", here, fn() { href }, fn() { linked }, link_label=fn() { link_label })
        })
        |> ignore
      })
      |> ignore
    },
    w=400.0,
    h=720.0,
    native=Mouse,
    pointing=Mouse,
  )
  t.run_for(@ui.move_most_ms)
  t
}

///|
/// Each state, by name: where it is read, its link, its message's saying, what the core says of the message it names,
/// whether the core reads the link, whether it says the chat's whole row.
fn pc_cases() -> Array[(String, String, String, LinkedChat?, (Json?, Json?), Bool, Bool)] {
  let said = (Some(@sffixture.fixture_message_peek()), None)
  let archived : LinkedChat = { href: "", title: "归档的对话", archived: true, note: "已归档", thread: Some(7.0) }
  let base = "https://app.still.fail/o/ws1/st1/"
  [
    ("a chat alone", "ws1/st1", base + "s-c2", None, said, true, true),
    ("one message, said", "ws1/st1", base + "s-c2?message=2", None, said, true, true),
    ("one message, read", "ws1/st1", base + "s-c2?message=2", None, (None, None), true, true),
    ("one message, gone", "ws1/st1", base + "s-c2?message=999", None, (Some(Json::null()), None), true, true),
    ("its agent's execution history", "ws1/st1", base + "s-c2?history=1", None, said, true, true),
    ("another station's", "ws1/st9", base + "s-c2", None, said, true, true),
    ("archived", "ws1/st1", base + "s-old?message=3", Some(archived), said, true, true),
    ("archived, no note", "ws1/st1", base + "s-old", Some({ ..archived, note: "" }), said, true, true),
    ("gone", "ws1/st1", base + "s-nope", None, said, true, true),
    ("the link read", "ws1/st1", base + "s-c2", None, said, false, true),
    ("its whole row read", "ws1/st1", base + "s-c2", None, said, true, false),
  ]
}

///|
test "a chat's card made once as nodes: alone, one message said, read and gone, its history, elsewhere, archived, gone, its bones" {
  for c in pc_cases() {
    let (name, here, href, linked, said, parsed, whole) = c
    let t = pc_new(here, href, linked, said, parsed, whole)
    assert_true(pf_drawn(t).length() > 0, msg=name)
    assert_eq(t.audit(), [], msg=name)
  }
}

///|
test "a chat's card made once as nodes cuts long words: the message its link names on six lines at most, an archived chat's note on three" {
  let long = "这一条消息说得很长很长：列表按天分组已经做好了，今天和昨天之外的日子都写日期；滚动的时候每一帧的耗时都量过了，" +
    "最慢的一帧是在分组的标题刚进来的时候；接下来想把图片的解码挪到后台去，再看看能不能把分组标题做成固定在顶上的样子，" +
    "这样往回翻的时候也知道自己在哪一天；另外搜索结果里的高亮颜色也要改一下，现在在暗色主题里看不太清楚，最后再补几个测试。"
  let message = fixture_message_obj()
  message["text"] = Json::string(long)
  let said = (Some(Json::object(message)), None)
  let archived : LinkedChat = { href: "", title: "归档的对话", archived: true, note: long, thread: None }
  let base = "https://app.still.fail/o/ws1/st1/"
  for c in [
    ("one message, said at length", base + "s-c2?message=2", None),
    ("archived, its note at length", base + "s-old", Some(archived)),
  ] {
    let (name, href, linked) = c
    let peek = match linked {
      Some(l) if l.archived => (None, None)
      _ => (Some(Json::null()), None)
    }
    let t = pc_new("ws1/st1", href, linked, said, true, true, peek~)
    let lines = t.lines_of("这一条消息")
    assert_true(lines.length() == (if linked is None { 6 } else { 3 }) && lines[lines.length() - 1].has_suffix("…"), msg="\{name}: \{Repr(lines)}")
  }
}

///|
/// The made-up message its link names (fixture_message_peek's), its fields to be changed.
fn fixture_message_obj() -> Map[String, Json] {
  match @sffixture.fixture_message_peek() {
    Object(m) => m.copy()
    _ => {}
  }
}

///|
test "a chat's card says the chat the workspace's list does not show (one another chat leads, one hidden) by its whole row, never the list" {
  let href = "https://app.still.fail/o/ws1/st1/" + pc_unlisted
  let t = pc_new("ws1/st1", href, None, (None, None), true, true)
  assert_true(pc_says(t, pc_unlisted_title), msg="new: \{Repr(pc_words(t))}")
  assert_false(pc_says(t, @sf.t("web-main.chatRef.previewGone")), msg="new")
  assert_false(pc_asked.contains("chats"), msg="new: \{Repr(pc_asked)}")
  assert_eq(t.audit(), [])
}

///|
test "a chat's card of another workspace's chat says it is in another workspace, asking nothing of its row or chatPeek" {
  let href = "https://app.still.fail/o/ws2/st1/s-c2"
  let t = pc_new("ws1/st1", href, None, (None, None), true, true, link_label="其他工作区对话")
  assert_true(pc_says(t, "其他工作区对话"), msg="\{Repr(pc_words(t))}")
  assert_true(pc_says(t, @sf.t("web-main.chatRef.previewOtherWorkspace")), msg="\{Repr(pc_words(t))}")
  assert_false(pc_asked.contains("chatRow") || pc_asked.contains("chatPeek") || pc_asked.contains("chats"), msg="\{Repr(pc_asked)}")
  assert_eq(t.audit(), [])
}

///|
test "archived chat resolved via chatPeek shows full preview with archived pill, ago, summary, and ?message=" {
  let archived_row : Json = {
    "id": "s-arch",
    "session": "s-arch",
    "thread": 42,
    "title": "Opus 代码评审：AFK-surf/invar PR #146",
    "agents": [{ "runtime": "claude", "agentText": "Claude Code · Opus 5.5" }],
    "last": { "seq": 9, "preview": "已完成全量 diff 与逐帧复核，无阻断问题。" },
    "unread": false,
    "station": "ws1/st1",
    "stationName": "Maple",
    "archived": true,
    "time": { "lastActiveAt": { "ago": "2 小时前", "full": "11/28 08:00" } },
  }
  let href = "https://app.still.fail/o/ws1/st1/s-arch"
  let t = pc_new("ws1/st1", href, None, (None, None), true, true, peek=(Some(archived_row), None))
  assert_true(pc_asked.contains("chatPeek"), msg="\{Repr(pc_asked)}")
  assert_true(pc_says(t, "Opus 代码评审：AFK-surf/invar PR #146"), msg="\{Repr(pc_words(t))}")
  assert_true(pc_says(t, "已归档"), msg="\{Repr(pc_words(t))}")
  assert_true(pc_says(t, "2 小时前"), msg="\{Repr(pc_words(t))}")
  assert_true(pc_says(t, "已完成全量 diff 与逐帧复核"), msg="\{Repr(pc_words(t))}")
  assert_eq(t.audit(), [])

  // With ?message=2, shows the targeted message via messagePeek using the archived row's thread.
  let said = (Some(@sffixture.fixture_message_peek()), None)
  let t_msg = pc_new("ws1/st1", href + "?message=2", None, said, true, true, peek=(Some(archived_row), None))
  assert_true(pc_says(t_msg, "已归档"), msg="\{Repr(pc_words(t_msg))}")
  assert_true(pc_says(t_msg, "列表按天分组做好了"), msg="\{Repr(pc_words(t_msg))}")
  assert_eq(t_msg.audit(), [])
}

///|
test "unavailable chat card shows station offline error, deleted reason with link title, and bare URL note" {
  let href = "https://app.still.fail/o/ws1/st1/s-nope"
  let err : Json = { "code": "offline", "message": "Maple 离线" }
  let t_off = pc_new("ws1/st1", href, None, (None, None), true, true, peek=(None, Some(err)), link_label="离线站的归档对话")
  assert_true(pc_says(t_off, "离线站的归档对话"), msg="\{Repr(pc_words(t_off))}")
  assert_true(pc_says(t_off, "Maple 离线"), msg="\{Repr(pc_words(t_off))}")
  assert_eq(t_off.audit(), [])

  let t_gone = pc_new("ws1/st1", href, None, (None, None), true, true, peek=(Some(Json::null()), None), link_label="已删除的子会话")
  assert_true(pc_says(t_gone, "已删除的子会话"), msg="\{Repr(pc_words(t_gone))}")
  assert_true(pc_says(t_gone, @sf.t("web-main.chatRef.previewGone")), msg="\{Repr(pc_words(t_gone))}")
  assert_eq(t_gone.audit(), [])

  let t_bare = pc_new("ws1/st1", href, None, (None, None), true, true, peek=(Some(Json::null()), None))
  assert_true(pc_says(t_bare, @sf.t("web-main.chatRef.previewGone")), msg="\{Repr(pc_words(t_bare))}")
  assert_eq(t_bare.audit(), [])

  // Confirmed chatPeek=null overrides stale LinkedChat.archived metadata: renders Gone with title and does not read messagePeek.
  let stale_archived : LinkedChat = { href: "", title: "曾归档后已删会话", archived: true, note: "已归档", thread: Some(7.0) }
  let t_deleted_archived = pc_new(
    "ws1/st1",
    href + "?message=3",
    Some(stale_archived),
    (Some(@sffixture.fixture_message_peek()), None),
    true,
    true,
    peek=(Some(Json::null()), None),
  )
  assert_true(pc_says(t_deleted_archived, "曾归档后已删会话"), msg="\{Repr(pc_words(t_deleted_archived))}")
  assert_true(pc_says(t_deleted_archived, @sf.t("web-main.chatRef.previewGone")), msg="\{Repr(pc_words(t_deleted_archived))}")
  assert_false(pc_says(t_deleted_archived, @sf.t("android-chat.search.archived")), msg="\{Repr(pc_words(t_deleted_archived))}")
  assert_false(pc_asked.contains("messagePeek"), msg="\{Repr(pc_asked)}")
  assert_eq(t_deleted_archived.audit(), [])
}

///|
/// The words `t` draws, each run of them as drawn.
fn pc_words(t : @ui.Tester) -> Array[String] {
  t.words().map(fn(w) { w.0 })
}

///|
/// Whether `t` draws `words` (in a run of its words).
fn pc_says(t : @ui.Tester, words : String) -> Bool {
  pc_words(t).iter().any(fn(w) { w.contains(words) })
}

///|
test "chat_card_node renders chat excerpt and linked message body in the configured text face" {
  let base_url = "https://app.still.fail/o/ws1/st1/"
  let msg = fixture_message_obj()
  msg["text"] = Json::string("先把 Day 1 签名核对一遍")
  let said = (Some(Json::object(msg)), None)
  for href in [base_url + "s-c2", base_url + "s-c2?message=2"] {
    let plain = pc_new("ws1/st1", href, None, said, true, true)
    let target = if href.contains("message=") { "先把 Day 1 签名核对一遍" } else { "待处理" }
    let plain_rs = plain.run_rects(target)
    assert_eq(plain_rs.length(), 1, msg="\{href}: \{Repr(pc_words(plain))}")

    let styled = pc_new("ws1/st1", href, None, said, true, true)
    styled.face_wider(@hostapi.face_text, 0.25)
    styled.face_wider(@hostapi.face_text_cjk, 0.25)
    assert_true(@ui.face_add(@hostapi.face_text, "/fonts/text.ttf"))
    assert_true(@ui.face_add(@hostapi.face_text_cjk, "/fonts/text-cjk.ttf"))
    @ui.face_set_cjk(@hostapi.face_text, @hostapi.face_text_cjk, scale=1.0, weight_off=0)
    styled.draw()
    let styled_rs = styled.run_rects(target)
    assert_eq(styled_rs.length(), 1, msg=href)
    assert_true(styled_rs[0].2 > plain_rs[0].2 + 4.0, msg="\{href}: \{plain_rs[0].2} -> \{styled_rs[0].2}")
    assert_eq(styled.audit(), [], msg=href)
  }
}
