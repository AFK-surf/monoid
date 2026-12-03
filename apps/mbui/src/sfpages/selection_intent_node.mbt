// Experimental selection intent inference panel and pinned reply cards:
// shows only the inferred reply directly ("I'm feeling lucky" style), with Pin and Copy actions.

///|
fn open_selection_intent(
  src : Source,
  r : ChatRef,
  here : MessageNodeHere,
  origin : Message,
  thread : Double,
  draft : String,
  selection : String,
  author : String,
  role : String,
  from~ : @sf.Anchor,
) -> Unit {
  @sfbase.selection_intent_ask(src, r.station, thread, draft, selection, origin.ts, author, role)
  @sf.panel_nodes(
    "",
    fn(v, close) { selection_intent_body(v, src, here, origin, close) },
    from~,
    heads_itself=true,
    // (read beside the chat: the chat under it still scrolls by the wheel while it stays where it opened)
    scrolls_under=true,
    solid_panel=true,
    gone=fn() { @sfbase.selection_intent_reset() },
  )
}

///|
#derive(Eq)
priv enum IntentViewKind {
  Loading
  Failed
  Ready
}

///|
fn selection_intent_body(v : @view.View, src : Source, here : MessageNodeHere, origin : Message, close : () -> Unit) -> Unit {
  let s = @sfbase.selection_intent
  // (its words text_in in from where the panel's grounds stand, as a small panel's words are)
  let column = intent_column.then(@ui.style(px=@sf.room_of(@sf.text_in)))
  // (its head: 戳一下, and at its end what can be done with the answer as quiet keys, as a pinned answer's head has)
  v.box(fn(head) {
    // (its last key in the popover's top right corner, concentric with it: as far in from its top and its right as the
    // popover's corner is round past the key's, less the panel's padding it already stands in)
    @sf.style_node(head, fn() {
      intent_head.then(@ui.style(pl=@sf.room_of(@sf.text_in), pt=@sf.room_of(intent_key_in), pr=@sf.room_of(intent_key_in)))
    })
    head.box(fn(t) {
      @sf.style_node(t, fn() { intent_pin_title_wrap }, in_row=true)
      @sf.words_node(t, fn() { @sf.t("web-main.chat.inferIntent.title") }, fn() { intent_title_words }) |> ignore
    })
    |> ignore
    selection_intent_keys(head, src, origin, close)
  })
  |> ignore
  v.pick(
    fn() {
      if s.loading.get() {
        IntentViewKind::Loading
      } else if s.error.get() != "" {
        IntentViewKind::Failed
      } else {
        IntentViewKind::Ready
      }
    },
    fn(area, kind) {
      @sf.style_node(area, fn() { column })
      match kind {
        Loading =>
          area.box(fn(row) {
            @sf.style_node(row, fn() { intent_loading_row })
            @sf.spinner_node(row, size=14.0) |> ignore
            @sf.words_node(row, fn() { @sf.t("web-main.chat.inferIntent.loading") }, fn() { intent_meta_words })
            |> ignore
          })
          |> ignore
        Failed =>
          area.box(fn(said) {
            @sf.style_node(said, fn() { intent_failed_column })
            @sf.words_node(
              said,
              fn() {
                @sf.t(
                  if intent_outdated() {
                    "web-main.chat.inferIntent.outdated"
                  } else {
                    "web-main.chat.inferIntent.failed"
                  },
                )
              },
              fn() { intent_failed_title },
            )
            |> ignore
            @sf.words_node(
              said,
              fn() {
                if intent_outdated() {
                  @sf.t("web-main.chat.inferIntent.outdatedHint")
                } else {
                  s.error.get()
                }
              },
              fn() { intent_meta_words },
            )
            |> ignore
          })
          |> ignore
        Ready => intent_reply_node(area, src, here, fn() { origin }, fn() { s.reply.get() })
      }
    },
  )
}

///|
/// Whether the request failed because the chat's station predates 戳一下 (its answer `no route …`): trying again
/// cannot help there, updating the station does.
fn intent_outdated() -> Bool {
  @sfbase.selection_intent.error.get().has_prefix("no route ")
}

