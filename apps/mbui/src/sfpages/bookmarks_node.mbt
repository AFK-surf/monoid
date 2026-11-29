// Collaborative bookmarks UI inside chats (`sfpages/bookmarks_node.mbt`):
// - Persistent right-edge avatar bookmark flags beside the Outline rail (Scheme 1)
// - Top WeChat-style 「↑ 有人在上方书签 @了你 (1/2)」 floating jump pill
// - In-stream message bookmark beacon strip (terracotta left accent + 「打开微聊」 + 「标已看完」)
// - Floating 「新建协作书签」 creation popover
// - Floating human-only Mini-IM popover (isolated from AI, with 「钉到右侧栏」 & 「结论带回主对话」)
// - Reusable Docked Side Panel 「书签」 tab body (`bookmarks_panel_body_node`)
// Strictly gated behind `@sfbase.bookmarks_feature` (default OFF).

///|
/// Brand terracotta accent for human colleague bookmarks (WCAG AA >= 4.9:1 with white ink; distinct from AI blue).
pub fn bm_terracotta() -> Int64 {
  if @sf.theme().dark {
    0xBC5230FFL
  } else {
    0xB54D2BFFL
  }
}

///|
/// Soft warm terracotta card ground for bookmark beacons and pinned mentions.
pub fn bm_tint_ground() -> Int64 {
  @ui.blend(@sf.theme().p.card, bm_terracotta(), if @sf.theme().dark { 0.16 } else { 0.08 })
}

///|
/// Terracotta hairline border for bookmark cards and flags.
pub fn bm_tint_edge() -> Int64 {
  @ui.blend(@sf.theme().p.line, bm_terracotta(), if @sf.theme().dark { 0.50 } else { 0.42 })
}

///|
/// Solid green resolved badge ground (WCAG AA >= 5.3:1 with white ink).
pub fn bm_resolved_ground() -> Int64 {
  if @sf.theme().dark {
    0x217A4BFFL
  } else {
    0x1F7A4AFFL
  }
}

///|
/// Crisp white ink over solid terracotta pills and avatars.
let bm_on_terracotta : Int64 = 0xFFFFFFFFL

///|
// kept across runs: immutable text style
let bm_avatar_words : @ui.TextStyle = @ui.text_style(size=Caption, weight=Semibold, color=OnAccent, wrap=false)

///|
// kept across runs: immutable text style
let bm_tag_on_accent_words : @ui.TextStyle = @ui.text_style(size=Caption, weight=Semibold, color=OnAccent, wrap=false)

///|
// kept across runs: immutable text style
let bm_tag_accent_words : @ui.TextStyle = @ui.text_style(size=Caption, weight=Semibold, color=AccentText, wrap=false)

///|
// kept across runs: immutable text style
let bm_tag_muted_words : @ui.TextStyle = @ui.text_style(size=Caption, weight=Medium, color=Muted, wrap=false)

///|
// kept across runs: immutable text style
let bm_btn_primary_words : @ui.TextStyle = @ui.text_style(size=Meta, weight=Medium, color=OnAccent, wrap=false)

///|
// kept across runs: immutable text style
let bm_btn_plain_words : @ui.TextStyle = @ui.text_style(size=Meta, weight=Medium, color=Fg, wrap=false)

///|
// kept across runs: immutable text style
let bm_title_words : @ui.TextStyle = @ui.text_style(size=Ui, weight=Semibold, color=Fg, wrap=false, w=Cut)

///|
// kept across runs: immutable text style
let bm_row_title_words : @ui.TextStyle = @ui.text_style(size=Meta, weight=Semibold, color=Fg, wrap=false, w=Cut)

///|
// kept across runs: immutable text style
let bm_body_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Fg)

///|
// kept across runs: immutable text style
let bm_muted_line_words : @ui.TextStyle = @ui.text_style(size=Caption, color=Muted, wrap=false, w=Cut)

///|
// kept across runs: immutable text style
let bm_quote_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, max_lines=2)

///|
// kept across runs: immutable text style
let bm_empty_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, wrap=false)

///|
/// Crisp vector bookmark ribbon glyph (`glyph:bookmark` via `@sf.station_mark_node`).
pub fn bm_icon_node(parent : @view.View, size : Double, tint? : () -> Int64 = bm_terracotta) -> Unit {
  @sf.station_mark_node(parent, fn() { "" }, fn() { "glyph:bookmark" }, size, tint, fn() { 0 })
}

///|
/// Compact circular avatar monogram (`启`, `勋`, `健`).
pub fn bm_avatar_node(parent : @view.View, name : () -> String, size : Double, accent? : () -> Bool = fn() { true }) -> Unit {
  parent.box(fn(av) {
    av
    .width(Is(Some(size)))
    .height(Is(Some(size)))
    .shrink(Is(0.0))
    .radius(Is(1.0e6))
    .ground(By(fn() { if accent() { bm_terracotta() } else { 0x4A5568FFL } }))
    .lines_up(Is(Some(Middle)))
    .lies_along(Is(Middle))
    |> ignore
    @sf.words_node(av, fn() { @sfbase.bookmark_avatar_initial(name()) }, fn() { bm_avatar_words }) |> ignore
  })
  |> ignore
}

///|
/// Compact static pill tag (read-only status or `@你` indicator).
pub fn bm_tag_pill_node(
  parent : @view.View,
  label : () -> String,
  bg : () -> Int64,
  style : () -> @ui.TextStyle,
) -> Unit {
  parent.box(fn(pill) {
    pill
    .row(Is(true))
    .shrink(Is(0.0))
    .radius(Is(1.0e6))
    .ground(By(bg))
    .padding(Is((8.0, 2.0, 8.0, 2.0)))
    .lines_up(Is(Some(Middle)))
    |> ignore
    @sf.words_node(pill, label, style) |> ignore
  })
  |> ignore
}

