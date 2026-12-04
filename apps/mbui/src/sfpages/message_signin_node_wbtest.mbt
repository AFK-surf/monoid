// An agent's ask to sign in to a site in place of its post's words, as nodes (message_signin_node.mbt), set beside the
// old view's (signin_card.mbt's signin_ask_card, in a list's row so that how it went is pressed for the card read
// again, as there) on the same fixture (chat-signin's post, its card as the core says it): waiting on a device with no
// password manager, with 1Password, with the system's autofill; 1Password asked, its logins to pick from, none for the
// site, its servers not reached, the autofill asked, not to be kept; a code asked, typed; a captcha, the agent's word
// for the person; filling, left, signed in and being kept, its keeping failed; another's; signed in and kept, not
// kept, refused, expired, ended; wide, narrow, at 1.3 (its foot's buttons on lines over one another, as the old).

///|
/// chat-signin's post, its sign-in as `more` says over the fixture's (waiting), `theirs`: 陈's to answer.
fn signin_post_with(more? : Map[String, Json] = {}, theirs? : Bool = false) -> Message {
  let j = @sffixture.signin_post("chat-signin")
  match j {
    Object(o) =>
      match o.get("card") {
        Some(Object(card)) => {
          if theirs {
            card["assignee"] = "chen@example.com"
            card["assigneeText"] = "等 陈 完成"
          }
          match card.get("signinAsk") {
            Some(Object(ask)) =>
              for k, v in more {
                ask[k] = v
              }
            _ => ()
          }
        }
        _ => ()
      }
    _ => ()
  }
  card_said_then(j)
}

///|
/// What the host has of a password manager in a case: none; 1Password, the site's logins it lists (`listed`, its
/// `op item list`'s answer; its runs under way and never ending where `slow`; its servers not reached where
/// `unreached`); the system's autofill.
priv enum SignInHost {
  NoManager
  OnePassword(String, Bool, Bool)
  Autofill
}

///|
/// Two logins of github.com, as `op item list` says them (one with its account).
// kept across runs: a value
let signin_two_logins : String = "[{\"id\":\"l1\",\"title\":\"GitHub\",\"additional_information\":\"lin\",\"urls\":[{\"href\":\"https://github.com\"}]},{\"id\":\"l2\",\"title\":\"GitHub 工作\",\"additional_information\":\"lin-work\",\"urls\":[{\"href\":\"https://github.com/login\"}]}]"

///|
/// One login of github.com, as `op item list` says it.
// kept across runs: a value
let signin_one_login : String = "[{\"id\":\"l1\",\"title\":\"GitHub\",\"additional_information\":\"lin\",\"urls\":[{\"href\":\"https://github.com\"}]}]"

///|
/// The host as `h` says, set as a run begins (card_old's `begun`); what was asked of the cards before let go of.
fn signin_host(h : SignInHost) -> () -> Unit {
  fn() {
    signin_reset()
    @sf.presenters_reset()
    match h {
      NoManager => ()
      Autofill => @ui.fake_autofill.val = true
      OnePassword(listed, slow, unreached) => {
        @ui.fake_op_pending.val = slow
        @ui.fake_op.val = Some(fn(args) {
          if unreached {
            (1, "", "[ERROR] 2026/11/03 16:43:31 Get \"https://my.1password.com/api/v2/account/keysets\": unexpected EOF\n")
          } else if args.contains("list") {
            (0, listed, "")
          } else if args.contains("--otp") {
            (1, "", "[ERROR] no one-time password")
          } else {
            (0, "[{\"id\":\"username\",\"label\":\"username\",\"value\":\"lin\"},{\"id\":\"password\",\"purpose\":\"PASSWORD\",\"label\":\"password\",\"value\":\"s3cret\"}]", "")
          }
        })
      }
    }
  }
}

///|
/// A case: its name, the post, the host, what is pressed in turn on its card (each the words drawn), whether the core
/// answers keeping it in the vault with an error (signin_src).
priv struct SignInCase {
  name : String
  post : Message
  host : SignInHost
  presses : Array[String]
  fails : Bool
}

///|
/// chat-signin's source, its calls kept in `calls`; `vault.approve` answered at once with an error where `fails` (the
/// vault locked), every other call never.
fn signin_src(fails? : Bool = false, calls? : Array[(String, Json)] = []) -> Source {
  let base = card_src("chat-signin", calls~)
  {
    ..base,
    call: fn(name, params, done) {
      (base.call)(name, params, done)
      if fails && name == "vault.approve" {
        done(Err(Json::string("密钥库已锁定")))
      }
    },
  }
}

///|
/// The sign-in's states by name.
fn signin_cases() -> Array[SignInCase] {
  let op = OnePassword(signin_two_logins, false, false)
  let s = fn(v : String) { Json::string(v) }
  [
    { name: "on screen", post: signin_post_with(), host: NoManager, presses: [], fails: false },
    { name: "1Password", post: signin_post_with(), host: op, presses: [], fails: false },
    { name: "autofill", post: signin_post_with(), host: Autofill, presses: [], fails: false },
    { name: "1Password asked", post: signin_post_with(), host: OnePassword(signin_two_logins, true, false), presses: ["用 1Password 登录"], fails: false },
    { name: "logins to pick", post: signin_post_with(), host: op, presses: ["用 1Password 登录"], fails: false },
    { name: "sending", post: signin_post_with(), host: OnePassword(signin_one_login, false, false), presses: ["用 1Password 登录"], fails: false },
    { name: "none for the site", post: signin_post_with(), host: OnePassword("[]", false, false), presses: ["用 1Password 登录"], fails: false },
    { name: "not reached", post: signin_post_with(), host: OnePassword("[]", false, true), presses: ["用 1Password 登录"], fails: false },
    { name: "autofill asked", post: signin_post_with(), host: Autofill, presses: ["用密码管理器登录"], fails: false },
    { name: "not to keep", post: signin_post_with(), host: NoManager, presses: ["登录后存入密钥库", "不存入密钥库"], fails: false },
    { name: "code", post: signin_post_with(more={ "status": s("code") }), host: NoManager, presses: [], fails: false },
    { name: "person", post: signin_post_with(more={ "status": s("person"), "why": s("blocked") }), host: NoManager, presses: [], fails: false },
    { name: "agent's word", post: signin_post_with(more={ "status": s("person"), "why": s("agent"), "said": s("要先在手机上确认登录") }), host: NoManager, presses: [], fails: false },
    { name: "filling", post: signin_post_with(more={ "status": s("filling") }), host: NoManager, presses: [], fails: false },
    { name: "left", post: signin_post_with(more={ "status": s("left") }), host: NoManager, presses: [], fails: false },
    { name: "saving", post: signin_post_with(more={ "status": s("done"), "keep": Json::boolean(true), "save": s("r-save") }), host: NoManager, presses: [], fails: false },
    {
      name: "save failed",
      post: signin_post_with(more={ "status": s("done"), "keep": Json::boolean(true), "save": s("r-save") }),
      host: NoManager,
      presses: [],
      fails: true,
    },
    { name: "theirs", post: signin_post_with(theirs=true), host: NoManager, presses: [], fails: false },
    { name: "kept", post: signin_post_with(more={ "status": s("done"), "keep": Json::boolean(true), "save": s("r-save"), "kept": s("granted") }), host: NoManager, presses: [], fails: false },
    { name: "not kept", post: signin_post_with(more={ "status": s("done"), "keep": Json::boolean(false) }), host: NoManager, presses: [], fails: false },
    { name: "done", post: signin_post_with(more={ "status": s("done"), "keep": Json::boolean(true) }), host: NoManager, presses: [], fails: false },
    { name: "denied", post: signin_post_with(more={ "status": s("denied") }), host: NoManager, presses: [], fails: false },
    { name: "withdrawn", post: signin_post_with(more={ "status": s("withdrawn") }), host: NoManager, presses: [], fails: false },
    { name: "expired", post: signin_post_with(more={ "status": s("expired") }), host: NoManager, presses: [], fails: false },
    { name: "ended", post: signin_post_with(more={ "status": s("ended") }), host: NoManager, presses: [], fails: false },
  ]
}

