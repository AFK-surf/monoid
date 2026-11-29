// Desktop collaborative bookmarks discovery & docked side panel integration (`sfdesk/bookmarks_desk_node.mbt`):
// 1. Left-rail dedicated 「同事书签 @我」 inbox popover (completely separate from AI bell / 待处理)
// 2. Live top-right floating 「同事书签 @你」 toast card (when viewing another chat)
// 3. Sidebar top pinned 「有人在书签 @你」 section (high-contrast `@你` pills above regular chats)
// 4. Docked right Side Panel 「书签」 tab delegating to `@sfpages.bookmarks_panel_body_node`
// 5. Listener for 「钉到右侧栏」 requests from floating Mini-IM popovers
// Strictly gated behind `@sfbase.bookmarks_feature` (default OFF).

///|
// kept across runs: immutable text style
let bmd_title_words : @ui.TextStyle = @ui.text_style(size=Ui, weight=Semibold, color=Fg, wrap=false, w=Cut)

///|
// kept across runs: immutable text style
let bmd_row_title_words : @ui.TextStyle = @ui.text_style(size=Meta, weight=Semibold, color=Fg, wrap=false, w=Cut)

///|
// kept across runs: immutable text style
let bmd_section_words : @ui.TextStyle = @ui.text_style(size=Meta, weight=Semibold, color=AccentText, wrap=false, w=Cut)

///|
// kept across runs: immutable text style
let bmd_body_2line_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Fg, max_lines=2)

///|
// kept across runs: immutable text style
let bmd_muted_2line_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, max_lines=2)

///|
// kept across runs: immutable text style
let bmd_muted_line_words : @ui.TextStyle = @ui.text_style(size=Caption, color=Muted, wrap=false, w=Cut)

///|
// kept across runs: immutable text style
let bmd_badge_count_words : @ui.TextStyle = @ui.text_style(size=Caption, weight=Semibold, color=OnAccent, wrap=false)

///|
// kept across runs: immutable text style
let bmd_topbar_count_accent : @ui.TextStyle = @ui.text_style(size=Caption, weight=Semibold, color=AccentText, wrap=false)

///|
// kept across runs: immutable text style
let bmd_topbar_count_muted : @ui.TextStyle = @ui.text_style(size=Caption, weight=Semibold, color=Muted, wrap=false)

///|
/// Serial of the presented 「同事书签 @我」 rail popover (0 none).
// kept across runs: reset when closed
let bookmark_inbox_shown : Ref[Int] = Ref(0)

///|
fn bookmark_inbox_close_now() -> Unit {
  let shown = bookmark_inbox_shown.val
  if shown > 0 {
    bookmark_inbox_shown.val = 0
    @sf.close_presented_of(shown)
  }
}

///|
/// Present the left-rail 「同事书签 @我」 inbox popover beside the `"bookmarks"` rail icon.
fn bookmark_inbox_open_now(src : Source, w : Workspace) -> Unit {
  bookmark_inbox_close_now()
  let from : @sf.Anchor = match rail_drawn.get("bookmarks") {
    Some(n) if n.alive() => Node(n)
    _ => Unanchored
  }
  @sf.panel_nodes(
    "",
    fn(v, close) { bookmark_inbox_body(v, src, w, close) },
    from~,
    side=Right,
    along=Start,
    offset=attention_off_rail,
    w=356.0,
    heads_itself=true,
    gone=fn() {
      bookmark_inbox_shown.val = 0
      @sfbase.bookmark_inbox_open.set(false)
    },
  )
  bookmark_inbox_shown.val = @sf.last_presented()
}

