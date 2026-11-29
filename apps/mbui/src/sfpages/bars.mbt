// 下方栏, one page for every frame: this device's bottom bar places in one ordered list. With 4 places or fewer, all
// show directly on the bottom bar; with more than 4, the first 3 stay pinned to the bottom bar and the rest live in
// the 4th-slot overflow menu. Dragging any row reorders across the whole list (so a menu item can be dragged straight
// into the pinned 3 slots and vice versa), saved via @settings.save_bar_places into `BAR_SIZE`-capped sets for wire
// compatibility. On iPhone Duo (`@sf.native_on()`), up to 4 places are configured in a single card.

///|
/// The page made once as nodes in node `v`, in the frame it is given, laid out by the `width` its frame gives it.
pub fn bars_node(
  v : @view.View,
  core : Core,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
) -> Unit {
  let flat = fn() { @sfbase.bars_flat((core.bars)().0) }
  let has_menu = fn() { !@sf.native_on() && !@sfbase.bar_menu_of(flat()).is_empty() }
  let pick_add = fn(native : Bool, from : @sf.Beside) {
    let now = @sfbase.bars_flat((core.bars)().0)
    let left = @settings.all_places.filter(fn(p) { !now.contains(p) })
    let choices = left.map(fn(p) { @sf.choice(p, bar_place_name(p), icon=@sfbase.place_icon(p)) })
    let title = if native { "" } else { @sf.t("android-misc.bar.pick.add") }
    @sf.pick(title, choices, "", fn(place) {
      let cur = @sfbase.bars_flat((core.bars)().0)
      let limit = if native { @settings.bar_size } else { @settings.all_places.length() }
      if !cur.contains(place) && cur.length() < limit {
        @settings.save_bar_places(core, cur + [place])
      }
    }, from~)
  }
  let blocks = fn() {
    if @sf.native_on() {
      return ["list/native"]
    }
    ["list", "foot"]
  }
  @sf.page_node(
    v,
    fn() { @sf.t("android-misc.bar.title") },
    on_back~,
    frame~,
    said?,
    width?,
    lead=fn() { @sf.t(if @sf.native_on() { "android-misc.bar.noteOne" } else { "android-misc.bar.note" }) },
    small=fn() { @sf.t("android-misc.bar.small") },
    blocks,
    fn(b, key) {
      match key {
        "foot" =>
          @sf.page_note_node(b, fn() {
            @sf.t(if has_menu() { "android-misc.bar.foot.many" } else { "android-misc.bar.foot.one" })
          })
        "list/native" => bar_places_sections_node(b, core, true, flat, fn(from) { pick_add(true, from) })
        _ => bar_places_sections_node(b, core, false, flat, fn(from) { pick_add(false, from) })
      }
    },
  )
}

///|
/// A place's name (the bar's words for it).
fn bar_place_name(place : String) -> String {
  @sf.t("android-misc.bar.place." + place)
}

///|
/// A row held by the finger across the bottom bar sections: its place, position relative to the shared sections host,
/// vertical displacement, width, height, and starting window-y.
#derive(Eq)
priv struct BarHeld {
  key : String
  x : Double
  y : Double
  dy : Double
  w : Double
  h : Double
  start_wy : Double
}

