// A page's parts (page.mbt) as nodes of the window's tree, made once: its frame (back over its large title, what it is
// for, its blocks in the page's room, all of it scrolling), a heading, a group's card and the rows on it that go
// somewhere (link_row's), each as page.mbt draws it, its styles the same (their words through @ui.style_words), what
// changes bound to what it is told: the frame's back and room, the words, the language, the theme. A page made so is
// laid out as wide as its frame gives it (look_for that width), made again only as that arrangement changes; it lends
// it to all it holds (View::lends), and each part reads it from where it is made (look_node, part_of), never as it is
// drawn: narrow here, wide in page_wide_node.mbt.

///|
/// Whether the hand is on `v` as the theme answers it: a mouse over it or pressing it, a finger pressing it; the
/// keyboard's focus shown on it (what lights a row, a button: c.lit's).
pub fn lit_node(v : @view.View) -> Bool {
  v.focus_shown() ||
  (match @ui.pointing() {
    Mouse => v.pointed() || v.press_shown()
    Finger => v.press_shown()
  })
}

///|
/// Whether a mouse is over `v` (an old view's `hovered`: a pointer's alone, no finger's).
pub fn hovered_node(v : @view.View) -> Bool {
  @ui.pointing() is Mouse && v.pointed()
}

///|
/// Whether the hand is on `v` or on what it holds (lit_node's, a mouse over any of it: as an old view's row is hovered
/// by any of its parts, its keys among them).
pub fn lit_in_node(v : @view.View) -> Bool {
  lit_node(v) || (@ui.pointing() is Mouse && v.pointed_in())
}

///|
/// `v` pressed as an old view's box with an id is (a tap on it, a mouse's let go on it, Enter or Space with the
/// keyboard's focus on it, a screen reader's Activate), `press` done then; while `on` says so (a box given no id: none
/// of these). Nothing drawn of it: what it draws as the hand is on it is its own (lit_node).
pub fn presses_node(v : @view.View, press : () -> Unit, on? : () -> Bool = fn() { true }) -> Unit {
  // (taken by the keyboard's focus as it is pressed, with a concentric focus ring when navigated by keyboard)
  v.presses(By(on)).focusable(By(on)).focus_ring_theme().on_press(press) |> ignore
  let on_it = fn(d : @view.Drag) { v.finger_target(d.wx, d.wy) }
  v.gesture(
    @ui.touch_slop(),
    tap=fn(d) { if on_it(d) { press() } },
    drag=fn(d) { if d.kind == Up && @ui.pointing() is Mouse && on_it(d) { press() } },
  )
  |> ignore
}

///|
/// Marks `v` to draw the theme's outer concentric focus ring while keyboard focus is shown on it (`Is`, zero bindings).
pub fn focus_ring_node(v : @view.View) -> Unit {
  if @glass.in_liquid_pill(v) {
    v.focus_ring(Is(Some((-1.5, -1.5, 0L)))) |> ignore
  } else {
    v.focus_ring_theme() |> ignore
  }
}

///|
/// Layers `color` (`Hover` by default) over `target`'s own `ground` (`View::ground_over`, never replacing a `Surface`,
/// `Card` or semantic ground underneath) while `on()` holds and the hand or keyboard is on `by` (`target` by default).
pub fn hover_ground_node(
  target : @view.View,
  by? : @view.View,
  on? : () -> Bool = fn() { true },
  extra? : () -> Bool = fn() { false },
  lit? : (() -> Bool)? = None,
  color? : () -> Int64 = fn() { @ui.tree_theme().color(Hover) },
) -> Unit {
  let src = by.unwrap_or(target)
  let lit_fn = lit.unwrap_or(fn() { lit_node(src) })
  let active = fn() { on() && (lit_fn() || extra()) }
  let fade = @motion.hover_fade(target, active, duration_ms=dur_ms, instant_off=fn() { @ui.pointing() is Finger })
  target.ground_over(By(fn() {
    // (read as it was before the fade, untracked: View::ground_over still learns it follows the hand and the focus,
    // its corners' and focus's checks, with no further subscription)
    @signals.untracked(active) |> ignore
    let p = fade()
    if p <= 0.0 {
      0L
    } else {
      let c = color()
      if p >= 1.0 || c == 0L {
        c
      } else {
        let a = ((c & 0xFFL).to_double() * p).round().to_int64()
        (c & 0xFFFFFF00L) | a
      }
    }
  }))
  |> ignore
}

///|
/// `v` pressed as presses_node's is, and held: `held` once a finger or the pointer has been down on it `held_ms`
/// without leaving it (a row's menu), `down` as one goes down on it (where, in the window: its Drag), `up` as it is let
/// go however it ends (after `press` where it is pressed).
pub fn presses_held_node(
  v : @view.View,
  press : () -> Unit,
  held_ms : Double,
  held : (@view.Drag) -> Unit,
  down? : (@view.Drag) -> Unit = fn(_) {  },
  up? : () -> Unit = fn() {  },
) -> Unit {
  v.presses(Is(true)).focusable(Is(true)).focus_ring_theme().on_press(press) |> ignore
  let on_it = fn(d : @view.Drag) { v.finger_target(d.wx, d.wy) }
  v.gesture(
    @ui.touch_slop(),
    press=fn(d) { down(d) },
    tap=fn(d) {
      if on_it(d) {
        press()
      }
      up()
    },
    hold=(held_ms, held),
    drag=fn(d) {
      match d.kind {
        Up => {
          if @ui.pointing() is Mouse && on_it(d) {
            press()
          }
          up()
        }
        // (called off: taken by what scrolls under it, say)
        Off => up()
        _ => ()
      }
    },
  )
  |> ignore
}

#callsite(autofill(loc))
fn rippled_look(
  v : @view.View,
  corner : @view.Live[Double],
  press : () -> Unit,
  ink? : () -> Int64 = fn() { @motion.ripple_ink },
  pointer? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  // (a pointer's press lights its ground: press_ripple's)
  let rippled = press_look(loc~, v, corner, fn() { false }, ink~, pointer~)
  let on_it = fn(d : @view.Drag) { v.finger_target(d.wx, d.wy) }
  v.gesture(
    @ui.touch_slop(),
    press=rippled.down,
    tap=fn(d) {
      (rippled.tapped)(d)
      if on_it(d) {
        press()
      }
    },
    drag=fn(d) {
      // (a mouse's moved on it past the slop: still a press as it is let go on it, as a click is)
      if d.kind == Up && @ui.pointing() is Mouse && on_it(d) {
        press()
      }
    },
  )
  |> ignore
}

///|
/// `v` pressed as an old view's box with an id is (Ctx::on_press: a tap, a mouse's click, Enter or Space with the focus,
/// a screen reader's press): `press` done then; its ripple and sink as `corner` rounds it (press_look); read out as
/// `role` named `label`, and whether it is the one chosen where `selected` says (None: says nothing of it).
#callsite(autofill(loc))
fn pressed_node(
  v : @view.View,
  press : () -> Unit,
  corner : @view.Live[Double],
  role : @view.Role,
  label : () -> String,
  selected? : () -> Bool? = fn() { None },
  loc~ : SourceLoc,
) -> Unit {
  v
  .presses(Is(true))
  .focusable(Is(true))
  .focus_ring_theme()
  .says(By(fn() { Some(@view.said(role, label=label(), selected?=selected())) }))
  .on_press(press)
  |> ignore
  rippled_look(loc~, v, corner, press)
}

///|
/// `v` pressed as pressed_node has it (a tap, a mouse's click, Enter or Space with the focus, a screen reader's press),
/// `press` done then, rippling round its `corner` (@motion.ripple's, as nodes); read out a button named `label`.
#callsite(autofill(loc))
pub fn rippled_node(
  v : @view.View,
  press : () -> Unit,
  corner : Double,
  label : () -> String,
  loc~ : SourceLoc,
) -> Unit {
  pressed_node(loc~, v, press, Is(corner), Button, label)
}

///|
/// A search whose list is a page's list of its own (⌘K's, the search page's): mbui's headless combobox
/// (`@headless.combobox`) in the node that holds its field, its options made by `ripple_option_node` in that list's
/// rows, its list by `SearchCombo::list_node`.
pub struct SearchCombo {
  priv cb : @headless.Combobox[String]
}

///|
/// Node `v` (what holds a search's field) the combobox of that search (`@headless.combobox` in `v` itself), called
/// `label`: `keys` its options shown now, in order, `active` the one the keys are on (the caller's) and `activate` told
/// one to move them to, by the keys or a press; `choose` told the one chosen (a press on one, just made active; Enter on
/// the active one where the keymap gives Enter to it: `combobox_bindings`); `chosen` the one read out selected; `moved`
/// told the one the keys made active (what the list brings into sight). ↓ and ↑ go no further than the ends. Its
/// combobox.
#callsite(autofill(loc))
pub fn search_combo_node(
  v : @view.View,
  label : () -> String,
  keys : () -> Array[String],
  active : () -> String?,
  activate : (String?) -> Unit,
  choose : (String) -> Unit,
  chosen? : () -> String? = fn() { None },
  moved? : (String) -> Unit = fn(_) {  },
  loc~ : SourceLoc,
) -> SearchCombo {
  let made : Ref[@headless.Combobox[String]?] = Ref(None)
  @headless.combobox(
    v,
    label,
    keys,
    active,
    activate,
    choose,
    fn(_, cb) { made.val = Some(cb) },
    chosen~,
    wraps=false,
    moved~,
    in_node=true,
    made_for=loc,
  )
  |> ignore
  { cb: made.val.unwrap() }
}

///|
/// Node `l` (the search's list, what scrolls its lines) the combobox's listbox, called as the combobox is.
pub fn SearchCombo::list_node(self : SearchCombo, l : @view.View) -> Unit {
  self.cb.listbox(l, fn(_) {  }, in_node=true) |> ignore
}

///|
/// Node `v` an option of search `combo` (`@headless.Combobox::option` in its node, read out an option called
/// `label()`, selected as the combobox says; taking no focus), its key `key()`: rippling round its `corner` as a finger
/// or the pointer presses it, as rippled_node's, that press the option's (made active and chosen).
#callsite(autofill(loc))
pub fn ripple_option_node(
  v : @view.View,
  combo : SearchCombo,
  key : () -> String,
  label : () -> String,
  corner : Double,
  loc~ : SourceLoc,
) -> Unit {
  combo.cb.option(v, key, label, in_node=true, made_for=loc, fn(o, opt) {
    rippled_look(loc~, o, Is(corner), fn() { opt.press() })
  })
  |> ignore
}

///|
/// A button in `parent` of mbui's headless button (`@headless.button`: read out a button named `label()`, `press` done
/// as it is pressed, however it came), rippling as a finger or the pointer presses it (press_look's, heard through its
/// `Hold`, as media_key_node's): `look` lays it out and draws it as it is made, saying how round it is (the ripple's
/// corner, one following where it stands, as its ground's does). The node.
#callsite(autofill(loc))
pub fn ripple_button_node(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  look : (@view.View, @headless.Button) -> @view.Live[Double],
  loc~ : SourceLoc,
) -> @view.View {
  let rippled : Ref[PressLook?] = Ref(None)
  @headless.button(
    made_for=loc,
    parent,
    label,
    fn(_) { press() },
    // (no hold of its own: a finger held on it still presses it as it is let go on it, as rippled_node's)
    hold=@headless.Hold::new(
      @ui.touch_slop(),
      @ui.long_press_ms,
      fn() { false },
      down=fn(d) { if rippled.val is Some(r) { (r.down)(d) } },
      tapped=fn(d) { if rippled.val is Some(r) { (r.tapped)(d) } },
    ),
    fn(v, b) {
      let corner = look(v, b)
      // (a pointer's press lights its ground: press_ripple's)
      rippled.val = Some(press_look(loc~, v, corner, fn() { false }, pointer=false))
    },
  )
}

///|
/// Words of `style` in node `w`, `words` as they are said, cut short on their line where `style` says so: `w=Cut`, or,
/// on one line, filling it (`w=Full`), as an old view's line of `Fill` says it may be cut (ui's Ctx::squeeze_cut_said).
pub fn styled_words(w : @view.View, words : () -> String, style : () -> @ui.TextStyle) -> @view.View {
  styled_look(w.words(By(words)), style)
}

///|
/// Node `w`'s words (plain or in pieces), said already, set in `style` as styled_words sets them: `w`.
fn styled_look(w : @view.View, style : () -> @ui.TextStyle) -> @view.View {
  w.words_look(By(fn() { @ui.style_words(style()) })).ink(By(fn() { @ui.style_ink(style()) })) |> ignore
  let (cut, ellipsis, tabular) = @signals.untracked(fn() {
    let said = style()
    let cut = @ui.style_cut(said)
    (cut, !cut && @ui.style_fills(said) && !@ui.style_words(said).wrap, @ui.style_tabular(said))
  })
  if tabular is Some(_) {
    w.words_tabular(Is(tabular)) |> ignore
  }
  if cut {
    // (cut short where their line has not the room across: given way along a row, never squeezed down, View::cuts)
    w.cuts(Is(true)).min_width(Is(Some(0.0))).allow_ellipsis(Is(true)) |> ignore
  } else if ellipsis {
    // (its say alone, not how it is laid out: how wide it is is what holds it lays out, as it was)
    w.allow_ellipsis(Is(true)) |> ignore
  }
  w
}

///|
/// What a page made once holds, in its order (page_node's): what stands over it, back, its large title, what it is for,
/// its blocks by their keys; the room at its foot its list's end_room, no item of it.
#derive(Eq, Hash)
priv enum PageItem {
  Top
  Title
  Head
  Lead
  Block(String)
}