///|
/// How many of card_audit's rooms case `name` has.
fn signin_rooms(_name : String) -> Int {
  0
}

///|
/// Case `c` drawn `w` wide at `scale` by the nodes.
fn signin_held(c : SignInCase, w : Double, scale? : Double = 1.0) -> @ui.Tester {
  let t = card_new(w, signin_src(fails=c.fails), fn() { c.post }, begun=signin_host(c.host))
  t.set_font_scale(scale)
  t.run_for(@ui.move_most_ms)
  for p in c.presses {
    t.tap_text(p)
    t.run_for(@ui.move_most_ms)
  }
  t
}

///|
test "a sign-in in place of its post's words, made once as nodes: waiting with no password manager, 1Password, the autofill; 1Password asked, its logins to pick, sending, none for the site, its servers not reached, the autofill asked, not to be kept; a code asked, a captcha, the agent's word, filling, left, being kept, its keeping failed, another's; kept, not kept, signed in, refused, expired, ended; wide and narrow, at 1.3" {
  for w in [760.0, 390.0] {
    let drawn : Map[String, String] = Map([])
    for c in signin_cases() {
      let t = signin_held(c, w)
      drawn[c.name] = head_drawn(t)
      card_audit(t, "\{c.name} at \{w}", signin_rooms(c.name))
    }
    for c in signin_cases() {
      let from = match c.host {
        OnePassword(_, _, _) => "1Password"
        Autofill => "autofill"
        NoManager => "on screen"
      }
      if c.name != from {
        assert_true(drawn.get(c.name) != drawn.get(from), msg="\{c.name} at \{w}: drawn as \{from}")
      }
    }
  }
  let cases = signin_cases()
  for i in [1, 4, 8, 9] {
    let t = signin_held(cases[i], 390.0, scale=1.3)
    assert_eq(t.fixed_outgrown(), [], msg=cases[i].name)
    card_audit(t, "\{cases[i].name} at 1.3", 0)
  }
}

///|
/// What was asked of the core, each call's name and its params as text.
fn signin_asked(calls : Array[(String, Json)]) -> Array[String] {
  calls.map(fn(c) { c.0 + " " + c.1.stringify() })
}

///|
/// Post `m` on a host `h`, `w` wide, `act` done on the nodes' drawing: what it asked of the core, and its Tester.
fn signin_act_new(
  m : Message,
  h : SignInHost,
  w : Double,
  act : (@ui.Tester) -> Unit raise,
) -> (Array[String], @ui.Tester) raise {
  let now : Array[(String, Json)] = []
  let t = card_new(w, card_src("chat-signin", calls=now), fn() { m }, begun=signin_host(h))
  t.run_for(@ui.move_most_ms)
  act(t)
  (signin_asked(now), t)
}

///|
/// `words` pressed on `t`'s card, then its moment.
fn signin_press(t : @ui.Tester, words : String) -> Unit {
  t.tap_text(words)
  t.run_for(@ui.move_most_ms)
}

///|
/// The card's top-right cancel × pressed, then its moment.
fn signin_press_cancel(t : @ui.Tester) -> Unit {
  t.click(Button, label="取消登录")
  t.run_for(@ui.move_most_ms)
}

///|
test "a sign-in on its card, made once as nodes: on screen, signin.self; 1Password's login picked, its account and password sent with signin.fill, kept or not as chosen; the autofill's login as it comes; a code typed, by 继续 and by Enter; the person's step said done; signed in, kept by vault.approve once" {
  let none = signin_post_with()
  let op = OnePassword(signin_two_logins, false, false)
  let s = fn(v : String) { Json::string(v) }
  let cases : Array[(String, Message, SignInHost, (@ui.Tester) -> Unit raise, String)] = [
    ("on screen", none, NoManager, fn(t) { signin_press(t, "在画面中登录") }, "signin.self"),
    ("1Password, the second login", none, op, fn(t) {
      signin_press(t, "用 1Password 登录")
      signin_press(t, "GitHub 工作 · lin-work")
    }, "signin.fill"),
    ("not to keep, 1Password's only login", none, OnePassword(signin_one_login, false, false), fn(t) {
      signin_press(t, "登录后存入密钥库")
      signin_press(t, "不存入密钥库")
      signin_press(t, "用 1Password 登录")
    }, "signin.fill"),
    ("1Password slow, on screen instead", none, OnePassword(signin_two_logins, true, false), fn(t) {
      signin_press(t, "用 1Password 登录")
      signin_press(t, "在画面中登录")
    }, "signin.self"),
    ("autofill", none, Autofill, fn(t) {
      signin_press(t, "用密码管理器登录")
      @ui.fake_autofill_picks("github.com", "lin", "pw")
      t.run_for(@ui.move_most_ms)
    }, "signin.fill"),
    ("the autofill's login of another site", none, Autofill, fn(t) {
      signin_press(t, "用密码管理器登录")
      @ui.fake_autofill_picks("gitlab.com", "lin", "pw")
      t.run_for(@ui.move_most_ms)
    }, ""),
    ("a code by 继续", signin_post_with(more={ "status": s("code") }), NoManager, fn(t) {
      let (x, y) = t.find_last("验证码").unwrap()
      t.tap(x, y)
      t.type_text("123456")
      t.run_for(@ui.move_most_ms)
      signin_press(t, "继续")
    }, "signin.fill"),
    ("a code by Enter", signin_post_with(more={ "status": s("code") }), NoManager, fn(t) {
      let (x, y) = t.find_last("验证码").unwrap()
      t.tap(x, y)
      t.type_text("654321")
      t.enter()
      t.run_for(@ui.move_most_ms)
    }, "signin.fill"),
    ("the person's step", signin_post_with(more={ "status": s("person"), "why": s("blocked") }), NoManager, fn(t) {
      signin_press(t, "我已登录")
    }, "signin.self"),
    ("cancel from asking (no manager)", none, NoManager, fn(t) { signin_press_cancel(t) }, "signin.deny"),
    ("cancel from asking (1Password)", none, op, fn(t) { signin_press_cancel(t) }, "signin.deny"),
    ("cancel while 1Password slow", none, OnePassword(signin_two_logins, true, false), fn(t) {
      signin_press(t, "用 1Password 登录")
      signin_press_cancel(t)
    }, "signin.deny"),
    ("cancel from choosing", none, op, fn(t) {
      signin_press(t, "用 1Password 登录")
      signin_press_cancel(t)
    }, "signin.deny"),
    ("cancel while filling", signin_post_with(more={ "status": s("filling") }), NoManager, fn(t) {
      signin_press_cancel(t)
    }, "signin.deny"),
    ("cancel from code", signin_post_with(more={ "status": s("code") }), NoManager, fn(t) {
      signin_press_cancel(t)
    }, "signin.deny"),
    ("cancel from person", signin_post_with(more={ "status": s("person"), "why": s("blocked") }), NoManager, fn(t) {
      signin_press_cancel(t)
    }, "signin.deny"),
    ("cancel from left", signin_post_with(more={ "status": s("left") }), NoManager, fn(t) {
      signin_press_cancel(t)
    }, "signin.deny"),
    ("saving", signin_post_with(more={ "status": s("done"), "keep": Json::boolean(true), "save": s("r-save") }), NoManager, fn(t) {
      t.run_for(@ui.move_most_ms)
    }, "vault.approve"),
  ]
  for c in cases {
    let (now, t) = signin_act_new(c.1, c.2, 760.0, c.3)
    let named = now.filter(fn(a) { a.has_prefix("signin.") || a.has_prefix("vault.") })
    if c.4 == "" {
      assert_eq(named, [], msg=c.0)
    } else {
      assert_eq(named.length(), 1, msg=c.0 + ": " + now.join(" | "))
      assert_true(named[0].has_prefix(c.4 + " "), msg=c.0 + ": " + named[0])
    }
    card_audit(t, c.0, 0)
  }
}

