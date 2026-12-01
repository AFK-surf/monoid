// 账号 (account.mbt) alone, at each width, with a finger and with a mouse: who is signed in, where, another added;
// its picture changed; signing out and deleting asked first.

///|
test "账号, at each width and with either hand: who it is, where it is signed in, another to add; deleting asked first" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Me, w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("lin@example.com") is Some(_), msg=at)
    assert_true(t.find("Google 账号") is Some(_), msg=at)
    assert_true(t.find("Chrome · macOS") is Some(_), msg=at)
    assert_true(t.find("登录另一个账号") is Some(_), msg=at)
    assert_false(@sf.presenting(), msg=at)
    scrolled_to(t, w, "注销")
    let (x, y) = t.find_last("注销").unwrap()
    t.tap(x, y)
    t.frame()
    assert_true(@sf.presenting(), msg=at)
    assert_true(t.find("注销后无法恢复") is Some(_), msg=at)
  }
}

///|
/// The fixture's account (lin@example.com, sub u1) signed in with Apple: its sub as Apple's sign-in makes it (apple_…).
fn apple_signed_in(s : Source) -> Source {
  let apple = fn(a : Json) -> Json {
    match a {
      Object(m) if m.get("sub") is Some(String("u1")) => {
        let o = m.copy()
        o["sub"] = Json::string("apple_001234.abcd")
        Json::object(o)
      }
      _ => a
    }
  }
  {
    ..s,
    topic_read: fn(name, params) {
      let got = s.topic(name, params).get().snapshot()
      match got.value {
        Some(Array(accounts)) if name == "accounts" => { ..got, value: Some(Json::array(accounts.map(apple))) }
        Some(Array(entries)) if name == "workspaces" =>
          {
            ..got,
            value: Some(
              Json::array(
                entries.map(fn(e) {
                  match e {
                    Object(m) => {
                      let o = m.copy()
                      if m.get("account") is Some(acc) {
                        o["account"] = apple(acc)
                      }
                      Json::object(o)
                    }
                    _ => e
                  }
                }),
              ),
            ),
          }
        _ => got
      }
    },
  }
}

///|
test "账号 signed in with Apple, at each width and with either hand: Apple 账号, not Google's" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Me, w, platform~, over=apple_signed_in)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("lin@example.com") is Some(_), msg=at)
    assert_true(t.find("Apple 账号") is Some(_), msg=at)
    assert_true(t.find("Google 账号") is None, msg=at)
  }
}

///|
/// 账号 over the made-up core, its account's `workspaces` entry saying it shows a picture of its own where `own`, the
/// calls made of the core kept in `calls` (`account.*` answered at once), `others` signed in on this device as well.
fn own_picture_tester(
  w : Double,
  platform : Int,
  own : Bool,
  calls : Array[(String, Json)],
  others? : Array[Json] = [],
) -> @ui.Tester {
  setting_tester(Me, w, platform~, over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        let got = s.topic(name, params).get().snapshot()
        match got.value {
          Some(Array(accounts)) if name == "accounts" => { ..got, value: Some(Json::array(accounts + others)) }
          Some(Array(entries)) if name == "workspaces" && own =>
            {
              ..got,
              value: Some(
                Json::array(
                  entries.map(fn(e) {
                    match e {
                      Object(m) => {
                        let o = m.copy()
                        o["ownPicture"] = Json::boolean(true)
                        Json::object(o)
                      }
                      _ => e
                    }
                  }),
                ),
              ),
            }
          _ => got
        }
      },
      call: fn(name, params, done) {
        calls.push((name, params))
        if name.has_prefix("account.") {
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
}

///|
test "账号's picture, at each width and with either hand: its face pressed asks the system's photos at once, one picked made its face and put up; no rows of their own for it" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let calls : Array[(String, Json)] = []
    let t = own_picture_tester(w, platform, false, calls)
    assert_true(t.find("更换头像") is None, msg=at)
    assert_true(t.find("恢复默认头像") is None, msg=at)
    // pressed: the system's photo picker asked; called off, nothing put up
    t.picks([])
    t.click(Button, label="更换头像")
    t.frame()
    assert_false(@sf.presenting(), msg=at)
    assert_eq(t.pick_asks().length(), 1, msg=at)
    assert_true(t.pick_asks()[0] == Photos, msg=at)
    assert_true(calls.iter().all(fn(c) { !c.0.has_prefix("account.") }), msg=at)
    // pressed again, a picture picked: read, made its face and put up as its own
    t.picks([("face.jpg", b"\xFF\xD8\xFF\xE0")])
    t.click(Button, label="更换头像")
    t.frame()
    assert_eq(t.pick_asks().length(), 2, msg=at)
    let put = calls.filter(fn(c) { c.0 == "account.setPicture" })
    assert_eq(put.length(), 1, msg=at)
    assert_eq(@sfbase.text(Some(put[0].1), "account"), "u1", msg=at)
    assert_true(@sfbase.text(Some(put[0].1), "picture").has_prefix("data:image/jpeg;base64,"), msg=at)
    assert_eq(@sfbase.toast_words(), "已更换头像", msg=at)
  }
}

