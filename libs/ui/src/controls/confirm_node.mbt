// A confirm (confirm_dialog's) as nodes of the window's tree, made as it opens and let go once it has gone: a modal layer
// over the whole window (at its place in the window's stack of layers as what holds it says: presented_nodes), what is
// under it dimmed by the theme's scrim as far as its ground has come (@motion.ground_in, ground_out), taking presses (a
// press outside an alert does not close it: confirm_dialog's outside=false); in its middle the panel as confirm_dialog
// draws it (confirm_w wide at most, the window less dialog_margin; dialog_r round, the panel's ground, its line, its
// shadow; its title, its words, then cancel and the action at its foot's end), coming in by @motion.dialog_in and going
// by @motion.pop_out from the moments it opens and closes; read out a dialog named by its title. Escape, back and cancel
// close it (`cancel`); the action does `confirm`, and so does Enter where it can be undone (its default: not where
// `danger`). The focus on its own ground as it opens (confirm_dialog's: a layer that traps it with no stop of its
// own), back to what had it as it goes.

///|
/// A confirm in `parent` while `open()` (going over pop_out_ms once not): `title`, its `words`, `action` (solid red
/// when `danger`, the primary's otherwise) beside the library's cancel, with an optional red `warning`. Where it is in
/// the window's stack of layers is what holds it's (View::stacked on the root's node it is in: presented_nodes).
/// `shown`: as its layer is made (it opens); `gone`: once its way out is over (let go).
pub fn confirm_node(
  parent : @view.View,
  open : () -> Bool,
  title : () -> String,
  words : () -> String,
  action : () -> String,
  danger : Bool,
  cancel : () -> Unit,
  confirm : () -> Unit,
  warning? : String = "",
  facts? : Array[(String, String)] = [],
  body? : (@view.View) -> Unit,
  disabled? : () -> Bool = fn() { false },
  shown? : () -> Unit = fn() {  },
  gone? : () -> Unit = fn() {  },
  dims? : () -> Bool = fn() { true },
  covered? : () -> Bool = fn() { false },
) -> Unit {
  // (a press outside an alert does not close it: confirm_dialog's outside=false)
  dialog_layer_node(parent, open, cancel, shown~, gone~, dims~, covered~, fn(across, layer, look, veil) {
    confirm_panel(across, layer, look, veil, title, words, warning, facts, body, action, danger, cancel, confirm, disabled) |> ignore
    // (the focus on its own ground as it opens, as confirm_dialog's (an overlay that traps it, with no stop of its own:
    // the layer's own), Space doing nothing there, Enter its default's: its action unless `danger`; back to what had it
    // as it goes)
    layer
  })
}