///|
test "a sign-in asked of 1Password, made once as nodes: what it is at said as the host's word comes, never asked of it each frame; let go of for the screen, what it would have said taken no more" {
  let t = card_new(760.0, card_src("chat-signin"), fn() { signin_post_with() }, begun=signin_host(OnePassword(signin_two_logins, true, false)))
  t.run_for(@ui.move_most_ms)
  signin_press(t, "用 1Password 登录")
  assert_true(card_has(t, "正在问 1Password…"))
  assert_true(t.get(Button, label="用 1Password 登录").disabled)
  // (while it runs: nothing built again for it, the app at rest)
  assert_true(t.at_rest(), msg=t.rest_why())
  // its list comes: the logins to pick from, at that moment (its buttons fading where they stood as the list comes in
  // their place: at rest a move after the frame that took it)
  @ui.fake_op_pending.val = false
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_true(card_has(t, "选一个 github.com 的登录"))
  assert_true(card_has(t, "GitHub · lin"))
  assert_true(card_has(t, "GitHub 工作 · lin-work"))
  card_audit(t, "picking", 0)
  // asked again, slow, and let go of for the screen: its note gone, nothing it says after taken
  let t = card_new(760.0, card_src("chat-signin"), fn() { signin_post_with() }, begun=signin_host(OnePassword(signin_two_logins, true, false)))
  t.run_for(@ui.move_most_ms)
  signin_press(t, "用 1Password 登录")
  signin_press(t, "在画面中登录")
  assert_false(card_has(t, "正在问 1Password…"))
  @ui.fake_op_pending.val = false
  t.run_for(@ui.move_most_ms)
  assert_false(card_has(t, "选一个 github.com 的登录"))
  assert_false(t.get(Button, label="用 1Password 登录").disabled)
  card_audit(t, "let go", 0)
}

///|
test "a sign-in decided as its card shows, made once as nodes: the card goes, the line saying how it went in its place; pressed, what was asked read again" {
  @sf.presenters_reset()
  let m = @signals.signal(signin_post_with())
  let t = card_new(390.0, card_src("chat-signin"), fn() { m.get() }, begun=signin_host(NoManager))
  t.run_for(@ui.move_most_ms)
  assert_true(card_has(t, "在画面中登录"))
  m.set(signin_post_with(more={ "status": Json::string("done"), "keep": Json::boolean(true), "save": Json::string("r-save"), "kept": Json::string("granted") }))
  t.run_for(@ui.move_most_ms)
  assert_false(card_has(t, "在画面中登录"))
  assert_false(card_has(t, "查看 PR #512 的 Actions 日志"))
  let line = "已登录 github.com · 已存入密钥库"
  assert_true(card_has(t, line))
  card_audit(t, "decided", signin_rooms("kept"))
  t.click(Button, label=line + " · " + @sf.t("web-main.history.details"))
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.presenting())
  assert_true(card_has(t, "登录 github.com"))
  assert_true(card_has(t, "查看 PR #512 的 Actions 日志"))
  @sf.close_all_presented()
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.presenting())
}

///|
test "many 1Password logins including a long OAuth username: stacked top to bottom in 1Password's order, cut to one line inside the card, with 在画面中登录 and 登录后存入密钥库 kept below" {
  let many = "[{\"id\":\"gh1\",\"title\":\"GitHub\",\"additional_information\":\"lin@example.com\",\"urls\":[{\"href\":\"https://github.com\"}]},{\"id\":\"gh2\",\"title\":\"GitHub\",\"additional_information\":\"lin.personal@example.com\",\"urls\":[{\"href\":\"https://github.com/login\"}]},{\"id\":\"gh3\",\"title\":\"GitHub\",\"additional_information\":\"team1@example.com\",\"urls\":[{\"href\":\"https://github.com\"}]},{\"id\":\"gh4\",\"title\":\"GitHub\",\"additional_information\":\"team2@example.com\",\"urls\":[{\"href\":\"https://github.com\"}]},{\"id\":\"gh5\",\"title\":\"GitHub OAuth\",\"additional_information\":\"524783491799-i2nuidv1m2jssguh64lopn8g1kd7a8oe.apps.example.com\",\"urls\":[{\"href\":\"https://github.com\"}]}]"
  let c : SignInCase = {
    name: "five logins with long oauth",
    post: signin_post_with(),
    host: OnePassword(many, false, false),
    presses: ["用 1Password 登录"],
    fails: false,
  }
  for w in [760.0, 390.0] {
    let t = signin_held(c, w)
    assert_eq(t.fixed_outgrown(), [], msg="outgrown at \{w}")
    card_audit(t, "five logins at \{w}", 0)
    let y1 = t.find_last("GitHub · lin@example.com").unwrap().1
    let y2 = t.find_last("GitHub · lin.personal@example.com").unwrap().1
    let y3 = t.find_last("GitHub · team1@example.com").unwrap().1
    let y4 = t.find_last("GitHub · team2@example.com").unwrap().1
    let y5 = t.find_last("GitHub OAuth").unwrap().1
    let y_self = t.find_last("在画面中登录").unwrap().1
    let y_keep = t.find_last("登录后存入密钥库").unwrap().1
    assert_true(y1 < y2 && y2 < y3 && y3 < y4 && y4 < y5, msg="top-to-bottom order: \{y1},\{y2},\{y3},\{y4},\{y5}")
    assert_true(y5 < y_self && y5 < y_keep, msg="actions below choices: \{y5} vs \{y_self},\{y_keep}")
  }
  let t = signin_held(c, 390.0, scale=1.3)
  assert_eq(t.fixed_outgrown(), [], msg="outgrown at 390 1.3")
  card_audit(t, "five logins at 390 1.3", 0)
}


///|
/// How opaque `words` are drawn on `t` now (the last drawn so), none where they are not.
fn signin_seen(t : @ui.Tester, words : String) -> Double? {
  let mut seen : Double? = None
  for w in t.words() {
    if w.0 == words {
      seen = Some(w.5)
    }
  }
  seen
}

///|
test "a sign-in's card made once as nodes moves on without a jump: 1Password's logins come in place of its buttons as those fade where they stood; ended, the card fades where it stood as the line saying how it went takes its place" {
  @sf.presenters_reset()
  let m = @signals.signal(signin_post_with())
  let t = card_new(760.0, card_src("chat-signin"), fn() { m.get() }, begun=signin_host(OnePassword(signin_two_logins, false, false)))
  t.run_for(@ui.move_most_ms)
  assert_eq(signin_seen(t, "用 1Password 登录"), Some(1.0))
  // 1Password asked: its logins to pick from, its buttons before fading as they go, never gone in that frame
  t.tap_text("用 1Password 登录")
  t.run_for(@sf.leave_ms / 2.0)
  let half = signin_seen(t, "用 1Password 登录")
  assert_true(half is Some(a) && a > 0.0 && a < 1.0, msg="its button half way out: \{Repr(half)}")
  t.run_for(@ui.move_most_ms)
  assert_true(signin_seen(t, "用 1Password 登录") is None, msg="its button not gone")
  assert_eq(signin_seen(t, "GitHub · lin"), Some(1.0))
  assert_eq(signin_seen(t, "GitHub 工作 · lin-work"), Some(1.0))
  // ended: the card fading where it stood, the line in its place once it is gone
  m.set(signin_post_with(more={ "status": Json::string("done"), "keep": Json::boolean(false) }))
  @ui.came_from_outside()
  t.run_for(@sf.leave_ms / 2.0)
  let half = signin_seen(t, "GitHub · lin")
  assert_true(half is Some(a) && a > 0.0 && a < 1.0, msg="the card half way out: \{Repr(half)}")
  t.run_for(@ui.move_most_ms)
  assert_true(signin_seen(t, "GitHub · lin") is None, msg="the card not gone")
  assert_true(t.words().iter().any(fn(w) { w.0.has_prefix("已登录 github.com") }), msg="\{Repr(t.words().map(fn(w) { w.0 }))}")
  card_audit(t, "ended", 0)
}