///|
/// Body of the 「同事书签 @我」 popover opened from the dedicated left-rail bookmark icon.
fn bookmark_inbox_body(v : @view.View, src : Source, w : Workspace, close : () -> Unit) -> Unit {
  let mentions_sig = @signals.computed(fn(_) { @sfbase.workspace_bookmarks_of(src, w.id) }, same=fn(a, b) { a == b })
  v.owns(fn() { mentions_sig.dispose() }) |> ignore
  v.padding(Is((6.0, 6.0, 6.0, 6.0))).gap(Is(8.0)) |> ignore
  // Header (extra 8px top/side inset -> 14px from panel edge, concentric with r_menu=24 for 20px pill r=10)
  v.box(fn(head) {
    head.row(Is(true)).fills_across(Is(true)).padding(Is((8.0, 8.0, 8.0, 0.0))).gap(Is(8.0)).lines_up(Is(Some(Middle))) |> ignore
    @sfpages.bm_icon_node(head, 16.0)
    head.box(fn(tw) {
      tw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
      @sf.words_node(tw, fn() { @sf.t("web-main.bookmarks.railTitle") }, fn() { bmd_title_words }) |> ignore
    })
    |> ignore
    head.show(at_once=true, fn() { mentions_sig.get().1 > 0 }, fn(c) {
      @sfpages.bm_solid_pill_node(
        c,
        fn() { @sf.t("web-main.bookmarks.unreadCount", args=[("n", mentions_sig.get().1.to_string())]) },
      )
    })
  })
  |> ignore
  // Subtitle pill
  v.box(fn(sub) {
    sub.row(Is(true)).padding(Is((8.0, 0.0, 8.0, 0.0))) |> ignore
    @sfpages.bm_soft_pill_node(sub, fn() { @sf.t("web-main.bookmarks.humanOnly") })
  })
  |> ignore
  // List of @me bookmarks (row_corner=18 at inset 6 concentric with panel r_menu=24)
  let scroll = @view.Scroll::new()
  v.box(fn(wrap) {
    wrap.fills_across(Is(true)).max_height(Is(Some(420.0))) |> ignore
    wrap.scrolls(scroll, fn(list) {
      list.fills_across(Is(true)).gap(Is(6.0)) |> ignore
      list.show(fn() { mentions_sig.get().0.is_empty() }, at_once=true, fn(empty) {
        empty.fills_across(Is(true)).padding(Is((10.0, 24.0, 10.0, 24.0))).lines_up(Is(Some(Middle))) |> ignore
        @sf.words_node(empty, fn() { @sf.t("web-main.bookmarks.emptyInbox") }, fn() { bmd_muted_line_words }) |> ignore
      })
      list.each(fn() { mentions_sig.get().0 }, fn(m) { m.id }, fn(slot, m_sig) {
        let open_item = fn() {
          let m = @signals.untracked(fn() { m_sig.get() })
          let chat : ChatRef = { station: m.station, session: m.session, title: m.chat_title, station_name: m.station_name }
          close()
          @sfbase.bookmark_jump_to(src, chat, m.thread, m.anchor_seq, m.id)
        }
        @sf.action_box_node(
          slot,
          fn() {
            let m = m_sig.get()
            if m.title != "" { m.title } else { m.chat_title }
          },
          fn(_) { open_item() },
          fn(card) {
            card
            .fills_across(Is(true))
            .radius(Is(@sf.row_corner))
            .padding(Is((8.0, 8.0, 8.0, 8.0)))
            .gap(Is(6.0))
            .ground(By(fn() {
              let m = m_sig.get()
              if card.pointed_in() {
                @sf.theme().p.hover
              } else if m.unread && !m.resolved {
                @sfpages.bm_tint_ground()
              } else {
                @sf.theme().p.card
              }
            }))
            .edge(By(fn() {
              let m = m_sig.get()
              (@sf.control_edge_w, if m.unread && !m.resolved { @sfpages.bm_terracotta() } else { @sf.theme().p.line })
            }))
            |> ignore
            // Top row: 20px avatar (r=10) + sender/chat + 20px @你 pill (r=10), both at inset 8 concentric with row_corner=18
            card.box(fn(top) {
              top.row(Is(true)).fills_across(Is(true)).gap(Is(8.0)).lines_up(Is(Some(Middle))) |> ignore
              @sfpages.bm_avatar_node(
                top,
                fn() {
                  let m = m_sig.get()
                  if m.created_by_name != "" { m.created_by_name } else { m.created_by }
                },
                20.0,
              )
              top.box(fn(tw) {
                tw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
                @sf.words_node(
                  tw,
                  fn() {
                    let m = m_sig.get()
                    let who = if m.created_by_name != "" { m.created_by_name } else { m.created_by }
                    who + " · " + m.chat_title
                  },
                  fn() { bmd_row_title_words },
                )
                |> ignore
              })
              |> ignore
              top.show(at_once=true, fn() { m_sig.get().unread && !m_sig.get().resolved }, fn(u) {
                @sfpages.bm_solid_pill_node(u, fn() { @sf.t("web-main.bookmarks.mentionYou") })
              })
            })
            |> ignore
            // Quote / topic excerpt
            @sf.words_node(
              card,
              fn() {
                let m = m_sig.get()
                if m.latest_comment != "" { m.latest_comment } else if m.quote != "" { m.quote } else { m.title }
              },
              fn() { bmd_muted_2line_words },
            )
            |> ignore
          },
        )
        |> ignore
      })
    })
    |> ignore
  })
  |> ignore
}

