// ＋ pressed on a touch system (still.fail's Android and iOS apps). On 小屏 a sheet with no glass and no scrim of its own
// (floating_sheet_nodes), its parts floating over the chat as it is on their own glass: 文件 over Station 文件 in one card,
// over the gallery's recent photos (recent.mbt), under them × where ＋ was and 拍照 | 照片和视频 in one capsule (添加 n 个 in its
// place while photos are chosen in the strip), each coming out of ＋ as the sheet rises and going back into it as it
// closes (attach_wave). Beside ＋ (中屏/大屏, an unfolded phone's) a small panel of the strip (the camera first), then 照片,
// 文件 and Station 文件. A tile or capsule picked asks the system (held by the host where it is big: writing_add_held),
// what it answers coming into the draft as the composer is next drawn (take_in); Station 文件 puts up the shell's sheet
// of station files for the draft. On a computer ＋ is the system's picker at once (composer.mbt attach).

///|
/// What the panel holds, in its body's node `v`: on 小屏 the floating parts (attach_floating_node, `risen` whether the
/// sheet stands risen); beside ＋ the strip, then the three tiles (添加 n 个 in their place while photos are chosen in the
/// strip); each pressed shutting it (`close`) for what it asks. `plus`: ＋, where × stands on 小屏.
fn attach_body_node(
  v : @view.View,
  src : Source,
  key : String,
  close : () -> Unit,
  risen : () -> Bool,
  plus : @view.View,
) -> Unit {
  let small = @sf.in_small_panel_node(v)
  let ask = fn(kind : @hostapi.PickKind) {
    close()
    if @ui.pick(kind, hold=true, on_got=fn(files) { picked_into(key, files) }) is None {
      @sfbase.toast_later(@sf.t(if kind == Camera { "android-chat.composer.noCamera" } else { "android-chat.composer.noFiles" }))
    }
  }
  // the gallery's recent photos, read as the panel opened (attach_open), taken as they are read
  recent_reads_node(v, src)
  let tapped = fn(i : Int) {
    if i == 0 {
      ask(Camera)
    } else if i > 0 {
      close()
      match recent_photo(i - 1) {
        Some(photo) => @ui.pick_photos([photo.src], on_got=fn(files) { picked_into(key, files) }) |> ignore
        None => ()
      }
    } else {
      match recent_access() {
        // no gallery on this host: said so
        NoGallery => {
          close()
          @sfbase.toast_later(@sf.t("android-chat.composer.noRecent"))
        }
        _ => @hostapi.gallery_ask()
      }
    }
  }
  let station = fn() {
    close()
    (@sfbase.station_files_asked.val)(src, key)
  }
  if !small {
    attach_floating_node(v, src, key, close, risen, plus, tapped, ask, station)
    return
  }
  recent_strip_node(v, tapped)
  // photos chosen in the strip: 添加 n 个 where the tiles were, as high (the sheet as it is)
  v.pick(fn() { recent.chosen.length() > 0 }, at_once=true, fn(p, adding) {
    if adding {
      recent_adding_node(p, fn(files) { picked_into(key, files) }, close, small)
      return
    }
    let corner = attach_block_corner(small)
    p.box(fn(row) {
      @sf.style_node(row, fn() {
        let base = attach_tiles.then(@ui.style(pb=@sf.room_of(attach_foot(small))))
        if small { base } else { base.then(@sf.panel_card_out_node(row)).then(@sf.panel_card_last_node(row)) }
      })
      let tile_node = fn(words : String, icon : String, press : () -> Unit) {
        let label = fn() { @sf.t(words) }
        row.box(fn(tile) {
          @sf.style_node(tile, fn() { attach_tile }, in_row=true)
          tile.radius(Is(attach_block_corner(small))) |> ignore
          @sf.icon_node(tile, icon, attach_icon, By(fn() { @sf.theme().p.text })) |> ignore
          @sf.words_node(tile, label, fn() { attach_words }).words_centered(Is(true)) |> ignore
          // (Attach.kt: clip(Smooth(14)).clickable; the ladder's block corner here, or a small panel's)
          @sf.rippled_node(tile, press, corner, label)
        })
        |> ignore
      }
      tile_node("android-chat.attach.photos", "photo", fn() { ask(Photos) })
      tile_node("android-chat.attach.files", "file", fn() { ask(Files) })
      tile_node("web-pages.chat.files", "server", station)
    })
    |> ignore
  })
}

