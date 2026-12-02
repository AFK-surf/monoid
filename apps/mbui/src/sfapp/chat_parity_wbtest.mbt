// What a chat offers as Android's does, over the fixture's chat with its views edited for each case: its station's tag
// opens the station's card, a notice's word installs a runtime or reports a failure,
// one about a profile leads to it (its link, or what to do of it at its end),
// one saying a chat was opened links to it, a waiting message's
// line installs (BlockedLine), a link to an archived chat reads as its title and its card says so, a
// Slack user's name in a history offers 这是我, and the chat's sheet opens it in Slack or Feishu.

///|
/// `v` with `more` said over its fields (an object; anything else as it is).
fn with_fields(v : Json, more : Array[(String, Json)]) -> Json {
  match v {
    Object(m) => {
      let o : Map[String, Json] = Map([])
      for k, x in m {
        o[k] = x
      }
      for kv in more {
        o[kv.0] = kv.1
      }
      Json::object(o)
    }
    _ => v
  }
}

///|
/// The chat view's message `seq` with `more` over it.
fn with_chat_message(chat : Json, seq : Double, more : Array[(String, Json)]) -> Json {
  let ms = match chat {
    Object(m) =>
      match m.get("messages") {
        Some(Array(a)) => a
        _ => []
      }
    _ => []
  }
  with_fields(chat, [
    (
      "messages",
      Json::array(ms.map(fn(x) { if number(Some(x), "seq") == seq { with_fields(x, more) } else { x } })),
    ),
  ])
}

///|
/// The app over the fixture in `mode`, its topics' values edited by `edit` (by the topic's name), its calls kept and
/// answered with `answer`'s (nothing by default).
fn edited_core(
  calls : Array[Made],
  mode : String,
  edit : (String, Json) -> Json,
  answer? : (String) -> Json = fn(_) { Json::object({}) },
  epoch? : @signals.Signal[Int] = @signals.signal(0),
  platform? : Int = 2,
) -> @ui.Tester {
  new_run()
  let base = fixture(mode)
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let t = base.topic(name, params).get().snapshot()
      // (a change the test makes is a new version of what the core says: `epoch` set as it makes it, followed as the
      // core's is)
      match t.value {
        Some(v) => { ..t, value: Some(edit(name, v)), version: t.version + epoch.get() }
        None => t
      }
    },
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      done(Ok(answer(name)))
    },
  }
  open_fixture_over(mode, src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform~)
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "a chat with no agent in it: its station's tag in the bar opens the station's card" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let t = edited_core(calls, "chat", fn(name, v) {
      match name {
        "chat" => with_fields(v, [("agents", [])])
        // (a name of its own, told apart from the messages that name it)
        "stations" =>
          match v {
            Array(a) =>
              Json::array(
                a.map(fn(s) { if text(Some(s), "station") == "ws1/st1" { with_fields(s, [("name", "甲号机")]) } else { s } }),
              )
            _ => v
          }
        _ => v
      }
    })
    assert_true(!@sf.presenting())
    t.tap_text("甲号机")
    t.frame()
    assert_true(@sf.presenting(), msg="the station's card")
    assert_true(t.find("机器详情") is Some(_))
  })
}

///|
test "a failure the viewer may report: 上报 asks first, then reports it and says what it was filed as" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let t = edited_core(
      calls,
      "chat",
      fn(name, v) {
        if name == "chat" {
          with_chat_message(v, 9.0, [
            ("text", "⚠️ 这一轮没跑完。"),
            ("notice", { "failed": true, "words": "这一轮没跑完" }),
            ("reportable", true),
          ])
        } else {
          v
        }
      },
      answer=fn(name) { if name == "chat.report" { { "number": 42, "duplicate": false } } else { Json::object({}) } },
    )
    for _ in 0..<6 {
      if t.find("这一轮没跑完") is Some(_) {
        break
      }
      t.wheel(195.0, 400.0, -300.0)
    }
    t.tap_text("上报")
    t.frame()
    assert_true(@sf.presenting(), msg="asked first")
    assert_true(named(calls, "chat.report").length() == 0)
    // (with a mouse: the web's confirm, come in)
    t.run_for(@motion.presence_in_ms)
    // the confirm's own 上报: the last of the buttons so named (the notice's own is the page's, under it), where it is
    // drawn (on 小屏 a sheet of the window's tree, rising)
    let reports = t.all(Button, label="上报")
    let (bx, by, bw, bh) = reports[reports.length() - 1].rect
    let (x, y) = (bx + bw / 2.0, by + bh / 2.0)
    let felt = t.haptics().length()
    t.tap(x, y)
    t.frame()
    let sent = named(calls, "chat.report")
    assert_eq(sent.length(), 1)
    assert_eq(t.haptics()[felt:].to_owned(), [@ui.Confirm])
    assert_eq(number(Some(sent[0].params), "seq"), 9.0)
    assert_eq(number(Some(sent[0].params), "thread"), 7.0)
    assert_eq(text(Some(sent[0].params), "station"), "ws1/st1")
    t.frame()
    assert_true(t.find("已上报为 FB-42") is Some(_))
  })
}

