// The splash says that the app waits, and for what, a second after the app's first splash (splash_label_ms): set at
// that moment by what lives through the app's states (splash_begin), so the app's state changing meanwhile keeps the
// moment, and it is said waited as that moment comes, a frame drawn or not; before it the ground alone. A failure says
// so at once.

///|
/// The home fixture, its accounts not read till `accounts` says (a signal, told as it changes, as the core's answer
/// is), its workspaces never read: the app starting, then signed in with no workspace in view yet, the splash saying
/// it reads them.
fn splash_src(accounts : @signals.Signal[Bool]) -> Source {
  let base = fixture("home")
  {
    ..base,
    topic_read: fn(name, params) {
      if name == "workspaces" {
        { value: None, error: None, version: 0 }
      } else if name == "accounts" {
        if accounts.get() {
          { ..base.topic(name, params).get().snapshot(), version: 1 }
        } else {
          { value: None, error: None, version: 0 }
        }
      } else {
        base.topic(name, params).get().snapshot()
      }
    },
  }
}

///|
/// A moment either side of the splash's second (splash_label_ms), and when the accounts come meanwhile.
let splash_side : Double = 50.0

///|
let accounts_come : Double = splash_label_ms - 400.0

///|
/// Whether the splash says it reads the workspaces (signed in, none in view yet).
fn reads_workspaces(t : @ui.Tester) -> Bool {
  t.find(tr("android-misc.workspaces.loading")) is Some(_)
}

///|
test "the splash's words a second after the app's first splash, the accounts read 400 before it meanwhile: the ground alone just before, the workspaces' words just after, the window shown once then" {
  for w in [390.0, 1280.0] {
    new_run()
    let accounts = @signals.signal(false, same=fn(a, b) { a == b })
    let src = splash_src(accounts)
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h=800.0, platform=2)
    let t0 = t.time()
    t.run_for(accounts_come)
    let starting = app_is(src) == Starting && frame_bare.val
    accounts.set(true)
    t.frame()
    t.run_for(t0 + splash_label_ms - splash_side - t.time())
    let before = (frame_bare.val, reads_workspaces(t), t.window_shows())
    t.run_for(t0 + splash_label_ms + splash_side - t.time())
    let after = (frame_bare.val, reads_workspaces(t), t.window_shows())
    // (the window held shown once, as the words come: not for the ground alone)
    assert_eq((starting, before, after), (true, (true, false, 0), (false, true, 1)), msg="at \{w}")
  }
}

///|
test "signed in from the start, the workspaces not read: the ground alone just before the second, their words just after" {
  new_run()
  let accounts = @signals.signal(true, same=fn(a, b) { a == b })
  let src = splash_src(accounts)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=800.0, platform=2)
  let t0 = t.time()
  t.run_for(splash_label_ms - splash_side)
  let bare = frame_bare.val && !reads_workspaces(t)
  t.run_for(t0 + splash_label_ms + splash_side - t.time())
  assert_eq((app_is(src) == SignedIn, bare, !frame_bare.val && reads_workspaces(t)), (true, true, true))
}

///|
test "the splash's second come with no frame drawn: said waited as it comes (an input then brings the tree to it), the frame after it shows the words and the window" {
  new_run()
  let src = splash_src(@signals.signal(false, same=fn(a, b) { a == b }))
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=800.0, platform=2)
  let t0 = t.time()
  t.run_for(splash_label_ms - splash_side)
  let before = (splash_waited.get(), t.window_shows())
  // (a touch on the bare ground past the second, as the host hands it on: nothing of a page under it, no frame drawn)
  let at = t0 + splash_label_ms + splash_side
  // (the host's clock there, no frame drawn)
  t.advance(at - t.time())
  t.touch_at(0, 200.0, 400.0, at)
  t.touch_at(2, 200.0, 400.0, at)
  let waited = splash_waited.get()
  t.frame()
  assert_eq(
    (before, waited, !frame_bare.val, t.window_shows(), t.built_why().contains("set again as it was built")),
    ((false, 0), true, true, 1, false),
  )
}

///|
test "the core failed: said at once, the ground not alone from the first frame" {
  new_run()
  let base = fixture("home")
  let src : Source = { ..base, fatal: fn() { Some("still.fail's core stopped") } }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=800.0, platform=2)
  t.frame()
  assert_eq((app_is(src) == Failed, !frame_bare.val, t.find("still.fail's core stopped") is Some(_)), (true, true, true))
}

