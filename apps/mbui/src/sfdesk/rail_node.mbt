// The rail (Rail.tsx) as nodes of the window's tree, made once in the block (dock_node), off the tape and on it alike:
//
//   - its column as wide as the rail is drawn where the block's move has got (RailAt: its width, its padding, its top
//     row's height), 6 between what it holds;
//   - its top row the window's title bar where the window's buttons are in the app's top row (dragging the window);
//   - its places (rail_place_node), scrolling where the window is short: each a ground under its icon (the pointer's
//     ground eased in as it comes on, the lit place's), what waits in it hung on its corner, its tip, pressed its place,
//     right clicked the rail's menu, moved by a drag while the rail is changed (or with ⌘ held), outlined with its −
//     while it is;
//   - at its foot what comes and goes (rail_transfers_node), the workspaces under the ＋ (rail_workspaces_node), and
//     settings.
//
// What opens from it stays the old frame's (rail_overlays): the rail's menu beside the place it was asked on, where that
// was as it was asked (rail_menu_from); 待处理's panel beside the bell, the ＋'s menu beside the ＋ and the list of what
// comes and goes beside its key, each where it was as it was pressed.

///|
/// How the rail is drawn where the block's move has got: the closed bar's or open; its width, its padding at its left,
/// top and foot, its top row's height (the space over its first place); what it stands on (its marks' discs); how far
/// in the lists' marks hung on its places are (as the sidebar folds).
#derive(Eq)
priv struct RailAt {
  bar : Bool
  w : Double
  pl : Double
  pt : Double
  pb : Double
  top : Double
  under : Int64
  mark : Double
}

///|
/// The rail where the block's move has `f`, closed to the bar or not (`bar`).
fn rail_at_fold(bar : Bool, f : FoldLook) -> RailAt {
  {
    bar,
    w: f.rail_w,
    pl: f.rail_pl,
    pt: f.rail_pt,
    pb: f.rail_pb,
    top: f.rail_top,
    under: f.ground,
    mark: f.mark,
  }
}

///|
/// The rail on the tape (open, its panel's: rail_open_tape), standing on `under` (its panel's ground, a step darker
/// behind the one in use).
fn rail_at_tape(under : Int64) -> RailAt {
  let inset = @sf.rail_in_tape()
  { bar: false, w: rail_box_w(false, None), pl: inset, pt: 0.0, pb: inset, top: rail_top_h(false), under, mark: 0.0 }
}

///|
/// Its grounds' corner, all one, linked to the corner they stand in: the closed bar's; the tape's sidebar panel's;
/// open, the window's, its places where the bar's are (12 in: through the bar, the same corner), as round as the bar's
/// would have them where the window has none to follow.
fn rail_round_of(bar : Bool) -> @ui.Radius {
  let in_bar : @ui.CornerOf = Follow(@sf.closed_bar_of(rail_closed_ground_in), rail_closed_ground_in, @sf.small_corner)
  if bar {
    @sf.rail_ground_radius(@sf.closed_bar_of(rail_closed_ground_in), rail_closed_ground_in)
  } else if wide.tape.get() {
    @sf.rail_ground_radius(@sf.tape_side_corners()[3], @sf.rail_in_tape() + rail_ground_in)
  } else {
    @sf.rail_ground_radius(Window, rail_window_in() + rail_ground_in, alone=in_bar.radius(@ui.corner_roots()))
  }
}

///|
/// Node `v` as round as the rail's grounds are where `at` says the rail is (rail_round_of): linked to the corner they
/// stand in where that is so, else one radius all round.
fn rail_round_node(v : @view.View, at : () -> RailAt) -> Unit {
  @ui.tree_corners_linked(v, fn() { rail_round_of(at().bar).links() })
  v.radius(By(fn() {
    let r = rail_round_of(at().bar)
    match r.links() {
      Some(_) => 0.0
      None => @ui.tree_theme().corner(r)
    }
  }))
  |> ignore
}

///|
/// The rail's places' nodes as they are made (their names), for what opens beside one at its cause (the rail's menu
/// asked of the rail itself or by a fixture: beside its first place, or the one named).
// kept across runs: each let go with its node
let rail_drawn : Map[String, @view.View] = Map([])

///|
/// The rail's node as it is made: the trigger of what opens beside it from the old frame (rail_adder: a press in the
/// rail none outside it).
// kept across runs: let go with its node
let rail_col : Ref[@view.View?] = Ref(None)

///|
/// Where the rail's menu opens beside: the place it was asked on, as it is placed now (View::placed_window_now), said
/// at that cause (a fixture's: open_rail_menu); None where it is not placed.
fn rail_place_at(place : String) -> (Double, Double, Double, Double)? {
  match rail_drawn.get(place) {
    Some(v) if v.alive() => Some(v.placed_window_now())
    _ => None
  }
}

///|
/// rail_place_at's for the rail's menu asked on the rail itself: beside its first place.
fn rail_menu_from(place : String, src : Source) -> (Double, Double, Double, Double)? {
  if place != "" {
    return rail_place_at(place)
  }
  match @sfbase.workspace_in_view(src).0 {
    Some(w) => rail_place_at(rail_items(src, w.id).get(0).unwrap_or(""))
    None => None
  }
}