///|
test "an overload notice offers to cancel its retry at the notice" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let retrying = Ref(true)
    let epoch = @signals.signal(0)
    let t = edited_core(
      calls,
      "chat",
      fn(name, v) {
        if name == "chat" {
          let notice : Json = if retrying.val {
            { "failed": true, "words": "模型满载，自动重试，与额度无关", "retrySession": "agent-a" }
          } else {
            { "failed": true, "words": "模型满载，自动重试，与额度无关" }
          }
          with_chat_message(v, 9.0, [("notice", notice), ("reportable", false)])
        } else {
          v
        }
      },
      epoch~,
    )
    for _ in 0..<6 {
      if t.find("模型满载") is Some(_) {
        break
      }
      t.wheel(195.0, 400.0, -300.0)
    }
    t.tap_text("取消")
    let sent = named(calls, "session.cancelRetry")
    assert_eq(sent.length(), 1)
    assert_eq(text(Some(sent[0].params), "station"), "ws1/st1")
    assert_eq(text(Some(sent[0].params), "key"), "agent-a")
    assert_eq(number(Some(sent[0].params), "thread"), 7.0)
    assert_eq(number(Some(sent[0].params), "seq"), 9.0)
    retrying.val = false
    epoch.set(epoch.get() + 1)
    t.frame()
    t.run_for(@ui.row_size_ms)
    assert_true(t.find("取消") is None, msg="the action leaves once the retry is over")
  })
}

///|
test "a notice that a runtime is missing: its word installs it (software.update)" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let t = edited_core(calls, "chat", fn(name, v) {
      if name == "chat" {
        with_chat_message(v, 9.0, [
          ("text", "Willow 上没有 codex。"),
          ("notice", { "failed": false, "words": "Willow 上没有 codex" }),
          ("install", { "runtime": "codex", "state": "missing", "title": "codex", "action": "安装" }),
        ])
      } else {
        v
      }
    })
    for _ in 0..<6 {
      if t.find("Willow 上没有 codex") is Some(_) {
        break
      }
      t.wheel(195.0, 400.0, -300.0)
    }
    t.tap_text("安装")
    let sent = named(calls, "software.update")
    assert_eq(sent.length(), 1)
    assert_eq(text(Some(sent[0].params), "id"), "codex")
    assert_eq(text(Some(sent[0].params), "station"), "ws1/st1")
  })
}

///|
test "a notice about a profile: what went wrong (after its ：) leads to the profile's page" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let t = edited_core(calls, "chat", fn(name, v) {
      if name == "chat" {
        // (the core says where the profile's link begins: after the ：)
        with_chat_message(v, 9.0, [
          ("profile", "p1"),
          ("notice", { "failed": true, "words": "Willow 上 codex 的登录已失效：请在设置里重新登录", "linkAt": 22 }),
        ])
      } else {
        v
      }
    })
    for _ in 0..<6 {
      if t.find("登录已失效") is Some(_) {
        break
      }
      t.wheel(195.0, 400.0, -300.0)
    }
    // (the words after the ：, the pill's last: tapped at its right end)
    let (x, y, w, h) = t.rect_of("登录已失效").unwrap()
    t.tap(x + w - 20.0, y + h / 2.0)
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() == Setting(@settings.Route::Profile("ws1/st1", "p1")))
  })
}

///|
test "a notice about a profile the station says what to do of: · 重新登录 at its end leads to the profile's page" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let t = edited_core(calls, "chat", fn(name, v) {
      if name == "chat" {
        with_chat_message(v, 9.0, [
          ("profile", "p1"),
          ("notice", { "failed": true, "words": "「Gemini-Pro」认证失败", "profileAction": "重新登录" }),
        ])
      } else {
        v
      }
    })
    for _ in 0..<6 {
      if t.find("「Gemini-Pro」认证失败") is Some(_) {
        break
      }
      t.wheel(195.0, 400.0, -300.0)
    }
    t.tap_text("重新登录")
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() == Setting(@settings.Route::Profile("ws1/st1", "p1")))
  })
}

