// An agent's request about a vault item on its card. The vault's page itself:
// src/sfpages vault_wbtest.mbt.

///|
/// A source over the settings' fixture whose vault in ws1 holds `requests` (and holds keys here: `available`); the
/// calls made, by name and params.
/// `save`: they are requests to keep a secret, on a device whose vault is turned on or not (`set_up`).
fn vault_src(
  requests : Array[String],
  available : Bool,
  calls : Array[String],
  lasts? : String = "",
  save? : Bool = false,
  set_up? : Bool = true,
) -> Source {
  let base = fixture("settings")
  {
    ..base,
    topic_read: fn(name, params) {
      if name == "vaults" {
        {
          value: Some(
            Json::object({
              "available": Json::boolean(available),
              "locked": Json::boolean(true),
              "setUp": Json::boolean(set_up),
              "requests": Json::array(
                requests.map(fn(r) {
                  let o : Map[String, Json] = { "id": Json::string(r) }
                  if lasts != "" {
                    o["lasts"] = Json::string(lasts)
                  }
                  if save {
                    o["save"] = Json::object({ "kind": Json::string("login"), "username": Json::string("demo-user") })
                  }
                  Json::object(o)
                }),
              ),
            }),
          ),
          error: None,
          version: 1,
        }
      } else {
        base.topic(name, params).get().snapshot()
      }
    },
    call: fn(name, params, done) {
      calls.push(name + " " + params.stringify())
      done(Ok(Json::null()))
    },
  }
}

///|
/// A post of an agent asking to use GitHub token in its chat at ws1/st1, its card in place of its words (sfpages'
/// message row; `save`: to keep a password for demo-user; `typed`: to keep one of that kind the person types in, OpenCode Go;
/// `status`: how it ended), answered here as the core says with it (`answer`, `lasts`: its vaultAsk's).
fn ask_card(
  src : Source,
  save? : Bool = false,
  typed? : String = "",
  status? : String = "",
  mode? : String = "proxy",
  assignee? : String = "",
  answer? : String = "approve",
  lasts? : String = "",
  timeout_kind? : String = "",
  timeout_seconds? : Int = 0,
  w? : Double = 390.0,
  h? : Double = 844.0,
  platform? : Int = 2,
  pointing? : @ui.Pointing,
) -> @ui.Tester {
  let viewer = Json::object({ "me": Json::object({ "email": Json::string("me@x.com") }) })
  let ask : Map[String, Json] = {
    "name": Json::string(if typed != "" { "OpenCode Go" } else if save { "测试服务登录" } else { "GitHub token" }),
    "mode": Json::string(mode),
    "answer": Json::string(answer),
  }
  if timeout_kind != "" {
    ask["timeoutKind"] = Json::string(timeout_kind)
    ask["timeoutSeconds"] = Json::number(timeout_seconds.to_double())
  }
  if typed != "" {
    ask["save"] = Json::object({ "kind": Json::string(typed), "typed": Json::boolean(true) })
  } else if save {
    ask["save"] = Json::object({ "kind": Json::string("login"), "username": Json::string("demo-user") })
  } else {
    ask["command"] = Json::string("gh run rerun 1846 --failed")
  }
  if lasts != "" {
    ask["lasts"] = Json::string(lasts)
  }
  if status != "" {
    ask["status"] = Json::string(status)
    if status == "granted" {
      ask["scope"] = Json::string("chat")
    }
  }
  let card : Map[String, Json] = { "type": Json::string("options"), "vault": Json::string("r1"), "vaultAsk": Json::object(ask) }
  if assignee != "" {
    card["assignee"] = Json::string(assignee)
    card["assigneeText"] = Json::string("待 林晓 决策")
  }
  let m = message_of({
    "seq": 3,
    "ts": "3",
    "authorKind": "agent",
    "author": "Claude",
    "text": "要用 GitHub token",
    "card": Json::object(card),
  })
  let ws : Workspace = { id: "ws1", name: "", emoji: "", icon: "", email: "" }
  @ui.Tester::new(
    fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
    tree=fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      let tips = @sf.TipLayer::new(fn() { Some(root) })
      let here : @sfpages.MessageNodeHere = {
        station: "ws1/st1",
        session: "s-c1",
        view: fn() { chat_view_made(viewer) },
        width: fn() { w },
        tips,
        stint: fn() { 0 },
        jump: None,
        picture: None,
      }
      @sfpages.message_row_node(root, src, here, fn() { m }, core=Some(settings_core(src, ws)))
      @sf.presented_nodes(root)
    },
    w~,
    h~,
    platform~,
    pointing?,
  )
}

///|
test "an idle timeout requested for a daily task is shown and approved as requested" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls)
  let t = ask_card(src, timeout_kind="idle", timeout_seconds=129600)
  t.draw()
  assert_true(t.find("闲置 36 小时后失效") is Some(_))
  t.tap_text("允许")
  t.draw()
  assert_eq(calls, ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"chat\",\"timeout\":{\"kind\":\"idle\",\"seconds\":129600}}"])
}

///|
test "the timeout button opens a panel for its mode and duration" {
  new_run()
  let calls = []
  let t = vt_open(calls, platform=2, wide=false)
  assert_true(t.find("授权时限") is Some(_))
  assert_true(t.find("固定时间后到期") is Some(_))
  t.tap_text("固定时间后到期")
  t.tap_text("完成")
  t.run_for(@ui.move_most_ms)
  vt_allow(t)
  t.draw()
  assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"chat\",\"timeout\":{\"kind\":\"fixed\",\"seconds\":129600}}"])
}

///|
test "one use selected in the duration picker is approved once" {
  new_run()
  let calls = []
  let t = vt_open(calls, platform=2, wide=false)
  let (x, y, w, h) = t.query(Button, label="时长: 36 小时").unwrap().rect
  t.tap(x + w / 2.0, y + h / 2.0)
  t.frame()
  vt_rest(t)
  t.tap_text("仅这一次")
  t.frame()
  vt_rest(t)
  assert_true(t.find("失效方式") is None)
  t.tap_text("完成")
  t.run_for(@ui.move_most_ms)
  vt_allow(t)
  t.draw()
  assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"once\"}"])
}

///|
test "a request's card is whole with its post: its answer the core's with it, nothing asked of the vault's topic" {
  new_run()
  let asked : Array[String] = []
  let base = vault_src([], true, [])
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      asked.push(name)
      base.topic(name, params).get().snapshot()
    },
  }
  let t = ask_card(src)
  t.draw()
  for w in ["使用 GitHub token", "允许", "拒绝", "本对话内"] {
    assert_true(t.find(w) is Some(_), msg=w)
  }
  assert_true(!asked.contains("vaults"), msg="the vaults topic asked: \{Repr(asked)}")
}