///|
/// Desktop overlay wiring for collaborative bookmarks (mounted in `sfdesk/overlays.mbt`):
/// - Left-rail 「同事书签 @我」 popover lifecycle
/// - Side-panel pin listener (`bookmark_pin_panel_req` -> `side_tab_open(src, r, "bookmarks")`)
/// - Live top-right floating 「同事书签 @你」 toast card when viewing another chat
pub fn bookmark_overlays_node(v : @view.View, src : Source) -> Unit {
  let workspace = fn() { @sfbase.workspace_in_view(src).0 }
  // 1. Rail inbox popover lifecycle
  v.reacts(fn() { (@sfbase.bookmarks_feature.get(), @sfbase.bookmark_inbox_open.get()) }, fn(st) {
    if st.0 && st.1 {
      match @signals.untracked(workspace) {
        Some(w) => bookmark_inbox_open_now(src, w)
        None => ()
      }
    } else {
      bookmark_inbox_close_now()
    }
  })
  v.owns(bookmark_inbox_close_now) |> ignore
  // 2. Pin-to-side-panel listener
  v.reacts(fn() { @sfbase.bookmark_pin_panel_req.get() }, fn(req) {
    guard @sfbase.bookmarks_feature.untracked() else { return }
    match req {
      Some((r, _)) => {
        side_tab_open(src, r, "bookmarks")
        @sfbase.bookmark_pin_panel_req.set(None)
      }
      None => ()
    }
  })
  // 3. Live floating top-right toast card when an unread @me bookmark is in ANOTHER chat
  let toast_item = @signals.computed(
    fn(_) -> @sfbase.WorkspaceBookmarkMention? {
      guard @sfbase.bookmarks_feature.get() else { return None }
      guard workspace() is Some(w) else { return None }
      let (list, _) = @sfbase.workspace_bookmarks_of(src, w.id)
      let dismissed = @sfbase.bookmark_toast_dismissed.get()
      let cur_chat : (String, String)? = match app.nav.top() {
        Chat(r) => Some((r.station, r.session))
        _ => None
      }
      for m in list {
        if !m.unread || m.resolved || dismissed.contains(m.id) {
          continue
        }
        match cur_chat {
          Some((st, sess)) if st == m.station && sess == m.session => continue
          _ => return Some(m)
        }
      }
      None
    },
    same=fn(a, b) { a == b },
  )
  v.owns(fn() { toast_item.dispose() }) |> ignore
  v.pick(fn() { toast_item.get() }, fn(layer, item_opt) {
    guard item_opt is Some(m) else { return }
    layer
    .over(Is(true))
    .lines_up(Is(Some(End)))
    .padding(Is((16.0, 56.0, 16.0, 16.0)))
    |> ignore
    layer.box(fn(card) {
      card
      .width(Is(Some(360.0)))
      .radius(Is(@sf.card_corner))
      .padding(Is((12.0, 12.0, 12.0, 12.0)))
      .gap(Is(8.0))
      .edge(By(fn() { (1.25, @sfpages.bm_terracotta()) }))
      |> ignore
      @sf.glass_capsule_node(card, radius=Some(@sf.card_corner), panel=true) |> ignore
      // Header row: 28px avatar concentric top-left + title/@你 + 28px close concentric top-right
      card.box(fn(head) {
        head.row(Is(true)).fills_across(Is(true)).gap(Is(8.0)).lines_up(Is(Some(Start))) |> ignore
        let who = if m.created_by_name != "" { m.created_by_name } else { m.created_by }
        @sfpages.bm_avatar_node(head, fn() { who }, 28.0)
        head.box(fn(tw) {
          tw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))).gap(Is(2.0)) |> ignore
          tw.box(fn(tline) {
            tline.row(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
            @sf.words_node(
              tline,
              fn() { @sf.t("web-main.bookmarks.toastTitle", args=[("name", who)]) },
              fn() { bmd_row_title_words },
            )
            |> ignore
            @sfpages.bm_solid_pill_node(tline, fn() { @sf.t("web-main.bookmarks.mentionYou") })
          })
          |> ignore
          @sf.words_node(
            tw,
            fn() { m.chat_title + (if m.title != "" { " · " + m.title } else { "" }) },
            fn() { bmd_muted_line_words },
          )
          |> ignore
        })
        |> ignore
        @sf.icon_button_node(
          head,
          "close",
          fn() { @sf.t("common.close") },
          fn() { @sfbase.bookmark_dismiss_toast(m.id) },
          size=28.0,
          icon_size=13.0,
        )
        |> ignore
      })
      |> ignore
      // Quoted excerpt box
      if m.quote != "" {
        card.box(fn(qbox) {
          qbox
          .row(Is(true))
          .fills_across(Is(true))
          .radius(Is(@sf.small_corner))
          .clips(Is(true))
          .ground(By(@sfpages.bm_tint_ground))
          .gap(Is(8.0))
          .padding(Is((8.0, 6.0, 8.0, 6.0)))
          .lines_up(Is(Some(Start)))
          |> ignore
          qbox.box(fn(bar) { bar.width(Is(Some(3.0))).height(Is(Some(16.0))).radius(Is(1.0e6)).ground(By(@sfpages.bm_terracotta)).shrink(Is(0.0)) |> ignore }) |> ignore
          qbox.box(fn(txt) {
            txt.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
            @sf.words_node(txt, fn() { m.quote }, fn() { bmd_muted_line_words }) |> ignore
          })
          |> ignore
        })
        |> ignore
      }
      // Colleague's message
      if m.latest_comment != "" {
        @sf.words_node(card, fn() { m.latest_comment }, fn() { bmd_body_2line_words }) |> ignore
      }
      // Actions: 稍后 + 立刻去看 →
      card.box(fn(foot) {
        foot.row(Is(true)).fills_across(Is(true)).lies_along(Is(End)).gap(Is(8.0)) |> ignore
        @sfpages.bm_capsule_action_node(
          foot,
          fn() { @sf.t("web-main.bookmarks.toastLater") },
          fn() { @sfbase.bookmark_dismiss_toast(m.id) },
        )
        @sfpages.bm_capsule_action_node(
          foot,
          fn() { @sf.t("web-main.bookmarks.toastGo") },
          fn() {
            let chat : ChatRef = { station: m.station, session: m.session, title: m.chat_title, station_name: m.station_name }
            @sfbase.bookmark_jump_to(src, chat, m.thread, m.anchor_seq, m.id)
          },
          primary=fn() { true },
          icon="arrow-right",
        )
      })
      |> ignore
    })
    |> ignore
  })
}