///|
/// A dialog of the presenters' as nodes of the window's tree in `parent` while `open()` (going over pop_out_ms once not):
/// a modal layer over the whole window, what is under it dimmed as far as its ground has come, its panel (`panel`: built
/// in the row across the window's middle, looking as the look it is given says; the node given the focus as it opens)
/// in its middle, coming in by @motion.dialog_in and going by @motion.pop_out; Escape and back close it (`cancel`), and a
/// press outside its panel where `outside` (a dialog's; an alert's not). `shown` as its layer is made, `gone` once its
/// way out is over. Escape and back offered to `within` first (a step back within it: true where it took them so). What
/// is under it dimmed only while `dims` (read as it changes: one presented under it that dims
/// already, presenters' scrim_owner, and its ground clear). `first_stop`: the focus given as it opens to the first of
/// what it holds that takes it, where the panel names no node of its own for it (Ctx::overlay's initial_focus by
/// default: a panel's, with its fields; a confirm's ground is its own; asked once the panel is made, which may say its
/// ground keeps it: a search at hand by touch); `first_takes`: only to the first of them that says what
/// it holds (a dialog of nodes: what takes what is typed or the arrows), its ground keeping it where none does. `scrim`: what dims what is under it, as far as
/// its ground has come (the theme's; a stage's its own night, stage_scrim), over `ground_ms` (a stage's night its
/// surface, in by the time what it holds begins to come: stage_node).
fn dialog_layer_node(
  parent : @view.View,
  open : () -> Bool,
  cancel : () -> Unit,
  panel : (@view.View, @view.View, () -> @ui.Look, () -> Int64) -> @view.View,
  outside? : Bool = false,
  shown? : () -> Unit = fn() {  },
  gone? : () -> Unit = fn() {  },
  dims? : () -> Bool = fn() { true },
  covered? : () -> Bool = fn() { false },
  within? : () -> Bool = fn() { false },
  back_within? : () -> Bool,
  first_stop? : () -> Bool = fn() { false },
  first_takes? : (@view.Said) -> Bool,
  scrim? : () -> Int64 = fn() { @ui.tree_theme().scrim },
  ground_ms? : Double = confirm_ground_ms,
  night_with_ground? : Bool = false,
  top_share? : Double = 0.0,
  come? : @motion.Trans = @motion.dialog_in,
  come_ms? : Double = @motion.dialog_ms,
  go? : @motion.Trans = @motion.dialog_out,
  go_ms? : Double = @motion.dialog_out_ms,
) -> Unit {
  parent.show(
    open,
    fn(layer) {
      shown()
      layer.owns(gone) |> ignore
      // (how far in it is, its look's and its ground's, from the moment it opened; out from the moment it closed)
      let shown = @motion.NodeWay::new(0.0)
      let dim = @motion.NodeWay::new(0.0)
      layer.carries_until(fn() { dmax(shown.ends_at(), dim.ends_at()) }) |> ignore
      // (another dialog over it: it takes nothing then, dimmed over itself as what is under them is, coming and going
      // as that one's ground does)
      let veiled = @motion.NodeWay::new(0.0)
      layer.reacts(covered, fn(on) { veiled.go_ms(layer, if on { 1.0 } else { 0.0 }, confirm_ground_ms) }) |> ignore
      let veil = fn() { confirm_faded(@ui.tree_theme().scrim, veiled.shown(layer)) }
      // (what it holds made first, what it reads then waited for before it comes in: OpenGate)
      let gate = OpenGate::new()
      layer.reacts(fn() { layer.leaving() }, fn(going) {
        if going {
          gate.stop()
          shown.go_ms(layer, 0.0, go_ms, ease=Leave)
          dim.go_ms(layer, 0.0, go_ms, ease=Leave)
        } else {
          gate.go(layer, fn() {
            shown.go_ms(layer, 1.0, come_ms)
            dim.go_ms(layer, 1.0, ground_ms)
          })
        }
      })
      let look = fn() {
        let p = shown.shown(layer)
        if layer.leaving() {
          go.at(p, p)
        } else {
          come.at(p, p)
        }
      }
      // (a submenu row's menu in what it holds made in it: submenu_layer_lent)
      submenu_layer_lend(layer)
      panel_hover_lend(layer)
      layer
      .over(Is(true))
      // (`night_with_ground`: as far in as what it shows' ground (its look's, ground first): the night whole as its words
      // begin, gone only after they have, never words over the page's seen through a night not yet in)
      .ground(By(fn() {
        if !dims() {
          0L
        } else if night_with_ground {
          confirm_faded(scrim(), look().alpha)
        } else {
          confirm_faded(scrim(), dim.shown(layer))
        }
      }))
      // (in its middle by its size as laid out: centered's; the middle of the room the system's bars leave, over_room's)
      .padding(By(fn() {
        let (top, right, foot, left) = layer.clear()
        (left, top, right, foot)
      }))
      |> ignore
      // (over it the room `top_share` of the window's height says, where it says one: else as much as under it)
      layer.box(fn(s) {
        if top_share > 0.0 {
          s.height(By(fn() { Some(layer.window_h() * top_share) })).shrink(Is(0.0)) |> ignore
        } else {
          s.grow(Is(1.0)) |> ignore
        }
      })
      |> ignore
      let first_ref : Ref[@view.View?] = Ref(None)
      gate.collect(fn() {
      layer.box(fn(across) {
        across.row(Is(true)) |> ignore
        across.box(fn(s) { s.grow(Is(1.0)) |> ignore }) |> ignore
        first_ref.val = Some(panel(across, layer, look, veil))
        across.box(fn(s) { s.grow(Is(1.0)) |> ignore }) |> ignore
      })
      |> ignore
      })
      gate.seal(layer)
      layer.box(fn(s) { s.grow(Is(1.0)) |> ignore }) |> ignore
      let first = first_ref.val.unwrap()
      let use_first_stop = first_stop() && physical_equal(first, layer)
      let ov_ref : Ref[@headless.Overlay?] = Ref(None)
      @headless.overlay(
        layer,
        fn(_) { cancel() },
        modal=true,
        held_back_goes_on=true,
        dismiss_on_escape=true,
        dismiss_on_outside=false,
        inert=fn() { layer.leaving() },
        auto_focus=true,
        first_takes?=if use_first_stop { first_takes } else { None },
        initial_focus?=if use_first_stop { None } else { Some(first) },
        before_dismiss=fn(how) {
          match how {
            Escape => within()
            Back => back_within.unwrap_or(within)()
            Outside => false
          }
        },
        in_node=true,
        fn(_, ov) { ov_ref.val = Some(ov) },
      )
      |> ignore
      if outside {
        layer.on_drag(fn(d) {
          if d.kind == Down && ov_ref.val is Some(ov) && @signals.untracked(fn() { ov.is_top() }) {
            ov.dismiss(Outside)
          }
        })
        |> ignore
      }
    },
    leave=go_ms,
  )
}