///|
test "a harness failure notice: · 用 npm 修复 calls software.update with repair=true, and · 软件设置 opens the station page" {
  both_pages(fn() raise {
    let words = "无法启动 agent：Codex 缺少执行组件，无法使用工具"
    let calls : Array[Made] = []
    let t = edited_core(calls, "chat", fn(name, v) {
      if name == "chat" {
        with_chat_message(v, 9.0, [
          ("notice", {
            "failed": true,
            "words": Json::string(words),
            "md": [["p", [[0, words.length()]]]],
            "software": { "runtime": "codex", "kind": "repair", "action": "用 npm 修复" },
          }),
        ])
      } else {
        v
      }
    })
    for _ in 0..<6 {
      if t.find(words) is Some(_) {
        break
      }
      t.wheel(195.0, 400.0, -300.0)
    }
    t.tap_text("用 npm 修复")
    let sent = named(calls, "software.update")
    assert_eq(sent.length(), 1)
    assert_eq(text(Some(sent[0].params), "id"), "codex")
    assert_eq(text(Some(sent[0].params), "station"), "ws1/st1")
    assert_true(flag(Some(sent[0].params), "repair"))

    let calls2 : Array[Made] = []
    let t2 = edited_core(calls2, "chat", fn(name, v) {
      if name == "chat" {
        with_chat_message(v, 9.0, [
          ("notice", {
            "failed": true,
            "words": Json::string(words),
            "md": [["p", [[0, words.length()]]]],
            "software": { "runtime": "codex", "kind": "settings", "action": "软件设置" },
          }),
        ])
      } else {
        v
      }
    })
    for _ in 0..<6 {
      if t2.find(words) is Some(_) {
        break
      }
      t2.wheel(195.0, 400.0, -300.0)
    }
    t2.tap_text("软件设置")
    t2.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() == Setting(@settings.Route::Station("ws1/st1")))
  })
}

///|
test "a notice that a chat was opened: its line is its Markdown drawn, the chat's chip in it, and tapped it opens that chat" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let link = "https://app.still.fail/o/ws1/st1/s-c2"
    // (as the station says it in a still.fail chat, sessions/opened.ts sayOpened, and the core's tree of its words: its
    // link to a chat, as it says, refLinks.ts linkTo)
    let words = "已创建对话：[共享调试：配对后连不上](\{link})"
    let t = edited_core(
      calls,
      "chat",
      fn(name, v) {
        if name == "chat" {
          with_chat_message(v, 9.0, [
            ("text", Json::string(words)),
            (
              "notice",
              {
                "failed": false,
                "words": Json::string(words),
                "md": [["p", [[0, 6], ["a", [[7, 18]], { "href": Json::string(link), "to": { "chat": true } }]]]],
              },
            ),
          ])
        } else {
          v
        }
      },
      answer=fn(name) { if name == "link.parse" { fixture_link_parse(link) } else { Json::object({}) } },
    )
    for _ in 0..<6 {
      if t.find("共享调试：配对后连不上") is Some(_) {
        break
      }
      t.wheel(195.0, 400.0, -300.0)
    }
    assert_true(t.find("已创建对话：@共享调试：配对后连不上") is Some(_), msg="the chat's chip in its line")
    assert_true(t.find("](") is None, msg="none of its Markdown")
    t.tap_run("共享调试：配对后连不上")
    assert_eq(named(calls, "link.parse").length(), 1)
    match app.nav.top() {
      Chat(r) => assert_eq(r.session, "s-c2")
      _ => fail("not a chat")
    }
  })
}

///|
test "an agent's link to an archived chat written bare: its title as the core says it, its card saying it is archived" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let link = "https://app.still.fail/o/ws1/st1/c-old"
    let words = "看 \{link}"
    let t = edited_core(
      calls,
      "chat",
      fn(name, v) {
        if name == "chat" {
          // (the core's tree of its words, and the chats they link to as their lists have them: views.ts drawn)
          with_chat_message(v, 11.0, [
            ("text", Json::string(words)),
            ("md", [["p", [[0, 2], ["a", [[2, 40]], { "href": Json::string(link), "bare": true, "to": { "chat": true } }]]]]),
            ("chats", [{ "href": Json::string(link), "title": "旧的对话", "archived": true, "note": "已归档" }]),
          ])
        } else {
          v
        }
      },
      // (a mouse's: what a link shows while the pointer rests on it)
      platform=0,
    )
    assert_true(t.find("看 @旧的对话") is Some(_), msg="its title, not its link")
    assert_true(t.find(link) is None)
    assert_true(t.find("已归档") is None)
    let (x, y, w, h) = t.run_rects("旧的对话")[0]
    t.move_to(x + w / 2.0, y + h / 2.0)
    t.run_for(@sfpages.hover_open_ms * 2.0)
    assert_true(t.find("已归档") is Some(_), msg="its card: that it is archived")
  })
}