///|
/// What the rail (rail_node) shows of a workspace as it opens, asked of `ask` (sfbase's opens_answered): the core's
/// marks (its places' tones, the workspaces' at its foot: one topic whichever workspace is shown), what it reads of it but
/// the prefs, which are the app's whole.
fn rail_opens(ask : (String, Map[String, Json]) -> @sfbase.TopicState) -> Bool {
  @sfbase.opens_answered(ask("workspaceMarks", @sfbase.marks_asked()))
}

///|
/// The rail in node `n` (as wide as the rail is drawn, the block's height), where `at` says it is drawn, in the workspace
/// in view; its tips in `tips`, its places' cards in `cards` (a layer over all of the window).
fn rail_node(
  n : @view.View,
  src : Source,
  tips : @sf.TipLayer,
  at : () -> RailAt,
  under? : () -> Int64,
  glass? : () -> Double,
) -> Unit {
  let ws = fn() { @sfbase.workspace_in_view(src).0 }
  // Memoize glass level separately from `RailAt` so only `rail_hung_ring` subscribes during glass fade tail.
  let rail_glass : (() -> Double)? = match glass {
    Some(g) => {
      let c = @signals.computed(fn(_) { dmax(0.0, dmin(1.0, g())) }, same=fn(a, b) { a == b })
      n.owns(fn() { c.dispose() }) |> ignore
      Some(fn() { if @signals.active_sub() is None { dmax(0.0, dmin(1.0, g())) } else { c.get() } })
    }
    None => None
  }
  n.box(fn(r) {
    rail_col.val = Some(r)
    r.owns(fn() {
      match rail_col.val {
        Some(v) if physical_equal(v, r) => rail_col.val = None
        _ => ()
      }
    })
    |> ignore
    r
    .grow(Is(1.0))
    .width(By(fn() { Some(at().w) }))
    .padding(By(fn() {
      let a = at()
      (a.pl, a.pt, 0.0, a.pb)
    }))
    .gap(Is(rail_gap))
    // (its menu asked of the rail itself: beside its first place)
    .on_menu(fn(_) {
      if wide.rail_menu.untracked() is None {
        wide.rail_menu.set(Some(("", rail_menu_from("", src))))
      }
    })
    |> ignore
    // its top row the window's title bar (the macOS app's buttons in it) across all of it, its padding too; not in the
    // closed bar (what is pressed there its places')
    r.box(fn(o) {
      o.over(Is(true)) |> ignore
      o.box(fn(row) {
        row
        .width(By(fn() { Some(at().w) }))
        .height(By(fn() { Some(dmax(at().top, closed_bar_top)) }))
        .margin(By(fn() {
          let a = at()
          (-a.pl, -a.pt, 0.0, 0.0)
        }))
        .laid_nowhere(By(fn() { !@ui.window_inset_now() || at().bar }))
        .moves_window(By(fn() { @ui.window_inset_now() && !at().bar }))
        |> ignore
      })
      |> ignore
    })
    |> ignore
    // the room over its first place (the column's gap after it part of it: where it is less than the gap, the excess
    // undone, so the places follow the move all the way to none)
    r.box(fn(t) {
      t
      .height(By(fn() { Some(dmax(0.0, at().top - rail_gap)) }))
      .margin(By(fn() { (0.0, 0.0, 0.0, dmin(0.0, at().top - rail_gap)) }))
      .laid_nowhere(By(fn() { at().top <= 0.0 }))
      |> ignore
    })
    |> ignore
    // the places, giving way and scrolling where the window is short (their marks reaching into the rail's margin)
    let places = @view.Scroll::new()
    r.box(fn(cap) {
      cap.margin(Is((-rail_ground_in, 0.0, -rail_ground_in, 0.0))) |> ignore
      cap.scrolls(places, fn(body) {
        body.box(fn(col) {
          @sf.style_node(col, fn() { rail_places_col })
          col.padding(Is((rail_ground_in, 0.0, rail_ground_in, 0.0))) |> ignore
          col.each(
            fn() {
              match ws() {
                Some(w) => rail_shown_entries(src, w)
                None => []
              }
            },
            fn(e) { (if e.0 { "1:" } else { "0:" }) + e.1 },
            fn(item, entry) {
              let (added, place) = entry.untracked()
              rail_place_node(item, src, tips, place, added, at, under?, glass?=rail_glass)
            },
          )
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
    r.box(fn(g) { g.grow(Is(1.0)) |> ignore }) |> ignore
    // what comes and goes (transfers.mbt), over the workspaces
    rail_transfers_node(r, src, tips, at, under?, glass?=rail_glass)
    // app & station updates (brand.mbt), over the ＋ beside transfers
    r.show(at_once=true, fn() { rail_update_shown(src) }, fn(u) { rail_update_node(u, src, tips, at, under?, glass?=rail_glass) })
    // the workspaces (sfpages' workspace.mbt), giving way and scrolling where the window is short
    rail_workspaces_node(r, src, tips, at, under?, glass?=rail_glass)
    // settings
    rail_key_node(r, tips, at, fn() { lit_place() == "settings" }, fn() { @sf.t("web-pages.settings.title") }, fn() { rail_gear(src) }, fn(k) {
      @sf.icon_node(k.sq, "settings", rail_icon_size, By(k.ink)) |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// The settings' gear pressed: lit (in the settings), back out of them, to the chat last open; their list folded for the
/// page's room: shown over the page, or folded again (返回会话 at its top goes back).
fn rail_gear(src : Source) -> Unit {
  let lit = lit_place()
  if lit == "settings" && wide.crowded {
    wide.peeking.set(!wide.peeking.get())
  } else if lit == "settings" {
    let dest = match app.nav.pages().get(0) {
      Some(@sfbase.Page::Home) =>
        match @sfbase.workspace_in_view(src).0 {
          Some(w) if @sfbase.board_on_of(src, w.id) => "board"
          _ => "chats"
        }
      Some(@sfbase.Page::Files | Drive(_)) => "files"
      Some(@sfbase.Page::Archived) => "archive"
      Some(@sfbase.Page::Place(p)) => p
      _ => "chats"
    }
    @sfbase.history_act(fn() {
      while app.nav.depth() > 1 {
        if !app.nav.pop() {
          break
        }
      }
      wide.landed.set("")
      match @sfbase.workspace_in_view(src).0 {
        Some(w) => land_chat(src, w)
        None => ()
      }
    })
    let target_serial = if app.nav.top() is @sfbase.Page::Home && dest != "board" { None } else { Some(app.nav.top_stay().0) }
    @sfbase.bar_placed_wide("settings", dest, target_serial?)
  } else {
    let from = if app.nav.pages().contains(Archived) { "archive" } else { lit }
    open_settings()
    wide.peek_next.set(wide.crowded)
    @sfbase.bar_placed_wide(from, "settings", target_serial=app.nav.top_stay().0)
  }
}

///|
/// What a key of the rail gives what it draws on its ground: its ground (its 30 square), and its icon's ink now (the
/// words' colour eased in over 140 ms as it is lit or pointed at).
priv struct RailKey {
  sq : @view.View
  ink : () -> Int64
}

///|
/// A key of the rail in `parent`: its 38 to press, its ground 30 square under its icon (`square`: the 30 square alone,
/// a workspace's, its own to press), round as the rail's grounds are (`at`); the pointer's ground eased in as it comes
/// on it, and while `rest` says so at rest, the lit one's while `on` (where `on` lights it: `lit`), its icon's ink with
/// them (140 ms, lit while `on`); read out as a button saying `label`, beside it on hover its tip in `tips`. Pressed,
/// `press`. What it draws in its ground by `body`. Its node.
fn rail_key_node(
  parent : @view.View,
  tips : @sf.TipLayer,
  at : () -> RailAt,
  on : () -> Bool,
  label : () -> String,
  press : () -> Unit,
  body : (RailKey) -> Unit,
  tipped? : Bool = true,
  disabled? : () -> Bool,
  square? : Bool = false,
  rest? : () -> Bool = fn() { false },
  lit? : Bool = true,
) -> @view.View {
  // (the library's block pressed as a whole, @headless.button's: read out a button, Enter and Space pressing it, its
  // focus ring round it)
  @sf.action_box_node(parent, label, fn(_) { press() }, disabled?, fn(item) {
    @sf.style_node(item, fn() { if square { rail_sq } else { rail_item } })
    let able = fn() {
      match disabled {
        Some(d) => !d()
        None => true
      }
    }
    let hover = @motion.hover_fade(item, fn() { able() && @sf.lit_node(item) }, duration_ms=@sf.dur_ms)
    let chosen = if lit {
      @motion.hover_fade(item, on, duration_ms=@sf.dur_ms)
    } else {
      fn() { 0.0 }
    }
    let ink = @motion.hover_fade(item, fn() { on() || (able() && @sf.lit_node(item)) }, duration_ms=@sf.dur_ms)
    if tipped {
      @sf.tip_node(tips, item, label, side=Right) |> ignore
    }
    let grounded = fn(sq : @view.View) {
      rail_round_node(sq, at)
      // (lit in the closed bar, on its floating ground: the words' colour at 12%, as plain a step above it as the
      // selected grey is above the sidebar; Rail.css.ts item, closed)
      sq.ground(By(fn() {
        let t = @sf.theme()
        let lit = if wide.closed.get() { @sf.alpha(t.p.text, lit_in_bar) } else { t.p.selected }
        let h = dmax(hover(), if rest() { 1.0 } else { 0.0 })
        let o = chosen()
        if h <= 0.0 && o <= 0.0 {
          0L
        } else {
          @sf.over(@sf.alpha(t.p.hover, h * (1.0 - o)), @sf.alpha(lit, o))
        }
      }))
      |> ignore
      body({
        sq,
        ink: fn() {
          let t = @sf.theme()
          @sf.mix(t.p.text, ink(), t.p.muted)
        },
      })
    }
    if square {
      grounded(item)
    } else {
      item.box(fn(sq) {
        @sf.style_node(sq, fn() { rail_sq })
        grounded(sq)
      })
      |> ignore
    }
  })
}

///|
/// A mark hung on the top right corner of a ground of the rail (`sq`, its 30 square), as rail_hung's: on the corner,
/// its middle on the ground's curve where it turns 45°, on a disc of what the rail stands on 2 round it; `shown` of the
/// way in (a list's as the sidebar folds: from 40%, clear up to half its size). What it is by `mark`.
fn rail_hung_node(
  sq : @view.View,
  at : () -> RailAt,
  shown : () -> Double,
  mark : (@view.View) -> Unit,
  under? : () -> Int64,
  glass? : () -> Double,
) -> Unit {
  let reach = fn() {
    @sf.on_corner(@ui.tree_theme().corner(rail_round_of(at().bar)), rail_hung_side, room=rail_sq_side / 2.0)
  }
  sq.box(fn(o) {
    o.over(Is(true)) |> ignore
    o.box(fn(room) {
      @sf.style_node(room, fn() { rail_hung_room })
      room.offset(By(fn() { (rail_sq_side - rail_hung_side + reach(), -reach()) })) |> ignore
      room.box(fn(ring) {
        @sf.style_node(ring, fn() { rail_hung_ring })
        let scale = fn() {
          let s = shown()
          if s < 1.0 {
            fold_at(mark_folded_from, 1.0, s)
          } else {
            1.0
          }
        }
        ring
        .ground(By(fn() {
          let base = match under {
            Some(u) => u()
            None => at().under
          }
          let g = if ring.glass_solid() {
            0.0
          } else {
            match glass {
              Some(gf) => gf()
              None => 0.0
            }
          }
          if g <= 0.001 {
            base
          } else if g >= 0.999 {
            0L
          } else {
            @sf.alpha(base, 1.0 - g)
          }
        }))
        .alpha(By(fn() { @sf.seen_at(scale()) }))
        .scale(By(scale))
        |> ignore
        mark(ring)
      })
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// What waits on a place: the library's count mark with no count, a red dot 8 across.
fn rail_dot_node(ring : @view.View) -> Unit {
  @sf.count_badge_node(ring) |> ignore
}

///|
/// One place of the rail in `item`, where `at` says the rail is drawn: its icon (the stations' their glyph), what waits on
/// it hung on its corner (a list's rows' mark while the sidebar is folded; 待处理's red dot); pressed, its page (the
/// lit place pressed again: its sidebar folded or opened); right clicked, the rail's menu beside it; dragged up or down
/// while the rail is changed or with ⌘ held as it was pressed, to another place in the rail; while the rail is changed,
/// outlined, its − at its top left corner. Its tip, or 对话's and 用量's card as the pointer rests on it. `added`: the
/// place in view added at the places' foot (rail_shown_entries), not dragged.
fn rail_place_node(
  item : @view.View,
  src : Source,
  tips : @sf.TipLayer,
  place : String,
  added : Bool,
  at : () -> RailAt,
  under? : () -> Int64,
  glass? : () -> Double,
) -> Unit {
  let ws = fn() { @sfbase.workspace_in_view(src).0 }
  let t = fn() { @sf.theme() }
  // (as its key went down, whether ⌘ was held; how far the hold had gone as this place took it over from its key: each
  // said at that event)
  let cmd_down = Ref(false)
  let claimed = Ref(false)
  let claimed_dy = Ref(0.0)
  item
  // moved with its drag
  .offset(By(fn() {
    match wide.rail_drag.get() {
      Some((p, _, dy)) if !added && p == place && dy.abs() > rail_slop => (0.0, dy)
      _ => (0.0, 0.0)
    }
  }))
  // dragged up or down past the slop while the rail is changed or with ⌘ held as it was pressed: the hold taken over
  // from its key (whose press is called off), to another place in the rail, the others as they were until let go (not
  // the one in view added at their foot: not the rail's, not moved)
  .claims(fn(_, dy) {
    let takes = !added && dy.abs() > rail_slop && (wide.editing.untracked() || cmd_down.val)
    if takes {
      claimed.val = true
      claimed_dy.val = dy
    }
    takes
  })
  .on_drag(fn(d) {
    match d.kind {
      Down => {
        let y0 = d.wy - claimed_dy.val
        wide.rail_drag.set(Some((place, y0, d.wy - y0)))
      }
      Moved =>
        match wide.rail_drag.get() {
          Some((p, y0, _)) if p == place => wide.rail_drag.set(Some((p, y0, d.wy - y0)))
          _ => ()
        }
      Up =>
        match wide.rail_drag.get() {
          Some((p, y0, _)) if p == place => {
            // let go: its place by how far it went
            let dy = d.wy - y0
            wide.rail_drag.set(None)
            guard ws() is Some(w) else { return }
            let places = rail_items(src, w.id)
            let from = places.search(place).unwrap_or(0)
            let to = dmax(0.0, dmin((places.length() - 1).to_double(), from.to_double() + (dy / rail_pitch).round())).to_int()
            if to != from {
              let next = places.filter(fn(x) { x != place })
              next.insert(to, place)
              rail_keep(src, w.id, next)
            }
          }
          _ => ()
        }
      Off =>
        match wide.rail_drag.get() {
          Some((p, _, _)) if p == place => wide.rail_drag.set(None)
          _ => ()
        }
    }
  })
  |> ignore
  rail_drawn[place] = item
  item.owns(fn() {
    match rail_drawn.get(place) {
      Some(v) if physical_equal(v, item) => rail_drawn.remove(place)
      _ => ()
    }
  })
  |> ignore
  let on = fn() {
    match ws() {
      Some(w) => rail_lit(src, w, place) || (place == "attention" && wide.attention_open.get())
      None => false
    }
  }
  let label = fn() {
    match place {
      "stations" =>
        match ws() {
          Some(w) => "Station：" + rail_stations_label(src, w.id)
          None => "Station"
        }
      _ => rail_label(src, place)
    }
  }
  // pressed and let go: as it is let go, as things are then (while the rail is changed, a press of it is the change's;
  // dragged past a few points, a drag's; lit or not as it is then)
  let press = fn() {
    if wide.editing.get() {
      return
    }
    guard ws() is Some(w) else { return }
    // the lit place pressed again (not 待处理, a panel; not 看板, its board brought over) where its list is away from
    // its top: that list back to its top, as a platform's tab pressed again (back_to_top.mbt); at its top, as follows
    if rail_lit(src, w, place) && place != "attention" && place != "board" && rail_back_to_top(lit_place()) {
      return
    }
    // the lit place pressed again (not 待处理, a panel): its sidebar folded or opened, not gone to; folded so with the
    // pointer on the rail, it is shown a while; on the tape, the page brought over
    // (看板 pressed again: its board brought over on the tape, board_go's)
    if rail_lit(src, w, place) && place != "attention" && place != "board" && !place_bare_now(lit_place()) {
      if wide.crowded {
        wide.peeking.set(!wide.peeking.get())
      } else {
        sidebar_toggle()
        wide.peeking.set(side_folded())
      }
    } else {
      rail_go_told(src, w, place, fn(_, g) { g() })
      // (pressed into a place whose sidebar is folded: shown a while from the start, as an explicit press on the rail
      // should not wait for hover dwell)
      wide.peek_next.set(!place_bare_now(place) && place != "attention" && place != "board")
    }
  }
  // what wants the person in a list, as its rows' marks: while the sidebar is folded (open, the rows show it;
  // Rail.css.ts listMark)
  let tone = fn() {
    match ws() {
      Some(w) => {
        let marks = src.topic("workspaceMarks", @sfbase.marks_asked()).get().value
        let here = field(field(marks, "workspaces"), w.id)
        match place {
          "chats" => text(here, "tone")
          "mine" => text(here, "mineTone")
          "watching" => text(here, "watchingTone")
          _ => ""
        }
      }
      None => ""
    }
  }
  let dot = fn() {
    match ws() {
      Some(w) =>
        (place == "attention" && bell_lit(src, w)) ||
        (place == "remote" && @sfpages.remote_agent_lit(src, w.id))
      None => false
    }
  }
  let key = rail_key_node(item, tips, at, on, label, press, fn(k) {
    if place == "stations" {
      // the stations at a glance (20)
      @sf.station_glyph_node(
        k.sq,
        fn() {
          match ws() {
            Some(w) => @sfbase.stations_at_glance(src, w.id).0
            None => { online: 0, dim: 0, failing: 0, working: 0, asleep: false, connecting: 0 }
          }
        },
        rail_icon_size,
        k.ink,
        fn() { t().p.red },
      )
      |> ignore
    } else {
      @sf.icon_node(k.sq, rail_icon(place), rail_icon_size, By(k.ink)) |> ignore
    }
    // hung on its ground's corner
    k.sq.show(fn() { tone() != "" && at().mark > 0.0 }, fn(m) {
      m.over(Is(true)) |> ignore
      rail_hung_node(m, at, fn() { at().mark }, fn(ring) { @sfpages.chat_mark_node(ring, tone) }, under?, glass?)
    })
    k.sq.show(dot, fn(m) {
      m.over(Is(true)) |> ignore
      rail_hung_node(m, at, fn() { 1.0 }, rail_dot_node, under?, glass?)
    })
  })
  // right clicked, the rail's menu beside it (its key's: the node a press there finds)
  key.on_menu(fn(_) { wide.rail_menu.set(Some((place, Some(item.placed_window_now())))) }) |> ignore
  // (as its key goes down, said at that event: pressed while the rail is changed or with ⌘ held, its drag begun, not
  // moved yet (where from, as the hold is taken over past the slop); let go or called off with none taken over, over)
  key.reacts(fn() { key.pressed() }, fn(down) {
    if down {
      cmd_down.val = (@ui.mods_held() & @ui.mod_cmd) != 0
      claimed.val = false
      if !added && (wide.editing.untracked() || cmd_down.val) {
        wide.rail_drag.set(Some((place, 0.0, 0.0)))
      }
    } else if !claimed.val {
      match wide.rail_drag.untracked() {
        Some((p, _, _)) if p == place => wide.rail_drag.set(None)
        _ => ()
      }
    }
  })
  // while the rail is changed: outlined, dashed, its − at its top left corner (taking it out, while another is left)
  item.show(fn() { wide.editing.get() }, fn(e) {
    e.over(Is(true)) |> ignore
    e.box(fn(d) {
      d
      .width(Is(Some(rail_dash_side + rail_dash_line)))
      .height(Is(Some(rail_dash_side + rail_dash_line)))
      .offset(Is((rail_dash_at, rail_dash_at)))
      .picture(By(fn() {
        Some(@sf.dashed_vector(rail_dash_side, rail_dash_side, rail_dash_r, rail_dash_line, t().p.line_strong))
      }))
      |> ignore
    })
    |> ignore
    @sf.action_box_node(
      e,
      fn() { @sf.t("web-main.rail.remove", args=[("name", rail_label(src, place))]) },
      fn(_) {
        guard ws() is Some(w) else { return }
        let items = rail_items(src, w.id)
        if items.length() > 1 {
          rail_keep(src, w.id, items.filter(fn(i) { i != place }))
        }
      },
      fn(rm) {
        @sf.style_node(rm, fn() { rail_remove })
        rm.over(Is(true), edges=(Some(rail_remove_in), Some(rail_remove_in), None, None)) |> ignore
        @sf.icon_node(rm, "minus", rail_remove_icon, By(fn() { t().p.sidebar })) |> ignore
      },
    )
    |> ignore
  })
}

///|
/// Where 待处理's panel opens beside the rail's bell: where the bell was as the panel opened (attention_set; none: no bell
/// placed then).
// kept across runs: said at each opening of the panel, put back by wide_reset
let attention_from : Ref[(Double, Double, Double, Double)?] = Ref(None)

///|
/// What comes and goes (transfers.mbt's) as a key of the rail in `r`, over the workspaces (as a small screen's home's
/// key: transfers_key): as far as it has come (@sf.coming_mark_node in its mark's place), the alert's dot hung on its
/// corner when one failed; pressed, their list beside it (rail_overlays: where it was as it was pressed). Mounted only
/// while there is something coming or going.
fn rail_transfers_node(
  r : @view.View,
  src : Source,
  tips : @sf.TipLayer,
  at : () -> RailAt,
  under? : () -> Int64,
  glass? : () -> Double,
) -> Unit {
  let ws = fn() {
    match @sfbase.workspace_in_view(src).0 {
      Some(w) => w.id
      None => ""
    }
  }
  r.show(at_once=true, fn() { !coming(src, ws()).none() }, fn(slot) {
    let going = fn() { coming(src, ws()).going() }
    let key = rail_key_node(
      slot,
      tips,
      at,
      fn() { ftransfers.open.get() },
      fn() { coming_words(going()) },
      // (pressed and let go: its list opened beside where it is then, or closed)
      fn() {
        let open = !ftransfers.open.get()
        if open {
          transfers_from.val = rail_transfers_key.val.map(fn(v) { v.placed_window_now() })
        }
        ftransfers.open.set(open)
      },
      fn(k) {
        @sf.coming_mark_node(k.sq, fn() { going().percent.to_double() / 100.0 }, rail_icon_size, k.ink)
        k.sq.show(fn() { going().failed }, fn(m) {
          m.over(Is(true)) |> ignore
          rail_hung_node(m, at, fn() { 1.0 }, fn(ring) { @sfpages.chat_mark_node(ring, fn() { "alert" }) }, under?, glass?)
        })
      },
    )
    rail_transfers_key.val = Some(key)
    key.owns(fn() {
      match rail_transfers_key.val {
        Some(v) if physical_equal(v, key) => {
          rail_transfers_key.val = None
          transfers_from.val = None
        }
        _ => ()
      }
    })
    |> ignore
  })
  // (its list: put up beside it as it is opened, closed as it is shut or once there is none: transfers.mbt
  // rail_transfers_list)
  r.reacts(fn() { (ftransfers.open.get(), coming(src, ws()).none()) }, fn(_) {
    match @signals.untracked(fn() { @sfbase.workspace_in_view(src).0 }) {
      Some(w) => rail_transfers_list(src, w)
      None => ()
    }
  })
}

///|
/// The app's and stations' updates (brand.mbt) as a key of the rail in `u`, over the ＋ beside transfers: uses the
/// shared `@sf.update_mark_node` (three stages with crossfade: download mark when offered, progress ring or spinner
/// while downloading, update arrow-in-ring when ready; rising arrow while checking/installing), alert dot hung on its
/// corner when failed, tooltip at its right (shown while busy too, dismissed on press).
fn rail_update_node(
  u : @view.View,
  src : Source,
  tips : @sf.TipLayer,
  at : () -> RailAt,
  under? : () -> Int64,
  glass? : () -> Double,
) -> Unit {
  let key = rail_key_node(
    u,
    tips,
    at,
    fn() { false },
    fn() { rail_update_said(src).0 },
    fn() { rail_update_pressed(src) },
    tipped=false,
    disabled=rail_update_busy,
    lit=false,
    fn(k) {
      k.sq.box(fn(m) {
        @sf.update_mark_node(
          m,
          rail_icon_size,
          k.ink,
          rail_update_busy,
          rail_update_coming,
          offered=rail_update_offered,
        )
      })
      |> ignore
      k.sq.show(rail_update_failed, fn(m) {
        m.over(Is(true)) |> ignore
        rail_hung_node(m, at, fn() { 1.0 }, fn(ring) { @sfpages.chat_mark_node(ring, fn() { "alert" }) }, under?, glass?)
      })
    },
  )
  @sf.tip_node(tips, u, fn() { rail_update_said(src).1 }, side=Right, within=true, pressed=fn() { key.pressed() }) |> ignore
}

///|
/// The key of what comes and goes as it is made (rail_transfers_node), and where it was as its list was opened from it:
/// where the list opens beside (rail_transfers_list).
// kept across runs: let go with its node
let rail_transfers_key : Ref[@view.View?] = Ref(None)

///|
// kept across runs: said as the list is opened from the key, put back by wide_reset
let transfers_from : Ref[(Double, Double, Double, Double)?] = Ref(None)

///|
/// The workspaces at the rail's foot (workspaceItem) in `r`, under the ＋, where `at` says the rail is drawn: each on a
/// 30 square of its own, 6 apart (a letter or a mark on nothing, the places' ground under the pointer); the one in view a short bar at its left; another with what waits in it (the core's marks' tone) its mark on
/// its corner, said beside its name. The ＋ (making one, another account, invitations; the accent's dot on its corner
/// while one waits) always seen (the web's only as the pointer comes over them), lit while its menu is open; pressed,
/// its menu (sfpages' workspace_add_pressed, beside it). Pressed, that workspace.
/// Giving way and scrolling where the window is short.
fn rail_workspaces_node(
  r : @view.View,
  src : Source,
  tips : @sf.TipLayer,
  at : () -> RailAt,
  under? : () -> Int64,
  glass? : () -> Double,
) -> Unit {
  let ws = fn() { @sfbase.workspace_in_view(src).0 }
  let marks = fn() {
    match ws() {
      Some(_) => field(src.topic("workspaceMarks", @sfbase.marks_asked()).get().value, "workspaces")
      None => None
    }
  }
  let list = @view.Scroll::new()
  r.box(fn(cap) {
    cap.shrink(Is(1.0)).min_height(Is(Some(0.0))).margin(Is((-rail_ground_in, 0.0, -rail_ground_in, 0.0))) |> ignore
    cap.scrolls(list, fn(body) {
      body.box(fn(col) {
        @sf.style_node(col, fn() { rail_ws_list })
        col.padding(Is((rail_ground_in + rail_ground_in, rail_ground_in, rail_ground_in, rail_ground_in))) |> ignore
        let dragging = @signals.signal("", same=fn(a, b) { a == b })
        let over_hide = @signals.signal(false, same=fn(a, b) { a == b })
        let shows_hide = fn() { dragging.get() != "" && @sfbase.workspace_in_view(src).1.length() > 1 }
        let drop_label = fn() {
          if over_hide.get() { @sf.t("android-misc.workspace.releaseToHide") } else { @sf.t("android-misc.workspace.dragToHide") }
        }
        let rows : Map[String, @view.View] = Map([])
        // the ＋
        let add = rail_key_node(
          col,
          tips,
          at,
          fn() { over_hide.get() || @sfpages.workspace_menu_open() },
          fn() { if shows_hide() { drop_label() } else { @sf.t("web-main.rail.addWorkspace") } },
          fn() {
            match rail_add.val {
              Some(v) => @sfpages.workspace_add_pressed(src, from=Node(v))
              None => ()
            }
          },
          square=true,
          rest=@sfpages.workspace_menu_open,
          fn(k) {
            k.sq.pick(shows_hide, fn(slot, hide) {
              if hide {
                slot.width(Is(Some(rail_sq_side))).height(Is(Some(rail_sq_side)))
                .radius(By(fn() { @ui.tree_theme().corner(Sm) }))
                .edge(By(fn() { (2.0, if over_hide.get() { @sf.theme().p.accent_text } else { @sf.theme().p.muted }) }))
                .edge_dashed(Is(true)) |> ignore
                if (tips.layer)() is Some(layer) {
                  layer.box(fn(hint) {
                    hint.over(Is(true)).beside(k.sq.id(), side=Right, along=Middle, offset=6.0)
                    .padding(Is((8.0, 4.0, 8.0, 4.0))).radius(Is(1.0e6))
                    .ground(By(@sf.tip_ground)).edge(By(@sf.tip_edge)) |> ignore
                    hint.box(fn(words) {
                      words.words(By(drop_label), one_line=true).ink(By(@sf.tip_words)) |> ignore
                    }) |> ignore
                  }).lives_with(slot) |> ignore
                }
              } else {
                @sf.icon_node(slot, "plus", rail_plus_size, By(k.ink)) |> ignore
              }
            })
            // an invitation waiting: the accent's dot
            k.sq.show(fn() { !shows_hide() && @sfpages.invitations_waiting(src).length() > 0 }, fn(m) {
              m.over(Is(true)) |> ignore
              rail_hung_node(m, at, fn() { 1.0 }, rail_invite_node, under?, glass?)
            })
          },
        )
        rail_add.val = Some(add)
        add.owns(fn() {
          match rail_add.val {
            Some(v) if physical_equal(v, add) => rail_add.val = None
            _ => ()
          }
        })
        |> ignore
        // (the workspaces by id once, and the one in view by member: each key reads its own, told only as it changes or
        // comes to be in view or stops)
        let by_id = col.keyed_by(fn() { @sfbase.workspace_in_view(src).1 }, fn(x) { x.id })
        let here_is = col.selected(fn() { ws().map(fn(w) { w.id }) })
        col.each(
          fn() { by_id.keys() },
          fn(id) { id },
          fn(row, item) {
            let id = item.untracked()
            let it = fn() { by_id.get(id) }
            let here = fn() { here_is(id) }
            let marked = fn() { it().map(@sfpages.workspace_marked).unwrap_or(false) }
            let tone = fn() { if here() { "" } else { text(field(marks(), id), "tone") } }
            let label = fn() {
              let name = it().map(fn(x) { x.name }).unwrap_or("")
              let said = text(field(marks(), id), "label")
              if here() || said == "" {
                name
              } else {
                name + " · " + said
              }
            }
            let key = rail_key_node(
              row,
              tips,
              at,
              here,
              label,
              fn() {
                if !here() {
                  @sfpages.switch_workspace(src, id)
                }
              },
              square=true,
              lit=false,
              fn(k) {
                // a letter's square or a mark: bare at rest as the switcher's rows have it, pointed at only the rail's
                // hover ground, no hairline ring round it (as every other key of the rail)
                // its mark, else its letter (sfpages' workspace_mark)
                k.sq.pick(fn() { if marked() { 1 } else { 0 } }, fn(m, which) {
                  if which == 1 {
                    @sf.station_mark_node(
                      m,
                      fn() { it().map(fn(x) { x.emoji }).unwrap_or("") },
                      fn() { it().map(fn(x) { x.icon }).unwrap_or("") },
                      rail_ws_mark,
                      fn() { @sf.theme().p.text },
                      fn() { 0 },
                    )
                  } else {
                    @sf.words_node(m, fn() { @sf.initial(it().map(fn(x) { x.name }).unwrap_or("")) }, fn() { rail_letter })
                    .ink(By(k.ink))
                    |> ignore
                  }
                })
                // the one in view: a short bar in the margin at its left
                k.sq.show(here, fn(m) {
                  m.over(Is(true)) |> ignore
                  m.box(fn(bar) {
                    @sf.style_node(bar, fn() { rail_bar })
                    bar.offset(Is((-rail_bar_out, rail_bar_down))) |> ignore
                  })
                  |> ignore
                })
                // another's: what waits there, as its rows' marks
                k.sq.show(fn() { tone() != "" }, fn(m) {
                  m.over(Is(true)) |> ignore
                  rail_hung_node(m, at, fn() { 1.0 }, fn(ring) { @sfpages.chat_mark_node(ring, tone) }, under?, glass?)
                })
              },
            )
            workspace_drag(row, key, src, id, rows, add, cap, list, dragging, over_hide)
            // A workspace has no place to remove, but the rail's menu still opens beside the workspace asked on.
            key.on_menu(fn(_) { wide.rail_menu.set(Some(("", Some(key.placed_window_now())))) }) |> ignore
          },
        )
      })
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// The ＋ over the workspaces as it is made: what its menu opens beside (sfpages' workspace_add_pressed).
// kept across runs: let go with its node
let rail_add : Ref[@view.View?] = Ref(None)

///|
/// An invitation waiting, hung on the ＋'s corner (sfpages' invite_dot): the chats' blue dot, 8 across.
fn rail_invite_node(ring : @view.View) -> Unit {
  ring.box(fn(d) { @sf.style_node(d, fn() { rail_invite_dot }) }) |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let rail_invite_dot : @ui.Style = @ui.style(w=S2, h=S2, radius=Full, bg=@sf.mark_blue)

///|
/// The ＋'s icon (16), a workspace's mark (18).
let rail_plus_size : Double = 16.0

///|
let rail_ws_mark : Double = 18.0

///|
/// A workspace's letter (600), as big in each; its ink the rail's keys' (muted unless it is the one in view or pointed
/// at).
// kept across runs: a value (no field of it changes)
let rail_letter : @ui.TextStyle = @ui.text_style(size=Ui, weight=Semibold, color=Muted, wrap=false)

///|
/// The workspaces' column: 6 between.
// kept across runs: a value (no field of it changes)
let rail_ws_list : @ui.Style = @ui.css("gap=S1_5")

///|
/// The bar at the left of the workspace in view: 8 down its square, 6 out past it, 3 by 14, its corner 2.
// kept across runs: a value (no field of it changes)
let rail_bar : @ui.Style = @ui.style(w=Fixed(rail_bar_w), h=S3_5, radius=Sm, bg=Fg)

///|
let rail_bar_w : Double = 3.0

///|
let rail_bar_out : Double = 6.0

///|
let rail_bar_down : Double = 8.0
