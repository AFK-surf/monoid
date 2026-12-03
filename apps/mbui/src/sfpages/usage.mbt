// 用量, one page in every frame (still.fail web/src/cloud/settings.tsx UsageSettings; the narrow app's mobile/Usage.tsx;
// Usage.tsx; Usage.css.ts): what the agents spent over the last 7 or 30 days (picked at the page's head), as the core's
// `usage` view says it, laid out by what someone opening it wants to know, most first:
// as Codex's usage history:
// - how much the agents used, and on what: the cost of the days large (the one figure the models' tokens add up to),
//   against the days before as many; the days' bars, each split by who spent it or by model (as picked; by model
//   where one person did), the parts named, one pressed seen alone; a day pressed seen alone;
// - what it went to: the chats that cost the most, each with who it was for and its model and its share, opened from
//   there (what can be done about it is done in a chat: one idling, one on too dear a model).
// Not here: the subscriptions' allowances (the profiles' page says them, now), nor the calls and tokens (no model's
// tokens are another's: nothing to decide by).
// Everything shown is the core's: the page only picks the days, the split, the one alone and the day.
//
// Laid out as Codex's `/usage` with still.fail's own figures (the user, 2026-11-02: 「抄 codex」「连续多少天那个没用
// 」).

///|
/// What the page picked: its days, how the summary's year is drawn (0 by day, 1 by week, 2 their running total), what
/// the days' bars are split by ("" the core's choice), the day seen alone ("" all),
/// whether all the chats are shown, and the one seen alone (its list and key; "" none).
priv struct UsagePick {
  days : @signals.Signal[Int]
  summary : @signals.Signal[Bool]
  year : @signals.Signal[Int]
  split : @signals.Signal[String]
  rank : @signals.Signal[String]
  day : @signals.Signal[String]
  all : @signals.Signal[Bool]
  only : @signals.Signal[(String, String)]
  station : @signals.Signal[String]
  scrub : @signals.Signal[Double]
  all_workspaces : @signals.Signal[Bool]
}

///|
// kept across runs: said by the page's picks; usage_reset puts it back
let usage_pick : UsagePick = {
  days: @signals.signal(7, same=fn(a, b) { a == b }),
  summary: @signals.signal(false, same=fn(a, b) { a == b }),
  year: @signals.signal(0, same=fn(a, b) { a == b }),
  split: @signals.signal("", same=fn(a, b) { a == b }),
  rank: @signals.signal("chats", same=fn(a, b) { a == b }),
  day: @signals.signal("", same=fn(a, b) { a == b }),
  all: @signals.signal(false, same=fn(a, b) { a == b }),
  only: @signals.signal(("", ""), same=fn(a, b) { a == b }),
  station: @signals.signal("", same=fn(a, b) { a == b }),
  scrub: @signals.signal(-1.0, same=fn(a, b) { a == b }),
  all_workspaces: @signals.signal(false, same=fn(a, b) { a == b }),
}

///|
fn usage_reset() -> Unit {
  usage_pick.days.set(7)
  usage_pick.summary.set(false)
  usage_pick.year.set(0)
  usage_pick.split.set("")
  usage_pick.rank.set("chats")
  usage_pick.day.set("")
  usage_pick.all.set(false)
  usage_pick.only.set(("", ""))
  usage_pick.station.set("")
  usage_pick.scrub.set(-1.0)
  usage_pick.all_workspaces.set(false)
}

///|
/// Scope sentinel matching `ALL_WORKSPACES_SCOPE` in `client/core-ts/src/views/usage.ts`.
let usage_all_scope : String = "*"

///|
fn usage_scope(here : Here, all_workspaces : Bool) -> String {
  if all_workspaces { usage_all_scope } else { here.workspace }
}

///|
/// The days the page shows.
// kept across runs: a table, never written
let usage_days_choices : Array[Int] = [7, 30]

///|
/// What the page asks of the core (a topic and its params): its `usage` view of its workspace's `days`, `split` ("" the
/// core's choice), of the one picked alone (`only`: its list and key), of the day picked (`day`). The chart's is asked
/// with neither: it keeps the whole period and all its parts, so picks do not replace its legend or scale.
fn usage_ask(
  here : Here,
  days : Int,
  split : String,
  only? : (String, String) = ("", ""),
  day? : String = "",
  all_workspaces? : Bool = false,
) -> (String, Map[String, Json]) {
  let args : Map[String, Json] = { "scope": str(usage_scope(here, all_workspaces)), "days": Json::number(days.to_double()) }
  if only.0 != "" {
    args["only"] = { "list": str(only.0), "key": str(only.1) }
  }
  if split != "" {
    args["split"] = str(split)
  }
  if day != "" {
    args["day"] = str(day)
  }
  ("usage", args)
}