///|
test "a sign-in ended as its card is made, made once as nodes: the line saying how it went there at once, no card fading over it" {
  @sf.presenters_reset()
  let t = card_new(760.0, card_src("chat-signin"), fn() {
    signin_post_with(more={ "status": Json::string("done"), "keep": Json::boolean(false) })
  }, begun=signin_host(NoManager))
  t.draw()
  assert_true(t.words().iter().any(fn(w) { w.0.has_prefix("已登录 github.com") }), msg="\{Repr(t.words().map(fn(w) { w.0 }))}")
  assert_true(signin_seen(t, "在画面中登录") is None)
}

///|
test "sign-in card reads username, password and inline TOTP from one op item get with --vault and skips --otp" {
  let calls : Array[(String, Json)] = []
  let t = card_new(760.0, signin_src(calls~), fn() { signin_post_with() }, begun=fn() {
    signin_reset()
    @sf.presenters_reset()
    @ui.fake_op_runs.clear()
    @ui.fake_op.val = Some(fn(args) {
      if args.contains("list") {
        (0, "[{\"id\":\"gh1\",\"title\":\"GitHub\",\"additional_information\":\"lin\",\"vault\":{\"id\":\"v1\"},\"urls\":[{\"href\":\"https://github.com\"}]}]", "")
      } else {
        (0, "{\"id\":\"gh1\",\"fields\":[{\"id\":\"username\",\"purpose\":\"USERNAME\",\"value\":\"lin\"},{\"id\":\"password\",\"purpose\":\"PASSWORD\",\"value\":\"s3cret\"},{\"id\":\"otp\",\"type\":\"OTP\",\"totp\":\"246810\"}]}", "")
      }
    })
  })
  t.run_for(@ui.move_most_ms)
  signin_press(t, "用 1Password 登录")
  t.run_for(@ui.move_most_ms)
  assert_eq(@ui.fake_op_runs.length(), 2)
  assert_eq(@ui.fake_op_runs[0], ["item", "list", "--categories", "Login", "--format", "json"])
  assert_eq(@ui.fake_op_runs[1], ["item", "get", "gh1", "--vault", "v1", "--reveal", "--format", "json"])
  let fills = calls.filter(fn(c) { c.0 == "signin.fill" })
  assert_eq(fills.length(), 1)
  let login = field(Some(fills[0].1), "login")
  assert_eq(text(login, "username"), "lin")
  assert_eq(text(login, "password"), "s3cret")
  assert_eq(text(login, "code"), "246810")
  @ui.fake_op.val = None
}

///|
test "cancelling a sign-in card stops 1Password, disables buttons while in flight, recovers on error, and settles on denied or withdrawn" {
  @sf.presenters_reset()
  let calls : Array[(String, Json)] = []
  let fail_deny = Ref(true)
  let base = card_src("chat-signin", calls~)
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      (base.call)(name, params, done)
      if name == "signin.deny" && fail_deny.val {
        done(Err(Json::string("the sign-in is done already")))
      }
    },
  }
  let m = @signals.signal(signin_post_with())
  let t = card_new(760.0, src, fn() { m.get() }, begun=signin_host(OnePassword(signin_two_logins, true, false)))
  t.run_for(@ui.move_most_ms)
  // Start 1Password (pending), then cancel: op is stopped, error recovers button state
  signin_press(t, "用 1Password 登录")
  assert_true(card_has(t, "正在问 1Password…"))
  t.click(Button, label="取消登录")
  t.run_for(@ui.move_most_ms)
  assert_false(card_has(t, "正在问 1Password…"))
  assert_eq(calls.filter(fn(c) { c.0 == "signin.deny" }).length(), 1)
  assert_false(t.get(Button, label="取消登录").disabled)
  assert_false(t.get(Button, label="用 1Password 登录").disabled)
  // Next cancel stays in flight: buttons disable until the station settles the card
  fail_deny.val = false
  t.click(Button, label="取消登录")
  t.run_for(@ui.move_most_ms)
  assert_eq(calls.filter(fn(c) { c.0 == "signin.deny" }).length(), 2)
  assert_true(t.get(Button, label="取消登录").disabled)
  assert_true(t.get(Button, label="用 1Password 登录").disabled)
  assert_true(t.get(Button, label="在画面中登录").disabled)
  // Settled as denied: card collapses to outcome line
  m.set(signin_post_with(more={ "status": Json::string("denied") }))
  t.run_for(@ui.move_most_ms)
  assert_true(card_has(t, "已取消登录 github.com"))
  card_audit(t, "denied outcome", 0)
  // Settled as withdrawn by agent: card collapses to withdrawn outcome line
  let m2 = @signals.signal(signin_post_with())
  let t2 = card_new(760.0, card_src("chat-signin"), fn() { m2.get() }, begun=signin_host(NoManager))
  t2.run_for(@ui.move_most_ms)
  m2.set(signin_post_with(more={ "status": Json::string("withdrawn") }))
  t2.run_for(@ui.move_most_ms)
  assert_true(card_has(t2, "agent 已撤回登录 github.com"))
  card_audit(t2, "withdrawn outcome", 0)
}

///|
/// chat-signin's source with the Bitwarden plugin on and connected on this device (its `passwords` view), each
/// `password.signinFill` answered by `answer` (every call kept in `calls`, none other answered).
fn signin_bitwarden_src(calls : Array[(String, Json)], answer : (Json) -> Result[Json, Json]) -> Source {
  let base = @sffixture.fixture("chat-signin")
  {
    ..base,
    topic_read: fn(name, params) {
      if name == "passwords" {
        { value: Some({ "available": true, "enabled": true, "connected": true }), error: None, version: 1 }
      } else {
        (base.topic_read)(name, params)
      }
    },
    call: fn(name, params, done) {
      calls.push((name, params))
      if name == "password.signinFill" {
        done(answer(params))
      }
    },
  }
}