///|
/// The tiles' row (the panel's room there; attach_foot under them, 8 between).
// kept across runs: a value (no field of it changes)
let attach_tiles : @ui.Style = @ui.css("row w=Full gap=S2")

///|
/// A tile: 70 high, its icon over its name, on a quiet ground, as round as the strip's tiles (attach_block_corner).
// kept across runs: a value (no field of it changes)
let attach_tile : @ui.Style = @ui.style(
  w=@sf.grow,
  h=Fixed(attach_tile_h),
  px=S1,
  gap=S1_5,
  bg=Neutral,
  align=ACenter,
  justify=JCenter,
)

///|
let attach_tile_h : Double = 70.0

///|
// kept across runs: a value (no field of it changes)
let attach_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Fg, leading=L4, center=true, balance=true)

///|
let attach_icon : Double = 22.0

///|
/// The panel's width beside ＋ (a sheet is the window's): a phone's, as Attach.kt's sheet is laid out, so each tile has
/// the room for its name (a small panel's 280 cut Station 文件's) and the strip shows its photos past the camera.
pub let attach_w : Double = 360.0

///|
/// ＋'s parts on 小屏, in the bare sheet's body `v` (floating_sheet_nodes: no glass round them nor scrim under them, each
/// on its own glass): the card of 文件 over Station 文件 (`station`) over the strip of recent photos (显示最近照片 in its place
/// without leave to read them); under them × where ＋ was and 拍照 | 照片和视频 in one capsule, 添加 n 个 in its place while
/// photos are chosen. Each comes out of ＋ as the sheet stands risen (`risen`), the nearer to ＋ the sooner
/// (attach_wave), and goes back into it as it closes. All of it stands as far off where the sheet lays it out as puts ×
/// where ＋ (`plus`) is, worked out as the sheet rises (＋ is where the composer has it then: a capsule's start, or a
/// box's foot corner, over the system's bars or not), no further than attach_shift_most. `tapped` and `ask` as
/// attach_body_node's.
fn attach_floating_node(
  v : @view.View,
  src : Source,
  key : String,
  close : () -> Unit,
  risen : () -> Bool,
  plus : @view.View,
  tapped : (Int) -> Unit,
  ask : (@hostapi.PickKind) -> Unit,
  station : () -> Unit,
) -> Unit {
  let (_, top) = recent_in(false)
  // (the draft's station, whose files Station 文件 opens on; a new chat's has none yet)
  let st_name = fn() {
    match key.find(":") {
      Some(i) if !key.has_prefix("new:") => station_name(src, key.unsafe_substring(start=0, end=i))
      _ => ""
    }
  }
  // (how far off its place all of it stands, for × to stand where ＋ is; and ×'s room, what is put there)
  let shift = @signals.signal((0.0, 0.0))
  let key_room : Ref[@view.View?] = Ref(None)
  v.box(fn(all) {
  @sf.style_node(all, fn() { attach_wave_box })
  all.margin(By(fn() {
    let (dx, dy) = shift.get()
    (dx, dy, -dx, -dy)
  }))
  |> ignore
  let v = all
  // the files' card, as far down as the strip's top would be in a sheet
  attach_band(v, attach_files_col.then(@ui.style(pt=@sf.room_of(top + attach_files_over))), fn(col) {
    attach_wave(col, risen, attach_wave_files, attach_wave_files_up, look=attach_wave_start, fn(m) {
      attach_menu_card_node(m, fn() { ask(Files) }, st_name, station)
    })
  })
  // the strip, or what asks for the gallery
  attach_wave(v, risen, attach_wave_strip, attach_wave_strip_up, fn(m) {
    m.pick(fn() { recent.access.get() is (Whole | Chosen) }, at_once=true, fn(p, reads) {
      if reads {
        recent_floating_strip_node(p, tapped, fn() { shift.get().0 })
      } else {
        attach_band(p, attach_ask_band, fn(b) { attach_ask_pill_node(b, fn() { tapped(-1) }) })
      }
    })
  })
  // the foot: × where ＋ is, and the photos' own two (or 添加 n 个) grown out of it
  attach_band(v, attach_foot_row, last=true, fn(row) {
    row.box(fn(xk) {
      key_room.val = Some(xk)
      @sf.style_node(xk, fn() { attach_key_box }, in_row=true)
      xk.shrink(Is(0.0)) |> ignore
      attach_wave(xk, risen, attach_wave_foot, attach_wave_close, fn(m) { attach_close_key_node(m, close) })
    })
    |> ignore
    row.box(fn(slot) {
      @sf.style_node(slot, fn() { attach_foot_slot }, in_row=true)
      attach_wave(slot, risen, attach_wave_foot, attach_wave_photos, fn(m) {
        attach_photos_node(m, key, close, fn() { tapped(0) }, fn() { ask(Photos) })
      })
    })
    |> ignore
  })
  // (worked out once × is made, as the sheet stands risen: at once where it stood risen as it was made)
  all.reacts(risen, fn(on) {
    guard on && plus.alive() && key_room.val is Some(k) && k.alive() else { return }
    let (px, py, pw, ph) = plus.rect()
    let (kx, ky, kw, kh) = k.laid_window_now()
    let (dx, dy) = shift.untracked()
    let to = (dx + (px + pw / 2.0) - (kx + kw / 2.0), dy + (py + ph / 2.0) - (ky + kh / 2.0))
    // (＋ elsewhere than by the sheet's foot corner (a composer whose ＋ stands at its other end): where it is laid out)
    shift.set(if to.0.abs() <= attach_shift_most && to.1.abs() <= attach_shift_most { to } else { (0.0, 0.0) })
  })
  |> ignore
  })
  |> ignore
}

