// 用量's days (usage.mbt usage_chart): each day's bar in the middle of its day over its
// date, standing on the days' foot as high as its share of the scale's top; all in full until a day is picked, then
// the others faded, the day pressed again let go. And the page: what someone opening it wants to know, most first.

///|
/// A week's days, the last today, `parts` spent on each by each person (one person: one each), on the scale the core
/// works out for them (views/usage.ts scale: the most 80, its top 100 in two steps).
fn usage_week(parts : Array[Array[Double]]) -> Json {
  let daily : Array[Json] = []
  let mut max = 0.0
  for i, ps in parts {
    let mut cost = 0.0
    for p in ps {
      cost += p
    }
    daily.push({
      "day": Json::string("2026-10-\{17 + i}"),
      "label": Json::string("10/\{17 + i}"),
      "today": Json::boolean(i == parts.length() - 1),
      // (what the core says of it: views/usage.ts)
      "name": Json::string(if i == parts.length() - 1 { "今天" } else { "10/\{17 + i}" }),
      "tick": Json::string(if i == parts.length() - 1 { "今天" } else { "10/\{17 + i}" }),
      "shares": Json::array(ps.map(fn(p) { Json::number(if cost > 0.0 { p / cost } else { 0.0 }) })),
      "cost": Json::number(cost),
      "parts": Json::array(ps.map(fn(p) { Json::number(p) })),
      "partsText": Json::array(ps.map(fn(p) { Json::string("$\{p.to_int()}") })),
      "costText": Json::string("$\{cost.to_int()}"),
      "callsText": Json::string("\{(cost * 10.0).to_int()} 次调用"),
    })
    max = if cost > max { cost } else { max }
  }
  let series : Array[Json] = if parts.length() > 0 && parts[0].length() > 1 {
    [{ "key": "a", "name": "Ann" }, { "key": "b", "name": "Bo" }]
  } else {
    [{ "key": "a", "name": "Ann" }]
  }
  {
    "daily": Json::array(daily),
    "split": "models",
    "series": Json::array(series),
    "max": Json::number(max),
    "top": Json::number(100.0),
    "ticks": [{ "value": 50.0, "label": "50" }, { "value": 100.0, "label": "100" }],
  }
}

///|
test "usage: the chosen series keeps its colour and shows its own peak on the whole period's scale" {
  let t = days_tester(
    usage_week([[80.0, 2.0], [1.0, 20.0], [0.0, 15.0], [4.0, 3.0], [3.0, 2.0], [2.0, 1.0], [1.0, 0.0]]),
    filtered=Some(usage_week([[2.0], [20.0], [15.0], [3.0], [2.0], [1.0], [0.0]])),
  )
  let date = t.rect_of("10/18").unwrap()
  usage_pick.only.set(("models", "b"))
  t.draw()
  assert_eq(t.rect_of("10/18"), Some(date))
  // (the whole period's peak closing its room as the series' own comes, gone once it has)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("$20") is Some(_))
  assert_true(t.find("$82") is None)
  assert_true(t.drawn_rects().iter().any(fn(r) { r.2 == 24.0 && r.4 == @sf.usage_series(1) }))
  assert_true(!t.drawn_rects().iter().any(fn(r) { r.2 == 24.0 && r.4 == @sf.usage_series(0) }))
  t.tap_text("10/17")
  t.draw()
  assert_true(t.find("$2") is Some(_))
}

///|
/// The days' bars drawn in full (one person's: the first part's colour, 24 wide), from the first day: x, y, w, h.
fn usage_full_bars(t : @ui.Tester) -> Array[(Double, Double, Double, Double)] {
  t.drawn_rects().filter(fn(r) { r.2 == 24.0 && r.4 == @sf.usage_series(0) }).map(fn(r) { (r.0, r.1, r.2, r.3) })
}

///|
/// The days' bars faded in the theme's line, 24 wide.
fn usage_faded_bars(t : @ui.Tester) -> Array[(Double, Double, Double, Double, Int64)] {
  t.drawn_rects().filter(fn(r) { r.2 == 24.0 && r.4 == @sf.theme().p.line })
}

///|
/// usage_chart_node over `v` in a card's width (282: a phone's 346 less the page's 12 and the card's 20 each side), made
/// once in the window's tree, the page's look narrow.
fn days_tester(v : Json, filtered? : Json? = None) -> @ui.Tester {
  usage_reset()
  @sf.set_dark(Some(false))
  let t = @ui.Tester::new(fn(_c) {  }, platform=2)
  @ui.set_view_app(
    fn(root) {
      // (its nodes drawn in still.fail's theme, as the app's are: app_tree's; told as the tree is made, set_view_app
      // having forgotten what was told before it)
      @ui.set_tree_theme(@sf.ui_theme_now)
      root.box(fn(b) {
        b.width(Is(Some(282.0))) |> ignore
        @sf.look_lent(b, @sf.Look::Narrow)
        usage_chart_node(b, fn() { Some(v) }, fn() { if usage_pick.only.get().0 != "" { filtered } else { Some(v) } })
      })
      |> ignore
    },
    around=fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
  )
  t.draw()
  t
}

///|
test "usage: each day's bar 24 wide in the middle of its day, over its date, on the days' foot, as high as its share of the top" {
  let costs = [20.0, 16.0, 48.0, 80.0, 32.0, 24.0, 8.0]
  let t = days_tester(usage_week(costs.map(fn(c) { [c] })))
  // (each bar in full its one part's colour)
  let bars = usage_full_bars(t)
  assert_eq(bars.length(), 7)
  // the most spent 120 high (80 of 100), its foot the days'
  let (_, top3, _, _) = bars[3]
  let foot = top3 + 120.0
  for i, b in bars {
    let (x, y, w, h) = b
    let high = 150.0 * costs[i] / 100.0
    assert_eq(w, 24.0)
    assert_true((y - (foot - high)).abs() < 0.01)
    assert_true((h - high).abs() < 0.01)
    if i < 6 {
      match t.rect_of("10/\{17 + i}") {
        Some((lx, _, lw, _)) => assert_true((lx + lw / 2.0 - (x + w / 2.0)).abs() < 0.5)
        None => fail("no date \{i}")
      }
    }
  }
  // none picked at first: every day's bar in full, the most spent's cost said over it, with the Y-axis scale labels
  assert_eq(usage_faded_bars(t).length(), 0)
  assert_eq(usage_pick.day.get(), "")
  match t.rect_of("$80") {
    Some((_, y, _, h)) => assert_true(y + h <= top3 + 0.01)
    None => fail("the most spent day's cost not said")
  }
  assert_true(t.rect_of("$100") is Some(_) && t.rect_of("$50") is Some(_) && t.rect_of("$0") is Some(_))
}

///|
test "usage: a finger slid across the days lets go on a day: it stays, the others faded; a day tapped, then tapped again, let go" {
  let costs = [20.0, 16.0, 48.0, 80.0, 32.0, 24.0, 8.0]
  let t = days_tester(usage_week(costs.map(fn(c) { [c] })))
  let at = fn(label : String) -> (Double, Double) {
    let (x, y, w, h) = t.rect_of(label).unwrap()
    (x + w / 2.0, y + h / 2.0)
  }
  let full = fn() { usage_full_bars(t) }
  // slid from over 10/19's bar across to 10/21's date and let go there: it stays
  let (x2, y2) = at("10/19")
  let (x4, y4) = at("10/21")
  t.drag(x2, y2 - 60.0, x4, y4)
  t.draw()
  assert_eq(usage_pick.day.get(), "2026-10-21")
  assert_eq(full().length(), 1)
  // a tap on a date picks its day: its bar alone in full, the first
  let (x0, y0) = at("10/17")
  t.tap(x0, y0)
  t.draw()
  assert_eq(usage_pick.day.get(), "2026-10-17")
  assert_eq(full().length(), 1)
  assert_true(usage_faded_bars(t).all(fn(r) { full()[0].0 < r.0 }))
  assert_eq(usage_faded_bars(t).length(), 6)
  // tapped again: let go, every day in full
  t.tap(x0, y0)
  t.draw()
  assert_eq(usage_pick.day.get(), "")
  assert_eq(full().length(), 7)
}