///|
/// What can be done with the answer, as quiet round keys at the end of the popover's head: 复制 and 固定 while there is
/// one to have; 重试 in their place once it failed, none where the station must be updated (trying again cannot help).
fn selection_intent_keys(head : @view.View, src : Source, origin : Message, close : () -> Unit) -> Unit {
  let s = @sfbase.selection_intent
  let failed = fn() { !s.loading.get() && s.error.get() != "" }
  let none = fn() { s.loading.get() || s.reply.get() == "" }
  head.show(along_row=true, fn() { !failed() }, fn(k) {
    @sf.icon_button_node(
      k,
      "copy",
      fn() { @sf.t("common.copy") },
      fn() {
        let reply = @signals.untracked(fn() { s.reply.get() })
        if reply != "" {
          @sfbase.copy_out(reply, said=@sf.t("common.copied"))
        }
      },
      size=intent_pin_btn,
      icon_size=intent_pin_icon,
      disabled=none,
    )
    |> ignore
  })
  head.show(along_row=true, fn() { !failed() }, fn(k) {
    @sf.icon_button_node(
      k,
      "pin",
      fn() { @sf.t("web-main.chat.inferIntent.pin") },
      fn() {
        if @sfbase.selection_intent_pin(origin) {
          @sfbase.toast_later(@sf.t("web-main.chat.inferIntent.pinned"))
          close()
        }
      },
      size=intent_pin_btn,
      icon_size=intent_pin_icon,
      disabled=none,
    )
    |> ignore
  })
  head.show(along_row=true, fn() { failed() && !intent_outdated() }, fn(k) {
    @sf.icon_button_node(
      k,
      "refresh",
      fn() { @sf.t("web-main.chat.inferIntent.retry") },
      fn() { @sfbase.selection_intent_retry(src) },
      size=intent_pin_btn,
      icon_size=intent_pin_icon,
    )
    |> ignore
  })
}

///|
/// Floating stack of pinned selection-intent reply cards in chat `draft`.
fn pinned_intents_node(v : @view.View, src : Source, here : MessageNodeHere, draft : String) -> Unit {
  v.show(
    fn() { @sfbase.selection_intent_feature.get() && @sfbase.pinned_intents_for(draft).length() > 0 },
    at_once=true,
    fn(layer) {
      layer.over(Is(true)) |> ignore
      @sf.style_node(layer, fn() { intent_pins_layer })
      layer.pick(fn() { @sfbase.pinned_intents_for(draft) }, fn(stack, list) {
        @sf.style_node(stack, fn() { intent_pins_stack })
        for p in list {
          pinned_intent_card(stack, src, here, p)
        }
      })
    },
  )
}