///|
/// How far off where the sheet lays them out ＋'s parts may stand for × to stand where ＋ is: a card's room in from the
/// sheet's side (panel_card_in), else ＋ is not by the corner × is laid out in.
let attach_shift_most : Double = @sf.panel_card_in

///|
/// A box as wide as a sheet's cards (`panel_card_in` from its sides), `look` laid on it; `last`: the sheet's last, as
/// far from its foot.
fn attach_band(v : @view.View, look : @ui.Style, body : (@view.View) -> Unit, last? : Bool = false) -> Unit {
  v.box(fn(b) {
    @sf.style_node(b, fn() {
      let s = look.then(@sf.panel_card_out_node(b))
      if last {
        s.then(@sf.panel_card_last_node(b))
      } else {
        s
      }
    })
    body(b)
  })
  |> ignore
}

///|
/// The files' card's band: the card at its start.
// kept across runs: a value (no field of it changes)
let attach_files_col : @ui.Style = @ui.css("w=Full align=AStart")

///|
/// How far under where a sheet's strip begins (recent_in) the files' card begins.
let attach_files_over : Double = 6.0

///|
/// What asks for the gallery's place: 12 under the files' card and 12 over the foot (as the strip's row is), at the
/// start.
// kept across runs: a value (no field of it changes)
let attach_ask_band : @ui.Style = @ui.css("w=Full pt=S3 pb=S3 align=AStart")

///|
/// The foot's row: right under the strip (whose own room, recent_floating_row's, holds its tiles' shadows), × then the
/// photos' two 8 after it.
// kept across runs: a value (no field of it changes)
let attach_foot_row : @ui.Style = @ui.css("row w=Full gap=S2 align=ACenter")

///|
/// ×'s room in the foot's row: a capsule's height round.
// kept across runs: a value (no field of it changes)
let attach_key_box : @ui.Style = @ui.css("w=S11 h=S11")

