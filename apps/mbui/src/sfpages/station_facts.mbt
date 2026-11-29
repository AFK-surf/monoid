// Station row status & line-2 helpers shared between the wide stations sidebar (`sfdesk places_side_node.mbt`
// `stations_side_node`: aligned CPU/Memory/Disk/Network signals via `station_side_state_node`/`station_side_line_node`)
// and the new-chat station picker (`new_chat.mbt` `station_rows_node`: `station_state_node`). The row itself (its mark,
// its name, its ground) is the list's or the panel's.

///|
/// What it says (end): a chat's second line's words (the theme's chats' list's), as long as
/// they are.
fn station_words() -> @ui.TextStyle {
  @sf.theme().chat_list.last.then(station_words_hug)
}

///|
// kept across runs: a value (no field of it changes)
let station_words_hug : @ui.TextStyle = @ui.text_style(w=Hug)

///|
/// An agent and how many are at work, 4 apart.
// kept across runs: a value (no field of it changes)
let station_running_box : @ui.Style = @ui.css("row gap=S1 align=ACenter")

///|
let station_running_icon : Double = 15.0

///|
/// What it says and the dot after it, 5 apart: the dot last, so every row's dot ends at the same edge.
// kept across runs: a value (no field of it changes)
let station_state_box : @ui.Style = @ui.css("row gap=S1_25 align=ACenter")

///|
/// Up or away: the rail's dot (railCss.dot: 6), the positive ground; down, a ring in the quiet words' grey
/// (parts.css.ts statusDot: inset 1.5 of --muted), seen on any ground (@sf.state_dot_node's `up` and its ring).
let station_dot_side : Double = 6.0

///|
/// Under the name of a station that only runs tasks (rig `r()`: the core's `rigs`, as it is now), in its figures'
/// place, as nodes in `parent` (the column under its name): whose it is (its heading already says it only runs tasks;
/// how it is stands at its name's end, rig_state_node).
pub fn rig_figures_node(parent : @view.View, r : () -> Json?) -> Unit {
  @sf.list_row_line_node(parent, fn(l) { @sf.words_node(l, fn() { @settings.rig_whose(r()) }, station_words) |> ignore })
}

///|
/// Whether rig `r` is up: its code compared and reached by a station.
fn rig_up(r : Json?) -> Bool {
  flag(r, "vouched") && field(r, "reached") is Some(True)
}

///|
/// At the end of a task-only station's name (rig `r()`), as a station's is: the rail's dot while it is up; how it is
/// and the ring while not.
pub fn rig_state_node(parent : @view.View, r : () -> Json?) -> Unit {
  parent.box(fn(b) {
    @sf.style_node(b, fn() { station_state_box })
    b.show(fn() { !rig_up(r()) }, fn(w) { @sf.words_node(w, fn() { @settings.rig_state(r()) }, station_words) |> ignore })
    @sf.state_dot_node(b, fn() { if rig_up(r()) { "up" } else { "offline" } }, size=station_dot_side)
  })
  |> ignore
}

///|
/// station_state's, as nodes, in `parent` (a row: the end of a station's name's line), of station `s` as it is now: its
/// agents at work (in the accent) or, away, when it was last seen, then up or away (the rail's dot) last.
pub fn station_state_node(parent : @view.View, s : () -> Json?) -> Unit {
  let online = fn() { flag(s(), "online") }
  let running = fn() { number(field(field(s(), "overview"), "counts"), "running") }
  parent.box(fn(b) {
    @sf.style_node(b, fn() { station_state_box })
    b.show(fn() { !online() }, fn(w) { @sf.words_node(w, fn() { text(s(), "summary") }, station_words) |> ignore })
    // (its chats at work: a chat and how many, quiet: work going on is no alarm, the warnings beside it are)
    b.show(fn() { online() && running() > 0.0 }, fn(w) {
      @sf.style_node(w, fn() { station_running_box })
      // (read out whole: 2 个运行中)
      w.says(By(fn() {
        Some(@view.said(Image, label=@sf.t("web-pages.stations.page.runningShort", args=[("n", running().to_int().to_string())])))
      }))
      |> ignore
      @sf.icon_node(w, "chat", station_running_icon, By(fn() { @sf.theme().p.muted })) |> ignore
      @sf.words_node(w, fn() { running().to_int().to_string() }, station_words) |> ignore
    })
    @sf.state_dot_node(b, fn() { if online() { "up" } else { "offline" } }, size=station_dot_side)
  })
  |> ignore
}