///|
test "a run let go while its splash waits: what kept its moment let go with it; the next run, from the same moment, waits a second of its own past the first's" {
  new_run()
  let first = splash_src(@signals.signal(false, same=fn(a, b) { a == b }))
  let t1 = @ui.Tester::new(fn(c) { view(c, first) }, tree=app_tree(first), w=390.0, h=800.0, platform=2)
  let t1_0 = t1.time()
  t1.run_for(accounts_come)
  let owner = splash_owner.val
  let ended = t1.time()
  new_run()
  // (let go with the run: read before the next run's Tester is made, which lets go of what it finds too)
  let gone = match owner {
    Some(o) => !o.alive()
    None => false
  }
  let src = splash_src(@signals.signal(false, same=fn(a, b) { a == b }))
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=800.0, platform=2, time=ended)
  let t2_0 = t.time()
  // (past where the first run's second ended, the next's not yet)
  t.run_for(t1_0 + splash_label_ms + splash_side - t.time())
  let past_first = (splash_waited.get(), frame_bare.val)
  t.run_for(t2_0 + splash_label_ms + splash_side - t.time())
  assert_eq((gone, past_first, splash_waited.get(), !frame_bare.val), (true, (false, true), true, true))
}

///|
test "splash_from is recorded at the first sized frame rather than during set_view_app tree construction" {
  new_run()
  let src = splash_src(@signals.signal(false, same=fn(a, b) { a == b }))
  let start = 100.0
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0, time=start)
  let t0 = t.time()
  assert_true(t0 > start, msg="first frame advances past construction time")
  assert_eq(splash_from.val, t0, msg="splash_from should equal first sized frame time \{t0}, not construction time \{start}")
}

///|
test "cold-start auth handshake leaves app_tree reactive so accounts transitions off Starting" {
  new_run()
  let client = @core.Client::new(fn(_) {  })
  client.sensitive(@sfbase.topic_policy_sensitive)
  client.device_global(@sfbase.topic_policy_device_global)
  let src = signal_client_source(client)
  let unsub = client.on_auth_boundary(fn(scope) {
    @sfbase.invalidate_auth_scope(src, fn(name, params) {
      @core.topic_matches_scope_params(name, params, scope)
    })
  })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  assert_true(app_is(src) == Starting)
  assert_eq(@ui.journal_shown(), "Starting")
  let acc_id = client.peek_topic("accounts").unwrap().id
  // First-handshake `{ id: 0, auth }` snapshot emitted by production Core before deferred topic values
  client.receive_json({
    "id": 0,
    "auth": {
      "conn": 1795765092123456.0,
      "global": 1,
      "aggregate": 1,
      "vaultGlobal": 1,
      "scopes": {},
      "vaults": {},
    },
  })
  // Empty accounts -> must transition off Starting to SignedOut ("Sign in")
  client.receive_json({
    "id": Json::number(acc_id.to_double()),
    "value": [],
    "conn": 1795765092123456.0,
    "authGen": 1,
  })
  t.frame()
  assert_true(app_is(src) == SignedOut, msg="accounts=[] after first auth handshake must leave Starting")
  assert_eq(@ui.journal_shown(), "Sign in", msg="app_tree journal must update from Starting to Sign in")
  // Subsequent Global auth boundary (sign-in -> sign-out) must also keep app_tree reactive
  client.receive_json({
    "id": 0,
    "auth": { "conn": 1795765092123456.0, "global": 2, "aggregate": 2 },
  })
  client.receive_json({
    "id": Json::number(acc_id.to_double()),
    "value": [{ "sub": "u1", "email": "a@example.com", "name": "Alice" }],
    "conn": 1795765092123456.0,
    "authGen": 2,
  })
  t.frame()
  assert_true(app_is(src) == SignedIn, msg="signed-in accounts after global auth boundary must reach SignedIn")
  client.receive_json({
    "id": 0,
    "auth": { "conn": 1795765092123456.0, "global": 3, "aggregate": 3 },
  })
  client.receive_json({
    "id": Json::number(acc_id.to_double()),
    "value": [],
    "conn": 1795765092123456.0,
    "authGen": 3,
  })
  t.frame()
  assert_true(app_is(src) == SignedOut, msg="sign-out after global auth boundary must return to SignedOut")
  assert_eq(@ui.journal_shown(), "Sign in")
  unsub()
}