///|
/// Solid terracotta pill with white text (`@你`, `去看看`, `2 条待看`).
pub fn bm_solid_pill_node(parent : @view.View, label : () -> String) -> Unit {
  bm_tag_pill_node(parent, label, bm_terracotta, fn() { bm_tag_on_accent_words })
}

///|
/// Soft tinted terracotta pill with accent text (`仅空间成员可见 · 不触发 AI`, `@徐梓勋`).
pub fn bm_soft_pill_node(parent : @view.View, label : () -> String) -> Unit {
  bm_tag_pill_node(parent, label, bm_tint_ground, fn() { bm_tag_accent_words })
}

///|
/// Compact full-capsule inline action button (`打开微聊`, `标已看完`, `发送`, `结论带回主对话`, etc.).
pub fn bm_capsule_action_node(
  parent : @view.View,
  label : () -> String,
  press : () -> Unit,
  primary? : () -> Bool = fn() { false },
  icon? : String = "",
) -> Unit {
  @sf.action_box_node(parent, label, fn(_) { press() }, fn(b) {
    b
    .row(Is(true))
    .shrink(Is(0.0))
    .height(Is(Some(28.0)))
    .padding(Is((10.0, 0.0, 10.0, 0.0)))
    .gap(Is(4.0))
    .radius(Is(1.0e6))
    .lines_up(Is(Some(Middle)))
    .ground(By(fn() {
      let hi = primary()
      if hi {
        if b.pointed_in() { @ui.blend(bm_terracotta(), 0x000000FFL, 0.10) } else { bm_terracotta() }
      } else if b.pointed_in() {
        @sf.theme().p.hover
      } else {
        @sf.theme().p.card
      }
    }))
    .edge(By(fn() { if primary() { (0.0, 0L) } else { (@sf.control_edge_w, bm_tint_edge()) } }))
    |> ignore
    if icon != "" {
      @sf.icon_node(b, icon, 12.0, By(fn() { if primary() { bm_on_terracotta } else { bm_terracotta() } })) |> ignore
    }
    @sf.words_node(
      b,
      label,
      fn() { if primary() { bm_btn_primary_words } else { bm_btn_plain_words } },
    )
    |> ignore
  })
  |> ignore
}

///|
/// Filter bookmarks anchored to message sequence `seq`.
fn bookmarks_at_seq(src : Source, r : ChatRef, thread : Double, seq : Double) -> Array[@sfbase.ChatBookmark] {
  guard @sfbase.bookmarks_feature.get() && thread > 0.0 && seq > 0.0 else { return [] }
  @sfbase.chat_bookmarks_of(src, r, thread).filter(fn(b) { b.anchor_seq == seq })
}

///|
/// Unread `@me` bookmarks in chat `r`.
fn unread_bookmarks_in(src : Source, r : ChatRef, thread : Double) -> Array[@sfbase.ChatBookmark] {
  guard @sfbase.bookmarks_feature.get() && thread > 0.0 else { return [] }
  @sfbase.chat_bookmarks_of(src, r, thread).filter(fn(b) { b.unread && !b.resolved })
}

///|
/// In-stream message beacon strip rendered right above a bookmarked message in `chat_body_row`.
/// Zero work and zero nodes when `bookmarks_feature` is OFF or when the message has no bookmarks.
fn message_bookmark_beacon_node(
  parent : @view.View,
  src : Source,
  to : ChatRef?,
  here : MessageNodeHere,
  side : () -> Double,
  seq : () -> Double,
) -> Unit {
  guard to is Some(r) else { return }
  let matched = @signals.computed(
    fn(_) {
      guard @sfbase.bookmarks_feature.get() else { return [] }
      match (here.view)().thread {
        Some(th) => bookmarks_at_seq(src, r, th, seq())
        None => []
      }
    },
    same=fn(a, b) { a == b },
  )
  parent.owns(fn() { matched.dispose() }) |> ignore
  parent.show(fn() { !matched.get().is_empty() }, at_once=true, fn(wrap) {
    wrap
    .fills_across(Is(true))
    .padding(By(fn() { (side(), 6.0, if @sf.native_side() { native_row_inset() } else { side() }, 4.0) }))
    |> ignore
    wrap.box(fn(card) {
      card
      .row(Is(true))
      .fills_across(Is(true))
      .height(Is(Some(44.0)))
      .radius(Is(1.0e6))
      .clips(Is(true))
      .ground(By(bm_tint_ground))
      .edge(By(fn() { (1.25, bm_terracotta()) }))
      .padding(Is((8.0, 8.0, 8.0, 8.0)))
      .gap(Is(8.0))
      .lines_up(Is(Some(Middle)))
      |> ignore
      let first = fn() { matched.get().get(0) }
      bm_avatar_node(
        card,
        fn() {
          match first() {
            Some(b) => if b.created_by_name != "" { b.created_by_name } else { b.created_by }
            None => ""
          }
        },
        28.0,
      )
      bm_icon_node(card, 14.0)
      card.box(fn(copy) {
        copy.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))).gap(Is(2.0)) |> ignore
        @sf.words_node(
          copy,
          fn() {
            match first() {
              Some(b) => {
                let who = if b.created_by_name != "" { b.created_by_name } else { b.created_by }
                let head = if b.unread {
                  @sf.t("web-main.bookmarks.beaconTagged", args=[("name", who)])
                } else {
                  @sf.t("web-main.bookmarks.beaconOther", args=[("name", who)])
                }
                if b.title != "" { head + " · " + b.title } else { head }
              }
              None => ""
            }
          },
          fn() { bm_row_title_words },
        )
        |> ignore
      })
      |> ignore
      bm_capsule_action_node(
        card,
        fn() {
          match first() {
            Some(b) => {
              let n = b.comments.length()
              if n > 0 { @sf.t("web-main.bookmarks.openMiniIm") + " (" + n.to_string() + ")" } else { @sf.t("web-main.bookmarks.openMiniIm") }
            }
            None => @sf.t("web-main.bookmarks.openMiniIm")
          }
        },
        fn() {
          match @signals.untracked(fn() { (first(), (here.view)().thread) }) {
            (Some(b), Some(th)) => @sfbase.open_bookmark_pop(r, th, b.id)
            _ => ()
          }
        },
        primary=fn() {
          match first() {
            Some(b) => b.unread && !b.resolved
            None => false
          }
        },
      )
      card.show(
        at_once=true,
        fn() {
          match first() {
            Some(b) => b.unread && !b.resolved
            None => false
          }
        },
        fn(mbtn) {
          bm_capsule_action_node(
            mbtn,
            fn() { @sf.t("web-main.bookmarks.markRead") },
            fn() {
              match @signals.untracked(fn() { (first(), (here.view)().thread) }) {
                (Some(b), Some(th)) => @sfbase.bookmark_mark_read(src, r, th, b.id)
                _ => ()
              }
            },
            icon="check",
          )
        },
      )
    })
    |> ignore
  })
}