///|
test "a link to one message of a chat written bare: the chat's title, not its address" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let link = "https://app.still.fail/o/ws1/st1/c-old?message=2"
    let words = "看 \{link}"
    let t = edited_core(calls, "chat", fn(name, v) {
      if name == "chat" {
        with_chat_message(v, 11.0, [
          ("text", Json::string(words)),
          ("md", [["p", [[0, 2], ["a", [[2, 50]], { "href": Json::string(link), "bare": true, "to": { "chat": true } }]]]]),
          ("chats", [{ "href": Json::string(link), "title": "旧的对话" }]),
        ])
      } else {
        v
      }
    })
    assert_true(t.find("看 @旧的对话") is Some(_), msg="its title, not its link")
    assert_true(t.find(link) is None)
  })
}

///|
test "a Slack user's name in a history: 这是我 binds them to the viewer (slack.identity)" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    // the history's first item (what it received): from a Slack user
    let slack_from = fn(it : Json) -> Json {
      let body = field(Some(it), "body")
      match body {
        Some(b) if text(body, "kind") == "received" => {
          let content = field(body, "content").unwrap_or(Json::object({}))
          let msgs = items(Some(content), "messages").map(fn(m) {
            with_fields(m, [("from", { "name": "林小满", "bound": false, "slackUser": "U1" })])
          })
          with_fields(it, [("body", with_fields(b, [("content", with_fields(content, [("messages", Json::array(msgs))]))]))])
        }
        _ => it
      }
    }
    let t = edited_core(calls, "history", fn(name, v) {
      if name == "history" {
        // (that item alone: the steps open at their newest, and it in view)
        with_fields(v, [("items", Json::array(items(Some(v), "items").map(slack_from)[:1].to_owned()))])
      } else {
        v
      }
    })
    t.tap_text("林小满")
    // its menu, the presenters' sheet with a finger, up
    t.run_for(@sf.presented_rest() - t.time())
    assert_true(t.find("这是我") is Some(_), msg="its menu")
    t.tap_text("这是我")
    let sent = named(calls, "slack.identity")
    assert_eq(sent.length(), 1)
    assert_eq(text(Some(sent[0].params), "user"), "U1")
    assert_true(flag(Some(sent[0].params), "bound"))
  })
}

///|
test "the chat's menu: one from Slack or Feishu opens there" {
  both_pages(fn() raise {
    for (words, url) in [
      ("在飞书中打开", "https://example.feishu.cn/client/chat/open?openChatId=oc_1"),
      ("在 Slack 中打开", "https://example.slack.com/archives/C1/p1"),
    ] {
      let calls : Array[Made] = []
      let t = edited_core(calls, "chat-actions", fn(name, v) {
        if name == "chat" {
          with_fields(v, [
            ("slackUrl", "https://example.slack.com/archives/C1/p1"),
            ("feishuUrl", "https://example.feishu.cn/client/chat/open?openChatId=oc_1"),
          ])
        } else {
          v
        }
      })
      open_share(t)
      t.tap_text(words)
      assert_true(t.opened().contains(url), msg=words)
    }
  })
}

///|
test "a station's failed update stays out of the chat bar even when its notice was open" {
  both_pages(fn() raise {
    let calls : Array[Made] = []
    let t = edited_core(calls, "chat", platform=3, fn(name, v) {
      if name == "chat" {
        with_fields(v, [
          (
            "stationUpdate",
            {
              "tone": "trouble",
              "text": "Willow 更新失败",
              "label": "更新失败",
              "station": "Willow",
              "detail": "更新时正在运行的 agent 会稍后继续。",
              "from": "1.2.0",
              "to": "1.3.0",
              "version": "1.3.0",
              "open": true,
              "canUpdate": true,
              "dismissible": true,
            },
          ),
        ])
      } else {
        v
      }
    })
    assert_true(t.find("更新失败") is None)
    assert_true(t.find("1.2.0 → 1.3.0") is None)
    t.resize(1280.0, 800.0)
    t.draw()
    assert_true(t.find("更新失败") is None)
    assert_true(t.find("1.2.0 → 1.3.0") is None)
    assert_eq(named(calls, "station.updateNotice").length(), 0)
    assert_eq(named(calls, "software.update").length(), 0)
  })
}

///|
/// The centre of a plain text node whose words are exactly `s` (Tester::find takes the first containing them, whichever
/// kind of node).
fn words_node(t : @ui.Tester, s : String) -> (Double, Double)? {
  let want = " \"" + s + "\" "
  for l in t.dump().split("\n") {
    let l = l.trim_start(chars=" ").to_owned()
    if l.has_prefix("text ") && l.contains(want) {
      // "text x,y wxh \"…\" lines=n"
      let parts = l.split(" ").collect()
      let xy = parts[1].split(",").collect()
      let wh = parts[2].split("x").collect()
      let x = dump_number(xy[0].to_owned())
      let y = dump_number(xy[1].to_owned())
      let w = dump_number(wh[0].to_owned())
      let h = dump_number(wh[1].to_owned())
      return Some((x + w / 2.0, y + h / 2.0))
    }
  }
  // (or a node of the window's tree saying those words alone, where it is drawn)
  match @ui.view_tree() {
    Some(tree) =>
      for d in tree.drawn() {
        if d.words == s && d.alpha > 0.0 {
          return Some((d.x + d.w / 2.0, d.y + d.h / 2.0))
        }
      }
    None => ()
  }
  None
}