///|
test "a request to use a secret: its title and command, 允许 for the chat (the longest the item is given), 拒绝" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls)
  let t = ask_card(src)
  t.draw()
  for w in ["使用 GitHub token", "gh run rerun 1846 --failed", "允许", "拒绝", "本对话内"] {
    assert_true(t.find(w) is Some(_), msg=w)
  }
  // nothing out of the ordinary: no risk said
  assert_true(t.find("可读取明文") is None)
  t.tap_text("允许")
  t.draw()
  assert_eq(calls, ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"chat\"}"])
}

///|
test "a request to use a secret for an item given an hour at most: 允许 for the hour; a shorter one picked from the menu" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls)
  let t = ask_card(src, lasts="hour")
  t.draw()
  assert_true(t.find("本对话内") is None)
  t.tap_text("1 小时内")
  t.draw()
  t.tap_text("仅这一次")
  t.draw()
  t.tap_text("允许")
  t.draw()
  assert_eq(calls, ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"once\"}"])
}

///|
test "a command that reads the secret itself: said, in the one colour the card has" {
  new_run()
  let t = ask_card(vault_src(["r1"], true, []), mode="env")
  t.draw()
  assert_true(t.find("可读取明文") is Some(_))
}

///|
test "a request to keep a secret: 存入 or 不存, kept as once; its kind and account in the title" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls, save=true)
  let t = ask_card(src, save=true)
  t.draw()
  for w in ["存入密码 测试服务登录", "demo-user", "存入", "不存"] {
    assert_true(t.find(w) is Some(_), msg=w)
  }
  assert_true(t.find("本对话内") is None)
  // (the button: the last words with 存入 in them, the title says it too)
  let (x, y) = t.find_last("存入").unwrap()
  t.tap(x, y)
  t.draw()
  assert_eq(calls, ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"once\"}"])
}

///|
test "a secret the person types in: its field over 存入, which waits for something in it; what was typed goes with the approval, never shown" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls, save=true)
  let t = ask_card(src, typed="token")
  t.draw()
  for w in ["存入Token OpenCode Go", "粘贴 Token", "不存"] {
    assert_true(t.find(w) is Some(_), msg=w)
  }
  // (the button: the last words with 存入 in them, the title says it too)
  let (x, y) = t.find_last("存入").unwrap()
  t.tap(x, y)
  t.draw()
  assert_eq(calls, [], msg="nothing in it, nothing approved")
  t.tap_text("粘贴 Token")
  t.type_text("sk-go-1")
  t.frame()
  assert_true(t.find("sk-go-1") is None, msg="drawn as dots")
  t.tap(x, y)
  t.draw()
  assert_eq(calls, ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"once\",\"typed\":{\"secret\":\"sk-go-1\"}}"])
  // its field answered: the keyboard goes with it (the card says how it went, the field no longer there)
  assert_true(t.focused() is None)
}

///|
test "a file the person picks: 选择文件 over 存入, which waits for one; picked, its name and size, its bytes going with the approval; one too big said so, none taken" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls, save=true)
  let t = ask_card(src, typed="file")
  t.draw()
  assert_true(t.find("存入文件 OpenCode Go") is Some(_))
  let (x, y) = t.find_last("存入").unwrap()
  t.tap(x, y)
  t.draw()
  assert_eq(calls, [], msg="nothing picked, nothing approved")
  t.picks([("big.bin", Bytes::make(64 * 1024 + 1, b'\x00'))])
  t.tap_text("选择文件")
  t.draw()
  t.draw()
  assert_true(t.find("big.bin") is None, msg="too big: not taken")
  t.picks([("sa.json", b"{}\n")])
  t.tap_text("选择文件")
  t.draw()
  t.draw()
  t.run_for(@motion.presence_in_ms)
  assert_true(t.find("sa.json · 3 B") is Some(_))
  t.tap(x, y)
  t.draw()
  assert_eq(calls, ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"once\",\"typed\":{\"secret\":\"e30K\",\"filename\":\"sa.json\"}}"])
}

///|
test "a login the person types in, the agent naming no account: 用户名 over its password; Enter in the password approves" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls, save=true)
  let t = ask_card(src, typed="login")
  t.draw()
  t.tap_text("用户名")
  t.type_text("admin")
  // (the password's field: the last words with 密码 in them, the title says it too)
  let (x, y) = t.find_last("密码").unwrap()
  t.tap(x, y)
  t.type_text("pw 1")
  t.enter()
  t.draw()
  assert_eq(calls, ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"once\",\"typed\":{\"secret\":\"pw 1\",\"username\":\"admin\"}}"])
  assert_true(t.focused() is None)
}

///|
test "a request to keep a secret while the vault is not on here: 开启密钥库 to its page, nothing approved" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls, save=true, set_up=false)
  let t = ask_card(src, save=true, answer="setUp")
  t.draw()
  t.tap_text("开启密钥库")
  t.draw()
  assert_eq(calls, [])
  assert_true(app.nav.top() == Setting(@settings.Route::Vault))
}

///|
test "a request another's to decide, or on a web page: no buttons, a line saying so" {
  new_run()
  let calls = []
  let t = ask_card(vault_src(["r1"], true, calls), assignee="lin@x.com")
  t.draw()
  assert_true(t.find("待 林晓 决策") is Some(_))
  assert_true(t.find("允许") is None)
  new_run()
  let t = ask_card(vault_src(["r1"], false, calls), answer="elsewhere")
  t.draw()
  assert_true(t.find("请在客户端批准") is Some(_))
  assert_eq(calls.length(), 0)
}

///|
test "how a request ended, the phone's as the vault's: its dot beside its words, in the middle of their line" {
  let lines : Array[(String, (@view.View) -> Unit)] = [
    ("已允许调试手机 · 本对话内", fn(v) { @settings.phone_outcome_node(v, fn() { "granted" }, fn() { "chat" }, fn() { "" }, fn() { "" }, fn() { true }) }),
    ("已拒绝调试手机", fn(v) { @settings.phone_outcome_node(v, fn() { "denied" }, fn() { "" }, fn() { "" }, fn() { "" }, fn() { true }) }),
  ]
  for line in lines {
    new_run()
    let (words, outcome) = line
    let t = @ui.Tester::new(
      fn(c) { @sf.begin(c) |> ignore },
      tree=fn(root) {
        @ui.set_tree_theme(@sf.ui_theme_now)
        root.box(fn(b) {
          @sf.style_node(b, fn() { @sfbase.viz_mermaid_box })
          outcome(b)
        })
        |> ignore
      },
      w=390.0,
      h=844.0,
      platform=2,
    )
    t.draw()
    let said = t.words().filter(fn(w) { w.0.contains(words) })
    let dots = t.drawn_rects().filter(fn(r) { r.4 != 0L && (r.2 - r.3).abs() < 0.5 && r.2 > 0.0 && r.2 < 10.0 })
    assert_eq(said.length(), 1, msg=words)
    assert_eq(dots.length(), 1, msg=words)
    let (w, d) = (said[0], dots[0])
    assert_true(d.0 + d.2 <= w.1, msg="\{words}: the dot before the words")
    assert_true((d.1 + d.3 / 2.0 - (w.2 + w.4 / 2.0)).abs() < 1.5, msg="\{words}: the dot in the middle of their line")
  }
}