///|
/// Synchronized concurrency and machine resource workload subscription (`usageWorkload`).
fn usage_workload_ask(
  here : Here,
  days : Int,
  day? : String = "",
  station? : String = "",
  all_workspaces? : Bool = false,
) -> (String, Map[String, Json]) {
  let args : Map[String, Json] = { "scope": str(usage_scope(here, all_workspaces)), "days": Json::number(days.to_double()) }
  if day != "" {
    args["day"] = str(day)
  }
  if station != "" {
    args["station"] = str(station)
  }
  ("usageWorkload", args)
}

///|
/// What the page reads as it is drawn with these picks (usage_ask's): what was spent, then the chart's, and the workload's.
fn usage_reads(
  here : Here,
  days : Int,
  split : String,
  only : (String, String),
  day : String,
  station : String,
  all_workspaces? : Bool = false,
) -> Array[(String, Map[String, Json])] {
  let out = [usage_ask(here, days, split, only~, day~, all_workspaces~), usage_ask(here, days, split, all_workspaces~)]
  if (@sfbase.usage_workload_enabled.val)() {
    out.push(usage_workload_ask(here, days, day~, station~, all_workspaces~))
  }
  out
}

///|
/// What usage_node's readers say they have read anew by, what a choice pressed asked handed to them (sfbase's
/// switch_answered, shown_read).
// kept across runs: a name, never written
let usage_shown_at : String = "usage"

///|
/// The part picked in this chart, if the pick belongs to its split.
fn usage_chart_only(v : Json?) -> String {
  let (list, key) = usage_pick.only.get()
  if list != "" && list == text(v, "split") { key } else { "" }
}

///|
/// What was spent, made up, for what the page shows while it is read (usage_shown in its bones): the totals, a week's
/// days, a few chats and the makeup.
fn usage_sample() -> Json {
  let w = fn(n : Int) { Json::string(@sf.sample_words(n)) }
  let costs = [3.0, 5.0, 2.0, 6.0, 4.0, 7.0, 5.0]
  let top = 8.0
  let items = fn(n : Int) {
    Json::array(
      [0.5, 0.3, 0.15, 0.05].mapi(fn(i, share) {
        Json::object({
          "key": Json::string("sample\{n}/\{i}"),
          "title": w(4),
          "sub": w(6),
          "costText": w(3),
          "shareText": w(2),
          "share": Json::number(share),
        })
      }),
    )
  }
  let list = fn(key : String, n : Int) {
    Json::object({ "key": Json::string(key), "title": w(2), "items": items(n), "parts": items(n) })
  }
  {
    "tiles": Json::array([0, 1, 2, 3].map(fn(_) { Json::object({ "label": w(2), "value": w(4), "sub": w(5) }) })),
    "daily": Json::array(
      costs.mapi(fn(i, cost) {
        Json::object({
          "day": Json::string("sample" + i.to_string()),
          "name": w(3),
          "tick": w(3),
          "costText": w(4),
          "callsText": w(3),
          "cost": Json::number(cost),
        })
      }),
    ),
    "top": Json::number(top),
    "ticks": [{ "value": Json::number(top / 2.0), "label": w(2) }, { "value": Json::number(top), "label": w(2) }],
    "lists": [list("people", 0), list("chats", 1), list("profiles", 2), list("models", 3)],
    "basis": w(24),
  }
}

///|
/// A list of numbers of `v`'s at `key` (none where it is not one).
fn numbers(v : Json?, key : String) -> Array[Double] {
  match field(v, key) {
    Some(Array(xs)) =>
      xs.map(fn(x) {
        match x {
          Number(n, ..) => n
          _ => 0.0
        }
      })
    _ => []
  }
}

///|
/// A part's colour: the first four's own, the rest's (其他, no key) the theme's grey.
fn usage_series_ink(series : Array[Json], i : Int) -> Int64 {
  if i < series.length() && text(Some(series[i]), "key") == "" {
    @sf.theme().p.subtle
  } else {
    @sf.usage_series(i)
  }
}

///|
/// The first of the chats shown until all are asked for (Ranking's `first`).
let ug_first : Int = 8