///|
test "a sign-in from Bitwarden, made once as nodes: offered only where the plugin is on; its logins of the site to pick, the one picked filled by the core (nothing secret through the app); a refusal said on the card" {
  // (the plugin off or not set up here: no Bitwarden button, card title stays bare site)
  let bw_post = fn() { signin_post_with(more={ "origin": Json::string("https://github.com"), "farview": Json::boolean(false) }) }
  let off = card_new(760.0, card_src("chat-signin"), bw_post, begun=signin_host(NoManager))
  off.run_for(@ui.move_most_ms)
  assert_true(off.find("用 Bitwarden 登录") is None)
  assert_true(card_has(off, "登录 github.com"))
  for w in [760.0, 390.0] {
    let calls : Array[(String, Json)] = []
    let t = card_new(
      w,
      signin_bitwarden_src(calls, fn(p) {
        if @settings.text(Some(p), "itemId") == "" || !@settings.flag(Some(p), "confirmed") {
          Ok({
            "station": "Willow",
            "stationAddress": "ws1/st1",
            "choices": [
              { "id": "b1", "name": "GitHub", "username": "lin" },
              { "id": "b2", "name": "GitHub 工作", "username": "lin-work" },
            ],
          })
        } else {
          Ok({ "filled": true, "name": "GitHub 工作" })
        }
      }),
      bw_post,
      begun=signin_host(NoManager),
    )
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("用 Bitwarden 登录") is Some(_), msg="at \{w}")
    // Card title stays bare site (as on main) so 1Password / system autofill and Bitwarden never clash
    assert_true(card_has(t, "登录 github.com"), msg="title stays bare site at \{w}")
    card_audit(t, "Bitwarden at \{w}", 0)
    signin_press(t, "用 Bitwarden 登录")
    // (the logins to pick, saying where the one picked goes: picking one is the person's deliberate step)
    assert_true(card_has(t, "选择用哪个 Bitwarden 账号登录 https://github.com，选定后会填入 Willow 上的浏览器"), msg="at \{w}")
    card_audit(t, "Bitwarden's logins at \{w}", 0)
    signin_press(t, "GitHub 工作 · lin-work")
    let asked = calls.filter(fn(c) { c.0 == "password.signinFill" })
    assert_eq(asked.length(), 2, msg="at \{w}")
    assert_eq(@settings.text(Some(asked[0].1), "site"), "https://github.com")
    assert_eq(@settings.text(Some(asked[0].1), "station"), @settings.text(Some(asked[1].1), "station"))
    assert_eq(@settings.text(Some(asked[1].1), "itemId"), "b2")
    assert_true(@settings.flag(Some(asked[1].1), "confirmed"))
    // (the pick held to the station the list named and the account it showed)
    assert_eq(@settings.text(Some(asked[1].1), "expect"), "ws1/st1")
    assert_eq(@settings.text(Some(asked[1].1), "account"), "lin-work")
    assert_true(!@settings.flag(Some(asked[0].1), "confirmed"))
    // (the chat's session goes with each ask: the core finds the station the chat is on now by it)
    assert_true(@settings.text(Some(asked[0].1), "session") != "")
    assert_eq(@settings.text(Some(asked[1].1), "session"), @settings.text(Some(asked[0].1), "session"))
    // (the core sends the login to the station itself: the app never calls signin.fill with it)
    assert_true(calls.iter().all(fn(c) { c.0 != "signin.fill" }), msg=signin_asked(calls).join(" | "))
  }
  // A refusal (locked with a PIN, no login for the site…): what the core says, on the card
  let calls : Array[(String, Json)] = []
  let t = card_new(
    760.0,
    signin_bitwarden_src(calls, fn(_) { Err({ "code": "password_locked", "message": "请先在「设置 › 插件 › Bitwarden」解锁，再用它登录。" }) }),
    bw_post,
    begun=signin_host(NoManager),
  )
  t.run_for(@ui.move_most_ms)
  signin_press(t, "用 Bitwarden 登录")
  assert_true(card_has(t, "请先在「设置 › 插件 › Bitwarden」解锁，再用它登录。"))
  card_audit(t, "Bitwarden refused", 0)
  // Farview, missing `farview`, or missing `origin` (plain HTTP / older card): hide Bitwarden and keep bare site title
  for card_more in [
    { "origin": Json::string("https://github.com"), "farview": Json::boolean(true) },
    { "origin": Json::string("https://github.com") },
    { "farview": Json::boolean(false) },
  ] {
    let fv_calls : Array[(String, Json)] = []
    let fv = card_new(
      760.0,
      signin_bitwarden_src(fv_calls, fn(_) { Ok({ "filled": true }) }),
      fn() { signin_post_with(more=card_more) },
      begun=signin_host(NoManager),
    )
    fv.run_for(@ui.move_most_ms)
    assert_true(fv.find("用 Bitwarden 登录") is None)
    assert_true(card_has(fv, "登录 github.com"))
  }
  // Non-canonical or non-loopback http: origins: hide Bitwarden button
  for bad_origin in ["github.com", "http://github.com", "http://example.com:8080", "https://münchen.de", "https://ex%61mple.com", "http://[::1]:8080", "https://github.com:443"] {
    let bad_calls : Array[(String, Json)] = []
    let bc = card_new(
      760.0,
      signin_bitwarden_src(bad_calls, fn(_) { Ok({ "filled": true }) }),
      fn() { signin_post_with(more={ "origin": Json::string(bad_origin), "farview": Json::boolean(false) }) },
      begun=signin_host(NoManager),
    )
    bc.run_for(@ui.move_most_ms)
    assert_true(bc.find("用 Bitwarden 登录") is None, msg="hide for \{bad_origin}")
    assert_true(card_has(bc, "登录 github.com"), msg="bare site title for \{bad_origin}")
  }
  // Loopback http: origins still offer Bitwarden
  for loopback in ["http://localhost:8080", "http://127.0.0.1:8080"] {
    let lb_calls : Array[(String, Json)] = []
    let lb = card_new(
      760.0,
      signin_bitwarden_src(lb_calls, fn(_) { Ok({ "filled": true }) }),
      fn() { signin_post_with(more={ "origin": Json::string(loopback), "farview": Json::boolean(false) }) },
      begun=signin_host(NoManager),
    )
    lb.run_for(@ui.move_most_ms)
    assert_true(lb.find("用 Bitwarden 登录") is Some(_), msg="offer for \{loopback}")
  }
  // Exact origin with www. and custom port is forwarded verbatim to password.signinFill and shown in Bitwarden's
  // picker and follow-up verification code prompt, while the card title stays bare site
  let host_calls : Array[(String, Json)] = []
  let host_msg = @signals.signal(signin_post_with(more={ "origin": Json::string("https://www.github.com:8443"), "farview": Json::boolean(false) }))
  let hc = card_new(
    760.0,
    signin_bitwarden_src(host_calls, fn(p) {
      if @settings.text(Some(p), "itemId") == "" {
        Ok({
          "station": "Willow",
          "stationAddress": "ws1/st1",
          "choices": [{ "id": "b1", "name": "GitHub", "username": "lin" }],
        })
      } else {
        Ok({ "filled": true, "name": "GitHub" })
      }
    }),
    fn() { host_msg.get() },
    begun=signin_host(NoManager),
  )
  hc.run_for(@ui.move_most_ms)
  assert_true(card_has(hc, "登录 github.com"))
  signin_press(hc, "用 Bitwarden 登录")
  assert_true(card_has(hc, "选择用哪个 Bitwarden 账号登录 https://www.github.com:8443，选定后会填入 Willow 上的浏览器"))
  let asked_host = host_calls.filter(fn(c) { c.0 == "password.signinFill" })
  assert_eq(asked_host.length(), 1)
  assert_eq(@settings.text(Some(asked_host[0].1), "site"), "https://www.github.com:8443")
  signin_press(hc, "GitHub · lin")
  host_msg.set(signin_post_with(more={ "origin": Json::string("https://www.github.com:8443"), "farview": Json::boolean(false), "status": Json::string("code") }))
  hc.run_for(@ui.move_most_ms)
  assert_true(card_has(hc, "https://www.github.com:8443 要求输入验证码"))
}

///|
test "the chat-signin-bitwarden fixtures: the plugin on and connected; one login, two to pick, a locked refusal, made up" {
  for mode in ["chat-signin-bitwarden", "chat-signin-bitwarden-pick", "chat-signin-bitwarden-refused"] {
    let view = (@sffixture.fixture(mode).topic_read)("passwords", { "workspace": "ws1" }).value
    assert_true(@settings.flag(view, "enabled") && @settings.flag(view, "connected"), msg=mode)
  }
  let ask : Json = { "station": "ws1/st1", "id": "si-1", "site": "github.com" }
  assert_eq(@settings.items(signin_answer_of(@sffixture.fixture_signin_bitwarden("chat-signin-bitwarden", ask)), "choices").length(), 1)
  assert_eq(@settings.items(signin_answer_of(@sffixture.fixture_signin_bitwarden("chat-signin-bitwarden-pick", ask)), "choices").length(), 2)
  assert_true(@sffixture.fixture_signin_bitwarden("chat-signin-bitwarden-refused", ask) is Err(_))
  let picked : Json = { "station": "ws1/st1", "id": "si-1", "site": "github.com", "itemId": "bw-gh-1", "confirmed": true }
  assert_true(@settings.flag(signin_answer_of(@sffixture.fixture_signin_bitwarden("chat-signin-bitwarden", picked)), "filled"))
}

///|
/// Bitwarden's logins for a manual pick, `n` of them, the last `NPM Registry` (kevin): none of the site matched.
fn signin_manual_items(n : Int) -> Array[(String, String, String)] {
  let names = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"]
  let out : Array[(String, String, String)] = []
  for i = 0; i < n - 1; i = i + 1 {
    out.push(("b\{i}", names[i % names.length()] + " \{i}", "user\{i}@example.com"))
  }
  out.push(("b-npm", "NPM Registry", "kevin"))
  out
}