///|
/// Top WeChat-style floating jump pill: 「↑ 吕启 在上方书签 @了你 (1/2) [去看看]」.
/// Rendered over the top of the chat list (clear of topbar) whenever unread `@me` bookmarks exist in this chat.
fn chat_bookmark_top_pill_node(
  parent : @view.View,
  src : Source,
  r : ChatRef,
  view : () -> ChatView,
  cover : () -> Double,
) -> Unit {
  let unreads = @signals.computed(
    fn(_) {
      guard @sfbase.bookmarks_feature.get() else { return [] }
      match view().thread {
        Some(th) => unread_bookmarks_in(src, r, th)
        None => []
      }
    },
    same=fn(a, b) { a == b },
  )
  parent.owns(fn() { unreads.dispose() }) |> ignore
  parent.show(fn() { !unreads.get().is_empty() }, at_once=true, fn(layer) {
    layer
    .over(Is(true))
    .lines_up(Is(Some(Middle)))
    .padding(By(fn() { (12.0, cover() + 10.0, 12.0, 0.0) }))
    |> ignore
    let go_next = fn() {
      let list = @signals.untracked(fn() { unreads.get() })
      guard !list.is_empty() else { return }
      let idx = @sfbase.bookmark_jump_cursor.untracked() % list.length()
      let target = list[idx]
      @sfbase.bookmark_jump_cursor.set((idx + 1) % list.length())
      match @signals.untracked(fn() { view().thread }) {
        Some(th) => @sfbase.bookmark_jump_to(src, r, th, target.anchor_seq, target.id)
        None => ()
      }
    }
    @sf.action_box_node(
      layer,
      fn() { @sf.t("web-main.bookmarks.jumpAction") },
      fn(_) { go_next() },
      fn(pill) {
        pill
        .row(Is(true))
        .radius(Is(1.0e6))
        .padding(Is((6.0, 6.0, 6.0, 6.0)))
        .gap(Is(8.0))
        .lines_up(Is(Some(Middle)))
        .edge(By(fn() { (@sf.control_edge_w, bm_tint_edge()) }))
        |> ignore
        @sf.glass_capsule_node(pill, radius=Some(1.0e6), panel=true) |> ignore
        bm_avatar_node(
          pill,
          fn() {
            let list = unreads.get()
            if list.is_empty() {
              ""
            } else {
              let bm = list[@sfbase.bookmark_jump_cursor.get() % list.length()]
              if bm.created_by_name != "" { bm.created_by_name } else { bm.created_by }
            }
          },
          20.0,
        )
        @sf.icon_node(pill, "arrow-up", 13.0, By(bm_terracotta)) |> ignore
        @sf.words_node(
          pill,
          fn() {
            let list = unreads.get()
            let total = list.length()
            if total == 0 {
              return ""
            }
            let idx = @sfbase.bookmark_jump_cursor.get() % total
            let bm = list[idx]
            let name = if bm.created_by_name != "" { bm.created_by_name } else { bm.created_by }
            @sf.t(
              "web-main.bookmarks.jumpAbove",
              args=[("name", name), ("idx", (idx + 1).to_string()), ("total", total.to_string())],
            )
          },
          fn() { bm_row_title_words },
        )
        |> ignore
        bm_solid_pill_node(pill, fn() { @sf.t("web-main.bookmarks.jumpAction") })
      },
    )
    |> ignore
  })
}