///|
// kept across runs: a value (no field of it changes)
let ug_hero_label : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, color=Muted, w=@sf.grow)

///|
// kept across runs: a value (no field of it changes)
let ug_prices_words : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_prices_lit : @ui.TextStyle = ug_prices_words.then(@ui.text_style(color=Fg))

///|
/// The cost of the days (the page's one figure on its own: a large title's words).
// kept across runs: a value (no field of it changes)
let ug_hero_value : @ui.TextStyle = @ui.text_style(size=Xl5, weight=Bold, tracking=Tight, color=Fg, wrap=false)

///|
/// A change: its figure in the words' ink, what it is against muted.
// kept across runs: a value (no field of it changes)
let ug_change : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, weight=Medium, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_change_versus : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false)

///|
/// A figure: its value large and bold, what it is muted under it (Codex's bold over secondary), both in the middle.
// kept across runs: a value (no field of it changes)
let ug_figure_value : @ui.TextStyle = @ui.text_style(size=Xl2, leading=L8, weight=Bold, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_figure_label : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_grid_label : @ui.TextStyle = @ui.text_style(size=Caption, leading=L3, color=Muted, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_named_title : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, weight=Semibold, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_named_name : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false, w=@sf.grow)

///|
// kept across runs: a value (no field of it changes)
let ug_named_value : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_legend_words : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false, w=Cut)

///|
// kept across runs: a value (no field of it changes)
let ug_legend_lit : @ui.TextStyle = ug_legend_words.then(@ui.text_style(color=Fg))

///|
/// A figure at a line's end (what it spent, a share): muted.
// kept across runs: a value (no field of it changes)
let ug_line_end : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false)

///|
/// A card's title: the ui's size, semibold, in the words' ink.
// kept across runs: a value (no field of it changes)
let ug_card_title : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, weight=Semibold, color=Fg, w=Full)

///|
/// What the most spent day spent, over its bar (the caption's, semibold).
// kept across runs: a value (no field of it changes)
let ug_peak : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4, weight=Semibold, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_label : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4, color=Muted, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_label_on : @ui.TextStyle = ug_label.then(@ui.text_style(weight=Medium, color=AccentText))

///|
// kept across runs: a value (no field of it changes)
let ug_row_title : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, weight=Medium, color=Fg, wrap=false, w=Cut)

///|
// kept across runs: a value (no field of it changes)
let ug_row_title_lit : @ui.TextStyle = ug_row_title.then(@ui.text_style(color=AccentText))

///|
/// What it is (who it was for, its model, where), cut short where its line has not the room.
// kept across runs: a value (no field of it changes)
let ug_row_sub : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false, w=Cut)

///|
/// A row's line under its title (usage_rank_row_node's): ug_row_sub across the row's width, on as many lines as it
/// takes, never cut short.
// kept across runs: a value (no field of it changes)
let ug_row_sub_lines : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, w=Full)

///|
// kept across runs: a value (no field of it changes)
let ug_cost : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, weight=Semibold, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_more_words : @ui.TextStyle = @ui.text_style(size=Meta, leading=L6, color=Link, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_more_lit : @ui.TextStyle = ug_more_words.then(@ui.text_style(color=Link))

///|
// kept across runs: a value (no field of it changes)
let ug_note : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Subtle, w=Full)

///|
// kept across runs: a value (no field of it changes)
let ug_empty : @ui.TextStyle = @ui.text_style(size=Meta, leading=L6, color=Muted, wrap=false)

///|
/// A station's name over its prices (priceStation: the title's size, semibold).
// kept across runs: a value (no field of it changes)
let up_station : @ui.TextStyle = @ui.text_style(size=Ui, leading=L7, weight=Semibold, color=Fg, w=Full)

///|
// kept across runs: a value (no field of it changes)
let ug_tile_value : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, weight=Semibold, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_tile_label : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4, color=Muted, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_legend_cost : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, weight=Medium, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_scale_label : @ui.TextStyle = @ui.text_style(size=Caption, leading=L3, color=Subtle, wrap=false, tabular=true)

///|
// kept across runs: a value (no field of it changes)
let ug_wl_row_title : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, weight=Semibold, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let ug_wl_stat_value : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, weight=Medium, color=Fg, wrap=false, tabular=true)

///|
// kept across runs: a value (no field of it changes)
let ug_wl_scrub_time : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4, weight=Medium, color=AccentText, wrap=false, tabular=true)

///|
// kept across runs: a value (no field of it changes)
let ug_wl_station_stat : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, wrap=false, tabular=true)