///|
/// A dump's number, its whole part (enough to tap in the middle of words): its digits, a minus before them.
fn dump_number(s : String) -> Double {
  let mut n = 0
  let mut neg = false
  for ch in s {
    if ch == '.' {
      break
    } else if ch == '-' {
      neg = true
    } else if ch >= '0' && ch <= '9' {
      n = n * 10 + (ch.to_int() - '0'.to_int())
    }
  }
  (if neg { -n } else { n }).to_double()
}

///|
/// A failure the viewer may report, its words `words`: how wide its 上报 and the dot before it are drawn.
fn report_drawn(words : String) -> (Double, Double) {
  let calls : Array[Made] = []
  let t = edited_core(calls, "chat", fn(name, v) {
    if name == "chat" {
      with_chat_message(v, 9.0, [
        ("text", Json::string("⚠️ " + words)),
        ("notice", { "failed": true, "words": Json::string(words) }),
        ("reportable", true),
      ])
    } else {
      v
    }
  })
  for _ in 0..<6 {
    if t.find("上报") is Some(_) {
      break
    }
    t.wheel(195.0, 400.0, -300.0)
  }
  let w = fn(s : String) -> Double {
    let found = t.words().filter(fn(x) { x.0 == s })
    if found.length() > 0 {
      found[0].3
    } else {
      -1.0
    }
  }
  (w("上报"), w("·"))
}

///|
test "a failure the viewer may report, its words too long for the line: they are cut short before 上报, which is whole" {
  both_pages(fn() raise {
    let short = report_drawn("这一轮没跑完")
    let long = report_drawn("本轮 agent 未在对话中回复，以下是它最后输出的文字，由 station 代为转发（并非它发出的消息），请留意")
    assert_true(short.0 > 0.0 && short.1 > 0.0, msg="\{Repr(short)}")
    assert_eq(long, short)
  })
}

///|
test "right-clicking links in a message offers per-type menus for service, chat, and external web links" {
  let calls : Array[Made] = []
  let chat_url = "https://app.still.fail/o/ws1/st1/s-c2"
  let svc_url = "https://app.still.fail/o/ws1/st1/s-c1?service=j-web"
  let ext_url = "https://example.com/docs"
  let md : Json = [
    [
      "p",
      [
        "参考 ",
        ["a", ["目标对话"], { "href": Json::string(chat_url), "to": { "chat": true } }],
        "，打开 ",
        ["a", ["集群监控"], { "href": Json::string(svc_url), "to": { "card": "service", "station": "ws1/st1", "job": "j-web" } }],
        "，见 ",
        ["a", ["外部文档"], { "href": Json::string(ext_url) }],
      ],
    ],
  ]
  let words = "参考 [目标对话](\{chat_url})，打开 [集群监控](\{svc_url})，见 [外部文档](\{ext_url})"
  let t = edited_core(
    calls,
    "chat",
    fn(name, v) {
      if name == "chat" {
        let msg : Json = {
          "seq": 1,
          "ts": "t-links",
          "at": 1700000000000.0,
          "outgoing": false,
          "by": { "agent": "a1", "name": "Claude · Opus 5.5" },
          "text": Json::string(words),
          "md": md,
          "attachments": [],
        }
        with_fields(v, [("messages", [msg])])
      } else if name == "job" {
        { "id": "j-web", "session": "s-c1", "name": "集群监控", "port": 8080, "open": true, "word": "在线" }
      } else {
        v
      }
    },
    answer=fn(name) { if name == "link.parse" { fixture_link_parse(chat_url) } else { Json::object({}) } },
    platform=0,
  )
  assert_true(t.find("集群监控") is Some(_))
  assert_true(t.find(":8080") is Some(_))
  // 1. Right-click web service capsule: offers 打开服务, 在浏览器中打开链接, 复制链接 (not 打开对话).
  let (sx, sy, sw, sh) = t.run_rects("集群监控")[0]
  t.right_click(sx + sw / 2.0, sy + sh / 2.0)
  t.run_for(@sf.presented_rest() - t.time())
  assert_true(t.find("打开服务") is Some(_), msg="service menu offers 打开服务")
  assert_true(t.find("在浏览器中打开链接") is Some(_), msg="service menu offers 在浏览器中打开链接")
  assert_true(t.find("复制链接") is Some(_), msg="service menu offers 复制链接")
  assert_true(t.find("打开对话") is None, msg="service menu must not offer 打开对话")
  t.key_told(@ui.key_escape, 0, t.time())
  t.run_for(@sf.presented_rest() - t.time())
  // 2. Right-click chat link: offers 打开对话, 在浏览器中打开链接, 复制链接 (not 打开服务).
  let (cx, cy, cw, ch) = t.run_rects("目标对话")[0]
  t.right_click(cx + cw / 2.0, cy + ch / 2.0)
  t.run_for(@sf.presented_rest() - t.time())
  assert_true(t.find("打开对话") is Some(_), msg="chat menu offers 打开对话")
  assert_true(t.find("在浏览器中打开链接") is Some(_), msg="chat menu offers 在浏览器中打开链接")
  assert_true(t.find("复制链接") is Some(_), msg="chat menu offers 复制链接")
  assert_true(t.find("打开服务") is None, msg="chat menu must not offer 打开服务")
  t.key_told(@ui.key_escape, 0, t.time())
  t.run_for(@sf.presented_rest() - t.time())
  // 3. Right-click external web link: offers 在浏览器中打开链接, 复制链接 only.
  let (ex, ey, ew, eh) = t.run_rects("外部文档")[0]
  t.right_click(ex + ew / 2.0, ey + eh / 2.0)
  t.run_for(@sf.presented_rest() - t.time())
  assert_true(t.find("在浏览器中打开链接") is Some(_), msg="external menu offers 在浏览器中打开链接")
  assert_true(t.find("复制链接") is Some(_), msg="external menu offers 复制链接")
  assert_true(t.find("打开服务") is None && t.find("打开对话") is None, msg="external menu has no in-app open items")
  t.key_told(@ui.key_escape, 0, t.time())
  t.run_for(@sf.presented_rest() - t.time())
  // 4. Hovering the web service capsule shows its title once (never repeating the `:8080` status tag in the title).
  t.move_to(sx + sw / 2.0, sy + sh / 2.0)
  t.run_for(@sfpages.hover_open_ms * 2.0)
  assert_true(t.words().iter().any(fn(w) { w.0 == "集群监控" }), msg="service hover card shows clean title 集群监控")
  assert_false(t.words().iter().any(fn(w) { w.0 == "集群监控:8080" }), msg="service hover card must not repeat :8080 in title")
}

