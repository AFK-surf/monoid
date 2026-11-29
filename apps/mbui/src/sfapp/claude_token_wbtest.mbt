// A Claude subscription signed in with the token `claude setup-token` makes, pasted beside the manual command
// (sfpages accounts.mbt claude_token_node): offered only where the station says it takes it (overview
// `claudeTokenSignIn`) and only for a Claude subscription of the station's own, in a masked field cleared on send.

///|
let token_refused : String = "这不是 claude setup-token 生成的令牌，请重新运行命令并复制完整的令牌"

///|
let token_placeholder : String = "sk-ant-oat01-xxxx"

///|
let token_good : String = "sk-ant-oat01-abcdefghijklmnop"

///|
/// A page of the settings over the fixture put as each of `modes` sets it (one after another), the calls it makes kept.
fn token_page(modes : Array[String], page : String, platform? : Int = 2, w? : Double = 390.0, h? : Double = 844.0) -> (@ui.Tester, Array[Made]) {
  new_run()
  for m in modes {
    @settings.fixture_page(m) |> ignore
  }
  let calls : Array[Made] = []
  let base = fixture("settings")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      (base.call)(name, params, done)
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
  open_setting(page)
  t.draw()
  t.run_for(@ui.move_most_ms)
  (t, calls)
}

///|
/// Whether the ⋯ menu's 也可以在服务器上手动登录 panel offers the pasted-token field (`until` a row every menu has,
/// 删除 or 停用, shown).
fn token_in_manual_panel(t : @ui.Tester, last : String) -> Bool raise {
  let log = t.drive("tap icon:more\nuntil \{last}\n")
  assert_true(log.contains("EXIT 0"), msg=log.join("\n"))
  if t.find("也可以在服务器上手动登录") is None {
    t.key(@ui.key_escape)
    t.run_for(@ui.move_most_ms)
    return false
  }
  let open = t.drive("tap =也可以在服务器上手动登录\nuntil =也可以在服务器上手动登录\n")
  assert_true(open.contains("EXIT 0"), msg=open.join("\n"))
  t.run_for(@ui.move_most_ms)
  let shown = t.find(token_placeholder) is Some(_)
  t.key(@ui.key_escape)
  t.run_for(@ui.move_most_ms)
  shown
}

///|
test "a subscription's sign-in card offers a pasted token beside the manual command only where its station takes one; the field is masked, cleared on send, and a refusal is said under it" {
  // (a station from before: manual command alone, no pasted-token field)
  let (old, _) = token_page(["settings-profile-login-failed"], "profile:ws1/st1#cc")
  assert_true(old.find("重新登录") is Some(_))
  assert_true(old.find("在机器上手动登录") is Some(_))
  old.tap_text("在机器上手动登录")
  old.run_for(@ui.move_most_ms)
  assert_true(old.find(token_placeholder) is None)
  let (t, calls) = token_page(["settings-claude-token-login"], "profile:ws1/st1#cc")
  assert_true(t.find("在机器上手动登录") is Some(_))
  assert_true(t.find(token_placeholder) is None, msg="asked for, not shown")
  let before = t.audit()
  t.tap_text("在机器上手动登录")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("claude setup-token") is Some(_))
  assert_true(t.find(token_placeholder) is Some(_))
  assert_true(t.find("令牌约一年有效，到期后再运行一次命令，粘贴新的令牌。用令牌登录的账号可以查看 5 小时和每周额度，但不能重置额度，也看不到按模型分开的额度。需要这些功能时，在账号页右上角 ⋯ 里点「重新登录」，改用浏览器登录。") is Some(_))
  assert_true(t.find("如果同一个 Claude 账号也用浏览器登录添加过，两者共用这个账号的订阅额度，只是并发上限各算各的。") is Some(_))
  assert_eq(t.audit().filter(fn(f) { !before.map(aw_plain).contains(aw_plain(f)) }), [])
  t.tap_text(token_placeholder)
  t.type_text("abc123")
  // (masked field: never exposes typed value to semantics, placeholder hidden while non-empty)
  let typed_field = t.semantics().iter().find_first(fn(s) { s.role == TextField && s.label == token_placeholder }).unwrap()
  assert_eq(typed_field.value, "", msg="secret field never reveals its text")
  t.tap_text("完成登录")
  t.run_for(@ui.move_most_ms)
  let sent = named(calls, "profile.loginToken")
  assert_eq(sent.length(), 1)
  assert_eq(text(Some(sent[0].params), "id"), "cc")
  assert_eq(text(Some(sent[0].params), "token"), "abc123")
  // (cleared as soon as it is sent: placeholder is back even after refusal)
  assert_true(t.find(token_placeholder) is Some(_), msg="secret field cleared immediately on send")
  guard t.find(token_refused) is Some((_, bad_y)) else { fail("no reason under the field") }
  let code = t.semantics().iter().find_first(fn(s) { s.role == TextField && s.label == token_placeholder }).unwrap()
  assert_true(bad_y > code.rect.1 + code.rect.3 / 2.0)
  assert_true(named(calls, "profile.newClaudeToken").is_empty())
}