///|
// kept across runs: a value (no field of it changes)
let ug_wl_station_warn : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, weight=Medium, color=WarnInk, wrap=false, tabular=true)

///|
let wl_conc_h : Double = 52.0

///|
let wl_metric_h : Double = 44.0

///|
fn wl_scale_w_of(page_w : Double) -> Double {
  let wide_unit = @sf.t("core-views.usage.workload.cores", args=[("n", "10")]).iter().count() >= 5
  if page_w < 380.0 {
    if wide_unit { 56.0 } else { 48.0 }
  } else if wide_unit {
    58.0
  } else {
    48.0
  }
}

///|
let wl_scale_gap : Double = 8.0

///|
fn wl_one_dec(v : Double) -> String {
  if v <= 0.0 {
    return "0"
  }
  if v >= 99.95 {
    return v.round().to_int().to_string()
  }
  let tenths = (v * 10.0).round().to_int()
  if tenths == 0 {
    return "<0.1"
  }
  let whole = tenths / 10
  let rem = tenths % 10
  if rem == 0 {
    whole.to_string()
  } else {
    whole.to_string() + "." + rem.to_string()
  }
}

///|
fn wl_tenths_text(tenths : Int) -> String {
  if tenths <= 0 {
    return "0"
  }
  if tenths >= 1000 {
    return ((tenths + 5) / 10).to_string()
  }
  let whole = tenths / 10
  let rem = tenths % 10
  if rem == 0 {
    whole.to_string()
  } else {
    whole.to_string() + "." + rem.to_string()
  }
}

///|
fn wl_parse_b64(s : String) -> Int64? {
  if s == "" {
    return None
  }
  let mut acc : Int64 = 0L
  for ch in s {
    let code = ch.to_int()
    let d = if code >= 48 && code <= 57 {
      code - 48
    } else if code >= 97 && code <= 122 {
      code - 87
    } else if code >= 65 && code <= 90 {
      code - 29
    } else if code == 45 {
      62
    } else if code == 95 {
      63
    } else {
      return None
    }
    acc = acc * 64L + d.to_int64()
  }
  Some(acc)
}

///|
fn wl_nth_csv(s : String, target : Int) -> String {
  if target < 0 || s == "" {
    return ""
  }
  let mut cur = 0
  let mut i = 0
  for part in s.split(",") {
    if cur == target {
      return part.to_owned()
    }
    cur += 1
    i += 1
  }
  let _ = i
  ""
}