///|
test "service link new-window menu is gated on the job topic's own session and error job topics render muted" {
  let svc_url = "https://app.still.fail/o/ws1/st1/s-other?service=j-remote"
  let md : Json = [
    [
      "p",
      [
        "查看 ",
        ["a", ["远端监控"], { "href": Json::string(svc_url), "to": { "card": "service", "station": "ws1/st1", "job": "j-remote" } }],
      ],
    ],
  ]
  let words = "查看 [远端监控](\{svc_url})"
  // Case A: job topic has an error and no value (offline station / gone job): capsule renders muted (neutral_bg) and
  // desktop right-click menu hides 在新窗口打开 rather than falling back to the current chat's session.
  new_run()
  let base_a = fixture("chat")
  let src_a : Source = {
    ..base_a,
    topic_read: fn(name, params) {
      let t = base_a.topic(name, params).get().snapshot()
      if name == "chat" {
        match t.value {
          Some(v) => {
            let msg : Json = {
              "seq": 1,
              "ts": "t-err",
              "at": 1700000000000.0,
              "outgoing": false,
              "by": { "agent": "a1", "name": "Claude · Opus 5.5" },
              "text": Json::string(words),
              "md": md,
              "attachments": [],
            }
            { ..t, value: Some(with_fields(v, [("messages", [msg])])) }
          }
          None => t
        }
      } else if name == "job" {
        { ..t, value: None, error: Some({ "code": "offline", "message": "offline" }) }
      } else {
        t
      }
    },
  }
  open_fixture_over("chat", src_a)
  let ta = @ui.Tester::new(fn(c) { view(c, src_a) }, tree=app_tree(src_a), w=390.0, h=844.0, platform=0)
  ta.set_window_opens(true)
  ta.set_windows_in_process(true)
  ta.run_for(@ui.move_most_ms)
  let p = @sf.theme().p
  assert_true(ta.drawn_rects().iter().any(fn(r) { r.4 == p.neutral_bg }), msg="errored job capsule renders muted neutral_bg")
  assert_false(ta.drawn_rects().iter().any(fn(r) { r.4 == p.blue_bg }), msg="errored job capsule must not render running blue_bg")
  let (ax, ay, aw, ah) = ta.run_rects("远端监控")[0]
  ta.right_click(ax + aw / 2.0, ay + ah / 2.0)
  ta.run_for(@sf.presented_rest() - ta.time())
  assert_true(ta.find("打开服务") is Some(_), msg="errored job menu still offers 打开服务")
  assert_true(ta.find("在新窗口打开") is None, msg="new-window item hidden when service session is unknown")
  // Case B: job topic resolves with its own session: desktop right-click menu offers 在新窗口打开.
  let calls_b : Array[Made] = []
  let tb = edited_core(
    calls_b,
    "chat",
    fn(name, v) {
      if name == "chat" {
        let msg : Json = {
          "seq": 1,
          "ts": "t-ok",
          "at": 1700000000000.0,
          "outgoing": false,
          "by": { "agent": "a1", "name": "Claude · Opus 5.5" },
          "text": Json::string(words),
          "md": md,
          "attachments": [],
        }
        with_fields(v, [("messages", [msg])])
      } else if name == "job" {
        { "id": "j-remote", "session": "s-other", "name": "远端监控", "port": 9090, "open": true, "word": "在线" }
      } else {
        v
      }
    },
    platform=0,
  )
  tb.set_window_opens(true)
  tb.set_windows_in_process(true)
  let (bx, by, bw, bh) = tb.run_rects("远端监控")[0]
  tb.right_click(bx + bw / 2.0, by + bh / 2.0)
  tb.run_for(@sf.presented_rest() - tb.time())
  assert_true(tb.find("在新窗口打开") is Some(_), msg="new-window item offered once service session is known")
  // Case C: job topic has BOTH a stale cached running value AND an error (station went offline):
  // capsule must render muted (neutral_bg, not blue_bg) and not show the stale :9090 running status.
  new_run()
  let base_c = fixture("chat")
  let src_c : Source = {
    ..base_c,
    topic_read: fn(name, params) {
      let t = base_c.topic(name, params).get().snapshot()
      if name == "chat" {
        match t.value {
          Some(v) => {
            let msg : Json = {
              "seq": 1,
              "ts": "t-stale-err",
              "at": 1700000000000.0,
              "outgoing": false,
              "by": { "agent": "a1", "name": "Claude · Opus 5.5" },
              "text": Json::string(words),
              "md": md,
              "attachments": [],
            }
            { ..t, value: Some(with_fields(v, [("messages", [msg])])) }
          }
          None => t
        }
      } else if name == "job" {
        {
          ..t,
          value: Some({ "id": "j-remote", "session": "s-other", "name": "远端监控", "port": 9090, "open": true, "word": "在线" }),
          error: Some({ "code": "offline", "message": "offline" }),
        }
      } else {
        t
      }
    },
  }
  let inline_c = @sfbase.service_inline_of(src_c, { ..@sf.no_link_to, card: "service", station: "ws1/st1", job: "j-remote" })
  match inline_c {
    Some(s) => assert_eq((s.title, s.status, s.stopped), ("远端监控", "", true))
    None => fail("expected Some(ServiceInline)")
  }
  open_fixture_over("chat", src_c)
  let tc = @ui.Tester::new(fn(c) { view(c, src_c) }, tree=app_tree(src_c), w=390.0, h=844.0, platform=0)
  tc.run_for(@ui.move_most_ms)
  assert_true(tc.drawn_rects().iter().any(fn(r) { r.4 == p.neutral_bg }), msg="stale-cached errored job capsule renders muted neutral_bg")
  assert_false(tc.drawn_rects().iter().any(fn(r) { r.4 == p.blue_bg }), msg="stale-cached errored job capsule must not stay running blue_bg")
  assert_false(tc.words().iter().any(fn(w) { w.0.contains(":9090") }), msg="stale-cached errored job capsule must not show stale :9090")
}

