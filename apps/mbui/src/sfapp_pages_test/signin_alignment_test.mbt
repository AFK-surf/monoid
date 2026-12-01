// A sign-in card's first action starts at its title when the buttons sit beside the choice, and fills the card's
// bottom corners cleanly with the second action on a narrow card with the choice aligned to the title above them. A
// code field over the buttons keeps both its ends and its words in line with theirs.

///|
test "a sign-in card's first action starts at its title on a wide card and fills the bottom symmetrically on a narrow card" {
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-signin", autofill=true)
  // On a narrow card, the two action pills fill the bottom symmetrically across both foot corners.
  let first = t.get(Button, label="用密码管理器登录").rect
  let second = t.get(Button, label="在画面中登录").rect
  assert_true((first.1 - second.1).abs() < 0.01, msg="narrow pills share one row: \{first.1}, \{second.1}")
  assert_true(second.0 > first.0 + first.2, msg="narrow pills do not overlap: \{first.0 + first.2}, \{second.0}")
  let card = t.drawn_glass().iter().find_first(fn(r) {
    r.0 <= first.0 && r.0 + r.2 >= second.0 + second.2 &&
    r.1 <= first.1 && r.1 + r.3 >= first.1 + first.3
  }).unwrap()
  let left = first.0 - card.0
  let right = card.0 + card.2 - second.0 - second.2
  assert_true((left - right).abs() < 0.01, msg="sign-in action insets: \{left}, \{right}")
  // On a wide card, the first action starts directly under the title, and the choice sits at the bottom-right corner.
  t.resize(960.0, 640.0)
  let (title_x, _, _, _) = t.rect_of("登录 github.com").unwrap()
  let (action_x, action_y, _, _) = t.rect_of("用密码管理器登录").unwrap()
  let (_, choice_y, _, _) = t.rect_of("登录后存入密钥库").unwrap()
  assert_true((action_x - title_x).abs() < 0.01, msg="title \{title_x}, action \{action_x}")
  assert_true((choice_y - action_y).abs() < 4.0, msg="wide choice sits on the action row: action_y \{action_y}, choice_y \{choice_y}")
}

///|
test "a sign-in card keeps its primary action at the bottom when the choice wraps" {
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-signin", autofill=true)
  let (title_x, _, _, _) = t.rect_of("登录 github.com").unwrap()
  let (action_x, action_y, _, _) = t.rect_of("用密码管理器登录").unwrap()
  let (choice_x, choice_y, _, _) = t.rect_of("登录后存入密钥库").unwrap()
  assert_true(choice_y < action_y, msg="the choice wraps above the primary action")
  assert_true((choice_x - title_x).abs() < 0.01, msg="title \{title_x}, choice \{choice_x}, action \{action_x}")
  let action = t.get(Button, label="用密码管理器登录").rect
  let choice = t.get(Button, label="登录后存入密钥库").rect
  assert_true(choice.1 + choice.3 <= action.1 + 0.01, msg="their touch targets do not overlap")
}

///|
test "the sign-in choice keeps its quiet foot-chooser look" {
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-signin", autofill=true)
  let primary = t.words().filter(fn(w) { w.0 == "用密码管理器登录" })[0]
  let choice = t.words().filter(fn(w) { w.0 == "登录后存入密钥库" })[0]
  let ground_at = fn(w : (String, Double, Double, Double, Double, Double)) {
    t.drawn_rect_corners().iter().find_first(fn(r) {
      r.0 <= w.1 && r.0 + r.2 >= w.1 + w.3 && r.1 <= w.2 && r.1 + r.3 >= w.2 + w.4 && r.3 <= 40.0
    })
  }
  assert_true(ground_at(primary) is Some(_))
  assert_true(ground_at(choice) is None, msg="the choice has no solid ground when it is not pointed at or open")
  let inks = t.drawn_glyphs().filter(fn(g) {
    g.0 >= choice.1 - 1.0 && g.0 <= choice.1 + choice.3 + 1.0 && g.1 >= choice.2 - 1.0 && g.1 <= choice.2 + choice.4 + 1.0
  }).map(fn(g) { g.2 })
  assert_true(!inks.is_empty() && inks.iter().all(fn(ink) { ink == @sf.theme().p.muted }), msg="choice ink \{Repr(inks)}")
}

///|
test "the wrapped sign-in choice opens and stays aligned after choosing" {
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-signin", autofill=true)
  t.click(Button, label="登录后存入密钥库")
  assert_true(t.find("不存入密钥库") is Some(_))
  t.tap_text("不存入密钥库")
  let (title_x, _, _, _) = t.rect_of("登录 github.com").unwrap()
  let (choice_x, _, _, _) = t.rect_of("不存入密钥库").unwrap()
  assert_true((choice_x - title_x).abs() < 0.01, msg="title \{title_x}, choice \{choice_x}")
}

///|
test "the sign-in choice's menu leaves the primary action visible" {
  let calls : Array[Made] = []
  let t = cards_core(calls, mode="chat-signin", autofill=true)
  let (ax, ay, aw, ah) = t.get(Button, label="用密码管理器登录").rect
  t.click(Button, label="登录后存入密钥库")
  let (mx, my, mw, mh) = t.get(Menu).rect
  assert_true(
    mx + mw <= ax || mx >= ax + aw || my + mh <= ay || my >= ay + ah,
    msg="menu (\{mx}, \{my}, \{mw}, \{mh}) covers primary action (\{ax}, \{ay}, \{aw}, \{ah})",
  )
}

///|
test "a sign-in code's field and action keep their words together at the title" {
  for platform in [0, 2] {
    let calls : Array[Made] = []
    let t = cards_core(calls, mode="chat-signin-code", platform~)
    let (title_x, _, _, _) = t.rect_of("登录 github.com").unwrap()
    let (action_x, _, _, _) = t.rect_of("继续").unwrap()
    let fields = t.words().filter(fn(w) { w.0 == "验证码" })
    assert_eq(fields.length(), 1)
    let field_x = fields[0].1
    assert_true((field_x - action_x).abs() < 0.01, msg="platform \{platform}: field \{field_x}, action \{action_x}")
    assert_true((field_x - title_x).abs() < 0.01, msg="platform \{platform}: title \{title_x}, field \{field_x}")
  }
}

///|
test "English sign-in actions wrap inside a narrow card and share a row when it fits" {
  new_run()
  let src = fixture("chat-signin")
  open_fixture_mode("chat-signin")
  let t = @ui.Tester::new(
    fn(c) { view(c, src) },
    tree=app_tree(src),
    w=393.0,
    h=851.0,
    platform=2,
    env=[("MBUI_LOCALE", "en")],
    begun=fn() { @ui.fake_autofill.val = true },
  )
  t.run_for(@ui.move_most_ms)
  for width in [393.0, 480.0, 360.0] {
    t.resize(width, 851.0)
    let primary = t.get(Button, label="Sign in with password manager").rect
    let screen = t.get(Button, label="Sign in on screen").rect
    if width == 480.0 {
      assert_true((primary.1 - screen.1).abs() < 0.01 && primary.0 + primary.2 <= screen.0)
    } else {
      assert_true(screen.1 + screen.3 <= primary.1, msg="primary action stays on the bottom row at \{width}")
    }
    for button in [primary, screen] {
      assert_true(button.0 >= 0.0 && button.0 + button.2 <= width, msg="button outside \{width}: \{Repr(button)}")
    }
  }
}
