// Verification for wide-sidebar quota & station alignment (`places_side_node.mbt`):
// - `profiles_side_node` room_w matches laid-out `nav_quota_compact_node` width across Side, Tape, and touch
// - Per-provider-group aligned quota columns (`5h`, `周`/`W`, `月`/`M`, `Fable`), missing-leading-window placeholders,
//   pooled multi-row alignment, zh/en mark localization, and narrow `side_min=180pt` / 1.3x audit cleanliness
// - `stations_side_node` aligned CPU / Memory / Disk / Network columns matching small-screen `stations_list.mbt`,
//   constant online/offline 2-line height, and graceful `side_min=180pt` / 1.3x degradation with 0 audit faults.

///|
fn profiles_side_room_w_data() -> Json {
  {
    "items": [
      {
        "key": "st1/cc",
        "station": "st1",
        "group": "claude",
        "groupTitle": "Claude",
        "title": "Claude 主账号",
        "usable": true,
        "profile": {
          "id": "cc",
          "name": "Claude 主账号",
          "runtime": "claude",
          "planText": "Max",
          "access": { "kind": "subscription" },
          "quota": {
            "state": "ok",
            "windows": [
              { "label": "5 小时", "mark": "5H", "left": 80.0, "level": "ok" },
              { "label": "每周", "mark": "W", "left": 65.0, "level": "ok" },
            ],
          },
        },
      },
    ],
  }
}

///|
fn test_side_at(laid_w : Double, tape : Bool) -> SideAt {
  {
    box: (0.0, 0.0, laid_w, 600.0),
    laid_w,
    rail_w: 0.0,
    block: (0.0, 0.0, laid_w, 600.0),
    ground: 0L,
    shadow: (0.0, 0.0, 0L),
    links: None,
    round: 0.0,
    edge: (0.0, 0L),
    shown: true,
    brand: 0.0,
    band: 0.0,
    list_brand: 0.0,
    list_band: 0.0,
    bar: false,
    glass: 0.0,
    seen: 1.0,
    tape,
  }
}

///|
fn find_side_quota_width(boxes : Array[@ui.Laid], chip_text : String) -> (Double, String) {
  let mut text_idx = -1
  for i, b in boxes {
    if b.text == chip_text {
      text_idx = i
      break
    }
  }
  if text_idx < 0 {
    let texts = boxes.filter(fn(b) { b.text != "" }).map(fn(b) { b.text }).join(", ")
    return (-1.0, "text \{chip_text} not found; texts=[\{texts}]")
  }
  // Walk up from chip text to the nav_item_node hit target (`r`).
  // Chain: button(r, hit=true) -> t -> fb -> x(nav_quota_compact_node) -> ... -> chip_text
  let chain : Array[Int] = []
  let mut cur = text_idx
  while cur >= 0 {
    chain.push(cur)
    if boxes[cur].hit {
      break
    }
    cur = boxes[cur].parent
  }
  let desc = chain.map(fn(i) { "(\{boxes[i].w},hit=\{boxes[i].hit})" }).join(" -> ")
  let n = chain.length()
  if n < 4 || !boxes[chain[n - 1]].hit {
    return (-1.0, "hit row not in chain: \{desc}")
  }
  // x is 3 steps below button (button -> t -> fb -> x)
  (boxes[chain[n - 4]].w, desc)
}

