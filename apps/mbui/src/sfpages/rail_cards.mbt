// The cards over the rail's places as the pointer rests on them (the core's `railCard` view, views/rail-cards.ts;
// 2026-10-26 用户：「好几个 tab 都可以 hover 出卡片，比如 chat，stations，profiles，usage」「显示一些有用的统计信息」, then
// 「stations 和 profiles tab 的 hover 卡片去掉吧，分享放到 usage 的 hover 卡片上」): 对话 and 用量, each the same card: a line
// saying how the place stands, its figures side by side (each its value over what it is of, one that wants a look in
// its colour), the last 7 days as bars where it has them, what it is made of a line each; 分享卡片 at its foot where
// the core offers it (用量's).

///|
/// Place `place`'s card of the workspace `ws` says (chats, usage) as nodes in `parent`, as its core says it now: its
/// line (on 用量's, with the choice between the workspace's usage and this person's own at its end, kept on this device
/// as `railUsage`), its figures side by side, the last 7 days as bars, its lines, 分享卡片 where the core offers it. A
/// figure the core says opens a place (`go`: 对话's, the chats it counts) is pressed for it: `go` given that place.
pub fn rail_card_node(
  parent : @view.View,
  src : Source,
  ws : () -> Workspace?,
  place : String,
  tips? : @sf.TipLayer,
  go? : (String) -> Unit = fn(_) {  },
) -> Unit {
  let is_usage = place == "usage"
  let pref_mine = fn() {
    if is_usage {
      text(src.topic("prefs", {}).get().value, "railUsage") == "mine"
    } else {
      false
    }
  }
  let shown_mine : @signals.Signal[Bool] = @signals.signal(@signals.untracked(pref_mine), same=fn(a, b) { a == b })
  let pressed : @signals.Signal[Bool?] = @signals.signal(None, same=fn(a, b) { a == b })
  let waiting : Ref[@sfbase.PressWait?] = Ref(None)
  let shown_at = "rail-card/usage"
  let ask_of = fn(w_id : String, m : Bool) -> (String, Map[String, Json]) {
    let p : Map[String, Json] = { "scope": Json::string(w_id), "place": Json::string(place) }
    if m {
      p["mine"] = Json::boolean(true)
    }
    ("railCard", p)
  }
  if is_usage {
    parent.reacts(pref_mine, fn(m) {
      if waiting.val is None && pressed.untracked() is None {
        shown_mine.set(m)
      }
    })
    parent.owns(fn() {
      match waiting.val {
        Some(w) => {
          waiting.val = None
          w.give_up()
        }
        None => ()
      }
    })
    |> ignore
  }
  let set_mine = fn(m : Bool) {
    @signals.untracked(fn() {
      match waiting.val {
        Some(w) => {
          waiting.val = None
          w.give_up()
        }
        None => ()
      }
      let patch : Json = if m { Json::string("mine") } else { Json::null() }
      (src.call)("prefs.set", { "railUsage": patch }, @sfbase.answer_unread)
      if m == shown_mine.get() {
        pressed.set(None)
        return
      }
      guard ws() is Some(w) else {
        shown_mine.set(m)
        pressed.set(None)
        return
      }
      pressed.set(Some(m))
      let wait = @sfbase.switch_answered(
        src,
        [ask_of(w.id, m)],
        shown_at,
        fn() {
          waiting.val = None
          shown_mine.set(m)
          pressed.set(None)
        },
        let_go=fn() {
          waiting.val = None
          if pressed.untracked() == Some(m) {
            pressed.set(None)
          }
        },
      )
      if wait.waiting() {
        waiting.val = Some(wait)
      }
    })
  }
  let chosen_mine = fn() {
    match pressed.get() {
      Some(m) => m
      None => shown_mine.get()
    }
  }
  let card = fn() {
    match ws() {
      Some(w) =>
        if is_usage {
          let ask = ask_of(w.id, shown_mine.get())
          let r = src.topic(ask.0, ask.1).get()
          @sfbase.shown_read(shown_at)
          r.value
        } else {
          src.topic("railCard", { "scope": Json::string(w.id), "place": Json::string(place) }).get().value
        }
      None => None
    }
  }
  parent.box(fn(b) {
    @sf.style_node(b, fn() { rc_box })
    if is_usage {
      b.box(fn(head) {
        let head_line = fn() {
          @ui.tree_theme().leading(L5).unwrap_or(20.0) * head.words_scale()
        }
        @sf.style_node(head, fn() { rc_usage_head })
        head.margin(Is((0.0, rc_scope_in, 0.0, 0.0))) |> ignore
        head.box(fn(title) {
          @sf.style_node(title, fn() { rc_name_room }, in_row=true)
          title
          .padding(By(fn() { (0.0, dmax(0.0, (@sf.icon_button_side - head_line()) / 2.0), 0.0, 0.0) }))
          |> ignore
          @sf.words_node(title, fn() { text(card(), "head") }, fn() { rc_usage_title }) |> ignore
        })
        |> ignore
        head.box(fn(slot) {
          slot
          .shrink(Is(0.0))
          .margin(Is((0.0, 0.0, rc_scope_in, 0.0)))
          .padding(By(fn() { (0.0, dmax(0.0, (head_line() - @sf.icon_button_side) / 2.0), 0.0, 0.0) }))
          |> ignore
          @sf.seg_icons_node(
            slot,
            rc_usage_ways,
            fn() { if chosen_mine() { "mine" } else { "workspace" } },
            fn(k) { set_mine(k == "mine") },
            said=@sf.t("web-main.rail.usage.label"),
            tips?,
          )
          |> ignore
        })
        |> ignore
      })
      |> ignore
    } else {
      @sf.words_node(b, fn() { text(card(), "head") }, fn() { rc_head }) |> ignore
    }
    b.show(fn() { items(card(), "stats").length() > 0 }, fn(row) {
      @sf.style_node(row, fn() {
        if items(card(), "stats").iter().any(fn(s) { text(Some(s), "go") != "" }) {
          rc_stats_go
        } else {
          rc_stats
        }
      })
      row.each(fn() { items(card(), "stats") }, fn(s) { text(Some(s), "label") }, fn(st, s) {
        let to = fn() { text(Some(s.get()), "go") }
        @sf.style_node(st, fn() { rc_stat_cell }, in_row=true)
        // (a figure that opens the chats it counts pressed as a whole, read out by its words; else what it shows)
        @sf.action_box_while_node(
          st,
          fn() { to() != "" },
          in_pick=true,
          fn() { text(Some(s.get()), "label") + " " + text(Some(s.get()), "value") },
          fn(_) {
            let p = @signals.untracked(to)
            if p != "" {
              go(p)
            }
          },
          fn(f) {
            @sf.style_node(f, fn() { if to() == "" { rc_stat } else { rc_stat_go } })
            // (its ground the hover's as the hand is on it)
            f.radius(By(fn() { if to() == "" { 0.0 } else { rc_stat_corner() } })) |> ignore
            @sf.hover_ground_node(f, on=fn() { to() != "" })
            @sf.words_node(f, fn() { text(Some(s.get()), "value") }, fn() { rc_value.then(toned(text(Some(s.get()), "tone"))) })
            |> ignore
            @sf.words_node(f, fn() { text(Some(s.get()), "label") }, fn() { rc_label }) |> ignore
          },
        )
      })
    })
    b.show(fn() { items(card(), "days").length() > 0 }, fn(days) { rc_days_node(days, fn() { items(card(), "days") }) })
    b.show(fn() { items(card(), "rows").length() > 0 }, fn(rows) {
      @sf.style_node(rows, fn() { rc_rows })
      rows.each(fn() { items(card(), "rows") }, fn(r) { text(Some(r), "name") }, fn(line, r) {
        @sf.style_node(line, fn() { rc_line })
        line.box(fn(n) {
          @sf.style_node(n, fn() { rc_name_room }, in_row=true)
          @sf.words_node(n, fn() { text(Some(r.get()), "name") }, fn() { rc_name }) |> ignore
        })
        |> ignore
        @sf.words_node(line, fn() { text(Some(r.get()), "value") }, fn() { rc_end }) |> ignore
      })
    })
    b.show(fn() { flag(card(), "share") }, fn(o) {
      let label = fn() { @sf.t("web-main.stations.shareCard") }
      @sf.action_box_node(o, label, fn(_) {
        match @signals.untracked(ws) {
          Some(w) => share_card_open(src, w)
          None => ()
        }
      }, fn(k) {
      @sf.style_node(k, fn() { rc_share })
      k
      // (its ground the hover's over its base tint as the hand is on it; its corner concentric with the card's)
      .ground(By(fn() { @sf.alpha(@sf.theme().p.text, 0.05) }))
      .radius(By(fn() { rc_stat_corner() }))
      |> ignore
      @sf.hover_ground_node(k)
      @sf.icon_node(k, "share", 16.0, By(fn() { @sf.theme().p.text })) |> ignore
      @sf.words_node(k, label, fn() { rc_share_words }) |> ignore
      })
      |> ignore
    })
  })
  |> ignore
}