///|
test "touch long-pressing links in a message offers per-type menus for service, chat, and external web links" {
  let calls : Array[Made] = []
  let chat_url = "https://app.still.fail/o/ws1/st1/s-c2"
  let svc_url = "https://app.still.fail/o/ws1/st1/s-c1?service=j-web"
  let ext_url = "https://example.com/docs"
  let md : Json = [
    [
      "p",
      [
        "参考 ",
        ["a", ["目标对话"], { "href": Json::string(chat_url), "to": { "chat": true } }],
        "，打开 ",
        ["a", ["集群监控"], { "href": Json::string(svc_url), "to": { "card": "service", "station": "ws1/st1", "job": "j-web" } }],
        "，见 ",
        ["a", ["外部文档"], { "href": Json::string(ext_url) }],
      ],
    ],
  ]
  let words = "参考 [目标对话](\{chat_url})，打开 [集群监控](\{svc_url})，见 [外部文档](\{ext_url})"
  let t = edited_core(
    calls,
    "chat",
    fn(name, v) {
      if name == "chat" {
        let msg : Json = {
          "seq": 1,
          "ts": "t-touch",
          "at": 1700000000000.0,
          "outgoing": false,
          "by": { "agent": "a1", "name": "Claude · Opus 5.5" },
          "text": Json::string(words),
          "md": md,
          "attachments": [],
        }
        with_fields(v, [("messages", [msg])])
      } else if name == "job" {
        { "id": "j-web", "session": "s-c1", "name": "集群监控", "port": 8080, "open": true, "word": "在线" }
      } else {
        v
      }
    },
    answer=fn(name) { if name == "link.parse" { fixture_link_parse(chat_url) } else { Json::object({}) } },
    platform=2,
  )
  let hold_at = fn(label : String) {
    let (x, y, w, h) = t.run_rects(label)[0]
    let cx = x + w / 2.0
    let cy = y + h / 2.0
    t.touch(0, cx, cy)
    t.run_for(long_press_ms + 50.0)
    t.touch(2, cx, cy)
    t.run_for(@sf.presented_rest() - t.time())
  }
  hold_at("集群监控")
  assert_true(t.find("打开服务") is Some(_), msg="touch hold service offers 打开服务")
  assert_true(t.find("打开对话") is None, msg="touch hold service hides 打开对话")
  t.key_told(@ui.key_escape, 0, t.time())
  t.run_for(@sf.presented_rest() - t.time())
  hold_at("目标对话")
  assert_true(t.find("打开对话") is Some(_), msg="touch hold chat offers 打开对话")
  assert_true(t.find("打开服务") is None, msg="touch hold chat hides 打开服务")
  t.key_told(@ui.key_escape, 0, t.time())
  t.run_for(@sf.presented_rest() - t.time())
  hold_at("外部文档")
  assert_true(t.find(@sf.t("common.link.open")) is Some(_), msg="touch hold external offers common.link.open")
  assert_true(t.find(@sf.t("common.link.copy")) is Some(_), msg="touch hold external offers common.link.copy")
  assert_true(t.find("打开服务") is None && t.find("打开对话") is None, msg="touch hold external has no in-app items")
}