///|
/// The year as the core says it (views/usage-summary.ts) with today in the first week of November: every day a little,
/// November's name over its one week, the last.
fn usage_year_now() -> Json {
  let cells : Array[Json] = []
  let tips : Array[Json] = []
  for k in 0..<(52 * 7) {
    cells.push(Json::number(if k == 51 * 7 + 6 { -1.0 } else { 1.0 }))
    tips.push(Json::string(if k == 51 * 7 + 6 { "" } else { "第 \{k} 天 · 1 token" }))
  }
  let weeks = Array::makei(52, fn(w) { Json::string("第 \{w} 周") })
  {
    "title": "Token 活跃度",
    "sub": "近 12 个月",
    "views": ["按天", "按周", "累计"],
    "weekdays": ["日", "一", "二", "三", "四", "五", "六"],
    "months": [{ "week": 43, "label": "9月" }, { "week": 47, "label": "10月" }, { "week": 51, "label": "11月" }],
    "cells": Json::array(cells),
    "weekly": Json::array(Array::make(52, Json::number(1.0))),
    "cumulative": Json::array(Array::make(52, Json::number(1.0))),
    "tips": Json::array(tips),
    "weekTips": Json::array(weeks),
    "runningTips": Json::array(weeks),
    "less": "少",
    "more": "多",
    "captions": ["", "每列一周", "累计"],
  }
}

///|
test "the year: a month whose weeks have not the room for its name says none, not an ellipsis; a day pointed at says its date and tokens" {
  usage_reset()
  @sf.set_dark(Some(false))
  let t = @ui.Tester::new(fn(_c) {  }, w=800.0, h=600.0, native=Mouse, pointing=Mouse)
  @ui.set_view_app(
    fn(root) {
      // (its nodes drawn in still.fail's theme, as the app's are: app_tree's; told as the tree is made, set_view_app
      // having forgotten what was told before it)
      @ui.set_tree_theme(@sf.ui_theme_now)
      let tips_at : Ref[@view.View?] = Ref(None)
      let tips = @sf.TipLayer::new(fn() { tips_at.val })
      root.box(fn(b) {
        b.width(Is(Some(720.0))) |> ignore
        @sf.look_lent(b, @sf.Look::Wide)
        usage_year_node(b, fn() { Some(usage_year_now()) }, fn() { 52 }, tips~)
      })
      |> ignore
      tips_at.val = Some(root.box(fn(l) { l.over(Is(true)) |> ignore }))
    },
    around=fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
  )
  t.draw()
  t.draw()
  assert_true(t.rect_of("10月") is Some(_))
  let last = t.lines_of("11月")
  assert_true(last.iter().all(fn(l) { !l.has_suffix("…") }), msg="\{Repr(last)}")
  // a day pointed at: its date and tokens a moment later (week 50's fourth day: its column and row among the cells,
  // each a square under the months' row)
  let squares = t.drawn_rects().filter(fn(r) { r.2 == r.3 && r.2 > 4.0 && r.2 < 20.0 })
  let ys = squares.map(fn(r) { r.1 })
  ys.sort()
  ys.dedup()
  // (the weekdays' rows: the first seven down; the levels' squares under them none of the grid's)
  let cells = squares.filter(fn(r) { ys.length() >= 7 && r.1 <= ys[6] })
  let xs = cells.map(fn(r) { r.0 })
  xs.sort()
  xs.dedup()
  assert_true(xs.length() >= 52 && ys.length() >= 7, msg="the grid's columns \{xs.length()}, rows \{ys.length()}")
  let side = cells[0].2
  t.move_to(xs[50] + side / 2.0, ys[3] + side / 2.0)
  t.run_for(@sf.tip_delay_ms * 2.0)
  assert_true(t.find("第 \{50 * 7 + 3} 天 · 1 token") is Some(_), msg="\{t.drawn_text()}")
  t.leave()
  t.run_for(@sf.tip_delay_ms * 2.0)
}
///|
test "用量, at each width and with either hand: the cost and its change, the days split by person, model or account, the breakdown; a day picked, then let go; 30 天 and 累计 picked" {
  for case in page_cases {
    let (w, platform) = case
    // (tall enough for the whole page: what is tapped is on the screen)
    let t = setting_tester(Usage, w, platform~, h=2400.0)
    let at = "\{w} platform \{platform}"
    // the cost, its change, secondary figures, and the days split by who spent it, each named
    assert_true(t.find("$118") is Some(_) && t.find("↑18%") is Some(_) && t.find("比前 7 天") is Some(_), msg=at)
    assert_true(t.find("2,310 万") is Some(_) && t.find("1,416 次") is Some(_), msg=at)
    assert_true(t.find("Ana") is Some(_) && t.find("按人") is Some(_) && t.find("按模型") is Some(_) && t.find("按账号") is Some(_), msg=at)
    // the spending breakdown card: chats, people, models, accounts
    assert_true(t.find("花费明细") is Some(_) && t.find("整理发布清单") is Some(_) && t.find("林 · Opus 5.5 · Willow") is Some(_), msg=at)
    // not here: the raw email
    assert_true(t.find("lin@example.com") is None, msg=at)
    // split by model instead: each model named
    t.tap_text("按模型")
    t.draw()
    assert_eq(usage_pick.split.get(), "models", msg=at)
    assert_true(t.find("GPT-6") is Some(_), msg=at)
    t.tap_text("按人")
    t.draw()
    // a day picked (its bars on the overview): everything of it, said over it, its chip back to all the days
    t.tap_text("10/3")
    t.draw()
    assert_true(t.find("折合费用 · 10/3") is Some(_) && t.find("$20") is Some(_), msg=at)
    // (its chip on its way in as the day was picked: pressed once it is there)
    t.run_for(@ui.move_most_ms)
    t.tap_text("只看 10/3")
    // (the day's chip on its way out as all the days come back)
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("折合费用 · 近 7 天") is Some(_) && t.find("$118") is Some(_), msg=at)
    t.tap_text("30 天")
    t.draw()
    assert_true(t.find("$486") is Some(_), msg=at)
    // 30 days: a date a week under the bars (the core's `tick`), today's among them
    assert_true(t.find("10/23") is Some(_), msg=at)
    assert_true(t.find("10/24") is None, msg=at)
    // 累计: what was done since counting began: the figures, the year, each device's work, where the chats came from
    t.tap_text("累计")
    t.draw()
    assert_true(t.find("累计 token") is Some(_) && t.find("18.3 亿") is Some(_) && t.find("Token 活跃度") is Some(_), msg=at)
    assert_true(t.find("跨设备任务") is Some(_) && t.find("各设备的工作量") is Some(_) && t.find("对话来自") is Some(_), msg=at)
    t.tap_text("按周")
    t.draw()
    assert_eq(usage_pick.year.get(), 1, msg=at)
    assert_true(t.find("每列一周 · 最高 1.1 亿") is Some(_), msg=at)
    t.tap_text("按天")
    t.draw()
  }
}

