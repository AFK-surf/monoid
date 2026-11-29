// End-to-end mbui card tests for 1Password (`op` via FakeHost) and one-time `typed` fill.

///|
test "external password card: 1Password matched item reads via op and calls password.approve" {
  let calls : Array[Made] = []
  let t = cards_core(
    calls,
    mode="chat-passwords-1password",
    op=Some(fn(args) {
      if args.length() >= 3 && args[0] == "item" && args[1] == "get" && args[2] == "op-item-9" {
        (0, "{\"id\":\"op-item-9\",\"fields\":[{\"id\":\"credential\",\"type\":\"CONCEALED\",\"value\":\"npm_op_secret_123\"}]}", "")
      } else {
        (1, "", "unexpected op args")
      }
    }),
  )
  assert_true(t.find("NPM Publish Token（1Password）") is Some(_))
  t.tap_text("允许（来自 1Password）")
  t.draw()
  t.draw()
  let approved = named(calls, "password.approve")
  assert_eq(approved.length(), 1)
  assert_eq(text(Some(approved[0].params), "provider"), "1password")
  assert_eq(text(Some(approved[0].params), "matchedName"), "NPM Publish Token")
  assert_eq(text(Some(approved[0].params), "value"), "npm_op_secret_123")
}

///|
test "external password card: disconnected card opens one-time typed fill and calls password.approve with provider=typed" {
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-passwords-disconnected")
  t.tap_text("这次手动填入")
  t.draw()
  assert_true(t.find("凭据值（支持粘贴）") is Some(_))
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
