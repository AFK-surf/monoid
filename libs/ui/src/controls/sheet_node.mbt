// A panel whose body and foot are nodes (panel_nodes) as a sheet from the foot of the window (小屏's: @kit.sheet's, the
// host's present_sheet), as nodes of the window's tree: a modal layer over the window, what is under it dimmed by the
// sheet's scrim (black at 28%, in and out over @motion.sheet_scrim_ms, CSS's ease), the sheet in the window's foot as
// tall as what it holds (sheet_most of the window at most, what it holds scrolling in it past that; one a share of the
// window tall, `tall`, that share, what it holds filling the room it leaves and laid out in it), its top corners
// the pane's, on the frosted glass of a sheet; its grabber over its title (none where what it holds heads itself,
// `heads_itself`), what it says, what it holds and its foot, laid out as the host's sheet lays a panel out
// (sheet_step); its title and what it says as they are now where it says them (`live`), its title's row there while
// it has one. It rises from below on a Move as long as its own height
// makes it (SheetRise, placed as it is drawn by how tall it is laid out: View::moved_by) and sinks away on one as
// it closes. Its top (sheet_drag_h: the grabber and the head) drags it down with the finger: let go more than
// sheet_drag_close down it closes, from where it is, else it goes back on a Move as fast as it was let go. Escape, the
// back and a press on what is above it close it (its gone told); what it holds closes it with what it was given.

///|
/// Active bottom sheets' live coverage (`0.0` none .. `1.0` full) evaluated on an observer view's frame clock.
// kept across runs: each let go with its sheet's layer; presenters_reset empties it
let sheet_foot_covers : Map[Int, (@view.View) -> Double] = Map([])

///|
// kept across runs: only counts; presenters_reset puts it back
let sheet_foot_next : Ref[Int] = Ref(0)

///|
fn sheet_foot_ver_new() -> @signals.Signal[Int] {
  @signals.signal(0, same=fn(a, b) { a == b })
}

///|
/// Notifies observers whenever a bottom sheet registers or leaves `sheet_foot_covers`.
// kept across runs: presenters_reset puts it back
let sheet_foot_ver : Ref[@signals.Signal[Int]] = Ref(sheet_foot_ver_new())

///|
/// How far open bottom sheets (`sheet_node`) cover the window's foot right now (`0.0` none .. `1.0` full),
/// tracking scrim fade and 1:1 interactive drag on `v`'s frame clock.
pub fn sheet_foot_cover(v : @view.View) -> Double {
  sheet_foot_ver.val.get() |> ignore
  let mut cover = 0.0
  for _, f in sheet_foot_covers {
    let c = f(v)
    if c > cover {
      cover = c
    }
  }
  dclamp(cover, 0.0, 1.0)
}

///|
/// Opacity (`1.0` clear .. `0.0` hidden) for bottom floating chrome (composer, chat floats, bottom tab bar)
/// receding beneath a rising bottom sheet: finishes fading in the front 65% of the sheet's scrim/drag progress
/// so bottom glass clears before the sheet's liquid bevel sweeps over it, and returns 1:1 on drag-to-dismiss.
pub fn sheet_foot_alpha(v : @view.View) -> Double {
  1.0 - dclamp(sheet_foot_cover(v) / 0.65, 0.0, 1.0)
}

///|
/// How far down a sheet's top is dragged before it closes as it is let go (@kit.sheet's, one without detents).
let sheet_drag_close : Double = 80.0

///|
/// How tall a sheet's top stands, that drags it (@kit.sheet's `drag_h`: the grabber and the head).
let sheet_drag_h : Double = 64.0

///|
/// How far in from the window's sides (and foot, where the system bar is shorter) a floating sheet's island stands.
let sheet_float_inset : Double = window_in

///|
/// Height share at or above which a resting sheet docks full-width to the bottom edge.
let sheet_dock_share : Double = 0.75

///|
/// Height share below which an already-docked resting sheet returns to a floating island (hysteresis below
/// `sheet_dock_share` so slight height jitter around 0.75 does not oscillate).
let sheet_undock_share : Double = 0.72

///|
/// Lower and upper height-share bounds of the continuous interactive floating-to-docked morph band.
let sheet_morph_lo : Double = 0.66

///|
let sheet_morph_hi : Double = 0.80

///|
/// Resting `float_t` (`0.0` docked full-width, `1.0` floating island) for a height share: never rests half-floating.
fn sheet_rest_float_t(share : Double, docked? : Bool = false) -> Double {
  if docked {
    if share < sheet_undock_share { 1.0 } else { 0.0 }
  } else if share >= sheet_dock_share {
    0.0
  } else {
    1.0
  }
}

///|
/// A page of a sheet (sheet_node's `pages`): its number in its sheet (the first, the sheet's own, 0), its panel (what it
/// holds and its foot its nodes), what what it holds is given to close the sheet, what opened it.
priv struct SheetPage {
  n : Int
  x : PanelOf
  close : () -> Unit
  from : Anchor
}

///|
/// Whether panel `x` on 小屏 is a sheet of the window's tree (sheet_node), a page of one where it is a step further
/// in: not a stage.
fn sheet_panel_of(x : PanelOf) -> Bool {
  !x.stage
}

///|
/// What a sheet's title's words stand in, in its row: the room left along it, the words as wide as they are in it,
/// going on in another line where they have not the room.
// kept across runs: a value (no field of it changes)
let sheet_title_room : @ui.Style = @ui.css("w=Full align=AStart")

///|
/// A sheet's column flush with its sides (PanelNodes' `flush`) opened by a press: sheet_held's room under it alone.
// kept across runs: a value (no field of it changes)
let sheet_flush_held : @ui.Style = @ui.css("w=Full pb=S6")

///|
/// A sheet's column flush with its sides opened by nothing: sheet_panel's room under it and between its parts alone.
// kept across runs: a value (no field of it changes)
let sheet_flush_panel : @ui.Style = @ui.css("w=Full gap=S2_5").then(@ui.style(pb=room(sheet_panel_foot)))