///|
test "a subscription's token pasted whole signs it in: the call has its id and the token, and the card's field is gone" {
  let (t, calls) = token_page(["settings-claude-token-login"], "profile:ws1/st1#cc")
  t.tap_text("在机器上手动登录")
  t.run_for(@ui.move_most_ms)
  t.tap_text(token_placeholder)
  t.type_text(token_good)
  t.tap_text("完成登录")
  t.run_for(@ui.move_most_ms)
  t.draw()
  t.run_for(@ui.move_most_ms)
  let sent = named(calls, "profile.loginToken")
  assert_eq(sent.length(), 1)
  assert_eq(text(Some(sent[0].params), "id"), "cc")
  assert_eq(text(Some(sent[0].params), "token"), token_good)
  assert_true(t.find(token_refused) is None)
  assert_true(t.find(token_placeholder) is None, msg="no token asked for any more")
}

///|
test "a signed-in Claude subscription's ⋯ menu puts the pasted token inside 也可以在服务器上手动登录 only where its station takes one and only for its own Claude subscription" {
  // (a station from before: manual command panel alone, no token field)
  let (old, _) = token_page(["settings"], "profile:ws1/st1#cc")
  assert_true(!token_in_manual_panel(old, "重新登录"))
  // (its own Claude subscription)
  let (t, calls) = token_page(["settings-claude-token"], "profile:ws1/st1#cc")
  let log = t.drive("tap icon:more\nuntil 也可以在服务器上手动登录\ntap =也可以在服务器上手动登录\nuntil 完成登录\n")
  assert_true(log.contains("EXIT 0"), msg=log.join("\n"))
  assert_true(t.find("claude setup-token") is Some(_))
  let panel_before = t.audit()
  t.tap_text(token_placeholder)
  t.type_text("abc123")
  let typed_field = t.semantics().iter().find_first(fn(s) { s.role == TextField && s.label == token_placeholder }).unwrap()
  assert_eq(typed_field.value, "", msg="secret field masked in panel")
  t.tap_text("完成登录")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(token_refused) is Some(_), msg="refused: said in the panel, under the field")
  assert_true(t.find(token_placeholder) is Some(_), msg="cleared immediately on send")
  assert_eq(t.audit().filter(fn(f) { !panel_before.map(aw_plain).contains(aw_plain(f)) }), [])
  assert_eq(named(calls, "profile.loginToken").length(), 1)
  assert_eq(text(Some(named(calls, "profile.loginToken")[0].params), "id"), "cc")
  // (not another station's copy of it, not another runtime's subscription, not a key)
  let (copy, _) = token_page(["settings-claude-token", "settings-profile-copy"], "profile:ws1/st1#bx")
  assert_true(!token_in_manual_panel(copy, "停用"))
  let (other, _) = token_page(["settings-claude-token"], "profile:ws1/st1#cx")
  assert_true(!token_in_manual_panel(other, "重新登录"))
  let (key, _) = token_page(["settings-claude-token"], "profile:ws1/st1#k2")
  assert_true(!token_in_manual_panel(key, "停用"))
}