///|
/// The last 7 days as nodes in `row` (`days` as the core says them now), a bar each as tall as its share of the most
/// on a day (3 at least: a day with nothing still seen), today's in the words' colour, each day's date under it.
fn rc_days_node(row : @view.View, days : () -> Array[Json]) -> Unit {
  @sf.style_node(row, fn() { rc_days_row })
  row.each(days, fn(d) { text(Some(d), "label") }, fn(day, d) {
    let today = fn() { flag(Some(d.get()), "today") }
    @sf.style_node(day, fn() { rc_day }, in_row=true)
    day.box(fn(room) {
      @sf.style_node(room, fn() { rc_bar_room })
      room.box(fn(bar) {
        @sf.style_node(bar, fn() { if today() { rc_bar_today } else { rc_bar } })
        bar.height(By(fn() { Some(dmax(rc_bar_least, number(Some(d.get()), "share") * rc_bars_h)) })) |> ignore
      })
      |> ignore
    })
    |> ignore
    @sf.words_node(day, fn() { text(Some(d.get()), "label") }, fn() { if today() { rc_day_today } else { rc_day_label } })
    |> ignore
  })
}

///|
/// Words in a tone the core gave: red (gone wrong, used up), amber (wants a look); else as they are.
fn toned(tone : String) -> @ui.TextStyle {
  match tone {
    "red" => rc_red
    "amber" => rc_amber
    _ => rc_plain
  }
}