///|
/// chat-signin's source with Bitwarden on, matching nothing of the site, and `items` its logins for a manual pick
/// (asked for whole, no page or search: `manual` alone); a confirmed pick filled. Every call kept in `calls`.
fn signin_bitwarden_manual_src(calls : Array[(String, Json)], items : Array[(String, String, String)]) -> Source {
  signin_bitwarden_src(calls, fn(p) {
    if !@settings.flag(Some(p), "manual") {
      Err({ "code": "password_no_match", "message": "Bitwarden 个人库中没有 https://www.npmjs.com 的登录条目。" })
    } else if @settings.text(Some(p), "itemId") == "" {
      Ok({
        "station": "Willow",
        "stationAddress": "ws1/st1",
        "manual": true,
        "choices": Json::array(items.map(fn(x) { { "id": Json::string(x.0), "name": Json::string(x.1), "username": Json::string(x.2) } })),
      })
    } else {
      Ok({ "filled": true, "name": "NPM Registry" })
    }
  })
}

///|
test "a sign-in with no login of the site: the card says so and offers 手动选择条目, never listing the vault on it; the logins picked in the logins' panel (only the rows in sight made), confirmed on the card naming item, account, site and station; 重新选择 opens the panel again" {
  let bw_post = fn() { signin_post_with(more={ "origin": Json::string("https://www.npmjs.com"), "farview": Json::boolean(false) }) }
  for w in [760.0, 390.0] {
    // (the card as tall, drawn the same, whether the vault holds 3 logins or 1000: nothing of them on it)
    let drawn : Array[String] = []
    for n in [3, 1000] {
      let calls : Array[(String, Json)] = []
      let t = card_new(w, signin_bitwarden_manual_src(calls, signin_manual_items(n)), bw_post, begun=signin_host(NoManager))
      t.run_for(@ui.move_most_ms)
      signin_press(t, "用 Bitwarden 登录")
      assert_true(card_has(t, "Bitwarden 个人库中没有 https://www.npmjs.com 的登录条目。"), msg="at \{w}")
      assert_true(t.find("手动选择条目") is Some(_), msg="at \{w}")
      assert_true(t.find("在画面中登录") is Some(_), msg="at \{w}")
      assert_false(card_has(t, "NPM Registry"), msg="no login on the card at \{w}")
      card_audit(t, "no match \{n} at \{w}", 0)
      drawn.push(head_drawn(t))
    }
    assert_eq(drawn[0], drawn[1], msg="the card the same with 3 or 1000 logins at \{w}")
    let calls : Array[(String, Json)] = []
    let t = card_new(w, signin_bitwarden_manual_src(calls, signin_manual_items(1000)), bw_post, begun=signin_host(NoManager))
    t.run_for(@ui.move_most_ms)
    signin_press(t, "用 Bitwarden 登录")
    // (pressed: every login asked once, with no page, search or limit; the pick beside the button, a sheet on 小屏)
    signin_press(t, "手动选择条目")
    t.run_for(@motion.dialog_ms)
    let asked = calls.filter(fn(c) { c.0 == "password.signinFill" && @settings.flag(Some(c.1), "manual") })
    assert_eq(asked.length(), 1, msg="at \{w}")
    assert_true(field(Some(asked[0].1), "query") is None && field(Some(asked[0].1), "offset") is None && field(Some(asked[0].1), "limit") is None, msg="at \{w}")
    assert_true(@sf.last_presented() > 0, msg="the logins' panel open at \{w}")
    // (1000 logins, only those in sight made: the audit's list rule holds, no row past the panel)
    assert_true(card_has(t, "Alpha 0"), msg="the first login shown at \{w}")
    assert_false(card_has(t, "Delta 993"), msg="a login far down not made at \{w}")
    card_audit(t, "logins' panel open at \{w}", 0)
    // (found by the search in the pick, the device's own: no call to the core for it)
    t.click(TextField, label="搜索")
    t.type_text("npm")
    t.run_for(@ui.move_most_ms)
    assert_true(card_has(t, "NPM Registry"), msg="found at \{w}")
    assert_true(card_has(t, "kevin"), msg="its account under it at \{w}")
    assert_false(card_has(t, "Alpha 0"), msg="others not found at \{w}")
    assert_eq(calls.filter(fn(c) { c.0 == "password.signinFill" }).length(), 2, msg="no call for the search at \{w}")
    signin_press(t, "NPM Registry")
    t.run_for(@motion.dialog_ms)
    // (picked: confirmed on the card naming the item, its account, the site and the station; nothing sent yet)
    assert_true(card_has(t, "确认用「NPM Registry」（kevin）登录 https://www.npmjs.com，填入 Willow 上的浏览器？"), msg="confirm at \{w}")
    assert_true(t.find("确认填入") is Some(_) && t.find("重新选择") is Some(_) && t.find("在画面中登录") is Some(_), msg="at \{w}")
    assert_true(calls.filter(fn(c) { @settings.text(Some(c.1), "itemId") != "" }).is_empty(), msg="at \{w}")
    card_audit(t, "confirm manual at \{w}", 0)
    // (重新选择: the pick again, nothing asked of the core; another picked, confirmed in its place)
    signin_press(t, "重新选择")
    t.run_for(@motion.dialog_ms)
    assert_eq(calls.filter(fn(c) { c.0 == "password.signinFill" }).length(), 2, msg="the list held at \{w}")
    t.click(TextField, label="搜索")
    t.type_text("user1@example.com")
    t.run_for(@ui.move_most_ms)
    signin_press(t, "Beta 1")
    t.run_for(@motion.dialog_ms)
    assert_true(card_has(t, "确认用「Beta 1」（user1@example.com）登录 https://www.npmjs.com，填入 Willow 上的浏览器？"), msg="picked again at \{w}")
    t.click(Button, label="确认填入")
    t.run_for(@ui.move_most_ms)
    let sent = calls.filter(fn(c) { c.0 == "password.signinFill" && @settings.text(Some(c.1), "itemId") != "" })
    assert_eq(sent.length(), 1, msg="at \{w}")
    assert_true(@settings.flag(Some(sent[0].1), "manual") && @settings.flag(Some(sent[0].1), "confirmed"), msg="at \{w}")
    assert_eq(@settings.text(Some(sent[0].1), "itemId"), "b1", msg="at \{w}")
    assert_eq(@settings.text(Some(sent[0].1), "account"), "user1@example.com", msg="at \{w}")
    assert_eq(@settings.text(Some(sent[0].1), "expect"), "ws1/st1", msg="at \{w}")
    assert_true(field(Some(sent[0].1), "limit") is None, msg="at \{w}")
  }
}

///|
test "a manual Bitwarden pick whose account changed before it was filled is confirmed again as it is now; one gone from the list is picked again" {
  let bw_post = fn() { signin_post_with(more={ "origin": Json::string("https://www.npmjs.com"), "farview": Json::boolean(false) }) }
  let items = signin_manual_items(3)
  let calls : Array[(String, Json)] = []
  let t = card_new(
    760.0,
    signin_bitwarden_src(calls, fn(p) {
      if !@settings.flag(Some(p), "manual") {
        Err({ "code": "password_no_match", "message": "Bitwarden 个人库中没有 https://www.npmjs.com 的登录条目。" })
      } else {
        // (the core lists again where what was confirmed is not what it holds now: kevin is kevin-2 now)
        Ok({
          "station": "Willow",
          "stationAddress": "ws1/st1",
          "manual": true,
          "choices": Json::array(items.map(fn(x) {
            let u = if @settings.text(Some(p), "itemId") != "" && x.0 == "b-npm" { "kevin-2" } else { x.2 }
            { "id": Json::string(x.0), "name": Json::string(x.1), "username": Json::string(u) }
          })),
        })
      }
    }),
    bw_post,
    begun=signin_host(NoManager),
  )
  t.run_for(@ui.move_most_ms)
  signin_press(t, "用 Bitwarden 登录")
  signin_press(t, "手动选择条目")
  t.run_for(@motion.dialog_ms)
  signin_press(t, "NPM Registry")
  t.run_for(@motion.dialog_ms)
  t.click(Button, label="确认填入")
  t.run_for(@ui.move_most_ms)
  assert_true(card_has(t, "确认用「NPM Registry」（kevin-2）登录 https://www.npmjs.com，填入 Willow 上的浏览器？"))
  assert_true(t.find("确认填入") is Some(_))
}