///|
/// Right-aligned live status at the end of a station's title line in the wide sidebar (`stations_side_node`), matching
/// small-screen `stations_list.mbt`: offline stations show only the grey offline ring (their summary moves to line 2
/// for constant 2-line row height), reconnecting shows spinner + 重连中, and online shows running count + green dot.
pub fn station_side_state_node(parent : @view.View, s : () -> Json?) -> Unit {
  let online = fn() { flag(s(), "online") }
  let reconnecting = fn() { flag(s(), "reconnecting") }
  let running = fn() { number(field(field(s(), "overview"), "counts"), "running") }
  parent.pick(
    fn() {
      if !online() {
        0
      } else if reconnecting() {
        1
      } else if running() > 0.0 {
        2
      } else {
        3
      }
    },
    at_once=true,
    fn(x, kind) {
      match kind {
        0 => @sf.state_dot_node(x, fn() { "offline" }, size=station_dot_side)
        1 => {
          @sf.style_node(x, fn() { sl_reconnecting })
          @sf.spinner_node(x, size=12.0) |> ignore
          @sf.words_node(x, fn() { @sf.t("common.reconnecting") }, fn() { sl_reconnecting_words }) |> ignore
        }
        2 => {
          x.row(Is(true)).gap(Is(@ui.Space::S1_25.px())).lines_up(Is(Some(Middle))) |> ignore
          x.box(fn(w) {
            w.row(Is(true)).gap(Is(@ui.Space::S1.px())).lines_up(Is(Some(Middle))) |> ignore
            w.says(By(fn() {
              Some(
                @view.said(
                  Image,
                  label=@sf.t("web-pages.stations.page.runningShort", args=[("n", running().to_int().to_string())]),
                ),
              )
            }))
            |> ignore
            @sf.icon_node(w, "chat", station_running_icon, By(fn() { @sf.theme().p.muted })) |> ignore
            @sf.words_node(w, fn() { running().to_int().to_string() }, station_words) |> ignore
          })
          |> ignore
          @sf.state_dot_node(x, fn() { "up" }, size=station_dot_side)
        }
        _ => @sf.state_dot_node(x, fn() { "up" }, size=station_dot_side)
      }
    },
  )
}

///|
/// Line 2 of a station row in the wide sidebar (`stations_side_node`), aligned with small-screen `stations_list.mbt`:
/// - Online with meters: fixed-column aligned CPU (centered under the 16pt station mark), Memory (flush under the
///   station name), Disk, and right-aligned Network latency/loss + signal icon, gracefully dropping healthy columns
///   at extreme narrow sidebar widths (`side_min = 180pt`) or 1.3x font scale.
/// - Online incompatible: amber warning summary.
/// - Online without meters yet: fallback summary + network tail, or waiting skeleton.
/// - Offline: summary / blocked reason / offline label on line 2 (same height as online rows).
pub fn station_side_line_node(parent : @view.View, src : Source, s : () -> Json?) -> Unit {
  let online = fn() { flag(s(), "online") }
  let unreadable = fn() { items(s(), "problems").iter().any(fn(p) { text(Some(p), "key") == "incompatible" }) }
  let busy = @signals.computed(fn(_) { cpu_busy(src) })
  let host = fn() {
    match field(s(), "host") {
      Some(Object(_)) as h if online() => h
      _ => None
    }
  }
  let meters = @signals.computed(fn(_) { @settings.meters_said(items(host(), "meters"), busy.get()) })
  let has_meters = fn() { !meters.get().is_empty() }
  let net = fn() {
    if !online() {
      return None
    }
    match src.topic("stationNet", { "station": Json::string(text(s(), "station")) }).get().value {
      Some(Object(_)) as n => n
      _ => None
    }
  }
  parent.pick(
    fn() {
      if !online() {
        0
      } else if unreadable() {
        1
      } else if has_meters() {
        2
      } else if text(s(), "summary") != "" {
        3
      } else {
        4
      }
    },
    at_once=true,
    fn(sub, mode) {
      match mode {
        0 => {
          sub.row(Is(true)).width_share(Is(1.0)).lines_up(Is(Some(Middle))) |> ignore
          @sf.styled_words(sub, fn() {
            let sum = text(s(), "summary")
            if sum != "" {
              sum
            } else {
              let blk = text(s(), "blocked")
              if blk != "" { blk } else { @sf.t("web-pages.stations.offline") }
            }
          }, fn() { sl_meta_muted_cut })
          |> ignore
        }
        1 => {
          sub.row(Is(true)).width_share(Is(1.0)).lines_up(Is(Some(Middle))) |> ignore
          @sf.styled_words(sub, fn() { text(s(), "summary") }, fn() { sl_meta_amber_cut }) |> ignore
        }
        2 => {
          sub.alpha(By(fn() { if flag(s(), "reconnecting") { 0.45 } else { 1.0 } })) |> ignore
          station_signals_row_node(
            sub,
            fn() { meters.get() },
            net,
            row_gap=@ui.Space::S1_5.px(),
            under_mark_w=@ui.Space::S4.px(),
            cpu_extra_right=2.0,
            icon_side=sf_side_signal_icon,
            col_min_w=fn() { (sf_side_signal_col_base * sub.words_scale()).ceil() },
            net_min_w=None,
            fits_narrow=true,
          )
        }
        3 => {
          sub.alpha(By(fn() { if flag(s(), "reconnecting") { 0.45 } else { 1.0 } })) |> ignore
          sub.row(Is(true)).width_share(Is(1.0)).gap(Is(@ui.Space::S1_5.px())).lines_up(Is(Some(Middle))) |> ignore
          @sf.words_node(sub, fn() { text(s(), "summary") }, fn() { sl_meta_muted_cut })
          .grow(Is(1.0))
          .shrink(Is(1.0))
          .min_width(Is(Some(0.0)))
          |> ignore
          sl_net_tail_node(sub, net)
        }
        _ => {
          sub.row(Is(true)).width_share(Is(1.0)).lines_up(Is(Some(Middle))) |> ignore
          @sf.waiting_node(sub, fn(w) {
            @sf.styled_words(w, fn() { @sf.sample_words(8) }, fn() { sl_meta_muted_cut }) |> ignore
          })
        }
      }
    },
  )
}

///|
let sf_side_signal_icon : Double = 14.0

///|
/// Base width of Memory and Disk columns in the wide sidebar at 1.0x font scale (scaled by `words_scale()` so sibling
/// station rows stay vertically aligned across both 1.0x and 1.3x font sizes while fitting default 280pt & 240pt widths).
let sf_side_signal_col_base : Double = 56.0