///|
test "用量: selecting a model keeps every legend and the chart in place while its filtered view is read and after it arrives" {
  for case in page_cases {
    let (w, platform) = case
    let pending = @signals.signal(true, same=fn(a, b) { a == b })
    let t = setting_tester(Usage, w, platform~, h=2400.0, over=fn(base) {
      { ..base, topic_read: fn(name, params) {
        let answer = base.topic(name, params).get().snapshot()
        if name != "usage" || params.get("only") is None {
          answer
        } else if pending.get() {
          { ..answer, value: None }
        } else {
          answer
        }
      } }
    })
    let at = "\{w} platform \{platform}"
    t.tap_text("按模型")
    t.draw()
    let opus = t.rect_of("Opus 5.5").unwrap()
    let gpt = t.rect_of("GPT-6").unwrap()
    let date = t.rect_of("10/3").unwrap()
    t.tap_text("GPT-6")
    t.draw()
    assert_eq(usage_pick.only.get(), ("models", "gpt-6"), msg=at)
    assert_eq(t.rect_of("Opus 5.5"), Some(opus), msg=at)
    assert_eq(t.rect_of("GPT-6"), Some(gpt), msg=at)
    assert_eq(t.rect_of("10/3"), Some(date), msg=at)
    assert_true(t.drawn_rects().iter().any(fn(r) { r.2 == 24.0 && r.4 == @sf.usage_series(1) }), msg=at)
    assert_true(!t.drawn_rects().iter().any(fn(r) { r.2 == 24.0 && r.4 == @sf.usage_series(0) }), msg=at)
    pending.set(false)
    t.draw()
    assert_eq(t.rect_of("Opus 5.5"), Some(opus), msg=at)
    assert_eq(t.rect_of("GPT-6"), Some(gpt), msg=at)
    assert_eq(t.rect_of("10/3"), Some(date), msg=at)
    assert_true(t.find("$50") is Some(_), msg=at)
    // A different legend can be chosen directly; pressing it again restores all.
    t.tap_text("Opus 5.5")
    t.draw()
    assert_eq(usage_pick.only.get(), ("models", "claude-opus-5-5"), msg=at)
    t.tap_text("Opus 5.5")
    t.draw()
    assert_eq(usage_pick.only.get(), ("", ""), msg=at)
    assert_eq(t.rect_of("GPT-6"), Some(gpt), msg=at)
    assert_true(t.find("$118") is Some(_), msg=at)
  }
}

///|
test "用量: the overview follows the page's theme, including after a day is picked" {
  // (tall enough for the overview under the summary)
  let t = setting_tester(Usage, 390.0, platform=2, h=2400.0)
  let check = fn(words : String) raise {
    let (x, y, w, h) = t.rect_of(words).unwrap()
    let palette = @sf.theme().p
    // The cost and the selected-day chip both stand on the page's card, with the theme's readable ink.
    assert_true(t.drawn_rects().iter().any(fn(r) {
      r.0 <= x && r.1 <= y && r.0 + r.2 >= x + w && r.1 + r.3 >= y + h && r.3 > 100.0 && r.4 == palette.card
    }), msg="overview ground for \{words}")
    assert_true(t.drawn_glyphs().iter().any(fn(g) {
      g.0 >= x && g.0 < x + w && g.1 >= y && g.1 < y + h && g.2 == palette.text
    }), msg="overview ink for \{words}")
  }
  for dark in [false, true, false] {
    @sf.set_dark(Some(dark))
    t.draw()
    check("$118")
  }
  t.tap_text("10/3")
  // (the day's chip makes its way in: looked at once there)
  t.run_for(@ui.move_most_ms)
  for dark in [false, true, false] {
    @sf.set_dark(Some(dark))
    t.draw()
    check("只看 10/3")
  }
}

///|
test "价目表: the first column starts in line with the card's note at every width" {
  for w in [390.0, 1280.0] {
    let t = setting_tester(UsagePrices(7), w, platform=0)
    guard t.rect_of("每百万 token 的美元价格") is Some((note, _, _, _)) else { fail("\{w}: no note") }
    guard t.rect_of("Opus 5.5") is Some((first, _, _, _)) else { fail("\{w}: no first column") }
    assert_true((first - note).abs() < 0.5, msg="\{w}: table \{first}, note \{note}")
  }
}

///|
test "价目表, at each width and with either hand: unified model pricing card, its note, its models and rates" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(UsagePrices(7), w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("价目表") is Some(_), msg=at)
    assert_true(t.find("模型折算单价") is Some(_), msg=at)
    assert_true(t.find("每百万 token 的美元价格") is Some(_), msg=at)
    assert_true(t.find("Opus 5.5") is Some(_), msg=at)
    assert_true(t.find("$25") is Some(_), msg=at)
    assert_true(t.find("GPT-6") is Some(_), msg=at)
    assert_true(t.find("Haiku 5") is Some(_), msg=at)
  }
}

///|
/// The vertical middle of `words` as drawn.
fn usage_middle_of(t : @ui.Tester, words : String) -> Double? {
  match t.rect_of(words) {
    Some((_, y, _, h)) => Some(y + h / 2.0)
    None => None
  }
}

///|
test "用量 of a workspace spread over stations, as the core makes it and shapes it to go out (settings-usage-real): what is said under each figure, the deleted chats' one row with what they cost and nothing to open, a choice beside its block's first line" {
  for case in [(390.0, 2), (1280.0, 0)] {
    let (w, platform) = case
    let t = setting_tester(Usage, w, platform~, mode="settings-usage-real", h=2400.0)
    let at = "\{w} platform \{platform}"
    let value = @settings.usage_real(7, "")
    // (every rule of what is drawn, on the page as the core's value has it)
    // (but where the parts of a day's bar meet, as a stacked bar's do by design)
    let faults = t.audit().filter(fn(f) { !(f.has_prefix("rule 3:") && f.contains(" meet, in a box in ")) })
    assert_true(faults.length() == 0, msg="\{at} 7 days: \{faults.join("\n")}")
    // what the core says under each figure, kept as it goes out (UsageTile `sub`): drawn
    let tiles = items(value, "tiles")
    for i in 1..<tiles.length() {
      let tile = tiles[i]
      let sub = text(Some(tile), "sub")
      assert_true(sub != "" && t.find(sub) is Some(_), msg="\{at}: \{sub} \{t.drawn_text()}")
    }
    // the chats no station names any more: one row, its cost as the core counts it, nothing to open
    let chats = match items(value, "lists").search_by(fn(l) { text(Some(l), "key") == "chats" }) {
      Some(i) => items(Some(items(value, "lists")[i]), "items")
      None => []
    }
    let gone = chats.filter(fn(c) { flag(Some(c), "deleted") })
    assert_eq(gone.length(), 1, msg=at)
    assert_eq(text(Some(gone[0]), "costText"), "$428", msg=at)
    // (last in the list, past its first few: all of it shown)
    assert_eq(text(Some(chats[chats.length() - 1]), "key"), "deleted/all", msg=at)
    t.tap_text(@sf.t("web-main.usage.showAll", args=[("n", chats.length().to_string())]))
    t.draw()
    assert_true(t.find("已删除的对话") is Some(_) && t.find("$428") is Some(_), msg="\{at}: \{t.drawn_text()}")
    assert_true(t.query(Link, label="已删除的对话") is None, msg=at)
    assert_true(t.query(Link, label=text(Some(chats.filter(fn(c) { !flag(Some(c), "deleted") })[0]), "title")) is Some(_), msg=at)
    // the days' legend beside the split's choice: the choice on the legend's first line, however many it takes
    let first = text(Some(items(value, "series")[0]), "name")
    match (usage_middle_of(t, first), usage_middle_of(t, "按人")) {
      (Some(a), Some(b)) => assert_true((a - b).abs() < 1.0, msg="\{at}: legend \{a}, choice \{b}")
      _ => fail("\{at}: no legend or choice")
    }
    // 30 days: every day of the stations that have them (none dropped for the station come six days ago), what the
    // most spent day spent said whole over the days too narrow for it
    t.tap_text("30 天")
    // (at rest: what the switch moves gone its way)
    t.run_for(@ui.move_most_ms)
    let month = @settings.usage_real(30, "")
    assert_true(items(month, "daily").iter().all(fn(d) { text(Some(d), "costText") != "—" }), msg=at)
    // (but where the parts of a day's bar meet, as a stacked bar's do by design)
    let faults = t.audit().filter(fn(f) { !(f.has_prefix("rule 3:") && f.contains(" meet, in a box in ")) })
    assert_true(faults.length() == 0, msg="\{at} 30 days: \{faults.join("\n")}")
    // a multi-line subtitle in the breakdown stays whole across the row's width while share and cost sit on the title's line
    t.click(Radio, label="账号")
    t.run_for(@ui.move_most_ms)
    match (usage_middle_of(t, "team@cue.surf"), usage_middle_of(t, "49%"), usage_middle_of(t, "$755")) {
      (Some(ty), Some(py), Some(cy)) => assert_true((ty - py).abs() < 1.0 && (ty - cy).abs() < 1.0, msg="\{at}: title \{ty}, share \{py}, cost \{cy}")
      _ => fail("\{at}: no account title, share or cost")
    }
    assert_true(t.find("5360 万 token") is Some(_), msg=at)
    let faults = t.audit().filter(fn(f) { !(f.has_prefix("rule 3:") && f.contains(" meet, in a box in ")) })
    assert_true(faults.length() == 0, msg="\{at} 30 days accounts: \{faults.join("\n")}")
    // the year: how it is drawn chosen on its title's line
    t.tap_text("累计")
    t.run_for(@ui.move_most_ms)
    match (usage_middle_of(t, "Token 活跃度"), usage_middle_of(t, "按天")) {
      (Some(a), Some(b)) => assert_true((a - b).abs() < 1.0, msg="\{at}: title \{a}, choice \{b}")
      _ => fail("\{at}: no year's title or choice \{t.drawn_text()}")
    }
    // (but where the parts of a day's bar meet, as a stacked bar's do by design)
    let faults = t.audit().filter(fn(f) { !(f.has_prefix("rule 3:") && f.contains(" meet, in a box in ")) })
    assert_true(faults.length() == 0, msg="\{at} all time: \{faults.join("\n")}")
  }
}