///|
/// Formats `(peak_text, cpu_text, cpu_warn, mem_text, mem_warn)` for station `st_idx` while scrubbing `bucket`.
fn wl_station_scrub_display(
  bucket : Json,
  st_idx : Int,
  sv : Json?,
  selected_single : Bool,
) -> (String, String, Bool, String, Bool) {
  if !flag(sv, "reported") {
    return ("—", "—", false, "—", false)
  }
  let cpus_opt = wl_opt_number(sv, "cpus")
  let mem_tot_opt = wl_opt_number(sv, "memTotalKib")
  let avg_lbl = @sf.t("core-views.usage.workload.avg")
  if selected_single {
    let conc_m = @cmp.maximum(0.0, number(Some(bucket), "agent")) +
      @cmp.maximum(0.0, number(Some(bucket), "job")) +
      @cmp.maximum(0.0, number(Some(bucket), "task"))
    let p_txt = avg_lbl + " " + wl_tenths_text(((conc_m + 50.0) / 100.0).to_int())
    let (c_txt, c_warn) = match wl_opt_number(Some(bucket), "cpu") {
      None => ("—", false)
      Some(cm) => {
        let val_s = wl_one_dec(cm / 1000.0)
        match cpus_opt {
          Some(c) if c > 0.0 =>
            (
              val_s + " / " + @sf.t("core-views.usage.workload.cores", args=[("n", c.round().to_int().to_string())]),
              cm >= c * 1000.0 * 0.9,
            )
          _ => (@sf.t("core-views.usage.workload.cores", args=[("n", val_s)]), false)
        }
      }
    }
    let (m_txt, m_warn) = match wl_opt_number(Some(bucket), "mem") {
      None => ("—", false)
      Some(mk) => {
        let val_s = wl_fmt_mem(mk)
        match mem_tot_opt {
          Some(tot) if tot > 0.0 => (val_s + " / " + wl_fmt_mem(tot), mk >= tot * 0.9)
          _ => (val_s, false)
        }
      }
    }
    return (p_txt, c_txt, c_warn, m_txt, m_warn)
  }
  let st_str = text(Some(bucket), "st")
  if st_str == "" {
    return (
      text(sv, "peakText"),
      text(sv, "cpuText"),
      flag(sv, "cpuWarn"),
      text(sv, "memText"),
      flag(sv, "memWarn"),
    )
  }
  let tok = wl_nth_csv(st_str, st_idx)
  guard wl_parse_b64(tok) is Some(packed) else {
    return ("—", "—", false, "—", false)
  }
  let m_code = (packed % 6144L).to_int()
  let rem = packed / 6144L
  let p_code = (rem % 1600L).to_int()
  let c_code = (rem / 1600L).to_int()
  let c_str = if c_code < 1000 { wl_tenths_text(c_code) } else { (c_code - 900).to_string() }
  let p_txt = avg_lbl + " " + c_str
  let (c_txt, c_warn) = if p_code <= 0 {
    ("—", false)
  } else {
    let (val_s, cores) = if p_code <= 1000 {
      let cpu10 = p_code - 1
      (wl_tenths_text(cpu10), cpu10.to_double() / 10.0)
    } else {
      let ci = p_code - 901
      (ci.to_string(), ci.to_double())
    }
    match cpus_opt {
      Some(c) if c > 0.0 =>
        (
          val_s + " / " + @sf.t("core-views.usage.workload.cores", args=[("n", c.round().to_int().to_string())]),
          cores >= c * 0.9,
        )
      _ => (@sf.t("core-views.usage.workload.cores", args=[("n", val_s)]), false)
    }
  }
  let (m_txt, m_warn) = if m_code <= 0 {
    ("—", false)
  } else {
    let (val_s, kib) = if m_code == 1 {
      ("0 GB", 0.0)
    } else if m_code <= 1025 {
      let mib = m_code - 1
      (mib.to_string() + " MB", mib.to_double() * 1024.0)
    } else if m_code <= 2015 {
      let gib10 = m_code - 1016
      (wl_tenths_text(gib10) + " GB", gib10.to_double() * 104857.6)
    } else {
      let gb_int = m_code - 1916
      (gb_int.to_string() + " GB", gb_int.to_double() * 1048576.0)
    }
    match mem_tot_opt {
      Some(tot) if tot > 0.0 => (val_s + " / " + wl_fmt_mem(tot), kib >= tot * 0.9)
      _ => (val_s, false)
    }
  }
  (p_txt, c_txt, c_warn, m_txt, m_warn)
}

///|
fn wl_fmt_cores(milli : Double) -> String {
  @sf.t("core-views.usage.workload.cores", args=[("n", wl_one_dec(milli / 1000.0))])
}

///|
fn wl_fmt_mem(kib : Double) -> String {
  let gb = kib / 1048576.0
  if gb >= 1.0 {
    wl_one_dec(gb) + " GB"
  } else {
    @cmp.maximum(1, (kib / 1024.0).round().to_int()).to_string() + " MB"
  }
}

///|
fn wl_opt_number(v : Json?, key : String) -> Double? {
  match field(v, key) {
    Some(Number(n, ..)) => Some(n)
    _ => None
  }
}

///|
fn wl_bucket_at_x(px : Double, lead_w : Double, total_w : Double, count : Int) -> Int {
  let plot_w = total_w - lead_w
  if count <= 0 || plot_w <= 0.0 || px < lead_w || px > total_w {
    return -1
  }
  let raw = ((px - lead_w) / plot_w * count.to_double()).to_int()
  if raw < 0 {
    0
  } else if raw >= count {
    count - 1
  } else {
    raw
  }
}

///|
fn wl_grid_shapes(w : Double, h : Double) -> Array[@ui.Shape] {
  let t = @sf.theme()
  let hair = @sf.alpha(t.p.text, if t.dark { 0.09 } else { 0.06 })
  let mid_y = (h / 2.0).round()
  [
    @ui.shape_of([([0.0, 0.5, w, 0.5], false), ([0.0, mid_y, w, mid_y], false), ([0.0, h - 0.5, w, h - 0.5], false)], stroke=hair, width=1.0),
  ]
}