///|
test "the vault's page's request where it is not this device's to answer, or decided: a line saying so" {
  new_run()
  let calls = []
  let t = vault_ask(vault_src(["r1"], false, calls))
  assert_true(t.find("请在客户端批准") is Some(_))
  new_run()
  let t = vault_ask(vault_src([], true, calls))
  assert_true(t.find("此申请已处理") is Some(_))
  assert_eq(calls.length(), 0)
}

///|
/// The vault page's card of request r1 in ws1, from the vaults topic (vault_request_node, the vault page's), alone in a
/// phone's window, drawn.
fn vault_ask(src : Source) -> @ui.Tester {
  let w : Workspace = { id: "ws1", name: "", emoji: "", icon: "", email: "" }
  let asked : @settings.Asked = { name: "GitHub token", reason: "", timeout_kind: "", timeout_seconds: 0, approved_timeout_kind: "", approved_timeout_seconds: 0, mode: "proxy", command: "", how_text: "", save_kind: "", save_vault_name: "", save_shared: false, save_targets: [], username: "", filename: "", typed: false, oauth: "", station: "", describe: false, new_name: "", new_about: "", was_about: "", remove: false, browse: false, browse_hint: "", browse_workspaces: 0, browse_items: 0, cross_workspace: "", cross_workspace_name: "", cross_vault_name: "", once_kind: "", once_fetch_command: "", once_fetch_env_names: [], once_fetch_error: "", once_env: "", once_hosts: [], once_host: "", once_icon: "", once_source: "", once_item: "" }
  let t = @ui.Tester::new(fn(_c) {  }, w=390.0, h=844.0, platform=2)
  let core = settings_core(src, w)
  @ui.set_view_app(fn(root) {
    root.box(fn(b) { @settings.vault_request_node(b, core, fn() { "ws1" }, fn() { "r1" }, fn() { asked }) }) |> ignore
  })
  t.draw()
  t
}

///|
test "how a request ended: one line, its item named" {
  new_run()
  let src = vault_src([], true, [])
  for case in [(false, "granted", "已允许使用 GitHub token · 本对话内"), (true, "granted", "已存入密码 测试服务登录"), (false, "denied", "已拒绝使用 GitHub token"), (true, "denied", "未存入 测试服务登录")] {
    let (save, status, words) = case
    let t = ask_card(src, save~, status~)
    t.draw()
    assert_true(t.find(words) is Some(_), msg=words)
  }
}

///|
/// The three screens 授权时限 opens on: a phone's window with touch (a sheet from its foot), with keyboard and mouse,
/// and a wide window with keyboard and mouse (a dialog in its middle).
// kept across runs: a value (no field of it changes)
let vt_screens : Array[(Int, Bool)] = [(2, false), (0, false), (0, true)]

///|
/// The fixture's chat whose last post asks to use Axiom 查询 token, its card asking an idle timeout of 36 hours
/// (chat-vault-timeout), in the app on a phone's window (390 by 844) started as `platform`, `wide` 1200 by 800; 授权时限
/// opened from its card's chooser and at rest. The calls made go in `calls` (name and params).
fn vt_open(calls : Array[String], platform~ : Int, wide~ : Bool) -> @ui.Tester {
  new_run()
  @sf.presenters_reset()
  let base = fixture("chat-vault-timeout")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push(name + " " + params.stringify())
      (base.call)(name, params, done)
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform~)
  if wide {
    t.resize(1200.0, 800.0)
  }
  t.run_for(@ui.move_most_ms)
  t.tap_text("闲置 36 小时后失效")
  t.frame()
  vt_rest(t)
  t
}

///|
/// The presenters' sheet at rest (where one is), then the longest motion's while (a dialog's way in).
fn vt_rest(t : @ui.Tester) -> Unit {
  t.draw()
  let e = @sf.presented_rest()
  if e > t.time() && e < 1.0e300 {
    t.run_for(e - t.time())
  }
  t.run_for(@ui.move_most_ms)
}

///|
/// Whether `words` are drawn (seen at all), the last of them where they are.
fn vt_seen(t : @ui.Tester, words : String) -> (Double, Double, Double, Double)? {
  t.words().filter(fn(w) { w.0 == words && w.5 > 0.0 }).last().map(fn(w) { (w.1, w.2, w.3, w.4) })
}

///|
/// The last of `words` drawn pressed (its middle), the presenters' sheet or menu then let come to rest.
fn vt_press(t : @ui.Tester, words : String) -> Unit raise {
  match vt_seen(t, words) {
    Some(r) => t.tap(r.0 + r.2 / 2.0, r.1 + r.3 / 2.0)
    None => fail("no \{words} drawn: \{Repr(t.words().filter(fn(w) { w.5 > 0.0 }).map(fn(w) { w.0 }))}")
  }
  t.frame()
  vt_rest(t)
}

///|
/// What 授权时限 holds, by the words each of its parts is read out by or drawn with.
// kept across runs: a value (no field of it changes)
let vt_parts : Array[String] = ["时长: 36 小时", "时长: 自定义", "时长: 仅这一次", "闲置后到期", "固定时间后到期", "完成", "小时", "分钟"]

///|
/// Its button 完成 as a screen reader reads it.
fn vt_done(t : @ui.Tester) -> @ui.SemNode? {
  t.semantics().iter().find_first(fn(s) { s.role == @ui.Role::Button && s.label == "完成" && !s.hidden })
}

///|
/// Its field (自定义's), as a screen reader reads it.
fn vt_field(t : @ui.Tester) -> @ui.SemNode? {
  t.semantics().iter().find_first(fn(s) { s.role == @ui.Role::TextField && !s.hidden })
}