///|
test "profiles_side_node quota room_w matches laid-out nav_quota_compact_node width across Side, Tape, and touch" {
  let cases : Array[(String, Int, Bool, Array[Double])] = [
    ("desktop Side", 0, false, [240.0, 320.0]),
    ("desktop Tape", 0, true, [300.0]),
    ("touch Side", 2, false, [300.0]),
  ]
  for c in cases {
    let (tag, platform, tape, widths) = c
    @sfbase.reset()
    @sf.set_words(@sfbase.fill)
    let src = @sfbase.made_source(
      topic=fn(name, _) {
        match name {
          "workspaces" =>
            Some(
              Json::array([
                Json::object({
                  "loaded": true,
                  "account": { "email": "a@b.c" },
                  "workspaces": [{ "id": "ws-side-rw", "name": "W" }],
                }),
              ]),
            )
          "prefs" => Some(Json::object({ "workspace": "ws-side-rw" }))
          "profiles" => Some(profiles_side_room_w_data())
          _ => None
        }
      },
    )
    let laid_w = @signals.signal(widths[0])
    let list_at : @sf.ListAt = if tape { Tape } else { Side }
    let t = @ui.Tester::new(fn(ctx) { @sf.begin(ctx) |> ignore }, w=400.0, h=600.0, platform~)
    @ui.set_view_app(fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      let popup = root.box(fn(v) { v.over(Is(true)) |> ignore })
      let tips = @sf.TipLayer::new(fn() { Some(popup) })
      root.box(fn(s) {
        s.width(By(fn() { Some(laid_w.get()) })).height(Is(Some(600.0))) |> ignore
        profiles_side_node(s, src, tips, fn() { test_side_at(laid_w.get(), tape) })
      })
      |> ignore
    })
    t.draw()
    for i, w in widths {
      if i > 0 {
        laid_w.set(w)
        t.frame()
      }
      let (actual, desc) = find_side_quota_width(t.boxes_held(), "80%")
      assert_true(actual > 0.0, msg="\{tag} w=\{w}: quota chip box not found: \{desc}")
      let expected = profiles_side_quota_room_w(fn() { laid_w.get() }, list_at)()
      assert_true(
        (expected - actual).abs() <= 0.01,
        msg="\{tag} w=\{w}: expected room_w=\{expected}, actual laid width=\{actual}, chain=\{desc}",
      )
      assert_eq(t.audit(), [], msg="\{tag} w=\{w}: audit failed")
    }
  }
}

///|
/// Horizontal center X of each quota micro-capsule matching `mark` (`(mark_left + fig_right) / 2.0`).
fn side_slot_centers(t : @ui.Tester, mark : String) -> Array[Double] {
  let ws = t.words()
  let out : Array[Double] = []
  for w in ws {
    if w.0 != mark {
      continue
    }
    let mut best_right = w.1 + w.3
    let mut best_dx = 1.0e9
    for other in ws {
      if (other.2 - w.2).abs() <= 4.0 && other.1 > w.1 + w.3 - 0.5 {
        let dx = other.1 - (w.1 + w.3)
        if dx < best_dx {
          best_dx = dx
          best_right = other.1 + other.3
        }
      }
    }
    out.push((w.1 + best_right) / 2.0)
  }
  out
}

///|
fn open_profiles_side_tester(
  items : Array[Json],
  laid_w~ : Double,
  platform? : Int = 0,
  words_scale? : Double = 1.0,
) -> @ui.Tester {
  @sfbase.reset()
  @sf.set_words(@sfbase.fill)
  let src = @sfbase.made_source(
    topic=fn(name, _) {
      match name {
        "workspaces" =>
          Some(
            Json::array([
              Json::object({
                "loaded": true,
                "account": { "email": "a@b.c" },
                "workspaces": [{ "id": "ws-side-align", "name": "W" }],
              }),
            ]),
          )
        "prefs" => Some(Json::object({ "workspace": "ws-side-align" }))
        "profiles" => Some(Json::object({ "items": Json::array(items), "manages": true }))
        _ => None
      }
    },
  )
  let t = @ui.Tester::new(fn(ctx) { @sf.begin(ctx) |> ignore }, w=laid_w, h=900.0, platform~)
  t.set_font_scale(words_scale)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(@sf.ui_theme_now)
    let popup = root.box(fn(v) { v.over(Is(true)) |> ignore })
    let tips = @sf.TipLayer::new(fn() { Some(popup) })
    root.box(fn(s) {
      s.width(Is(Some(laid_w))).height(Is(Some(900.0))) |> ignore
      profiles_side_node(s, src, tips, fn() { test_side_at(laid_w, false) })
    })
    |> ignore
  })
  t.draw()
  t
}