///|
fn wl_cursor_shapes(shapes : Array[@ui.Shape], w : Double, h : Double, count : Int, active : Int) -> Unit {
  if active < 0 || active >= count || count <= 0 {
    return
  }
  let t = @sf.theme()
  let slot = w / count.to_double()
  let x0 = active.to_double() * slot
  let x1 = x0 + slot
  let cx = x0 + slot / 2.0
  shapes.push(
    @ui.shape_of([([x0, 0.0, x1, 0.0, x1, h, x0, h], true)], fill=@sf.alpha(t.p.text, if t.dark { 0.08 } else { 0.05 })),
  )
  shapes.push(
    @ui.shape_of([([cx, 0.0, cx, h], false)], stroke=@sf.alpha(t.p.text, if t.dark { 0.45 } else { 0.30 }), width=1.0),
  )
}

///|
/// Vector stacked bar geometry for Row 1 (`并行任务`: Agent + 后台任务 + 跨站任务 + optional single-station peak ticks).
fn wl_conc_shapes(buckets : Array[Json], top : Double, w : Double, h : Double, active : Int) -> Array[@ui.Shape] {
  let n = buckets.length()
  if n == 0 || w <= 0.0 {
    return []
  }
  let shapes = wl_grid_shapes(w, h)
  let top = if top > 0.0 { top } else { 1000.0 }
  let usable_h = h - 2.0
  let slot = w / n.to_double()
  let gap = if slot >= 6.0 { 1.5 } else if slot >= 3.0 { 0.75 } else { 0.0 }
  let bw = @cmp.maximum(1.0, slot - gap)
  let keys = ["agent", "job", "task"]
  let has_active = active >= 0 && active < n
  for k in 0..<3 {
    let base_ink = @sf.usage_series(k)
    let full_polys : Array[(Array[Double], Bool)] = []
    let dim_polys : Array[(Array[Double], Bool)] = []
    for i, b in buckets {
      let mut below = 0.0
      for j in 0..<k {
        below += @cmp.maximum(0.0, number(Some(b), keys[j]))
      }
      let cur = @cmp.maximum(0.0, number(Some(b), keys[k]))
      if cur <= 0.0 {
        continue
      }
      let y1 = h - @cmp.minimum(1.0, below / top) * usable_h
      let y0 = h - @cmp.minimum(1.0, (below + cur) / top) * usable_h
      if y1 - y0 < 0.5 {
        continue
      }
      let x0 = i.to_double() * slot + gap / 2.0
      let x1 = x0 + bw
      let quad = ([x0, y0, x1, y0, x1, y1, x0, y1], true)
      if has_active && i != active {
        dim_polys.push(quad)
      } else {
        full_polys.push(quad)
      }
    }
    if !dim_polys.is_empty() {
      shapes.push(@ui.shape_of(dim_polys, fill=@sf.alpha(base_ink, 0.36)))
    }
    if !full_polys.is_empty() {
      shapes.push(@ui.shape_of(full_polys, fill=base_ink))
    }
  }
  // Single-station instantaneous peak concurrency ticks
  let peak_segs : Array[(Array[Double], Bool)] = []
  for i, b in buckets {
    match wl_opt_number(Some(b), "peak") {
      Some(pk) if pk > 0.0 => {
        let y_pk = h - @cmp.minimum(1.0, pk * 1000.0 / top) * usable_h
        let x0 = i.to_double() * slot + gap / 2.0
        let x1 = x0 + bw
        peak_segs.push(([x0, y_pk, x1, y_pk], false))
      }
      _ => ()
    }
  }
  if !peak_segs.is_empty() {
    let t = @sf.theme()
    shapes.push(@ui.shape_of(peak_segs, stroke=@sf.alpha(t.p.text, if t.dark { 0.55 } else { 0.42 }), width=1.25))
  }
  wl_cursor_shapes(shapes, w, h, n, active)
  shapes
}