///|
/// 允许 on the card pressed once 授权时限 is gone (its way out over).
fn vt_allow_after(t : @ui.Tester) -> Unit {
  t.run_for(@ui.move_most_ms)
  vt_allow(t)
}

///|
/// 允许 on the card pressed: the last drawn (the chat's last post's).
fn vt_allow(t : @ui.Tester) -> Unit {
  match t.find_last("允许") {
    Some((x, y)) => t.tap(x, y)
    None => @halt.saying("no 允许")
  }
  t.draw()
}

///|
/// The vault's calls among `calls` (vault.approve, vault.deny, …), each as it was made, in order.
fn vt_vault_calls(calls : Array[String]) -> Array[String] {
  calls.filter(fn(c) { c.has_prefix("vault.") })
}

///|
/// 授权时限 open, `press` closing it: on each frame as it goes, as high as it was (to 0.01, at the width it had: one in
/// the window's middle goes by its scale), each of `seen` drawn while it is, none of `unseen` (what it shows as it is
/// closed is what it shows on its way out, no more and no less).
fn vt_leaving(t : @ui.Tester, at : String, press : () -> Unit raise, seen~ : Array[String], unseen~ : Array[String]) -> Unit raise {
  let size = fn() {
    t.semantics().iter().find_first(fn(s) { s.role == @ui.Role::Dialog }).map(fn(s) { (s.rect.2, s.rect.3) })
  }
  guard size() is Some((was_w, was)) else { fail("\{at}: no panel") }
  let height = fn() { size().map(fn(s) { s.1 * was_w / s.0 }) }
  let drawn = fn(w : String) { t.words().iter().any(fn(x) { x.0 == w && x.5 > 0.0 }) }
  press()
  let mut n = 0
  while @sf.presenter_visible() && n < 120 {
    match height() {
      Some(h) => assert_true((h - was).abs() <= 0.01, msg="\{at}: frame \{n} on its way out: \{h} high, \{was} before")
      None => ()
    }
    // (while its title is drawn at all: what it held drawn with it)
    for w in seen {
      assert_true(drawn(w) || !drawn("授权时限"), msg="\{at}: frame \{n} on its way out: \{w} not drawn")
    }
    for w in unseen {
      assert_false(drawn(w), msg="\{at}: frame \{n} on its way out: \{w} drawn")
    }
    t.frame()
    n += 1
  }
  assert_false(@sf.presenter_visible(), msg="\{at}: gone")
}

///|
test "授权时限 on every screen: opened from the card's length, nothing in it has the focus and no input method comes up; 时长 over 失效方式 and its two ways, 完成 at its foot; 完成 keeps idle for 36 hours" {
  for s in vt_screens {
    let (platform, wide) = s
    let at = "platform \{platform} wide \{wide}"
    let calls = []
    let t = vt_open(calls, platform~, wide~)
    assert_false(t.focused() is Some(f) && vt_parts.contains(f.label), msg="\{at}: \{Repr(t.focused())}")
    assert_false(t.ime().0, msg="\{at}: the input method up")
    let y = fn(w : String) { vt_seen(t, w).map(fn(r) { r.1 }).unwrap_or(-1.0) }
    let order = ["授权时限", "时长", "36 小时", "失效方式", "闲置后到期", "固定时间后到期", "完成"].map(y)
    for i in 1..<order.length() {
      assert_true(order[i - 1] >= 0.0 && order[i] > order[i - 1], msg="\{at}: \{Repr(order)}")
    }
    assert_true(vt_done(t) is Some(d) && !d.disabled, msg="\{at}: 完成")
    vt_press(t, "完成")
    assert_false(@sf.presenter_visible(), msg="\{at}: closed")
    vt_allow_after(t)
    assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"chat\",\"timeout\":{\"kind\":\"idle\",\"seconds\":129600}}"], msg=at)
  }
}

///|
test "授权时限 on every screen, 自定义: its field holding the hours, 小时 at its head's end on its label's line; 分钟 chosen there turns them to minutes; kept as long" {
  for s in vt_screens {
    let (platform, wide) = s
    let at = "platform \{platform} wide \{wide}"
    let calls = []
    let t = vt_open(calls, platform~, wide~)
    vt_press(t, "36 小时")
    vt_press(t, "自定义")
    guard vt_seen(t, "小时") is Some(u) else { fail("\{at}: no 小时") }
    let label = t.words().filter(fn(w) { w.0 == "自定义" && w.5 > 0.0 }).map(fn(w) { (w.1, w.2, w.3, w.4) })
    // (the field's label: the last drawn of 自定义, the select's own words over it)
    guard label.last() is Some(l) else { fail("\{at}: no 自定义") }
    // (on its line, at its end: past its label, its end where the field's is, 8 in from it at most)
    guard vt_field(t) is Some(fd) else { fail("\{at}: no field") }
    assert_true(u.1 < l.1 + l.3 && u.1 + u.3 > l.1 && u.0 > l.0 + l.2, msg="\{at}: \{Repr(l)} \{Repr(u)}")
    assert_true(u.0 + u.2 > fd.rect.0 + fd.rect.2 - 40.0, msg="\{at}: \{Repr(u)} not at the end of \{Repr(fd.rect)}")
    guard vt_field(t) is Some(f) else { fail("\{at}: no field") }
    assert_true(f.rect.1 > u.1 + u.3, msg="\{at}: the field under its head")
    assert_true(vt_seen(t, "失效方式") is Some(_), msg="\{at}: 失效方式")
    vt_press(t, "小时")
    vt_press(t, "分钟")
    assert_true(vt_seen(t, "分钟") is Some(_) && vt_seen(t, "小时") is None, msg="\{at}: \{Repr(vt_seen(t, "分钟"))} \{Repr(vt_seen(t, "小时"))}")
    vt_press(t, "完成")
    assert_false(@sf.presenter_visible(), msg="\{at}: closed")
    vt_allow_after(t)
    assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"chat\",\"timeout\":{\"kind\":\"idle\",\"seconds\":129600}}"], msg=at)
  }
}