///|
/// A panel over the whole window as a dialog of the presenters' is (dialog_layer_node's), in `parent` while `open()`: a
/// modal layer, what is under it dimmed by the theme's scrim as far as its ground has come in (over `ground_ms`), its
/// panel (`panel`: made in the row across the window, `top_share` of the window's height over it, given the layer and
/// its look as it comes and goes; the node given the focus as it opens) coming in as `come` says over `come_ms` and
/// going as `go` over `go_ms` (0: at once); Escape, back and a press outside its panel close it (`cancel`), Escape
/// offered to `within` first (true where it took it: a step back within it), back to `back_within` (none: `within`).
pub fn over_panel_node(
  parent : @view.View,
  open : () -> Bool,
  cancel : () -> Unit,
  panel : (@view.View, @view.View, () -> @ui.Look) -> @view.View,
  within? : () -> Bool = fn() { false },
  back_within? : () -> Bool,
  top_share? : Double = 0.0,
  come? : @motion.Trans = @motion.dialog_in,
  come_ms? : Double = @motion.dialog_ms,
  ground_ms? : Double = confirm_ground_ms,
  go? : @motion.Trans = @motion.dialog_out,
  go_ms? : Double = @motion.dialog_out_ms,
) -> Unit {
  // (its layer over all else in `parent` itself: dialog_layer_node's; nothing made while it is closed but that)
  dialog_layer_node(parent, open, cancel, fn(across, layer, look, _) { panel(across, layer, look) }, outside=true, within~, back_within?, top_share~, come~, come_ms~, ground_ms~, go~, go_ms~)
}