///|
/// Vector step-area + stroke geometry for Row 2 (`整机 CPU`) and Row 3 (`整机内存`).
/// Breaks cleanly across buckets where `val_key` is absent so incomplete/unrecorded ranges remain blank.
fn wl_metric_shapes(
  buckets : Array[Json],
  val_key : String,
  peak_key : String,
  top : Double,
  cap : Double?,
  w : Double,
  h : Double,
  ink : Int64,
  active : Int,
) -> Array[@ui.Shape] {
  let n = buckets.length()
  if n == 0 || w <= 0.0 {
    return []
  }
  let shapes = wl_grid_shapes(w, h)
  let top = if top > 0.0 { top } else { 1.0 }
  let usable_h = h - 2.0
  let slot = w / n.to_double()
  let t = @sf.theme()
  // Optional single-station capacity dashed ceiling line
  match cap {
    Some(c) if c > 0.0 && c <= top * 1.01 => {
      let yc = @cmp.maximum(1.0, h - @cmp.minimum(1.0, c / top) * usable_h)
      let dashes : Array[(Array[Double], Bool)] = []
      let mut x = 0.0
      while x < w {
        let x_end = @cmp.minimum(w, x + 6.0)
        dashes.push(([x, yc, x_end, yc], false))
        x += 10.0
      }
      if !dashes.is_empty() {
        shapes.push(@ui.shape_of(dashes, stroke=@sf.alpha(t.p.text, if t.dark { 0.24 } else { 0.18 }), width=1.0))
      }
    }
    _ => ()
  }
  // Contiguous valid runs (step-area + crisp top stroke)
  let fill_ink = @sf.alpha(ink, if t.dark { 0.20 } else { 0.14 })
  let mut i = 0
  while i < n {
    if wl_opt_number(Some(buckets[i]), val_key) is None {
      i += 1
      continue
    }
    let start_i = i
    let line : Array[Double] = []
    while i < n {
      match wl_opt_number(Some(buckets[i]), val_key) {
        Some(v) => {
          let y = h - @cmp.minimum(1.0, @cmp.maximum(0.0, v) / top) * usable_h
          let x0 = i.to_double() * slot
          let x1 = (i + 1).to_double() * slot
          if i == start_i {
            line.push(x0)
            line.push(y)
          } else {
            line.push(x0)
            line.push(y)
          }
          line.push(x1)
          line.push(y)
          i += 1
        }
        None => break
      }
    }
    let end_i = i
    if line.length() >= 4 {
      let ground = line.copy()
      ground.push(end_i.to_double() * slot)
      ground.push(h)
      ground.push(start_i.to_double() * slot)
      ground.push(h)
      shapes.push(@ui.shape_of([(ground, true)], fill=fill_ink))
      shapes.push(@ui.shape_of([(line, false)], stroke=ink, width=1.5))
    }
  }
  // Single-station peak whiskers
  let whiskers : Array[(Array[Double], Bool)] = []
  for idx, b in buckets {
    match (wl_opt_number(Some(b), val_key), wl_opt_number(Some(b), peak_key)) {
      (Some(v), Some(pk)) if pk > v => {
        let y_v = h - @cmp.minimum(1.0, @cmp.maximum(0.0, v) / top) * usable_h
        let y_pk = h - @cmp.minimum(1.0, @cmp.maximum(0.0, pk) / top) * usable_h
        if y_v - y_pk >= 1.5 {
          let cx = (idx.to_double() + 0.5) * slot
          whiskers.push(([cx, y_pk, cx, y_v], false))
        }
      }
      _ => ()
    }
  }
  if !whiskers.is_empty() {
    shapes.push(@ui.shape_of(whiskers, stroke=@sf.alpha(ink, 0.48), width=1.25))
  }
  wl_cursor_shapes(shapes, w, h, n, active)
  // Active scrub value marker dot
  if active >= 0 && active < n {
    match wl_opt_number(Some(buckets[active]), val_key) {
      Some(v) => {
        let cx = (active.to_double() + 0.5) * slot
        let cy = h - @cmp.minimum(1.0, @cmp.maximum(0.0, v) / top) * usable_h
        let r = 3.0
        let d = r * 0.707
        let dot = [
          cx, cy - r,
          cx + d, cy - d,
          cx + r, cy,
          cx + d, cy + d,
          cx, cy + r,
          cx - d, cy + d,
          cx - r, cy,
          cx - d, cy - d,
        ]
        shapes.push(@ui.shape_of([(dot, true)], fill=ink))
      }
      None => ()
    }
  }
  shapes
}