///|
/// chat-signin's source with Bitwarden on, its `passwords` view unlocked as `unlocked` says (each change a new version),
/// matching nothing of the site; a manual list of `items` answered at once, or held in `held` while `hold` says.
fn signin_bitwarden_locking_src(
  calls : Array[(String, Json)],
  items : Array[(String, String, String)],
  unlocked : @signals.Signal[Bool],
  turns : Ref[Int],
  hold : Ref[Bool],
  held : Array[(Result[Json, Json]) -> Unit],
) -> Source {
  let base = signin_bitwarden_manual_src(calls, items)
  {
    ..base,
    topic_read: fn(name, params) {
      if name == "passwords" {
        let u = unlocked.get()
        {
          value: Some({
            "available": true,
            "enabled": true,
            "connected": true,
            "unlocked": u,
            "serverUrl": "https://vault.bitwarden.com",
            "email": "lin@example.com",
            "folderName": "",
          }),
          error: None,
          version: turns.val,
        }
      } else {
        (base.topic_read)(name, params)
      }
    },
    call: fn(name, params, done) {
      if name == "password.signinFill" && @settings.flag(Some(params), "manual") && hold.val {
        calls.push((name, params))
        held.push(done)
      } else {
        (base.call)(name, params, done)
      }
    },
  }
}

///|
test "the Bitwarden plugin locked while a card holds its logins: the panel of them closes, no name or account of the vault stays on the card or in a panel, one staged is let go of, and a list answered after is taken no more" {
  let bw_post = fn() { signin_post_with(more={ "origin": Json::string("https://www.npmjs.com"), "farview": Json::boolean(false) }) }
  for w in [760.0, 390.0] {
    let unlocked = @signals.signal(true)
    let turns = Ref(1)
    let lock = fn(to : Bool) {
      turns.val = turns.val + 1
      unlocked.set(to)
    }
    let hold = Ref(false)
    let held : Array[(Result[Json, Json]) -> Unit] = []
    let calls : Array[(String, Json)] = []
    let t = card_new(
      w,
      signin_bitwarden_locking_src(calls, signin_manual_items(1000), unlocked, turns, hold, held),
      bw_post,
      begun=signin_host(NoManager),
    )
    t.run_for(@ui.move_most_ms)
    signin_press(t, "用 Bitwarden 登录")
    signin_press(t, "手动选择条目")
    t.run_for(@motion.dialog_ms)
    assert_true(card_has(t, "Alpha 0"), msg="the logins' panel open at \{w}")
    // (locked with the panel open: it closes, and nothing of the vault is left to search or to see)
    lock(false)
    t.run_for(@motion.dialog_ms)
    t.run_for(@ui.move_most_ms)
    assert_false(card_has(t, "Alpha 0"), msg="the panel gone at \{w}")
    assert_false(card_has(t, "NPM Registry"), msg="no login left at \{w}")
    assert_true(t.find("手动选择条目") is None, msg="the card asks again from the start at \{w}")
    assert_true(t.find("用 Bitwarden 登录") is Some(_), msg="at \{w}")
    card_audit(t, "let go as locked at \{w}", 0)
    // (unlocked again, one picked and staged to confirm, then locked: the staged one let go of too)
    lock(true)
    t.run_for(@ui.move_most_ms)
    signin_press(t, "用 Bitwarden 登录")
    signin_press(t, "手动选择条目")
    t.run_for(@motion.dialog_ms)
    t.click(TextField, label="搜索")
    t.type_text("npm")
    t.run_for(@ui.move_most_ms)
    signin_press(t, "NPM Registry")
    t.run_for(@motion.dialog_ms)
    assert_true(t.find("确认填入") is Some(_), msg="staged at \{w}")
    lock(false)
    t.run_for(@motion.dialog_ms)
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("确认填入") is None, msg="nothing staged once locked at \{w}")
    assert_false(card_has(t, "确认用「NPM Registry」（kevin）登录 https://www.npmjs.com，填入 Willow 上的浏览器？"), msg="at \{w}")
    // (a list asked, the plugin locked before it came: when it comes it is taken no more, no panel opened)
    lock(true)
    t.run_for(@ui.move_most_ms)
    signin_press(t, "用 Bitwarden 登录")
    hold.val = true
    signin_press(t, "手动选择条目")
    assert_eq(held.length(), 1, msg="asked at \{w}")
    lock(false)
    t.run_for(@ui.move_most_ms)
    (held[0])(
      Ok({
        "station": "Willow",
        "stationAddress": "ws1/st1",
        "manual": true,
        "choices": Json::array([{ "id": "b0", "name": "Alpha 0", "username": "user0@example.com" }]),
      }),
    )
    t.run_for(@motion.dialog_ms)
    assert_false(card_has(t, "Alpha 0"), msg="a late list not shown at \{w}")
    assert_true(t.find("手动选择条目") is None, msg="at \{w}")
    let sent = calls.filter(fn(c) { @settings.text(Some(c.1), "itemId") != "" })
    assert_true(sent.is_empty(), msg="nothing confirmed or sent at \{w}")
  }
}