///|
/// A page titled `title` in node `v` (page's, as nodes), laid out as a page as wide as its frame gives it is (`width`:
/// look_for that width, never what it holds as last laid out; none given, narrow): narrow (narrow_page_node) or wide
/// (wide_page_node), made again only as the arrangement changes, what it shows in either bound to what it is told.
/// Its arrangement lent to all of it, what comes to be shown in it later as well (look_node, part_of): its parts take
/// their form from where they are made, nothing said round their making. In either: back where the frame says it goes
/// (`on_back` as it is pressed), its title, what it is for (`lead`) under it, what it does (`actions`) at its title's
/// line's end, then its blocks, those `blocks` names now by their keys, each made by `block`, then the frame's room at
/// its foot; all of it scrolling in the page, each part made only while it shows (View::scrolls_window). What it says
/// of itself told `said` as that changes (a frame's bar that names it: its title, and what it is for by a mark beside
/// it, `about`). Where its list is scrolled to its own, the same through its arrangements, or kept by whoever holds it
/// (`scroll`: a page of parts, each part's page its own as it was left). `head`: a head of its own in place of its
/// title, which says its name (an account's: own_head_node), made where the title would be (under the frame's bar that
/// names it too); narrow, under back where the frame gives that, back's line its first, what the page does (`actions`)
/// at that line's end (own_head's back_line), told the head as it is made (head_back_holds). `near_foot`: a page more
/// asked as its list is scrolled near its foot while it has more (View::scrolls_window's). `small`: what the page is
/// of, over its large title, narrow (page's `small`: LargeTitle's small line). `back_as`: back, where the frame gives
/// it, said so ("": as the frame says it), the page knowing what it goes back to by name (a station's profiles: that
/// station's), told the frame's bar that names it as well (PageSaid's `back`).
pub fn page_node(
  v : @view.View,
  title : () -> String,
  blocks : () -> Array[String],
  block : (@view.View, String) -> Unit,
  on_back~ : () -> Unit,
  frame? : () -> PageFrame = fn() { no_frame },
  lead? : () -> String = fn() { "" },
  about? : () -> String = fn() { "" },
  actions? : (@view.View) -> Unit,
  said? : (PageSaid) -> Unit,
  width? : () -> Double,
  scroll? : @view.Scroll,
  tips? : TipLayer,
  head? : (@view.View) -> Unit,
  near_foot? : (Double, () -> Bool, () -> Unit),
  small? : () -> String = fn() { "" },
  back_as? : () -> String = fn() { "" },
  reused? : (String) -> Int?,
  make_reused? : (@view.View, Int, () -> String) -> Unit,
) -> Unit {
  // (what it says of itself to the frame's bar that names it, as that changes, whole: the frame's own to keep)
  match said {
    Some(f) => v.reacts(fn() { { title: title(), about: about(), back: back_as() } }, f)
    None => ()
  }
  // (back, where the frame gives it, said as the page says it where it says it: `back_as`)
  let frame_given = frame
  let frame = fn() {
    let f = frame_given()
    match (f.back, back_as()) {
      (Some(_), b) if b != "" => { ..f, back: Some(b) }
      _ => f
    }
  }
  v.grow(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
  let look = match width {
    Some(w) => fn() { look_for(w()) }
    None => fn() { Narrow }
  }
  // (a page's list: it moves as the platform's lists do, its slop the host's)
  let own_scroll = @view.Scroll::list()
  // (what is said of what the pointer rests on, its about's mark's: in a layer of its own over the page, past its list,
  // which cuts what it holds to it)
  // (the frame's, over all of the window where it gives one; else its own)
  let tips_at : Ref[@view.View?] = Ref(None)
  let own_tips = tips is None
  let tips = match tips {
    Some(t) => t
    None => TipLayer::new(fn() { tips_at.val })
  }
  v.pick(look, fn(p, l) {
    p.grow(Is(1.0)).min_height(Is(Some(0.0))).lends(part_at, { look: l, section: false, list: false, card: false }) |> ignore
    // (where its list is scrolled to, kept by whoever holds the page where it says (a part of a page a page each,
    // each as it was left), else the page's own; the same through its arrangements)
    let scroll = match scroll {
      Some(s) => s
      None => own_scroll
    }
    match l {
      Narrow =>
        narrow_page_node(p, title, blocks, block, on_back, frame, lead, actions, scroll, head, near_foot, small, reused, make_reused)
      Wide =>
        wide_page_node(p, title, blocks, block, on_back, frame, lead, actions, scroll, about, tips, head, near_foot, reused, make_reused)
    }
  })
  // (its own layer only where it has what is for by a mark to say: nothing over a page that has none)
  if own_tips {
    v.show(fn() { about() != "" }, fn(t) {
      t.over(Is(true)) |> ignore
      tips_at.val = Some(t)
    })
  }
}

///|
/// Where a part of a page made once is (page_node's, lent to all of it): how the page is laid out, whether it is in a
/// section of a wide page (wide_alone's), whether on a list's card (its rows a wide list's: wide_in_list's), and
/// whether on a card of words (a wide group's card, page_card_node's: its rows its padding in, a control at their end
/// held out of its corner where that is rounder).
priv struct PartAt {
  look : Look
  section : Bool
  list : Bool
  card : Bool
}

///|
// kept across runs: what each page made once lends (View::lends), let go with it
let part_at : @view.Lent[PartAt] = @view.Lent::new()

///|
/// Whether a page made once is in a panel of its own (the tape's, laid out Medium): lent by what holds it (the tape's
/// tape_made) to all of it, so what it makes reads it however late it is made (a block scrolled to, made then):
/// group_node, page_block. None lent, in a window's whole (a phone's). How wide the page is is another matter (look).
// kept across runs: what a tape's panel lends the page made in it, let go with it
pub let pane_lent : @view.Lent[Bool] = @view.Lent::new()

///|
/// Whether node `v` of a page made once is in a panel of its own (pane_lent).
fn in_pane_node(v : @view.View) -> Bool {
  v.lent(pane_lent).unwrap_or(false)
}

///|
/// Where node `v` of a page made once is (page_node's: lent it); narrow, in nothing, outside one.
fn part_of(v : @view.View) -> PartAt {
  v.lent(part_at).unwrap_or({ look: Narrow, section: false, list: false, card: false })
}

///|
/// What is made in node `v` laid out as a page laid out `look` lays out its parts (what a frame puts by a page made once,
/// as its page is: a bar's actions), in no section or list of it.
pub fn look_lent(v : @view.View, look : Look) -> Unit {
  v.lends(part_at, { look, section: false, list: false, card: false }) |> ignore
}

///|
/// What a page made once does, put in a pane's bar by the frame (the tape's), made in node `v`: laid out as a wide
/// page's are whatever the page's width (the old pane bar called them outside the page's look: Wide where none is said).
pub fn pane_bar_actions_lent(v : @view.View) -> Unit {
  look_lent(v, Wide)
}

///|
/// How tall what a page made once does stands in a pane's bar (pane_bar_actions_lent's look), as the page says it
/// (`side`, by the look it is laid out in).
pub fn pane_bar_actions_side(side : (Look) -> Double) -> Double {
  side(Wide)
}

///|
/// What a page made once does, put in a phone's top bar at its end by the frame (a place's), made in node `v`: laid out
/// as a narrow page's at a head's end are (the old top bar's with_look(Narrow, …), head_end's).
pub fn top_bar_actions_lent(v : @view.View) -> Unit {
  look_lent(v, Narrow)
}

///|
/// How the page node `v` is in is laid out (page_node's), narrow outside one: what a part made in it reads as it is
/// made, however late.
pub fn look_node(v : @view.View) -> Look {
  part_of(v).look
}

///|
/// A row standing on a page's ground, no card under it (a link row, its words text_in into its own ground), made by
/// `make` in `parent`, a page's block: reaching out past the block by as much as puts its words on the line the page's
/// title and its headings start on, its ground (lit under the hand, rippling) past them by its own room: narrow, 12
/// into the page's room (heading_node's, the title's 24), wide on its column's edge (wide_head_node's title and what is
/// under it).
#callsite(autofill(loc))
pub fn ground_row_node(parent : @view.View, make : (@view.View) -> Unit, loc~ : SourceLoc) -> Unit {
  let out = match look_node(parent) {
    Narrow => text_in - 12.0
    Wide => text_in
  }
  parent.box(made_for=loc, fn(row) {
    row.margin(Is((-out, 0.0, -out, 0.0))) |> ignore
    make(row)
  })
  |> ignore
}

///|
/// A narrow page made once (narrow_page's) in node `v`: under what stands over it as the frame says (`frame`'s top),
/// back where the frame says it goes (TopBack: its chevron and its words), its large title (as far down as a wide
/// page's head where nothing is over it), what it is for under it, what it does in its title's line after the title,
/// at its end, scrolling with it, then its blocks in the page's room (page_block), and 30 under the last, then the
/// frame's room at its foot; each part made only while it shows (as narrow_list's old list builds only the rows in
/// view).
#callsite(autofill(loc))
fn narrow_page_node(
  v : @view.View,
  title : () -> String,
  blocks : () -> Array[String],
  block : (@view.View, String) -> Unit,
  on_back : () -> Unit,
  frame : () -> PageFrame,
  lead : () -> String,
  actions : ((@view.View) -> Unit)?,
  scroll : @view.Scroll,
  head : ((@view.View) -> Unit)?,
  near_foot : (Double, () -> Bool, () -> Unit)?,
  small : () -> String,
  reused : ((String) -> Int?)?,
  make_reused : ((@view.View, Int, () -> String) -> Unit)?,
  loc~ : SourceLoc,
) -> Unit {
  // (a head of its own under back: back's line its first, what the page does at that line's end, own_head's)
  let pushed_narrow = fn() {
    let f = frame()
    f.back is Some(_) && !f.named
  }
  let back_holds = fn() { head is Some(_) && pushed_narrow() }
  v.lends(head_back_holds, back_holds) |> ignore
  if !@signals.untracked(fn() { frame().named }) {
    v.lends(pushed_narrow_lent, pushed_narrow) |> ignore
  }
  // (its blocks as last read, and whether their last change put another set in their place: another part of the page, or
  // what it shows as it is answered in place of what it showed waiting or empty, there at once: pg_blocks_read)
  let was : Ref[Set[String]] = Ref(Set([]))
  let other = Ref(false)
  let back_bar_h = fn(node : @view.View) -> Double {
    node.words_redone() |> ignore
    let title_h = if head is Some(_) {
      0.0
    } else {
      let t = @ui.tree_theme()
      let main_h = node_sp(node, t.text_size(Title).1)
      let sub_h = if small() != "" { node_sp(node, t.text_size(Caption).1) } else { 0.0 }
      main_h + sub_h
    }
    let (top_pad, _) = narrow_back_bar_pads(frame().top)
    top_pad + dmax(pg_back_pill_h, title_h) + pg_back_foot
  }
  let items = fn() -> Array[PageItem] {
    let f = frame()
    let out = []
    if f.top > 0.0 || (f.back is Some(_) && !f.named) {
      out.push(Top)
    }
    if head is Some(_) {
      out.push(Head)
    } else if !f.named && f.back is None {
      out.push(Title)
    }
    if lead() != "" {
      out.push(Lead)
    }
    for k in pg_blocks_read(was, other, blocks()) {
      out.push(Block(k))
    }
    out
  }
  v.box(made_for=loc, fn(sc) {
    sc.grow(Is(1.0)) |> ignore
    // (a block of the page's come or gone by data makes its way, the list's (View::comes); what the frame keeps over it
    // (a status bar's room, a back line, a title as the frame names it or not) there and gone at once, as the window
    // and the frame are no cause of a way)
    // (what stands over it (a status bar) coming to another height after the page is laid out while it is at its top:
    // its top brought to the top again, back and its title under it, never held where it was read, under the bar)
    let place : @view.ListPlace[PageItem] = @view.ListPlace::new()
    let top_was = Ref(@signals.untracked(fn() { frame().top }))
    sc.reacts(fn() { frame().top }, fn(top) {
      if top != top_was.val {
        top_was.val = top
        if top > 0.0 && scroll.at(sc.tree) <= 0.5 {
          place.bring(Top)
        }
      }
    })
    sc.scrolls_window(
      scroll,
      items,
      bar=@ui.tree_scroll_bar(),
      est=pg_block_est,
      comes=fn(k) { !other.val && k is Block(_) },
      goes=fn(k) { !other.val && k is Block(_) },
      near_foot?,
      place~,
      // 30 under the last (in a panel of its own, its last card as far from its foot as from its sides: page_foot),
      // then the frame's room: the list's end_room, no block of it, so blocks told after the page shows come in under
      // its top, never over a block of room alone in it, the page at its end
      end_room=fn() { page_foot(sc) + frame().foot },
      // (a block of a kind `reused` gives put by as it no more shows and taken by the next of its kind, made in the
      // page's room as `block` makes one (below), its kind and its key as it is now given `make_reused`)
      reused?=reused.map(fn(r) {
        fn(item) {
          match item {
            Block(k) => r(k)
            _ => None
          }
        }
      }),
      make_reused?=make_reused.map(fn(m) {
        fn(s, item) {
          with_look(Narrow, fn() {
            let kind = s.reused_kind().unwrap_or(0)
            s.grow(Is(1.0)) |> ignore
            page_block(s, fn(room) {
              m(room, kind, fn() {
                match item() {
                  Block(k) => k
                  _ => ""
                }
              })
            })
          })
        }
      }),
      fn(s, item) {
      with_look(Narrow, fn() {
        match item {
          // under what stands over it (a status bar and/or floating top bar)
          Top =>
            s.height(By(fn() {
              let f = frame()
              let bar = if f.back is Some(_) && !f.named {
                back_bar_h(s) + pg_back_content_gap
              } else {
                0.0
              }
              Some(f.top + bar)
            }))
            |> ignore
          // a head of its own in place of its title, in the page's room as its cards are (pg_card_room: 10 under it;
          // under the frame's bar that names it, 8 under that too: pg_barred_head)
          Head =>
            match head {
              Some(h) =>
                page_block(s, fn(room) {
                  room.box(fn(b) {
                    b.padding(By(fn() { (0.0, if frame().named { pg_head_named_top } else { 0.0 }, 0.0, page_card_foot) })) |> ignore
                    h(b)
                  })
                  |> ignore
                })
              None => ()
            }
          // its large title (a place's top page: none, the frame's bar names it)
          Title => {
            s
            .padding(By(fn() {
              let f = frame()
              let alone = f.back is None && f.top <= 0.0
              (pg_title_x, if alone { pg_title_alone_top } else { 0.0 }, pg_title_end, pg_title_foot)
            }))
            |> ignore
            // (what it is of, over its large title: LargeTitle's small line)
            s.show(fn() { small() != "" }, fn(w) { styled_words(w, small, fn() { secondary }) |> ignore })
            s.box(fn(l) {
              // (one line while its title at its least and what it does at the least that comes to have the room
              // beside each other; else what it does, all of it, under the title at the same end, the line's end:
              // View::wraps_at_least, from the least each part says of itself as it is laid out)
              l
              .row(Is(true))
              .gap(Is(pg_title_gap))
              .wraps(Is(Some(pg_title_lines)))
              .wraps_at_least(Is(true))
              .lies_along(Is(End))
              .lines_up(Is(Some(Middle)))
              |> ignore
              l.box(fn(w) {
                // (as wide as its words, sharing the line's lack with what is at its end by their widths, 80 at least:
                // pg_title_words' in a row; alone in its line, all of it)
                w.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(pg_title_least))) |> ignore
                w.box(fn(t) { styled_words(t, title, fn() { pg_title }) |> ignore }) |> ignore
              })
              |> ignore
              // what it does at its line's end (head_end's: a row of them each 10 apart, as the title's line has them),
              // giving way first where the line has not the room, each down to the least it says: its title kept whole
              match actions {
                Some(f) =>
                  l.box(fn(a) {
                    a.row(Is(true)).gap(Is(pg_title_gap)).lines_up(Is(Some(Middle))).shrink(Is(1.0)) |> ignore
                    f(a)
                  })
                  |> ignore
                None => ()
              }
            })
            |> ignore
          }
          // what it is for
          // (a block of the page's, in its room as the rest: narrow_page's)
          Lead =>
            page_block(s, fn(room) {
              room.box(fn(l) {
                l.padding(Is((pg_lead_x, 0.0, pg_lead_x, pg_lead_foot))) |> ignore
                l.box(fn(w) { styled_words(w, lead, fn() { pg_lead }) |> ignore }) |> ignore
              })
              |> ignore
            })
          // what it holds, each block in the page's room (as tall as its slot, on a host's pixels whole pixels tall,
          // for what grows in it to reach the next: a card's pieces, card_piece_node)
          Block(k) => {
            s.grow(Is(1.0)) |> ignore
            page_block(s, fn(room) { block(room, k) })
          }
        }
      })
    })
    |> ignore
  })
  |> ignore
  if !@signals.untracked(fn() { frame().named }) {
    v.show(fn() { frame().back is Some(_) }, at_once=true, fn(bar) {
      bar.over(Is(true)).lies_along(Is(Start)) |> ignore
      top_scroll_edge_node(
        bar,
        fn(s) { frame().top + back_bar_h(s) + 24.0 },
        fn(s) { back_bar_h(s) + 24.0 },
        bg=fn() { theme().p.bg },
        shield=true,
      )
      |> ignore
      bar.box(fn(row) {
        row
        .row(Is(true))
        .gap(Is(8.0))
        .padding(
          By(fn() {
            let top = frame().top
            let (top_pad, right_pad) = narrow_back_bar_pads(top)
            (pg_back_pill_x, top + top_pad, right_pad, pg_back_foot)
          }),
        )
        .lines_up(Is(Some(Middle)))
        |> ignore
        match head {
          Some(_) => {
            nav_back_circle_node(row, fn() { frame().back.unwrap_or("") }, on_back)
            match actions {
              Some(f) =>
                row.show(back_holds, fn(e) {
                  e.grow(Is(1.0)).row(Is(true)).lies_along(Is(End)) |> ignore
                  e.box(fn(a) {
                    style_node(a, fn() { head_actions })
                    a.lends(back_bar_lent, true) |> ignore
                    f(a)
                  })
                  |> ignore
                })
              None => ()
            }
          }
          None => {
            let left_extra : @signals.Signal[Double] = @signals.signal(0.0)
            let balance_owner : Ref[Int] = Ref(0)
            row.box(fn(left) {
              // (the room mirroring the trailing pill gives way first where the bar is short of room, so the title goes off
              // its centre before the trailing actions are cut: pg_balance_yields)
              left
              .row(Is(true))
              .lies_along(Is(Start))
              .lines_up(Is(Some(Middle)))
              .shrink(Is(pg_balance_yields))
              .min_width(Is(Some(pg_back_pill_h)))
              |> ignore
              nav_back_circle_node(left, fn() { frame().back.unwrap_or("") }, on_back)
              left.box(fn(bal) {
                bal.width(By(fn() { Some(left_extra.get()) })).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
              })
              |> ignore
            })
            |> ignore
            row.box(fn(mid) {
              mid
              .grow(Is(1.0))
              .shrink(Is(1.0))
              .min_width(Is(Some(pg_title_least)))
              .lines_up(Is(Some(Middle)))
              .lies_along(Is(Middle))
              |> ignore
              mid.box(fn(w) {
                styled_words(w, title, fn() { nav_title_words }).cuts(Is(true)).min_width(Is(Some(0.0))) |> ignore
              })
              |> ignore
              mid.show(fn() { small() != "" }, fn(sub) {
                sub.clips(Is(true)).min_width(Is(Some(0.0))) |> ignore
                styled_words(sub, small, fn() { nav_sub_words }).cuts(Is(true)).min_width(Is(Some(0.0))) |> ignore
              })
            })
            |> ignore
            row.box(fn(right) {
              right
              .row(Is(true))
              .shrink(Is(1.0))
              .min_width(Is(Some(pg_back_pill_h)))
              .lies_along(Is(End))
              .lines_up(Is(Some(Middle)))
              |> ignore
              match actions {
                Some(f) =>
                  right.box(fn(a) {
                    a.row(Is(true)).gap(Is(8.0)).lines_up(Is(Some(Middle))).shrink(Is(1.0)) |> ignore
                    a.lends(back_bar_lent, true) |> ignore
                    a.lends(back_bar_balance, (left_extra, balance_owner)) |> ignore
                    f(a)
                  })
                  |> ignore
                None => ()
              }
            })
            |> ignore
          }
        }
      })
      |> ignore
    })
  }
}