///|
/// The confirm's panel in `parent` (confirm_node's), as confirm_dialog's look: looking as `look()` says, its words as
/// far in as it says. Its cancel button.
#callsite(autofill(loc))
fn confirm_panel(
  parent : @view.View,
  layer : @view.View,
  look : () -> @ui.Look,
  veil : () -> Int64,
  title : () -> String,
  words : () -> String,
  warning : String,
  facts : Array[(String, String)],
  body : ((@view.View) -> Unit)?,
  action : () -> String,
  danger : Bool,
  cancel : () -> Unit,
  confirm : () -> Unit,
  disabled : () -> Bool,
  loc~ : SourceLoc,
) -> @view.View {
  let theme : () -> @ui.Theme = fn() { @ui.tree_theme() }
  let cancel_at : Ref[@view.View?] = Ref(None)
  parent.box(made_for=loc, fn(d) {
    d
    .width(By(fn() { Some(dmin(confirm_w, over_room(layer).0 - dialog_margin)) }))
    // (confirm_box: 24 in at its sides, 28 over its title, 8 between its title, its words and its foot)
    .padding(Is((dialog_pad, confirm_top, dialog_pad, 0.0)))
    .gap(Is(@ui.Space::px(S2)))
    .radius(Is(dialog_r))
    |> ignore
    dialog_surface_decorate(d)
    .alpha(By(fn() { look().alpha }))
    .scale(By(fn() { look().sx }))
    .offset(By(fn() { (look().dx, look().dy) }))
    .says(By(fn() { Some(@view.said(Dialog, label=title(), description=confirm_description(facts, words(), warning))) }))
    |> ignore
    corner_card_node(d, fn() { dialog_r }, inset=fn() { dialog_pad })
    // (all it holds as far in as its look says, past its own ground, edge and shadow: each part of it, its title, its
    // words, its foot and its buttons, the same, Look's `words` as a surface's are)
    let words_in = fn() { look().words }
    // (its title's row: unified 17/22pt modal title aligned on line 1 with the concentric 36pt Liquid Glass close key,
    // matching `panel_centred_node` and `ask_node` across tiers; `dialog_close_key_node` has `tab_stop=false` so the
    // alert's initial focus trap and backdrop `outside=false` stay intact)
    d.box(fn(h) {
      style_node(h, fn() { dialog_head })
      h.alpha(By(words_in)) |> ignore
      h.box(fn(t) {
        style_node(t, fn() {
          let inset = @ui.capsule_in(dialog_r, dialog_corner_key_side)
          dialog_title_line.then(@ui.style(mt=room(inset - confirm_top + head_line_drop(t, Xl2, leading=L7, row=dialog_corner_key_side))))
        }, in_row=true)
        t.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
        t.box(fn(w) {
          w
          .words(By(title), look=toast_words_look(Xl2, L7, 600, true))
          .ink(By(fn() { theme().color(Fg) }))
          .shrink(Is(1.0))
          .min_width(Is(Some(0.0)))
          |> ignore
        })
        |> ignore
      })
      |> ignore
      h.box(fn(at) {
        style_node(at, fn() { dialog_close_at(drop=head_line_drop(at, Xl2, leading=L7, h=dialog_corner_key_side, row=dialog_corner_key_side)) }, in_row=true)
        dialog_close_key_node(at, cancel) |> ignore
      })
      |> ignore
    })
    |> ignore
    match body {
      Some(draw) =>
        d.box(fn(wrap) {
          let mx = panel_card_in - dialog_pad
          wrap.margin(Is((mx, @ui.Space::px(S1), mx, 0.0))).alpha(By(words_in)) |> ignore
          draw(wrap)
        })
        |> ignore
      None =>
        confirm_facts_card_node(d, facts, panel_card_in - dialog_pad, dialog_card_corner, words_in, top_gap=true)
    }
    d.show(fn() { words() != "" }, at_once=true, fn(t) {
      t
      .words(By(words), look=toast_words_look(Meta, L6, 400, true))
      .ink(By(overlay_muted_ink))
      .alpha(By(words_in))
      |> ignore
    })
    if warning != "" {
      d.box(fn(t) {
        t
        .words(Is(warning), look=toast_words_look(Meta, L6, 400, true))
        .ink(By(fn() { theme().color(Danger) }))
        .alpha(By(words_in))
        |> ignore
      })
      |> ignore
    }
    // (its foot: its buttons at its end, 8 apart, 8 over them; as far from its foot and sides as its corner has them:
    // dialog_corner_foot; wraps when narrow or at large font size so the primary action stays on the bottom row)
    d.box(fn(f) {
      let at = @ui.capsule_in(dialog_r, button_height())
      f
      .row(Is(true))
      .lies_along(Is(End))
      .lines_up(Is(Some(Middle)))
      .gap(Is(@ui.Space::px(S2)))
      .wraps(By(fn() { Some(ask_foot_lines()) }))
      .padding(Is((at - dialog_pad, @ui.Space::px(S2), at - dialog_pad, at)))
      // (its buttons, their grounds and words, as far in as the rest of what it holds)
      .alpha(By(words_in))
      |> ignore
      // (going, they take nothing: what is leaving takes no press, focus or key; drawn as they were, going with it)
      let no = button_node(f, fn() { t("common.cancel") }, cancel, tone=Ghost)
      // (its action the default where it can be undone: Enter that nothing with the focus takes does it; one that cannot
      // be undone none, so that Enter never does it: the owner, 2026-11-16, after Apple's)
      button_node(f, action, confirm, tone=if danger { DangerSolid } else { Primary }, disabled~, default_on?=if danger {
        None
      } else {
        Some(fn() { !disabled() })
      })
      |> ignore
      cancel_at.val = Some(no)
    })
    |> ignore
    // (another dialog over it: dimmed over all of itself, its corners its own)
    d.box(fn(v) { v.over(Is(true)).radius(Is(dialog_r)).ground(By(veil)) |> ignore }) |> ignore
  })
  |> ignore
  cancel_at.val.unwrap()
}