///|
test "1Password manual pick (a panel of every login) enforces exact origin with TOTP and --otp, and aborts if station changes before op finishes" {
  let other_items = "[{\"id\":\"op1\",\"title\":\"NPM Registry\",\"additional_information\":\"kevin\",\"vault\":{\"id\":\"v1\"},\"urls\":[{\"href\":\"https://registry.npmjs.org\"}]},{\"id\":\"op2\",\"title\":\"Other\",\"additional_information\":\"bob\",\"vault\":{\"id\":\"v2\"},\"urls\":[{\"href\":\"https://other.test\"}]}]"
  let make_src = fn(calls : Array[(String, Json)]) -> Source {
    let base = signin_src(calls~)
    {
      ..base,
      call: fn(name, params, done) {
        if name == "signin.fill" {
          calls.push((name, params))
          done(Ok({ "ok": true }))
        } else {
          (base.call)(name, params, done)
        }
      },
    }
  }
  let exact_post = fn() { signin_post_with(more={ "origin": Json::string("https://github.com"), "farview": Json::boolean(false) }) }
  // Without exact origin (older station / Farview): manual pick is disabled and falls back to on-screen sign-in
  let calls0 : Array[(String, Json)] = []
  let t0 = card_new(760.0, make_src(calls0), fn() { signin_post_with() }, begun=fn() {
    signin_reset()
    @sf.presenters_reset()
    @ui.fake_op_runs.clear()
    @ui.fake_op.val = Some(fn(args) {
      if args.contains("list") { (0, other_items, "") } else { (0, "{}", "") }
    })
  })
  t0.run_for(@ui.move_most_ms)
  signin_press(t0, "用 1Password 登录")
  assert_true(t0.find("手动选择条目") is None)
  // 1Password manual pick with inline TOTP still carries exact `origin`
  let calls1 : Array[(String, Json)] = []
  let t1 = card_new(760.0, make_src(calls1), exact_post, begun=fn() {
    signin_reset()
    @sf.presenters_reset()
    @ui.fake_op_runs.clear()
    @ui.fake_op.val = Some(fn(args) {
      if args.contains("list") {
        (0, other_items, "")
      } else {
        (0, "{\"id\":\"op1\",\"fields\":[{\"id\":\"username\",\"purpose\":\"USERNAME\",\"value\":\"kevin\"},{\"id\":\"password\",\"purpose\":\"PASSWORD\",\"value\":\"s3cret\"},{\"id\":\"otp\",\"type\":\"OTP\",\"totp\":\"246810\"}]}", "")
      }
    })
  })
  t1.run_for(@ui.move_most_ms)
  signin_press(t1, "用 1Password 登录")
  assert_true(t1.find("手动选择条目") is Some(_))
  signin_press(t1, "手动选择条目")
  t1.run_for(@motion.dialog_ms)
  assert_true(card_has(t1, "NPM Registry") && card_has(t1, "kevin"))
  signin_press(t1, "NPM Registry")
  t1.run_for(@motion.dialog_ms)
  assert_true(t1.find("确认填入") is Some(_))
  assert_eq(calls1.filter(fn(c) { c.0 == "signin.fill" }).length(), 0)
  card_audit(t1, "1Password confirm manual", 0)
  t1.click(Button, label="确认填入")
  t1.run_for(@ui.move_most_ms)
  let fills1 = calls1.filter(fn(c) { c.0 == "signin.fill" })
  assert_eq(fills1.length(), 1)
  assert_eq(@settings.text(Some(fills1[0].1), "origin"), "https://github.com")
  assert_eq(text(field(Some(fills1[0].1), "login"), "code"), "246810")
  // 1Password manual pick with separate `--otp` step also carries exact `origin`
  let calls2 : Array[(String, Json)] = []
  let t2 = card_new(760.0, make_src(calls2), exact_post, begun=fn() {
    signin_reset()
    @sf.presenters_reset()
    @ui.fake_op_runs.clear()
    @ui.fake_op.val = Some(fn(args) {
      if args.contains("list") {
        (0, other_items, "")
      } else if args.contains("--otp") {
        (0, "654321\n", "")
      } else {
        (0, "{\"id\":\"op1\",\"fields\":[{\"id\":\"username\",\"purpose\":\"USERNAME\",\"value\":\"kevin\"},{\"id\":\"password\",\"purpose\":\"PASSWORD\",\"value\":\"s3cret\"},{\"id\":\"otp\",\"type\":\"OTP\"}]}", "")
      }
    })
  })
  t2.run_for(@ui.move_most_ms)
  signin_press(t2, "用 1Password 登录")
  signin_press(t2, "手动选择条目")
  t2.run_for(@motion.dialog_ms)
  signin_press(t2, "NPM Registry")
  t2.run_for(@motion.dialog_ms)
  t2.click(Button, label="确认填入")
  t2.run_for(@ui.move_most_ms)
  let fills2 = calls2.filter(fn(c) { c.0 == "signin.fill" })
  assert_eq(fills2.length(), 1)
  assert_eq(@settings.text(Some(fills2[0].1), "origin"), "https://github.com")
  assert_eq(text(field(Some(fills2[0].1), "login"), "code"), "654321")
  // Pending 1Password manual read aborts without sending if `signin_took` runs under a different station
  let calls3 : Array[(String, Json)] = []
  let src3 = make_src(calls3)
  let t3 = card_new(760.0, src3, exact_post, begun=fn() {
    signin_reset()
    @sf.presenters_reset()
    @ui.fake_op_runs.clear()
    @ui.fake_op_pending.val = false
    @ui.fake_op.val = Some(fn(args) {
      if args.contains("list") {
        (0, other_items, "")
      } else {
        (0, "{\"id\":\"op1\",\"fields\":[{\"id\":\"username\",\"purpose\":\"USERNAME\",\"value\":\"kevin\"},{\"id\":\"password\",\"purpose\":\"PASSWORD\",\"value\":\"s3cret\"}]}", "")
      }
    })
  })
  t3.run_for(@ui.move_most_ms)
  signin_press(t3, "用 1Password 登录")
  signin_press(t3, "手动选择条目")
  t3.run_for(@motion.dialog_ms)
  signin_press(t3, "NPM Registry")
  t3.run_for(@motion.dialog_ms)
  @ui.fake_op_pending.val = true
  t3.click(Button, label="确认填入")
  t3.run_for(@ui.move_most_ms)
  assert_eq(calls3.filter(fn(c) { c.0 == "signin.fill" }).length(), 0)
  // Now op finishes, but the card is processed for a different station -> must abort without sending
  @ui.fake_op_pending.val = false
  let core3 = @sfbase.settings_core(src3, card_ws)
  let ask3 = match exact_post().card {
    Some({ signin: Some(a), .. }) => a
    _ => signin_ask_none
  }
  signin_took(core3, "ws1/other-station", ask3)
  assert_eq(calls3.filter(fn(c) { c.0 == "signin.fill" }).length(), 0)
  // If the item's username changed between confirm and `op item get`, reconfirm instead of sending silently
  let calls4 : Array[(String, Json)] = []
  let t4 = card_new(760.0, make_src(calls4), exact_post, begun=fn() {
    signin_reset()
    @sf.presenters_reset()
    @ui.fake_op_runs.clear()
    @ui.fake_op_pending.val = false
    @ui.fake_op.val = Some(fn(args) {
      if args.contains("list") {
        (0, other_items, "")
      } else {
        (0, "{\"id\":\"op1\",\"fields\":[{\"id\":\"username\",\"purpose\":\"USERNAME\",\"value\":\"other-account\"},{\"id\":\"password\",\"purpose\":\"PASSWORD\",\"value\":\"s3cret\"}]}", "")
      }
    })
  })
  t4.run_for(@ui.move_most_ms)
  signin_press(t4, "用 1Password 登录")
  signin_press(t4, "手动选择条目")
  t4.run_for(@motion.dialog_ms)
  signin_press(t4, "NPM Registry")
  t4.run_for(@motion.dialog_ms)
  t4.click(Button, label="确认填入")
  t4.run_for(@ui.move_most_ms)
  assert_eq(calls4.filter(fn(c) { c.0 == "signin.fill" }).length(), 0)
  assert_true(t4.find("other-account") is Some(_))
  assert_true(t4.find("确认填入") is Some(_))
  // Confirming the updated account sends it
  t4.click(Button, label="确认填入")
  t4.run_for(@ui.move_most_ms)
  assert_eq(calls4.filter(fn(c) { c.0 == "signin.fill" }).length(), 1)
  // If the station refuses the guarded 1Password fill (e.g. HTTP 501), the card shows the error
  let calls5 : Array[(String, Json)] = []
  let base5 = signin_src(calls=calls5)
  let src5 : Source = {
    ..base5,
    call: fn(name, params, done) {
      if name == "signin.fill" {
        calls5.push((name, params))
        done(Err({ "code": "http_501", "message": "fill-for not supported" }))
      } else {
        (base5.call)(name, params, done)
      }
    },
  }
  let t5 = card_new(760.0, src5, exact_post, begun=fn() {
    signin_reset()
    @sf.presenters_reset()
    @ui.fake_op_runs.clear()
    @ui.fake_op_pending.val = false
    @ui.fake_op.val = Some(fn(args) {
      if args.contains("list") {
        (0, other_items, "")
      } else {
        (0, "{\"id\":\"op1\",\"fields\":[{\"id\":\"username\",\"purpose\":\"USERNAME\",\"value\":\"kevin\"},{\"id\":\"password\",\"purpose\":\"PASSWORD\",\"value\":\"s3cret\"}]}", "")
      }
    })
  })
  t5.run_for(@ui.move_most_ms)
  signin_press(t5, "用 1Password 登录")
  signin_press(t5, "手动选择条目")
  t5.run_for(@motion.dialog_ms)
  signin_press(t5, "NPM Registry")
  t5.run_for(@motion.dialog_ms)
  t5.click(Button, label="确认填入")
  t5.run_for(@ui.move_most_ms)
  assert_eq(calls5.filter(fn(c) { c.0 == "signin.fill" }).length(), 1)
  assert_true(card_has(t5, "无法登录：fill-for not supported"))
  assert_true(t5.find("正在填入") is None)
  @ui.fake_op.val = None
}

///|
/// What a core's answer gave, none where it refused.
fn signin_answer_of(r : Result[Json, Json]) -> Json? {
  match r {
    Ok(v) => Some(v)
    Err(_) => None
  }
}