///|
test "账号's picture of its own, at each width and with either hand: its face pressed offers another or its sign-in's again" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let calls : Array[(String, Json)] = []
    let t = own_picture_tester(w, platform, true, calls)
    assert_true(t.find("恢复默认头像") is None, msg=at)
    t.click(Button, label="更换头像")
    t.frame()
    assert_true(@sf.presenting(), msg=at)
    assert_eq(t.pick_asks().length(), 0, msg=at)
    assert_true(t.find("更换头像") is Some(_), msg=at)
    let (x, y) = t.find("恢复默认头像").unwrap()
    t.tap(x, y)
    t.frame()
    let removed = calls.filter(fn(c) { c.0 == "account.removePicture" })
    assert_eq(removed.length(), 1, msg=at)
    assert_eq(@sfbase.text(Some(removed[0].1), "account"), "u1", msg=at)
    assert_eq(@sfbase.toast_words(), "已恢复默认头像", msg=at)
    assert_eq(t.pick_asks().length(), 0, msg=at)
  }
}

///|
test "账号's other accounts, at each width and with either hand: each one's face pressed changes its own picture" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let calls : Array[(String, Json)] = []
    let t = own_picture_tester(w, platform, false, calls, others=[{ "sub": "u2", "email": "lin@work.example", "name": "" }])
    let faces = t.all(Button, label="更换头像")
    assert_eq(faces.length(), 2, msg=at)
    t.picks([("face.jpg", b"\xFF\xD8\xFF\xE0")])
    let (x, y, fw, fh) = faces[1].rect
    t.tap(x + fw / 2.0, y + fh / 2.0)
    t.frame()
    assert_eq(t.pick_asks().length(), 1, msg=at)
    let put = calls.filter(fn(c) { c.0 == "account.setPicture" })
    assert_eq(put.length(), 1, msg=at)
    assert_eq(@sfbase.text(Some(put[0].1), "account"), "u2", msg=at)
    assert_eq(@sfbase.toast_words(), "已更换头像", msg=at)
  }
}

///|
test "账号's devices, narrow: this one's 当前 whole on its line beside a name too long for it, the name cut short" {
  for platform in [2, 0] {
    let at = "platform \{platform}"
    let t = setting_tester(Me, 360.0, platform~, over=fn(s) {
      {
        ..s,
        topic_read: fn(name, params) {
          let got = s.topic(name, params).get().snapshot()
          match got.value {
            Some(Array(list)) if name == "loginSessions" => {
              let long = list.map(fn(d) {
                match d {
                  Object(m) if m.get("current") == Some(Json::boolean(true)) => {
                    let o = m.copy()
                    o["name"] = Json::string("youdid.wtf Android · OPPO PLP110 · Android 15")
                    Json::object(o)
                  }
                  _ => d
                }
              })
              { ..got, value: Some(Json::array(long)) }
            }
            _ => got
          }
        },
      }
    })
    scrolled_to(t, 360.0, "当前")
    // (one line of it, as high as one line of the rows' own small words: wrapped, 当 over 前, it was 36)
    let (_, _, _, pill_h) = t.rect_of("当前").unwrap()
    let (_, _, _, note_h) = t.rect_of("Chrome · macOS").unwrap()
    assert_true(pill_h <= note_h, msg="\{at}: 当前 \{pill_h} high")
  }
}

///|
test "账号's 退出登录 in its first row's end keeps the corner rule at each width and with either hand, lit too (a tablet's wide page under a finger: by the row's side, not moved)" {
  for case in page_cases + [(1194.0, 2)] {
    let (w, platform) = case
    let t = setting_tester(Me, w, platform~, h=834.0)
    let at = "\{w} platform \{platform}"
    assert_eq(t.corner_faults(), [], msg=at)
    assert_eq(t.lit_all_faults().filter(fn(f) { f.contains("退出登录") }), [], msg=at)
  }
}