///|
test "profiles_side_node aligns quota columns across sibling rows (including missing leading 5h and pooled Google), localizes W/M, and passes audit at 240pt, 180pt, and 1.3x" {
  let claude_full : Json = {
    "key": "st1/c1",
    "station": "st1",
    "group": "claude",
    "groupTitle": "Claude 订阅",
    "title": "Claude 主账号",
    "usable": true,
    "profile": {
      "id": "c1",
      "name": "Claude 主账号",
      "runtime": "claude",
      "planText": "Max 20x",
      "access": { "kind": "subscription" },
      "quota": {
        "state": "ok",
        "windows": [
          { "label": "5 小时", "mark": "5H", "left": 48.0, "level": "ok" },
          { "label": "每周", "mark": "W", "left": 28.0, "level": "ok" },
          { "label": "Fable", "mark": "Fable", "left": 52.0, "level": "ok" },
        ],
      },
    },
  }
  let claude_refill : Json = {
    "key": "st1/c2",
    "station": "st1",
    "group": "claude",
    "groupTitle": "Claude 订阅",
    "title": "afkdev2@proton.me",
    "usable": true,
    "profile": {
      "id": "c2",
      "name": "afkdev2@proton.me",
      "runtime": "claude",
      "planText": "Max 5x",
      "access": { "kind": "subscription" },
      "quota": {
        "state": "ok",
        "windows": [
          { "label": "5 小时", "mark": "5H", "left": 0.0, "refillShort": "42m", "level": "red" },
          { "label": "每周", "mark": "W", "left": 40.0, "level": "ok" },
          { "label": "Fable", "mark": "Fable", "left": 80.0, "level": "ok" },
        ],
      },
    },
  }
  let claude_no_5h : Json = {
    "key": "st1/c3",
    "station": "st1",
    "group": "claude",
    "groupTitle": "Claude 订阅",
    "title": "cuesurf4@proton.me",
    "usable": true,
    "profile": {
      "id": "c3",
      "name": "cuesurf4@proton.me",
      "runtime": "claude",
      "planText": "Max 20x",
      "access": { "kind": "subscription" },
      "quota": {
        "state": "ok",
        "windows": [
          { "label": "每周", "mark": "W", "left": 0.0, "refillShort": "2d", "level": "red" },
          { "label": "Fable", "mark": "Fable", "left": 100.0, "level": "ok" },
        ],
      },
    },
  }
  let google_one : Json = {
    "key": "st1/g1",
    "station": "st1",
    "group": "antigravity",
    "groupTitle": "Google 订阅",
    "title": "gemini-only@gmail.com",
    "usable": true,
    "profile": {
      "id": "g1",
      "name": "gemini-only@gmail.com",
      "runtime": "antigravity",
      "planText": "Pro",
      "access": { "kind": "subscription" },
      "quota": {
        "state": "ok",
        "windows": [
          { "label": "5 小时 · Gemini", "mark": "Gemini 5H", "scope": "gemini", "left": 76.0, "level": "ok" },
          { "label": "每周 · Gemini", "mark": "Gemini W", "scope": "gemini", "left": 68.0, "level": "ok" },
        ],
      },
    },
  }
  let google_both : Json = {
    "key": "st1/g2",
    "station": "st1",
    "group": "antigravity",
    "groupTitle": "Google 订阅",
    "title": "zover.v@gmail.com",
    "usable": true,
    "profile": {
      "id": "g2",
      "name": "zover.v@gmail.com",
      "runtime": "antigravity",
      "planText": "AI Ultra",
      "access": { "kind": "subscription" },
      "quota": {
        "state": "ok",
        "windows": [
          { "label": "5 小时 · Gemini", "mark": "Gemini 5H", "scope": "gemini", "left": 100.0, "level": "ok" },
          { "label": "每周 · Gemini", "mark": "Gemini W", "scope": "gemini", "left": 84.0, "level": "ok" },
          { "label": "5 小时 · Claude / GPT", "mark": "Claude / GPT 5H", "scope": "claude", "left": 0.0, "refillShort": "14h21m", "level": "red" },
          { "label": "每周 · Claude / GPT", "mark": "Claude / GPT W", "scope": "claude", "left": 49.0, "level": "ok" },
        ],
      },
    },
  }
  // 1. Claude group at real desktop default non-native width (`laid_w = 248.0`, i.e., `side_own + 8.0` in
  // `pane_view.mbt:304`): all 3 aligned columns (`5h`, `周`, `Fable`, including two refills + `100%`) stay on ONE
  // single horizontal row per account and align vertically across all 3 rows (including missing leading `5h`).
  let t = open_profiles_side_tester([claude_full, claude_refill, claude_no_5h], laid_w=side_own + 8.0)
  assert_eq(t.audit(), [], msg="248pt default claude audit failed")
  let ww_cx = side_slot_centers(t, "周")
  let fb_cx = side_slot_centers(t, "Fable")
  assert_eq(ww_cx.length(), 3, msg="expected 3 周 slots, got \{Repr(ww_cx)}")
  assert_eq(fb_cx.length(), 3, msg="expected 3 Fable slots, got \{Repr(fb_cx)}")
  for i in 1..<3 {
    assert_true((ww_cx[i] - ww_cx[0]).abs() <= 0.5, msg="周 column misaligned: \{Repr(ww_cx)}")
    assert_true((fb_cx[i] - fb_cx[0]).abs() <= 0.5, msg="Fable column misaligned: \{Repr(fb_cx)}")
  }
  let ww_pts = t.locate("周")
  let fb_pts = t.locate("Fable")
  assert_eq(ww_pts.length(), 3)
  assert_eq(fb_pts.length(), 3)
  for i in 0..<3 {
    assert_true((ww_pts[i].1 - fb_pts[i].1).abs() <= 1.0, msg="row \{i} wrapped at default 248pt: 周 y=\{ww_pts[i].1}, Fable y=\{fb_pts[i].1}")
  }
  // Confirm normal subscription rows without trouble/sub_line have no phantom 2pt gap (58pt pitch between rows)
  let r1_title = t.rect_of("Claude 主账号").unwrap()
  let r2_title = t.rect_of("afkdev2@proton.me").unwrap()
  assert_true((r2_title.1 - r1_title.1 - 58.0).abs() <= 1.0, msg="unexpected row pitch (phantom gap?): \{r2_title.1 - r1_title.1}")
  // English switches 周 back to W (read on `t` before opening the next Tester)
  @sf.set_language(Some("en"))
  t.draw()
  let en_w = side_slot_centers(t, "W")
  assert_eq(en_w.length(), 3, msg="expected 3 W slots in en, got \{Repr(en_w)}")
  @sf.set_language(None)

  // 2. Pooled Google accounts align vertically at 240pt, 248pt, 280pt, and 320pt
  for w in [240.0, side_own + 8.0, side_stations, 320.0] {
    let tg = open_profiles_side_tester([google_one, google_both], laid_w=w)
    assert_eq(tg.audit(), [], msg="google w=\{w} audit failed")
    let g5h = side_slot_centers(tg, "5h")
    let gww = side_slot_centers(tg, "周")
    assert_eq(g5h.length(), 3, msg="google w=\{w}: expected 3 5h slots, got \{Repr(g5h)}")
    assert_eq(gww.length(), 3, msg="google w=\{w}: expected 3 周 slots, got \{Repr(gww)}")
    for i in 1..<3 {
      assert_true((g5h[i] - g5h[0]).abs() <= 0.5, msg="google w=\{w} 5h misaligned: \{Repr(g5h)}")
      assert_true((gww[i] - gww[0]).abs() <= 0.5, msg="google w=\{w} 周 misaligned: \{Repr(gww)}")
    }
  }

  // 3. Profile with BOTH trouble state AND creditsText renders BOTH lines (P1-3 regression)
  let openrouter_both : Json = {
    "key": "st1/or1",
    "station": "st1",
    "group": "key",
    "groupTitle": "API key",
    "title": "OpenRouter",
    "usable": false,
    "state": { "text": "Station 离线", "tone": "red" },
    "profile": {
      "id": "or1",
      "name": "OpenRouter",
      "runtime": "openrouter",
      "access": { "kind": "api_key", "provider": "openrouter" },
      "quota": { "state": "ok", "windows": [], "creditsText": "余额 $42.80" },
    },
  }
  let t_or = open_profiles_side_tester([openrouter_both], laid_w=side_own + 8.0)
  assert_eq(t_or.audit(), [], msg="openrouter trouble+credits audit failed")
  assert_true(t_or.find("Station 离线") is Some(_), msg="expected trouble line")
  assert_true(t_or.find("余额 $42.80") is Some(_), msg="expected credits line alongside trouble")

  // 4. Narrow 240pt, extreme narrow `side_min=180pt`, 1.3x font scale, and 180pt + 1.3x pass audit with 0 faults
  let t240 = open_profiles_side_tester([claude_full, claude_refill, claude_no_5h], laid_w=240.0)
  assert_eq(t240.audit(), [], msg="240pt profiles sidebar audit failed: \{Repr(t240.audit())}")
  let t180 = open_profiles_side_tester([claude_full, claude_refill, claude_no_5h, google_both], laid_w=side_min)
  assert_eq(t180.audit(), [], msg="180pt profiles sidebar audit failed: \{Repr(t180.audit())}")
  let t13 = open_profiles_side_tester([claude_full, claude_refill, claude_no_5h], laid_w=side_own + 8.0, words_scale=1.3)
  assert_eq(t13.audit(), [], msg="248pt 1.3x profiles sidebar audit failed: \{Repr(t13.audit())}")
  let t180_13 = open_profiles_side_tester([claude_full, claude_no_5h], laid_w=side_min, words_scale=1.3)
  assert_eq(t180_13.audit(), [], msg="180pt 1.3x profiles sidebar audit failed: \{Repr(t180_13.audit())}")
}