///|
test "授权时限 on every screen, 自定义: nothing typed, or longer than 30 days: 完成 not pressed; 2 hours typed, kept so" {
  for s in vt_screens {
    let (platform, wide) = s
    let at = "platform \{platform} wide \{wide}"
    let calls = []
    let t = vt_open(calls, platform~, wide~)
    vt_press(t, "36 小时")
    vt_press(t, "自定义")
    guard vt_field(t) is Some(f) else { fail("\{at}: no field") }
    t.tap(f.rect.0 + f.rect.2 - 8.0, f.rect.1 + f.rect.3 / 2.0)
    t.run_for(@ui.move_most_ms)
    t.key(@ui.key_code_backspace)
    t.key(@ui.key_code_backspace)
    t.run_for(@ui.move_most_ms)
    assert_true(vt_done(t) is Some(d) && d.disabled, msg="\{at}: nothing typed: \{Repr(vt_done(t))}")
    t.type_text("9999")
    t.run_for(@ui.move_most_ms)
    assert_true(vt_done(t) is Some(d) && d.disabled, msg="\{at}: 9999 hours: \{Repr(vt_done(t))}")
    for _ in 0..<4 {
      t.key(@ui.key_code_backspace)
    }
    t.type_text("2")
    t.run_for(@ui.move_most_ms)
    assert_true(vt_done(t) is Some(d) && !d.disabled, msg="\{at}: 2 hours: \{Repr(vt_done(t))}")
    vt_press(t, "完成")
    vt_allow_after(t)
    assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"chat\",\"timeout\":{\"kind\":\"idle\",\"seconds\":7200}}"], msg=at)
  }
}

///|
test "授权时限 on every screen, closed by 完成: on its way out as high as it was, what it showed shown all the way, nothing coming or going" {
  for s in vt_screens {
    let (platform, wide) = s
    let at = "platform \{platform} wide \{wide}"
    // fixed chosen
    let calls = []
    let t = vt_open(calls, platform~, wide~)
    vt_press(t, "固定时间后到期")
    vt_leaving(t, at + " fixed", fn() { t.tap_text("完成") }, seen=["时长", "失效方式", "闲置后到期", "固定时间后到期"], unseen=["自定义"])
    vt_allow_after(t)
    assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"chat\",\"timeout\":{\"kind\":\"fixed\",\"seconds\":129600}}"], msg=at)
    // 自定义, in minutes
    let t = vt_open([], platform~, wide~)
    vt_press(t, "36 小时")
    vt_press(t, "自定义")
    vt_press(t, "小时")
    vt_press(t, "分钟")
    vt_leaving(t, at + " custom", fn() { t.tap_text("完成") }, seen=["自定义", "分钟", "失效方式"], unseen=["小时"])
    // once: no 失效方式 coming back
    let t = vt_open([], platform~, wide~)
    vt_press(t, "36 小时")
    vt_press(t, "仅这一次")
    vt_leaving(t, at + " once", fn() { t.tap_text("完成") }, seen=["时长"], unseen=["失效方式"])
  }
}

///|
/// A request to rename an item and say what it is (chat-vault-describe), as its card in its chat on a phone's window:
/// what changes a part each (名称: as it is crossed out, then as it would be; 说明: as it would be, in words as plain as
/// the title's), the agent's reason under the title, 确认修改 / 保持不变 at its foot, nothing of how a use is given; 确认修改 writes
/// it (`vault.approve` once).
test "a request to rename an item: what changes a part each, 确认修改 writes it" {
  new_run()
  @sf.presenters_reset()
  let calls : Array[String] = []
  let base = fixture("chat-vault-describe")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push(name + " " + params.stringify())
      (base.call)(name, params, done)
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  t.run_for(@ui.move_most_ms)
  for w in ["修改密钥的名称与说明", "名称", "说明", "确认修改", "保持不变"] {
    assert_true(vt_seen(t, w) is Some(_), msg="\{w}: \{Repr(t.words().filter(fn(x) { x.5 > 0.0 }).map(fn(x) { x.0 }))}")
  }
  // (what it would be told apart from what it was: under 名字, over 说明)
  guard vt_seen(t, "名称") is Some(n) && vt_seen(t, "说明") is Some(a) else { fail("parts") }
  assert_true(n.1 < a.1, msg="名称 over 说明")
  assert_true(vt_seen(t, "名称改为：UniFi 管理后台登录状态（经 Studio 转发至 127.0.0.1:8443）") is None, msg="how it is given said in its place")
  // (nothing the screen's rules find in the card: its words', its parts')
  let card_faults = t.audit().filter(fn(f) { f.contains("名称") || f.contains("说明") || f.contains("UniFi") || f.contains("修改") })
  assert_eq(card_faults, [])
  vt_press(t, "确认修改")
  assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"once\"}"])
}

///|
/// A request to delete an item (chat-vault-remove), as its card in its chat on a phone's window: 删除密钥 and its name in
/// the title, the agent's reason under it, 删除 / 保留 at its foot, nothing of how a use is given; 删除 deletes it
/// (`vault.approve` once).
test "a request to delete an item: 删除密钥 and its name, 删除 deletes it" {
  new_run()
  @sf.presenters_reset()
  let calls : Array[String] = []
  let base = fixture("chat-vault-remove")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push(name + " " + params.stringify())
      (base.call)(name, params, done)
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  t.run_for(@ui.move_most_ms)
  for w in ["删除密钥 办公室 Mac 主机管理员登录", "删除", "保留"] {
    assert_true(vt_seen(t, w) is Some(_), msg="\{w}: \{Repr(t.words().filter(fn(x) { x.5 > 0.0 }).map(fn(x) { x.0 }))}")
  }
  assert_true(vt_seen(t, "允许") is None, msg="a use's answer in its place")
  let card_faults = t.audit().filter(fn(f) { f.contains("删除") || f.contains("保留") || f.contains("办公室") })
  assert_eq(card_faults, [])
  vt_press(t, "删除")
  assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-demo\",\"scope\":\"once\"}"])
}