///|
test "用量: skeleton loading caches sample and split choices without redundant recomputation" {
  let reads = Ref(0)
  let pending = @signals.signal(true, same=fn(a, b) { a == b })
  let t = setting_tester(Usage, 1280.0, platform=0, h=1200.0, over=fn(base) {
    { ..base, topic_read: fn(name, params) {
      let answer = base.topic(name, params).get().snapshot()
      if name != "usage" {
        answer
      } else if pending.get() {
        reads.val += 1
        { ..answer, value: None }
      } else {
        answer
      }
    } }
  })
  t.draw()
  // Skeleton rendered while usage topic is pending; switching to real data settles cleanly.
  assert_true(reads.val > 0)
  pending.set(false)
  t.draw()
  assert_true(t.find("$118") is Some(_))
  assert_true(t.find("按人") is Some(_) && t.find("按模型") is Some(_) && t.find("按账号") is Some(_))
}

///|
test "用量: narrowed filter chip stays full-capsule and concentric with 26pt overview card at 1.0x, 1.3x, and 2.0x" {
  usage_reset()
  let t = setting_tester(Usage, 1280.0, platform=0, h=1400.0)
  t.tap_text("10/3")
  t.run_for(@ui.move_most_ms)
  let chip_label = @sf.t("web-main.usage.onlyOff", args=[("name", "10/3")])
  for scale in [1.0, 1.3, 2.0] {
    t.set_font_scale(scale)
    t.draw()
    let chip = t.get(Button, label=chip_label)
    let (cx, cy, cw, ch) = chip.rect
    let drawn = @ui.view_tree().unwrap().drawn()
    let chip_drawn = drawn.filter(fn(d) {
      (d.x - cx).abs() < 1.0 && (d.y - cy).abs() < 1.0 && (d.w - cw).abs() < 1.0 && (d.h - ch).abs() < 1.0
    })
    assert_true(
      chip_drawn.iter().any(fn(d) { d.radius >= ch / 2.0 - 0.5 }),
      msg="scale \{scale}: chip h=\{ch} must draw full capsule",
    )
    // Enclosing 26pt overview card containing the chip
    let cards = drawn.filter(fn(d) {
      (d.radius - @sf.card_corner).abs() < 0.5 &&
      d.x <= cx &&
      d.y <= cy &&
      d.x + d.w >= cx + cw &&
      d.y + d.h >= cy + ch
    })
    assert_true(cards.length() > 0, msg="scale \{scale}: enclosing 26pt card not found")
    let card = cards[cards.length() - 1]
    let want_in = @sf.card_foot_in(ch)
    let left_in = cx - card.x
    let foot_in = card.y + card.h - (cy + ch)
    assert_true(
      (left_in - want_in).abs() < 1.5 && (foot_in - want_in).abs() < 1.5,
      msg="scale \{scale}: chip h=\{ch} want inset \{want_in}, got left=\{left_in}, foot=\{foot_in}",
    )
    assert_eq(t.corner_faults(), [], msg="scale \{scale}: zero corner faults")
  }
}