///|
test "D4: Android splash mark gathers and scales up centered from t=0 while loading, rests at 56*launch_rest_scale past 1s with label >=16pt below, and stays exact 56x56 on Failed" {
  let mark_box = fn() {
    @ui.view_tree().unwrap().drawn().iter().find_first(fn(d) { d.w >= 45.0 && d.w <= 320.0 && d.h >= 45.0 && d.h <= 320.0 })
  }
  let (win_w, win_h) = (390.0, 844.0)
  let (cx, cy) = ((win_w - 56.0) / 2.0, (win_h - 56.0) / 2.0)
  let rest_side = 56.0 * launch_rest_scale
  let (cx_rest, cy_rest) = ((win_w - rest_side) / 2.0, (win_h - rest_side) / 2.0)

  // 1) Android (platform=2) Starting: frame 0 exact (cx, cy, 56, 56); animates smoothly from t=0 during Starting
  new_run()
  let accounts = @signals.signal(false, same=fn(a, b) { a == b })
  let src_and = splash_src(accounts)
  let t_and = @ui.Tester::new(fn(c) { view(c, src_and) }, tree=app_tree(src_and), w=win_w, h=win_h, platform=2)
  let m0 = mark_box().unwrap()
  assert_eq((m0.x, m0.y, m0.w, m0.h), (cx, cy, 56.0, 56.0), msg="frame-0 mark must match Android system splash exactly")
  t_and.run_for(launch_intro_ms * 0.10)
  let m_gather = mark_box().unwrap()
  assert_true(m_gather.w < 50.0, msg="Starting frame must already gather (<50pt) from t=0: w=\{m_gather.w}")
  t_and.run_for(launch_intro_ms * 0.35)
  let m_grow = mark_box().unwrap()
  assert_true(m_grow.w > 180.0, msg="Starting frame must keep growing continuously (>180pt) before SignedIn: w=\{m_grow.w}")
  assert_true((m_grow.x + m_grow.w / 2.0 - win_w / 2.0).abs() < 0.5, msg="grown mark must stay horizontally centered")
  accounts.set(true)
  t_and.frame()
  assert_true(frame_bare.val, msg="Android frame_bare stays true before splash_label_ms")
  assert_false(splash_waited.get())
  assert_false(reads_workspaces(t_and), msg="progress/label hidden before splash_label_ms")

  // 2) Past 1s (splash_waited=true): one-shot scale-up settled at exact centered rest_side with status label >=16pt below
  t_and.run_for(splash_label_ms)
  assert_true(splash_waited.get())
  assert_true(reads_workspaces(t_and), msg="label shown after splash_label_ms")
  let m_late = mark_box().unwrap()
  assert_true(
    (m_late.x - cx_rest).abs() < 0.01 &&
    (m_late.y - cy_rest).abs() < 0.01 &&
    (m_late.w - rest_side).abs() < 0.01 &&
    (m_late.h - rest_side).abs() < 0.01,
    msg="mark must rest at exact centered \{rest_side} after one-shot scale-up: got (\{m_late.x}, \{m_late.y}, \{m_late.w}, \{m_late.h})",
  )
  assert_false(
    @ui.view_tree().unwrap().drawn().iter().any(fn(d) { d.w == 120.0 }),
    msg="splash must not draw a progress bar",
  )
  let wait_label = t_and.words().iter().find_first(fn(w) { w.0.contains("workspace") }).unwrap()
  let wait_gap = wait_label.2 - (m_late.y + m_late.h)
  assert_true(wait_gap >= 16.0 && wait_gap <= 24.0, msg="waiting label top must sit ~16pt below grown mark bottom, got \{wait_gap}")

  // 3) Failed frame 0: error text appears >=16pt below mark with 0.0 shift to mark y
  new_run()
  let base = fixture("home")
  let src_fail : Source = { ..base, fatal: fn() { Some("still.fail's core stopped") } }
  let t_fail = @ui.Tester::new(fn(c) { view(c, src_fail) }, tree=app_tree(src_fail), w=win_w, h=win_h, platform=2)
  t_fail.frame()
  assert_true(t_fail.find("still.fail's core stopped") is Some(_))
  let m_fail = mark_box().unwrap()
  assert_eq((m_fail.x, m_fail.y, m_fail.w, m_fail.h), (cx, cy, 56.0, 56.0), msg="mark must stay centered 56x56 on Failed frame 0")
  let fail_label = t_fail.words().iter().find_first(fn(w) { w.0.contains("still.fail's core stopped") }).unwrap()
  let fail_gap = fail_label.2 - (m_fail.y + m_fail.h)
  assert_true(fail_gap >= 16.0, msg="Failed text top must sit >=16pt below mark bottom, got \{fail_gap}")

  // 4) Desktop (platform=0): unchanged — ground alone before splash_label_ms
  new_run()
  let src_desk = splash_src(@signals.signal(false, same=fn(a, b) { a == b }))
  let t_desk = @ui.Tester::new(fn(c) { view(c, src_desk) }, tree=app_tree(src_desk), w=1280.0, h=800.0, platform=0)
  t_desk.run_for(splash_side)
  assert_true(frame_bare.val)
  assert_eq(t_desk.drawn_shapes().length(), 0, msg="Desktop splash draws no shapes before splash_label_ms")
}