///|
/// Computes proportional flex segments `(key, weight, label, align_mode)` (`0`=Start, `1`=Middle, `2`=End)
/// for the non-empty X-axis ticks, adaptively thinning dense tick lists on narrow viewports so labels never
/// collapse to all-empty or truncate with `…`.
fn wl_tick_slots(
  buckets : Array[Json],
  plot_w? : Double = 0.0,
  words_scale? : Double = 1.0,
) -> Array[(String, Double, String, Int)] {
  let n = buckets.length()
  if n == 0 {
    return []
  }
  let raw_marks : Array[(Int, String)] = []
  for i, b in buckets {
    let tk = text(Some(b), "tick")
    if tk != "" {
      raw_marks.push((i, tk))
    }
  }
  if raw_marks.is_empty() {
    return []
  }
  let max_marks = if plot_w > 0.0 {
    @cmp.maximum(2, (plot_w / (40.0 * @cmp.maximum(1.0, words_scale))).to_int())
  } else {
    raw_marks.length()
  }
  let marks : Array[(Int, String)] = if raw_marks.length() <= max_marks {
    raw_marks
  } else {
    let m_len = raw_marks.length()
    let stride = @cmp.maximum(2, (m_len - 1 + max_marks - 2) / (max_marks - 1))
    let thinned : Array[(Int, String)] = []
    let mut j = if raw_marks[0].1.contains(":") { 0 } else { (m_len - 1) % stride }
    while j < m_len - 1 {
      if (m_len - 1) - j >= (stride + 1) / 2 {
        thinned.push(raw_marks[j])
      }
      j += stride
    }
    thinned.push(raw_marks[m_len - 1])
    thinned
  }
  if marks.length() == 1 {
    return [("t0", 1.0, marks[0].1, 0)]
  }
  let is_clock = marks[0].1.contains(":")
  // Check if ticks divide the grid into equal spans from 0 (e.g. 7-day 7×12 or single-day 4×24).
  let step0 = marks[1].0 - marks[0].0
  let mut uniform_from_zero = marks[0].0 == 0 && step0 > 0
  if uniform_from_zero {
    for j in 1..<marks.length() {
      if marks[j].0 - marks[j - 1].0 != step0 {
        uniform_from_zero = false
        break
      }
    }
    if n - marks[marks.length() - 1].0 != step0 {
      uniform_from_zero = false
    }
  }
  if uniform_from_zero {
    let align_mode = if is_clock { 0 } else { 1 }
    return marks.mapi(fn(j, m) { ("u" + j.to_string(), step0.to_double(), m.1, align_mode) })
  }
  if !is_clock {
    // Rolling multi-day spans: each date label owns its day's bucket span `[start, next_start)`, with edge slots
    // guaranteed enough room so partial leading/trailing days (e.g. "今天" / "Today" right after midnight) never clip.
    let m_cnt = marks.length()
    let ws : Array[Double] = []
    let aligns : Array[Int] = []
    for j, m in marks {
      let s0 = if j == 0 { 0.0 } else { m.0.to_double() }
      let s1 = if j + 1 < m_cnt { marks[j + 1].0.to_double() } else { n.to_double() }
      let span = @cmp.maximum(1.0, s1 - s0)
      ws.push(span)
      let al = if j == 0 && span < 6.0 {
        0
      } else if j == m_cnt - 1 && span < 8.0 {
        2
      } else {
        1
      }
      aligns.push(al)
    }
    let min_w = if plot_w > 0.0 {
      @cmp.minimum(
        n.to_double() / m_cnt.to_double(),
        38.0 * @cmp.maximum(1.0, words_scale) / plot_w * n.to_double(),
      )
    } else {
      4.0
    }
    let last = m_cnt - 1
    if ws[last] < min_w {
      let give = @cmp.maximum(0.0, @cmp.minimum(min_w - ws[last], ws[last - 1] - min_w))
      ws[last - 1] -= give
      ws[last] += give
      aligns[last] = 2
    }
    if ws[0] < min_w {
      let give = @cmp.maximum(0.0, @cmp.minimum(min_w - ws[0], ws[1] - min_w))
      ws[1] -= give
      ws[0] += give
      aligns[0] = 0
    }
    let out : Array[(String, Double, String, Int)] = []
    for j, m in marks {
      out.push(("m" + m.0.to_string(), ws[j], m.1, aligns[j]))
    }
    return out
  }
  // Clock or point-tick fallback: midpoint-to-midpoint proportional slots, edge-clamped near ends.
  let out : Array[(String, Double, String, Int)] = []
  let centers = marks.map(fn(m) { m.0.to_double() + 0.5 })
  let mut prev_edge = 0.0
  for j, m in marks {
    let c = centers[j]
    let next_edge = if j + 1 < marks.length() { (c + centers[j + 1]) / 2.0 } else { n.to_double() }
    let w = @cmp.maximum(1.0, next_edge - prev_edge)
    let align_mode = if j == 0 && m.0 <= 2 {
      0
    } else if j == marks.length() - 1 && n - m.0 <= 12 {
      2
    } else {
      1
    }
    out.push(("m" + m.0.to_string(), w, m.1, align_mode))
    prev_edge = next_edge
  }
  out
}