///|
/// The card's parts 10 apart.
// kept across runs: a value (no field of it changes)
let rc_box : @ui.Style = @ui.css("w=Full gap=S2_5")

///|
// kept across runs: a value (no field of it changes)
let rc_head : @ui.TextStyle = @ui.text_style(size=Ui, weight=Semibold, color=Fg, wrap=false, w=Cut)

///|
/// 用量's head: its line and the choice of whose usage it shows (`seg_icons_node`, 32 high), reaching into the card's top
/// end corner as far from both edges as makes the capsule concentric with it (`capsule_in`).
// kept across runs: a value (no field of it changes)
let rc_usage_head : @ui.Style = @ui.css("row w=Full gap=S2 align=AStart")

///|
let rc_scope_in : Double = @ui.capsule_in(@sf.r_menu, @sf.icon_button_side) - @sf.panel_pad - hover_words_in

///|
// kept across runs: a value (no field of it changes)
let rc_usage_title : @ui.TextStyle = @ui.text_style(size=Ui, weight=Semibold, color=Fg)

///|
fn rc_usage_ways() -> Array[(String, String, String)] {
  [
    ("workspace", "users", @sf.t("web-main.rail.usage.workspace")),
    ("mine", "user", @sf.t("web-main.rail.usage.mine")),
  ]
}

///|
/// The figures side by side, each as wide.
// kept across runs: a value (no field of it changes)
let rc_stats : @ui.Style = @ui.css("row w=Full gap=S3")

///|
/// The same of figures that are pressed, 20 apart: a pressed one's ground (rc_stat_go) reaches 10 past its words.
// kept across runs: a value (no field of it changes)
let rc_stats_go : @ui.Style = @ui.css("row w=Full gap=S5")

///|
/// A figure's room in its row, each as wide (what it holds, rc_stat's or rc_stat_go's, across all of it).
// kept across runs: a value (no field of it changes)
let rc_stat_cell : @ui.Style = @ui.style(w=@sf.grow)

///|
// kept across runs: a value (no field of it changes)
let rc_stat : @ui.Style = @ui.style(w=@sf.grow, gap=S0_5)

///|
/// A figure that opens the chats it counts: its ground out past its words to the card's padding, 10 all round (the
/// figures 20 apart: the grounds of two side by side meet, never overlap), its words where they were; its corner
/// rc_stat_corner's.
// kept across runs: a value (no field of it changes)
let rc_stat_go : @ui.Style = rc_stat.then(@ui.css("p=S2_5")).then(
  @ui.style(mx=@sf.room_of(-rc_stat_out), my=@sf.room_of(-rc_stat_out)),
)

