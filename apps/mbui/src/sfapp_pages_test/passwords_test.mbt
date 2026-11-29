// End-to-end mbui card tests for on-demand 1Password (`op` via FakeHost), Android Autofill, and one-time `typed` fill.

///|
test "external password card: 1Password runs zero op calls before press, lists and matches on press, and approves via op item get" {
  let calls : Array[Made] = []
  let op_calls : Array[Array[String]] = []
  let t = cards_core(
    calls,
    mode="chat-passwords-disconnected",
    op=Some(fn(args) {
      op_calls.push(args)
      if args.length() >= 2 && args[0] == "item" && args[1] == "list" {
        (
          0,
          "[{\"id\":\"op-item-9\",\"title\":\"NPM Publish Token\",\"vault\":{\"id\":\"v-work\",\"name\":\"Work\"},\"urls\":[{\"href\":\"https://registry.npmjs.org\"}]},{\"id\":\"op-item-10\",\"title\":\"NPM Staging Token\",\"vault\":{\"id\":\"v-infra\",\"name\":\"Infra\"},\"urls\":[{\"href\":\"https://registry.npmjs.org\"}]},{\"id\":\"op-item-11\",\"title\":\"GitHub Deploy Token\",\"vault\":{\"id\":\"v-work\",\"name\":\"Work\"},\"urls\":[{\"href\":\"https://api.github.com\"}]}]",
          "",
        )
      } else if args.length() >= 3 && args[0] == "item" && args[1] == "get" && args[2] == "op-item-9" {
        (0, "{\"id\":\"op-item-9\",\"fields\":[{\"id\":\"credential\",\"type\":\"CONCEALED\",\"value\":\"npm_op_secret_123\"}]}", "")
      } else {
        (1, "", "unexpected op args")
      }
    }),
  )
  // Nothing runs before the user presses `用 1Password 查找`
  assert_eq(op_calls.length(), 0)
  assert_true(t.find("用 1Password 查找") is Some(_))
  assert_true(t.find("这次手动填入") is Some(_))
  assert_true(t.find("从密码管理器填入") is None)

  // Press `用 1Password 查找` -> runs `op item list`, matches candidates in 匹配条目 slot (before 方式/命令)
  t.tap_text("用 1Password 查找")
  t.draw()
  t.draw()
  t.draw()
  assert_eq(op_calls.length(), 1)
  assert_eq(op_calls[0], ["item", "list", "--format", "json"])
  assert_true(t.find("NPM Publish Token") is Some(_))
  assert_true(t.find("Work") is Some(_))
  assert_true(t.find("允许（来自 1Password）") is Some(_))
  // Verify row order: 请求条目 < 匹配条目 < 方式 < 命令
  let (_, y_req, _, _) = t.rect_of("请求条目：").unwrap()
  let (_, y_match, _, _) = t.rect_of("匹配条目：").unwrap()
  let (_, y_mode, _, _) = t.rect_of("方式：").unwrap()
  let (_, y_cmd, _, _) = t.rect_of("命令：").unwrap()
  assert_true(y_req < y_match)
  assert_true(y_match < y_mode)
  assert_true(y_mode < y_cmd)

  // Approve from 1Password -> runs `op item get` -> calls `password.approve` with provider=1password
  t.tap_text("允许（来自 1Password）")
  t.draw()
  t.draw()
  assert_eq(op_calls.length(), 2)
  assert_eq(op_calls[1][0], "item")
  assert_eq(op_calls[1][1], "get")
  assert_eq(op_calls[1][2], "op-item-9")
  let approved = named(calls, "password.approve")
  assert_eq(approved.length(), 1)
  assert_eq(text(Some(approved[0].params), "provider"), "1password")
  assert_eq(text(Some(approved[0].params), "matchedName"), "NPM Publish Token")
  assert_eq(text(Some(approved[0].params), "value"), "npm_op_secret_123")
}

///|
test "external password card: Android autofill asks system password manager, fills typed fields, and approves with provider=typed" {
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-passwords-disconnected", autofill=true)
  @ui.fake_autofill_asks.clear()
  assert_true(t.find("从密码管理器填入") is Some(_))
  assert_true(t.find("用 1Password 查找") is None)
  t.tap_text("从密码管理器填入")
  t.draw()
  assert_eq(@ui.fake_autofill_asks, ["registry.npmjs.org"])

  // A login for a different host is ignored
  @ui.fake_autofill_picks("evil.example", "bad", "wrong-secret")
  t.draw()
  t.draw()
  assert_true(t.find("允许（不保存）") is None)

  // Matching host fills the typed field, ends autofill, and approves via provider=typed
  @ui.fake_autofill_picks("registry.npmjs.org", "npm-bot", "npm_autofill_secret_77")
  t.draw()
  t.draw()
  assert_eq(@ui.fake_autofill_asks, ["registry.npmjs.org", ""])
  assert_true(t.find("允许（不保存）") is Some(_))
  t.tap_text("允许（不保存）")
  t.draw()
  let approved = named(calls, "password.approve")
  assert_eq(approved.length(), 1)
  assert_eq(text(Some(approved[0].params), "provider"), "typed")
  assert_eq(text(Some(approved[0].params), "matchedName"), "NPM Publish Token")
  assert_eq(text(Some(approved[0].params), "value"), "npm_autofill_secret_77")
  @ui.fake_autofill.val = false
  @ui.fake_autofill_asks.clear()
}

///|
test "external password card: disconnected card opens one-time typed fill and calls password.approve with provider=typed" {
  @ui.fake_autofill.val = false
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-passwords-disconnected")
  assert_true(t.find("用 1Password 查找") is None)
  assert_true(t.find("从密码管理器填入") is None)
  t.tap_text("这次手动填入")
  t.draw()
  assert_true(t.find("凭据值（支持粘贴）") is Some(_))
  // Disabled while the needed field is empty: tapping must not call password.approve
  t.tap_text("允许（不保存）")
  t.draw()
  assert_eq(named(calls, "password.approve").length(), 0)
  let (x, y) = t.find_last("凭据值（支持粘贴）").unwrap()
  t.tap(x, y + 28.0)
  t.type_text("npm_typed_once_42")
  t.frame()
  t.tap_text("允许（不保存）")
  t.draw()
  let approved = named(calls, "password.approve")
  assert_eq(approved.length(), 1)
  assert_eq(text(Some(approved[0].params), "provider"), "typed")
  assert_eq(text(Some(approved[0].params), "matchedName"), "NPM Publish Token")
  assert_eq(text(Some(approved[0].params), "value"), "npm_typed_once_42")
}