///|
test "a web service capsule wider than a phone's line: its title cut with an ellipsis, its status and port kept, within the line" {
  let calls : Array[Made] = []
  let svc_url = "https://app.still.fail/o/ws1/st1/s-c1?service=j-web"
  let name = "订单结算与对账服务生产环境华东二区灰度发布监控面板"
  let md : Json = [
    [
      "p",
      [
        "服务名很长时：",
        ["a", [name], { "href": Json::string(svc_url), "to": { "card": "service", "station": "ws1/st1", "job": "j-web" } }],
        " 已经起来了。",
      ],
    ],
  ]
  let t = edited_core(
    calls,
    "chat",
    fn(topic, v) {
      if topic == "chat" {
        let msg : Json = {
          "seq": 1,
          "ts": "t-long",
          "at": 1700000000000.0,
          "outgoing": false,
          "by": { "agent": "a1", "name": "Claude · Opus 5.5" },
          "text": Json::string("服务名很长时：[\{name}](\{svc_url}) 已经起来了。"),
          "md": md,
          "attachments": [],
        }
        with_fields(v, [("messages", [msg])])
      } else if topic == "job" {
        { "id": "j-web", "session": "s-c1", "name": "x", "port": 8443, "open": true, "word": "在线" }
      } else {
        v
      }
    },
    platform=0,
  )
  assert_true(t.find(":8443") is Some(_), msg="the port kept")
  let (rl, _, _) = t.rich_of("服务名很长时").unwrap()
  // (the capsule's runs: its globe, its title, the divider, the dot and the status, after the words before it)
  let k_title = {
    let mut k = -1
    for j in 0..<rl.run_c0.length() {
      if rl.run_c1[j] - rl.run_c0[j] == name.length() {
        k = j
      }
    }
    k
  }
  assert_true(k_title > 0, msg="the title's run")
  let mut cut = 0
  for c in rl.run_c0[k_title]..<rl.run_c1[k_title] {
    if rl.keys[c] < 0 {
      cut += 1
    }
  }
  assert_true(cut > 0, msg="its title cut")
  let c0 = rl.run_c0[k_title - 1]
  let c1 = rl.run_c1[k_title + 3]
  assert_eq(rl.line_of[c0], rl.line_of[c1 - 1], msg="the capsule on one line")
  for c in rl.run_c0[k_title + 3]..<c1 {
    assert_true(rl.keys[c] >= 0 && rl.adv[c] > 0.0, msg="status cluster \{c} drawn")
  }
  // (the capsule no wider than the phone's line it is on: its words' column, inside the 390 window)
  let mut w = 0.0
  for c in c0..<c1 {
    w = w + rl.adv[c]
  }
  assert_true(w <= rl.w + 0.01 && rl.w < 390.0, msg="capsule \{w} in a line of \{rl.w}")
}