///|
test "profiles_side_node: same-digit-width percentage refresh causes 0 sibling column reflow" {
  @sfbase.reset()
  @sf.set_words(@sfbase.fill)
  let pct = @signals.signal(48.0)
  let src = @sfbase.made_source(
    topic=fn(name, _params) {
      match name {
        "workspaces" =>
          Some(
            Json::array([
              Json::object({
                "loaded": true,
                "account": { "email": "a@b.c" },
                "workspaces": [{ "id": "ws1", "name": "W" }],
              }),
            ]),
          )
        "prefs" => Some(Json::object({ "workspace": "ws1" }))
        "profiles" =>
          Some(
            Json::object({
              "items": Json::array([
                {
                  "key": "st1/c1",
                  "station": "st1",
                  "group": "claude",
                  "groupTitle": "Claude 订阅",
                  "title": "acct1",
                  "usable": true,
                  "profile": {
                    "id": "c1",
                    "name": "acct1",
                    "runtime": "claude",
                    "access": { "kind": "subscription" },
                    "quota": {
                      "state": "ok",
                      "windows": [
                        { "label": "5 小时", "mark": "5H", "left": Json::number(pct.get()), "level": "ok" },
                        { "label": "每周", "mark": "W", "left": 28.0, "level": "ok" },
                      ],
                    },
                  },
                },
                {
                  "key": "st1/c2",
                  "station": "st1",
                  "group": "claude",
                  "groupTitle": "Claude 订阅",
                  "title": "acct2",
                  "usable": true,
                  "profile": {
                    "id": "c2",
                    "name": "acct2",
                    "runtime": "claude",
                    "access": { "kind": "subscription" },
                    "quota": {
                      "state": "ok",
                      "windows": [
                        { "label": "5 小时", "mark": "5H", "left": 36.0, "level": "ok" },
                        { "label": "每周", "mark": "W", "left": 22.0, "level": "ok" },
                      ],
                    },
                  },
                },
              ]),
              "machines": Json::array([]),
              "manages": Json::boolean(true),
            }),
          )
        "profilesOverview" => Some(Json::object({ "attention": Json::array([]) }))
        "stations" => Some(Json::array([]))
        "workspace" => Some(Json::object({ "role": "owner" }))
        _ => None
      }
    },
  )
  let t = @ui.Tester::new(fn(ctx) { @sf.begin(ctx) |> ignore }, w=320.0, h=600.0, platform=0)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(@sf.ui_theme_now)
    let popup = root.box(fn(v) { v.over(Is(true)) |> ignore })
    let tips = @sf.TipLayer::new(fn() { Some(popup) })
    root.box(fn(s) {
      s.width(Is(Some(side_own + 8.0))).height(Is(Some(600.0))) |> ignore
      profiles_side_node(s, src, tips, fn() { test_side_at(side_own + 8.0, false) })
    })
    |> ignore
  })
  t.draw()
  let before_ww = side_slot_centers(t, "周")
  assert_eq(before_ww.length(), 2)
  // Refresh 48% -> 47% (same digit width): acct2's 周 column does not shift and 0 nodes are made/dropped
  t.tree_frames_from_now()
  pct.set(47.0)
  t.frame()
  assert_true(t.find("47%") is Some(_))
  let after_ww = side_slot_centers(t, "周")
  assert_eq(after_ww, before_ww, msg="sibling column shifted on same-width refresh")
  let delta = t.tree_frames().fold(init=(0, 0), fn(a, f) { (a.0 + f.made, a.1 + f.let_go) })
  assert_eq(delta, (0, 0), msg="same-width refresh should make/drop 0 nodes, got \{Repr(delta)}")
}