///|
test "a save request card defaults to personal vault and only shows shared notice after manually picking workspace vault" {
  let multi_vault_src = fn(calls : Array[String]) -> Source {
    let base = vault_src(["r1"], true, calls, save=true)
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "vaults" {
          {
            value: Some(
              Json::object({
                "available": Json::boolean(true),
                "locked": Json::boolean(true),
                "setUp": Json::boolean(true),
                "vaults": Json::array([
                  Json::object({ "id": Json::string("v1"), "name": Json::string("个人密钥库"), "keyed": Json::boolean(true), "mine": Json::boolean(true) }),
                  Json::object({ "id": Json::string("v-ws"), "name": Json::string("Workspace 密钥库"), "scope": Json::string("workspace"), "keyed": Json::boolean(true), "manages": Json::boolean(true) }),
                ]),
                "requests": Json::array([
                  Json::object({
                    "id": Json::string("r1"),
                    "save": Json::object({ "kind": Json::string("token") }),
                  }),
                ]),
              }),
            ),
            error: None,
            version: 1,
          }
        } else {
          (base.topic_read)(name, params)
        }
      },
    }
  }
  let w : Workspace = { id: "ws1", name: "", emoji: "", icon: "", email: "" }
  // Even if an older station sent save_shared=true, default stays personal vault with no shared warning.
  let asked : @settings.Asked = { name: "Sentry DSN", reason: "存入错误上报配置", timeout_kind: "", timeout_seconds: 0, approved_timeout_kind: "", approved_timeout_seconds: 0, mode: "env", command: "", how_text: "环境变量 · SENTRY_DSN", save_kind: "token", save_vault_name: "Workspace 密钥库", save_shared: true, save_targets: [], username: "", filename: "", typed: false, oauth: "", station: "", describe: false, new_name: "", new_about: "", was_about: "", remove: false, browse: false, browse_hint: "", browse_workspaces: 0, browse_items: 0, cross_workspace: "", cross_workspace_name: "", cross_vault_name: "", once_kind: "", once_fetch_command: "", once_fetch_env_names: [], once_fetch_error: "", once_env: "", once_hosts: [], once_host: "", once_icon: "", once_source: "", once_item: "" }

  // 1. Default save goes to personal vault (v1) with no shared notice.
  new_run()
  let calls1 : Array[String] = []
  let t1 = @ui.Tester::new(fn(_c) {  }, w=480.0, h=844.0, platform=0)
  let core1 = settings_core(multi_vault_src(calls1), w)
  @ui.set_view_app(fn(root) {
    root.box(fn(b) { @settings.vault_request_node(b, core1, fn() { "ws1" }, fn() { "r1" }, fn() { asked }) }) |> ignore
  })
  t1.draw()
  assert_true(t1.find("个人密钥库") is Some(_))
  assert_true(t1.find("将存入团队共享密钥库「Workspace 密钥库」") is None)
  vt_press(t1, "存入")
  assert_eq(vt_vault_calls(calls1), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"once\",\"vault\":\"v1\"}"])

  // 2. Manually switching chooser to Workspace 密钥库 shows shared notice and approves with vault=v-ws.
  new_run()
  let calls2 : Array[String] = []
  let t2 = @ui.Tester::new(fn(_c) {  }, w=480.0, h=844.0, platform=0)
  let core2 = settings_core(multi_vault_src(calls2), w)
  @ui.set_view_app(fn(root) {
    root.box(fn(b) { @settings.vault_request_node(b, core2, fn() { "ws1" }, fn() { "r1" }, fn() { asked }) }) |> ignore
  })
  t2.draw()
  vt_press(t2, "个人密钥库")
  t2.run_for(@ui.move_most_ms)
  vt_press(t2, "Workspace 密钥库")
  t2.run_for(@ui.move_most_ms)
  assert_true(t2.find("将存入团队共享密钥库「Workspace 密钥库」") is Some(_))
  vt_press(t2, "存入")
  assert_eq(vt_vault_calls(calls2), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r1\",\"scope\":\"once\",\"vault\":\"v-ws\"}"])
}

///|
test "workspace vault fixture modes pass audit across wide, narrow, and 1.3x font scale" {
  let sizes : Array[(Double, Double, Int, Double)] = [(1100.0, 760.0, 0, 1.0), (390.0, 844.0, 2, 1.0), (390.0, 844.0, 2, 1.3)]
  let modes : Array[String] = [
    "settings-vault-workspace-create",
    "settings-vault-workspace",
    "settings-vault-workspace-save-picked",
    "settings-vault-workspace-members",
    "settings-vault-workspace-requests",
    "settings-vault-discover",
    "settings-vault-discover-pending",
    "settings-vault-workspace-editor",
  ]
  for size in sizes {
    let (w, h, platform, scale) = size
    for mode in modes {
      let src = fixture_app(mode)
      let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
      t.set_font_scale(scale)
      t.frame()
      vt_rest(t)
      let at = "\{mode} \{w}×\{h} @\{scale}"
      // (the wide frame's 12px sidebar drag edge overlaps its neighboring panes by 6px on every wide settings screen)
      let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
      assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    }
  }
}

///|
/// A cross-workspace browse card (pending, empty, granted, or denied) in a chat message row.
fn browse_ask_card(
  src : Source,
  hint? : String = "",
  workspaces? : Int = 2,
  items? : Int = 3,
  decided_workspaces? : Int = 0,
  decided_items? : Int = 0,
  answer? : String = "approve",
  status? : String = "",
) -> @ui.Tester {
  let viewer = Json::object({ "me": Json::object({ "email": Json::string("me@x.com") }) })
  let browse : Map[String, Json] = Map([])
  if hint != "" {
    browse["workspace"] = Json::string(hint)
  }
  if status != "" {
    let dw = if decided_workspaces > 0 { decided_workspaces } else { workspaces }
    let di = if decided_items > 0 { decided_items } else { items }
    browse["workspaces"] = Json::number(dw.to_double())
    browse["items"] = Json::number(di.to_double())
  }
  let ask : Map[String, Json] = {
    "name": Json::string(""),
    "reason": Json::string("查找个人仓库部署用的 Token"),
    "mode": Json::string("proxy"),
    "hosts": Json::array([]),
    "browse": Json::object(browse),
    "browseWorkspaces": Json::number(workspaces.to_double()),
    "browseItems": Json::number(items.to_double()),
    "answer": Json::string(answer),
  }
  if status != "" {
    ask["status"] = Json::string(status)
  }
  let m = message_of({
    "seq": 3,
    "ts": "3",
    "authorKind": "agent",
    "author": "Claude",
    "text": "申请查看其它工作区的个人密钥列表",
    "card": { "type": "options", "vault": "r-browse", "vaultAsk": Json::object(ask) },
  })
  let ws : Workspace = { id: "ws1", name: "", emoji: "", icon: "", email: "" }
  @ui.Tester::new(
    fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
    tree=fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      let tips = @sf.TipLayer::new(fn() { Some(root) })
      let here : @sfpages.MessageNodeHere = {
        station: "ws1/st1",
        session: "s-c1",
        view: fn() { chat_view_made(viewer) },
        width: fn() { 480.0 },
        tips,
        stint: fn() { 0 },
        jump: None,
        picture: None,
      }
      @sfpages.message_row_node(root, src, here, fn() { m }, core=Some(settings_core(src, ws)))
      @sf.presented_nodes(root)
    },
    w=480.0,
    h=844.0,
    platform=0,
  )
}