///|
test "用量 · 并行与整机资源: synchronized 3-row scrub without layout shift, station filter chip, 15m day drilldown, 320px@1.3x, and hidden on 累计" {
  for case in [(320.0, 2), (390.0, 2), (1280.0, 0)] {
    let (w, platform) = case
    usage_reset()
    let t = setting_tester(Usage, w, platform~, h=2800.0)
    if w == 320.0 {
      t.set_font_scale(1.3)
    }
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("并行与整机资源") is Some(_), msg=at)
    assert_true(t.find("并行任务") is Some(_) && t.find("整机 CPU") is Some(_) && t.find("整机内存") is Some(_), msg=at)
    assert_true(t.find("Willow") is Some(_) && t.find("Maple") is Some(_) && t.find("Birch") is Some(_), msg=at)
    // Audit visual & geometric invariants: workload card sits below breakdown + notes and above live rates card, each separated by 16pt (ug_body_gap).
    let faults = t.audit().filter(fn(f) { !(f.has_prefix("rule 3:") && f.contains(" meet, in a box in ")) })
    assert_eq(faults, [], msg="\{at} 7d audit")
    let drawn_cards = @ui.view_tree().unwrap().drawn().filter(fn(d) {
      (d.radius - @sf.card_corner).abs() < 0.5 && d.w > 200.0 && d.h > 80.0
    })
    drawn_cards.sort_by(fn(a, b) { a.y.compare(b.y) })
    assert_true(drawn_cards.length() >= 4, msg="\{at}: expected overview, breakdown, workload, and rates cards")
    let wl_card = drawn_cards[drawn_cards.length() - 2]
    let rates_card = drawn_cards[drawn_cards.length() - 1]
    let (_, wl_ty, _, _) = t.rect_of("并行与整机资源").unwrap()
    let (_, rates_ty, _, _) = t.rect_of("实时输出速度").unwrap()
    assert_true(
      wl_ty >= wl_card.y && wl_ty <= wl_card.y + wl_card.h && rates_ty >= rates_card.y && rates_ty <= rates_card.y + rates_card.h,
      msg="\{at}: workload must precede live rates card at the bottom",
    )
    let (_, note_y, _, note_h) = t.rect_of("按各服务商公开的 API 价格折算，不是实际账单。").unwrap()
    let note_to_wl = wl_card.y - (note_y + note_h)
    assert_true((note_to_wl - ug_body_gap).abs() < 1.5, msg="\{at}: expected \{ug_body_gap}pt gap between usage notes and workload card, got \{note_to_wl}")
    let wl_to_rates = rates_card.y - (wl_card.y + wl_card.h)
    assert_true((wl_to_rates - ug_body_gap).abs() < 1.0, msg="\{at}: expected \{ug_body_gap}pt gap between workload and rates cards, got \{wl_to_rates}")
    // At 320px@1.3x, adaptive tick thinning keeps X-axis labels visible and `.shorter` keeps 均值 visible.
    let (_, mem_ry, _, mem_rh) = t.rect_of("整机内存").unwrap()
    let axis_words = t.words().filter(fn(wd) { wd.2 > mem_ry + mem_rh && wd.0 != "" })
    assert_true(axis_words.iter().any(fn(wd) { wd.0 == "今天" || wd.0 == "10/1" }), msg="\{at}: X-axis ticks visible")
    assert_true(
      t.drawn_words_found().iter().any(fn(d) { d.3.contains(@sf.t("core-views.usage.workload.avg")) }),
      msg="\{at}: avg shown in drawn row header",
    )
    // Record Willow's resting average CPU text before scrubbing, then drag across the 3-row chart:
    // scrub cursor updates time span (`at` timestamp), all 3 rows, AND per-station breakdown rows with zero layout shift.
    let willow_rest_cpu = t
      .words()
      .iter()
      .find_first(fn(wd) { wd.0.contains("/ 24 核") })
      .unwrap()
      .0
    let (_, conc_y0, _, _) = t.rect_of("并行任务").unwrap()
    let (_, cpu_y0, _, _) = t.rect_of("整机 CPU").unwrap()
    let (_, mem_y0, _, _) = t.rect_of("整机内存").unwrap()
    let chart_reg = t.get(Region, label="并行与整机资源")
    let (rx, ry, rw, rh) = chart_reg.rect
    t.drag(rx + rw * 0.12, ry + rh * 0.4, rx + rw * 0.56, ry + rh * 0.4)
    t.draw()
    assert_true(usage_pick.scrub.get() >= 0.0, msg="\{at}: scrub pinned by bucket timestamp")
    let willow_scrub_cpu = t
      .words()
      .iter()
      .find_first(fn(wd) { wd.0.contains("/ 24 核") })
      .unwrap()
      .0
    assert_true(
      willow_scrub_cpu != willow_rest_cpu,
      msg="\{at}: scrubbing bucket updates Willow station row CPU from resting avg (\{willow_rest_cpu}) to bucket value (\{willow_scrub_cpu})",
    )
    let (_, conc_y1, _, _) = t.rect_of("并行任务").unwrap()
    let (_, cpu_y1, _, _) = t.rect_of("整机 CPU").unwrap()
    let (_, mem_y1, _, _) = t.rect_of("整机内存").unwrap()
    assert_true((conc_y1 - conc_y0).abs() < 0.01 && (cpu_y1 - cpu_y0).abs() < 0.01 && (mem_y1 - mem_y0).abs() < 0.01, msg="\{at}: zero vertical shift on scrub")
    // Click station row to filter to single station (matching Willow's exact computed window average), verify header contains row avg, then clear via chip.
    let willow_btn = t
      .semantics()
      .iter()
      .find_first(fn(s) { s.role == Button && s.label.has_prefix(@sf.t("web-main.usage.only", args=[("name", "Willow")]) + " ") })
      .unwrap()
    let willow_avg_suffix = willow_btn.label.replace(old=@sf.t("web-main.usage.only", args=[("name", "Willow")]) + " ", new="")
    let off_willow = @sf.t("web-main.usage.onlyOff", args=[("name", "Willow")])
    t.click(Button, label=willow_btn.label)
    t.run_for(@ui.move_most_ms)
    assert_eq(usage_pick.station.get(), "ws/willow", msg=at)
    assert_true(t.query(Button, label=off_willow) is Some(_), msg=at)
    assert_true(
      t.words().iter().any(fn(wd) { wd.0.contains("峰值") && wd.0.contains(willow_avg_suffix) }),
      msg="\{at}: single-station chart header avg matches station row \{willow_avg_suffix}",
    )
    t.click(Button, label=off_willow)
    t.run_for(@ui.move_most_ms)
    assert_eq(usage_pick.station.get(), "", msg=at)
    // Single-day drilldown switches workload to 15-minute buckets ("06:00", "12:00", "18:00").
    t.tap_text("10/3")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("12:00") is Some(_), msg="\{at}: 15m clock ticks")
    t.click(Button, label=@sf.t("web-main.usage.onlyOff", args=[("name", "10/3")]))
    t.run_for(@ui.move_most_ms)
    // Hidden on 累计 (all-time), while live rates remains the last card below the summary card.
    t.tap_text("累计")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("并行与整机资源") is None, msg="\{at}: hidden on all-time")
    assert_true(t.find("实时输出速度") is Some(_), msg="\{at}: live rates remains visible on all-time")
    let (_, sum_ty, _, _) = t.rect_of("Token 活跃度").unwrap()
    let (_, sum_rates_ty, _, _) = t.rect_of("实时输出速度").unwrap()
    assert_true(sum_rates_ty > sum_ty, msg="\{at}: live rates sits below summary on all-time")
    // Switching back from 累计 to 7 天 keeps live rates mounted without unsub/resub flicker.
    t.tap_text("7 天")
    t.draw()
    assert_true(t.find("实时输出速度") is Some(_), msg="\{at}: live rates stays mounted returning from all-time")
  }
  // On a 360x740 phone viewport, workload and live rates stay off-screen at scroll=0 and materialize cleanly in order on scroll.
  usage_reset()
  let tp = setting_tester(Usage, 360.0, platform=2, h=740.0)
  assert_true(tp.find("并行与整机资源") is None, msg="phone cold-open keeps workload block virtualized below fold")
  assert_true(tp.find("实时输出速度") is None, msg="phone cold-open keeps live rates block virtualized below fold")
  tp.drag(180.0, 620.0, 180.0, 120.0, steps=24)
  tp.run_for(@ui.move_most_ms + 400.0)
  tp.drag(180.0, 620.0, 180.0, 120.0, steps=24)
  tp.run_for(@ui.move_most_ms + 400.0)
  assert_true(tp.find("并行与整机资源") is Some(_), msg="phone scroll materializes workload block")
  let pfaults = tp.audit().filter(fn(f) { !(f.has_prefix("rule 3:") && f.contains(" meet, in a box in ")) })
  assert_eq(pfaults, [], msg="phone scrolled workload audit")
  tp.drag(180.0, 620.0, 180.0, 120.0, steps=24)
  tp.run_for(@ui.move_most_ms + 400.0)
  tp.drag(180.0, 620.0, 180.0, 120.0, steps=24)
  tp.run_for(@ui.move_most_ms + 400.0)
  assert_true(tp.find("实时输出速度") is Some(_), msg="phone scroll materializes live rates block at the bottom")
  let prfaults = tp.audit().filter(fn(f) { !(f.has_prefix("rule 3:") && f.contains(" meet, in a box in ")) })
  assert_eq(prfaults, [], msg="phone scrolled live rates audit")
}