///|
test "stations_side_node aligns Memory/Disk/Network columns across online stations, keeps constant 2-line height across online/offline flapping, and passes audit at 280pt, 180pt, and 1.3x" {
  @sfbase.reset()
  @sf.set_words(@sfbase.fill)
  let willow_up = @signals.signal(true)
  let mk_station = fn(id : String, name : String, online : Bool, mem : String, disk : String, running : Int) -> Json {
    {
      "station": Json::string("ws1/" + id),
      "id": Json::string(id),
      "name": Json::string(name),
      "online": Json::boolean(online),
      "summary": Json::string(if online { "主机" } else { "离线 · 2 天前" }),
      "overview": { "counts": { "running": Json::number(running.to_double()) } },
      "host": {
        "meters": [
          { "short": "CPU", "big": "72", "unit": "%", "left": 72, "level": "ok", "remaining": "空闲 72%" },
          { "short": "内存", "big": Json::string(mem), "unit": "GB", "left": 18, "level": "amber", "remaining": Json::string("剩 " + mem + " G") },
          { "short": "磁盘", "big": Json::string(disk), "unit": "GB", "left": 42, "level": "ok", "remaining": Json::string("剩 " + disk + " G") },
        ],
      },
    }
  }
  let src = @sfbase.made_source(
    topic=fn(name, params) {
      match name {
        "workspaces" =>
          Some(
            Json::array([
              Json::object({
                "loaded": true,
                "account": { "email": "a@b.c" },
                "workspaces": [{ "id": "ws1", "name": "W" }],
              }),
            ]),
          )
        "prefs" => Some(Json::object({ "workspace": "ws1" }))
        "stations" =>
          Some(
            Json::array([
              mk_station("st1", "Willow", willow_up.get(), "5.8", "420", 2),
              mk_station("st2", "Cedar", true, "24", "19.4", 0),
              mk_station("st3", "Maple", false, "0", "0", 0),
            ]),
          )
        "stationNet" =>
          match params.get("station") {
            Some(String("ws1/st1")) => Some({ "path": "直连", "rtt": { "text": "38 ms", "level": "ok" } })
            _ => Some({ "path": "东京中继", "rtt": { "text": "142 ms", "level": "ok" } })
          }
        "workspace" => Some({ "role": "owner" })
        "rigs" => Some({ "rigs": [] })
        "devices" => Some({ "devices": [] })
        _ => None
      }
    },
  )
  let laid_w = @signals.signal(side_stations)
  let t = @ui.Tester::new(fn(ctx) { @sf.begin(ctx) |> ignore }, w=320.0, h=700.0, platform=0)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(@sf.ui_theme_now)
    let popup = root.box(fn(v) { v.over(Is(true)) |> ignore })
    let tips = @sf.TipLayer::new(fn() { Some(popup) })
    root.box(fn(s) {
      s.width(By(fn() { Some(laid_w.get()) })).height(Is(Some(700.0))) |> ignore
      stations_side_node(s, src, tips, fn() { test_side_at(laid_w.get(), false) })
    })
    |> ignore
  })
  t.draw()
  assert_eq(t.audit(), [], msg="280pt stations sidebar audit failed")

  // Memory and Disk columns align pixel-for-pixel across Willow and Cedar, and no middot appears on online rows
  let mem1 = t.rect_of("5.8G").unwrap()
  let mem2 = t.rect_of("24G").unwrap()
  let disk1 = t.rect_of("420G").unwrap()
  let disk2 = t.rect_of("19.4G").unwrap()
  let net1 = t.rect_of("38 ms").unwrap()
  let net2 = t.rect_of("142 ms").unwrap()
  assert_true((mem1.0 - mem2.0).abs() <= 0.5, msg="Memory column misaligned: \{mem1.0} vs \{mem2.0}")
  assert_true((disk1.0 - disk2.0).abs() <= 0.5, msg="Disk column misaligned: \{disk1.0} vs \{disk2.0}")
  // Network figures are flush right against the same right-aligned signal icon edge
  assert_true(((net1.0 + net1.2) - (net2.0 + net2.2)).abs() <= 0.5, msg="Network right edge misaligned: \{Repr(net1)} vs \{Repr(net2)}")

  // Offline Maple shows summary on line 2 (below Maple's title line), not crammed onto line 1
  let maple_title = t.rect_of("Maple").unwrap()
  let maple_off = t.rect_of("离线 · 2 天前").unwrap()
  assert_true(maple_off.1 > maple_title.1 + maple_title.3 - 1.0, msg="offline summary should sit on line 2 below Maple: title=\{Repr(maple_title)}, off=\{Repr(maple_off)}")

  // Online <-> offline flapping on Willow keeps Cedar at the exact same y coordinate (constant 2-line height)
  let cedar_y_online = t.rect_of("Cedar").unwrap().1
  willow_up.set(false)
  t.draw()
  let cedar_y_offline = t.rect_of("Cedar").unwrap().1
  assert_eq(cedar_y_offline, cedar_y_online, msg="Cedar shifted vertically when Willow went offline")
  willow_up.set(true)
  t.draw()
  assert_eq(t.rect_of("Cedar").unwrap().1, cedar_y_online, msg="Cedar shifted vertically when Willow came back online")

  // Narrow `side_min=180pt` and 1.3x font scale pass audit with 0 faults
  laid_w.set(side_min)
  t.frame()
  assert_eq(t.audit(), [], msg="180pt stations sidebar audit failed")
  laid_w.set(side_stations)
  t.set_font_scale(1.3)
  t.frame()
  assert_eq(t.audit(), [], msg="280pt 1.3x stations sidebar audit failed")
  // Constant height across online/offline flapping holds at 1.3x too
  let cedar_y_13 = t.rect_of("Cedar").unwrap().1
  willow_up.set(false)
  t.frame()
  assert_eq(t.rect_of("Cedar").unwrap().1, cedar_y_13, msg="Cedar shifted at 1.3x when Willow went offline")
  willow_up.set(true)
  t.frame()
}