///|
test "cross-workspace browse card renders pending, empty, granted, and denied states" {
  // 1. Pending with workspace hint: shows title, safe notice, summary, 允许查看, 拒绝, 选择范围.
  new_run()
  let calls : Array[String] = []
  let t = browse_ask_card(vault_src(["r-browse"], true, calls), hint="个人", workspaces=2, items=3)
  t.draw()
  for w in ["查看 个人 等工作区的个人密钥列表", "仅共享名称与说明给本对话，不含明文；使用仍需逐次批准", "已选 2 个工作区，共 3 条个人密钥", "允许查看", "拒绝", "选择范围"] {
    assert_true(t.find(w) is Some(_), msg="pending: " + w)
  }
  t.tap_text("允许查看")
  t.draw()
  assert_eq(vt_vault_calls(calls), ["vault.approve {\"workspace\":\"ws1\",\"request\":\"r-browse\",\"scope\":\"once\"}"])

  // 2. Empty state: shows empty notice + only 拒绝 button (no 允许查看, no 选择范围).
  new_run()
  let empty_calls : Array[String] = []
  let te = browse_ask_card(vault_src(["r-browse"], true, empty_calls), workspaces=0, items=0, answer="empty")
  te.draw()
  assert_true(te.find("其它工作区暂无可共享的个人密钥") is Some(_))
  assert_true(te.find("允许查看") is None)
  assert_true(te.find("选择范围") is None)
  te.tap_text("拒绝")
  te.draw()
  assert_eq(vt_vault_calls(empty_calls), ["vault.deny {\"workspace\":\"ws1\",\"request\":\"r-browse\"}"])

  // 3. Settled granted & denied outcome lines (decided browse.items overrides pending candidate browseItems).
  new_run()
  let tg = browse_ask_card(vault_src([], true, []), workspaces=2, items=3, status="granted")
  tg.draw()
  assert_true(tg.find("已允许查看其它工作区个人密钥 · 3 条") is Some(_))
  new_run()
  let tg1 = browse_ask_card(vault_src([], true, []), workspaces=2, items=3, decided_workspaces=1, decided_items=1, status="granted")
  tg1.draw()
  assert_true(tg1.find("已允许查看其它工作区个人密钥 · 1 条") is Some(_))
  assert_true(tg1.find("已允许查看其它工作区个人密钥 · 3 条") is None)
  new_run()
  let td = browse_ask_card(vault_src([], true, []), workspaces=2, items=3, status="denied")
  td.draw()
  assert_true(td.find("已拒绝查看其它工作区个人密钥") is Some(_))
}

///|
test "cross-workspace browse picker expands workspace, toggles item, updates summary, and approves exact items" {
  new_run()
  @sf.presenters_reset()
  let calls : Array[String] = []
  let base = fixture("chat-vault-browse")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push(name + " " + params.stringify())
      (base.call)(name, params, done)
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1100.0, h=800.0, platform=0)
  t.run_for(@ui.move_most_ms)
  // Cross-workspace secret_use source notice is visible on the earlier card in the chat.
  assert_true(t.find("来自工作区「个人」的个人密钥") is Some(_))
  assert_true(t.find("已允许查看其它工作区个人密钥 · 3 条") is Some(_))
  // Open picker from pending browse card.
  vt_press(t, "选择范围")
  assert_true(t.find("选择可查看的个人密钥") is Some(_))
  assert_true(t.find("另有 1 个工作区的个人密钥库尚未在本设备授权，暂不可选。") is Some(_))
  // Expand workspace "个人" and uncheck "Cloudflare API Token".
  guard t.query(Button, label="展开 个人") is Some(exp) else { fail("missing 展开 个人") }
  t.tap(exp.rect.0 + exp.rect.2 / 2.0, exp.rect.1 + exp.rect.3 / 2.0)
  t.frame()
  vt_rest(t)
  assert_true(t.find("Cloudflare API Token") is Some(_))
  vt_press(t, "Cloudflare API Token")
  // Confirm selection and verify card summary updates to 2 items.
  vt_press(t, "确定")
  assert_false(@sf.presenter_visible())
  assert_true(t.find("已选 2 个工作区，共 2 条个人密钥") is Some(_))
  assert_true(t.find("已选 2 条") is Some(_))
  // Approve and verify exact selected items are sent to vault.approve.
  vt_press(t, "允许查看")
  let approve_calls = vt_vault_calls(calls).filter(fn(c) { c.has_prefix("vault.approve ") })
  assert_eq(
    approve_calls,
    [
      "vault.approve {\"workspace\":\"ws1\",\"request\":\"r-browse\",\"scope\":\"once\",\"items\":[{\"workspace\":\"ws-personal\",\"vault\":\"v-p1\",\"item\":\"it-gh\"},{\"workspace\":\"ws-lab\",\"vault\":\"v-l1\",\"item\":\"it-oai\"}]}",
    ],
  )
}

///|
test "vault item cross-workspace audit row shows target workspace pill and opens target workspace chat" {
  new_run()
  let src = fixture_app("settings-vault-item-cross")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=480.0, h=844.0, platform=0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("产品研发组") is Some(_))
  assert_true(t.find("运维值班") is Some(_))
  assert_true(t.find("排查生产环境发布失败") is Some(_))
  let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
  assert_true(faults.is_empty(), msg="settings-vault-item-cross audit: " + faults.join(" | "))
  t.tap_text("排查生产环境发布失败")
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() is Chat({ station: "ws-team/st2", session: "s-c2", .. }))
}

///|
test "vault_pending clears when vault.approve succeeds so buttons do not stay stuck disabled" {
  new_run()
  let pending_done : Ref[((Result[Json, Json]) -> Unit)?] = Ref(None)
  let base = vault_src(["r1"], true, [])
  let src : Source = {
    ..base,
    call: fn(_name, _params, done) { pending_done.val = Some(done) },
  }
  let t = ask_card(src)
  t.draw()
  assert_false(t.get(Button, label="允许").disabled)
  t.tap_text("允许")
  t.draw()
  // While the call is in flight, both buttons are disabled.
  assert_true(t.get(Button, label="允许").disabled)
  assert_true(t.get(Button, label="拒绝").disabled)
  // Once the core answers Ok, vault_pending must be cleared instead of leaving the card spinning forever.
  guard pending_done.val is Some(done) else { fail("vault.approve callback not captured") }
  done(Ok(Json::null()))
  t.draw()
  assert_false(t.get(Button, label="允许").disabled)
  assert_false(t.get(Button, label="拒绝").disabled)
}