///|
/// The photos' two's room in the foot's row: what × leaves, a capsule high.
// kept across runs: a value (no field of it changes)
let attach_foot_slot : @ui.Style = @ui.style(w=@sf.grow, h=Fixed(attach_capsule_h))

///|
/// A floating capsule's height (each of ＋'s parts on 小屏), and how round its ends are.
let attach_capsule_h : Double = 44.0

///|
let attach_capsule_r : Double = attach_capsule_h / 2.0

///|
/// The capsules' icons (20: concentric with a capsule's end 12 in from it).
let attach_pill_icon : Double = 20.0

///|
/// A capsule laid out as `look` says, its glass under what `body` makes in it; pressed as a button called `label`.
fn attach_pill_box(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  look : @ui.Style,
  body : (@view.View) -> Unit,
) -> Unit {
  @sf.action_box_node(parent, label, fn(_) { press() }, fn(b) {
    @sf.style_node(b, fn() { attach_pill_row.then(look) })
    b.radius(Is(attach_capsule_r)) |> ignore
    @sf.glass_capsule_node(b, min_height=Some(attach_capsule_h), radius=Some(attach_capsule_r), interactive=true)
    |> ignore
    body(b)
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let attach_pill_row : @ui.Style = @ui.css("row h=S11 align=ACenter")

///|
/// Words in a box of their own, `pl` before them and `pr` after them (gone with them where they go: View::drops).
fn attach_spaced_words(parent : @view.View, words : () -> String, pl : Double, pr : Double) -> @view.View {
  parent.box(fn(w) {
    @sf.style_node(w, fn() { @ui.style(pl=@sf.room_of(pl), pr=@sf.room_of(pr)) })
    @sf.words_node(w, words, fn() { attach_pill_words }) |> ignore
  })
}

///|
// kept across runs: a value (no field of it changes)
let attach_pill_words : @ui.TextStyle = @ui.text_style(size=Ui, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let attach_pill_beside : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, wrap=false)

///|
/// A capsule's icon.
fn attach_pill_icon_node(parent : @view.View, name : String) -> Unit {
  @sf.icon_node(parent, name, attach_pill_icon, By(fn() { @sf.theme().p.text })) |> ignore
}

///|
/// ›, after what a capsule says where it opens more.
fn attach_chevron_node(parent : @view.View) -> Unit {
  @sf.icon_node(parent, "chevron-right", attach_chevron, By(fn() { @sf.theme().p.muted })) |> ignore
}

///|
let attach_chevron : Double = 16.0

///|
/// How far in from a capsule's end its › stands: its own air after it (~4.5) and this make it look as far in as the
/// icon at its start (12).
let attach_chevron_end : Double = 9.0

// (a capsule's optical room: its ends 22 round, so a 20 icon 12 in from its start is concentric with it; the icons' own
// boxes leave ~2 of air round them, the 16 chevron ~5.5 before it and ~4.5 after it, so the words' room and the ends'
// are trimmed by that air rather than doubled by it)

///|
/// The files' two in one glass card, 文件 (`files`) over Station 文件 (`station`; its station's name `st_name` at its
/// end, cut short where it has not the room, then ›), a faint line between them: attach_card_w wide whatever the name
/// (wider only as the words grow), each row a capsule high and pressed alone, its press's ground cut by the card's
/// corners.
fn attach_menu_card_node(parent : @view.View, files : () -> Unit, st_name : () -> String, station : () -> Unit) -> Unit {
  parent.box(fn(card) {
    @sf.style_node(card, fn() { attach_card })
    card.radius(Is(attach_card_r)).width(By(fn() { Some(@sf.node_sp(card, attach_card_w)) })) |> ignore
    @sf.glass_capsule_node(card, radius=Some(attach_card_r)) |> ignore
    attach_card_row(card, "android-chat.attach.files", "file", files)
    card.box(fn(r) { @sf.style_node(r, fn() { attach_card_rule }) }) |> ignore
    attach_card_row(card, "web-pages.chat.files", "server", station, further=Some(st_name))
  })
  |> ignore
}

///|
/// A row of the files' card in `card`, called `words`, pressed alone (`press`): its icon concentric with the card's
/// corner, its name 8 after it; where it opens more (`further`), what that says at its end (cut short with an ellipsis
/// where the row has not the room, never widening the card; unseen where it has not even a few letters') and › after
/// it. Its press ripples square: the card, clipped, rounds it where its corners are, and the line between the rows
/// meets it straight.
fn attach_card_row(
  card : @view.View,
  words : String,
  icon : String,
  press : () -> Unit,
  further? : (() -> String)? = None,
) -> Unit {
  let label = fn() { @sf.t(words) }
  card.box(fn(k) {
    @sf.style_node(k, fn() { attach_card_row_look })
    attach_pill_icon_node(k, icon)
    attach_spaced_words(k, label, attach_menu_words_in, 0.0).shrink(Is(0.0)) |> ignore
    if further is Some(said) {
      k.box(fn(r) {
        @sf.style_node(r, fn() { attach_beside_room }, in_row=true)
        r.min_width(Is(Some(0.0))) |> ignore
        // (in the room the row leaves it, at its end; unseen where that is less than attach_card_name_least, never
        // cut down to an ellipsis alone)
        r.box(fn(n) {
          n.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
          n.by_room(fn(held, room) {
            held.row(Is(true)).min_width(Is(Some(0.0))) |> ignore
            held.box(fn(gap) { gap.grow(Is(1.0)) |> ignore }) |> ignore
            @sf.words_node(held, said, fn() { attach_pill_beside })
            .allow_ellipsis(Is(true))
            .min_width(Is(Some(0.0)))
            .shrink(Is(1.0))
            .alpha(By(fn() { if room.width() >= @sf.node_sp(held, attach_card_name_least) { 1.0 } else { 0.0 } }))
            |> ignore
          })
          |> ignore
        })
        |> ignore
        attach_chevron_node(r)
      })
      |> ignore
    }
    @sf.rippled_node(k, press, 0.0, label)
  })
  |> ignore
}

///|
/// The files' card's width at the words' own size (grown with them).
let attach_card_w : Double = 236.0

///|
/// The least room the station's name is shown in, cut short: a few letters'.
let attach_card_name_least : Double = 44.0

///|
/// The files' card's corner: concentric with its rows' icons (12 in, 20 across: 22).
let attach_card_r : Double = 22.0

///|
/// The files' card: no wider than its band, what is in it cut at its corners.
// kept across runs: a value (no field of it changes)
let attach_card : @ui.Style = @ui.css("max_w=Full clip=true")

///|
/// A row of the files' card: across it, a capsule high, its icon 12 in, its › attach_chevron_end in.
// kept across runs: a value (no field of it changes)
let attach_card_row_look : @ui.Style = @ui.style(
  row=true,
  w=Full,
  h=Fixed(attach_capsule_h),
  pl=S3,
  pr=@sf.room_of(attach_chevron_end),
  align=ACenter,
)

///|
/// The line between the card's rows: a faint hairline, in from its sides as far as the rows' icons.
// kept across runs: a value (no field of it changes)
let attach_card_rule : @ui.Style = @sf.rule_line.then(@ui.css("mx=S3"))

///|
/// How far after its icon a card row's name stands.
let attach_menu_words_in : Double = 8.0

///|
/// What is said beside a card row's name: the room its name and › leave, at its end, 8 after the name at least.
// kept across runs: a value (no field of it changes)
let attach_beside_room : @ui.Style = @ui.style(row=true, w=@sf.grow, pl=S2, align=ACenter, justify=JEnd)

///|
/// What asks for the gallery's leave (显示最近照片; 选择更多照片 with only some of it given), as wide as it says: its icon
/// concentric with its start, its words 6 after it, › close after them.
fn attach_ask_pill_node(parent : @view.View, press : () -> Unit) -> Unit {
  let words = fn() {
    match recent.access.get() {
      Chosen => @sf.t("android-chat.attach.recent.more")
      _ => @sf.t("android-chat.attach.recent.allow")
    }
  }
  attach_pill_box(parent, words, press, attach_ask_pill, fn(k) {
    attach_pill_icon_node(k, "photo")
    attach_spaced_words(k, words, 6.0, 2.0) |> ignore
    attach_chevron_node(k)
  })
}

///|
// kept across runs: a value (no field of it changes)
let attach_ask_pill : @ui.Style = @ui.style(pl=S3, pr=@sf.room_of(attach_chevron_end))

///|
/// × in its room: round glass, a capsule's height across; its mark turned from ＋'s (-45°) to ×'s as it comes in.
fn attach_close_key_node(parent : @view.View, close : () -> Unit) -> Unit {
  @sf.action_box_node(parent, fn() { @sf.t("common.close") }, fn(_) { close() }, fn(x) {
    @sf.style_node(x, fn() { attach_close_key })
    x.radius(Is(attach_capsule_r)) |> ignore
    @sf.glass_capsule_node(x, min_height=Some(attach_capsule_h), radius=Some(attach_capsule_r), interactive=true)
    |> ignore
    x.box(fn(i) {
      let way = attach_wave_lent_of(parent)
      i.turn(By(fn() { attach_key_turn * (1.0 - way()) })) |> ignore
      attach_pill_icon_node(i, "close")
    })
    |> ignore
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let attach_close_key : @ui.Style = @ui.css("w=S11 h=S11 align=ACenter justify=JCenter")

///|
/// How far × is turned off its own as it comes out of ＋ (＋ is × turned by an eighth of a turn).
let attach_key_turn : Double = -0.7853981633974483

///|
/// The foot's photos' two in `m`: 拍照 (`camera`) | 照片和视频 (`photos`) in one capsule; 添加 n 个 in its place, as
/// high, while photos are chosen in the strip, 添加 n 个's ground faded in as the two fade out, its words once theirs are
/// gone (never two words seen in one place: words_over.mbt). What is not shown is neither pressed nor read out (only
/// the one shown is there to be used), from the moment it changes.
fn attach_photos_node(m : @view.View, key : String, close : () -> Unit, camera : () -> Unit, photos : () -> Unit) -> Unit {
  let chosen = fn() { recent.chosen.length() > 0 }
  let sel = @motion.NodeWay::new(if @signals.untracked(chosen) { 1.0 } else { 0.0 })
  m.reacts(at_start=false, chosen, fn(on) { sel.go(m, if on { 1.0 } else { 0.0 }, attach_swap_spec) }) |> ignore
  // the two
  m.box(fn(a) {
    @sf.style_node(a, fn() { attach_two_room })
    a
    .alpha(By(fn() { attach_swap_words(1.0 - sel.shown(a)) }))
    .scale(By(fn() { 1.0 - (1.0 - attach_swap_from) * sel.shown(a) }), about=At(0.0, 0.5))
    .presses(By(fn() { !chosen() }))
    .in_use(By(fn() { !chosen() }))
    .hides(By(chosen))
    |> ignore
    attach_paired_pill_node(a, camera, photos)
  })
  |> ignore
  // 添加 n 个: what was chosen, put in the message in the order chosen; its number held as it fades out (none chosen)
  m.box(fn(b) {
    b.over(Is(true)) |> ignore
    b
    .alpha(By(fn() { sel.shown(b) }))
    .scale(By(fn() { attach_swap_from + (1.0 - attach_swap_from) * sel.shown(b) }), about=At(0.5, 0.5))
    .presses(By(chosen))
    .in_use(By(chosen))
    .hides(By(fn() { !chosen() }))
    |> ignore
    let last_n = Ref(1)
    let words = fn() {
      let n = recent.chosen.length()
      if n > 0 {
        last_n.val = n
      }
      @sf.t("web-mobile.files.addCount", args=[("n", last_n.val.to_string())])
    }
    @sf.action_box_node(b, words, fn(_) {
      close()
      let picked = recent.chosen.copy()
      recent.chosen.clear()
      @ui.pick_photos(picked, on_got=fn(files) { picked_into(key, files) }) |> ignore
    }, fn(k) {
      @sf.style_node(k, fn() { attach_add })
      k.radius(Is(attach_capsule_r)) |> ignore
      @sf.words_node(k, words, fn() { recent_add_words })
      // (as seen as attach_swap_words has them, under its ground's own fade)
      .alpha(By(fn() {
        let g = sel.shown(k)
        if g <= 0.0 {
          0.0
        } else {
          attach_swap_words(g) / g
        }
      }))
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let attach_two_room : @ui.Style = @ui.css("row w=Full h=S11 align=ACenter")

///|
/// 添加 n 个 in the foot: across the room × leaves, a capsule high, on the primary.
// kept across runs: a value (no field of it changes)
let attach_add : @ui.Style = @ui.style(w=Full, h=Fixed(attach_capsule_h), bg=Primary, align=ACenter, justify=JCenter)

///|
/// 拍照 (`camera`) | 照片和视频 (`photos`) in one glass capsule as wide as they are, a short faint line between them, each
/// half pressed alone: 12 round each icon at its end, the words 6 after it and 1 short of the end's room (the icon's own
/// air on its start). Where the row has not the room, 拍照's words go first (its icon alone, as far in from each side),
/// 照片和视频's whole.
fn attach_paired_pill_node(parent : @view.View, camera : () -> Unit, photos : () -> Unit) -> Unit {
  parent.box(fn(b) {
    @sf.style_node(b, fn() { attach_pill_row }, in_row=true)
    b.radius(Is(attach_capsule_r)).shrink(Is(1.0)) |> ignore
    @sf.glass_capsule_node(b, min_height=Some(attach_capsule_h), radius=Some(attach_capsule_r)) |> ignore
    for i, half in [("android-chat.attach.camera", "camera", camera), ("android-chat.attach.photos", "photo", photos)] {
      let (words, icon, press) = half
      let label = fn() { @sf.t(words) }
      if i > 0 {
        b.box(fn(r) { @sf.style_node(r, fn() { attach_pair_rule }) }) |> ignore
      }
      @sf.action_box_node(b, label, fn(_) { press() }, fn(k) {
        @sf.style_node(k, fn() { attach_pair_half }, in_row=true)
        k.radius(Is(attach_capsule_r)) |> ignore
        if i == 0 {
          k.fits(Is(true)).shrink(Is(1.0)) |> ignore
        } else {
          k.shrink(Is(0.0)) |> ignore
        }
        attach_pill_icon_node(k, icon)
        let w = attach_spaced_words(k, label, 6.0, 1.0)
        if i == 0 {
          w.drops(Is(1)) |> ignore
        }
      })
      |> ignore
    }
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let attach_pair_half : @ui.Style = @ui.css("row h=Full pl=S3 pr=S3 align=ACenter justify=JCenter")

///|
/// The line between the photos' two: a segment's hairline (rule_down), 18 high.
// kept across runs: a value (no field of it changes)
let attach_pair_rule : @ui.Style = @sf.rule_down.then(@ui.style(h=Fixed(attach_pair_rule_h)))

///|
let attach_pair_rule_h : Double = 18.0

// ── how ＋'s parts come out of it and go back into it ──────────────────────────────────────────────────────────────

///|
/// A part's way in: from how far off and how big, and about where.
priv struct AttachWave {
  dx : Double
  dy : Double
  from : Double
  about : @view.Pivot
}

///|
/// × and the photos' two, by ＋ itself: at once.
let attach_wave_foot : Double = 0.0

///|
/// The strip (or what asks for it), next out from ＋.
let attach_wave_strip : Double = 30.0

///|
/// The files' card, out last.
let attach_wave_files : Double = 50.0

///|
/// × grows where it is, turned (attach_close_key_node).
// kept across runs: a value (no field of it changes)
let attach_wave_close : AttachWave = { dx: 0.0, dy: 0.0, from: 0.92, about: At(0.5, 0.5) }

///|
/// The photos' two grow out of × from 14 to its start.
// kept across runs: a value (no field of it changes)
let attach_wave_photos : AttachWave = { dx: -14.0, dy: 0.0, from: 0.9, about: At(0.0, 0.5) }

///|
/// The strip rises from 24 under.
// kept across runs: a value (no field of it changes)
let attach_wave_strip_up : AttachWave = { dx: 0.0, dy: 24.0, from: 0.94, about: At(0.0, 1.0) }

///|
/// The files' card rises from 18 under.
// kept across runs: a value (no field of it changes)
let attach_wave_files_up : AttachWave = { dx: 0.0, dy: 18.0, from: 0.93, about: At(0.0, 1.0) }

///|
/// What opens: a critically damped spring, no bounce, ~300 ms to rest, `delay` after the sheet rises.
fn attach_open_spec(delay : Double) -> @motion.Spec {
  @motion.snappy_damped.delayed(delay)
}

///|
/// What closes: every part at once, back towards ＋, as long as the sheet takes to go, on the leaving ease.
// kept across runs: a value (no field of it changes)
let attach_close_spec : @motion.Spec = @motion.tween(@sf.floating_sheet_leave_ms, ease=Leave)

///|
/// 添加 n 个 and the photos' two faded into one another, from 97% as big.
// kept across runs: a value (no field of it changes)
let attach_swap_spec : @motion.Spec = @motion.tween(180.0, ease=Out)

///|
let attach_swap_from : Double = 0.97

///|
/// How seen the words of the one fading are, `k` of the way in: none for the first half, whole at its end (one's words
/// gone before the other's are seen).
fn attach_swap_words(k : Double) -> Double {
  @sf.dmax(0.0, 2.0 * k - 1.0)
}

///|
/// How much faster than it moves a part fades in.
let attach_fade_faster : Double = 1.8

///|
/// How far in each part's way is, lent to what it holds (×'s mark turns by it).
// kept across runs: what each part lends, let go with it
let attach_wave_lent : @view.Lent[() -> Double] = @view.Lent::new()

///|
/// How far in the way of the part `v` is in, 1 outside any.
fn attach_wave_lent_of(v : @view.View) -> () -> Double {
  match v.lent(attach_wave_lent) {
    Some(f) => f
    None => fn() { 1.0 }
  }
}

///|
/// A part of ＋'s in `v`, `delay` after the sheet stands risen (`risen`), coming in from `wave`'s place and size, faded
/// in attach_fade_faster as fast as it moves; back the way it came as it closes, all at once. What `body` makes in it.
fn attach_wave(
  v : @view.View,
  risen : () -> Bool,
  delay : Double,
  wave : AttachWave,
  body : (@view.View) -> Unit,
  look? : @ui.Style = attach_wave_box,
) -> Unit {
  v.box(fn(m) {
    @sf.style_node(m, fn() { look })
    let way = @motion.NodeWay::new(0.0)
    @sf.floating_sheet_moves(m, way)
    m.reacts(risen, fn(on) {
      if on {
        way.go(m, 1.0, attach_open_spec(delay))
      } else {
        way.go(m, 0.0, attach_close_spec)
      }
    })
    |> ignore
    let p = fn() { way.shown(m) }
    m.lends(attach_wave_lent, p) |> ignore
    m
    .alpha(By(fn() { @sf.dmin(1.0, @sf.dmax(0.0, p() * attach_fade_faster)) }))
    .scale(By(fn() { wave.from + (1.0 - wave.from) * p() }), about=wave.about)
    .offset(By(fn() {
      let q = 1.0 - p()
      (wave.dx * q, wave.dy * q)
    }))
    |> ignore
    body(m)
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let attach_wave_box : @ui.Style = @ui.css("w=Full")

///|
/// A part's way in that holds a capsule as wide as it says (at least), at its start.
// kept across runs: a value (no field of it changes)
let attach_wave_start : @ui.Style = @ui.css("w=Full align=AStart")