///|
/// Sidebar top pinned 「有人在书签 @你」 section (injected into `side_node.mbt` `before` parts).
/// Returns an empty array and reads no bookmark topic when `bookmarks_feature` is OFF.
fn sidebar_bookmarks_parts(src : Source, workspace : () -> Workspace?) -> Array[@sfpages.NodePart] {
  guard @sfbase.bookmarks_feature.get() else { return [] }
  guard workspace() is Some(w) else { return [] }
  let (mentions, unread) = @sfbase.workspace_bookmarks_of(src, w.id)
  let active = mentions.filter(fn(m) { m.unread && !m.resolved })
  guard unread > 0 && !active.is_empty() else { return [] }
  [
    {
      key: "bookmarks-mentions-pinned",
      make: fn(p) {
        p.padding(Is((10.0, 6.0, 10.0, 8.0))) |> ignore
        p.box(fn(card) {
          card
          .fills_across(Is(true))
          .radius(Is(@sf.row_corner))
          .padding(Is((8.0, 8.0, 8.0, 8.0)))
          .gap(Is(6.0))
          .ground(By(@sfpages.bm_tint_ground))
          .edge(By(fn() { (@sf.control_edge_w, @sfpages.bm_tint_edge()) }))
          |> ignore
          // Section header: 🔖 有人在书签 @你  [2 条待看] (pill r=10 at inset 8 concentric with row_corner=18)
          card.box(fn(head) {
            head.row(Is(true)).fills_across(Is(true)).gap(Is(6.0)).lines_up(Is(Some(Middle))) |> ignore
            @sfpages.bm_icon_node(head, 14.0)
            head.box(fn(tw) {
              tw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
              @sf.words_node(tw, fn() { @sf.t("web-main.bookmarks.sidebarSection") }, fn() { bmd_section_words }) |> ignore
            })
            |> ignore
            @sfpages.bm_solid_pill_node(
              head,
              fn() {
                let n = @sfbase.workspace_bookmarks_of(src, w.id).1
                @sf.t("web-main.bookmarks.unreadCount", args=[("n", n.to_string())])
              },
            )
          })
          |> ignore
          // Rows of unread @me bookmarks (small_corner=10 at inset 8 concentric with row_corner=18)
          card.each(
            fn() { @sfbase.workspace_bookmarks_of(src, w.id).0.filter(fn(m) { m.unread && !m.resolved }) },
            fn(m) { m.id },
            fn(slot, m_sig) {
              @sf.action_box_node(
                slot,
                fn() { m_sig.get().chat_title },
                fn(_) {
                  let m = @signals.untracked(fn() { m_sig.get() })
                  let chat : ChatRef = { station: m.station, session: m.session, title: m.chat_title, station_name: m.station_name }
                  @sfbase.bookmark_jump_to(src, chat, m.thread, m.anchor_seq, m.id)
                },
                fn(row) {
                  row
                  .row(Is(true))
                  .fills_across(Is(true))
                  .radius(Is(@sf.small_corner))
                  .padding(Is((6.0, 6.0, 6.0, 6.0)))
                  .gap(Is(8.0))
                  .lines_up(Is(Some(Middle)))
                  .ground(By(fn() { if row.pointed_in() { @sf.theme().p.hover } else { @sf.theme().p.card } }))
                  |> ignore
                  @sfpages.bm_avatar_node(
                    row,
                    fn() {
                      let m = m_sig.get()
                      if m.created_by_name != "" { m.created_by_name } else { m.created_by }
                    },
                    20.0,
                  )
                  row.box(fn(tw) {
                    tw.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))).gap(Is(2.0)) |> ignore
                    @sf.words_node(tw, fn() { m_sig.get().chat_title }, fn() { bmd_row_title_words }) |> ignore
                    @sf.words_node(
                      tw,
                      fn() {
                        let m = m_sig.get()
                        if m.title != "" { m.title } else { m.quote }
                      },
                      fn() { bmd_muted_line_words },
                    )
                    |> ignore
                  })
                  |> ignore
                  @sfpages.bm_solid_pill_node(row, fn() { @sf.t("web-main.bookmarks.mentionYou") })
                },
              )
              |> ignore
            },
          )
        })
        |> ignore
      },
    },
  ]
}

///|
/// Docked right Side Panel 「书签」 tab (`side_own_node` dispatches `"bookmarks"` here).
fn bookmarks_tab_node(v : @view.View, src : Source, r : ChatRef, thread : Double) -> Unit {
  @sfpages.bookmarks_panel_body_node(v, src, r, thread)
}