///|
/// Renders the bottom bar's pinned section (or single native card on iPhone Duo) and the 4th-slot menu section under
/// one shared drag host so rows can be dragged seamlessly between both sections.
fn bar_places_sections_node(
  host : @view.View,
  core : Core,
  native : Bool,
  flat : () -> Array[String],
  pick_add : (@sf.Beside) -> Unit,
) -> Unit {
  let fixed = fn() { if native { flat() } else { @settings.bar_split(flat()).0 } }
  let menu = fn() { if native { [] } else { @settings.bar_split(flat()).1 } }
  let has_menu = fn() { !native && !@sfbase.bar_menu_of(flat()).is_empty() }
  let can_add = fn() {
    let n = flat().length()
    if native { n < @settings.bar_size } else { n < @settings.all_places.length() }
  }
  let put_at = fn(j : Int, to : Int) {
    let now = @sfbase.bars_flat((core.bars)().0)
    if to != j && j >= 0 && j < now.length() && to >= 0 && to < now.length() {
      let moved = now.copy()
      let p = moved.remove(j)
      moved.insert(to, p)
      @settings.save_bar_places(core, moved)
    }
  }
  let held : @signals.Signal[BarHeld?] = @signals.signal(None)
  let held_key = fn() { held.get().map(fn(h) { h.key }) }
  let only = fn() { flat().length() <= 1 }
  let row_views : Map[String, @view.View] = Map([])
  let other_mids : Ref[Array[Double]] = Ref([])

  let make_card = fn(sec : @view.View, items : () -> Array[String], show_add : () -> Bool) {
    @sf.group_node(sec, fn(g) {
      @sf.list_rows_node(g, fn(r) {
        r.each(items, fn(k) { k }, fn(slot, key) {
          let key = key.untracked()
          let slot_id = slot.id()
          row_views[key] = slot
          slot.owns(fn() {
            match row_views.get(key) {
              Some(rv) if rv.id() == slot_id => row_views.remove(key)
              _ => ()
            }
            match held.untracked() {
              Some(h) if h.key == key => held.set(None)
              _ => ()
            }
          })
          |> ignore
          let at = fn() { @signals.untracked(flat).search(key).unwrap_or(0) }
          @sf.style_node(slot, fn() { bar_row })
          slot.radius(Is(bar_slot_corner)) |> ignore
          slot.alpha(By(fn() { if held_key() == Some(key) { 0.0 } else { 1.0 } })) |> ignore
          @sf.list_row_face_node(
            slot,
            fn(m) { bar_place_mark_node(m, key) },
            fn() { bar_place_name(key) },
            make=fn(face) {
              face.says(Is(Some(@view.said(Group, label=bar_place_name(key), actions=[Decrement, Increment])))) |> ignore
              face.on_step(fn(by) {
                let j = at()
                let n = @signals.untracked(flat).length()
                if j + by >= 0 && j + by < n {
                  put_at(j, j + by)
                }
              })
              |> ignore
              let from = Ref(0.0)
              let begin_hold = fn(d : @view.Drag, gone : Double) {
                from.val = d.wy - gone
                let (hx, hy, _, _) = host.placed_window_now()
                let (rx, _, rw, _) = r.placed_window_now()
                let (_, fy, _, fh) = slot.placed_window_now()
                let mids : Array[Double] = []
                for k in @signals.untracked(flat) {
                  if k != key {
                    match row_views.get(k) {
                      Some(rv) => {
                        let (_, ky, _, kh) = rv.placed_window_now()
                        if kh > 0.0 {
                          mids.push(ky + kh / 2.0)
                        }
                      }
                      None => ()
                    }
                  }
                }
                other_mids.val = mids
                held.set(
                  Some({
                    key,
                    x: rx - hx,
                    y: fy - hy,
                    dy: gone,
                    w: rw,
                    h: if fh > 0.0 { fh } else { d.h },
                    start_wy: fy,
                  }),
                )
              }
              face.gesture(
                @ui.touch_slop(),
                // Touch: hold still to lift the row (swiping before hold scrolls the page); mouse drags immediately.
                hold=(@ui.long_press_ms, fn(d) {
                  if @sf.drags_once_held(d) {
                    @ui.haptic(LongPress)
                  }
                  begin_hold(d, 0.0)
                }),
                held_first=@sf.drags_once_held,
                drag=fn(d) {
                  match d.kind {
                    Down =>
                      match held.untracked() {
                        None => begin_hold(d, d.y - d.oy)
                        Some(h) => held.set(Some(BarHeld::{ ..h, dy: d.wy - from.val }))
                      }
                    Moved =>
                      match held.untracked() {
                        Some(h) => held.set(Some(BarHeld::{ ..h, dy: d.wy - from.val }))
                        None => ()
                      }
                    Up =>
                      match held.untracked() {
                        Some(h) if h.h > 0.0 => {
                          let j = at()
                          let n = @signals.untracked(flat).length()
                          let final_mid = h.start_wy + (d.wy - from.val) + h.h / 2.0
                          let mut to = 0
                          for m in other_mids.val {
                            if m < final_mid {
                              to += 1
                            }
                          }
                          held.set(None)
                          put_at(j, if to < 0 { 0 } else if to >= n { n - 1 } else { to })
                        }
                        _ => held.set(None)
                      }
                    Off => held.set(None)
                  }
                },
              )
              |> ignore
            },
          )
          slot.show(fn() { !only() }, fn(k) {
            bar_remove_node(k, key, fn() {
              let now = @sfbase.bars_flat((core.bars)().0)
              @settings.save_bar_places(core, now.filter(fn(p) { p != key }))
            })
          })
        })
        r.show(show_add, fn(a) {
          @sf.link_row_opens_node(
            a,
            fn() { @sf.t("android-misc.bar.add") },
            fn(row) { pick_add(Node(row)) },
            chevron=false,
            acts=true,
            lead=LeadLine(fn(l) { @sf.icon_node(l, "plus", bar_mark, By(@sf.link_ink)) |> ignore }),
          )
        })
      })
    })
  }

  if native {
    make_card(host, fixed, can_add)
  } else {
    @sf.section_node(host, fn() { @sf.t("android-misc.bar.section.fixed") }, fn(sec) {
      make_card(sec, fixed, fn() { !has_menu() && can_add() })
    })
    host.show(has_menu, fn(m) {
      @sf.section_node(m, fn() { @sf.t("android-misc.bar.section.menu") }, fn(sec) {
        make_card(sec, menu, can_add)
      })
    })
  }

  // The dragged row floating above both sections while held.
  host.show(fn() { held.get() is Some(_) }, fn(o) {
    o.over(Is(true)) |> ignore
    o.pick(fn() { held_key().unwrap_or("") }, fn(slot, key) {
      @sf.style_node(slot, fn() { bar_row_held })
      let raised = @sf.held_raised
      slot.radius(Is(bar_slot_corner)).shadow(Is((raised.sigma, raised.dy, raised.color))) |> ignore
      slot
      .width(By(fn() { held.get().map(fn(h) { Some(h.w) }).unwrap_or(None) }))
      .offset(By(fn() { held.get().map(fn(h) { (h.x, h.y + h.dy) }).unwrap_or((0.0, 0.0)) }))
      |> ignore
      @sf.list_row_face_node(slot, fn(m) { bar_place_mark_node(m, key) }, fn() { bar_place_name(key) })
      slot.show(fn() { !only() }, fn(k) { bar_remove_look_node(k) })
    })
  })
}