///|
/// A sheet of the panels `pages()` in `parent` while `open()`: the last of them the one that shows, those before it
/// the ones it is a step further in from, each kept as it was left (what it holds made once, laid out and drawn off to
/// the sheet's side while it is not the one that shows); one put on slides in from the sheet's end over the one before
/// as that one slides off to its start, one taken off slides away to the end as the one before comes back, the sheet
/// going from as tall as it stood to as tall as the one that shows makes it on a Move as long (a panel's steps',
/// steps_shown's, as nodes); each past the first headed by a back key, `page_back`. `cancel` as it is closed by a
/// press over it or its top dragged down, and by Escape and the back where `page_back` says it went back no page.
/// `stood`: how tall it stood as its last page was put on or taken off (asked of `stands_by`'s then). `shown`, `gone`: as
/// dialog_layer_node's. `covered_by`: how tall the sheet over it is, while one is (it steps back under it, pushed up out
/// of its way and dimmed, as the host's sheet does: present_sheet's recede). `in_place`: presented in the place of a
/// sheet that stood so tall, gone at that moment (what was chosen in that one opened this): there at once that tall, its
/// scrim whole as that one's was, on a Move to its own height from there, not from below (@kit.sheet's `in_place`).
/// `step_back`: a step further in from a panel (the presenters' `under`): what its back key before its title, the system's
/// back and Escape do in `cancel`'s place. `stands_by`: given what says how tall it stands over the window's foot (where
/// it was last placed), asked as it closes: where what comes in its place starts. `rises`: told how tall it is laid out
/// as it begins to rise (a sheet under it pushed up out of its way so far: covered_by's for that one). `taken`: whether, closed, another
/// sheet is presented in its place: it is drawn no more then, that one there, its scrim that one's. `dims`: whether its
/// scrim dims what is under it, as it is now (presenters' scrim_owner: one scrim however many sheets are over one
/// another, whichever draws each).
fn sheet_node(
  parent : @view.View,
  open : () -> Bool,
  pages : () -> Array[SheetPage],
  cancel : () -> Unit,
  shown? : () -> Unit = fn() {  },
  gone? : () -> Unit = fn() {  },
  covered_by? : () -> Double? = fn() { None },
  rises? : (Double) -> Unit = fn(_) {  },
  in_place? : Double,
  step_back? : () -> Unit,
  page_back? : () -> Bool = fn() { false },
  stood? : () -> Double = fn() { 0.0 },
  stands_by? : (() -> Double) -> Unit = fn(_) {  },
  taken? : () -> Bool = fn() { false },
  chosen? : () -> Bool = fn() { false },
  dims? : () -> Bool = fn() { true },
  a11y_description? : (Int) -> String = fn(_) { "" },
) -> Unit {
  // (no glass of its own (floating_sheet_nodes): what it holds told whether it stands risen, as it rises and as it
  // closes, each part of it moving in and out by that itself: floating_sheet_lent; gone as they are)
  let bare = @signals.untracked(fn() { pages()[0].x.nodes.bare })
  parent.show(
    open,
    fn(layer) {
      shown()
      layer.owns(gone) |> ignore
      let floating : FloatingSheet = { risen: @signals.signal(false), ways: [] }
      if bare {
        layer.lends(floating_sheet_lent, floating) |> ignore
      }
      // (the field it opens to be typed in, where what it holds says one: panel_opens_in_node; a search at hand,
      // panel_search_at_hand_node's, not on a sheet)
      let field : Ref[PanelField?] = Ref(None)
      layer.lends(panel_field_lent, field) |> ignore
      // (what its fields offer made in it: offers_layer_lent)
      offers_layer_lend(layer)
      // (how far its scrim is in; how far below its place it is, in its own heights; how far a finger has its top down)
      // (in another's place: its scrim whole from the first, where that one stood, not below; in a bare sheet's, or
      // bare in another's (none tall: presenters' present), no scrim was there to take on, so its own fades in)
      let dim = @motion.NodeWay::new(
        match in_place {
          Some(stood) if stood > 0.0 => 1.0
          _ => 0.0
        },
      )
      // (in another's place, the page's foot hidden from the first, as it was under that one, till it closes: what the
      // page's foot is hidden by is the more of this and its scrim, sheet_foot_covers)
      let foot_held = @motion.NodeWay::new(if in_place is Some(_) { 1.0 } else { 0.0 })
      let below = SheetRise::new()
      // (bare: where it is laid out from the first, nothing of it rising)
      below.risen = bare
      // (its box, once it is made: how tall it is as a way is said)
      let sheet_box : Ref[@view.View?] = Ref(None)
      // (as tall as it stood when what it shows was last put in another's place, and when: in another sheet's place
      // (`in_place`), on a Move as long as that is far; a page put on or taken off, with its slide, as long as the
      // sheet is wide; what an old body holds come to be another height, from as tall as it was seen then and as fast
      // as it went, as far; how fast it went then, its points a millisecond)
      let placed : @signals.Signal[(Double, Double, Double, Double)?] = @signals.signal(
        match in_place {
          Some(stood) => {
            below.risen = true
            Some((stood, layer.cause_at(), 0.0, 0.0))
          }
          None => None
        },
        same=fn(a, b) { a == b },
      )
      // (how far its foot reaches on under the window's: by its corner; in the place of what stood taller than it,
      // drawn so tall at first, its foot that much under the window's as it is laid out: as far as the tallest it
      // stood in the place of)
      let reach = @signals.signal(sheet_under + in_place.unwrap_or(0.0))
      // (the page that shows, and whether what it holds fills a share of the window)
      let top = fn() {
        let all = pages()
        all[all.length() - 1]
      }
      let capped_of = fn(x : PanelOf) { x.tall > 0.0 && !x.form }
      let hugs_of = fn(pg : SheetPage) { pg.x.nodes.hugs }
      let held : @signals.Signal[Double?] = @signals.signal(None)
      // (how long its way from as tall as it stood takes, `own` tall: as long as that is far, `least` at least (a page's
      // slide's, what was left of a way it carries on))
      // (how tall it was laid out as that way was said, its cause's: how long it is and how it turns are said by that
      // once, whatever what it holds comes to as it goes (a page put on, then what it holds growing as it slides in, went
      // another length each frame, a step where the Move's length passed the slide's); only where it ends follows how
      // tall it comes to, as SheetRise's plan; NaN: as tall as it is)
      let placed_plan : Ref[Double] = Ref(0.0 / 0.0)
      let plan_of = fn(own : Double) { if placed_plan.val.is_nan() { own } else { placed_plan.val } }
      let placed_ms = fn(_w : Double, own : Double, stood : Double, least : Double) {
        dmax(least, @ui.move_ms((plan_of(own) - stood).abs()))
      }
      // (that way, set out at `v` (how fast how far it is drawn off its place goes): a Move on from that speed where it
      // goes toward its end, as long as placed_ms; turned away from it (a page put on as the sheet rose, to a page
      // less tall), slowing at one rate first and back from there, as any way turned back does (come_way_by), as long
      // as that takes: how far it is drawn off its place `t` ms on, and how fast that goes)
      let placed_turned = fn(own : Double, stood : Double, v : Double) { v * (stood - plan_of(own)) < 0.0 }
      let placed_path = fn(own : Double, stood : Double, v : Double, t : Double, least : Double) {
        if placed_turned(own, stood, v) {
          // (its way said from as tall as it was planned; how far it is off its end goes as what it comes to does)
          let p = plan_of(own) - stood
          let (x, xv) = @ui.come_way_by(p, v, 0.0, 0.0, t)
          let k = if p != 0.0 { (own - stood) / p } else { 1.0 }
          (x * k, xv * k)
        } else {
          @ui.move_path(own - stood, v, t, placed_ms(0.0, own, stood, least))
        }
      }
      let placed_end = fn(own : Double, stood : Double, v : Double, least : Double) {
        if placed_turned(own, stood, v) {
          @ui.come_way_ms(plan_of(own) - stood, v, 0.0)
        } else {
          placed_ms(0.0, own, stood, least)
        }
      }
      let back = @motion.NodeWay::new(0.0)
      // (one that grows (`grows`): how tall it is where it was dragged or tapped to another height, or a finger has it;
      // as tall as what it holds till then)
      let sized = @signals.signal(false)
      let tall = @motion.NodeWay::new(0.0)
      let tall_held : @signals.Signal[Double?] = @signals.signal(None)
      // (closed with another in its place: drawn no more)
      let vanished = fn() { layer.leaving() && taken() }
      let live = fn() { !layer.leaving() }
      @ui.holds_ime_leaving(layer, active=fn() { !vanished() })
      let had_ime : Ref[Bool] = Ref(false)
      let live_win_h : Ref[Double] = Ref(0.0)
      let ime_under = fn() {
        let kb = layer.keyboard_inset()
        let in_ime = live() && (@ui.focused_editor_in_node(layer) || (had_ime.val && kb > 0.0))
        if live() {
          had_ime.val = in_ime
        }
        if in_ime { 0.0 } else { kb }
      }
      let win_h = fn() { layer.window_h() + ime_under() }
      // (keyboard-invariant full window height for resting floating-vs-docked share, so IME open/close never flips it;
      // while the sheet itself holds an active IME, its max_height is compressed above the keyboard, so freeze floating
      // vs docked transitions until the keyboard closes)
      let full_win_h = fn() { layer.window_h() + layer.keyboard_inset() }
      let in_sheet_ime = fn() {
        @signals.untracked(fn() {
          layer.keyboard_inset() > 0.0 && (@ui.focused_editor_in_node(layer) || had_ime.val)
        })
      }
      let body_win_h = fn() {
        let wh = win_h()
        if live() {
          live_win_h.val = wh
          wh
        } else if live_win_h.val > 0.0 {
          live_win_h.val
        } else {
          wh
        }
      }
      // (how fast a finger had it going down as it let it go, closing it: what it sinks away at from there; none, from
      // rest)
      let let_go_speed : Ref[Double?] = Ref(None)
      // (as wide and as tall as it was last drawn, its foot's room past the window's taken off: what its ways' ends are
      // worked out by for @kit.sheet_rest, as moved_by works them out; and as tall as it was seen then, on its way from
      // as tall as it stood: where its height sets out from as it comes to another of its own)
      let drawn : Ref[(Double, Double, Double)] = Ref((0.0, 0.0, 0.0))
      // (while a finger drags the sheet down or it springs back, dim the scrim with its drag progress; once leaving,
      // `dim` fades out from the release alpha)
      let drag_dim_factor_on = fn(v : @view.View) -> Double {
        if layer.leaving() {
          1.0
        } else if @signals.untracked(fn() { top().x.grows }) {
          match tall_held.get() {
            Some(h) => {
              let lo = sheet_grows_to[0] * win_h()
              if lo > 0.0 { dclamp(h / lo, 0.0, 1.0) } else { 1.0 }
            }
            None => 1.0
          }
        } else {
          let down = match held.get() {
            Some(y) => y
            None => back.shown(v)
          }
          let own = dmax(drawn.val.1, sheet_drag_close)
          dclamp(1.0 - down / own, 0.0, 1.0)
        }
      }
      let live_dim = fn() -> Double { dim.shown(layer) * drag_dim_factor_on(layer) }
      let cover_id = sheet_foot_next.val + 1
      sheet_foot_next.val = cover_id
      sheet_foot_covers[cover_id] = fn(v : @view.View) -> Double {
        if vanished() {
          0.0
        } else {
          dmax(dim.shown(v), foot_held.shown(v)) * drag_dim_factor_on(v)
        }
      }
      sheet_foot_ver.val.set(sheet_foot_ver.val.untracked() + 1)
      layer.owns(fn() {
        sheet_foot_covers.remove(cover_id)
        sheet_foot_ver.val.set(sheet_foot_ver.val.untracked() + 1)
      })
      |> ignore
      // (its foot drawn back by how far it is drawn off its place on its way from as tall as it stood (as tall as it was
      // last drawn): staying at the window's foot as its top goes, as the host's sheet's foot does)
      // (how far its foot was drawn back as it closed on its way from as tall as it stood: carried's; none else)
      let foot_carried : @signals.Signal[(Double, Double, Double, Double)?] = @signals.signal(None)
      // (its own height as it is laid out at the logic's moment, its foot's room past the window taken off: what a
      // cause reads, never what the frame drawn last had (drawn.val), which is the rate's: a way set off from it went one
      // way at 60 a second and another at 120 (history_test's closes); none where it is not laid out yet)
      // (how fast its height went as it was last asked how tall it stands (stands_by's): what a page put on or taken
      // off then sets out at from there, as a way set off again does, not from rest)
      let stood_v : Ref[Double] = Ref(0.0)
      // (and how fast that height goes then, what it holds growing or shrinking: grows_now's)
      let own_growing = fn() -> (Double, Double) {
        match sheet_box.val {
          Some(b) if b.alive() => {
            let (h, hv) = b.grows_now()
            (dmax(h - reach.untracked(), 0.0), hv)
          }
          _ => (0.0, 0.0)
        }
      }
      // (its own height laid out as the presenters last asked how tall it stands (stands_by), before what it shows is
      // changed: what a page put on then takes its rise up from)
      let stood_own : Ref[Double] = Ref(0.0)
      let own_now = fn() { own_growing().0 }
      // (how far up it is drawn back at `t`, and when that way ends)
      // (a rise taken up into a way from as tall as it was seen, as it was then and as tall as it was: what of that way
      // is its rise, which its foot rose with, not drawn back)
      let folded : Ref[(SheetRise, Double)?] = Ref(None)
      // (`own`: its own height, as the frame drawing it lays it out, or at a cause, own_now)
      let foot_back = fn(t : Double, own : Double) {
        let active = match placed.get() {
          Some(p) => Some(p)
          // (closed on that way: continue easing the carried height path smoothly as the sheet sinks away,
          // so a floating sheet's height never stops dead mid-resize)
          None => foot_carried.get()
        }
        match active {
          Some((stood, at, least, v)) => {
            let rise = match folded.val {
              Some((r, d)) => r.shown(d, t)
              None => 0.0
            }
            placed_path(own, stood, v, t - at, least).0 - rise
          }
          None => 0.0
        }
      }
      let foot_back_end = fn() {
        let (_, own, _) = drawn.val
        let active = match placed.get() {
          Some(p) => Some(p)
          None => foot_carried.get()
        }
        match active {
          Some((stood, at, least, v)) => at + placed_end(own, stood, v, least)
          None => -1.0
        }
      }
      // (the page that shows alone: one that does not, sliding off as another comes in its place from as tall as it
      // stood, keeps its foot where it stood, as it is laid out, not drawn back by the way the sheet's height goes for
      // the page coming)
      // (`own`: a page of nodes as tall as what it holds: on its slide in, from as tall as the page before stood to as
      // tall as it is, none drawn back, its foot under what it holds as it is laid out, the sheet's top going between
      // the two; only what it holds come to another height keeps its foot at the window's. One a share of the window
      // tall, and an old body, has its foot at the window's all the way)
      let step_placed : Ref[Bool] = Ref(false)
      let back_of = fn(shows : () -> Bool, own : Bool, t : Double) {
        if shows() && !(own && step_placed.val) {
          foot_back(t, drawn.val.1)
        } else {
          0.0
        }
      }
      let foot_stays = fn(f : @view.View, shows : () -> Bool, own : Bool) {
        f.moved_by(fn(_, _, t) { (0.0, -back_of(shows, own, t)) }, fn(_, _) { foot_back_end() }) |> ignore
      }
      // (what a page holds over its foot, in `page` (`grows`: filling the room the page leaves it): cut off where its
      // foot drawn back stands over it, so none of it shows under the foot on that way (the host's sheet holds what it
      // holds in its height as it goes): a box drawn up as far as the foot is, cutting, what it holds drawn back down
      // as far)
      let body_box = fn(page : @view.View, grows : Bool, nodes : Bool, shows : () -> Bool, make : (@view.View) -> Unit) {
        page.box(fn(o) {
          // (one made of nodes that does not show, laid aside from the sheet's top as tall as it is, gives way in
          // nothing: the page's `from_top`)
          o
          .grow(Is(if grows { 1.0 } else { 0.0 }))
          .shrink(By(fn() { if !nodes || shows() { 1.0 } else { 0.0 } }))
          .min_height(Is(Some(0.0)))
          .clips(Is(true))
          |> ignore
          o.moved_by(fn(_, _, t) { (0.0, -dmax(0.0, back_of(shows, nodes, t))) }, fn(_, _) { foot_back_end() }) |> ignore
          o.box(fn(b) {
            b.moved_by(fn(_, _, t) { (0.0, dmax(0.0, back_of(shows, nodes, t))) }, fn(_, _) { foot_back_end() }) |> ignore
            make(b)
          })
          |> ignore
        })
        |> ignore
      }
      // (what an old body that shows holds built again, at that cause: whatever height it comes to, the sheet goes there
      // from as tall as it is seen at that moment and as fast as it goes then, as the host's sheet's height goes; drawn
      // once at least, else it rises as it is)
      // (its rise over at once, what was left of it taken up by a way from as tall as it is seen)
      // (`own`: how tall it was as it rose, the moment that way is taken up: its height laid out then, as the presenters
      // asked how tall it stood (stood_own) where what shows is changed already)
      let settle = fn(own : Double) {
        // (its rise as it was, for its foot: what of the way it is taken up into is its rise)
        folded.val = Some(({ risen: below.risen, way: below.way, said: @signals.signal(0) }, own))
        below.way = None
        below.risen = true
        below.said.set(below.said.untracked() + 1)
      }
      // (how tall it is seen at moment `at`, on its way from as tall as it stood and rising from below, and how fast its
      // top goes then; its rise over from then, what is left of it on that way: drawn once at least, else none)
      let seen_from = fn(at : Double, settles : Bool) -> (Double, Double, Double)? {
        // (drawn once at least: as tall as it is laid out at that moment, not as it was last drawn)
        let (_, drawn_own, _) = drawn.val
        let (own, own_v) = own_growing()
        guard drawn_own > 0.0 && own > 0.0 else { return None }
        let (dx, dv, left) = match placed.untracked() {
          Some((stood, at0, least, v)) => {
            let ms = placed_end(own, stood, v, least)
            let (dx, dv) = placed_path(own, stood, v, at - at0, least)
            (dx, dv, dmax(0.0, at0 + ms - at))
          }
          None => (0.0, 0.0, 0.0)
        }
        let (u, uv) = below.top_at(own, own_v, at)
        let rising = own - u
        if settles && rising != 0.0 && @signals.untracked(live) {
          settle(own)
        }
        // (as fast as both had it going: what is left of its rise taken up with its speed, not from rest)
        Some((own - dx - rising, dv - uv, left))
      }
      // (how far it was drawn off its place then, and how fast that went: what its sink sets out from with it)
      let carried = fn() -> (Double, Double) {
        foot_carried.set(None)
        let (_, drawn_own, _) = drawn.val
        let own = own_now()
        guard drawn_own > 0.0 && own > 0.0 && placed.untracked() is Some((stood, at0, least, v)) else {
          return (0.0, 0.0)
        }
        let at = layer.cause_at()
        let (dx, dv) = placed_path(own, stood, v, at - at0, least)
        guard dx != 0.0 || dv != 0.0 else { return (0.0, 0.0) }
        foot_carried.set(Some((stood, at0, least, v)))
        placed.set(None)
        (dx, dv)
      }
      // (initial resting float_t before `rise` measures actual height: declared `tall` when given, `0.0` for auto-height
      // `grows` or `dock_first` sheets expected to open tall, and `1.0` floating for plain auto-height sheets so short
      // sheets and build-time `dialog_rows_node` callers stay floating without re-measuring)
      let sheet_declared_float_t = fn(pg : SheetPage) -> Double {
        if pg.x.tall > 0.0 {
          sheet_rest_float_t(pg.x.tall)
        } else if pg.x.grows || pg.x.dock_first {
          0.0
        } else {
          1.0
        }
      }
      // (whether a page's resting floating-vs-docked state depends on measured layout height rather than its declared
      // `tall` alone: auto-height/form pages, or `hugs` pages whose cap can reach `sheet_dock_share`)
      let sheet_measures_float = fn(pg : SheetPage) -> Bool {
        !capped_of(pg.x) || (hugs_of(pg) && pg.x.tall >= sheet_dock_share)
      }
      let page_floats : Map[Int, Double] = Map([])
      let page_resolved : Map[Int, Bool] = Map([])
      let drag_band : Ref[(Double, Double)] = Ref((sheet_morph_lo, sheet_morph_hi))
      let sheet_drag_float_t = fn(h : Double, wh : Double) -> Double {
        let share = if wh > 0.0 { h / wh } else { 0.0 }
        let (lo, hi) = drag_band.val
        if hi > lo {
          dclamp((hi - share) / (hi - lo), 0.0, 1.0)
        } else if share >= hi {
          0.0
        } else {
          1.0
        }
      }
      let float_way = @motion.NodeWay::new(
        match in_place {
          Some(stood) => {
            let wh = @signals.untracked(full_win_h)
            if wh > 0.0 {
              sheet_rest_float_t(stood / wh)
            } else {
              @signals.untracked(fn() { sheet_declared_float_t(top()) })
            }
          }
          None => @signals.untracked(fn() { sheet_declared_float_t(top()) })
        },
      )
      let rest_own_now = fn() -> (Double, Double) {
        match sheet_box.val {
          Some(b) if b.alive() => {
            let (h, end) = b.rest_height_now()
            (dmax(h - reach.untracked(), 0.0), end)
          }
          _ => (0.0, -1.0)
        }
      }
      let sync_float_from_layout = fn(animate_ms : Double, measured_own : Double?) -> Unit {
        guard @signals.untracked(live) && @signals.untracked(open) else { return }
        guard @signals.untracked(fn() { tall_held.get() is None && !sized.get() }) else { return }
        guard !in_sheet_ime() else { return }
        let pg = @signals.untracked(top)
        let target = if !sheet_measures_float(pg) {
          sheet_rest_float_t(pg.x.tall)
        } else {
          let wh = @signals.untracked(full_win_h)
          let own = match measured_own {
            Some(h) => h
            None => rest_own_now().0
          }
          if wh > 0.0 && own > 0.0 {
            let docked = page_resolved.contains(pg.n) && page_floats.get(pg.n).unwrap_or(1.0) <= 0.001
            sheet_rest_float_t(own / wh, docked~)
          } else {
            page_floats.get(pg.n).unwrap_or(sheet_declared_float_t(pg))
          }
        }
        page_resolved[pg.n] = true
        page_floats[pg.n] = target
        let cur = float_way.value_at(layer.cause_at())
        if animate_ms > 0.0 && (cur - target).abs() > 0.001 {
          float_way.go_ms(layer, target, animate_ms)
        } else if (cur - target).abs() > 0.001 || float_way.target() != target {
          float_way.put(target)
        }
      }
      let schedule_float_sync = fn(min_dur : Double) -> Unit {
        @signals.after_flush(fn() {
          guard @signals.untracked(live) && @signals.untracked(open) else { return }
          let (rest_own, come_end) = rest_own_now()
          let at_now = layer.cause_at()
          let come_dur = if come_end > at_now { come_end - at_now } else { 0.0 }
          let placed_dur = match placed.untracked() {
            Some((st, _, lt, vel)) => placed_end(own_now(), st, vel, lt)
            None => 0.0
          }
          sync_float_from_layout(dmax(min_dur, dmax(come_dur, placed_dur)), Some(rest_own))
        })
      }
      let reshaped = fn() {
        // (closed: it sinks away as tall as it was; what it holds let go of meanwhile is no height to go to)
        guard @signals.untracked(live) && @signals.untracked(open) else { return }
        let at = layer.cause_at()
        guard seen_from(at, true) is Some((stood, v, left)) else { return }
        placed_plan.val = own_now()
        step_placed.val = false
        placed.set(Some((stood, at, left, v)))
        reach.set(dmax(reach.untracked(), sheet_under + stood))
        if sheet_measures_float(@signals.untracked(top)) {
          schedule_float_sync(0.0)
        }
      }
      // (what it holds made first, what it reads then waited for before it rises: OpenGate; one in another's place,
      // seen there from the first, waits for nothing)
      let gate = OpenGate::new()
      layer.reacts(fn() { layer.leaving() }, fn(going) {
        if going {
          gate.stop()
          // (its scrim's way out, what the page's foot comes back by (sheet_foot_covers); bare, it draws no scrim, but the
          // page's foot still comes back as what it holds goes: floating_sheet_leave_ms)
          let leave_ms = if bare { floating_sheet_leave_ms } else { @motion.sheet_scrim_ms }
          dim.go_ms(layer, 0.0, leave_ms, ease=Out)
          foot_held.go_ms(layer, 0.0, leave_ms, ease=Out)
          floating.risen.set(false)
          // (closed on its way from as tall as it stood: it sinks away from where it is seen then, as fast as it went;
          // bare, nothing of it sinks: what it holds goes back by itself)
          let carried_off = carried()
          let inset = if had_ime.val { @signals.untracked(fn() { layer.keyboard_inset() }) } else { 0.0 }
          let off = (carried_off.0 - inset, carried_off.1)
          if !bare {
            below.go(sheet_box, layer, 1.0, reach.untracked(), speed?=let_go_speed.val, off~)
          }
          let_go_speed.val = None
        } else {
          let rise = fn() {
            // (resolve auto-height / hugs floating vs full-width docked layout before rising into view)
            if in_place is None && sheet_box.val is Some(_) && sheet_measures_float(@signals.untracked(top)) {
              sync_float_from_layout(0.0, None)
            }
            // (how tall it rises, for a sheet under it to step back out of its way: covered_by's there)
            rises(own_now())
            // (its scrim's way in, what the page's foot fades out by (sheet_foot_covers), bare too though it draws no
            // scrim; bare, nothing of it rising: what it holds comes in by itself, floating.risen)
            dim.go_ms(layer, 1.0, @motion.sheet_scrim_ms, ease=Out)
            if !bare {
              below.go(sheet_box, layer, 0.0, reach.untracked(), late=false)
            }
            floating.risen.set(true)
          }
          if in_place is Some(_) {
            rise()
            schedule_float_sync(@ui.move_ms(layer.window_w()))
          } else {
            gate.go(layer, rise)
          }
        }
      })
      layer.reacts(at_start=false, fn() { (full_win_h(), layer.keyboard_inset() > 0.0) }, fn(_) {
        if !in_sheet_ime() && sheet_measures_float(@signals.untracked(top)) {
          schedule_float_sync(@ui.move_ms(layer.window_w()))
        }
      })
      |> ignore
      // (a sheet over it: it steps back, as far up as that one's height makes it (push_of), its veil over it as far as
      // it has gone, on a Move as far as it goes; that one gone, back down from there, as the host's (present_sheet))
      let recede = @motion.NodeWay::new(0.0)
      let pushed = @signals.signal(0.0)
      layer.reacts(covered_by, fn(h) {
        match h {
          Some(h) => pushed.set(push_of(h))
          None => ()
        }
        let way = dmax(pushed.untracked(), 1.0)
        recede.go(layer, if h is Some(_) { 1.0 } else { 0.0 }, @motion.moved(points=way))
      })
      |> ignore
      // (its title and what it says as they are now, `live`'s where it says them, as the host's sheet heads a panel:
      // sheet_body's)
      let now_of = fn(x : PanelOf) {
        match x.live {
          Some(f) => f()
          None => (x.title, "", x.description)
        }
      }
      // (back: a page back where it is past its first; a step further in from another presenter's panel, back to that
      // one; else as it is cancelled)
      let go_back = fn() {
        if !page_back() {
          match step_back {
            Some(f) => f()
            None => cancel()
          }
        }
      }
      // (each page's slide: where it is off to the sheet's side, in the sheet's widths (0 in place, -1 off to its
      // start, 1 off to its end), from where, to where, from when, how long and initial velocity (sheet-widths/ms),
      // said as a page is put on or taken off)
      let ways : Map[Int, @signals.Signal[(Double, Double, Double, Double, Double)]] = Map([])
      let way_state_at = fn(w : (Double, Double, Double, Double, Double), t : Double) -> (Double, Double) {
        if w.3 <= 0.0 {
          (w.1, 0.0)
        } else if w.4 * (w.1 - w.0) < 0.0 {
          // (turned back mid-slide: slow at one rate first and return, as placed_path does, avoiding a sharp brake)
          let sw = dmax(@signals.untracked(fn() { layer.window_w() }), 1.0)
          let (px, pv) = @ui.come_way_by(w.0 * sw, w.4 * sw, w.1 * sw, w.1 * sw, t - w.2)
          (px / sw, pv / sw)
        } else {
          let (dx, dv) = @ui.move_path(w.0 - w.1, w.4, t - w.2, w.3)
          (w.1 + dx, dv)
        }
      }
      let way_at = fn(w : (Double, Double, Double, Double, Double), t : Double) {
        way_state_at(w, t).0
      }
      // (each page off to a side once its slide there is over: laid out nowhere then, drawn and read out not at all,
      // kept as it was left; told at that moment, and taken back at the cause of its way back)
      let aways : Map[Int, @signals.Signal[Bool]] = Map([])
      // (each page's node, and how tall a page a share of the window tall (`capped`) stood as it last stopped showing:
      // as tall as it slides off and waits, whatever the page that shows from then is)
      let page_views : Map[Int, @view.View] = Map([])
      let page_stood : Map[Int, @signals.Signal[Double?]] = Map([])
      let dues : Map[Int, () -> Unit] = Map([])
      let away_after = fn(n : Int, w : (Double, Double, Double, Double, Double)) {
        match dues.get(n) {
          Some(d) => d()
          None => ()
        }
        dues.remove(n)
        guard aways.get(n) is Some(a) else { return }
        a.set(false)
        if w.1 != 0.0 {
          dues[n] = layer.at_moment(w.2 + w.3, fn() { a.set(true) })
        }
      }
      let made_with : Ref[Bool] = Ref(true)
      let shown_was : Ref[Array[Int]] = Ref(@signals.untracked(fn() { pages().map(fn(pg) { pg.n }) }))
      layer.reacts(at_start=false, fn() { pages().map(fn(pg) { pg.n }) }, fn(ids) {
        let was = shown_was.val
        shown_was.val = ids
        guard ids.length() > 0 && was.length() > 0 && ids[ids.length() - 1] != was[was.length() - 1] else { return }
        let at = layer.cause_at()
        let dur = @ui.move_ms(layer.window_w())
        // (as tall as it stood as its page was put on or taken off (`stood`, said where that was done, before
        // anything of it is laid out anew): where the page that shows from now sets out from)
        let stood = stood()
        // (as tall as it was seen then, rising or not: its rise over, that way taking it up)
        if @signals.untracked(live) {
          settle(stood_own.val)
        }
        let stood_at_v = stood_v.val
        stood_v.val = 0.0
        // (the page that showed, as tall as it was placed till now: what a share of the window keeps as it slides off,
        // a finger's drag of the sheet's height in it)
        let showed = was[was.length() - 1]
        match (page_views.get(showed), page_stood.get(showed)) {
          (Some(pv), Some(h)) => {
            let ph = pv.placed_window_now().3
            if ph > 0.0 {
              h.set(Some(ph))
            }
          }
          _ => ()
        }
        reach.set(dmax(reach.untracked(), sheet_under + stood))
        if sized.untracked() || tall_held.untracked() is Some(_) {
          let wh = @signals.untracked(win_h)
          let cur_h = match tall_held.untracked() {
            Some(h) => h
            None => tall.value_at(at)
          }
          float_way.put(sheet_drag_float_t(cur_h, wh))
        }
        page_floats[showed] = float_way.value_at(at)
        drag_band.val = (sheet_morph_lo, sheet_morph_hi)
        sized.set(false)
        tall_held.set(None)
        let go = fn(n : Int, to : Double) {
          match ways.get(n) {
            Some(w) => {
              let (pos, vel) = way_state_at(w.untracked(), at)
              let v0 = dclamp(vel, -0.02, 0.02)
              let sw = dmax(layer.window_w(), 1.0)
              let way_dur = if v0 * (to - pos) < 0.0 {
                @ui.come_way_ms(pos * sw, v0 * sw, to * sw)
              } else {
                dur
              }
              w.set((pos, to, at, way_dur, v0))
              away_after(n, w.untracked())
            }
            None => ()
          }
        }
        // (those no longer its pages off to its end, the one that shows in place, those before it off to its start; one
        // gone that did not show (more than one page taken off at once: panel_back's `to`) off there at once, never
        // across the sheet over what comes)
        for n in was {
          if !ids.contains(n) {
            if n == showed {
              go(n, 1.0)
            } else {
              match ways.get(n) {
                Some(w) => w.set((1.0, 1.0, at, 0.0, 0.0))
                None => ()
              }
            }
          }
        }
        for i, n in ids {
          go(n, if i + 1 == ids.length() { 0.0 } else { -1.0 })
        }
        // (as long as the slide at least, longer where it has further to go: no way of a height cut short; planned by
        // the page that shows from now laid out, back in place before its height is asked)
        placed_plan.val = own_now()
        step_placed.val = true
        placed.set(Some((stood, at, dur, stood_at_v)))
        // (stack.each creates a newly pushed page after this reaction finishes, so measure after the flush)
        schedule_float_sync(dur)
      })
      // (where it stands as what is drawn is drawn, as tall as it was laid out when last drawn, for what is lifted over
      // the scrim to keep clear of: tree_sheet_place, asked as the scrim is drawn, before the sheet; not where another
      // is in its place)
      let place = fn() -> (Double, Double)? {
        let (_, own, _) = drawn.val
        guard own > 0.0 && !@signals.untracked(vanished) else { return None }
        if !@signals.untracked(live) {
          if !had_ime.val && @signals.untracked(fn() { layer.keyboard_inset() }) > 0.0 {
            return None
          }
          if @signals.untracked(chosen) && !had_ime.val && @signals.untracked(@ui.field_has_focus) {
            return None
          }
        }
        let t = layer.drawn_at()
        let off = match placed.untracked() {
          Some((stood, at, least, v)) => placed_path(own, stood, v, t - at, least).0
          None => 0.0
        }
        Some((@signals.untracked(win_h) - own + below.shown(own, t) + off, own))
      }
      tree_sheet_place.val = Some(place)
      layer.owns(fn() {
        if tree_sheet_place.val is Some(f) && physical_equal(f, place) {
          tree_sheet_place.val = None
        }
      })
      |> ignore
      panel_hover_lend(layer)
      layer
      .over(Is(true))
      // (its ground its scrim: what is lifted over the scrim (a row held for its menu: lift_node) drawn over it, under
      // the sheet)
      .scrim_under()
      .margin(By(fn() { (0.0, 0.0, 0.0, -ime_under()) }))
      |> ignore
      // (bare: none, the page under what it holds as it is)
      if !bare {
        layer.ground(By(fn() { @ui.alpha(sheet_scrim, if vanished() || !dims() { 0.0 } else { live_dim() }) })) |> ignore
      }
      // (the room over it: what a press closes it on)
      layer.box(fn(s) { s.grow(Is(1.0)) |> ignore }) |> ignore
      gate.collect(fn() {
      layer.box(fn(sheet) {
        sheet_box.val = Some(sheet)
        // (how tall it stands, asked as it closes: where it was last placed)
        // (as tall as it is seen at that moment, on its way and rising, where it was drawn: its rise over from then)
        // (bare: no glass for what comes in its place to rise from, so none comes in its place: it rises as ever)
        stands_by(fn() {
          guard !bare else { return 0.0 }
          match seen_from(layer.cause_at(), false) {
            Some((h, v, _)) => {
              stood_v.val = v
              stood_own.val = own_now()
              h
            }
            None => {
              stood_v.val = 0.0
              dmax(0.0, @signals.untracked(win_h) - sheet.placed_window_now().1)
            }
          }
        })
        sheet
        // (its foot past the window's by its corner, as the host's: its round corners only at its top; between the
        // system's bars down the window's sides, as what goes over the window keeps clear of them: View::clear)
        .margin(By(fn() {
          let (_, right, _, left) = layer.clear()
          (left, 0.0, right, -reach.get())
        }))
        .max_height(By(fn() {
          // (one that grows: up to the window's top as a finger draws it past its most, giving way; at rest, capped at
          // `sheet_most` and for `capped_of && hugs_of` at `pg.x.tall * wh`; once dragged or toggled, allowed up to `most`)
          let pg = top()
          let under = reach.get()
          let wh = body_win_h()
          let dragging = tall_held.get() is Some(_) || sized.get()
          let most = wh * (if pg.x.grows && dragging { 1.0 } else { sheet_most }) + under
          Some(if !dragging && capped_of(pg.x) && hugs_of(pg) { dmin(most, pg.x.tall * wh + under) } else { most })
        }))
        .height(By(fn() {
          let pg = top()
          let under = reach.get()
          match tall_held.get() {
            Some(h) => Some(h + under)
            None =>
              if sized.get() {
                Some(tall.shown(sheet) + under)
              } else if capped_of(pg.x) && !hugs_of(pg) {
                // (its share of the window, as the host's sheet is: present_sheet's)
                Some(pg.x.tall * win_h() + under)
              } else {
                None
              }
          }
        }))
        // (another in its place: none of it drawn from then, where it is, till its layer is let go; none of it drawn
        // either while it waits under the window for what it reads (OpenGate's holding): nothing of it till it rises)
        .alpha(By(fn() { if vanished() || gate.holding() { 0.0 } else { 1.0 } }))
        // (another in its place: laid out, drawn and read out nowhere from then, nothing of it found where that one is)
        .laid_nowhere(By(vanished))
        // (below its place by its own height as it comes and goes, over the time that height takes, as tall as it is
        // laid out in the frame drawing it; down where a finger has its top, or going back)
        // (what is leaving with it, its layer, kept till it has sunk away, however tall: as the host's is, gone once it
        // has sunk and its scrim faded)
        // (in another's place: as tall as that one stood at its cause's moment, taller or shorter than it is by how
        // far its foot is under or over its place, on a Move from there as long as that is far)
        // (a page put on or taken off: the same from as tall as it stood then, with the page's slide, as long)
        .moved_by(
          fn(w, h, t) {
            let own = h - reach.get()
            let off = match placed.get() {
              Some((stood, at, least, v)) => placed_path(own, stood, v, t - at, least).0
              None => 0.0
            }
            drawn.val = (w, own, own - off)
            // (bare: where it is laid out from the first, what it holds coming in and going out by itself)
            if bare {
              (0.0, 0.0)
            } else {
              (0.0, below.shown(own, t) + off)
            }
          },
          fn(_, h) {
            let own = h - reach.get()
            match placed.get() {
              Some((stood, at, least, v)) => dmax(below.ends(h=own), at + placed_end(own, stood, v, least))
              None => below.ends(h=own)
            }
          },
          holds_leaving=true,
        )
        .offset(By(fn() {
          let raised = recede.shown(layer) * pushed.get()
          match held.get() {
            Some(y) => (0.0, y - raised)
            None => (0.0, back.shown(layer) - raised)
          }
        }))
        |> ignore
        // (a press on it its own: not over it; bare, none of it its own but what it holds, a press beside that its scrim's)
        if !bare {
          ground_node(sheet) |> ignore
        }
        // (when its motions end, as presented_rest asks: its rise or sink as long as its own height makes it, from where
        // it stood in another's place (moved_by's own end, at the height it is laid out as of the logic's moment, not
        // as the frame last drawn had it: View::moved_end), its scrim, a height it goes to, its way back from under a
        // finger, what it holds making its way in or out: each said with its cause's moment and its length)
        presented_sheet_rest(layer, fn(laid) {
          let mut e = sheet.moved_end(laid~)
          // (its pages' slides)
          for _, way in ways {
            let v = way.untracked()
            e = dmax(e, v.2 + v.3)
          }
          for x in [dim, foot_held, back, tall, recede, float_way] {
            e = dmax(e, x.end())
          }
          // (bare, closed: each of what it holds on its own way out, floating_sheet_moves; on their way in they are
          // pressed as they come, the sheet in use from its rise)
          if !floating.risen.untracked() {
            for x in floating.ways {
              e = dmax(e, x.end())
            }
          }
          // (what it holds making its way in or out, growing or shrinking it: each way's end as it was said)
          dmax(e, sheet.comes_end(laid~))
        })
        // (its glass: as tall as the window twice over from its top, under the window's foot whatever it is laid out to
        // (the sheet comes to another height at the cause of a page put on or taken off, or of what an old body holds,
        // drawn from as tall as it stood, moved_by: what it draws only moves with it, never another height a frame
        // later); stepped back under a sheet over it, as tall as it is, its foot over that one's (another glass in its
        // place at that cause: it comes to no other height under it))
        let sheet_float_t = fn(v : @view.View) -> Double {
          // (bare: across the window, no glass to stand in from its sides)
          guard !bare else { return 0.0 }
          let wh = win_h()
          match tall_held.get() {
            Some(h) => sheet_drag_float_t(h, wh)
            None =>
              if sized.get() {
                sheet_drag_float_t(tall.shown(v), wh)
              } else {
                float_way.shown(v)
              }
          }
        }
        let sheet_foot_clear = fn(ft : Double) -> Double {
          if ft <= 0.001 {
            0.0
          } else {
            dmax(sheet_float_inset, @ui.system_bars().bottom) * ft
          }
        }
        let sheet_float_drawn = fn(v : @view.View, h : Double, is_ground : Bool) -> @view.GroundShape {
          @signals.untracked(fn() {
            let own = dmax(0.0, h - reach.get())
            let float_t = sheet_float_t(v)
            let fb = foot_back(layer.drawn_at(), own)
            if float_t <= 0.001 {
              if is_ground {
                let cover = recede.shown(layer)
                let dh = -(reach.get() - sheet_under * (1.0 - cover)) + dmax(0.0, -fb) * (1.0 - cover)
                return { dx: 0.0, dy: 0.0, dw: 0.0, dh, corners: None }
              } else {
                return @view.ground_as_laid
              }
            }
            let inset = sheet_float_inset * float_t
            let foot_clear = sheet_foot_clear(float_t)
            // Keep bottom corners at rigid `dialog_r` (38pt) while floating so they slide smoothly into view from
            // `sheet_under = dialog_r` below the viewport instead of passing through intermediate [22, 34] radii
            // that violate corner concentricity against 36pt footer controls during interactive drag.
            let bottom_r = dialog_r
            let extra = if is_ground { dmax(0.0, -fb) * (1.0 - float_t) } else { 0.0 }
            let dh = if is_ground {
              -(reach.get() - sheet_under * (1.0 - float_t) + foot_clear) - fb * float_t + extra
            } else {
              -(reach.get() * float_t + foot_clear) - fb * float_t
            }
            {
              dx: inset,
              dy: 0.0,
              dw: -2.0 * inset,
              dh,
              corners: if bare { Some((0.0, 0.0, 0.0, 0.0)) } else { Some((dialog_r, dialog_r, bottom_r, bottom_r)) },
            }
          })
        }
        let ground = fn(make : (@view.View) -> Unit) {
          sheet.box(fn(g) {
            g
            .over(Is(true))
            .radius(Is(dialog_r))
            .shown_by(sheet, fn(h) { sheet_float_drawn(g, h, true) })
            |> ignore
            make(g)
          })
          |> ignore
        }
        if !bare {
        ground(fn(g) {
          @glass.liquid_sheet_surface_decorate(
            g,
            active=fn() { !vanished() },
            solid_panel=fn() { top().x.solid_panel },
            solid=fn() {
              let t = theme()
              over(over(t.p.bg, alpha(0x000000FFL, 0.28 * live_dim())), alpha(t.p.card, 0.8))
            },
            shadow=glass_overlay_shadow,
          )
          |> ignore
        })
        }
        // its top (sheet_drag_h: the grabber and the head) drags it, a node of its own over its glass and under what it
        // holds (as the host's @kit.sheet's drag_area): what a finger put down there does, as the host's
        // (@kit.sheet's): one that grows taller or shorter, settling at the detent it is let go nearer, closing let go
        // under sheet_close_below of the window, a tap on its grabber to the other end; one that does not only down,
        // closing past sheet_drag_close. The rest of it is its ground alone (ground_node: a press on it
        // its own), so a finger put down on its words or its room is the column's that scrolls them as it moves (Tree's
        // claims): never the sheet's, which would hold it and scroll nothing
        let from_y = Ref(-1.0)
        let from_h = Ref(0.0)
        // (bare: nothing of it to drag; a finger on the scrim beside what it holds closes it, as one over a sheet)
        if !bare {
          sheet.box(fn(top_drag) {
            top_drag
            .over(Is(true), edges=(Some(0.0), Some(0.0), Some(0.0), None))
            .height(Is(Some(sheet_drag_h)))
            .cursor(Is(Some(Arrow)))
            .as_ground()
            .on_drag(fn(d) {
              guard @signals.untracked(live) else { return }
              if d.kind == Down {
                // (its own height as it stood then, the sheet's (not its top's, the drag's): its foot's room past the window
                // taken off)
                from_y.val = d.wy
                from_h.val = dmax(0.0, sheet.placed_window_now().3 - reach.untracked())
                let total_now = @signals.untracked(win_h)
                let cur_ft = @signals.untracked(fn() { sheet_float_t(sheet) })
                let start_share = if total_now > 0.0 { from_h.val / total_now } else { 0.0 }
                let band_w = sheet_morph_hi - sheet_morph_lo
                drag_band.val = if cur_ft <= 0.001 {
                  if start_share < sheet_morph_hi {
                    (start_share - band_w, start_share)
                  } else {
                    (sheet_morph_lo, sheet_morph_hi)
                  }
                } else if cur_ft >= 0.999 {
                  if start_share > sheet_morph_lo {
                    (start_share, start_share + band_w)
                  } else {
                    (sheet_morph_lo, sheet_morph_hi)
                  }
                } else {
                  let hi = start_share + cur_ft * band_w
                  (hi - band_w, hi)
                }
              }
              guard from_y.val >= 0.0 else { return }
              let dy = d.wy - from_y.val
              let total = @signals.untracked(win_h)
              // (let go: on from the speed it went at under the finger, whatever it goes to then, as the host's sheet hands
              // the finger's to its spring; points a millisecond down)
              let finger = if d.kind == Up { d.vy() } else { 0.0 }
              if @signals.untracked(fn() { top().x.grows }) {
                let top = total * sheet_most
                let to = dmax(from_h.val - dy, sheet_least_h)
                let now = sheet_stretched(to, top, total - top)
                // (as fast as the finger where it follows it; drawn past its top, as much slower as it gives way; held at its
                // least, still)
                let speed = if from_h.val - dy < sheet_least_h {
                  0.0
                } else {
                  finger * sheet_stretched_slope(to, top, total - top)
                }
                match d.kind {
                  Down => ()
                  Moved => tall_held.set(Some(now))
                  Up | Off => {
                    let (cur_dim, cur_foot) = @signals.untracked(fn() {
                      let lo = sheet_grows_to[0] * win_h()
                      let f = if lo > 0.0 { dclamp(now / lo, 0.0, 1.0) } else { 1.0 }
                      (dim.value_at(layer.cause_at()) * f, foot_held.value_at(layer.cause_at()) * f)
                    })
                    tall_held.set(None)
                    let at = if d.kind == Up && dy.abs() < @ui.touch_slop() { from_h.val } else { now }
                    tall.put(at)
                    sized.set(true)
                    if d.kind == Up && dy.abs() < @ui.touch_slop() {
                      // (a tap on its grabber, its top 30: to the other end)
                      if d.oy < sheet_grab_tap {
                        let (lo, hi) = (sheet_grows_to[0], sheet_grows_to[1])
                        tall.go(sheet, if at > (lo + hi) / 2.0 * total { lo * total } else { hi * total }, @motion.moved())
                      }
                    } else if @motion.sheet_goes_to(sheet_grows_to, at, speed, total, sheet_close_below) is None {
                      // (hand the live scrim alpha to `dim`, and how hidden the page's foot is to `foot_held`, before
                      // leaving fades them to 0, avoiding a jump back to 1)
                      dim.put(cur_dim)
                      foot_held.put(cur_foot)
                      // (sinking away from where it is, as fast as it was going down)
                      let_go_speed.val = Some(dmax(0.0, speed))
                      cancel()
                    } else {
                      let f = @motion.sheet_goes_to(sheet_grows_to, at, speed, total, sheet_close_below).unwrap_or(sheet_grows_to[0])
                      // (its height, up: its speed the other way, a second's)
                      tall.go(sheet, f * total, @motion.moved(), velocity=-speed * 1000.0)
                    }
                  }
                }
              } else {
                let down = dmax(0.0, dy)
                // (as fast as the finger, down; held at its place, still)
                let speed = if dy > 0.0 { finger } else { 0.0 }
                match d.kind {
                  Down => held.set(Some(0.0))
                  Moved => held.set(Some(down))
                  Up | Off => {
                    let (cur_dim, cur_foot) = @signals.untracked(fn() {
                      let own = dmax(drawn.val.1, sheet_drag_close)
                      let f = dclamp(1.0 - down / own, 0.0, 1.0)
                      (dim.value_at(layer.cause_at()) * f, foot_held.value_at(layer.cause_at()) * f)
                    })
                    held.set(None)
                    back.put(down)
                    if d.kind == Up && @motion.sheet_drag_closes(down, speed, sheet_drag_close) {
                      // (hand the live scrim alpha to `dim`, and how hidden the page's foot is to `foot_held`, before
                      // leaving fades them to 0, avoiding a jump back to 1)
                      dim.put(cur_dim)
                      foot_held.put(cur_foot)
                      // (closed from where it is: it sinks away from there, as fast as it was going down)
                      let_go_speed.val = Some(dmax(0.0, speed))
                      cancel()
                    } else {
                      // (back from its speed, a second's)
                      back.go(layer, 0.0, @motion.moved(), velocity=speed * 1000.0)
                    }
                  }
                }
              }
              if d.kind == Up || d.kind == Off {
                from_y.val = -1.0
              }
            })
            |> ignore
          })
          |> ignore
        }
        // (what it holds cut to its glass's corners, its foot past the window's by as far as the sheet's is: what lies in
        // it round as they are, as the host's sheet cuts what it holds)
        sheet.box(fn(cut) {
          cut
          .grow(Is(1.0))
          .shrink(Is(1.0))
          .min_height(Is(Some(0.0)))
          .padding(By(fn() {
            let foot_clear = sheet_foot_clear(sheet_float_t(cut))
            (0.0, 0.0, 0.0, reach.get() + foot_clear)
          }))
          .radius(Is(if bare { 0.0 } else { dialog_r }))
          .shown_by(sheet, fn(h) { sheet_float_drawn(cut, h, false) })
          .clips(Is(true))
          |> ignore
          // (what it holds, as tall as the sheet less its foot's room past the window: what is read out as the sheet, a
          // dialog by its title, where it is seen)
          cut.box(fn(col) {
            col
            .grow(Is(1.0))
            .shrink(Is(1.0))
            .min_height(Is(Some(0.0)))
            .margin(By(fn() {
              let inset = sheet_float_inset * sheet_float_t(col)
              (inset, 0.0, inset, 0.0)
            }))
            .says(By(fn() {
              let pg = top()
              let (lbl, _, desc) = now_of(pg.x)
              let extra = a11y_description(pg.n)
              let a11y_desc = if extra != "" { extra } else { desc }
              Some(@view.said(Dialog, label=lbl, description=a11y_desc))
            }))
            |> ignore
            // (the grabber: 58 × 4 at y = 6..10pt matching real iOS 27 `_UIGrabber`, 25%/35% fg alpha light/dark,
            // stepping up to 40%/50% when Increase Contrast is active)
            col.box(fn(g) {
              style_node(g, fn() { sheet_grab_outer })
              g.box(fn(i) {
                style_node(i, fn() { sheet_grab_inner })
                if !bare {
                  i.box(fn(b) { style_node(b, fn() { sheet_grabber_style(theme().dark, @ui.more_contrast()) }) })
                  |> ignore
                }
              })
              |> ignore
            })
            |> ignore
            // (its pages: the one that shows in the sheet's column, as tall as it makes the sheet; the rest over it, off to
            // its sides (cut off by the sheet), kept as they were left; `sheet_stack_over` bleeds into the empty padding
            // below the grabber bar so a capped sheet's clip never shaves the top of a concentric step back key or its
            // focus ring)
            col.box(fn(stack) {
              stack
              // (what slides off to its sides cut off by it, a share of the window tall; as tall as what it holds, a
              // page taller than the one that shows, sliding off as that one comes, cut off by the sheet alone, whole
              // down to its foot)
              .margin(By(fn() {
                let inset = sheet_float_inset * sheet_float_t(stack)
                (-inset, -sheet_stack_over, -inset, 0.0)
              }))
              .clips(By(fn() { capped_of(top().x) }))
              .grow(By(fn() { if capped_of(top().x) { 1.0 } else { 0.0 } }))
              .shrink(Is(1.0))
              .min_height(Is(Some(0.0)))
              |> ignore
              stack.each(
                // (one taken off kept till it has slid away: its own move's end, View::moved_by's `holds_leaving`)
                leave=1.0,
                fn() { pages().map(fn(pg) { SheetItem::{ pg: pg } }) },
                fn(it) { it.pg.n },
                fn(page, item) {
                  // (its own page, given it by the list as it is made: no walk of the pages for it)
                  let pg = item.untracked().pg
                  let k = pg.n
                  let (x, close, from) = (pg.x, pg.close, pg.from)
                  let pressed = from != Unanchored
                  let footed = x.nodes.foot is Some(_)
                  let now = fn() { now_of(x) }
                  let capped = capped_of(x)
                  let shows = fn() { top().n == k }
                // (what it holds come to another height for a cause of its own, where it shows: the sheet from as tall
                // as it is seen)
                let page_reshaped = fn() {
                  if @signals.untracked(shows) {
                    reshaped()
                  }
                }
                  // (made with the sheet: the one that shows in place, those before it off to its start; put on since: in
                  // from the sheet's end, from its cause's moment)
                  let slide = (layer.cause_at(), @ui.move_ms(layer.window_w()))
                  let way = @signals.signal(
                    if made_with.val {
                      // (the one that shows: the last of them)
                      let all = @signals.untracked(pages)
                      if all.length() == 0 || all[all.length() - 1].n == k {
                        (0.0, 0.0, 0.0, 0.0, 0.0)
                      } else {
                        (-1.0, -1.0, 0.0, 0.0, 0.0)
                      }
                    } else {
                      (1.0, 0.0, slide.0, slide.1, 0.0)
                    },
                    same=fn(a, b) { a == b },
                  )
                  ways[k] = way
                  aways[k] = @signals.signal(way.untracked().1 != 0.0)
                  if page_floats.get(k) is None {
                    page_floats[k] = sheet_declared_float_t(pg)
                  }
                  let stood_h : @signals.Signal[Double?] = @signals.signal(None)
                  page_views[k] = page
                  page_stood[k] = stood_h
                  page.owns(fn() {
                    ways.remove(k)
                    aways.remove(k)
                    page_floats.remove(k)
                    page_resolved.remove(k)
                    page_views.remove(k)
                    page_stood.remove(k)
                    match dues.get(k) {
                      Some(d) => d()
                      None => ()
                    }
                    dues.remove(k)
                  })
                  |> ignore
                  let away = aways[k]
                  // (one that does not show, sliding off as another comes in its place or waiting under it, laid out
                  // from the sheet's top: not made as tall as the page that shows, its foot jumping to where that
                  // one's is. One as tall as what it holds (not a share of the window: `capped`) measured as tall as it
                  // is, its foot where it stood under what it holds; one a share of the window tall as tall as it stood
                  // as it last showed (`stood_h`), or its share where it has not shown)
                  let own_height = !capped
                  // (laid out at the insets of where the glass rests or is going, as wide all the way: insets that
                  // went with the glass a frame at a time rewrapped what the page holds mid-morph, its height jumping
                  // a line; moved across with the glass's edge as it goes, so what it holds keeps its gap to it; a
                  // finger's drag laid out as it goes)
                  let page_across = fn() {
                    if bare {
                      0.0
                    } else if !shows() {
                      page_floats.get(k).unwrap_or(sheet_declared_float_t(pg))
                    } else if tall_held.get() is Some(_) || sized.get() {
                      sheet_float_t(page)
                    } else {
                      float_way.target()
                    }
                  }
                  page
                  .over(By(fn() { !shows() }), from_top=true)
                  .padding(By(fn() {
                    let inset = sheet_float_inset * page_across()
                    (inset, sheet_stack_over, inset, 0.0)
                  }))
                  .offset(By(fn() {
                    if !bare && shows() && tall_held.get() is None && !sized.get() {
                      (sheet_float_inset * (sheet_float_t(page) - float_way.target()), 0.0)
                    } else {
                      (0.0, 0.0)
                    }
                  }))
                  .height(By(fn() {
                    if capped && !shows() {
                      match stood_h.get() {
                        Some(h) => Some(h)
                        None =>
                          if !hugs_of(pg) {
                            Some(dmax(0.0, x.tall * win_h() - (sheet_grab_h - sheet_stack_over) - @ui.system_bars().bottom))
                          } else {
                            None
                          }
                      }
                    } else {
                      None
                    }
                  }))
                  // (laid out over it, as tall as the sheet would let it be where it showed: what scrolls in it the room
                  // it had, not as tall as all it holds)
                  .max_height(By(fn() {
                    if !shows() {
                      let wh = win_h()
                      let most = wh * (if x.grows { 1.0 } else { sheet_most })
                      let lim = if capped && hugs_of(pg) { dmin(most, x.tall * wh) } else { most }
                      Some(dmax(0.0, lim - (sheet_grab_h - sheet_stack_over) - (if capped { @ui.system_bars().bottom } else { 0.0 })))
                    } else {
                      None
                    }
                  }))
                  .laid_nowhere(By(fn() { away.get() }))
              // (none of it seen)
              .alpha(By(fn() { if away.get() { 0.0 } else { 1.0 } }))
                  .grow(Is(if capped { 1.0 } else { 0.0 }))
                  .shrink(Is(1.0))
                  .min_height(Is(Some(0.0)))
                  // (one that does not show takes nothing and is not read out)
                  .presses(By(shows))
                  .hides(By(fn() { !shows() }))
                  .moved_by(
                    fn(w, _, t) { (way_at(way.get(), t) * w, 0.0) },
                    fn(_, _) {
                      let w = way.get()
                      w.2 + w.3
                    },
                    holds_leaving=true,
                  )
                  |> ignore
                  // (its title, none where what it holds heads itself (`heads_itself`): its own title's row there; one as
                  // it is now (`live`), there while it has one)
                  // (its title's words, and its step's count beside them where it says one (step_head's: 1 / 4))
                  let title_words = fn(at : @view.View, centered : Bool) {
                    let base_style = if centered { sheet_head_words } else { sheet_title_words }
                    let style = fn() { if now().1 != "" { base_style.then(one_line) } else { base_style } }
                    let line_style = if centered { sheet_title_line_center } else { dialog_title_line }
                    at.box(fn(l) {
                      style_node(l, fn() { line_style })
                      l.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
                      // (a part of it in the accent where it is marked so: title_accent.mbt, a menu's title)
                      if title_marked(@signals.untracked(fn() { now().0 })) {
                        l.box(fn(w) {
                          w
                          .words_runs(By(fn() { title_runs(now().0, theme().p.accent_text) }))
                          .words_look(By(fn() { @ui.style_words(style()) }))
                          .ink(By(fn() { @ui.style_ink(style()) }))
                          .words_centered(Is(centered))
                          .shrink(Is(1.0))
                          .min_width(Is(Some(0.0)))
                          |> ignore
                        })
                        |> ignore
                      } else {
                        words_node(l, fn() { now().0 }, style)
                        .words_centered(Is(centered))
                        .shrink(Is(1.0))
                        .min_width(Is(Some(0.0)))
                        |> ignore
                      }
                      l.show(fn() { now().1 != "" }, fn(n) { words_node(n, fn() { now().1 }, fn() { dialog_step }) |> ignore })
                    })
                    |> ignore
                  }
                  let title_row = fn(r : @view.View) {
                    style_node(r, fn() { sheet_title_row })
                    r.box(fn(at) {
                      style_node(at, fn() { sheet_title_room }, in_row=true)
                      at.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
                      title_words(at, false)
                    })
                    |> ignore
                    // (what stands at the end of its line: PanelNodes' `head_end`, its title taking the room up to it)
                    match x.nodes.head_end {
                      Some(f) =>
                        r.box(fn(e) {
                          e.shrink(Is(0.0)).row(Is(true)).lines_up(Is(Some(Middle))) |> ignore
                          f(e)
                        })
                        |> ignore
                      None => ()
                    }
                  }
                  // (iOS 27 concentric sheet header: 44pt circular Liquid Glass `<` at top-left (16, 16) when stepped,
                  // centered 17pt title right under the grabber at y_mid = 38pt, and, only when stepped, 44pt circular
                  // Liquid Glass `×` overlaid at top-right (sw - 60, 16) matching `steps_centred_node` so wrapped titles
                  // clear the close key without false beside-row squeeze; a root sheet has neither key)
                  let bar_row = fn(r : @view.View, stepped : Bool) {
                    let has_custom_end = x.nodes.head_end is Some(_)
                    style_node(r, fn() { sheet_bar_row_style(r, stepped, has_custom_end) })
                    if stepped {
                      sheet_step_back_node(r, go_back) |> ignore
                    } else {
                      // (0x44pt leading height strut anchors `AFirstLine` at y_mid = 38pt on root sheets)
                      r.box(fn(strut) {
                        strut.width(Is(Some(0.0))).height(Is(Some(sheet_step_back_side))).shrink(Is(0.0)) |> ignore
                      })
                      |> ignore
                    }
                    r.box(fn(at) {
                      style_node(at, fn() { sheet_title_room_center }, in_row=true)
                      at.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
                      title_words(at, true)
                    })
                    |> ignore
                    match x.nodes.head_end {
                      Some(f) =>
                        r.box(fn(e) {
                          e.shrink(Is(0.0)).row(Is(true)).lines_up(Is(Some(Middle))) |> ignore
                          f(e)
                        })
                        |> ignore
                      // (`×` only beside a `<`: a root sheet closes by its grabber, a press outside and the back)
                      None if stepped =>
                        r.box(fn(o) {
                          o.over(Is(true), edges=(None, Some(0.0), Some(sheet_step_key_at), None)) |> ignore
                          sheet_close_key_node(o, cancel) |> ignore
                        })
                        |> ignore
                      None => ()
                    }
                  }
                  // (what heads itself where it says so on a sheet too)
                  let heads = x.heads_itself && x.nodes.sheet_heads
                  let stepped = k != 0 || step_back is Some(_)
                  let has_end = x.nodes.head_end is Some(_)
                  if stepped && !heads {
                    page.box(fn(r) { bar_row(r, true) }) |> ignore
                  } else if heads {
                    ()
                  } else if x.live is Some(_) {
                    page.show(fn() { now().0 != "" }, fn(r) {
                      if has_end { title_row(r) } else { bar_row(r, false) }
                    })
                  } else if x.title != "" {
                    page.box(fn(r) {
                      if has_end { title_row(r) } else { bar_row(r, false) }
                    })
                    |> ignore
                  }
                  // (what it says, under its title, as it is now)
                  let said = fn(s : @view.View) {
                    s.show(fn() { now().2 != "" }, fn(w) {
                      style_node(w, fn() { sheet_lead_at })
                      words_node(w, fn() { now().2 }, fn() { sheet_lead }) |> ignore
                    })
                  }
                  // what it holds, scrolling where the sheet is short of room for it; a share of the window tall, filling
                  // the room it leaves, laid out in it (sheet_capped_room: its words as far in as a sheet's, sheet_step's)
                  if capped {
                    body_box(page, true, false, shows, fn(b) {
                      b.grow(Is(1.0)).shrink(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
                      said(b)
                      b.box(fn(col) {
                        style_node(col, fn() { sheet_capped_room })
                        col.min_height(Is(Some(0.0))) |> ignore
                        // (laid out as the host's sheet lays out a capped panel's body: narrow, its words a sheet's own in,
                        // sheet_step's; sheet_capped_room: none in from its sides)
                        panel_in_lend(col, Narrow, sheet_panel_sides, sides=0.0, round_foot=fn() { sheet_float_t(col) }, round_across=page_across)
                        col.lends(sheet_win_lent, body_win_h) |> ignore
                        // (what it holds come to another height for a cause of its own: the sheet from as tall as it is
                        // seen, where it shows, panel_reshaped_node)
                        col.lends(panel_reshape_lent, page_reshaped) |> ignore
                        (x.nodes.body)(col, close)
                      })
                      |> ignore
                    })
                  } else {
                    body_box(page, false, true, shows, fn(b) {
                      let scroll = @view.Scroll::new()
                      b.shrink(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
                      b.scrolls(scroll, slop=@ui.touch_slop(), bar=@ui.tree_scroll_bar(), fn(s) {
                        said(s)
                        // (in from its sides as the host's sheet has a panel's: a form a share of the window tall laying
                        // out its own sides, its words as far in as a sheet's, whatever opened it (full_width), and so
                        // one said flush (PanelNodes' `flush`: a menu's, a pick's, a confirm's, a
                        // question's), the room under it as the rest's; opened by a press as far in as a pick's rows,
                        // else as its words)
                        let flush = x.nodes.flush
                        let own_sides = x.tall > 0.0 || flush
                        let float_plain = !own_sides && !footed && !x.grows
                        let float_held = pressed && float_plain
                        let room = if x.tall > 0.0 || (flush && footed) {
                          full_width
                        } else if flush {
                          if pressed { sheet_flush_held } else { sheet_flush_panel }
                        } else if float_held {
                          sheet_held.then(@ui.style(px=room(sheet_panel_sides)))
                        } else if pressed {
                          if footed { sheet_held_sides } else { sheet_held }
                        } else {
                          sheet_panel
                        }
                        s.box(fn(col) {
                          style_node(col, fn() { room })
                          // (holding nothing laid out, none of its room: its title and what it says straight over its
                          // foot, as the old sheet's body's box gone_empty)
                          col.gone_empty(Is(true)) |> ignore
                          // (laid out as the host's sheet lays out a panel's body, sheet_step's: narrow; its words what a
                          // sheet's rows leave of its words' in one a press opened, its rows out to its words' in one opened
                          // by nothing)
                          if own_sides {
                            panel_in_lend(col, Narrow, sheet_panel_sides, sides=0.0, round_foot=fn() { sheet_float_t(col) }, round_across=page_across)
                          } else if float_held {
                            panel_in_lend(col, Narrow, 0.0, sides=sheet_panel_sides, rows_out=0.0, round_foot=fn() { sheet_float_t(col) }, round_across=page_across)
                          } else {
                            panel_in_lend(
                              col,
                              Narrow,
                              if pressed { sheet_panel_sides - sheet_row_sides } else { 0.0 },
                              // (sheet_held's, sheet_panel's px)
                              sides=if pressed { sheet_row_sides } else { sheet_panel_sides },
                              rows_out=if float_plain { 0.0 } else { dmax(0.0, (if pressed { sheet_row_sides } else { sheet_panel_sides }) - panel_card_in) },
                              round_foot=fn() { sheet_float_t(col) },
                              round_across=page_across,
                            )
                          }
                          col.lends(sheet_win_lent, body_win_h) |> ignore
                          // (what it holds come to another height for a cause of its own: panel_reshaped_node)
                          col.lends(panel_reshape_lent, page_reshaped) |> ignore
                          (x.nodes.body)(col, close)
                        })
                        |> ignore
                      })
                      .clips(By(fn() { scroll.goes() }))
                      .bounds_input(By(fn() { scroll.goes() }))
                      |> ignore
                    })
                  }
                  match x.nodes.foot {
                    Some(f) => {
                      if x.ruled {
                        page.box(fn(r) {
                          style_node(r, fn() { sheet_foot_rule })
                          foot_stays(r, shows, own_height)
                        })
                        |> ignore
                      }
                      page.box(fn(row) {
                        style_node(row, fn() {
                          let base = if x.ruled { sheet_ruled_foot_at } else { sheet_foot_at }
                          let ft = if shows() {
                            sheet_float_t(row)
                          } else {
                            page_floats.get(k).unwrap_or(sheet_declared_float_t(pg))
                          }
                          // (across, where the glass rests or is going: the foot's buttons wrap to its width, and a width
                          // that went with the glass a frame at a time wrapped them onto another line mid-morph, the
                          // sheet's height jumping a line; down, with the glass as it goes)
                          let ft_x = if tall_held.get() is Some(_) || sized.get() || !shows() {
                            ft
                          } else {
                            float_way.target()
                          }
                          if ft > 0.001 || ft_x > 0.001 {
                            let at = @ui.capsule_in(dialog_r, button_height())
                            let base_px = 20.0
                            let base_pb = if x.ruled { 16.0 } else { 24.0 }
                            let px = base_px + (at - base_px) * ft_x
                            let pb = base_pb + (at - base_pb) * ft
                            base.then(@ui.style(px=room(px), pb=room(pb)))
                          } else {
                            base
                          }
                        })
                        foot_stays(row, shows, own_height)
                        // (its buttons across it, each its share, in a thumb's reach: the host's sheet's foot_fills; where they have not the
                        // room each as wide as its words, a line each, as the old foot's flow and line_gap: ask_foot_lines)
                        row.lends(foot_fills_lent, true).wraps(Is(Some(ask_foot_lines()))).wraps_at_least(Is(true)) |> ignore
                        f(row, close)
                      })
                      |> ignore
                    }
                    None => ()
                  }
                },
              )
              made_with.val = false
            })
            |> ignore
            // (under it, the navigation bar's room: sheet_foot)
            col.box(fn(nav) { nav.height(By(fn() { Some(@ui.system_bars().bottom * (1.0 - sheet_float_t(nav))) })) |> ignore }) |> ignore
          })
          |> ignore
        })
        |> ignore
        // (stepped back under a sheet over it: dimmed all over as far as it has gone, the host's sheet_veil_at)
        sheet.box(fn(v) {
          v
          .over(Is(true))
          .radius(Is(if bare { 0.0 } else { dialog_r }))
          .shown_by(sheet, fn(h) { sheet_float_drawn(v, h, true) })
          // (none of it drawn while it dims nothing)
          .alpha(By(fn() { if recede.shown(layer) > 0.0 { 1.0 } else { 0.0 } }))
          .ground(By(fn() { @ui.alpha(sheet_scrim, recede.shown(layer)) }))
          |> ignore
        })
        |> ignore
        |> ignore
      })
      |> ignore
      })
      gate.seal(layer)
      // (the keys on the field it opens to be typed in, where it says one, given back as it goes; else, a search at
      // hand or none, the focus left where it is: Enter its foot's action)
      let init_focus : @view.View? = match field.val {
        Some(f) if f.keyed(true) => Some(f.field)
        _ => None
      }
      let ov_ref : Ref[@headless.Overlay?] = Ref(None)
      @headless.overlay(
        layer,
        fn(how) {
          match how {
            Escape | Back =>
              match step_back {
                Some(f) => f()
                None => cancel()
              }
            Outside => cancel()
          }
        },
        modal=true,
        held_back_goes_on=true,
        dismiss_on_escape=true,
        dismiss_on_outside=false,
        inert=fn() { layer.leaving() },
        auto_focus=init_focus is Some(_),
        initial_focus?=init_focus,
        before_dismiss=fn(how) {
          match how {
            Escape | Back => page_back()
            Outside => false
          }
        },
        in_node=true,
        fn(_, ov) { ov_ref.val = Some(ov) },
      )
      |> ignore
      layer.on_drag(fn(d) {
        if d.kind == Down && ov_ref.val is Some(ov) && @signals.untracked(fn() { ov.is_top() }) {
          ov.dismiss(Outside)
        }
      })
      |> ignore
    },
    // (its scrim's fade; and its sinking away, which holds it: View::moved_by)
    leave=if bare { floating_sheet_leave_ms } else { @motion.sheet_scrim_ms },
  )
}

///|
/// How short a sheet that grows is dragged at most (@kit.sheet's).
let sheet_least_h : Double = 120.0

///|
/// Under what share of the window a sheet that grows closes as it is let go (@kit.sheet's `close_below`).
let sheet_close_below : Double = 0.3

///|
/// How far down its top a press is on its grabber (@kit.sheet's: its top 30).
let sheet_grab_tap : Double = 30.0

///|
/// How tall a sheet is drawn `h` high under a finger, its top `top` and `room` above that (@kit.sheet's stretched): as
/// high as the finger has it up to its top, past it giving way more the further it is drawn, never past the room there
/// is.
fn sheet_stretched(h : Double, top : Double, room : Double) -> Double {
  if h <= top || room <= 0.0 {
    return dmin(h, top)
  }
  let x = h - top
  top + (1.0 - 1.0 / (x * sheet_give / room + 1.0)) * room
}

///|
/// How fast a sheet drawn `h` high under a finger (sheet_stretched's) goes for each point the finger goes: as fast up to
/// its top, slower past it the further it is drawn.
fn sheet_stretched_slope(h : Double, top : Double, room : Double) -> Double {
  if h <= top || room <= 0.0 {
    return if h <= top { 1.0 } else { 0.0 }
  }
  let k = (h - top) * sheet_give / room + 1.0
  sheet_give / (k * k)
}

///|
/// How much a sheet drawn past its top gives way (@kit.sheet's: UIScrollView's rubber band's constant).
let sheet_give : Double = 0.55

///|
/// How high a sheet's top stands over its place's foot as it rises and sinks (`u`: as tall as it is, risen; none,
/// sunk): each way said once, at its cause's moment, from where its top stood then and as fast as it went (what it
/// holds growing or shrinking then, a hand's speed as it let it go), its turn and length by how tall it was then
/// (come_way_by's plan); only its end follows how tall it comes to, rising (to as tall as it is laid out), none
/// sinking (to the window's foot, however tall it is). So a sheet closed while what it holds grows or shrinks sinks on
/// from as fast as its top went, slowing first where that was up (the coordinator of the migration, 2026-11-11: as one
/// node turned back does, PR 2's whole). Where it is drawn is worked out as it is, by how tall it is laid out then
/// (View::moved_by): `h - u` below its place.
priv struct SheetRise {
  /// where it stood before its first way: risen (in another's place) or below
  mut risen : Bool
  /// its way: the cause's moment, whether up, where its top stood and how fast it went (points a ms, up), and how tall
  /// it was then
  mut way : SheetWay?
  /// told as a way is said
  said : @signals.Signal[Int]
}

///|
priv struct SheetWay {
  at : Double
  up : Bool
  u0 : Double
  v0 : Double
  plan : Double
  /// what its way keeps of its turn, worked out once (come_way_by's)
  kept : @ui.ComeKept
}

///|
fn SheetRise::new() -> SheetRise {
  { risen: false, way: None, said: @signals.signal(0) }
}

///|
/// Where its top stands at moment `t` over its place's foot, `h` tall then, and how fast it goes (points a ms, up), as
/// long as `h` goes `hv` a ms.
fn SheetRise::top_at(self : SheetRise, h : Double, hv : Double, t : Double) -> (Double, Double) {
  match self.way {
    None => if self.risen { (h, hv) } else { (0.0, 0.0) }
    Some(w) => {
      let plan = if w.plan.is_nan() { h } else { w.plan }
      if w.up && !w.plan.is_nan() {
        let (u, uv) = @ui.come_way_by(w.u0, w.v0, plan, plan, t - w.at, kept=w.kept)
        // Rise distance stays anchored to the planned height so mid-rise height growth never pushes the foot back down.
        (u + (h - plan), uv + hv)
      } else {
        let goal = if w.up { h } else { 0.0 }
        let (u, uv) = @ui.come_way_by(w.u0, w.v0, goal, if w.up { plan } else { 0.0 }, t - w.at, kept=w.kept)
        // (rising: its end as tall as it comes to, as much of how fast that goes as its way has got there)
        if w.up && hv != 0.0 {
          let (u1, _) = @ui.come_way_by(w.u0, w.v0, goal + 1.0, plan, t - w.at, kept=w.kept)
          (u, uv + (u1 - u) * hv)
        } else {
          (u, uv)
        }
      }
    }
  }
}

///|
/// Off to `to` (1: below, 0: risen) at `n`'s cause's moment, from where its top stands then and as fast as it goes,
/// `sheet` its box (how tall it is then and how fast that goes: View::grows_now, once it is laid out); `speed`: as fast
/// as that down instead (points a millisecond: what a finger let it go at); `off`: its top that much lower then, going that
/// much slower up (points, points a ms: how far a way from as tall as it stood had it drawn off its place, carried on).
fn SheetRise::go(
  self : SheetRise,
  sheet : Ref[@view.View?],
  n : @view.View,
  to : Double,
  under : Double,
  speed? : Double,
  off? : (Double, Double) = (0.0, 0.0),
  late? : Bool = false,
) -> Unit {
  let up = to <= 0.0
  match self.way {
    Some(w) if w.up == up => return
    None if self.risen == up => return
    _ => ()
  }
  let at = n.cause_at()
  let said = fn(h : Double, hv : Double) {
    let (u, uv) = self.top_at(h, hv, at)
    let v0 = match speed {
      Some(s) => -s
      None => uv - off.1
    }
    // (`late`: what it holds laid out only once it is drawn (an old body), so not as tall as it comes to yet: rising
    // from rest at its foot, as long as how tall it is as each frame lays it out, as before; NaN)
    let plan = if late && up && u - off.0 == 0.0 && v0 == 0.0 { @double.not_a_number } else { h }
    self.way = Some({ at, up, u0: u - off.0, v0, plan, kept: @ui.come_kept() })
    self.said.set(self.said.untracked() + 1)
  }
  match sheet.val {
    Some(b) if b.alive() => {
      let (h, hv) = b.grows_now()
      said(dmax(h - under, 0.0), hv)
    }
    // (as it is first made: once it is laid out, at that moment)
    _ =>
      @signals.after_flush(fn() {
        match sheet.val {
          Some(b) if b.alive() => {
            let (h, hv) = b.grows_now()
            said(dmax(h - under, 0.0), hv)
          }
          _ => said(0.0, 0.0)
        }
      })
  }
}

///|
/// How far below its place it is drawn at moment `t`, `h` points tall: in points (what is said of it followed).
fn SheetRise::shown(self : SheetRise, h : Double, t : Double) -> Double {
  self.said.get() |> ignore
  let d = dmax(h, 0.0)
  match self.way {
    // (risen or below, no way said: there, as tall as it is)
    None => if self.risen { 0.0 } else { d }
    // (from rest at its place's foot or risen, as tall as it is now as it was then: the same way worked out as it was
    // before its top's was (in its heights), only so that each frame of a sheet whose content stands still is what it
    // was to the bit; the same curve as its top's (sheet_sink_wbtest holds them within 1e-9 of each other, on into a
    // frame laid out another height), to go once nothing compares frames with those of before)
    Some(w) if w.v0 == 0.0 && (d == w.plan || w.plan.is_nan()) && d > 0.0 && (if w.up { w.u0 == 0.0 } else { w.u0 == w.plan }) =>
      sheet_below_as_before(w.up, d, t - w.at)
    Some(_) => d - self.top_at(d, 0.0, t).0
  }
}

///|
/// How far below its place a sheet `d` tall is `t` ms into its way up (`up`) or down from rest, worked out as it was in
/// its own heights (SheetRise::shown's, for its frames to the bit).
fn sheet_below_as_before(up : Bool, d : Double, t : Double) -> Double {
  let x0 = if up { 1.0 } else { 0.0 }
  let to = 1.0 - x0
  let (dx, _) = @ui.move_path((x0 - to) * d, 0.0, t, @ui.move_ms((x0 - to).abs() * d))
  (to + dx / d) * d
}

///|
/// When its last way is over (what is said of it followed; no way said: -1), however tall it comes to: View::moved_by's.
fn SheetRise::ends(self : SheetRise, h? : Double = 0.0) -> Double {
  self.said.get() |> ignore
  match self.way {
    None => -1.0
    Some(w) => {
      // (one as long as how tall it is: `h` tall)
      let plan = if w.plan.is_nan() { dmax(h, 0.0) } else { w.plan }
      w.at + @ui.come_way_ms(w.u0, w.v0, if w.up { plan } else { 0.0 }, kept=w.kept)
    }
  }
}

///|
/// A sheet's page as its list of pages (sheet_node's View::each) has it. A page is made with what it is given as it is
/// made and keeps it (its number is its key), so it is told as the same item by its number alone: a panel and what it
/// holds are no values to compare.
priv struct SheetItem {
  pg : SheetPage
}

///|
impl Eq for SheetItem with equal(a, b) {
  a.pg.n == b.pg.n
}

///|
/// Top bleed of a sheet's page stack into the empty padding below the grabber bar (`y = 6..10pt`, `sheet_grab_h =
/// 25pt`): keeps the stack's clip boundary (`y = 14pt`) clear above both the 44pt concentric back key (`y = 16pt`) and
/// its inset focus ring on capped sheets, while every page's matching `pt = sheet_stack_over` leaves all non-step
/// layouts unchanged.
let sheet_stack_over : Double = 11.0

///|
/// Diameter of a phone sheet step's circular Liquid Glass back button matching real iOS 27 (`CASDFElementLayer
/// 44×44 r=22`): 44pt (`radius = 22`), so `@ui.capsule_in(38, 44) = 16` sits snugly at `(16, 16)` concentric with
/// `dialog_r` (38pt).
let sheet_step_back_side : Double = 44.0

///|
/// Chevron glyph size inside `sheet_step_back_node` (matching iOS 27 44pt navigation bar back chevron).
let sheet_step_back_icon : Double = 22.0

///|
/// Close glyph size inside `sheet_close_key_node` (20pt optical weight inside the 44pt circular Liquid Glass disc,
/// matching iOS 27 `NavigationBarPlatterContainer_v2` `×` and scaling proportionally from 16pt on 36pt desktop dialogs).
let sheet_close_key_icon : Double = 20.0

///|
/// Chevron glyph size inside a 36pt desktop dialog circular back button.
let dialog_back_key_icon : Double = 18.0

///|
/// Close glyph size inside `dialog_close_key_node` (16pt optical weight inside the 36pt circular Liquid Glass disc).
let dialog_close_key_icon : Double = 16.0

///|
/// How far in from a 38pt sheet corner its 44pt circular back button stands (`capsule_in(38, 44) = 16`, matching
/// real iOS 27 `(16, 16)` and `panel_card_in`).
let sheet_step_key_at : Double = @ui.capsule_in(dialog_r, sheet_step_back_side)

///|
/// Centered sheet header title styles (iOS 27 inline sheet navigation title: `Xl2` 17pt Semibold, `L7` 22pt line,
/// centered horizontally under the grabber).
// kept across runs: values (no field changes)
let sheet_head_words : @ui.TextStyle = @ui.text_style(size=Xl2, leading=L7, weight=Semibold, color=Fg, center=true)

///|
let sheet_title_room_center : @ui.Style = @ui.css("w=Full align=ACenter")

///|
let sheet_title_line_center : @ui.Style = @ui.style(row=true, w=grow, gap=S2, align=AEnd, justify=JCenter)

///|
/// Circular Liquid Glass corner button (`bar_pill_group_node` with `pad=0`, full-circle interactive button, primary
/// `p.text` ink, matching iOS 27 `NavigationBarPlatterContainer_v2` `<` and `×` buttons).
#callsite(autofill(loc))
fn corner_pill_key_node(
  parent : @view.View,
  icon : String,
  label : () -> String,
  press : () -> Unit,
  side~ : Double,
  icon_size~ : Double,
  tab_stop? : Bool = true,
  loc~ : SourceLoc,
) -> @view.View {
  bar_pill_group_node(loc~, parent, height=side, pad=0.0, gap=0.0, fn(pill) {
    let btn = @headless.button(made_for=loc, pill, label, fn(_) { press() }, fn(k, b) {
      k
      .width(Is(Some(side)))
      .height(Is(Some(side)))
      .radius(Is(side / 2.0))
      .lines_up(Is(Some(Middle)))
      .lies_along(Is(Middle))
      .focus_ring(Is(Some((-1.5, -1.5, 0L))))
      |> ignore
      hover_ground_node(
        k,
        color=fn() {
          if k.press_shown() {
            bar_pill_press_ink(solid=k.glass_solid())
          } else {
            @glass.liquid_pill_hover_ink(solid=k.glass_solid())
          }
        },
      )
      rippled_look(loc~, k, Is(side / 2.0), fn() { b.press() }, ink=fn() { bar_pill_press_ink(solid=k.glass_solid()) }, pointer=true)
      bind_pill_press(k)
      icon_node(k, icon, icon_size, By(fn() { theme().p.text }), weighed=true) |> ignore
    })
    if !tab_stop {
      btn.tab_stop(Is(false)) |> ignore
    }
  })
}

///|
/// Circular 44pt Liquid Glass back button for phone sheet step headers standing in the 38pt top-left corner at (16, 16).
#callsite(autofill(loc))
fn sheet_step_back_node(
  parent : @view.View,
  press : () -> Unit,
  loc~ : SourceLoc,
) -> @view.View {
  corner_pill_key_node(loc~, parent, "chevron-left", fn() { t("common.back") }, press, side=sheet_step_back_side, icon_size=sheet_step_back_icon)
}

///|
/// Circular 44pt Liquid Glass close button for phone sheet headers standing in the 38pt top-right corner at (sw - 60, 16)
/// (`tab_stop=false`).
#callsite(autofill(loc))
fn sheet_close_key_node(
  parent : @view.View,
  cancel : () -> Unit,
  loc~ : SourceLoc,
) -> @view.View {
  corner_pill_key_node(loc~, parent, "close", fn() { t("common.close") }, cancel, side=sheet_step_back_side, icon_size=sheet_close_key_icon, tab_stop=false)
}

///|
/// Circular 36pt Liquid Glass back button for desktop/wide dialog step headers standing in the 38pt top-left corner.
#callsite(autofill(loc))
fn dialog_step_back_node(
  parent : @view.View,
  press : () -> Unit,
  loc~ : SourceLoc,
) -> @view.View {
  corner_pill_key_node(loc~, parent, "chevron-left", fn() { t("common.back") }, press, side=dialog_corner_key_side, icon_size=dialog_back_key_icon)
}

///|
/// Circular 36pt Liquid Glass close button for dialog headers standing in the 38pt top-right corner (`tab_stop=false`).
#callsite(autofill(loc))
fn dialog_close_key_node(
  parent : @view.View,
  cancel : () -> Unit,
  loc~ : SourceLoc,
) -> @view.View {
  corner_pill_key_node(loc~, parent, "close", fn() { t("common.close") }, cancel, side=dialog_corner_key_side, icon_size=dialog_close_key_icon, tab_stop=false)
}

///|
/// Layout style for an iOS 27 concentric sheet header row (`bar_row`): `AFirstLine` aligns the centered title's first
/// line with the 44pt circular Liquid Glass `<`/`×` keys at `(16, 16)` / `(sw - 60, 16)` across 0.85x–2.0x font scales,
/// keeping both keys strictly concentric with `dialog_r` (38pt). At extreme scales (>2.0x) where first-line centering
/// would push the title into the grabber (`y = 6..10pt`) or displace the corner keys from `y = 16pt`, switches to
/// `AStart` at `y = 16pt`. Symmetric `68pt` (`16 + 44 + 8`) side insets keep the centered title dead-center under the
/// grabber while clearing both 44pt corner keys.
fn sheet_bar_row_style(v : @view.View, stepped : Bool, has_custom_end : Bool) -> @ui.Style {
  let line = node_sp(v, @ui.tree_theme().leading.l7)
  let raw_over = sheet_step_key_at - sheet_grab_h - dmax(0.0, (line - sheet_step_back_side) / 2.0)
  let (align, over) = if raw_over < -sheet_stack_over {
    (@ui.Align::AStart, sheet_step_key_at - sheet_grab_h)
  } else {
    (@ui.Align::AFirstLine, raw_over)
  }
  let mt_room = room(over)
  let clear_side = sheet_step_key_at + sheet_step_back_side + @ui.Space::S2.px()
  @ui.style(
    row=true,
    w=Full,
    align~,
    gap=if stepped || has_custom_end { S2 } else { S0 },
    pl=room(if stepped { sheet_step_key_at } else { clear_side }),
    pr=room(if has_custom_end { sheet_step_key_at } else { clear_side }),
    pb=S3,
    mt=mt_room,
  )
}