///|
test "a new Claude subscription offers a pasted token beside the browser's steps only where its station takes one; pasted, it goes with the sign-in under way and opens the profile it made" {
  let (old, _) = token_page(["settings-new-profile-login"], "new-profile:ws1/st1")
  assert_true(old.find("打开授权页面") is Some(_))
  assert_true(old.find(token_placeholder) is None)
  let (t, calls) = token_page(["settings-new-profile-login-token"], "new-profile:ws1/st1")
  assert_true(t.find("打开授权页面") is Some(_), msg="the browser's steps stay")
  assert_true(t.find("claude setup-token") is Some(_))
  let before = t.audit()
  t.tap_text(token_placeholder)
  t.type_text("abc123")
  let typed_field = t.semantics().iter().find_first(fn(s) { s.role == TextField && s.label == token_placeholder }).unwrap()
  assert_eq(typed_field.value, "", msg="secret field masked on new-profile page")
  t.enter()
  t.run_for(@ui.move_most_ms)
  let sent = named(calls, "profile.newClaudeToken")
  assert_eq(sent.length(), 1)
  assert_eq(text(Some(sent[0].params), "token"), "abc123")
  assert_eq(text(Some(sent[0].params), "login"), "login-new")
  assert_true(t.find(token_placeholder) is Some(_), msg="cleared immediately on send")
  assert_true(t.find(token_refused) is Some(_), msg="refused: said under the field, the page stays")
  assert_eq(t.audit().filter(fn(f) { !before.map(aw_plain).contains(aw_plain(f)) }), [])
  // (mended and sent again: the profile it made is opened)
  let (t2, calls2) = token_page(["settings-new-profile-login-token"], "new-profile:ws1/st1")
  t2.tap_text(token_placeholder)
  t2.type_text(token_good)
  t2.enter()
  t2.run_for(@ui.move_most_ms)
  t2.draw()
  t2.run_for(@ui.move_most_ms)
  assert_eq(named(calls2, "profile.newClaudeToken").length(), 1)
  assert_true(t2.find("已登录，已添加 Profile") is Some(_))
  assert_true(t2.find(token_placeholder) is None, msg="on to the profile's page")
}

///|
test "the token's steps on a wide screen: no fault the page did not have, nothing squeezed or outgrown" {
  for w in [1280.0, 390.0] {
    let h = 844.0
    for mode in [("settings-claude-token-login", "profile:ws1/st1#cc"), ("settings-new-profile-login-token", "new-profile:ws1/st1")] {
      let (t, _) = token_page([mode.0], mode.1, platform=0, w~, h~)
      let before = t.audit()
      if mode.0 == "settings-claude-token-login" {
        t.tap_text("在机器上手动登录")
        t.run_for(@ui.move_most_ms)
      }
      assert_true(t.find("claude setup-token") is Some(_), msg="\{mode.0} at \{w}")
      assert_eq(t.audit().filter(fn(f) { !before.map(aw_plain).contains(aw_plain(f)) }), [], msg="\{mode.0} at \{w}")
      assert_eq(t.squeeze_faults() + t.words_over_now() + t.fixed_outgrown(), [], msg="\{mode.0} at \{w}")
    }
  }
}

///|
test "an allowance its turns told (a token's, which cannot ask its provider) says when it was last seen under its dials, on every screen; one read now (a probe's) says nothing new; one not told yet says so" {
  for w in [1280.0, 390.0] {
    let (unread, _) = token_page(["settings-claude-token-unread"], "profile:ws1/st1#cc", platform=0, w~)
    assert_true(unread.find("还没读到这个账号的额度，对话后会显示。要看完整额度，在右上角 ⋯ 里点「重新登录」，改用浏览器登录") is Some(_), msg="not told yet at \{w}")
    assert_true(unread.find("8 分钟前对话时看到") is None, msg="not told yet at \{w}")
    assert_eq(unread.squeeze_faults() + unread.words_over_now() + unread.fixed_outgrown(), [], msg="not told yet at \{w}")
    let (read, _) = token_page(["settings-claude-token"], "profile:ws1/st1#cc", platform=0, w~)
    assert_true(read.find("8 分钟前对话时看到") is None, msg="read now at \{w}")
    let (t, _) = token_page(["settings-claude-token-seen"], "profile:ws1/st1#cc", platform=0, w~)
    assert_true(t.find("8 分钟前对话时看到") is Some(_), msg="told by its turns at \{w}")
    assert_true(t.find("5 小时") is Some(_), msg="its dials at \{w}")
    assert_eq(t.squeeze_faults() + t.words_over_now() + t.fixed_outgrown(), [], msg="at \{w}")
  }
}