///|
/// A place's mark in the row's muted ink (20): the stations', their glyph with one station on, as no station is
/// meant; the others' their icon (@sfbase.place_icon).
fn bar_place_mark_node(m : @view.View, place : String) -> Unit {
  let ink = fn() { @sf.theme().p.muted }
  if place == "stations" {
    let still : @sf.GlyphCounts = { online: 1, dim: 0, failing: 0, working: 0, asleep: false, connecting: 0 }
    @sf.station_glyph_node(m, fn() { still }, bar_mark, ink, fn() { @sf.theme().p.red }) |> ignore
  } else {
    @sf.icon_node(m, @sfbase.place_icon(place), bar_mark, By(ink)) |> ignore
  }
}

///|
/// A place's mark's side.
let bar_mark : Double = 20.0

///|
/// The "−" that takes place `key` out of its bar, in `m`, `press` as it is pressed.
fn bar_remove_node(m : @view.View, key : String, press : () -> Unit) -> Unit {
  @sf.action_box_node(m, fn() { @sf.t("android-misc.bar.remove", args=[("name", bar_place_name(key))]) }, fn(_) { press() }, fn(minus) {
    @sf.style_node(minus, fn() { bar_remove })
    @sf.icon_node(minus, "minus", bar_remove_mark, By(fn() { @sf.theme().p.muted })) |> ignore
  })
  |> ignore
}

///|
/// The "−"'s look alone (bar_remove_node's), in `m`: on the row held, drawn where the finger has it.
fn bar_remove_look_node(m : @view.View) -> Unit {
  m.box(fn(minus) {
    @sf.style_node(minus, fn() { bar_remove })
    @sf.icon_node(minus, "minus", bar_remove_mark, By(fn() { @sf.theme().p.muted })) |> ignore
  })
  |> ignore
}

// ── styles ─────────────────────────────────────────────

///|
/// A place's row on its bar's list card: its "−" at its end kept out of the card's corner (18: `card_control_end`).
// kept across runs: a value (no field of it changes)
let bar_row : @ui.Style = @ui.css("row w=Full pr=S4_5 align=ACenter")

///|
/// A row's corner: concentric with its card's at the room the card leaves round its rows.
let bar_slot_corner : Double = @ui.concentric(@sf.group_corner, @sf.list_pad)

///|
/// A row held: on the card's ground, raised (shadow(6), black at 14% both: @sf.held_raised), round as a row is; as
/// wide as its row (bar_card_node's).
// kept across runs: a value (no field of it changes)
let bar_row_held : @ui.Style = bar_row.then(@ui.css("bg=Card"))

///|
/// The "−" that takes a place out: 20 round, on the neutral wash.
// kept across runs: a value (no field of it changes)
let bar_remove : @ui.Style = @ui.css("w=S5 h=S5 radius=Full bg=Neutral align=ACenter justify=JCenter")

///|
let bar_remove_mark : Double = 12.0