///|
/// How long a confirm's ground takes to come (@motion.ground_in's).
let confirm_ground_ms : Double = 180.0

///|
/// Over its title: symmetric with `dialog_pad` (24pt), matching real iOS 27 Liquid Glass alerts (~22pt top inset).
let confirm_top : Double = 24.0

///|
/// Accessible description combining verification facts, body copy, and optional warning.
fn confirm_description(facts : Array[(String, String)], words : String, warning : String) -> String {
  let parts : Array[String] = []
  for kv in facts {
    let (k, v) = kv
    if v != "" {
      if k != "" {
        parts.push(k + ": " + v)
      } else {
        parts.push(v)
      }
    }
  }
  if words != "" {
    parts.push(words)
  }
  if warning != "" {
    parts.push(warning)
  }
  parts.join("\n")
}

///|
/// Renders the key-value fact rows inside a verification card.
#callsite(autofill(loc))
fn dialog_facts_rows_node(card : @view.View, shown : Array[(String, String)], loc~ : SourceLoc) -> Unit {
  for kv in shown {
    let (k, v) = kv
    if k == "" {
      words_node(loc~, card, fn() { v }, fn() { dialog_facts_hero }) |> ignore
    } else {
      card.box(made_for=loc, fn(line) {
        style_node(line, fn() { dialog_facts_kv })
        line.wraps(Is(Some(2.0))) |> ignore
        words_node(loc~, line, fn() { k }, fn() { dialog_facts_key }).shrink(Is(0.0)) |> ignore
        words_node(loc~, line, fn() { v }, fn() { dialog_facts_val }).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
      })
      |> ignore
    }
  }
}

///|
/// Internal verification card builder used by `confirm_panel`, `sheet_confirm_node`, and `menu_confirm_level_node`
/// with explicit horizontal inset/bleed `mx`, concentric corner radius `radius`, and optional fade `alpha`.
#callsite(autofill(loc))
fn confirm_facts_card_node(
  parent : @view.View,
  facts : Array[(String, String)],
  mx : Double,
  radius : Double,
  alpha : () -> Double,
  compact? : Bool = false,
  top_gap? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  let shown = facts.filter(fn(kv) { kv.1 != "" })
  if shown.is_empty() {
    return
  }
  parent.box(made_for=loc, fn(card) {
    style_node(card, fn() {
      let base = if compact { dialog_facts_popover_card } else { dialog_facts_card }
      let with_top = if top_gap { base.then(dialog_facts_top_gap) } else { base }
      if mx != 0.0 {
        with_top.then(@ui.style(mx=room(mx)))
      } else {
        with_top
      }
    })
    card.radius(Is(radius)).alpha(By(alpha)) |> ignore
    if !compact {
      card.min_height(Is(Some(dialog_card_corner * 2.0))) |> ignore
    }
    dialog_facts_rows_node(loc~, card, shown)
  })
  |> ignore
}