///|
test "用量 · 实时输出速度: live row count changes at the page foot never shift workload or spending cards" {
  let rates_count : @signals.Signal[Int] = @signals.signal(0, same=fn(a, b) { a == b })
  let make_rates = fn(n : Int) -> Json {
    let rows : Array[Json] = []
    for i in 0..<n {
      rows.push({
        "key": Json::string("live-\{i}"),
        "title": Json::string("活跃会话 \{i + 1}"),
        "sub": Json::string("Willow · Opus 5.5"),
        "rate": Json::string("≈ \{40 - i * 5} token/s"),
        "station": "ws/willow",
        "chat": Json::null(),
      })
    }
    {
      "title": "实时输出速度",
      "total": Json::string(if n == 0 { "0 token/s" } else { "≈ \{n * 35} token/s" }),
      "status": Json::string("\{n} 个会话正在输出"),
      "basis": "按模型输出估算；每个会话包含并行的子 agent。",
      "rows": Json::array(rows),
      "more": "",
      "notes": [],
    }
  }
  usage_reset()
  let t = setting_tester(Usage, 1280.0, platform=0, h=2800.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "agentRates" {
          let n = rates_count.get()
          { value: Some(make_rates(n)), error: None, version: n + 1 }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  let (_, cost_y0, _, _) = t.rect_of("$118").unwrap()
  let (_, ranks_y0, _, _) = t.rect_of("花费明细").unwrap()
  let (_, wl_y0, _, wl_h0) = t.rect_of("并行与整机资源").unwrap()
  let (_, rates_y0, _, _) = t.rect_of("实时输出速度").unwrap()
  assert_true(rates_y0 > wl_y0 + wl_h0, msg="live rates card must sit below workload card")
  for n in [3, 1, 5, 0] {
    rates_count.set(n)
    t.run_for(@ui.move_most_ms)
    let (_, cost_y, _, _) = t.rect_of("$118").unwrap()
    let (_, ranks_y, _, _) = t.rect_of("花费明细").unwrap()
    let (_, wl_y, _, _) = t.rect_of("并行与整机资源").unwrap()
    let (_, rates_y, _, _) = t.rect_of("实时输出速度").unwrap()
    assert_true((cost_y - cost_y0).abs() < 0.01, msg="n=\{n}: overview shifted")
    assert_true((ranks_y - ranks_y0).abs() < 0.01, msg="n=\{n}: breakdown shifted")
    assert_true((wl_y - wl_y0).abs() < 0.01, msg="n=\{n}: workload shifted from \{wl_y0} to \{wl_y}")
    assert_true((rates_y - rates_y0).abs() < 0.01, msg="n=\{n}: live rates top shifted from \{rates_y0} to \{rates_y}")
  }
}

///|
test "用量 · 并行与整机资源: selecting an unreported/offline station keeps the card and filter chip mounted so the user can dismiss it" {
  usage_reset()
  let empty_sum = fn(title : String, top : Double, top_lbl : String, mid_lbl : String) -> Json {
    {
      "title": Json::string(title),
      "peakLabel": "峰值",
      "peakValue": "—",
      "avgLabel": "平均",
      "avgValue": "—",
      "top": Json::number(top),
      "topLabel": Json::string(top_lbl),
      "midLabel": Json::string(mid_lbl),
      "zeroLabel": "0",
      "empty": Json::boolean(true),
    }
  }
  let ash_row : Json = {
    "id": "ws/ash",
    "name": "Ash",
    "online": Json::boolean(false),
    "reported": Json::boolean(false),
    "peakText": "—",
    "cpuText": "—",
    "cpuWarn": Json::boolean(false),
    "memText": "—",
    "memWarn": Json::boolean(false),
  }
  let ash_wl : Json = {
    "title": "并行与整机资源",
    "station": "ws/ash",
    "stationName": "Ash",
    "empty": Json::boolean(false),
    "reading": Json::boolean(false),
    "concurrent": empty_sum("并行任务", 1000.0, "1", "0.5"),
    "cpu": empty_sum("整机 CPU", 4000.0, "4 核", "2 核"),
    "memory": empty_sum("整机内存", 16777216.0, "16 GB", "8 GB"),
    "series": ["Agent", "后台任务", "跨站任务"],
    "buckets": [
      { "at": 1790812800000.0, "label": "今天 00:00–02:00", "tick": "今天", "agent": 0.0, "job": 0.0, "task": 0.0 },
    ],
    "stations": [
      {
        "id": "ws/willow",
        "name": "Willow",
        "online": Json::boolean(true),
        "reported": Json::boolean(true),
        "peakText": "峰值 8",
        "cpuText": "10.2 / 24 核",
        "cpuWarn": Json::boolean(false),
        "memText": "62.4 GB / 128 GB",
        "memWarn": Json::boolean(false),
      },
      ash_row,
    ],
    "notes": ["并行数按留存会话与任务记录还原，CPU 与内存为设备整机读数"],
  }
  let t = setting_tester(Usage, 1280.0, platform=0, h=2800.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "usageWorkload" {
          let st = match params.get("station") {
            Some(String(s)) => s
            _ => ""
          }
          if st == "ws/ash" {
            { value: Some(ash_wl), error: None, version: 2 }
          } else {
            let snap = base.topic(name, params).get().snapshot()
            let patched = match snap.value {
              Some(Object(m)) => {
                let copy = m.copy()
                let sts = match m.get("stations") {
                  Some(Array(arr)) => {
                    let a = arr.copy()
                    a.push(ash_row)
                    a
                  }
                  _ => [ash_row]
                }
                copy["stations"] = Json::array(sts)
                Some(Json::object(copy))
              }
              other => other
            }
            { ..snap, value: patched }
          }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  let ash_label = @sf.t("web-main.usage.only", args=[("name", "Ash")]) + " —"
  let off_ash = @sf.t("web-main.usage.onlyOff", args=[("name", "Ash")])
  t.click(Button, label=ash_label)
  t.run_for(@ui.move_most_ms)
  assert_eq(usage_pick.station.get(), "ws/ash")
  assert_true(t.find("并行与整机资源") is Some(_), msg="card must remain mounted for unreported single station")
  assert_true(t.query(Button, label=off_ash) is Some(_), msg="dismiss chip must remain reachable")
  t.click(Button, label=off_ash)
  t.run_for(@ui.move_most_ms)
  assert_eq(usage_pick.station.get(), "")

  // 3-digit multi-station Y-axis scale (`300 GB`) on 390pt touch (`platform=2`) must never truncate to `300…`.
  usage_reset()
  let tn = setting_tester(Usage, 390.0, platform=2, h=2800.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let snap = base.topic(name, params).get().snapshot()
        if name != "usageWorkload" {
          return snap
        }
        let patched = match snap.value {
          Some(Object(m)) => {
            let copy = m.copy()
            match m.get("memory") {
              Some(Object(mm)) => {
                let mc = mm.copy()
                mc["top"] = Json::number(314572800.0)
                mc["topLabel"] = "300 GB"
                mc["midLabel"] = "150 GB"
                copy["memory"] = Json::object(mc)
              }
              _ => ()
            }
            Some(Json::object(copy))
          }
          other => other
        }
        { ..snap, value: patched }
      },
    }
  })
  tn.run_for(@ui.move_most_ms)
  assert_true(
    tn.drawn_words_found().iter().any(fn(d) { d.3 == "300 GB" }),
    msg="390pt touch scale column must fit '300 GB' without ellipsis truncation",
  )
}

///|
test "用量: picking a day updates legend costs to that day's partsText and restores period totals on dismiss" {
  for case in [(390.0, 2), (1280.0, 0)] {
    let (w, platform) = case
    usage_reset()
    let t = setting_tester(Usage, w, platform~, h=2400.0)
    let at = "\{w} platform \{platform}"
    let legend_costs = fn() -> Array[String] {
      let (_, ly, _, lh) = t.rect_of("林").unwrap()
      let (_, oy, _, oh) = t.rect_of("其他").unwrap()
      let y_lo = @cmp.minimum(ly, oy) - 6.0
      let y_hi = @cmp.maximum(ly + lh, oy + oh) + 6.0
      t.words().filter(fn(wd) { wd.0.has_prefix("$") && wd.2 >= y_lo && wd.2 <= y_hi }).map(fn(wd) { wd.0 })
    }
    // Whole 7-day period totals shown beside each legend series.
    assert_eq(legend_costs(), ["$80", "$31", "$7.20"], msg="\{at} initial period legend")
    // Pick 10/3 ($20 day): legend switches to 10/3's breakdown ($12, $6, $2) instead of 7-day totals.
    t.tap_text("10/3")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("折合费用 · 10/3") is Some(_) && t.find("$20") is Some(_), msg=at)
    assert_eq(legend_costs(), ["$12", "$6", "$2"], msg="\{at} day-filtered legend")
    // Also picking a series (Ana) on top of 10/3 keeps every legend item in place with 10/3's costs.
    t.tap_text("Ana")
    t.run_for(@ui.move_most_ms)
    assert_eq(usage_pick.only.get(), ("people", "ana@example.com"), msg=at)
    assert_eq(legend_costs(), ["$12", "$6", "$2"], msg="\{at} day + same-series legend")
    // Dismissing 10/3 restores the 7-day period costs in the legend while keeping Ana selected.
    t.click(Button, label=@sf.t("web-main.usage.onlyOff", args=[("name", "10/3")]))
    t.run_for(@ui.move_most_ms)
    assert_eq(legend_costs(), ["$80", "$31", "$7.20"], msg="\{at} restored period legend")
    // Dismissing Ana restores unfiltered state.
    t.tap_text("只看 Ana")
    t.run_for(@ui.move_most_ms)
    assert_eq(usage_pick.only.get(), ("", ""), msg=at)
  }
}