///|
/// How far under the frame's bar that names it a page's own head stands (pg_barred_head's pt=S2).
let pg_head_named_top : Double = 8.0

///|
/// Whether back's line over the narrow page made once a part is in holds what the page's own head does (page_node's
/// `head`: own_head's back_line), as the page's frame says it now; outside one, never.
// kept across runs: what each page made once lends (View::lends), let go with it
let head_back_holds : @view.Lent[() -> Bool] = @view.Lent::new()

///|
/// Whether the enclosing narrow `page_node` is a pushed sub-page using the floating single-row top bar
/// (`frame().back is Some(_) && !frame().named`), so non-action segmented controls can render full-width at the top of
/// the page body instead of crowding the 40pt glass top bar.
// kept across runs: lent by narrow_page_node, released with it
let pushed_narrow_lent : @view.Lent[() -> Bool] = @view.Lent::new()

///|
/// Whether a control is placed in `narrow_page_node`'s floating liquid glass back bar (so `icon_action_by` and
/// `icon_button_by` wrap trailing icon actions in symmetric 40pt floating liquid glass pills).
// kept across runs: what each narrow page's floating back bar lends (View::lends), let go with it
let back_bar_lent : @view.Lent[Bool] = @view.Lent::new()

///|
/// Extra width and owner token reported by a grouped trailing pill (`bar_actions_pill_node`) so the opposite side of
/// the floating top bar mirrors it and keeps the inline title centered without stale cleanup clobbering a newer owner.
// kept across runs: lent by the floating top bar, released with it
let back_bar_balance : @view.Lent[(@signals.Signal[Double], Ref[Int])] = @view.Lent::new()

///|
/// Inner geometry of a 40pt floating top-bar liquid glass pill (`bar_actions_pill_node`): 3pt padding, 34pt concentric
/// key buttons, 2pt inter-key gap (each extra key adds `34 + 2 = 36pt`).
let pg_bar_pill_pad : Double = 3.0

///|
let pg_bar_pill_key : Double = 34.0

///|
let pg_bar_pill_gap : Double = 2.0

///|
/// How tall a page's part is counted before it was first laid out (narrow_list's old list's).
let pg_block_est : Double = 80.0

///|
/// Floating top bar's left/right inset (12pt, matching Home/Chat top bar and group cards below), 40pt circular
/// liquid glass pill height, vertical padding (4pt top + 6pt bottom -> 50pt bar rhythm), and 8pt content clearance
/// below the bar (58pt total, clearing the glass pill shadow cleanly).
let pg_back_pill_x : Double = 12.0

///|
let pg_back_pill_h : Double = 40.0

///|
let pg_back_pill_y : Double = 4.0

///|
let pg_back_top : Double = 4.0

///|
/// Top and right padding for a narrow sub-page floating back bar: when rendered at the window's top
/// (`top == 0.0`, i.e., Large narrow pane rather than Small below the 54pt window-keys band) and the app draws
/// its own window buttons, align the 40pt back pill's centerline to 27pt (`top_pad = 7.0`) and reserve the
/// window-controls capsule width on the right.
fn narrow_back_bar_pads(top : Double) -> (Double, Double) {
  if top == 0.0 && @ui.window_keys_own_now() {
    (7.0, window_keys_room(roots=@ui.tree_corner_roots_now()) + pg_back_pill_x)
  } else {
    (pg_back_top, pg_back_pill_x)
  }
}

///|
let pg_back_content_gap : Double = 8.0

///|
/// The room at a page's foot under its last block (pg_foot). In a panel of its own (pane_lent), narrow, what puts its
/// last card as far from the panel's foot as from its sides (panel_card_in), its own room under it (page_card_node's)
/// counted: at its end the card's foot corners concentric with the panel's, as its sides are (the user, 2026-11-04:
/// 「一个是面板一个是卡片，正好对上」); wide, a section's room under it already clear of the panel's corners.
fn page_foot(foot : @view.View) -> Double {
  if in_pane_node(foot) && look_node(foot) is Narrow {
    panel_card_in - page_card_foot
  } else {
    pg_foot
  }
}

///|
let pg_back_foot : Double = 6.0

///|
let pg_title_x : Double = 24.0

///|
/// How much sooner than the title and the trailing pill the back bar's leading side gives way where the bar is short of
/// room (its back circle kept whole): the room it keeps to mirror the trailing pill (`back_bar_balance`) goes first, so a
/// title goes off its centre before an action is cut (three of them beside a title in a 320 pt window).
let pg_balance_yields : Double = 1000.0

///|
/// The title's line's room at its end, where what it does stands (分享, a choice of days) as it was.
let pg_title_end : Double = 16.0

///|
let pg_title_foot : Double = 6.0

///|
let pg_title_alone_top : Double = 40.0

///|
let pg_title_gap : Double = 10.0

///|
let pg_title_least : Double = 80.0

///|
/// How far under its title's line what a page does is where that line has not the room for both (page_node's).
let pg_title_lines : Double = 6.0

///|
let pg_lead_x : Double = 12.0

///|
let pg_lead_foot : Double = 10.0