///|
test "账号's Git 提交署名: shows own identity, outdated station notice, sync error + first-line Retry, edit/clear/validation branches, and never other members" {
  // Unit checks for Unicode whitespace & single-line helpers
  assert_false(git_identity_valid_email("lin\u{00A0}@example.com"), msg="rejects NBSP inside email")
  assert_false(git_identity_valid_email("lin@exam\u{3000}ple.com"), msg="rejects ideographic space inside email")
  assert_true(git_identity_valid_email("\u{00A0}lin@example.com\u{3000}"), msg="trims surrounding Unicode whitespace")
  assert_false(git_identity_single_line("Lin\nDev"), msg="rejects newline in name")
  assert_false(git_identity_single_line("a".repeat(257)), msg="rejects >256 char name")
  assert_true(git_identity_single_line("a".repeat(256)), msg="allows 256 char name")

  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let calls : Array[(String, Json)] = []
    let gi_name : @signals.Signal[String] = @signals.signal("Lin")
    let gi_email : @signals.Signal[String] = @signals.signal("lin@example.com")
    let gi_outdated : @signals.Signal[Array[String]] = @signals.signal(["Maple"])
    let gi_error : @signals.Signal[String] = @signals.signal("")
    let set_err : Ref[String] = Ref("")

    let t = setting_tester(Me, w, platform~, h=900.0, over=fn(s) {
      {
        ..s,
        topic_read: fn(name, params) {
          let got = s.topic(name, params).get().snapshot()
          if name == "accounts" {
            let gi = obj([
              ("gitName", str(gi_name.get())),
              ("gitEmail", str(gi_email.get())),
              ("outdated", Json::array(gi_outdated.get().map(str))),
              ("error", str(gi_error.get())),
              ("seq", Json::number(1.0)),
            ])
            {
              ..got,
              value: Some(Json::array([obj([("sub", str("u1")), ("email", str("lin@example.com")), ("name", str("林")), ("gitIdentity", gi)])])),
            }
          } else {
            got
          }
        },
        call: fn(name, params, done) {
          calls.push((name, params))
          match name {
            "gitIdentity.setMine" =>
              if set_err.val != "" {
                done(Err(obj([("message", str(set_err.val))])))
              } else {
                gi_name.set(text(Some(params), "gitName"))
                gi_email.set(text(Some(params), "gitEmail"))
                gi_error.set("")
                done(Ok(obj([("ok", Json::boolean(true)), ("seq", Json::number(2.0))])))
              }
            "gitIdentity.clearMine" => {
              gi_name.set("")
              gi_email.set("")
              gi_error.set("")
              done(Ok(obj([("ok", Json::boolean(true)), ("seq", Json::number(2.0))])))
            }
            "gitIdentity.retry" => {
              gi_error.set("")
              done(Ok(obj([("ok", Json::boolean(true)), ("seq", Json::number(2.0))])))
            }
            _ => (s.call)(name, params, done)
          }
        },
      }
    })
    t.run_for(@ui.move_most_ms)

    // 1. Shows own item + outdated station notice; no "添加成员" anywhere
    assert_true(t.find("Git 提交署名") is Some(_), msg="item title: \{at}")
    assert_true(t.find("Lin <lin@example.com>") is Some(_), msg="own identity summary: \{at}")
    assert_true(t.find("Maple 版本较旧，需更新 station 后才能同步 Git 提交署名") is Some(_), msg="outdated station named: \{at}")
    assert_true(t.find("添加成员") is None, msg="no Add member button: \{at}")
    assert_eq(t.audit(), [], msg="configured + outdated audit: \{at} " + t.audit().join("; "))
    assert_eq(t.corner_faults(), [], msg="configured corners: \{at} " + t.corner_faults().join("; "))
    assert_eq(t.contrast_faults(), [], msg="configured contrast: \{at} " + t.contrast_faults().join("; "))

    // 2. Visible multi-line sync error + first-line aligned Retry button
    gi_error.set("Failed to reach station git-identities endpoint after retrying gateway connection across all configured fallback relays and direct mesh routes")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("重试") is Some(_), msg="sync error shows Retry: \{at}")
    assert_eq(t.first_line_faults(), [], msg="multi-line error first-line alignment: \{at} " + t.first_line_faults().join("; "))
    assert_eq(t.audit(), [], msg="sync error audit: \{at} " + t.audit().join("; "))
    t.click(Button, label="重试")
    t.run_for(@ui.move_most_ms)
    assert_true(calls.iter().any(fn(c) { c.0 == "gitIdentity.retry" && text(Some(c.1), "account") == "u1" }), msg="retry called: \{at}")
    assert_true(t.find("重试") is None, msg="error cleared after retry: \{at}")

    // 3. Edit dialog: no member-email field, light & dark audits, saves cleanly
    t.click(Link, label="Git 提交署名")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("设置 Git 提交署名") is Some(_), msg="dialog title: \{at}")
    assert_true(t.find("成员邮箱") is None, msg="no member email field: \{at}")
    assert_true(t.find("清除") is Some(_), msg="clear button when configured: \{at}")
    assert_eq(t.audit(), [], msg="edit dialog light audit: \{at} " + t.audit().join("; "))
    assert_eq(t.corner_faults(), [], msg="edit dialog corners: \{at} " + t.corner_faults().join("; "))
    assert_eq(t.contrast_faults(), [], msg="edit dialog light contrast: \{at} " + t.contrast_faults().join("; "))

    // 3a. Dark mode dialog contrast/audit + email validation message ("请填写 name@example.com 这样的邮箱")
    @sf.set_dark(Some(true))
    t.draw()
    t.click(TextField, label="Git 邮箱 (user.email)")
    t.type_text("\u{3000}bad")
    t.click(Button, label="保存")
    t.draw()
    assert_true(t.find("请填写 name@example.com 这样的邮箱") is Some(_), msg="actionable email error: \{at}")
    let dark_audit = t.audit()
    let dark_corners = t.corner_faults()
    let dark_contrast = t.contrast_faults()
    t.key_named("esc") |> ignore
    t.run_for(@ui.move_most_ms)
    @sf.set_dark(None)
    t.draw()
    assert_eq(dark_audit, [], msg="edit dialog dark audit: \{at} " + dark_audit.join("; "))
    assert_eq(dark_corners, [], msg="edit dialog dark corners: \{at} " + dark_corners.join("; "))
    assert_eq(dark_contrast, [], msg="edit dialog dark contrast: \{at} " + dark_contrast.join("; "))

    // 3b. Bad name (>256 chars) reports name error, NOT email error
    t.click(Link, label="Git 提交署名")
    t.run_for(@ui.move_most_ms)
    t.click(TextField, label="Git 姓名 (user.name)")
    t.type_text("n".repeat(257))
    t.click(Button, label="保存")
    t.draw()
    assert_true(t.find("Git 姓名需为单行，且不超过 256 个字符") is Some(_), msg="bad name message: \{at}")
    assert_true(t.find("请填写 name@example.com 这样的邮箱") is None, msg="does not blame email for bad name: \{at}")
    t.key_named("esc") |> ignore
    t.run_for(@ui.move_most_ms)

    // 3c. Server error echoed inline in dialog
    set_err.val = "station rejected git identity update"
    t.click(Link, label="Git 提交署名")
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="保存")
    t.draw()
    assert_true(t.find("station rejected git identity update") is Some(_), msg="server error echoed: \{at}")
    assert_eq(t.audit(), [], msg="server error dialog audit: \{at} " + t.audit().join("; "))
    t.key_named("esc") |> ignore
    t.run_for(@ui.move_most_ms)
    set_err.val = ""

    // 4. Clear via confirm dialog -> unset summary shown, reopening dialog has NO Clear button and empty save reports valueRequired
    t.click(Link, label="Git 提交署名")
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="清除")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("清除 Git 提交署名") is Some(_), msg="clear confirm shown: \{at}")
    let clears = t.all(Button, label="清除")
    let (cx, cy, cw, ch) = clears[clears.length() - 1].rect
    t.tap(cx + cw / 2.0, cy + ch / 2.0)
    t.run_for(@ui.move_most_ms)
    assert_true(calls.iter().any(fn(c) { c.0 == "gitIdentity.clearMine" && text(Some(c.1), "account") == "u1" }), msg="clearMine called: \{at}")
    assert_true(t.find("未设置 · 使用各 station 默认 git 配置") is Some(_), msg="unset summary shown: \{at}")

    t.click(Link, label="Git 提交署名")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("清除") is None, msg="no Clear button when unset: \{at}")
    t.click(Button, label="保存")
    t.draw()
    assert_true(t.find("请至少填写 Git 姓名或 Git 邮箱") is Some(_), msg="empty submit requires name or email: \{at}")
    t.key_named("esc") |> ignore
    t.run_for(@ui.move_most_ms)
  }
}