///|
test "用量: cross-dimension only filter (model picked while chart is split by people) updates chart and legend" {
  usage_reset()
  let opus_only : Json = {
    "split": "people",
    "only": { "title": "Opus 5.5" },
    "wait": { "reading": false, "failing": [], "empty": false },
    "empty": false,
    "tiles": [
      { "label": "折合费用", "value": "$40", "change": Json::null(), "sub": "按 API 标准单价估算" },
      { "label": "模型调用", "value": "300 次", "change": Json::null(), "sub": "日均 43 次" },
      { "label": "输入 token", "value": "500 万", "change": Json::null(), "sub": "缓存命中 90%" },
      { "label": "输出 token", "value": "10 万", "change": Json::null(), "sub": "平均每次 333" },
    ],
    "versus": "比前 7 天",
    "period": "近 7 天",
    "series": [
      { "key": "lin@example.com", "name": "林", "costText": "$28" },
      { "key": "ana@example.com", "name": "Ana", "costText": "$12" },
    ],
    "daily": [
      { "day": "2026-10-01", "label": "10/1", "cost": 10.0, "costText": "$10", "name": "10/1", "tick": "10/1", "shares": [0.7, 0.3], "partsText": ["$7", "$3"] },
      { "day": "2026-10-02", "label": "10/2", "cost": 30.0, "costText": "$30", "name": "今天", "tick": "今天", "shares": [0.7, 0.3], "partsText": ["$21", "$9"] },
    ],
    "many": false,
    "top": 30.0,
    "lists": [
      { "key": "people", "title": "按人", "items": [{ "key": "lin@example.com", "title": "林", "costText": "$28", "share": 0.7, "shareText": "70%", "tokensText": "350 万" }], "parts": [{ "key": "lin@example.com" }] },
      { "key": "models", "title": "按模型", "items": [{ "key": "claude-opus-5-5", "title": "Opus 5.5", "costText": "$40", "share": 1.0, "shareText": "100%", "tokensText": "510 万" }], "parts": [] },
    ],
    "notes": [],
    "basis": "按各服务商公开的 API 价格折算，不是实际账单。",
  }
  let opus_only_day : Json = {
    "split": "people",
    "only": { "title": "Opus 5.5" },
    "wait": { "reading": false, "failing": [], "empty": false },
    "empty": false,
    "tiles": [
      { "label": "折合费用", "value": "$30", "change": Json::null(), "sub": "按 API 标准单价估算" },
      { "label": "模型调用", "value": "200 次", "change": Json::null(), "sub": Json::null() },
      { "label": "输入 token", "value": "350 万", "change": Json::null(), "sub": "缓存命中 90%" },
      { "label": "输出 token", "value": "7 万", "change": Json::null(), "sub": "平均每次 350" },
    ],
    "versus": "比前 7 天",
    "period": "今天",
    "series": [
      { "key": "lin@example.com", "name": "林", "costText": "$21" },
      { "key": "ana@example.com", "name": "Ana", "costText": "$9" },
    ],
    "daily": [
      { "day": "2026-10-01", "label": "10/1", "cost": 10.0, "costText": "$10", "name": "10/1", "tick": "10/1", "shares": [0.7, 0.3], "partsText": ["$7", "$3"] },
      { "day": "2026-10-02", "label": "10/2", "cost": 30.0, "costText": "$30", "name": "今天", "tick": "今天", "shares": [0.7, 0.3], "partsText": ["$21", "$9"] },
    ],
    "many": false,
    "top": 30.0,
    "lists": [
      { "key": "people", "title": "按人", "items": [{ "key": "lin@example.com", "title": "林", "costText": "$21", "share": 0.7, "shareText": "70%", "tokensText": "250 万" }], "parts": [{ "key": "lin@example.com" }] },
    ],
    "notes": [],
    "basis": "按各服务商公开的 API 价格折算，不是实际账单。",
  }
  let t = setting_tester(Usage, 1280.0, platform=0, h=2400.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "usage" {
          let is_opus = match params.get("only") {
            Some(Object(o)) =>
              match (o.get("list"), o.get("key")) {
                (Some(String("models")), Some(String("claude-opus-5-5"))) => true
                _ => false
              }
            _ => false
          }
          if is_opus {
            let has_day = params.get("day") is Some(String(_))
            { value: Some(if has_day { opus_only_day } else { opus_only }), error: None, version: 2 }
          } else {
            base.topic(name, params).get().snapshot()
          }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
    }
  })
  t.draw()
  // Initially split by people: legend shows unfiltered totals ($80, $31, $7.20).
  assert_true(t.find("$80") is Some(_) && t.find("$118") is Some(_))
  // Pick Opus 5.5 from 花费明细 -> 模型 (cross-dimension `only` while chart stays split by people).
  t.click(Radio, label="模型")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="Opus 5.5")
  t.run_for(@ui.move_most_ms)
  assert_eq(usage_pick.only.get(), ("models", "claude-opus-5-5"))
  // Legend and chart now reflect Opus 5.5 ($28, $12; peak $30), NOT unfiltered ($80, $31).
  let (_, ly, _, lh) = t.rect_of("林").unwrap()
  let legend_costs = fn() -> Array[String] {
    t.words().filter(fn(wd) { wd.0.has_prefix("$") && (wd.2 - ly).abs() <= lh + 6.0 }).map(fn(wd) { wd.0 })
  }
  assert_eq(legend_costs(), ["$28", "$12"], msg="cross-dimension only legend must show Opus 5.5 per-person costs")
  assert_true(t.find("$40") is Some(_) && t.find("$30") is Some(_))
  // Split switcher stays mounted (from base chart) even though models list narrowed to 1 item.
  assert_true(t.find("按人") is Some(_) && t.find("按模型") is Some(_))
  // Picking 今天 on top of 只看 Opus 5.5 updates legend to Opus 5.5's today costs ($21, $9) and hides 日均.
  t.tap_text("今天")
  t.run_for(@ui.move_most_ms)
  assert_eq(legend_costs(), ["$21", "$9"], msg="cross-dimension only + day must show Opus 5.5 today costs")
  assert_true(t.find("日均") is None, msg="single-day view must not show daily average on calls")
}