///|
test "stations_side_node: reconnecting, incompatible, no-meters fallback, touch height parity, and local_station_id transition" {
  @sfbase.reset()
  @sf.set_words(@sfbase.fill)
  let willow_up = @signals.signal(true)
  let st_reconn : Json = {
    "station": "ws1/st1",
    "id": "st1",
    "name": "Willow",
    "online": Json::boolean(willow_up.get()),
    "reconnecting": true,
    "summary": "离线 · 1 分钟前",
    "overview": { "counts": { "running": 0 } },
    "host": {
      "meters": [
        { "short": "CPU", "big": "50", "unit": "%", "left": 50, "level": "ok", "remaining": "空闲 50%" },
        { "short": "内存", "big": "8.0", "unit": "GB", "left": 50, "level": "ok", "remaining": "剩 8.0 G" },
        { "short": "磁盘", "big": "200", "unit": "GB", "left": 50, "level": "ok", "remaining": "剩 200 G" },
      ],
    },
  }
  let st_incompat : Json = {
    "station": "ws1/st2",
    "id": "st2",
    "name": "OldBox",
    "online": true,
    "summary": "版本过旧，请升级",
    "problems": [{ "key": "incompatible" }],
  }
  let st_nometers : Json = {
    "station": "ws1/st3",
    "id": "st3",
    "name": "PlainBox",
    "online": true,
    "summary": "Linux · 8 核",
  }
  let src = @sfbase.made_source(
    topic=fn(name, _params) {
      match name {
        "workspaces" =>
          Some(
            Json::array([
              Json::object({
                "loaded": true,
                "account": { "email": "a@b.c" },
                "workspaces": [{ "id": "ws1", "name": "W" }],
              }),
            ]),
          )
        "prefs" => Some(Json::object({ "workspace": "ws1" }))
        "stations" =>
          Some(
            Json::array([
              {
                "station": "ws1/st1",
                "id": "st1",
                "name": "Willow",
                "online": Json::boolean(willow_up.get()),
                "reconnecting": Json::boolean(willow_up.get()),
                "summary": "离线 · 1 分钟前",
                "overview": { "counts": { "running": 0 } },
                "host": field(Some(st_reconn), "host").unwrap(),
              },
              st_incompat,
              st_nometers,
            ]),
          )
        "stationNet" => Some({ "path": "直连", "rtt": { "text": "24 ms", "level": "ok" } })
        "workspace" => Some({ "role": "owner" })
        "rigs" => Some({ "rigs": [] })
        "devices" => Some({ "devices": [] })
        _ => None
      }
    },
  )
  // Touch platform (`platform=2`) verifies touch theme height parity across online/offline flapping
  let t = @ui.Tester::new(fn(ctx) { @sf.begin(ctx) |> ignore }, w=320.0, h=700.0, platform=2)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(@sf.ui_theme_now)
    let popup = root.box(fn(v) { v.over(Is(true)) |> ignore })
    let tips = @sf.TipLayer::new(fn() { Some(popup) })
    root.box(fn(s) {
      s.width(Is(Some(side_stations))).height(Is(Some(700.0))) |> ignore
      stations_side_node(s, src, tips, fn() { test_side_at(side_stations, true) })
    })
    |> ignore
  })
  t.draw()
  assert_eq(t.audit(), [], msg="touch stations edge-cases audit failed")
  assert_true(t.find(@sf.t("common.reconnecting")) is Some(_), msg="expected reconnecting status")
  assert_true(t.find("版本过旧，请升级") is Some(_), msg="expected incompatible warning")
  assert_true(t.find("Linux · 8 核") is Some(_), msg="expected no-meters summary fallback")
  // Online <-> offline flapping on touch keeps OldBox y invariant
  let old_y = t.rect_of("OldBox").unwrap().1
  willow_up.set(false)
  t.draw()
  assert_eq(t.rect_of("OldBox").unwrap().1, old_y, msg="OldBox shifted on touch when Willow went offline")
  willow_up.set(true)
  t.draw()

  // Desktop platform (`platform=0`): dynamic local_station_heard ("s/" -> "m/") sorts PlainBox first and shows 本机 tag
  let td = @ui.Tester::new(fn(ctx) { @sf.begin(ctx) |> ignore }, w=320.0, h=700.0, platform=0)
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(@sf.ui_theme_now)
    let popup = root.box(fn(v) { v.over(Is(true)) |> ignore })
    let tips = @sf.TipLayer::new(fn() { Some(popup) })
    root.box(fn(s) {
      s.width(Is(Some(side_stations))).height(Is(Some(700.0))) |> ignore
      stations_side_node(s, src, tips, fn() { test_side_at(side_stations, false) })
    })
    |> ignore
  })
  td.draw()
  let w = @sfbase.workspace_in_view(src).0.unwrap()
  @settings.local_station_heard("{\"workspace\":{\"station\":\"st3\"}}")
  td.run_for(@ui.move_most_ms)
  assert_eq(td.audit(), [], msg="local_station_heard transition audit failed")
  assert_true(td.find("本机") is Some(_), msg="expected 本机 tag after local_station_heard")
  assert_true(
    td.rect_of("PlainBox").unwrap().1 < td.rect_of("Willow").unwrap().1,
    msg="this machine should sort first in wide stations sidebar",
  )
  // When local station (st3) is NOT first in core order and none is picked yet, `place_reads` pre-reads the exact
  // station that `place_route` / `place_route_first` opens (ws1/st1), and clearing `local_station_heard("")` does not
  // jump the default station page.
  let open_reads = place_reads(src, "ws1", "stations")
  let follow_asks = match open_reads.then {
    Some(f) => f(fn(ask) { src.topic(ask.0, ask.1).get().value })
    None => []
  }
  let initial_route = place_route(src, w, "stations")
  assert_true(
    initial_route == Some(Route::Station("ws1/st1")),
    msg="default station route should follow core order",
  )
  let mut has_st1 = false
  let mut has_st3 = false
  for a in follow_asks {
    if a.1.get("station") == Some(Json::string("ws1/st1")) {
      has_st1 = true
    }
    if a.1.get("station") == Some(Json::string("ws1/st3")) {
      has_st3 = true
    }
  }
  assert_true(
    has_st1,
    msg="place_reads must pre-read the exact station opened by place_route (ws1/st1)",
  )
  assert_false(
    has_st3,
    msg="place_reads must not pre-read a different station than place_route",
  )
  @settings.local_station_heard("")
  assert_true(
    place_route(src, w, "stations") == initial_route,
    msg="clearing local_station_heard must not jump the default station page",
  )
}