///|
/// Floating 40pt circular liquid glass back button for pushed narrow sub-pages (`narrow_page_node`,
/// `skeleton_page_head`), matching iOS 26/27 single-row floating bars while keeping `Link` semantics and the back
/// target's accessible label.
#callsite(autofill(loc))
fn nav_back_circle_node(
  parent : @view.View,
  label : () -> String,
  back : () -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  bar_pill_group_node(loc~, parent, height=pg_back_pill_h, pad=0.0, gap=0.0, adaptive=true, fn(pill) {
    pill.box(made_for=loc, fn(b) {
      b
      .width(Is(Some(pg_back_pill_h)))
      .height(Is(Some(pg_back_pill_h)))
      .radius(Is(pg_back_pill_h / 2.0))
      .lines_up(Is(Some(Middle)))
      .lies_along(Is(Middle))
      |> ignore
      hover_ground_node(
        b,
        color=fn() {
          if b.pressed() {
            bar_pill_press_ink(solid=b.glass_solid())
          } else {
            @glass.liquid_pill_hover_ink(solid=b.glass_solid())
          }
        },
      )
      pressed_node(b, back, Is(pg_back_pill_h / 2.0), Link, label)
      b.focus_ring(Is(Some((-1.5, -1.5, 0L)))) |> ignore
      bind_pill_press(b)
      icon_node(b, "chevron-left", nav_back_icon, By(fn() { theme().p.text }), weighed=true) |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// Floating single-layer liquid glass back capsule for `nav_bar_node`: 40pt min-height pill with chevron-left and back
/// label.
#callsite(autofill(loc))
fn nav_back_pill_node(
  parent : @view.View,
  label : () -> String,
  back : () -> Unit,
  most? : () -> Double,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(b) {
    b
    .row(Is(true))
    .fits(Is(true))
    .min_width(Is(Some(pg_back_pill_h)))
    .padding(Is((9.0, pg_back_pill_y, 9.0, pg_back_pill_y)))
    .gap(Is(0.0))
    .lines_up(Is(Some(Middle)))
    .lies_along(Is(Middle))
    |> ignore
    glass_capsule_node(b, min_height=Some(pg_back_pill_h), radius=Some(pg_back_pill_h / 2.0), sharing=true, interactive=true) |> ignore
    hover_ground_node(
      b,
      color=fn() {
        if b.pressed() {
          if b.glass_solid() {
            bar_pill_press_ink(solid=true)
          } else {
            0xFFFFFF2EL
          }
        } else {
          @ui.tree_theme().color(Hover)
        }
      },
    )
    pressed_node(b, back, Is(pg_back_pill_h / 2.0), Link, label)
    icon_node(b, "chevron-left", nav_back_icon, By(fn() { theme().p.accent_text })) |> ignore
    match most {
      Some(m) =>
        b.box(fn(r) {
          r.row(Is(true)).fits(Is(true)).min_width(Is(Some(0.0))).max_width(By(fn() { Some(m()) })) |> ignore
          r.box(fn(w) {
            w.drops(Is(1)).padding(Is((2.0, 0.0, 5.0, 0.0))) |> ignore
            styled_words(w, label, fn() { nav_back_words }) |> ignore
          })
          |> ignore
        })
        |> ignore
      None =>
        b.box(fn(w) {
          w.drops(Is(1)).padding(Is((2.0, 0.0, 5.0, 0.0))) |> ignore
          styled_words(w, label, fn() { nav_back_words }) |> ignore
        })
        |> ignore
    }
  })
  |> ignore
}

///|
let nav_back_icon : Double = 22.0

///|
/// A heading over a group (heading's, narrow: SectionHeader, 12 in, its words strong, 14 over it and 6 under). `ends`:
/// what is done on its title's line, at its end, 8 apart across the line's middle and no taller than it (heading's
/// `actions`: their room for a finger past it into the heading's own over and under it); where the two have not the
/// room for both whole, on a line of its own under the title, at its end, 8 under it. `lead`: what stands before its
/// title on its line (a kind's mark), 6 from it across the line's middle.
#callsite(autofill(loc))
pub fn heading_node(
  parent : @view.View,
  title : () -> String,
  ends? : (@view.View) -> Unit,
  lead? : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(l) {
    // (what is at its end on its title's first line, as high as that line: never across a title gone on in lines)
    l.row(Is(true)).padding(Is((12.0, 14.0, 8.0, title_card_narrow))).gap(Is(8.0)).lines_up(Is(Some(Start))) |> ignore
    if ends is Some(_) {
      // (where its title and what is at its end have not the room for both on one line, the title whole on its own and
      // what is at its end on a line of its own under it, at its end: a title is never broken for what shares its row)
      l.wraps(Is(Some(heading_ends_lines))).lies_along(Is(End)) |> ignore
    }
    l.box(fn(w) {
      if ends is Some(_) {
        w.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
      }
      match lead {
        Some(make) => {
          w.row(Is(true)).gap(Is(heading_lead_gap)).lines_up(Is(Some(Middle))) |> ignore
          w.box(fn(m) {
            m.row(Is(true)).lines_up(Is(Some(Middle))) |> ignore
            make(m)
          })
          |> ignore
          w.box(fn(t) {
            t.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
            styled_words(t, title, fn() { pg_heading }) |> ignore
          })
          |> ignore
        }
        None => styled_words(w, title, fn() { pg_heading }) |> ignore
      }
    })
    |> ignore
    match ends {
      Some(make) =>
        l.box(fn(e) {
          e
          .row(Is(true))
          .gap(Is(8.0))
          .lines_up(Is(Some(Middle)))
          .height(By(fn() { Some(node_sp(e, @ui.tree_theme().text_size(Body).1)) }))
          |> ignore
          make(e)
        })
        |> ignore
      None => ()
    }
  })
  |> ignore
}

///|
/// A heading's lead from its title (heading_node's `lead`).
let heading_lead_gap : Double = 6.0

///|
/// The room between a heading's title and what is at its end gone on to a line of its own (heading_node's `ends`).
let heading_ends_lines : Double = 8.0

///|
/// What stands at the end of a line of words (line_end's, as a node), made by `make` in a row in `parent`: as high as
/// that line is in the arrangement it is in (narrow the body's, wide the list's), what it holds 12 apart, lined up in
/// its middle, so a control there makes the line no taller than its words do.
#callsite(autofill(loc))
pub fn line_end_node(parent : @view.View, make : (@view.View) -> Unit, loc~ : SourceLoc) -> Unit {
  line_end_while_node(loc~, parent, fn() { true }, make)
}

///|
/// line_end_node's, as high as its line only while `on` says so (a switch row's note under its title: the switch on
/// the title's first line); else as high as what it holds, so a row of one line is as tall as its control, lined up
/// in its middle as it was.
#callsite(autofill(loc))
fn line_end_while_node(parent : @view.View, on : () -> Bool, make : (@view.View) -> Unit, loc~ : SourceLoc) -> Unit {
  parent.box(made_for=loc, fn(l) {
    l
    .row(Is(true))
    .gap(Is(12.0))
    .lines_up(Is(Some(Middle)))
    .height(By(fn() {
      guard on() else { return None }
      let th = @ui.tree_theme()
      // (a title's line: the body's narrow or on touch, where a wide row's title is the body's too; else the list's)
      let line = if theme().touch || look_node(l) is Narrow {
        th.text_size(Body).1
      } else {
        th.leading(L6).unwrap_or(th.text_size(Ui).1)
      }
      Some(node_sp(l, line))
    }))
    |> ignore
    make(l)
  })
  |> ignore
}

///|
// kept across runs: what a narrow group's card lends what is made on it (group_node), let go with it
let on_card_lent : @view.Lent[Bool] = @view.Lent::new()

///|
/// Whether node `v` is made on a narrow group's card (group_node's: lent it), its rows' grounds rounding in its corner
/// and their words a row's padding in (the old one's in_card).
fn on_card_node(v : @view.View) -> Bool {
  v.lent(on_card_lent).unwrap_or(false)
}

///|
/// Rows together on a list card (group's), `rows` made in it: narrow, ListCard (10 under it, its rows `list_pad` in, its
/// corner the list card's; lent to them that they are on it: on_card_node); wide, wide_group_node's (a list card, or a
/// `card` of words). In a panel's body, not a small panel's beside what opened it, a card of the panel's whatever its
/// look, as the old one's there (group's in_panel way): on the panel's cards' ground (panel_card_group: the ink at 5%,
/// a card's corner), its rows the ladder's inset in (panel_card_rows), `panel_card_in` from the panel's sides
/// (panel_card_out_node), its rows told they are on it (narrow, a card's: on_card_node; wide, a list's: part_of's
/// `list`), as the old one's in_card and in_list.
#callsite(autofill(loc))
pub fn group_node(parent : @view.View, rows : (@view.View) -> Unit, card? : Bool = false, loc~ : SourceLoc) -> Unit {
  let at = part_of(parent)
  if parent.lent(panel_in_lent) is Some(p) && !p.small {
    parent.box(made_for=loc, fn(k) {
      style_node(k, fn() { panel_card_group.then(panel_card_rows).then(panel_card_out_node(k)) })
      k.lends(on_card_lent, true).lends(part_at, { ..at, list: at.look is Wide, card: false }) |> ignore
      corner_card_node(k, fn() { dialog_card_corner }, inset=fn() { corner_inset })
      rows(k)
    })
    |> ignore
    return
  }
  if at.look is Wide {
    wide_group_node(parent, at, rows, card)
    return
  }
  // (in a panel of its own: a card of the panel's, its rows the ladder's inset in, a card's corner)
  let (pad, corner) = if in_pane_node(parent) { (corner_inset, card_corner) } else { (list_pad, list_card_corner) }
  parent.box(made_for=loc, fn(room) {
    room.padding(Is((0.0, 0.0, 0.0, 10.0))) |> ignore
    room.box(fn(card) {
      card
      .padding(Is((pad, pad, pad, pad)))
      .radius(Is(corner))
      .ground(By(fn() { @ui.tree_theme().color(Card) }))
      .clips(Is(true))
      .lends(on_card_lent, true)
      |> ignore
      corner_card_node(card, fn() { corner }, inset=fn() { pad })
      rows(card)
    })
    |> ignore
  })
  |> ignore
}

///|
/// What a row on a card (link_row_node) is by, before its words: one of still.fail's line icons, in the muted ink; or
/// what makes it (a person's picture, a workspace's mark: an old view, hosted); or a tile with a ground that makes it,
/// in from the row's start, top and foot by the ladder's inset, concentric with its corners there. `LeadLine`: what
/// makes it, held by the row's first line where lines are under it as a line icon is (a status's dot, a group's mark).
pub(all) enum RowLead {
  NoLead
  LeadIcon(String)
  LeadLine((@view.View) -> Unit)
  LeadMade((@view.View) -> Unit)
  LeadTile((@view.View) -> Unit)
}

///|
/// What a row says after its title of whose or what it is (a tag: link_row_node's `title_after`), `words` as it says
/// it now: the meta's size, subtle, on one line, on no ground (memoryTag): its words alone, nothing round them.
#callsite(autofill(loc))
pub fn row_tag_node(parent : @view.View, words : () -> String, loc~ : SourceLoc) -> Unit {
  words_node(loc~, parent, words, fn() { row_tag }) |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let row_tag : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Subtle, wrap=false)

///|
/// A row on a group's card that goes somewhere (link_row's, narrow, in a card): `lead` before its title (`strong`
/// where it names who or what it is), what it says at its end (`value`, in red where `value_bad`, in amber where
/// `value_warn`: soon not as it should be, a web page's days left; a red dot before it
/// where `value_dot`) and a chevron (none where not `chevron`; an arrow out where it goes `out` of the app); `note` under
/// its title, a line of its own as wide as its words, its end then on its first line, its lead across that line's
/// middle; `below` under that while `below_open` says it is any of the way open (a room opening on it, its row growing
/// round it: @motion.reveal's). One that `acts` (does something at once where it is): its title in the link's ink, no
/// chevron. Lit under the hand, rippling under a finger, `press` done as it is pressed; going nowhere where not `goes`
/// (a value said: none of that). `note_cut`: its note one line, cut short (what is in a memory); `note_own_width`: that
/// line as wide as its words (the row's width at most), clear of what is at the row's end over it. `title_after` after its
/// title on its line while `title_after_shown` says (a tag: whose it is), its title cut short where the line has not
/// the room for both. `folds`: it
/// folds open what follows it, its chevron down, up while that is open (as it says), read out so. `tail` after what it
/// says, before its chevron while `tail_shown` says (a spinner, a mark: link_row's). One that `adds` one more to the list
/// it ends (添加): one that acts, after a ＋ in the link's ink. `wide_title`: its title's look on a wide page (a
/// setting's: setting_link_node). Its words as they are said. `value_lit`: what it says in the link's ink (what it does
/// pressed); `danger`: its title in red, where it takes something away (离开, 删除); `lacks`: its note in amber, where it
/// says what is not as it should be. `control`: what is done at its end, last (a button, a switch: what is done here, no
/// chevron), on its first line where lines are under it, as high as that line (wide under a finger, by the whole row's
/// side: a wide row's first line is too low for a finger's least room, and the row is wide enough for its lines beside
/// it); `face`: its `lead` a round picture (a person's), which stands across the row's middle, in no corner of the row
/// (on its first line it would stand in the row's top corner, not concentric with it: the corner rule's).
/// `title_cut`, `value_cut`: its title, what it says, a summary cut short on its line where it has less room;
/// `value_wraps`: what it says, where it goes under its title and has not the room even on a line of its own there,
/// taking more lines under it, never cut (a narrow row's: what a moved item waits for, its whole name);
/// `chevron_room`: a chevron's room kept where it has none, so a list's ends line up. What is after its title
/// (`title_after`) leaves its line (View::drops) where it says so and the line has not the room.
/// `lines_from_lead`: its lead (a line icon, LeadLine's) at its first line's start, so what is under that line (its
/// note, what is wrong, below) starts where the lead does, not where its title does: the room of the lead's line more
/// for them (an account's row: its allowance's chips each said whole, as #6417 laid it out).
#callsite(autofill(loc))
pub fn link_row_node(
  parent : @view.View,
  title : () -> String,
  press : () -> Unit,
  value? : () -> String = fn() { "" },
  value_bad? : () -> Bool = fn() { false },
  value_warn? : () -> Bool = fn() { false },
  value_dot? : () -> Bool = fn() { false },
  value_lit? : Bool = false,
  note? : () -> String = fn() { "" },
  wide_note? : () -> String,
  trouble? : () -> String = fn() { "" },
  strong? : Bool = false,
  danger? : Bool = false,
  lacks? : Bool = false,
  lead? : RowLead = NoLead,
  face? : Bool = false,
  goes? : Bool = true,
  chevron? : Bool = true,
  out? : Bool = false,
  acts? : Bool = false,
  below? : (@view.View) -> Unit,
  below_open? : () -> Double = fn() { 0.0 },
  note_cut? : Bool = false,
  note_own_width? : Bool = false,
  title_after? : (@view.View) -> Unit,
  title_after_shown? : () -> Bool = fn() { true },
  folds? : () -> Bool,
  tail? : (@view.View) -> Unit,
  tail_shown? : () -> Bool = fn() { true },
  control? : (@view.View) -> Unit,
  adds? : Bool = false,
  wide_title? : () -> @ui.TextStyle,
  title_cut? : Bool = false,
  value_cut? : Bool = false,
  value_wraps? : Bool = false,
  chevron_room? : Bool = false,
  lines_from_lead? : Bool = false,
  title_masked? : () -> Bool,
  busy? : () -> Bool,
  loc~ : SourceLoc,
) -> Unit {
  link_row_made(
    loc~,
    parent,
    title,
    fn(_) { press },
    value~,
    value_bad~,
    value_warn~,
    value_dot~,
    value_lit~,
    note~,
    wide_note?,
    trouble~,
    strong~,
    danger~,
    lacks~,
    lead~,
    face~,
    goes~,
    chevron~,
    out~,
    acts~,
    below?,
    below_open~,
    note_cut~,
    note_own_width~,
    title_after?,
    title_after_shown~,
    folds?,
    tail?,
    tail_shown~,
    control?,
    adds~,
    wide_title?,
    title_cut~,
    value_cut~,
    value_wraps~,
    chevron_room~,
    lines_from_lead~,
    title_masked?,
    busy?,
  )
}

///|
/// A row on a card that opens a panel, a menu or a choice (link_row_node's, all it says as there), `opens` given the
/// row itself (the node that is pressed and takes the focus) as it is pressed: what it opens stands by the row
/// (`Node(row)`) and follows it, and as it closes the focus goes back to the row (#5181), not a rectangle read off the
/// row as it is pressed, which follows nothing and gives the focus back to nothing.
#callsite(autofill(loc))
pub fn link_row_opens_node(
  parent : @view.View,
  title : () -> String,
  opens : (@view.View) -> Unit,
  value? : () -> String = fn() { "" },
  value_bad? : () -> Bool = fn() { false },
  value_warn? : () -> Bool = fn() { false },
  value_dot? : () -> Bool = fn() { false },
  value_lit? : Bool = false,
  note? : () -> String = fn() { "" },
  wide_note? : () -> String,
  trouble? : () -> String = fn() { "" },
  strong? : Bool = false,
  danger? : Bool = false,
  lacks? : Bool = false,
  lead? : RowLead = NoLead,
  face? : Bool = false,
  goes? : Bool = true,
  chevron? : Bool = true,
  out? : Bool = false,
  acts? : Bool = false,
  below? : (@view.View) -> Unit,
  below_open? : () -> Double = fn() { 0.0 },
  note_cut? : Bool = false,
  note_own_width? : Bool = false,
  title_after? : (@view.View) -> Unit,
  title_after_shown? : () -> Bool = fn() { true },
  folds? : () -> Bool,
  tail? : (@view.View) -> Unit,
  tail_shown? : () -> Bool = fn() { true },
  control? : (@view.View) -> Unit,
  adds? : Bool = false,
  wide_title? : () -> @ui.TextStyle,
  title_cut? : Bool = false,
  value_cut? : Bool = false,
  value_wraps? : Bool = false,
  chevron_room? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  link_row_made(
    loc~,
    parent,
    title,
    fn(row) { fn() { opens(row) } },
    value~,
    value_bad~,
    value_warn~,
    value_dot~,
    value_lit~,
    note~,
    wide_note?,
    trouble~,
    strong~,
    danger~,
    lacks~,
    lead~,
    face~,
    goes~,
    chevron~,
    out~,
    acts~,
    below?,
    below_open~,
    note_cut~,
    note_own_width~,
    title_after?,
    title_after_shown~,
    folds?,
    tail?,
    tail_shown~,
    control?,
    adds~,
    wide_title?,
    title_cut~,
    value_cut~,
    value_wraps~,
    chevron_room~,
  )
}

///|
/// link_row_node's and link_row_opens_node's one making: `pressed_by`, what is done as the row (given it) is pressed.
#callsite(autofill(loc))
fn link_row_made(
  parent : @view.View,
  title : () -> String,
  pressed_by : (@view.View) -> () -> Unit,
  value? : () -> String = fn() { "" },
  value_bad? : () -> Bool = fn() { false },
  value_warn? : () -> Bool = fn() { false },
  value_dot? : () -> Bool = fn() { false },
  value_lit? : Bool = false,
  note? : () -> String = fn() { "" },
  wide_note? : () -> String,
  trouble? : () -> String = fn() { "" },
  strong? : Bool = false,
  danger? : Bool = false,
  lacks? : Bool = false,
  lead? : RowLead = NoLead,
  face? : Bool = false,
  goes? : Bool = true,
  chevron? : Bool = true,
  out? : Bool = false,
  acts? : Bool = false,
  below? : (@view.View) -> Unit,
  below_open? : () -> Double = fn() { 0.0 },
  note_cut? : Bool = false,
  note_own_width? : Bool = false,
  title_after? : (@view.View) -> Unit,
  title_after_shown? : () -> Bool = fn() { true },
  folds? : () -> Bool,
  tail? : (@view.View) -> Unit,
  tail_shown? : () -> Bool = fn() { true },
  control? : (@view.View) -> Unit,
  adds? : Bool = false,
  wide_title? : () -> @ui.TextStyle,
  title_cut? : Bool = false,
  value_cut? : Bool = false,
  value_wraps? : Bool = false,
  chevron_room? : Bool = false,
  lines_from_lead? : Bool = false,
  title_masked? : () -> Bool,
  busy? : () -> Bool,
  loc~ : SourceLoc,
) -> Unit {
  // (`busy`: a spinner after what it says where nothing else is there, pressed none, lit none)
  let off = busy.unwrap_or(fn() { false })
  let (tail, tail_shown) = match (busy, tail) {
    (Some(b), None) => (Some(fn(s : @view.View) { spinner_node(s, size=link_row_spin) |> ignore }), b)
    _ => (tail, tail_shown)
  }
  // (one that adds: one that acts, after a ＋ in the link's ink, link_row's `adds`)
  let acts = acts || adds
  let lead = if adds { LeadIcon("plus") } else { lead }
  let lead_ink = fn() { if adds { link_ink() } else { theme().p.muted } }
  // (words under its first line: a note, what is wrong, what may be below it, open or not: link_row's `under`)
  let under = fn() { note() != "" || trouble() != "" || below is Some(_) }
  let titled = match (strong, danger) {
    (_, true) => pg_row_title.then(bad)
    (true, false) => pg_row_title.then(row_strong)
    (false, false) => pg_row_title
  }
  let titled_in = if strong { pg_row_title_in.then(row_strong) } else { pg_row_title_in }
  // (its chevron: down where it folds what follows it, up while that is open, as link_row's `folds`)
  let mark = fn() {
    match (out, folds) {
      (true, _) => "arrow-up-right"
      (false, Some(open)) => if open() { "chevron-up" } else { "chevron-down" }
      (false, None) => "chevron-right"
    }
  }
  let ends = goes && (out || (chevron && !acts && control is None))
  // (what it says, its note: in the link's ink, in amber, where it says so)
  let value_look = fn(base : @ui.TextStyle) {
    let lit = if value_lit { base.then(lit_words) } else { base }
    if value_warn() { lit.then(lacking) } else { lit }
  }
  let note_look = fn(base : @ui.TextStyle) { if lacks { base.then(lacking) } else { base } }
  if look_node(parent) is Wide {
    // (its note as a wide page says it, where it says it otherwise: `wide_note`)
    let note = match wide_note {
      Some(w) => w
      None => note
    }
    // (wide under a finger, a control with lines under its first by the whole row's side: a wide row's first line is
    // too low for a finger's least room, and the row is wide enough for its lines beside it; its words cut short where
    // the control leaves them less, and the row laid out across its middle, as a face's)
    let by_side = control is Some(_) && native_input() is Finger
    let note_cut = fn() { note_cut || (by_side && under()) }
    wide_link_row_node(
      parent, title, pressed_by, value, value_bad, value_dot, note, trouble, strong, danger, value_look, note_look, lead,
      face || by_side, by_side,
      lead_ink, goes, ends, mark, acts, below, below_open, note_cut, title_after, title_after_shown, folds, tail, tail_shown,
      control, wide_title, title_cut, value_cut, chevron_room, lines_from_lead~, title_masked?, busy=off,
    )
    return
  }
  let note_cut_now = fn() { note_cut }
  // (where it stands across in a panel's body, row_line's: panel_row_at, not on a card; round there as the old one's
  // ground is where it stands in from the panel's sides (panel_row_corner), a small panel's inner corner in one;
  // elsewhere a card's row, as ever)
  let at = panel_in_of(parent)
  let card = on_card_node(parent)
  let in_panel_card = card && parent.lent(panel_in_lent) is Some(p) && !p.small
  let in_panel = panel_row_at(at, own=card_pad - corner_inset, card~)
  let (out, side) = match in_panel {
    Some(p) => (p.out, p.side)
    None => (0.0, text_in)
  }
  let corner = if in_panel is None {
    if in_panel_card { dialog_row_corner } else { @ui.concentric(group_corner, list_pad) }
  } else if at.small {
    small_panel_inner(r_menu)
  } else {
    panel_row_corner(at, out)
  }
  parent.box(made_for=loc, fn(r) {
    r
    .row(Is(true))
    .gap(Is(12.0))
    .margin(Is((-out, 0.0, -out, 0.0)))
    // (a tile leading it: the row as tall as the tile and the ladder's inset over and under it, or its words and theirs,
    // both across its middle; at its top, a tile shorter than its words stood off the row's middle, the user,
    // 2026-11-08: 「workspace 怎么不居中」)
    .padding(Is(if lead is LeadTile(_) { (side, corner_inset, side, corner_inset) } else { (side, text_in, side, text_in) }))
    .radius(Is(corner))
    .min_height(By(fn() { Some(theme().items.least) }))
    .lines_up(By(fn() { Some(if under() && !(lead is LeadTile(_)) && !face { Start } else { Middle }) }))
    |> ignore
    if goes {
      hover_ground_node(r, on=fn() { !off() })
      // (busy: pressed none)
      // Install the row's tap and ripple before an opener sets its drag handler.
      let mut pressed = fn() {  }
      pressed_node(r, fn() { if !off() { pressed() } }, Is(corner), Link, title)
      pressed = pressed_by(r)
      // (bound only where it can be busy: every other row's press as pressed_node's, nothing more bound)
      if busy is Some(_) {
        r.presses(By(fn() { !off() })).focusable(By(fn() { !off() })) |> ignore
      }
      row_folds_said(r, title, folds)
    }
    // what it is by: on its first line where lines are under it (row_lead: as tall as that line at least, across its
    // middle)
    // (`lines_from_lead`: made at its first line's start instead, so the lines under that line start where it does)
    let lead_line = fn(at : @view.View) {
      at.box(fn(l) {
        // (as tall as its first line is drawn at least, the system's size of words applied as it changes, the icon in
        // its middle up and down: row_lead's)
        l
        .row(Is(true))
        .lines_up(Is(Some(Middle)))
        .min_height(By(fn() {
          if under() {
            l.words_redone() |> ignore
            Some(node_sp(l, @ui.tree_theme().text_size(Body).1))
          } else {
            None
          }
        }))
        |> ignore
        match lead {
          LeadIcon(name) => icon_node(l, name, row_icon, By(lead_ink)) |> ignore
          LeadLine(f) => f(l)
          _ => ()
        }
      })
      |> ignore
    }
    match lead {
      NoLead => ()
      LeadIcon(_) | LeadLine(_) => if !lines_from_lead { lead_line(r) }
      LeadMade(f) => r.box(fn(l) { f(l) }) |> ignore
      LeadTile(f) => r.box(fn(l) { l.margin(Is((corner_inset - text_in, 0.0, 0.0, 0.0))) |> ignore; f(l) }) |> ignore
    }
    // its words: its title (as wide as the row leaves it) and what it says, then its chevron; its note under them, and
    // what is below
    r.box(fn(words) {
      // (as wide as the row leaves it, narrower where what it holds is wider: its words wrapped there, as a row's are)
      words.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
      // (`lines_from_lead`: its lead and the lines under it out to the ladder's inset from the row's side, one edge with
      // what is below them, small blocks concentric in its corner: #6417's mark_out, the user, 2026-11-14)
      if lines_from_lead && lead is (LeadIcon(_) | LeadLine(_)) {
        words.margin(Is((corner_inset - side, 0.0, 0.0, 0.0))) |> ignore
      }
      words.box(fn(first) {
        // (where what it says may go under its title, its first line may be two: what is after them stands on the
        // first of them, each as tall as that line and across its middle, never across the middle of both)
        let may_wrap = fn() { under() && value() != "" }
        let line = fn() { node_sp(first, @ui.tree_theme().text_size(Body).1) }
        let on_line = fn(side : Double) {
          if may_wrap() {
            (0.0, dmax(0.0, (line() - side) / 2.0), 0.0, 0.0)
          } else {
            (0.0, 0.0, 0.0, 0.0)
          }
        }
        first.row(Is(true)).gap(Is(12.0)).lines_up(By(fn() { Some(if may_wrap() { Start } else { Middle }) })) |> ignore
        // its title and what it says (in a line of their own with its lead, 6 from it, where the lead leads its first
        // line: `lines_from_lead`, #6417's mark from its name)
        let title_line = fn(at : @view.View) {
          at.box(fn(tv) {
            tv
            .grow(Is(1.0))
            .shrink(Is(1.0))
            .min_width(Is(Some(0.0)))
            .row(Is(true))
            .gap(Is(12.0))
            .wraps(By(fn() { if under() && value() != "" { Some(0.0) } else { None } }))
            .lines_up(Is(Some(Middle)))
            |> ignore
            tv.box(fn(t) {
              // (giving way to what it says where the line has not the room, cut short, as link_row's title in a row does;
              // beside what it says, its words' own (pg_row_title_in), the line's room left between them: its line's ends
              // the title's and what it says')
              t.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
              let plain = fn() { if under() && value() != "" { titled_in } else { titled } }
              // (what follows its title on its line while it is said, 8 apart across their middle: the title cut short
              // where the line leaves it less, link_row's title_line; its title the same words all along)
              let after_now = fn() { title_after is Some(_) && title_after_shown() }
              t.row(Is(true)).lines_up(Is(Some(Middle))).fits(Is(title_after is Some(_))) |> ignore
              // (hidden by dots where it says so: a picture shared, masked_words_box)
              masked_words_box(t, title_masked, fn(w) {
                w.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
                styled_words(w, title, fn() {
                  if after_now() || (note_cut_now() && value() == "") || title_cut { plain().then(cut_words) } else { plain() }
                })
                |> ignore
                if acts {
                  w.ink(By(fn() { link_ink() })) |> ignore
                }
              })
              match title_after {
                Some(after) =>
                  t.show(title_after_shown, fn(a) {
                    a.margin(Is((8.0, 0.0, 0.0, 0.0))) |> ignore
                    after(a)
                  })
                None => ()
              }
            })
            |> ignore
            tv.show(fn() { value() != "" }, fn(said) {
              said.row(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
              said.show(value_dot, fn(d) { state_dot_node(d, fn() { "error" }, in_node=true) })
              if value_cut || value_wraps {
                said.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
              }
              said.box(fn(w) {
                // (`value_wraps`: on a line of its own under the title, as narrow as that line and onto the next where
                // it has not the room, its words whole)
                if value_wraps {
                  w.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
                }
                styled_words(w, value, fn() {
                  let look = value_look(if value_bad() { pg_value.then(bad) } else { pg_value })
                  if value_cut { look.then(cut_words) } else if value_wraps { look.then(value_wrapped) } else { look }
                })
                |> ignore
              })
              |> ignore
            })
          })
          |> ignore
        }
        if lines_from_lead && lead is (LeadIcon(_) | LeadLine(_)) {
          first.box(fn(own) {
            own.row(Is(true)).gap(Is(lead_from_title)).lines_up(Is(Some(Middle))).grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
            lead_line(own)
            title_line(own)
          })
          |> ignore
        } else {
          title_line(first)
        }
        row_tail_node(first, tail, tail_shown, tall=fn() { if may_wrap() { Some(line()) } else { None } })
        if ends {
          icon_node(first, mark(), pg_chevron, By(fn() { theme().p.subtle }), name_now=mark).margin(By(fn() { on_line(pg_chevron) }))
          |> ignore
        } else if chevron_room {
          first.box(fn(e) { e.width(Is(Some(pg_chevron))).height(Is(Some(pg_chevron))).margin(By(fn() { on_line(pg_chevron) })) |> ignore })
          |> ignore
        }
        // (what is done here, at its end: on its first line where lines are under it, as high as that line)
        row_control_node(first, control, under, false, false)
      })
      |> ignore
      words.show(fn() { note() != "" }, fn(n) {
        // (`note_own_width`, one line cut short: as wide as its words, the row's width at most, cut there (an old view's
        // line of words its own width), so nothing at the row's end over it is over its box)
        if note_own_width {
          n.row(Is(true)).min_width(Is(Some(0.0))) |> ignore
          n.box(fn(w) {
            w.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
            styled_words(w, note, fn() { note_look(pg_link_note.then(cut_words)) }) |> ignore
          })
          |> ignore
        } else {
          styled_words(n, note, fn() { note_look(if note_cut_now() { pg_link_note.then(cut_words) } else { pg_link_note }) }) |> ignore
        }
      })
      // (what is wrong, in red under it: link_row's `trouble`)
      words.show(fn() { trouble() != "" }, fn(n) { styled_words(n, trouble, fn() { pg_link_note.then(bad) }) |> ignore })
      match below {
        Some(f) => row_below_node(words, f, below_open)
        None => ()
      }
    })
    |> ignore
  })
  |> ignore
}

///|
/// What a row says taking lines under its title where it has not the room on one (link_row's `value_wraps`).
let value_wrapped : @ui.TextStyle = @ui.text_style(wrap=true)

///|
/// What follows what a row says on its first line (link_row's `tail`: a spinner, a mark), across its middle, while
/// `shown` says: none of its room else.
fn row_tail_node(
  first : @view.View,
  tail : ((@view.View) -> Unit)?,
  shown : () -> Bool,
  tall? : () -> Double? = fn() { None },
) -> Unit {
  match tail {
    Some(f) =>
      first.show(shown, fn(e) {
        // (`tall`: as tall as its line at least, where it stands on the first of two)
        e.row(Is(true)).lines_up(Is(Some(Middle))).min_height(By(tall)) |> ignore
        f(e)
      })
    None => ()
  }
}

///|
/// What is done at a row's end (link_row's `control`), made in `at`: on its first line (`by_row` false) where it does not
/// stand `by_side`, as high as that line where lines are under it (line_end_node), else as it is; by the whole row's
/// side, across its middle (`by_row`), where it stands `by_side` with lines under it (wide under a finger). Each while
/// that says.
fn row_control_node(at : @view.View, control : ((@view.View) -> Unit)?, under : () -> Bool, by_side : Bool, by_row : Bool) -> Unit {
  guard control is Some(make) else { return }
  if by_row {
    at.show(fn() { by_side && under() }, fn(e) {
      e.row(Is(true)).lines_up(Is(Some(Middle))) |> ignore
      make(e)
    })
    return
  }
  at.pick(fn() { if by_side && under() { 0 } else if under() { 1 } else { 2 } }, fn(e, k) {
    e.row(Is(true)).lines_up(Is(Some(Middle))) |> ignore
    match k {
      1 => line_end_node(e, make)
      2 => make(e)
      _ => ()
    }
  })
}

///|
/// What a row says in the link's ink (link_row's `value_lit`: what it does, pressed).
// kept across runs: a value (no field of it changes)
let lit_words : @ui.TextStyle = @ui.text_style(color=AccentText)

///|
/// A button of words alone at a row's end (link_row's `control`, row_end's): quiet (Ghost), its words where the row's
/// value would end, its ground reaching out past them by its own room (button's at_row_end); `busy`, `disabled`,
/// `press`: button_node's.
#callsite(autofill(loc))
pub fn row_end_button_node(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  tone? : Tone = Ghost,
  busy? : () -> Bool = fn() { false },
  disabled? : () -> Bool = fn() { false },
  loc~ : SourceLoc,
) -> @view.View {
  button_node(loc~, parent, label, press, tone~, busy~, disabled~).margin(Is((0.0, 0.0, -button_padx, 0.0)))
}

///|
/// How far the ground of a key standing last on a link row's first line (link_row_node's `control`: a round key as tall
/// as that line, its end where the row's words end) grows past it over, under and at its end, to stand corner_inset in
/// from the row's top and end, round by small_corner, concentric with the row's row_corner: a narrow row's room over
/// its first line and at its end are both text_in, so it stands in the row's corner and follows it (the corner rule's,
/// at any size of words). None in a wide row (its first line wide_row_over under its top, out of that corner's way).
pub fn row_end_key_grown(v : @view.View) -> Double {
  match look_node(v) {
    Narrow => text_in - corner_inset
    Wide => 0.0
  }
}

///|
/// Where what stands `t` under a container's top, in its corner of `corner`, stands in from its top and end to be
/// concentric with it, and how round: at the ladder's step (corner_ladder) nearest at or above `t`, none where it stands
/// out of the corner's reach or the ladder has no step there.
fn corner_step(corner : Double, t : Double, ladder? : Array[Double] = corner_ladder) -> (Double, Double)? {
  if t >= corner || t <= 0.0 {
    return None
  }
  let mut at : (Double, Double)? = None
  for r in ladder {
    if r < corner - 0.5 && corner - r <= t + 0.5 {
      match at {
        Some((_, was)) if was <= r => ()
        _ => at = Some((corner - r, r))
      }
    }
  }
  at
}

///|
/// A round key `k` last on its card's first row's first line (link_row_node's `control`: an icon's, `w` across), laid
/// out: as high as that line, its ground grown over, under and past it at its end into the card's top end corner,
/// concentric with it (the corner rule's), its icon where it was. A narrow row stands in its own corner
/// (row_end_key_grown); a wide one's first line stands under its card's top (row_corner_button_node's reckoning), its
/// ground grown to the ladder's step nearest at or above it; wide under a finger, by the whole row's side, it is only
/// as high as that line. How round it is, as it changes.
pub fn row_corner_key_look(k : @view.View, w : Double) -> () -> Double {
  let narrow = look_node(k) is Narrow
  let th = fn() { @ui.tree_theme() }
  let line = fn() {
    if narrow {
      node_sp(k, th().text_size(Body).1)
    } else {
      node_sp(k, th().leading(L6).unwrap_or(th().text_size(Ui).1))
    }
  }
  // (how far it grows over and under, how far past its end, and how round)
  let grown = fn() -> (Double, Double, Double) {
    if narrow {
      let g = row_end_key_grown(k)
      return (g, g, if g > 0.0 { small_corner } else { line() / 2.0 })
    }
    if @signals.untracked(native_input) is Finger {
      return (0.0, 0.0, line() / 2.0)
    }
    let (pad, corner) = list_card_in(k)
    let ends = if in_pane_node(k) { card_pad - wide_row_over } else { pad }
    let top = ends + wide_row_over
    let ladder = if k.lent(panel_in_lent) is Some(p) && !p.small { dialog_corner_ladder } else { corner_ladder }
    match corner_step(corner, top, ladder~) {
      Some((e, r)) => (dmax(0.0, top - e), dmax(0.0, pad + text_in - e), r)
      None => (0.0, 0.0, line() / 2.0)
    }
  }
  k
  .width(By(fn() { Some(w + grown().1) }))
  .height(By(fn() { Some(line() + 2.0 * grown().0) }))
  .margin(By(fn() {
    let (o, e, _) = grown()
    (0.0, -o, -e, -o)
  }))
  .padding(By(fn() { (0.0, 0.0, grown().1, 0.0) }))
  .radius(By(fn() { grown().2 }))
  |> ignore
  fn() { grown().2 }
}

///|
/// A button of words alone at the end of its card's first row (row_end_button_node's), where lines are under that row's
/// first: on that line as row_end_button_node's, its words where they are, its ground grown over, under and past them
/// at its end, as much past them at its start, till it stands as far in from the card's top as from its end, at the
/// nearest step of the ladder's at or above where its top was, round by the card's corner less that, so concentric with
/// the card's top end corner (the corner rule's); out of the corner's reach (words large), as row_end_button_node's.
/// Wide under a finger, the control by the whole row's side (a face's, link_row_node's): as row_end_button_node's. Only
/// the first row of a card: anywhere else row_end_button_node.
#callsite(autofill(loc))
pub fn row_corner_button_node(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  tone? : Tone = Ghost,
  busy? : () -> Bool = fn() { false },
  disabled? : () -> Bool = fn() { false },
  loc~ : SourceLoc,
) -> @view.View {
  let b = row_end_button_node(loc~, parent, label, press, tone~, busy~, disabled~)
  let narrow = look_node(parent) is Narrow
  if !narrow && @signals.untracked(native_input) is Finger {
    return b
  }
  // (the card's room round its rows and its corner (list_card_in); over the first row, a wide one's ends in a panel)
  let (pad, corner) = list_card_in(parent)
  let ends = if !narrow && in_pane_node(parent) { card_pad - wide_row_over } else { pad }
  // (how far the button's top stands under the card's: the row's room over its first line (a narrow row's text_in, a
  // wide one's wide_row_over), less the half the button is taller than that line (line_end_node's))
  let top = fn() {
    let th = @ui.tree_theme()
    let (over, line) = if narrow {
      (text_in, th.text_size(Body).1)
    } else {
      (wide_row_over, th.leading(L6).unwrap_or(th.text_size(Ui).1))
    }
    ends + over + (node_sp(b, line) - button_height()) / 2.0
  }
  // (where its ground stands in from the card's top and end, and how round it is: concentric with the card's corner
  // there, at a step of the ladder's (corner_ladder: the corner rule's), the nearest at or above its top, its ground
  // grown as much over and under its words, which stay where line_end_node has them; none where it stands out of the
  // corner's reach, row_end_button_node's)
  let ladder = if parent.lent(panel_in_lent) is Some(p) && !p.small { dialog_corner_ladder } else { corner_ladder }
  let stands = fn() -> (Double, Double)? { corner_step(corner, top(), ladder~) }
  let grown = fn() {
    match stands() {
      Some((e, _)) => dmax(0.0, top() - e)
      None => 0.0
    }
  }
  let reach = fn() {
    match stands() {
      Some((e, _)) => dmax(0.0, pad + text_in - e)
      None => button_padx
    }
  }
  b
  .height(By(fn() { Some(button_height() + 2.0 * grown()) }))
  .margin(By(fn() { (0.0, -grown(), -reach(), -grown()) }))
  .padding(By(fn() {
    let x = reach()
    (x, 0.0, x, 0.0)
  }))
  .radius(By(fn() {
    match stands() {
      Some((_, r)) => r
      None => button_height() / 2.0
    }
  }))
}

///|
/// A row that `folds` what follows it read out as open or not, as it says (link_row's `expanded`), named `title`.
fn row_folds_said(r : @view.View, title : () -> String, folds : (() -> Bool)?) -> Unit {
  match folds {
    Some(open) => r.says(By(fn() { Some(@view.said(Link, label=title(), expanded=open())) })) |> ignore
    None => ()
  }
}

///|
/// What a row has below its note (row_below's: 6 under it, as wide as its words, what is in it 6 apart), `make` making
/// it, there while `open` says it is any of the way open, its room opening with it (@motion.reveal's).
fn row_below_node(words : @view.View, make : (@view.View) -> Unit, open : () -> Double) -> Unit {
  words.show(fn() { open() > 0.0 }, fn(room) {
    // (cut by nothing of its own as it opens, as @motion.reveal's room is not: by the card it is on)
    room.opens(By(fn() { Some(dmin(1.0, open())) })) |> ignore
    room.box(fn(b) {
      b.row(Is(true)).padding(Is((0.0, 6.0, 0.0, 0.0))).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
      make(b)
    })
    |> ignore
  })
}

///|
/// A link row's lead from its title where it leads its first line (`lines_from_lead`): #6417's account mark's 6.
let lead_from_title : Double = 6.0

///|
/// How far out a box inside `link_row_node`'s `below` reaches (`margin`) to stand `corner_inset` (8) in from the row's
/// sides and foot on any screen, so a `small_corner` (10) box inside it is concentric with the row's `row_corner` (18).
pub fn row_below_inset(v : @view.View) -> (Double, Double, Double, Double) {
  let side = corner_inset - text_in
  let foot = match look_node(v) {
    Wide => corner_inset - wide_row_over - (if in_pane_node(v) { link_pane_out } else { 0.0 })
    Narrow => corner_inset - text_in
  }
  (side, 0.0, side, foot)
}

///|
/// A link row's mark before its title as a node (row_lead_mark's, for its `lead`: LeadLine), icon `name` as large as
/// its chevron at either width, in the title's ink unless `color()` says.
#callsite(autofill(loc))
pub fn row_lead_mark_node(parent : @view.View, name : String, color? : () -> Int64, loc~ : SourceLoc) -> Unit {
  let side = if look_node(parent) is Narrow { pg_chevron } else { desk_chevron }
  let ink = match color {
    Some(c) => c
    None => fn() { theme().p.text }
  }
  icon_node(loc~, parent, name, side, By(ink)) |> ignore
}

///|
/// A busy link row's spinner (link_row_node's `busy`): 14.
let link_row_spin : Double = 14.0

///|
/// A switch (switch's, as a node: @kit.switch's look in the web's, switch_look_for), `on()` as it is, named `label`
/// for a screen reader; turned by a tap, a press held however long and let go on it, Space or Enter, a screen reader's
/// press: `turn` told what it is to be (the caller says it so: `on` follows it), a light tick felt under a finger. Its
/// knob springs to its side (@motion.knob_spring) and its track's colour with it, from where it is at that moment, the knob
/// drawn longer as fast as it goes (@motion.velocity_capsule), a capsule at rest;
/// held by a finger or a mouse, the knob grows into a lens. The press takes the room around it, up and down.
/// Its size is its look's (switch_size's), the same for every switch. While `disabled()`, at half (@kit.switch's look's), taking no press nor the focus.
/// What the keys' focus and a screen reader find is one node, its room: a switch by its name, on or off.
#callsite(autofill(loc))
pub fn switch_node(
  parent : @view.View,
  on : () -> Bool,
  turn : (Bool) -> Unit,
  label : () -> String,
  disabled? : () -> Bool = fn() { false },
  controlled? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  let (sw_w, sw_h) = switch_size(look_node(parent))
  parent.box(made_for=loc, fn(at) {
    let out = fn() { dmax(0.0, (theme().items.least - sw_w) / 2.0) }
    at
    .row(Is(true))
    .min_height(By(fn() { Some(theme().items.least) }))
    .lines_up(Is(Some(Middle)))
    .padding(By(fn() { (out(), 0.0, out(), 0.0) }))
    .margin(By(fn() { (-out(), 0.0, -out(), 0.0) }))
    |> ignore
    let felt = fn(to : Bool) {
      if @ui.pointing() is Finger {
        @ui.haptic(TextHandleMove)
      }
      turn(to)
    }
    @glass.liquid_toggle_node(
      at,
      on,
      felt,
      label,
      disabled~,
      width=sw_w,
      height=sw_h,
      track_color=track_glass_ink,
      on_color=fn() { theme().p.accent },
      controlled~,
      loc~,
    )
    |> ignore
  })
  |> ignore
}

///|
/// A group's row with an arbitrary trailing `control` on the title's first line when `note` is non-empty, else
/// vertically centered in the row (narrow: `switch_row_node`'s exact row geometry; wide: `wide_control_row_node`).
#callsite(autofill(loc))
pub fn control_row_node(
  parent : @view.View,
  title : () -> String,
  control : (@view.View) -> Unit,
  note? : () -> String = fn() { "" },
  lead? : (@view.View) -> Unit,
  title_after? : (@view.View) -> Unit,
  in_words? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  // (with a note under its title the control is on the title's first line, never across their middle; alone, in the
  // row's middle as it was)
  let noted = fn() { note() != "" }
  let in_overlay = parent.lent(floating_host_lent) is Some(_)
  if look_node(parent) is Wide {
    // (among a card's words, its title as strong as a setting's: switch_row's wide)
    if in_words {
      wide_control_row_node(
        parent,
        title,
        note,
        lead,
        control,
        title_after~,
        looks=(fn() { setting_title() }, fn() { if in_overlay { field_hint_overlay } else { theme().rows.note } }),
        first_line=true,
        first_line_while=noted,
      )
    } else {
      wide_control_row_node(parent, title, note, lead, control, title_after~, first_line=true, first_line_while=noted)
    }
    return
  }
  // (narrow, among a card's words: a row of words with its control, no row's ground or room of its own, switch_row's
  // in_words)
  if in_words {
    wide_control_row_node(
      parent,
      title,
      note,
      lead,
      control,
      title_after~,
      looks=(fn() { pg_switch_title }, fn() { (if in_overlay { field_hint_overlay } else { meta }).then(full_words) }),
      first_line=true,
      first_line_while=noted,
    )
    return
  }
  parent.box(made_for=loc, fn(r) {
    r
    // (at its end as far in as holds a switch on its title's line out of the row's and the card's corners, every
    // switch of a card at one edge)
    .padding(Is((text_in, text_in, dmax(text_in, group_corner - list_pad), text_in)))
    .radius(Is(@ui.concentric(group_corner, list_pad)))
    .min_height(By(fn() { Some(theme().items.least) }))
    .lies_along(Is(Middle))
    |> ignore
    r.box(fn(head) {
      head
      .row(Is(true))
      .wraps(Is(Some(6.0)))
      .gap(Is(12.0))
      .lies_along(Is(End))
      .lines_up(Is(Some(Middle)))
      |> ignore
      let t = led_title_node(head, title, fn() { pg_switch_title }, lead, title_after~).grow(Is(1.0))
      if title_after is Some(_) {
        t.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
      }
      head.box(fn(end) {
        end
        .row(Is(true))
        .gap(Is(8.0))
        .lines_up(Is(Some(Middle)))
        .shrink(Is(0.0))
        .height(By(fn() {
          guard noted() else { return None }
          end.words_redone() |> ignore
          let line = node_sp(end, @ui.tree_theme().text_size(Body).1)
          let track = switch_size(Narrow).1
          Some(dmax(line, track))
        }))
        |> ignore
        control(end)
      })
      |> ignore
    })
    |> ignore
    r.show(noted, fn(n) {
      n.margin(Is((0.0, 2.0, 0.0, 0.0))) |> ignore
      styled_words(n, note, fn() { switch_row_note }) |> ignore
    })
  })
  |> ignore
}

///|
/// A group's switch row as nodes of the window's tree (switch_row's: narrow: its title, its note under it, its switch
/// at its end on the title's line where there is a note, else in the row's middle; wide: wide_control_row_node's, the
/// same); the switch alone answers. `on`, `turn`: switch_node's. `in_words`: on a page's card of words
/// (page_card_node), where narrow it is a row of its words (16 between them and the switch), not a group's row.
/// `busy`: what it set is on its way (switch_row's: a spinner before its switch, not turned again meanwhile).
#callsite(autofill(loc))
pub fn switch_row_node(
  parent : @view.View,
  title : () -> String,
  on : () -> Bool,
  turn : (Bool) -> Unit,
  note? : () -> String = fn() { "" },
  disabled? : () -> Bool = fn() { false },
  lead? : (@view.View) -> Unit,
  title_after? : (@view.View) -> Unit,
  in_words? : Bool = false,
  busy? : () -> Bool = fn() { false },
  loc~ : SourceLoc,
) -> Unit {
  let control = fn(r : @view.View) {
    r.show(busy, fn(s) { spinner_node(s, size=spinner_size) |> ignore })
    switch_node(r, on, turn, title, disabled=fn() { disabled() || busy() })
  }
  control_row_node(parent, title, control, note~, lead?, title_after?, in_words~, loc~)
}

///|
/// A row's title (led_title's), `lead` before it on its line where given (a workspace's mark) and `title_after` after
/// it on its line where given (a tag, e.g. 当前使用), 6 apart.
#callsite(autofill(loc))
fn led_title_node(
  parent : @view.View,
  title : () -> String,
  look : () -> @ui.TextStyle,
  lead : ((@view.View) -> Unit)?,
  title_after? : ((@view.View) -> Unit)? = None,
  loc~ : SourceLoc,
) -> @view.View {
  match (lead, title_after) {
    (None, None) => words_node(parent, title, look)
    _ =>
      parent.box(made_for=loc, fn(l) {
        l.row(Is(true)).gap(Is(led_title_gap)).lines_up(Is(Some(Middle))) |> ignore
        match lead {
          Some(make) => make(l)
          None => ()
        }
        let w = words_node(l, title, fn() {
          if title_after is Some(_) {
            look().then(cut_words)
          } else {
            look()
          }
        })
        if title_after is Some(_) {
          w.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
        }
        match title_after {
          Some(after) =>
            l.box(fn(a) {
              a.shrink(Is(0.0)) |> ignore
              after(a)
            })
            |> ignore
          None => ()
        }
      })
  }
}

///|
/// led_title_line's room between the lead and the title (gap=S1_5).
let led_title_gap : Double = 6.0

///|
/// What a group holds that is not a row (block's: a section's button under its group): narrow, as far in as a card's
/// rows' words, 12 over and under; wide, on a list's card (part_of) as a row of it is (wide_in_list's: as far in as its
/// rows' words, 10 over and under, as high as one at least), else on the page as it is; what `make` makes in it 12 apart.
#callsite(autofill(loc))
pub fn block_node(parent : @view.View, make : (@view.View) -> Unit, loc~ : SourceLoc) -> Unit {
  let narrow = look_node(parent) is Narrow
  let listed = !narrow && part_of(parent).list
  let room = if narrow { (text_in, text_in, text_in, text_in) } else if listed {
    (text_in, wide_row_over, if in_pane_node(parent) { card_control_end } else { list_control_end }, wide_row_over)
  } else {
    (0.0, 0.0, 0.0, 0.0)
  }
  parent.box(made_for=loc, fn(b) {
    b.gap(Is(block_gap)).padding(Is(room)) |> ignore
    if listed {
      b.lies_along(Is(Middle)).min_height(By(fn() { Some(theme().items.least) })) |> ignore
    }
    make(b)
  })
  |> ignore
}

///|
/// pg_block's and wide_block's gap=S3.
let block_gap : Double = 12.0

///|
/// How wide a page's block is in a page `w` wide laid out `look` (what page_block and the wide column leave it): narrow,
/// the page's room 12 from its sides; wide, the column's (desk_column's).
pub fn block_width(look : Look, w : Double) -> Double {
  match look {
    Narrow => w - 2.0 * pg_room_in
    Wide => dmin(desk_column_most, dmin(w - 2.0 * desk_lane_in, desk_lane_most) - 2.0 * desk_column_in)
  }
}

///|
/// A block of a page made once (page_node's `content`), in the page's room: 12 from its sides (pg_room), `make` making
/// what it holds.
#callsite(autofill(loc))
pub fn page_block(parent : @view.View, make : (@view.View) -> Unit, loc~ : SourceLoc) -> Unit {
  // (in a panel of its own (pane_lent): its cards the panel's, `panel_card_in` from its sides, as pg_room_now has them)
  let side = if in_pane_node(parent) { panel_card_in } else { pg_room_in }
  parent.box(made_for=loc, fn(room) {
    room.padding(Is((side, 0.0, side, 0.0))) |> ignore
    make(room)
  })
  |> ignore
}

///|
/// What the part over it does, in a line or two (page_note's), as `words` says it now: narrow, mSegNote (12 in, 8 over
/// and 4 under, the meta's muted); wide, desk_hint (8 over, 624 at most, the meta's muted); in red where it says what is
/// wrong, `bad`.
#callsite(autofill(loc))
pub fn page_note_node(
  parent : @view.View,
  words : () -> String,
  bad? : () -> Bool = fn() { false },
  loc~ : SourceLoc,
) -> Unit {
  match look_node(parent) {
    Narrow =>
      parent.box(made_for=loc, fn(n) {
        n.padding(Is((pg_note_x, pg_note_top, pg_note_x, pg_note_foot))) |> ignore
        n.box(fn(w) { styled_words(w, words, fn() { if bad() { pg_note_bad } else { pg_note } }) |> ignore }) |> ignore
      })
      |> ignore
    Wide =>
      parent.box(fn(n) {
        n.padding(Is((0.0, pg_note_top, 0.0, 0.0))).max_width(Is(Some(desk_hint_most))) |> ignore
        n.box(fn(w) { styled_words(w, words, fn() { if bad() { desk_note_bad } else { desk_hint_words } }) |> ignore })
        |> ignore
      })
      |> ignore
  }
}

///|
/// What a page says in place of what it lists where it has none, `words` as it says it now: narrow, as what the page is
/// for is said (pg_lead_box: 12 in, 10 under, the secondary's words); wide, as it is, the UI's muted (up_said's).
#callsite(autofill(loc))
pub fn page_none_node(parent : @view.View, words : () -> String, loc~ : SourceLoc) -> Unit {
  none_said_node(loc~, parent, words, fn() { pg_lead }, pg_lead_x, pg_lead_foot)
}

///|
/// pg_note_box's room (px=S3, pt=S2, pb=S1).
let pg_note_x : Double = 12.0

///|
let pg_note_top : Double = 8.0

///|
let pg_note_foot : Double = 4.0

///|
/// A choice of a few on the page (page_choice's; narrow: Seg as wide as the page's room, seg_fill_node, 10 under it; wide:
/// as wide as its options, each `item_w` at least, at the line's start, standing as a section does), `labels` as they
/// are now, `chosen()` the one chosen, `choose` told the one a person chooses (the caller says it chosen then:
/// `chosen` follows it).
#callsite(autofill(loc))
pub fn page_choice_node(
  parent : @view.View,
  labels : () -> Array[String],
  chosen : () -> Int,
  choose : (Int) -> Unit,
  item_w? : Double = 0.0,
  thumb? : SegThumb,
  loc~ : SourceLoc,
) -> Unit {
  let at = part_of(parent)
  if at.look is Wide {
    // (a wide page's: as wide as its options, each `item_w` at least, at the line's start (desk_choice_row), standing as
    // a section does where it is in none: page_choice's wide_alone)
    let make = fn(p : @view.View) {
      p.box(fn(row) {
        row.row(Is(true)) |> ignore
        seg_node(row, labels, chosen, choose, item_w~) |> ignore
      })
      |> ignore
    }
    if at.section {
      make(parent)
    } else {
      parent.box(made_for=loc, fn(r) {
        r.padding(Is((0.0, 0.0, 0.0, section_foot))) |> ignore
        make(r)
      })
      |> ignore
    }
    return
  }
  parent.box(fn(b) {
    b.padding(Is((0.0, 0.0, 0.0, pg_choice_foot))) |> ignore
    // (a narrow page's: Seg filling the page's room, as segmented's on a narrow page; `item_w` a wide page's alone)
    seg_fill_node(b, labels, chosen, choose, thumb?) |> ignore
  })
  |> ignore
}

///|
/// pg_choice_box's room under it (pb=S2_5).
let pg_choice_foot : Double = 10.0

///|
/// Words that do something when tapped (tap_text's, as a node): a link's ink, `size` (15) on 1.4 its size, one line,
/// rippled round its words (6 past them on each side, 3 over and under, 8 round) as it is pressed; `press` done then.
#callsite(autofill(loc))
pub fn tap_text_node(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  size? : Double = 15.0,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(b) {
    // (its ripple's room round its words, taking none of the line's: tap_text's press_out)
    b
    .row(Is(true))
    .padding(Is((tap_out, tap_out / 2.0, tap_out, tap_out / 2.0)))
    .margin(Is((-tap_out, -tap_out / 2.0, -tap_out, -tap_out / 2.0)))
    |> ignore
    pressed_node(b, press, Is(tap_corner), Link, label)
    b.box(fn(w) {
      w
      .words(By(label))
      .words_look(Is({ size, weight: 400, line: size * 1.4, wrap: false, tracking: @view.letters_own, balance: false, max_lines: 0 }))
      .ink(By(fn() { link_ink() }))
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// tap_text's ripple past its words (press_out) and its corner (press_corner).
let tap_out : Double = 6.0

///|
let tap_corner : Double = 8.0

///|
/// How big a station's mark stands before a row's name (desk_mark's, on every width).
pub let row_mark : Double = desk_mark

///|
/// A card of a page's (page_card's) in `parent`: as wide as the page's room, 20 in, what `body` puts on it 14 apart,
/// round as a card is (Xl3), on the card's ground; under it to what follows, narrow 10 (pg_card_room), wide a section's
/// 28 where it stands alone on the page (wide_alone's) and none in a section, none where it is a layer of one thing
/// (`layered`: page_card in layers, the card alone). `footed`: a button at its foot, the card's
/// room under it the capsule's that stands in its corner (foot_pad). What is on it is a card's words (page_card's
/// `in_words`): a row on it that has a card's form (a switch's row) is told so where it is made, by whoever makes it on
/// the card (`body` given the card's node), as what is made later on it is.
#callsite(autofill(loc))
pub fn page_card_node(
  parent : @view.View,
  body : (@view.View) -> Unit,
  footed? : Bool = false,
  layered? : Bool = false,
  layered_narrow? : Bool = false,
  glass? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  let at = part_of(parent)
  let card = fn(v : @view.View) {
    v.box(fn(k) {
      k
      .padding(Is((card_pad, card_pad, card_pad, if footed { card_foot_in(button_height()) } else { card_pad })))
      .gap(Is(page_card_gap))
      .radius(By(fn() { @ui.tree_theme().corner(Xl3) }))
      .lends(part_at, { ..at, list: false, card: true })
      |> ignore
      if glass {
        panel_surface_decorate(k, solid=panel_ground, clips=false) |> ignore
        floating_host_lend(k)
      } else {
        k.ground(By(fn() { @ui.tree_theme().color(Card) })) |> ignore
      }
      corner_card_node(k, fn() { @ui.tree_theme().corner(Xl3) }, inset=fn() { card_pad })
      body(k)
    })
    |> ignore
  }
  if layered || (layered_narrow && at.look is Narrow) || (at.look is Wide && at.section) {
    card(parent)
  } else {
    // (narrow, 10 under it; wide, alone on the page, a section's 28 (wide_alone's))
    parent.box(made_for=loc, fn(room) {
      room.padding(Is((0.0, 0.0, 0.0, if at.look is Wide { section_foot } else { page_card_foot }))) |> ignore
      card(room)
    })
    |> ignore
  }
}

///|
/// Words on a card (card_lines', cardRowText) in `parent`: its `title` strong, `words` under it, `note` quieter under
/// them, `bad` in red, 2 apart, each while it says any, as it says it now. As tall as its lines always, where the card
/// it is on is short of room while it moves too: never squeezed under what follows it on the card.
#callsite(autofill(loc))
pub fn card_lines_node(
  parent : @view.View,
  title : () -> String,
  words? : () -> String = fn() { "" },
  note? : () -> String = fn() { "" },
  bad? : () -> String = fn() { "" },
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(l) {
    l.min_width(Is(Some(0.0))).gap(Is(card_lines_gap)) |> ignore
    for line in [(title, desk_strong), (words, desk_words), (note, desk_muted), (bad, desk_note_bad)] {
      let (said, look) = line
      l.show(fn() { said() != "" }, fn(w) { styled_words(w, said, fn() { look }) |> ignore })
    }
  })
  |> ignore
}

///|
/// card_lines' room between its lines (desk_card_text's gap=S0_5).
let card_lines_gap : Double = 2.0

///|
/// A footed card's buttons (card_foot's, cardFoot), made by `make` in a row in `parent`, last on the card: 8 apart,
/// across their middle, reaching its foot corners as far as they are tall, at its start (the first, without an icon,
/// its words at the card's: button_node's `card_words`), or its end where `at_end`.
#callsite(autofill(loc))
pub fn card_foot_node(
  parent : @view.View,
  make : (@view.View) -> Unit,
  at_end? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(f) {
    let out = card_foot_in(button_height()) - card_pad
    f
    .row(Is(true))
    .gap(Is(card_foot_gap))
    .lines_up(Is(Some(Middle)))
    .wraps(By(fn() { Some(ask_foot_lines()) }), reverse=!at_end)
    .margin(Is((out, 0.0, out, 0.0)))
    |> ignore
    if at_end {
      f.lies_along(Is(End)) |> ignore
    }
    make(f)
  })
  |> ignore
}

///|
/// card_foot's room between its buttons (pg_card_foot's gap=S2).
let card_foot_gap : Double = 8.0


///|
/// A page's card's room between what is on it (desk_card's gap=S3_5) and under it (pg_card_room's pb=S2_5).
let page_card_gap : Double = 14.0

///|
let page_card_foot : Double = 10.0

///|
/// Words of `style` in a node of `parent`'s (styled_words': cut short on their line where `style` says so), `words` as
/// they are said: the node.
#callsite(autofill(loc))
pub fn words_node(
  parent : @view.View,
  words : () -> String,
  style : () -> @ui.TextStyle,
  loc~ : SourceLoc,
) -> @view.View {
  parent.box(made_for=loc, fn(w) { styled_words(w, words, style) |> ignore })
}

///|
/// words_node's, its words picked with the pointer where what holds it has its words picked (@ui.words_picked): what is
/// read rather than pressed. The node.
#callsite(autofill(loc))
pub fn read_words_node(
  parent : @view.View,
  words : () -> String,
  style : () -> @ui.TextStyle,
  loc~ : SourceLoc,
) -> @view.View {
  parent.box(made_for=loc, fn(w) { styled_look(w.words_runs(By(fn() { [@ui.span(words())] })), style) |> ignore })
}

///|
/// A round key in a bar (nav_button's) as a node: `side` across, round, its icon `icon_size` in the
/// ink (or `ink`) in its middle, no disc behind it (a ground while pressed: its ripple), read out a button named
/// `label`; `press` done as it is pressed.
#callsite(autofill(loc))
pub fn round_key_node(
  parent : @view.View,
  icon : String,
  label : () -> String,
  press : () -> Unit,
  side? : Double = 34.0,
  icon_size? : Double = 22.0,
  ink? : () -> Int64 = fn() { theme().p.text },
  opener? : Opener,
  icon_now? : () -> String,
  loc~ : SourceLoc,
) -> Unit {
  let look = fn(k : @view.View, go : () -> Unit) {
    k
    .width(Is(Some(side)))
    .height(Is(Some(side)))
    .radius(Is(side / 2.0))
    .lines_up(Is(Some(Middle)))
    .lies_along(Is(Middle))
    |> ignore
    if @glass.in_liquid_pill(k) {
      k.focus_ring(Is(Some((-1.5, -1.5, 0L)))) |> ignore
      hover_ground_node(k, color=fn() { @glass.liquid_pill_hover_ink(solid=k.glass_solid()) })
    } else {
      hover_ground_node(k)
    }
    rippled_look(loc~, k, Is(side / 2.0), go, ink=fn() { bar_pill_press_ink(solid=k.glass_solid()) }, pointer=true)
    bind_pill_press(k)
    icon_node(k, icon, icon_size, By(ink), name_now?=icon_now, weighed=true) |> ignore
  }
  match opener {
    Some(o) =>
      @headless.disclosure(made_for=loc, parent, label, fn() { o.open() }, fn(_) { @view.transition(press) }, fn(k, d) {
        look(k, fn() { d.press() })
      })
      |> ignore
    None =>
      @headless.button(made_for=loc, parent, label, fn(_) { press() }, fn(k, b) {
        look(k, fn() { b.press() })
      })
      |> ignore
  }
}

///|
/// A round key on a disc of its own as a node: `side` across, round, on `ground`, what `inside` makes in its middle
/// (an icon, a spinner while what it set going is asked); read out a button named `label`, `press` done as it is
/// pressed, rippling round its corner.
#callsite(autofill(loc))
pub fn disc_key_node(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  side~ : Double,
  ground~ : () -> Int64,
  inside : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  // (the headless button's, its ripple round_key_node's: rippled_look)
  @headless.button(made_for=loc, parent, label, fn(_) { press() }, fn(k, b) {
    k
    .width(Is(Some(side)))
    .height(Is(Some(side)))
    .radius(Is(side / 2.0))
    .ground(By(ground))
    .lines_up(Is(Some(Middle)))
    .lies_along(Is(Middle))
    |> ignore
    rippled_look(loc~, k, Is(side / 2.0), fn() { b.press() })
    inside(k)
  })
  |> ignore
}

///|
/// A top bar's title (`look`: top_bar_title_look, Home's workspace name's its own; in the tree theme's ink), on one line,
/// giving way in its row where it has not the room (the line then ends in an ellipsis, as every one-line words' do).
#callsite(autofill(loc))
pub fn top_bar_title_node(
  parent : @view.View,
  words : () -> String,
  look? : @view.WordsLook = top_bar_title_look,
  loc~ : SourceLoc,
) -> @view.View {
  parent.box(made_for=loc, fn(w) {
    w
    .words(By(words))
    .words_look(Is(look))
    .ink(By(fn() { @ui.tree_theme().color(Fg) }))
    .cuts(Is(true))
    .min_width(Is(Some(0.0)))
    |> ignore
  })
}

///|
/// A card's one row with a control at its end (a button) standing in the card's corner, concentric with it: its top,
/// foot and end stand `@ui.capsule_in(corner, button_height())` from the card's edges so the capsule button's corner
/// matches the card's (`card_corner` in a pane, `list_card_corner` otherwise).
/// `words` on its start as a row's title, as far in as the other rows' are.
#callsite(autofill(loc))
pub fn corner_row_node(parent : @view.View, words : () -> String, end : (@view.View) -> Unit, loc~ : SourceLoc) -> Unit {
  let wide = part_of(parent).look is Wide
  let pane = in_pane_node(parent)
  // (the card's padding above and below, and at its ends: group_node's, wide_group_node's)
  let pad = if pane { corner_inset } else { list_pad }
  let corner = if pane { card_corner } else { list_card_corner }
  let want = @ui.capsule_in(corner, button_height())
  let extra = dmax(0.0, want - pad)
  let ends = if wide && pane { card_pad - wide_row_over } else { pad }
  parent.box(made_for=loc, fn(row) {
    row
    .row(Is(true))
    .lines_up(Is(Some(Middle)))
    .min_height(Is(Some(button_height())))
    .gap(Is(text_in))
    .padding(Is((dmax(0.0, text_in + list_pad - ends), extra, 0.0, extra)))
    |> ignore
    words_node(row, words, fn() { pg_row_title }).grow(Is(1.0)).shrink(Is(1.0)) |> ignore
    row.box(fn(e) {
      e.margin(Is((0.0, 0.0, want - ends, 0.0))) |> ignore
      end(e)
    })
    |> ignore
  })
  |> ignore
}

///|
/// A figure (a code to scan, a picture) and the words about it (figure_words', as nodes) in `parent`: wide, the words
/// beside it across their middle, 24 apart; narrow, under it, 16 apart, as wide as the page. `figure` makes the one,
/// `words` the other, each in the box given.
#callsite(autofill(loc))
pub fn figure_words_node(
  parent : @view.View,
  figure : (@view.View) -> Unit,
  words : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  let narrow = look_node(parent) is Narrow
  parent.box(made_for=loc, fn(b) {
    style_node(b, fn() { if narrow { figure_under } else { figure_beside } })
    figure(b)
    b.box(fn(w) {
      style_node(w, fn() { if narrow { figure_words_under } else { figure_words_beside } }, in_row=!narrow)
      words(w)
    })
    |> ignore
  })
  |> ignore
}

///|
/// What stands beside the first line of a block of words (an icon, a mark, a number in its circle, a radio), made by
/// `make` in `parent`: as tall as a line of words `size` (its `leading` where it says one) at the system's size of
/// words, what it holds across that line's middle both ways, so it sits on that line whatever is under it (the user,
/// 2026-11-14: 「不应该一个图标或者一行内容跟多行做垂直居中对齐」). The node.
#callsite(autofill(loc))
pub fn first_line_node(
  parent : @view.View,
  size : @ui.TextSize,
  make : (@view.View) -> Unit,
  leading? : @ui.Leading,
  loc~ : SourceLoc,
) -> @view.View {
  parent.box(made_for=loc, fn(l) {
    l
    .shrink(Is(0.0))
    .lies_along(Is(Middle))
    .lines_up(Is(Some(Middle)))
    .height(By(fn() {
      l.words_redone() |> ignore
      let th = @ui.tree_theme()
      let line = match leading {
        Some(d) => th.leading(d).unwrap_or(th.text_size(size).1)
        None => th.text_size(size).1
      }
      Some(node_sp(l, line))
    }))
    |> ignore
    make(l)
  })
}

///|
/// How far down from the top of a row aligned at `Start` a line of `own` (`own_leading`, `own_weight`) sits to share
/// the first-line baseline of `primary` (`leading`, `weight`) in `v`'s tree (followed across theme, words_scale and
/// `set_web_lines` / `words_redone`).
pub fn baseline_drop(
  v : @view.View,
  primary : @ui.TextSize,
  own : @ui.TextSize,
  leading? : @ui.Leading,
  own_leading? : @ui.Leading,
  weight? : Int = 400,
  own_weight? : Int = 400,
) -> Double {
  v.words_redone() |> ignore
  let th = @ui.tree_theme()
  let (p_sz, p_ln0) = th.text_size(primary)
  let p_ln = match leading {
    Some(l) => th.leading(l).unwrap_or(p_ln0)
    None => p_ln0
  }
  let (o_sz, o_ln0) = th.text_size(own)
  let o_ln = match own_leading {
    Some(l) => th.leading(l).unwrap_or(o_ln0)
    None => o_ln0
  }
  let p_base = @ui.line_baseline(node_sp(v, p_ln), size=node_sp(v, p_sz), weight~)
  let o_base = @ui.line_baseline(node_sp(v, o_ln), size=node_sp(v, o_sz), weight=own_weight)
  dmax(0.0, p_base - o_base)
}

///|
/// Node `v` (in a row with `lines_up(Is(Some(Start)))` / `align=AStart`) dropped by `baseline_drop` so its first line
/// of `own` shares the baseline of `primary`'s first line, even when `primary` wraps to multiple lines.
#callsite(autofill(loc))
pub fn on_baseline(
  v : @view.View,
  primary : @ui.TextSize,
  own : @ui.TextSize,
  leading? : @ui.Leading,
  own_leading? : @ui.Leading,
  weight? : Int = 400,
  own_weight? : Int = 400,
  loc~ : SourceLoc,
) -> @view.View {
  v.margin(loc~, By(fn() {
    (0.0, baseline_drop(v, primary, own, leading?, own_leading?, weight~, own_weight~), 0.0, 0.0)
  }))
}

///|
/// A list's keys `now` as read, `was` the ones read last kept anew, `other` whether they are another set in place of
/// the one before (some of these new and some of those gone in one change: another part or tab of the page, what it
/// shows as it is answered in place of what it showed waiting or empty, another folder): there at once, not each block
/// opening over the other's closing. Keys only come (more came) or only go (one taken away, the last one too) make
/// their way; read again with nothing changed, what the change was stays (page_node, wide_page_node,
/// panel_list_node).
pub fn[K : Hash + Eq] pg_blocks_read(was : Ref[Set[K]], other : Ref[Bool], now : Array[K]) -> Array[K] {
  let seen : Set[K] = Set([])
  let mut came = false
  for k in now {
    seen.insert(k)
    if !was.val.contains(k) {
      came = true
    }
  }
  let mut went = false
  for k in was.val {
    if !seen.contains(k) {
      went = true
    }
  }
  // (read again with nothing changed (the same change's list reading its keys once more): what that change was stays)
  if came || went {
    other.val = came && went
  }
  was.val = seen
  now
}

///|
/// A column of rows inside a list card (`group_node`), spaced as the card's rows are on either screen (`desk_list_gap`
/// wide, none narrow).
#callsite(autofill(loc))
pub fn list_rows_node(parent : @view.View, make : (@view.View) -> Unit, loc~ : SourceLoc) -> Unit {
  let wide = look_node(parent) is Wide
  parent.box(made_for=loc, fn(r) {
    if wide {
      r.gap(Is(desk_list_gap)) |> ignore
    }
    make(r)
  })
  |> ignore
}

///|
/// The leading face of a list card's row that holds its own gesture or trailing control beside it (`bars.mbt`):
/// `mark` (20 wide, 24 high) before `title`, laid out with the room and words of the card's other rows on either
/// screen (`link_row_node` narrow, `wide_link_row_node` wide); `make` given the face node itself.
#callsite(autofill(loc))
pub fn list_row_face_node(
  parent : @view.View,
  mark : (@view.View) -> Unit,
  title : () -> String,
  make? : (@view.View) -> Unit = fn(_) {  },
  loc~ : SourceLoc,
) -> Unit {
  let wide = look_node(parent) is Wide
  let over = if wide { wide_row_over } else { text_in }
  parent.box(made_for=loc, fn(face) {
    face
    .row(Is(true))
    .grow(Is(1.0))
    .shrink(Is(1.0))
    .min_width(Is(Some(0.0)))
    .padding(Is((text_in, over, 12.0, over)))
    .gap(Is(12.0))
    .lines_up(Is(Some(Middle)))
    |> ignore
    make(face)
    face.box(fn(m) {
      m.width(Is(Some(20.0))).height(Is(Some(24.0))).lines_up(Is(Some(Middle))).lies_along(Is(Middle)) |> ignore
      mark(m)
    })
    |> ignore
    face.box(fn(w) {
      w.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
      words_node(w, title, fn() { if wide { desk_list_title } else { pg_row_title } }) |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// A document body in `parent`: wrapped in a layered card when narrow, placed directly on the page when wide.
#callsite(autofill(loc))
pub fn page_narrow_card_node(
  parent : @view.View,
  body : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  if look_node(parent) is Narrow {
    page_card_node(loc~, parent, layered=true, body)
  } else {
    body(parent)
  }
}

///|
/// Content sitting on a page's ground: directly in `parent` when wide, inset by `pg_card_room` when narrow.
#callsite(autofill(loc))
pub fn page_gutter_node(
  parent : @view.View,
  body : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  match look_node(parent) {
    Wide => body(parent)
    Narrow =>
      parent.box(made_for=loc, fn(g) {
        style_node(g, fn() { pg_card_room })
        body(g)
      })
      |> ignore
  }
}

///|
/// A page header action button that opens a menu or dialog: a round icon button when narrow, a plain icon+label button
/// when wide.
#callsite(autofill(loc))
pub fn page_action_opens_node(
  parent : @view.View,
  icon : String,
  label : () -> String,
  press : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  if look_node(parent) is Narrow {
    icon_button_opens_node(loc~, parent, icon, label, press) |> ignore
  } else {
    button_opens_node(loc~, parent, label, press, tone=Plain, icon~) |> ignore
  }
}

///|
// kept across runs: a value (no field of it changes)
let pg_filter_room_wide : @ui.Style = @ui.css("w=Full pt=S2 pb=S3 align=AStart")

///|
// kept across runs: a value (no field of it changes)
let pg_filter_room_narrow : @ui.Style = @ui.css("w=Full pb=S2_5 align=AStart")

///|
// kept across runs: a value (no field of it changes)
let pg_empty_room_wide : @ui.Style = @ui.css("w=Full")

///|
// kept across runs: a value (no field of it changes)
let pg_quiet_room_wide : @ui.Style = @ui.css("w=Full pb=S1_5")

///|
// kept across runs: a value (no field of it changes)
let pg_quiet_heading_text : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, weight=Medium, color=Muted, wrap=false)

///|
/// A page's filter bar container: responsive spacing above and below the filter control.
#callsite(autofill(loc))
pub fn page_filter_room_node(
  parent : @view.View,
  body : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  let wide = look_node(parent) is Wide
  parent.box(made_for=loc, fn(f) {
    style_node(f, fn() { if wide { pg_filter_room_wide } else { pg_filter_room_narrow } })
    body(f)
  })
  |> ignore
}

///|
/// A page's empty/error message container under the filter bar: responsive spacing for wide and narrow layouts.
#callsite(autofill(loc))
pub fn page_empty_room_node(
  parent : @view.View,
  body : (@view.View) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  let wide = look_node(parent) is Wide
  parent.box(made_for=loc, fn(n) {
    style_node(n, fn() { if wide { pg_empty_room_wide } else { pg_filter_room_narrow } })
    body(n)
  })
  |> ignore
}

///|
/// A quiet section heading over a group: a compact muted label when wide, a standard `heading_node` when narrow.
#callsite(autofill(loc))
pub fn quiet_heading_node(
  parent : @view.View,
  title : () -> String,
  loc~ : SourceLoc,
) -> Unit {
  if look_node(parent) is Wide {
    parent.box(made_for=loc, fn(t) {
      style_node(t, fn() { pg_quiet_room_wide })
      words_node(t, title, fn() { pg_quiet_heading_text }) |> ignore
    })
    |> ignore
  } else {
    heading_node(loc~, parent, title)
  }
}

///|
/// Trailing container setup for a row's end slot: sets a 12pt gap, enables `fits` when wide, and renders `facts` only
/// in the wide arrangement.
pub fn row_end_facts_node(
  parent : @view.View,
  facts : (@view.View) -> Unit,
) -> Unit {
  let wide = look_node(parent) is Wide
  parent.gap(Is(12.0)).fits(Is(wide)) |> ignore
  if wide {
    facts(parent)
  }
}

///|
/// A row-level inline action: a standard button when wide, a link-ink `tap_text_node` when narrow.
#callsite(autofill(loc))
pub fn row_action_node(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  if look_node(parent) is Wide {
    button_node(loc~, parent, label, press) |> ignore
  } else {
    tap_text_node(loc~, parent, label, press)
  }
}

///|
// kept across runs: a value (no field of it changes)
let pg_foot_bar_wide : @ui.Style = @ui.css("row w=Full pt=S5 gap=S3 align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let pg_foot_bar_narrow : @ui.Style = @ui.css("row w=Full px=S1 pt=S4 gap=S3 align=ACenter")

///|
/// A wrapping footer action bar at the bottom of a page: responsive top/side padding for wide and narrow layouts.
#callsite(autofill(loc))
pub fn page_foot_bar_node(
  parent : @view.View,
  body : (@view.View) -> Unit,
  wrap_gap? : Double = 12.0,
  loc~ : SourceLoc,
) -> Unit {
  let wide = look_node(parent) is Wide
  parent.box(made_for=loc, fn(f) {
    style_node(f, fn() { if wide { pg_foot_bar_wide } else { pg_foot_bar_narrow } })
    f.wraps(Is(Some(wrap_gap))) |> ignore
    body(f)
  })
  |> ignore
}

///|
let said_line_glyph : Double = 16.0

///|
let said_line_least : Double = 30.0

///|
// kept across runs: a value (no field of it changes)
let said_line_row_wide : @ui.Style = @ui.style(row=true, w=Full, min_h=Fixed(said_line_least), gap=S3, align=AStart)

///|
// kept across runs: a value (no field of it changes)
let said_line_row_narrow : @ui.Style = pg_said_row.then(@ui.style(radius=group_row_end_radius)).then(@ui.css("align=AStart"))

///|
// kept across runs: a value (no field of it changes)
let said_line_words : @ui.Style = @ui.style(w=grow, gap=S1)

///|
// kept across runs: a value (no field of it changes)
let said_line_ui : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, color=Fg, w=Full)

///|
// kept across runs: a value (no field of it changes)
let said_line_body : @ui.TextStyle = body.then(full_words)

///|
// kept across runs: a value (no field of it changes)
let said_line_why : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Muted, w=Full)

///|
// kept across runs: a value (no field of it changes)
let said_line_acts : @ui.Style = @ui.css("row gap=S5 pt=S1_5")

///|
/// A sentence row inside a card: a leading icon aligned to the first line, multi-line `title`, optional `note` below,
/// and an optional action row `acts` shown while `acts_shown` holds, styled for wide and narrow arrangements.
#callsite(autofill(loc))
pub fn said_line_node(
  parent : @view.View,
  title : () -> String,
  icon : () -> String,
  ink : () -> Int64,
  note? : () -> String = fn() { "" },
  acts~ : (@view.View) -> Unit,
  acts_shown~ : () -> Bool,
  loc~ : SourceLoc,
) -> Unit {
  let wide = look_node(parent) is Wide
  parent.box(made_for=loc, fn(r) {
    style_node(r, fn() { if wide { said_line_row_wide } else { said_line_row_narrow } })
    let mark = fn(m : @view.View) {
      icon_node(m, @signals.untracked(icon), said_line_glyph, By(ink), name_now=icon) |> ignore
    }
    if wide {
      first_line_node(r, Ui, leading=L6, mark) |> ignore
    } else {
      first_line_node(r, Body, mark) |> ignore
    }
    r.box(fn(t) {
      style_node(t, fn() { said_line_words }, in_row=true)
      words_node(t, title, fn() { if wide { said_line_ui } else { said_line_body } }) |> ignore
      t.show(fn() { note() != "" }, fn(w) {
        words_node(w, note, fn() { if wide { said_line_why } else { pg_link_note } }) |> ignore
      })
      t.show(acts_shown, fn(ab) {
        style_node(ab, fn() { said_line_acts })
        acts(ab)
      })
    })
    |> ignore
  })
  |> ignore
}