///|
/// Scheme 1: Persistent right-edge avatar bookmark flags protruding leftward from the Outline rail.
/// Unread `@me` bookmarks stay visibly flagged with sender avatar + `@你` + short topic (NO hover needed);
/// read/resolved bookmarks shrink cleanly into unobtrusive compact markers.
fn chat_bookmark_rail_flags_node(
  foot : @view.View,
  src : Source,
  r : ChatRef,
  view : () -> ChatView,
  width : () -> Double,
  bar : () -> Double,
  anchor : @view.View,
) -> Unit {
  let bms = @signals.computed(
    fn(_) {
      guard @sfbase.bookmarks_feature.get() && rail_fits(width()) else { return [] }
      match view().thread {
        Some(th) => @sfbase.chat_bookmarks_of(src, r, th)
        None => []
      }
    },
    same=fn(a, b) { a == b },
  )
  foot.owns(fn() { bms.dispose() }) |> ignore
  foot.box(fn(stand) {
    stand.height(Is(Some(0.0))) |> ignore
    stand.show(fn() { !bms.get().is_empty() }, at_once=true, fn(rail) {
      rail
      .beside(
        anchor.id(),
        side=Right,
        along=Middle,
        offset=-(rail_press_w + @ui.scroll_bar_room + 10.0),
        padding=8.0,
        flip=false,
        piece=fn(w, h) {
          let t = bar() + 48.0
          Some((0.0, t, w, dmax(120.0, h - t - 120.0)))
        },
      )
      .offset(By(fn() {
        let c = @sfbase.column_laid(r.station + "\u{1}" + r.session, rail)
        (c.by - c.across, 0.0)
      }))
      .gap(Is(8.0))
      .lines_up(Is(Some(End)))
      |> ignore
      rail.each(fn() { bms.get() }, fn(b) { b.id }, fn(slot, bm_sig) {
        let bm = fn() { bm_sig.get() }
        let open_flag = fn() {
          let cur = @signals.untracked(bm)
          match @signals.untracked(fn() { view().thread }) {
            Some(th) => @sfbase.bookmark_jump_to(src, r, th, cur.anchor_seq, cur.id)
            None => ()
          }
        }
        slot.pick(fn() { bm().unread && !bm().resolved }, fn(holder, loud) {
          if loud {
            // Unread @me: persistent protruding avatar bookmark flag (no hover needed!)
            @sf.action_box_node(
              holder,
              fn() {
                let b = bm()
                if b.title != "" { b.title } else { @sf.t("web-main.bookmarks.title") }
              },
              fn(_) { open_flag() },
              fn(flag) {
                flag
                .row(Is(true))
                .radius(Is(1.0e6))
                .padding(Is((4.0, 4.0, 4.0, 4.0)))
                .gap(Is(6.0))
                .lines_up(Is(Some(Middle)))
                .max_width(Is(Some(244.0)))
                .edge(By(fn() { (1.25, bm_terracotta()) }))
                |> ignore
                @sf.glass_capsule_node(flag, radius=Some(1.0e6), panel=true) |> ignore
                bm_avatar_node(
                  flag,
                  fn() {
                    let b = bm()
                    if b.created_by_name != "" { b.created_by_name } else { b.created_by }
                  },
                  22.0,
                )
                bm_solid_pill_node(flag, fn() { @sf.t("web-main.bookmarks.mentionYou") })
                flag.box(fn(tw) {
                  tw.grow(Is(1.0)).min_width(Is(Some(0.0))).max_width(Is(Some(128.0))) |> ignore
                  @sf.words_node(
                    tw,
                    fn() {
                      let b = bm()
                      if b.title != "" { b.title } else { b.quote }
                    },
                    fn() { bm_row_title_words },
                  )
                  |> ignore
                })
                |> ignore
                // Bookmark glyph inside balanced 22x22 cap on the right end
                flag.box(fn(cap) {
                  cap
                  .width(Is(Some(22.0)))
                  .height(Is(Some(22.0)))
                  .shrink(Is(0.0))
                  .lines_up(Is(Some(Middle)))
                  .lies_along(Is(Middle))
                  |> ignore
                  bm_icon_node(cap, 13.0)
                })
                |> ignore
              },
            )
            |> ignore
          } else {
            // Read / resolved: shrinks cleanly into a quiet compact marker
            @sf.action_box_node(
              holder,
              fn() {
                let b = bm()
                if b.title != "" { b.title } else { @sf.t("web-main.bookmarks.title") }
              },
              fn(_) { open_flag() },
              fn(quiet) {
                quiet
                .row(Is(true))
                .min_width(Is(Some(28.0)))
                .min_height(Is(Some(28.0)))
                .radius(Is(1.0e6))
                .padding(Is((8.0, 4.0, 8.0, 4.0)))
                .gap(Is(4.0))
                .lines_up(Is(Some(Middle)))
                .lies_along(Is(Middle))
                .ground(By(fn() { if quiet.pointed_in() { @sf.theme().p.hover } else { @sf.theme().p.card } }))
                .edge(By(fn() { (@sf.control_edge_w, @sf.theme().p.line) }))
                |> ignore
                quiet.box(fn(dot) {
                  dot
                  .width(Is(Some(6.0)))
                  .height(Is(Some(6.0)))
                  .radius(Is(1.0e6))
                  .ground(By(fn() { if bm().resolved { @sf.theme().p.green } else { @sf.theme().p.muted } }))
                  .shrink(Is(0.0))
                  |> ignore
                })
                |> ignore
                @sf.words_node(
                  quiet,
                  fn() {
                    let b = bm()
                    let n = b.comments.length()
                    if b.resolved { "✓" } else if n > 0 { n.to_string() } else { "·" }
                  },
                  fn() { bm_tag_muted_words },
                )
                |> ignore
              },
            )
            |> ignore
          }
        })
      })
    })
  })
  |> ignore
}

///|
/// Quoted anchor snippet box with warm terracotta left bar.
fn bm_quote_strip_node(parent : @view.View, quote : () -> String, on_jump? : () -> Unit) -> Unit {
  parent.show(fn() { quote() != "" }, at_once=true, fn(wrap) {
    let build_inner = fn(qbox : @view.View) {
      qbox
      .row(Is(true))
      .fills_across(Is(true))
      .radius(Is(@sf.small_corner))
      .clips(Is(true))
      .ground(By(bm_tint_ground))
      .padding(Is((8.0, 6.0, 8.0, 6.0)))
      .gap(Is(8.0))
      .lines_up(Is(Some(Start)))
      |> ignore
      qbox.box(fn(bar) { bar.width(Is(Some(3.0))).height(Is(Some(18.0))).radius(Is(1.0e6)).ground(By(bm_terracotta)).shrink(Is(0.0)) |> ignore }) |> ignore
      qbox.box(fn(txt) {
        txt.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
        @sf.words_node(txt, quote, fn() { bm_quote_words }) |> ignore
      })
      |> ignore
    }
    match on_jump {
      Some(go) => @sf.action_box_node(wrap, fn() { @sf.t("web-main.bookmarks.locate") }, fn(_) { go() }, build_inner) |> ignore
      None => wrap.box(build_inner) |> ignore
    }
  })
}