///|
/// A quiet concentric verification card (`bg=A(Fg,O5)`, `dialog_card_corner` in dialogs/sheets or `row_corner` in
/// anchored popovers) listing key-value facts `(label, value)` people must verify before acting, keeping dialog and
/// sheet titles fixed and short while making variable-length identity details scannable.
#callsite(autofill(loc))
pub fn dialog_facts_card_node(
  parent : @view.View,
  facts : Array[(String, String)],
  inset_out? : Bool = true,
  loc~ : SourceLoc,
) -> Unit {
  let shown = facts.filter(fn(kv) { kv.1 != "" })
  if shown.is_empty() {
    return
  }
  parent.box(made_for=loc, fn(card) {
    let small = in_small_panel_node(card)
    style_node(card, fn() {
      if small {
        dialog_facts_popover_card
      } else if inset_out {
        dialog_facts_card.then(panel_card_out_node(card))
      } else {
        dialog_facts_card
      }
    })
    card.radius(Is(if small { row_corner } else { dialog_card_corner })) |> ignore
    if !small {
      card.min_height(Is(Some(dialog_card_corner * 2.0))) |> ignore
    }
    dialog_facts_rows_node(loc~, card, shown)
  })
  |> ignore
}

///|
/// A quiet concentric row group card (`panel_card_group` + `panel_card_rows` + `dialog_card_corner` + `on_card_lent`)
/// for interactive rows inside a confirm dialog or sheet `body` (e.g. `choice_row_node`), matching
/// `dialog_facts_card_node` horizontally (`inset_out=false` inside `confirm`'s `body` wrapper) and preserving
/// concentric row hover corners on both phone sheets and desktop dialogs.
#callsite(autofill(loc))
pub fn dialog_group_node(
  parent : @view.View,
  rows : (@view.View) -> Unit,
  inset_out? : Bool = true,
  loc~ : SourceLoc,
) -> Unit {
  let at = part_of(parent)
  parent.box(made_for=loc, fn(k) {
    style_node(k, fn() {
      if inset_out {
        panel_card_group.then(panel_card_rows).then(panel_card_out_node(k))
      } else {
        panel_card_group.then(panel_card_rows)
      }
    })
    k
    .lends(on_card_lent, true)
    .lends(part_at, { ..at, list: at.look is Wide, card: false })
    .lends(panel_in_lent, { ..panel_in_of(k), small: false, sides: panel_card_in, words: 0.0 })
    |> ignore
    corner_card_node(k, fn() { dialog_card_corner }, inset=fn() { corner_inset })
    rows(k)
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let dialog_facts_card : @ui.Style = @ui.css("w=Full px=S4 py=S3 gap=S1_5 bg=A(Fg,O5) clip justify=JCenter")

///|
// kept across runs: a value (no field of it changes)
let dialog_facts_popover_card : @ui.Style = @ui.css("w=Full py=S2_5 gap=S1_5 bg=A(Fg,O5) clip").then(@ui.style(px=room(text_in - panel_pad)))

///|
// kept across runs: a value (no field of it changes)
let dialog_facts_top_gap : @ui.Style = @ui.css("mt=S1")

///|
// kept across runs: a value (no field of it changes)
let dialog_facts_kv : @ui.Style = @ui.css("row w=Full gap=S2 align=AFirstLine")

///|
// kept across runs: a value (no field of it changes)
let dialog_facts_key : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, dark=@ui.text_patch(color=Over(Muted, A(Fg, O95))))

///|
// kept across runs: a value (no field of it changes)
let dialog_facts_val : @ui.TextStyle = @ui.text_style(size=Meta, weight=Semibold, color=Fg)

///|
// kept across runs: a value (no field of it changes)
let dialog_facts_hero : @ui.TextStyle = @ui.text_style(size=Ui, weight=Semibold, color=Fg, w=Full)

///|
/// `colour` as far in as `t` (0 to 1): its alpha so much of its own.
fn confirm_faded(colour : Int64, t : Double) -> Int64 {
  let k = if t > 1.0 { 1.0 } else if t < 0.0 { 0.0 } else { t }
  let a = ((colour & 0xFFL).to_double() * k).round().to_int64()
  (colour & 0xFFFFFF00L) | a
}
