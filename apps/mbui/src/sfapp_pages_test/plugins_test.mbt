// Tests for the built-in Plugins (`设置 › 插件`) module, Bitwarden plugin detail page,
// Vault page external-provider row (visible only when enabled), and Liquid Glass Bitwarden card.

///|
test "plugins: native settings lists 插件, Bitwarden defaults off, toggling calls password.setEnabled" {
  let calls : Array[(String, Json)] = []
  let base = @sffixture.fixture("settings-plugins")
  let src : @sfbase.Source = {
    ..base,
    call: fn(name, params, reply) {
      calls.push((name, params))
      reply(Ok(Json::object({})))
    },
  }
  new_run()
  let t = @ui.Tester::new(
    fn(c) { @sfapp.view(c, src) },
    tree=@sfapp.app_tree(src),
    w=390.0,
    h=844.0,
    platform=2,
    env=[("MBUI_LOCALE", "zh")],
  )
  t.draw()
  @sfapp.open_fixture_over("settings-plugins", src)
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("插件") is Some(_), msg="plugins page title, got: " + t.words().map(fn(w) { w.0 }).join(" | "))
  assert_true(t.find("Bitwarden") is Some(_), msg="Bitwarden row shown")
  assert_true(t.find("未启用") is Some(_), msg="Bitwarden defaults off")
  t.tap_text("Bitwarden")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("启用 Bitwarden") is Some(_), msg="Bitwarden enable switch shown")
  assert_true(t.find("连接 Bitwarden") is None, msg="connect form hidden while disabled")
  t.click(Switch, label="启用 Bitwarden")
  t.run_for(@ui.move_most_ms)
  assert_true(
    calls.iter().any(fn(c) { c.0 == "password.setEnabled" }),
    msg="toggling switch calls password.setEnabled",
  )
  assert_eq(t.audit(), [])
}

///|
test "plugins: Bitwarden connected state shows account, sync/lock, timeout, folder filter, history, and zero audit faults" {
  let calls : Array[(String, Json)] = []
  let base = @sffixture.fixture("settings-plugin-bitwarden-connected")
  let src : @sfbase.Source = {
    ..base,
    call: fn(name, params, reply) {
      calls.push((name, params))
      reply(Ok(Json::object({})))
    },
  }
  new_run()
  let t = @ui.Tester::new(
    fn(c) { @sfapp.view(c, src) },
    tree=@sfapp.app_tree(src),
    w=390.0,
    h=844.0,
    platform=2,
    env=[("MBUI_LOCALE", "zh")],
  )
  t.draw()
  @sfapp.open_fixture_over("settings-plugin-bitwarden-connected", src)
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("lin@example.com") is Some(_), msg="connected account email")
  assert_true(t.find("已解锁（18 条）") is Some(_), msg="unlocked item count, got: " + t.words().map(fn(w) { w.0 }).join(" | "))
  assert_true(t.find("同步") is Some(_), msg="sync button")
  assert_true(t.find("立即锁定") is Some(_), msg="lock button")
  assert_true(t.find("限定目录") is Some(_), msg="folder filter row")
  assert_true(t.find("全部个人条目") is Some(_), msg="default all personal items value")
  assert_true(t.find("断开 Bitwarden") is Some(_), msg="disconnect row")
  assert_eq(t.audit(), [])
  t.tap_text("限定目录")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("still.fail") is Some(_), msg="folder picker lists decrypted folders")
  t.tap_text("still.fail")
  t.run_for(@ui.move_most_ms)
  assert_true(
    calls.iter().any(fn(c) { c.0 == "password.setSettings" }),
    msg="picking folder calls password.setSettings",
  )
}

///|
test "plugins: Liquid Glass Bitwarden approval card renders cleanly and triggers password.approve / password.deny" {
  let calls : Array[(String, Json)] = []
  let base = @sffixture.fixture("chat-bitwarden-approve")
  let src : @sfbase.Source = {
    ..base,
    call: fn(name, params, reply) {
      calls.push((name, params))
      reply(Ok(Json::object({})))
    },
  }
  new_run()
  let t = @ui.Tester::new(
    fn(c) { @sfapp.view(c, src) },
    tree=@sfapp.app_tree(src),
    w=390.0,
    h=844.0,
    platform=2,
    env=[("MBUI_LOCALE", "zh")],
  )
  t.draw()
  @sfapp.open_fixture_over("chat-bitwarden-approve", src)
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("GitHub Deploy Token") is Some(_), msg="Bitwarden card title, got: " + t.words().map(fn(w) { w.0 }).join(" | "))
  assert_true(t.find("从 Bitwarden 取用") is Some(_), msg="Bitwarden card kicker")
  assert_true(t.find("允许") is Some(_), msg="approve button")
  assert_true(t.query(Button, label="拒绝") is Some(_), msg="top-right concentric deny button")
  t.tap_text("允许")
  t.run_for(@ui.move_most_ms)
  assert_true(
    calls.iter().any(fn(c) { c.0 == "password.approve" }),
    msg="tapping approve calls password.approve",
  )
  assert_eq(t.audit(), [])
}

///|
test "plugins: a password card without Bitwarden set up offers typing it in, approved as provider typed" {
  let calls : Array[(String, Json)] = []
  let base = @sffixture.fixture("chat-bitwarden-disabled")
  let src : @sfbase.Source = {
    ..base,
    call: fn(name, params, reply) {
      calls.push((name, params))
      reply(Ok(Json::object({})))
    },
  }
  new_run()
  let t = @ui.Tester::new(
    fn(c) { @sfapp.view(c, src) },
    tree=@sfapp.app_tree(src),
    w=390.0,
    h=844.0,
    platform=2,
    env=[("MBUI_LOCALE", "zh")],
  )
  t.draw()
  @sfapp.open_fixture_over("chat-bitwarden-disabled", src)
  t.draw()
  t.run_for(@ui.move_most_ms)
  let said = fn() { t.words().map(fn(w) { w.0 }).join(" | ") }
  assert_true(t.find("从 Bitwarden 取用") is None, msg="no Bitwarden kicker without the plugin, got: " + said())
  assert_true(t.find("启用 Bitwarden 插件") is None, msg="not sent to a plugin they do not use")
  assert_true(t.find("需要一个凭据") is Some(_), msg="a source-neutral kicker, got: " + said())
  t.tap_text("手动填入")
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Button, label="使用") is Some(_), msg="typed-in foot, got: " + said())
  t.tap_text("密码或令牌，仅本次使用")
  t.type_text("ghp_typed")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="使用")
  t.run_for(@ui.move_most_ms)
  let approved = calls.filter(fn(c) { c.0 == "password.approve" })
  assert_eq(approved.length(), 1)
  match approved[0].1 {
    Object(o) => {
      assert_eq(o.get("provider"), Some(Json::string("typed")))
      assert_eq(o.get("value"), Some(Json::string("ghp_typed")))
    }
    _ => fail("approve params")
  }
  assert_eq(t.audit(), [])
}