///|
test "a secret_save request on an untrusted device (noKey) guides to Vault authorization without secret inputs and lets 不存 call vault.deny" {
  new_run()
  let calls = []
  let src = vault_src(["r1"], true, calls, save=true, set_up=false)
  let t = ask_card(src, save=true, typed="token", answer="noKey")
  t.draw()
  assert_true(t.find("这台设备未获授权") is Some(_))
  assert_true(t.find("前往授权") is Some(_))
  assert_true(t.find("不存") is Some(_))
  assert_true(t.find("开启密钥库") is None)
  let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
  assert_true(faults.is_empty(), msg="save noKey audit: " + faults.join(" | "))
  t.tap_text("不存")
  t.draw()
  assert_eq(calls, ["vault.deny {\"workspace\":\"ws1\",\"request\":\"r1\"}"])
  t.tap_text("前往授权")
  t.draw()
  assert_true(app.nav.top() == Setting(@settings.Route::Vault))
}

///|
test "topic_answer maps explicit canSign=false to NoKey across save/browse/cross, keeps plain approve, and keeps canSign=true + setUp=false as SetUp" {
  let make_src = fn(can_sign : Bool, set_up : Bool, req_obj : Map[String, Json]) -> Source {
    let base = fixture("settings")
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "vaults" {
          {
            value: Some(
              Json::object({
                "available": Json::boolean(true),
                "locked": Json::boolean(false),
                "canSign": Json::boolean(can_sign),
                "setUp": Json::boolean(set_up),
                "requests": Json::array([Json::object(req_obj)]),
              }),
            ),
            error: None,
            version: 1,
          }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
      call: fn(_name, _params, done) { done(Ok(Json::null())) },
    }
  }
  // 1. canSign=false on save -> NoKey (NOT SetUp)
  new_run()
  let t_save = vault_ask(make_src(false, false, { "id": Json::string("r1"), "vault": Json::string("v1"), "save": Json::object({ "kind": Json::string("token") }) }))
  assert_true(t_save.find("未获") is Some(_))
  assert_true(t_save.find("开启密钥库") is None)

  // 2. canSign=false on browse -> NoKey
  new_run()
  let t_browse = vault_ask(make_src(false, false, { "id": Json::string("r1"), "browse": Json::object({}), "browseItems": Json::number(2.0) }))
  assert_true(t_browse.find("未获") is Some(_))
  assert_true(t_browse.find("允许查看") is None)

  // 3. canSign=false on cross -> NoKey
  new_run()
  let t_cross = vault_ask(make_src(false, false, { "id": Json::string("r1"), "vault": Json::string("v1"), "cross": Json::object({ "workspace": Json::string("ws2") }), "lasts": Json::string("chat") }))
  assert_true(t_cross.find("未获") is Some(_))
  assert_true(t_cross.find("允许") is None)

  // 4. canSign=false on legacy plain vault request -> stays Approve (NOT NoKey)
  new_run()
  let t_plain = vault_ask(make_src(false, false, { "id": Json::string("r1"), "vault": Json::string("plain"), "lasts": Json::string("chat") }))
  assert_true(t_plain.find("未获") is None)
  assert_true(t_plain.find("允许") is Some(_))

  // 5. personalNone (canSign=true, setUp=false) on save -> stays SetUp ("开启密钥库")
  new_run()
  let t_setup = vault_ask(make_src(true, false, { "id": Json::string("r1"), "vault": Json::string(""), "save": Json::object({ "kind": Json::string("token") }) }))
  assert_true(t_setup.find("开启密钥库") is Some(_))
  assert_true(t_setup.find("未获") is None)
}

test "secret_once card: human-friendly headline, command details sheet, error retry, manual fallback, and Android autofill" {
  let calls : Array[Made] = []
  // 1. Fetch command card: clean single-line headline + flush-left reason & scope; raw commands live in the info sheet
  let t = cards_core(calls, mode="chat-vault-once")
  assert_true(t.find("从 Bitwarden 取用 staging-api") is Some(_), msg="concise human-friendly headline")
  assert_true(t.find("仅本次使用，不保存，只发往 api.staging.example.com") is Some(_), msg="concise scope")
  assert_true(t.find("bw get password staging-api") is None, msg="raw fetch command not shown inline")
  assert_true(t.find("代理 · 限") is None, msg="must not show middle-dot soup")
  // Tap info button -> opens native 命令详情 sheet with full fetch command, env var names, exec command, and delivery
  t.click(Button, label="查看命令详情")
  assert_true(t.find("命令详情") is Some(_), msg="details sheet title")
  assert_true(t.find("bw get password staging-api") is Some(_), msg="fetch command in details sheet")
  assert_true(t.find("传入环境变量：BW_SESSION") is Some(_), msg="fetch env names in details sheet")
  assert_true(t.find("api.staging.example.com/v1/health") is Some(_), msg="full wrapped command in details sheet")
  assert_true(t.find("通过代理，只发往 api.staging.example.com") is Some(_), msg="delivery text in details sheet")
  // Fresh card for manual fallback interaction
  let calls_m : Array[Made] = []
  let tm = cards_core(calls_m, mode="chat-vault-once")
  assert_true(tm.find("这次手动填入") is Some(_), msg="manual fallback button")
  tap_now(tm, "这次手动填入")
  assert_true(tm.find("粘贴密钥") is Some(_), msg="pure Chinese placeholder")
  assert_true(tm.find("粘贴 Token") is None, msg="no mixed Chinese/English placeholder")
  assert_true(tm.find("允许（不保存）") is Some(_), msg="manual primary button")
  tap_now(tm, "允许（不保存）")
  assert_eq(named(calls_m, "vault.approve").length(), 0)

  // 2. Error state card: shows warn error and 重试
  let calls_err : Array[Made] = []
  let te = cards_core(calls_err, mode="chat-vault-once-error")
  assert_true(te.find("取值失败：Bitwarden vault is locked") is Some(_), msg="fetch error text")
  assert_true(te.find("重试") is Some(_), msg="retry label after fetchError")

  // 3. Manual-only card with Android autofill: concise headline + single plaintext warning (no duplicate 可读取明文)
  let calls_af : Array[Made] = []
  let ta = cards_core(calls_af, mode="chat-vault-once-manual", autofill=true)
  assert_true(ta.find("临时提供一次密钥") is Some(_), msg="manual headline")
  assert_true(ta.find("仅本次使用，不保存，命令可读取明文") is Some(_), msg="manual env warning")
  assert_true(ta.find("可读取明文") is Some(_), msg="plaintext warning present")
  assert_true(ta.find("从密码管理器填入") is Some(_), msg="android autofill button")
  tap_now(ta, "从密码管理器填入")
  assert_eq(@ui.fake_autofill_asks, ["api.staging.example.com"])
  @ui.fake_autofill_picks("api.staging.example.com", "lin@example.com", "af_secret_123")
  ta.frame()
  tap_now(ta, "允许（不保存）")
  assert_eq(named(calls_af, "vault.approve").length(), 1)
}