///|
/// Floating 「新建协作书签」 creation popover over the chat viewport.
fn chat_bookmark_create_overlay_node(
  parent : @view.View,
  src : Source,
  r : ChatRef,
  cover : () -> Double,
) -> Unit {
  let active = @signals.computed(
    fn(_) {
      guard @sfbase.bookmarks_feature.get() else { return None }
      match @sfbase.bookmark_create_open.get() {
        Some(d) if d.chat.station == r.station && d.chat.session == r.session => Some(d)
        _ => None
      }
    },
    same=fn(a, b) { a == b },
  )
  parent.owns(fn() { active.dispose() }) |> ignore
  parent.pick(fn() { active.get() }, fn(layer, draft_opt) {
    guard draft_opt is Some(draft) else { return }
    layer
    .over(Is(true))
    .lines_up(Is(Some(End)))
    .padding(By(fn() { (16.0, cover() + 56.0, 16.0, 16.0) }))
    |> ignore
    let title_field = @ui.Field::new()
    let note_field = @ui.Field::new()
    let selected : @signals.Signal[Array[String]] = @signals.signal(
      if draft.people.length() > 0 { [draft.people[0].email] } else { [] },
      same=fn(a, b) { a == b },
    )
    let toggle_person = fn(email : String) {
      let cur = selected.untracked()
      if cur.contains(email) {
        selected.set(cur.filter(fn(e) { e != email }))
      } else {
        let next = cur.copy()
        next.push(email)
        selected.set(next)
      }
    }
    let submit = fn() {
      @sfbase.bookmark_create_submit(src, draft, title_field.text(), note_field.text(), selected.untracked())
    }
    layer.box(fn(card) {
      card
      .width(Is(Some(360.0)))
      .radius(Is(@sf.card_corner))
      .padding(Is((12.0, 12.0, 12.0, 12.0)))
      .gap(Is(10.0))
      .edge(By(fn() { (@sf.control_edge_w, bm_tint_edge()) }))
      |> ignore
      @sf.glass_capsule_node(card, radius=Some(@sf.card_corner), panel=true) |> ignore
      // Header
      card.box(fn(head) {
        head.row(Is(true)).fills_across(Is(true)).gap(Is(8.0)).lines_up(Is(Some(Middle))) |> ignore
        bm_icon_node(head, 16.0)
        head.box(fn(tw) {
          tw.grow(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
          @sf.words_node(tw, fn() { @sf.t("web-main.bookmarks.createTitle") }, fn() { bm_title_words }) |> ignore
        })
        |> ignore
        @sf.icon_button_node(head, "close", fn() { @sf.t("common.close") }, fn() { @sfbase.bookmark_create_open.set(None) }, size=28.0, icon_size=14.0) |> ignore
      })
      |> ignore
      // Isolation subtitle pill
      card.box(fn(iso) {
        iso.row(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
        bm_soft_pill_node(iso, fn() { @sf.t("web-main.bookmarks.humanOnly") })
      })
      |> ignore
      // Quoted anchor
      bm_quote_strip_node(card, fn() { draft.quote })
      // Optional topic input
      @sf.input_node(card, title_field, placeholder=@sf.t("web-main.bookmarks.titlePlaceholder"), small=true) |> ignore
      // @ Mention picker
      card.box(fn(m_sec) {
        m_sec.fills_across(Is(true)).gap(Is(6.0)) |> ignore
        @sf.words_node(m_sec, fn() { @sf.t("web-main.bookmarks.mentionLabel") }, fn() { bm_muted_line_words }) |> ignore
        m_sec.box(fn(chips) {
          chips.row(Is(true)).wraps(Is(Some(6.0))).gap(Is(6.0)) |> ignore
          chips.each(fn() { draft.people }, fn(p) { p.email }, fn(slot, p_sig) {
            @sf.filter_toggle_chip_node(
              slot,
              fn() { "@" + p_sig.get().name },
              fn() { selected.get().contains(p_sig.get().email) },
              fn() { toggle_person(@signals.untracked(fn() { p_sig.get().email })) },
            )
            |> ignore
          })
        })
        |> ignore
      })
      |> ignore
      // Initial comment input
      @sf.input_node(
        card,
        note_field,
        placeholder=@sf.t("web-main.bookmarks.createPlaceholder"),
        small=true,
        submitted=fn(_) { submit() },
      )
      |> ignore
      // Footer actions
      card.box(fn(foot) {
        foot.row(Is(true)).fills_across(Is(true)).lies_along(Is(End)).gap(Is(8.0)).padding(Is((0.0, 2.0, 0.0, 0.0))) |> ignore
        bm_capsule_action_node(foot, fn() { @sf.t("common.cancel") }, fn() { @sfbase.bookmark_create_open.set(None) })
        bm_capsule_action_node(foot, fn() { @sf.t("web-main.bookmarks.createSubmit") }, submit, primary=fn() { true })
      })
      |> ignore
    })
    |> ignore
  })
}

///|
/// Shared human-only Mini-IM conversation body (comments list + quick reply + resolve/bring-to-chat footer).
/// Used both in the Floating Mini-IM popover and inside the Docked Side Panel 「书签」 tab!
pub fn bookmark_mini_im_inner_node(
  parent : @view.View,
  src : Source,
  r : ChatRef,
  thread : Double,
  bm : () -> @sfbase.ChatBookmark,
  people : Array[@sfbase.BookmarkPerson],
  on_after_bring? : () -> Unit = fn() {  },
  compact? : Bool = false,
) -> Unit {
  let reply_field = @ui.Field::new()
  let reply_mentions : @signals.Signal[Array[String]] = @signals.signal([], same=fn(a, b) { a == b })
  let toggle_mention = fn(email : String) {
    let cur = reply_mentions.untracked()
    if cur.contains(email) {
      reply_mentions.set(cur.filter(fn(e) { e != email }))
    } else {
      let next = cur.copy()
      next.push(email)
      reply_mentions.set(next)
    }
  }
  let send_reply = fn() {
    let txt = reply_field.text().trim(chars=" \t\n").to_owned()
    guard txt != "" else { return }
    let cur = @signals.untracked(bm)
    @sfbase.bookmark_reply_submit(src, r, thread, cur.id, txt, reply_mentions.untracked())
    reply_field.set("")
    reply_mentions.set([])
  }
  // Anchor quote preview (clicking jumps to anchored message)
  bm_quote_strip_node(
    parent,
    fn() { bm().quote },
    on_jump=fn() {
      let cur = @signals.untracked(bm)
      if cur.anchor_seq > 0.0 {
        @sfbase.go_to(r, cur.anchor_seq)
      }
    },
  )
  // Mentioned members strip
  parent.show(fn() { !bm().mentions.is_empty() }, at_once=true, fn(mrow) {
    mrow.row(Is(true)).wraps(Is(Some(6.0))).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
    mrow.each(fn() { bm().mentions }, fn(e) { e }, fn(mslot, email_sig) {
      bm_soft_pill_node(
        mslot,
        fn() { "@" + @sfbase.bookmark_mention_display(email_sig.get(), people) },
      )
    })
  })
  // Comments thread
  let scroll = @view.Scroll::new()
  parent.box(fn(box) {
    box.fills_across(Is(true)).max_height(Is(Some(if compact { 180.0 } else { 220.0 }))) |> ignore
    box.scrolls(scroll, fn(list) {
      list.fills_across(Is(true)).gap(Is(8.0)).padding(Is((0.0, 4.0, 0.0, 4.0))) |> ignore
      list.each(fn() { bm().comments }, fn(c) { c.id }, fn(cslot, c_sig) {
        cslot.box(fn(row) {
          row.row(Is(true)).fills_across(Is(true)).gap(Is(8.0)).lines_up(Is(Some(Start))) |> ignore
          let is_creator = fn() { c_sig.get().author == bm().created_by }
          bm_avatar_node(
            row,
            fn() {
              let c = c_sig.get()
              if c.author_name != "" { c.author_name } else { c.author }
            },
            22.0,
            accent=is_creator,
          )
          row.box(fn(bubble) {
            bubble
            .grow(Is(1.0))
            .basis(Is(Some(0.0)))
            .min_width(Is(Some(0.0)))
            .radius(Is(@sf.row_corner))
            .padding(Is((10.0, 8.0, 10.0, 8.0)))
            .gap(Is(4.0))
            .ground(By(fn() { if is_creator() { bm_tint_ground() } else { @sf.theme().p.neutral_bg } }))
            |> ignore
            @sf.words_node(
              bubble,
              fn() {
                let c = c_sig.get()
                if c.author_name != "" { c.author_name } else { c.author }
              },
              fn() { bm_row_title_words },
            )
            |> ignore
            @sf.words_node(bubble, fn() { c_sig.get().text }, fn() { bm_body_words }) |> ignore
          })
          |> ignore
        })
        |> ignore
      })
    })
    |> ignore
  })
  |> ignore
  // Quick @mention chips for reply
  if !people.is_empty() && !compact {
    parent.box(fn(mchips) {
      mchips.row(Is(true)).wraps(Is(Some(6.0))).gap(Is(6.0)) |> ignore
      for p in people {
        let email = p.email
        let lbl = "@" + p.name
        @sf.filter_toggle_chip_node(
          mchips,
          fn() { lbl },
          fn() { reply_mentions.get().contains(email) },
          fn() { toggle_mention(email) },
        )
        |> ignore
      }
    })
    |> ignore
  }
  // Reply input + Send
  parent.box(fn(comp) {
    comp.row(Is(true)).fills_across(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
    comp.box(fn(iw) {
      iw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
      @sf.input_node(
        iw,
        reply_field,
        placeholder=@sf.t("web-main.bookmarks.replyPlaceholder"),
        small=true,
        submitted=fn(_) { send_reply() },
      )
      |> ignore
    })
    |> ignore
    bm_capsule_action_node(comp, fn() { @sf.t("web-main.bookmarks.send") }, send_reply, primary=fn() { true })
  })
  |> ignore
  // Divider + Action Footer: Resolve + Bring conclusion back to main chat composer
  parent.box(fn(rule) { rule.fills_across(Is(true)).height(Is(Some(@sf.rule_w))).ground(By(fn() { @sf.rule_color() })) |> ignore }) |> ignore
  parent.box(fn(foot) {
    foot.row(Is(true)).fills_across(Is(true)).lies_along(Is(Between)).lines_up(Is(Some(Middle))).gap(Is(8.0)) |> ignore
    bm_capsule_action_node(
      foot,
      fn() { if bm().resolved { @sf.t("web-main.bookmarks.reopen") } else { @sf.t("web-main.bookmarks.resolve") } },
      fn() {
        let cur = @signals.untracked(bm)
        @sfbase.bookmark_set_resolved(src, r, thread, cur.id, !cur.resolved)
      },
      icon="check",
    )
    bm_capsule_action_node(
      foot,
      fn() { @sf.t("web-main.bookmarks.bringToChat") },
      fn() {
        let cur = @signals.untracked(bm)
        @sfbase.bookmark_bring_to_composer(src, r, cur)
        on_after_bring()
      },
      primary=fn() { true },
      icon="arrow-up-right",
    )
  })
  |> ignore
}

///|
/// Floating human-only Mini-IM popover over the chat viewport (right-aligned so the anchored message stays visible).
fn chat_bookmark_pop_overlay_node(
  parent : @view.View,
  src : Source,
  r : ChatRef,
  cover : () -> Double,
) -> Unit {
  let active = @signals.computed(
    fn(_) {
      guard @sfbase.bookmarks_feature.get() else { return None }
      match @sfbase.bookmark_pop_open.get() {
        Some(p) if p.chat.station == r.station && p.chat.session == r.session => Some(p)
        _ => None
      }
    },
    same=fn(a, b) { a == b },
  )
  parent.owns(fn() { active.dispose() }) |> ignore
  parent.pick(fn() { active.get() }, fn(layer, pop_opt) {
    guard pop_opt is Some(pop) else { return }
    let people = @signals.untracked(fn() { @sfbase.bookmark_people_of(src, r) })
    let found_bm = @signals.computed(
      fn(_) {
        @sfbase.chat_bookmarks_of(src, r, pop.thread).iter().find_first(fn(b) { b.id == pop.bookmark_id })
      },
      same=fn(a, b) { a == b },
    )
    layer.owns(fn() { found_bm.dispose() }) |> ignore
    layer
    .over(Is(true))
    .lines_up(Is(Some(End)))
    .padding(By(fn() { (16.0, cover() + 56.0, 16.0, 16.0) }))
    |> ignore
    layer.show(fn() { found_bm.get() is Some(_) }, at_once=true, fn(wrap) {
      let fallback = @signals.untracked(fn() { found_bm.get().unwrap() })
      let cur_bm = fn() { found_bm.get().unwrap_or(fallback) }
      wrap.box(fn(card) {
        card
        .width(Is(Some(380.0)))
        .radius(Is(@sf.card_corner))
        .padding(Is((12.0, 12.0, 12.0, 12.0)))
        .gap(Is(10.0))
        .edge(By(fn() { (@sf.control_edge_w, bm_tint_edge()) }))
        |> ignore
        @sf.glass_capsule_node(card, radius=Some(@sf.card_corner), panel=true) |> ignore
        // Header: icon + title + status + Pin to Side Panel + Close
        card.box(fn(head) {
          head.row(Is(true)).fills_across(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
          bm_icon_node(head, 16.0)
          head.box(fn(tw) {
            tw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
            @sf.words_node(
              tw,
              fn() {
                let b = cur_bm()
                if b.title != "" { b.title } else { @sf.t("web-main.bookmarks.title") }
              },
              fn() { bm_title_words },
            )
            |> ignore
          })
          |> ignore
          bm_tag_pill_node(
            head,
            fn() { if cur_bm().resolved { @sf.t("web-main.bookmarks.statusResolved") } else { @sf.t("web-main.bookmarks.statusOpen") } },
            fn() { if cur_bm().resolved { bm_resolved_ground() } else { bm_tint_ground() } },
            fn() { if cur_bm().resolved { bm_tag_on_accent_words } else { bm_tag_accent_words } },
          )
          @sf.icon_button_node(
            head,
            "pin",
            fn() { @sf.t("web-main.bookmarks.pinToPanel") },
            fn() {
              @sfbase.bookmark_pop_open.set(None)
              @sfbase.request_bookmark_side_panel(r)
            },
            size=28.0,
            icon_size=13.0,
          )
          |> ignore
          @sf.icon_button_node(
            head,
            "close",
            fn() { @sf.t("common.close") },
            fn() { @sfbase.bookmark_pop_open.set(None) },
            size=28.0,
            icon_size=13.0,
          )
          |> ignore
        })
        |> ignore
        // Human-only isolation hint
        card.box(fn(iso) {
          iso.row(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
          bm_tag_pill_node(iso, fn() { @sf.t("web-main.bookmarks.humanOnly") }, fn() { @sf.theme().p.neutral_bg }, fn() { bm_tag_muted_words })
        })
        |> ignore
        bookmark_mini_im_inner_node(
          card,
          src,
          r,
          pop.thread,
          cur_bm,
          people,
          on_after_bring=fn() { @sfbase.bookmark_pop_open.set(None) },
        )
      })
      |> ignore
    })
  })
}

///|
/// Docked right Side Panel 「书签」 tab body (`sfdesk/bookmarks_tab_node.mbt` delegates here).
/// Provides `全部 / @我 / 进行中 / 已解决` filters + expandable inline Mini-IM threads + `定位` + `↗ 结论带回主对话`.
pub fn bookmarks_panel_body_node(
  parent : @view.View,
  src : Source,
  r : ChatRef,
  thread : Double,
) -> Unit {
  let filter : @signals.Signal[String] = @signals.signal("all", same=fn(a, b) { a == b })
  let expanded : @signals.Signal[String] = @signals.signal("", same=fn(a, b) { a == b })
  let people = @signals.untracked(fn() { @sfbase.bookmark_people_of(src, r) })
  let all_bms = @signals.computed(fn(_) { @sfbase.chat_bookmarks_of(src, r, thread) }, same=fn(a, b) { a == b })
  parent.owns(fn() { all_bms.dispose() }) |> ignore
  parent.reacts(fn() { all_bms.get().get(0).map(fn(b) { b.id }) }, fn(first_id) {
    if expanded.untracked() == "" {
      match first_id {
        Some(id) => expanded.set(id)
        None => ()
      }
    }
  })
  let shown = @signals.computed(
    fn(_) {
      let f = filter.get()
      all_bms.get().filter(fn(b) {
        match f {
          "me" => b.unread || !b.mentions.is_empty()
          "open" => !b.resolved
          "resolved" => b.resolved
          _ => true
        }
      })
    },
    same=fn(a, b) { a == b },
  )
  parent.owns(fn() { shown.dispose() }) |> ignore
  parent.box(fn(root) {
    root.grow(Is(1.0)).min_height(Is(Some(0.0))).padding(Is((12.0, 10.0, 12.0, 12.0))).gap(Is(10.0)) |> ignore
    // Isolation pill + Filter chips row
    root.box(fn(top) {
      top.fills_across(Is(true)).gap(Is(8.0)) |> ignore
      top.box(fn(hdr) {
        hdr.row(Is(true)).fills_across(Is(true)).lies_along(Is(Between)).lines_up(Is(Some(Middle))) |> ignore
        bm_soft_pill_node(hdr, fn() { @sf.t("web-main.bookmarks.humanOnly") })
      })
      |> ignore
      top.box(fn(fbar) {
        fbar.row(Is(true)).wraps(Is(Some(6.0))).gap(Is(6.0)) |> ignore
        let tabs : Array[(String, String)] = [
          ("all", "web-main.bookmarks.mentionAll"),
          ("me", "web-main.bookmarks.mentionMe"),
          ("open", "web-main.bookmarks.statusOpen"),
          ("resolved", "web-main.bookmarks.statusResolved"),
        ]
        for pair in tabs {
          let k = pair.0
          let tkey = pair.1
          @sf.filter_toggle_chip_node(fbar, fn() { @sf.t(tkey) }, fn() { filter.get() == k }, fn() { filter.set(k) }) |> ignore
        }
      })
      |> ignore
    })
    |> ignore
    // Scrollable bookmarks list
    let scroll = @view.Scroll::new()
    root.box(fn(wrap) {
      wrap.grow(Is(1.0)).basis(Is(Some(0.0))).min_height(Is(Some(0.0))).fills_across(Is(true)) |> ignore
      wrap.scrolls(scroll, fn(list) {
        list.fills_across(Is(true)).gap(Is(10.0)) |> ignore
        list.show(fn() { shown.get().is_empty() }, at_once=true, fn(empty) {
          empty.fills_across(Is(true)).padding(Is((12.0, 28.0, 12.0, 28.0))).lines_up(Is(Some(Middle))) |> ignore
          @sf.words_node(empty, fn() { @sf.t("web-main.bookmarks.empty") }, fn() { bm_empty_words }) |> ignore
        })
        list.each(fn() { shown.get() }, fn(b) { b.id }, fn(slot, bm_sig) {
          let bid = @signals.untracked(fn() { bm_sig.get().id })
          let is_open = fn() { expanded.get() == bid }
          slot.box(fn(card) {
            card
            .fills_across(Is(true))
            .radius(Is(@sf.card_corner))
            .padding(Is((8.0, 8.0, 8.0, 8.0)))
            .gap(Is(8.0))
            .ground(By(fn() { @sf.theme().p.card }))
            .edge(By(fn() {
              let b = bm_sig.get()
              (@sf.control_edge_w, if b.unread && !b.resolved { bm_terracotta() } else { @sf.theme().p.line })
            }))
            |> ignore
            // Card header row (clickable to expand/collapse, concentric row_corner inside card_corner)
            @sf.action_box_node(
              card,
              fn() {
                let b = bm_sig.get()
                if b.title != "" { b.title } else { @sf.t("web-main.bookmarks.title") }
              },
              fn(_) { expanded.set(if expanded.untracked() == bid { "" } else { bid }) },
              fn(h) {
                h
                .row(Is(true))
                .fills_across(Is(true))
                .radius(Is(@sf.row_corner))
                .padding(Is((4.0, 4.0, 4.0, 4.0)))
                .gap(Is(8.0))
                .lines_up(Is(Some(Middle)))
                .ground(By(fn() { if h.pointed_in() { @sf.theme().p.hover } else { 0L } }))
                |> ignore
                bm_avatar_node(
                  h,
                  fn() {
                    let b = bm_sig.get()
                    if b.created_by_name != "" { b.created_by_name } else { b.created_by }
                  },
                  28.0,
                )
                h.box(fn(tw) {
                  tw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))).gap(Is(2.0)) |> ignore
                  @sf.words_node(
                    tw,
                    fn() {
                      let b = bm_sig.get()
                      if b.title != "" { b.title } else { b.quote }
                    },
                    fn() { bm_row_title_words },
                  )
                  |> ignore
                  tw.box(fn(meta) {
                    meta.row(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
                    @sf.words_node(
                      meta,
                      fn() {
                        let b = bm_sig.get()
                        let who = if b.created_by_name != "" { b.created_by_name } else { b.created_by }
                        who + " · " + b.comments.length().to_string() + " 条讨论"
                      },
                      fn() { bm_muted_line_words },
                    )
                    |> ignore
                    meta.show(at_once=true, fn() { bm_sig.get().unread && !bm_sig.get().resolved }, fn(u) {
                      bm_solid_pill_node(u, fn() { @sf.t("web-main.bookmarks.mentionYou") })
                    })
                    meta.show(at_once=true, fn() { bm_sig.get().resolved }, fn(res) {
                      bm_tag_pill_node(res, fn() { @sf.t("web-main.bookmarks.statusResolved") }, bm_resolved_ground, fn() { bm_tag_on_accent_words })
                    })
                  })
                  |> ignore
                })
                |> ignore
              },
            )
            |> ignore
            // Expanded inline Mini-IM body (extra 4px padding on sides/bottom so 28px capsule footer buttons sit 12px from card edge)
            card.show(is_open, at_once=true, fn(body) {
              body.fills_across(Is(true)).padding(Is((4.0, 0.0, 4.0, 4.0))).gap(Is(8.0)) |> ignore
              bookmark_mini_im_inner_node(body, src, r, thread, fn() { bm_sig.get() }, people, compact=true)
            })
          })
          |> ignore
        })
      })
      |> ignore
    })
    |> ignore
  })
  |> ignore
}