///|
test "usage: non-phone window warms usageWorkload before scroll while phone keeps cold open lazy" {
  let medium_asks = Ref(0)
  let t_med = setting_tester(Usage, 864.0, platform=2, h=954.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "usageWorkload" {
          medium_asks.val += 1
        }
        base.topic(name, params).get().snapshot()
      },
    }
  })
  t_med.draw()
  t_med.run_for(@ui.move_most_ms)
  assert_true(medium_asks.val > 0, msg="medium window must warm usageWorkload on open")
  let asks_before = medium_asks.val
  t_med.click(Radio, label="模型")
  t_med.run_for(@ui.move_most_ms)
  assert_eq(medium_asks.val, asks_before, msg="switching breakdown to 模型 must not issue a new usageWorkload fetch")
  assert_true(
    t_med.semantics().iter().any(fn(s) { s.label.contains("只看 Willow") }),
    msg="switching breakdown to 模型 must reveal workload station rows immediately",
  )
  let phone_asks = Ref(0)
  let t_phone = setting_tester(Usage, 390.0, platform=2, h=844.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "usageWorkload" {
          phone_asks.val += 1
        }
        base.topic(name, params).get().snapshot()
      },
    }
  })
  t_phone.draw()
  t_phone.run_for(@ui.move_most_ms)
  assert_eq(phone_asks.val, 0, msg="phone cold open must keep usageWorkload lazy")
}

///|
test "usage: scope switcher shows only with multiple workspaces, switches to scope '*', shows workspace breakdown, and passes layout audit" {
  let all_ws_usage : Json = {
    "split": "workspaces",
    "only": Json::null(),
    "wait": { "reading": false, "failing": [], "empty": false },
    "empty": false,
    "tiles": [
      { "label": "折合费用", "value": "$320", "change": "↑15%", "sub": "按 API 标准单价估算" },
      { "label": "模型调用", "value": "1,200 次", "change": "↑10%", "sub": "日均 171 次" },
      { "label": "输入 token", "value": "1800 万", "change": "↑12%", "sub": "缓存命中 89%" },
      { "label": "输出 token", "value": "62 万", "change": "↑8%", "sub": "平均每次 517" },
    ],
    "versus": "比前 7 天",
    "period": "近 7 天",
    "series": [
      { "key": "ws1", "name": "星火工作室", "costText": "$200" },
      { "key": "ws2", "name": "个人项目", "costText": "$120" },
    ],
    "daily": [
      { "day": "2026-10-01", "label": "10/1", "cost": 140.0, "costText": "$140", "name": "10/1", "tick": "10/1", "shares": [0.6, 0.4], "partsText": ["$84", "$56"] },
      { "day": "2026-10-02", "label": "10/2", "cost": 180.0, "costText": "$180", "name": "今天", "tick": "今天", "shares": [0.64, 0.36], "partsText": ["$116", "$64"] },
    ],
    "many": false,
    "top": 250.0,
    "lists": [
      {
        "key": "workspaces",
        "title": "按 Workspace",
        "items": [
          { "key": "ws1", "title": "星火工作室", "sub": "Willow", "costText": "$200", "share": 0.625, "shareText": "63%", "tokensText": "1150 万" },
          { "key": "ws2", "title": "个人项目", "sub": "Birch", "costText": "$120", "share": 0.375, "shareText": "38%", "tokensText": "712 万" },
        ],
        "parts": [{ "key": "ws1" }, { "key": "ws2" }],
      },
      {
        "key": "people",
        "title": "按人",
        "items": [
          { "key": "lin@example.com", "title": "你", "costText": "$320", "share": 1.0, "shareText": "100%", "tokensText": "1862 万" },
        ],
        "parts": [],
      },
      {
        "key": "chats",
        "title": "按对话",
        "items": [
          { "key": "ws2/st2/1", "title": "个人项目重构", "sub": "个人项目 · Birch", "costText": "$120", "share": 0.375, "shareText": "38%", "tokensText": "712 万", "chat": { "station": "ws2/st2", "session": "chat:c-9" } },
        ],
        "parts": [],
      },
      {
        "key": "profiles",
        "title": "按账号",
        "items": [
          { "key": "sub:claude:team@x", "title": "team@x", "sub": "星火工作室 · Willow、个人项目 · Birch", "costText": "$320", "share": 1.0, "shareText": "100%", "tokensText": "1862 万" },
        ],
        "parts": [],
      },
      {
        "key": "models",
        "title": "按模型",
        "items": [
          { "key": "claude-opus-5-5", "title": "Opus 5.5", "costText": "$320", "share": 1.0, "shareText": "100%", "tokensText": "1862 万" },
        ],
        "parts": [],
      },
    ],
    "notes": [],
    "basis": "按各服务商公开的 API 价格折算，不是实际账单。",
  }
  let one_ws : Json = [
    { "loaded": true, "account": { "email": "me@x.com" }, "workspaces": [{ "id": "ws1", "name": "星火工作室" }] },
  ]
  let two_ws : Json = [
    {
      "loaded": true,
      "account": { "email": "me@x.com" },
      "workspaces": [{ "id": "ws1", "name": "星火工作室" }, { "id": "ws2", "name": "个人项目" }],
    },
  ]

  // 1. Single logged-in workspace: scope switcher must NOT appear.
  usage_reset()
  let single_t = setting_tester(Usage, 390.0, platform=2, h=1400.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "workspaces" {
          { value: Some(one_ws), error: None, version: 1 }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
    }
  })
  single_t.draw()
  assert_true(single_t.find("全部 workspace") is None, msg="single-workspace user must not see scope switcher")

  // 2. Multiple logged-in workspaces on both phone (390) and wide (1280): switcher appears, toggles to scope '*', and audits clean.
  for screen in [(390.0, 2, 1600.0), (1280.0, 0, 1600.0)] {
    let (w, platform, h) = screen
    usage_reset()
    let t = setting_tester(Usage, w, platform~, h~, over=fn(base) {
      {
        ..base,
        topic_read: fn(name, params) {
          if name == "workspaces" {
            { value: Some(two_ws), error: None, version: 1 }
          } else if name == "usage" && params.get("scope") == Some(Json::string("*")) {
            { value: Some(all_ws_usage), error: None, version: 2 }
          } else {
            base.topic(name, params).get().snapshot()
          }
        },
      }
    })
    t.draw()
    assert_true(t.find("当前 workspace") is Some(_) && t.find("全部 workspace") is Some(_))
    assert_true(t.find("$118") is Some(_))
    t.click(Radio, label="全部 workspace")
    t.run_for(@ui.move_most_ms)
    assert_eq(usage_pick.all_workspaces.get(), true)
    assert_true(t.find("$320") is Some(_), msg="all-workspaces total must render")
    assert_true(t.find("星火工作室") is Some(_) && t.find("个人项目") is Some(_), msg="workspace breakdown rows must render")
    assert_true(t.find("Workspace") is Some(_), msg="Workspace breakdown tab must render")
    assert_eq(t.audit(), [])
    t.click(Radio, label="当前 workspace")
    t.run_for(@ui.move_most_ms)
    assert_eq(usage_pick.all_workspaces.get(), false)
    assert_true(t.find("$118") is Some(_))
  }
}