///|
/// A pressed figure's corner: concentric with the card's (a small panel's, @sf.r_menu) at its padding, where its ground
/// lies (as 分享卡片's, rc_share), where the theme's ranges let it be; else its own (Md).
fn rc_stat_corner() -> Double {
  let t = @ui.tree_theme()
  @ui.CornerOf::Follow(@ui.CornerOf::Own(@sf.r_menu), @sf.panel_pad, t.corner(Md)).radius(
    @ui.tree_corner_roots_now(),
  )
}

///|
/// How far a pressed figure's ground reaches past its words: its padding (p=S2_5), its words left where they were.
let rc_stat_out : Double = hover_words_in

///|
/// A figure's value, large as a title, over what it is of.
// kept across runs: a value (no field of it changes)
let rc_value : @ui.TextStyle = @ui.text_style(size=Title, weight=Semibold, color=Fg, wrap=false, w=Cut)

///|
// kept across runs: a value (no field of it changes)
let rc_label : @ui.TextStyle = @ui.text_style(size=Caption, color=Muted, wrap=false, w=Cut)

///|
// kept across runs: a value (no field of it changes)
let rc_red : @ui.TextStyle = @ui.text_style(color=Danger)

///|
// kept across runs: a value (no field of it changes)
let rc_amber : @ui.TextStyle = @ui.text_style(color=WarnInk)

///|
// kept across runs: a value (no field of it changes)
let rc_plain : @ui.TextStyle = @ui.text_style()

///|
/// The lines, 8 apart.
// kept across runs: a value (no field of it changes)
let rc_rows : @ui.Style = @ui.css("w=Full gap=S2")

///|
/// A line: its name, what is at its end.
// kept across runs: a value (no field of it changes)
let rc_line : @ui.Style = @ui.css("row w=Full gap=S3 align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let rc_name_room : @ui.Style = @ui.style(w=@sf.grow)

///|
// kept across runs: a value (no field of it changes)
let rc_name : @ui.TextStyle = @ui.text_style(size=Ui, color=Fg, wrap=false, w=Cut)

///|
// kept across runs: a value (no field of it changes)
let rc_end : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, wrap=false)

///|
/// The days' bars side by side, 4 apart.
// kept across runs: a value (no field of it changes)
let rc_days_row : @ui.Style = @ui.css("row w=Full gap=S1")

///|
// kept across runs: a value (no field of it changes)
let rc_day : @ui.Style = @ui.style(w=@sf.grow, gap=S1, align=ACenter)

///|
/// A bar's room: as tall as the most on a day's, its bar standing on its foot.
// kept across runs: a value (no field of it changes)
let rc_bar_room : @ui.Style = @ui.css("w=Full justify=JEnd").then(@ui.style(h=Fixed(rc_bars_h)))

///|
let rc_bars_h : Double = 28.0

///|
let rc_bar_least : Double = 3.0

///|
// kept across runs: a value (no field of it changes)
let rc_bar : @ui.Style = @ui.css("w=Full radius=Sm bg=A(Fg,O15)")

///|
// kept across runs: a value (no field of it changes)
let rc_bar_today : @ui.Style = @ui.css("w=Full radius=Sm bg=Fg")

///|
// kept across runs: a value (no field of it changes)
let rc_day_label : @ui.TextStyle = @ui.text_style(size=Caption, color=Muted, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let rc_day_today : @ui.TextStyle = @ui.text_style(size=Caption, weight=Semibold, color=Fg, wrap=false)

///|
/// 分享卡片: a block across the card at its foot, out past its words to its padding (hover_words_in: the panel's 6 from
/// its edges), 36 high, a small panel's row: a capsule concentric with its corners there (6 and 18, 24; login_card's lc_open);
/// on the words' colour at 5%, the hover's as the hand is on it (rail_card_node).
// kept across runs: a value (no field of it changes)
let rc_share : @ui.Style = @ui.css("row w=Full h=S9 mt=S1 px=S3 gap=S1_5 align=ACenter justify=JCenter").then(
  @ui.style(mx=@sf.room_of(-hover_words_in), mb=@sf.room_of(-hover_words_in)),
)

///|
// kept across runs: a value (no field of it changes)
let rc_share_words : @ui.TextStyle = @ui.text_style(size=Ui, weight=Medium, color=Fg, wrap=false)