///|
fn pinned_intent_card(parent : @view.View, src : Source, here : MessageNodeHere, p : @sfbase.PinnedIntent) -> Unit {
  let id = p.id
  parent.box(fn(card) {
    @sf.style_node(card, fn() { intent_pin_card })
    intent_card_surface(card)
    // (its head's last key in its top right corner, concentric with the card's: as far in from the top and the right
    // as the card's corner is round past the key's)
    let corner_in = @sf.card_corner - intent_pin_btn / 2.0
    card.padding(Is((intent_pin_side_in, corner_in, corner_in, intent_pin_side_in))) |> ignore
    card.box(fn(head) {
      @sf.style_node(head, fn() { intent_pin_head })
      @sf.icon_node(head, "pin", intent_pin_icon, By(fn() { @sf.theme().p.accent_text })) |> ignore
      head.box(fn(t) {
        @sf.style_node(t, fn() { intent_pin_title_wrap }, in_row=true)
        if p.collapsed {
          intent_reply_node(t, src, here, fn() { p.origin }, fn() { p.reply }, preview=true)
        }
      })
      |> ignore
      @sf.icon_button_node(
        head,
        if p.collapsed { "chevron-down" } else { "chevron-up" },
        fn() { @sf.t(if p.collapsed { "web-main.chat.inferIntent.expand" } else { "web-main.chat.inferIntent.collapse" }) },
        fn() { @sfbase.selection_intent_toggle_collapse(id) },
        size=intent_pin_btn,
        icon_size=intent_pin_icon,
      )
      |> ignore
      @sf.icon_button_node(
        head,
        "copy",
        fn() { @sf.t("common.copy") },
        fn() { @sfbase.copy_out(p.reply, said=@sf.t("common.copied")) },
        size=intent_pin_btn,
        icon_size=intent_pin_icon,
      )
      |> ignore
      @sf.icon_button_node(
        head,
        "close",
        fn() { @sf.t("web-main.chat.inferIntent.unpin") },
        fn() { @sfbase.selection_intent_unpin(id) },
        size=intent_pin_btn,
        icon_size=intent_pin_icon,
      )
      |> ignore
    })
    |> ignore
    if !p.collapsed {
      intent_reply_node(card, src, here, fn() { p.origin }, fn() { p.reply })
    }
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let intent_column : @ui.Style = @ui.css("w=Full pt=S1 pb=S3 gap=S2")

///|
// kept across runs: a value (no field of it changes)
let intent_head : @ui.Style = @ui.css("row w=Full gap=S1 align=ACenter")

///|
/// How far the popover's head stands in from the panel's padding at its top and its right, so that its last key is
/// concentric with the popover's corner (@sf.r_menu).
let intent_key_in : Double = @sf.r_menu - intent_pin_btn / 2.0 - @sf.panel_pad

///|
// kept across runs: a value (no field of it changes)
let intent_title_words : @ui.TextStyle = @ui.text_style(size=Meta, weight=Semibold, color=Fg, wrap=false, w=Full)

///|
// kept across runs: a value (no field of it changes)
let intent_loading_row : @ui.Style = @ui.css("row w=Full gap=S2 py=S1 align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let intent_failed_column : @ui.Style = @ui.css("w=Full gap=S1 py=S1")

///|
// kept across runs: a value (no field of it changes)
let intent_meta_words : @ui.TextStyle = @ui.text_style(size=Caption, color=Muted, w=Full)

///|
// kept across runs: a value (no field of it changes)
let intent_failed_title : @ui.TextStyle = @ui.text_style(size=Meta, color=Fg, weight=Medium, w=Full)

///|
// kept across runs: a value (no field of it changes)
let intent_pins_layer : @ui.Style = @ui.css("w=Full px=S5 pt=S16 align=AEnd")

///|
// kept across runs: a value (no field of it changes)
let intent_pins_stack : @ui.Style = @ui.css("gap=S2_5 align=AEnd")

///|
// kept across runs: a value (no field of it changes)
let intent_pin_card : @ui.Style = @ui.style(w=Fixed(@sf.panel_w), gap=S2, radius=Xl)

///|
/// How far a pinned answer's words are in from its card's left and foot.
let intent_pin_side_in : Double = 16.0

///|
// kept across runs: a value (no field of it changes)
let intent_pin_head : @ui.Style = @ui.css("row w=Full gap=S1 align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let intent_pin_title_wrap : @ui.Style = @ui.style(w=@sf.grow)

///|
let intent_pin_btn : Double = 26.0

///|
let intent_pin_icon : Double = 14.0

///|
/// How wide a 戳一下's note stands in the margin beside the chat's column, and how far it is from the column's words
/// and from the list's right edge.
let intent_note_w : Double = 280.0

///|
let intent_note_gap : Double = 16.0

///|
/// How far in from the list's right edge a note stands: clear of the outline's rail at that edge (outline.mbt).
let intent_note_edge : Double = 40.0

///|
/// How wide a chat's list is at least for its 戳一下 to be kept as notes in a margin beside its column: as wide as the
/// column is at most, so that one narrowed for the margin still has its words a readable width across.
let intent_notes_least_w : Double = 760.0

///|
/// Whether a chat's list `w` wide keeps its 戳一下 as notes in its margin (else they open in a panel by where they were
/// pressed, as ever).
fn intent_notes_fit(w : Double) -> Bool {
  w >= intent_notes_least_w && !@sf.native_on()
}

///|
/// How much further in than its side a row of chat `draft` stands at its right, in a list `w` wide: the room of the
/// margin its notes stand in, while it has any (none else, its column where it ever is).
fn intent_note_room(draft : String, w : Double) -> Double {
  if !intent_notes_fit(w) || @sfbase.intent_notes_for(draft).is_empty() {
    return 0.0
  }
  @sf.dmax(0.0, intent_note_w + intent_note_gap + intent_note_edge - row_side(w))
}

///|
// kept across runs: a lending key. A chat row lends it while reserving room for Poke notes.
let intent_note_gutter : @view.Lent[Unit] = @view.Lent::new()

///|
/// Keep the table's scroll area in the message column while Poke cards occupy the margin.
fn chat_table_bleed(parent : @view.View, here : MessageNodeHere) -> () -> Double {
  if here.picture is Some(_) || parent.lent(intent_note_gutter) is Some(_) {
    fn() { 0.0 }
  } else {
    fn() { row_side((here.width)()) }
  }
}

///|
/// The words of the message of row `row` of chat `draft` its notes are of, each lit as it is kept (a quote's flash's
/// ground at its full).
fn intent_note_lits(draft : String, row : String) -> Array[(String, Int64, String?)] {
  let accent = @sf.theme().p.accent
  let ground = @sf.alpha(accent, @sfbase.picked_alpha)
  // (the one whose card the pointer is on, deeper: which words it is of, among several)
  let deeper = @sf.alpha(accent, 2.0 * @sfbase.picked_alpha)
  let pointed = @sfbase.intent_note_pointed.get()
  @sfbase.intent_notes_on(draft, row).map(fn(n) { (n.selection, if n.id == pointed { deeper } else { ground }, n.before) })
}

///|
// kept across runs: a lending key. Each row owns its binding.
let intent_note_row : @view.Lent[(@view.View, () -> Int)] = @view.Lent::new()

///|
// kept across runs: a lending key. Each chat list owns its margin, with what covers its top and foot (its bar, its
// composer), which the notes keep clear of.
let intent_note_margin : @view.Lent[(@view.View, () -> (Double, Double))] = @view.Lent::new()

///|
/// Keep the paragraph's path within its slice. Opening the margin rebuilds the row.
fn intent_note_anchor(p : @ui.WordsPicked) -> (Int, Array[Int], Int) {
  guard @ui.view_tree() is Some(tree) && p.first_in is Some(first) && tree.view_of(first) is Some(words) &&
    words.lent(intent_note_row) is Some((row, slice)) else { return (0, [], 0) }
  let path : Array[Int] = []
  let mut child = words
  while child.id() != row.id() {
    guard child.parent() is Some(parent) &&
      parent.kids().search_by(fn(v) { v.id() == child.id() }) is Some(i) else { return (slice(), [], 0) }
    path.push(i)
    child = parent
  }
  (slice(), path.rev(), p.first_at)
}

///|
/// Find the first character again after opening the gutter rebuilds the row.
fn intent_note_piece(row : @view.View, anchor : (Int, Array[Int], Int)) -> (@view.View, (Double, Double) -> (Double, Double, Double, Double)?)? {
  let (_, path, at) = anchor
  guard !path.is_empty() else { return None }
  let mut words = row
  for i in path {
    guard words.kids().get(i) is Some(child) else { return None }
    words = child
  }
  Some((words, @ui.runs_piece(words, at, at + 1)))
}

///|
fn intent_notes_node(
  p : @view.View,
  src : Source,
  here : MessageNodeHere,
  origin : () -> Message,
  draft : String,
  row : () -> String,
  slice : () -> Int,
  top : () -> Double,
) -> Unit {
  let notes = fn() { @sfbase.intent_notes_on(draft, row()).filter(fn(n) { n.anchor.0 == slice() }) }
  p.show(fn() { !notes().is_empty() }, at_once=true, fn(o) {
    o.over_at(By(fn() { (None, Some(top()), Some(intent_note_edge), None) })) |> ignore
    @sf.style_node(o, fn() { intent_notes_column })
    guard p.lent(intent_note_margin) is Some((margin, clear)) else { return }
    o.each(notes, fn(n) { n.id }, fn(cell, n) {
      let anchor = n.untracked().anchor
      cell.in_margin(margin, gap=@ui.Space::S2.px(), clear~, fn() { intent_note_piece(p, anchor) }) |> ignore
      intent_note_card(cell, src, here, origin, fn() { n.get() })
    })
  })
}

///|
/// A 戳一下's note: its head (戳一下, and what can be done with it: 复制 once it has its answer, 重试 where it failed, and
/// 关闭, which takes it off its words), then its answer, or that it is being worked out, or why it failed.
fn intent_note_card(parent : @view.View, src : Source, here : MessageNodeHere, origin : () -> Message, n : () -> @sfbase.IntentNote) -> Unit {
  parent.box(fn(card) {
    // (the pointer on it: its words lit deeper, which of the message's words it is of; let go as it leaves or goes)
    let id = @signals.untracked(n).id
    card.reacts(fn() { card.pointed() }, fn(on) {
      if on {
        @sfbase.intent_note_pointed.set(id)
      } else if @signals.untracked(fn() { @sfbase.intent_note_pointed.get() }) == id {
        @sfbase.intent_note_pointed.set(0)
      }
    })
    card.owns(fn() {
      if @signals.untracked(fn() { @sfbase.intent_note_pointed.get() }) == id {
        @sfbase.intent_note_pointed.set(0)
      }
    })
    |> ignore
    @sf.style_node(card, fn() { intent_note_card_style })
    intent_card_surface(card)
    let corner_in = @sf.card_corner - intent_pin_btn / 2.0
    card.padding(Is((intent_pin_side_in, corner_in, corner_in, intent_pin_side_in))) |> ignore
    card.box(fn(head) {
      @sf.style_node(head, fn() { intent_pin_head })
      @sf.icon_node(head, "poke", intent_pin_icon, By(fn() { @sf.theme().p.accent_text })) |> ignore
      head.box(fn(t) {
        @sf.style_node(t, fn() { intent_pin_title_wrap }, in_row=true)
        @sf.words_node(t, fn() { @sf.t("web-main.chat.inferIntent.title") }, fn() { intent_title_words }) |> ignore
      })
      |> ignore
      head.show(along_row=true, fn() { n().reply != "" }, fn(k) {
        @sf.icon_button_node(
          k,
          "copy",
          fn() { @sf.t("common.copy") },
          fn() { @sfbase.copy_out(@signals.untracked(n).reply, said=@sf.t("common.copied")) },
          size=intent_pin_btn,
          icon_size=intent_pin_icon,
        )
        |> ignore
      })
      head.show(along_row=true, fn() { n().error != "" && !n().error.has_prefix("no route ") }, fn(k) {
        @sf.icon_button_node(
          k,
          "refresh",
          fn() { @sf.t("web-main.chat.inferIntent.retry") },
          fn() { @sfbase.intent_note_retry(src, @signals.untracked(n).id) },
          size=intent_pin_btn,
          icon_size=intent_pin_icon,
        )
        |> ignore
      })
      @sf.icon_button_node(
        head,
        "close",
        fn() { @sf.t("common.close") },
        fn() { @sfbase.intent_note_remove(@signals.untracked(n).id) },
        size=intent_pin_btn,
        icon_size=intent_pin_icon,
      )
      |> ignore
    })
    |> ignore
    card.pick(
      fn() {
        let now = n()
        if now.loading {
          IntentViewKind::Loading
        } else if now.error != "" {
          IntentViewKind::Failed
        } else {
          IntentViewKind::Ready
        }
      },
      fn(area, kind) {
        @sf.style_node(area, fn() { intent_note_body })
        match kind {
          Loading =>
            area.box(fn(row) {
              @sf.style_node(row, fn() { intent_loading_row })
              @sf.spinner_node(row, size=14.0) |> ignore
              @sf.words_node(row, fn() { @sf.t("web-main.chat.inferIntent.loading") }, fn() { intent_meta_words })
              |> ignore
            })
            |> ignore
          Failed => {
            let outdated = fn() { n().error.has_prefix("no route ") }
            @sf.words_node(
              area,
              fn() { @sf.t(if outdated() { "web-main.chat.inferIntent.outdated" } else { "web-main.chat.inferIntent.failed" }) },
              fn() { intent_failed_title },
            )
            |> ignore
            @sf.words_node(
              area,
              fn() { if outdated() { @sf.t("web-main.chat.inferIntent.outdatedHint") } else { n().error } },
              fn() { intent_meta_words },
            )
            |> ignore
          }
          Ready => intent_reply_node(area, src, here, origin, fn() { n().reply })
        }
      },
    )
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let intent_notes_column : @ui.Style = @ui.style(w=Fixed(intent_note_w), gap=S2)

///|
// kept across runs: a value (no field of it changes)
let intent_note_card_style : @ui.Style = @ui.css("w=Full gap=S2 radius=Xl")

///|
// kept across runs: a value (no field of it changes)
let intent_note_body : @ui.Style = @ui.css("w=Full gap=S1")

///|
/// Draw the reply in the selected message's context. Its text has its own Markdown tree.
fn intent_reply_node(
  v : @view.View,
  src : Source,
  here : MessageNodeHere,
  origin : () -> Message,
  reply : () -> String,
  preview? : Bool = false,
) -> Unit {
  let message = fn() { { ..origin(), text: reply(), md: None } }
  v.lends(@sf.md_lits, fn() { [] }) |> ignore
  agent_prose_node(v, src, here, message, code=fn(lang) { chat_code_block(src, here, lang) },
    screens=agent_screens(src, here, message), files_too=false, in_poke=true, preview~)
}
