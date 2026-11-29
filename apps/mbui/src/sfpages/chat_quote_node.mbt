// A passage of a message picked with the mouse in a chat's page made as nodes, quoted into its draft (the old page's
// pick_pop: sfbase's pick.mbt; web Chat.tsx useSelectionQuote, Chat.css.ts quotePop): once the pointer has let go of a
// pick wholly within one message, a small dark pill 引用 with its mark 8 over the end it let go (mbui's picked_now,
// picked_end_piece); pressed, what is picked kept (keeps_picked), quoted as the old page quoted it (whose words, the
// words, the message, as what: chat_layers'), let go, and gone. A pick across messages, or in a row that is no message
// (a notice's line, the list's own rows), gives none; what is on its way from here and what was said in Slack or Feishu
// are quoted with no id (`ts` ""). A finger's
// pick has no pill: the page's own bar over it, as the old page's (sfbase's pick_bar; @sf.pick_bar_node), never the
// system's text menu (mbui's picked_bar; the user, 2026-11-15: 「为什么要用系统的」): 引用, 复制, 全选 (but after it), and
// what that message offers of itself where it offers it (多选, its turn shared from the chat's picture; 复制链接, its
// link), each pressed doing it for what was picked as the bar was made.

///|
/// The message of chat `rows` whose words a mouse's pick lies wholly within (in `v`'s selection scope, with no stray
/// unowned paragraphs), once the pointer let it go: what is picked and the message (a message the core has, by its ts:
/// the id the old page quoted by); none otherwise.
fn chat_quotable(v : @view.View, rows : ChatBodyList) -> (@ui.WordsPicked, Message)? {
  guard chat_picked_message(v, rows) is Some((p, m)) && !p.finger else { return None }
  Some((p, m))
}

///|
/// The message of chat `rows` whose words a finger's pick lies wholly within (in `v`'s selection scope, with no stray
/// unowned paragraphs), once let go: what is picked and the message; none otherwise.
fn chat_finger_picked(v : @view.View, rows : ChatBodyList) -> (@ui.WordsPicked, Message)? {
  guard chat_picked_message(v, rows) is Some((p, m)) && p.finger else { return None }
  Some((p, m))
}

///|
fn chat_message_of(rows : ChatBodyList, key : String) -> Message? {
  match rows.read().get(key) {
    Some({ entry: Said(m), .. }) if m.ts != "" => Some(m)
    // (one of the viewer's not the chat's yet, on its way or failed: theirs, of no message, as the old rows quote it)
    Some({ entry: @sfbase.Entry::Out(o), .. }) => Some(outgoing_said(o))
    // (one said in Slack or Feishu, the chat's only words where it has been nowhere else: whose there, of no message)
    Some({ entry: Sent(s), .. }) => Some(elsewhere_said(s))
    _ => None
  }
}

///|
/// The message of chat `rows` whose words what is picked lies wholly within (in `v`'s selection scope, with no stray
/// unowned paragraphs), once let go, with the mouse or a finger (one the viewer sent not yet the chat's too:
/// outgoing_said; one said in Slack or Feishu: elsewhere_said): what is picked and the message; none otherwise.
fn chat_picked_message(v : @view.View, rows : ChatBodyList) -> (@ui.WordsPicked, Message)? {
  guard @ui.picked_now_in(v) is Some(p) && p.of.length() == 1 && p.strays == 0 else { return None }
  chat_message_of(rows, p.of[0]).map(fn(m) { (p, m) })
}

///|
/// What was said in Slack or Feishu (`s`) as a message to quote: its words, whose they are there (a person's where it
/// was heard there, its agent's where it was sent), of no message in the chat (`ts` "", as outgoing_said's).
fn elsewhere_said(s : Elsewhere) -> Message {
  { ..@sfbase.message_of({}), author_kind: if s.received { "person" } else { "agent" }, text: s.text, by: s.by }
}

///|
/// What is picked within one message of chat `rows` quoted into draft `draft` (writing_quote: whose words and as what,
/// as the old rows said them, sfpages' picking; its text trimmed, nothing where that is empty) and let go; picked
/// across messages or in no message, nothing done, what is picked left as it is.
fn chat_quote_take(v : @view.View, src : Source, draft : String, rows : ChatBodyList) -> Unit {
  guard @signals.untracked(fn() { chat_picked_message(v, rows) }) is Some((p, m)) else { return }
  chat_quote_of(src, draft, p, m)
}

///|
/// Opens the Swiss typographic share-card preview for what is picked within one message of `rows`.
fn chat_excerpt_share_take(v : @view.View, src : Source, here : MessageNodeHere, rows : ChatBodyList) -> Unit {
  guard @signals.untracked(fn() { chat_picked_message(v, rows) }) is Some((p, m)) else { return }
  chat_excerpt_share_of(src, here, p, m)
}

///|
fn chat_quote_text(src : Source, draft : String, raw : String, m : Message) -> Unit {
  let text = raw.trim(chars=" \n\t").to_owned()
  if text != "" {
    let author = if m.mine { @sf.t("web-main.chat.you") } else { m.by.name }
    let role = if !m.mine && m.author_kind == "agent" { "agent" } else { "person" }
    @sfbase.writing_quote(src, @sfbase.writing(src, draft), {
      "author": Json::string(author),
      "text": Json::string(text),
      "ts": Json::string(m.ts),
      "role": Json::string(role),
    })
  }
}

///|
/// What `p` says is picked, of message `m`, quoted into draft `draft` as chat_quote_take quotes it, and let go: as it
/// was when what quotes it was made (the bar over a finger's pick), not found again as it is pressed.
fn chat_quote_of(src : Source, draft : String, p : @ui.WordsPicked, m : Message, whole? : Bool = false) -> Unit {
  chat_quote_text(src, draft, chat_picked_words(p, m, whole), m)
  @ui.picked_let_go()
}

///|
/// What `p` says is picked, of message `m`, sent to the experimental selection-intent helper and let go.
fn chat_intent_of(
  src : Source,
  r : ChatRef,
  thread : Double,
  draft : String,
  p : @ui.WordsPicked,
  m : Message,
  from : @sf.Anchor,
  width : Double,
  whole? : Bool = false,
) -> Unit {
  let text = chat_picked_words(p, m, whole).trim(chars=" \n\t").to_owned()
  if text != "" {
    let author = if m.mine { @sf.t("web-main.chat.you") } else { m.by.name }
    let role = if !m.mine && m.author_kind == "agent" { "agent" } else { "person" }
    // (where the list has the room for a margin beside its column: kept on the words picked, lit there, its answer a
    // note in the margin beside their message (intent_note_room); else in a panel beside where it was pressed)
    if intent_notes_fit(width) && p.of.length() == 1 {
      // (which of the times its words are in the message was picked: by what its paragraph shows before them)
      let before = if whole { None } else { Some(p.first_before) }
      let at = chat_pick_at(m.text, p.first_before, text)
      @sfbase.intent_note_ask(src, draft, p.of[0], at, before, r.station, thread, text, m.ts, author) |> ignore
    } else {
      open_selection_intent(src, r, thread, draft, text, m.ts, author, role, from~)
    }
  }
  @ui.picked_let_go()
}

///|
/// Where in message text `text` words `picked` stand, shown after `before` (what their paragraph shows before them):
/// found with as much of its end as the text has just before them (Markdown's marks are not shown), so that of the
/// times they are in it, the one picked. -1 where it has them nowhere.
fn chat_pick_at(text : String, before : String, picked : String) -> Int {
  let cs = before.to_array()
  for n = cs.length().min(16); n >= 0; n = n - 1 {
    let tail = String::from_array(cs[cs.length() - n:])
    if text.find(tail + picked) is Some(i) {
      return i + tail.length()
    }
  }
  -1
}

///|
/// What is picked within one message of chat `rows` sent to the experimental selection-intent helper and let go.
fn chat_intent_take(
  v : @view.View,
  src : Source,
  r : ChatRef,
  here : MessageNodeHere,
  draft : String,
  rows : ChatBodyList,
  from : @sf.Anchor,
) -> Unit {
  guard @signals.untracked(fn() { (chat_picked_message(v, rows), (here.view)().thread) }) is (Some((p, m)), Some(thread)) else {
    return
  }
  chat_intent_of(src, r, thread, draft, p, m, from, @signals.untracked(here.width))
}

///|
/// Open the collaborative bookmark creator anchored at message `m` with picked passage `p` and clear selection.
fn chat_bookmark_of(
  src : Source,
  r : ChatRef,
  thread : Double,
  p : @ui.WordsPicked,
  m : Message,
  whole? : Bool = false,
) -> Unit {
  let quote = chat_picked_words(p, m, whole).trim(chars=" \n\t").to_owned()
  let author = if m.mine { @sf.t("web-main.chat.you") } else { m.by.name }
  let people = @sfbase.bookmark_people_of(src, r)
  @sfbase.open_bookmark_create(r, thread, m.seq, m.ts, quote, author, people)
  @ui.picked_let_go()
}

///|
/// Open collaborative bookmark creator for the current selection in `rows`.
fn chat_bookmark_take(
  v : @view.View,
  src : Source,
  r : ChatRef,
  here : MessageNodeHere,
  rows : ChatBodyList,
) -> Unit {
  guard @signals.untracked(fn() { (chat_picked_message(v, rows), (here.view)().thread) }) is (Some((p, m)), Some(thread)) else {
    return
  }
  chat_bookmark_of(src, r, thread, p, m)
}

///|
/// What is picked of message `m` as `p` says it, or all of its words where all of it was picked (`whole`: 全选 over a
/// finger's pick): those as the message has them, not what its rows drawn round what shows hold of them (a long
/// message's pieces past them made of none, its words picked of them cut short).
fn chat_picked_words(p : @ui.WordsPicked, m : Message, whole : Bool) -> String {
  if whole && m.text.trim(chars=" \n\t") != "" {
    m.text
  } else {
    p.text
  }
}

///|
/// Over chat `r`'s list in `v` (its rows `rows`, each message's words, from where they are read, said of its key:
/// picked_of, so 全选 over a finger's pick takes all of that message's, @ui's finger_select_all):
/// the pill 引用 over a mouse's pick within one message, quoting it into the chat's draft (writing_quote, its text
/// trimmed, nothing where that is empty), what is picked let go then. One for each pick (its `made`). A finger's pick
/// in what `v` holds has the page's bar over it instead (@sf.pick_bar_node: 引用, 复制, 全选, the message's own items, its
/// MessageShare in the chat `here` is: message_share_of).
fn chat_quote_node(
  v : @view.View,
  src : Source,
  r : ChatRef,
  here : MessageNodeHere,
  rows : ChatBodyList,
) -> Unit {
  let draft = r.station + ":" + r.session
  let wid = @ui.current_window_id()
  // Register this chat's selection resolver `(canonical_share_keys, single_message_actions)` for sfdesk/context_menu.
  // Maps every row key (including locally-sent `"o:..."` rows after delivery) to its canonical `"m:" + ts` share key.
  excerpt_share_register(v, fn() {
    @signals.untracked(fn() {
      guard @ui.picked_now_in(v) is Some(p) && p.text.trim(chars=" \n\t\r") != "" else { return None }
      let share_keys : Array[String] = []
      for k in p.of {
        match chat_message_of(rows, k) {
          Some(m) if m.ts != "" => share_keys.push("m:" + m.ts)
          _ => share_keys.push(k)
        }
      }
      let single = match chat_picked_message(v, rows) {
        Some((sp, sm)) => Some((fn() { chat_quote_of(src, draft, sp, sm) }, fn() { chat_excerpt_share_of(src, here, sp, sm) }))
        None => None
      }
      Some((share_keys, single))
    })
  })
  // (实验性功能 › 按住 ⌘ 点击引用文本: holding ⌘ highlights and underlines the hovered sentence; clicking quotes it)
  @ui.words_cmd_pick(
    v,
    fn() { @sfbase.cmd_quote_feature.get() },
    fn() { @sf.theme().p.accent },
    fn(of, text) {
      match @signals.untracked(fn() { chat_message_of(rows, of) }) {
        Some(m) => {
          let trimmed = text.trim(chars=" \n\t").to_owned()
          // (avoid duplicate quotes from accidental rapid double Cmd+click on the same sentence)
          let dup = @signals.untracked(fn() {
            @sfbase.writing(src, draft).quotes.get().iter().any(fn(q) {
              @sfbase.text(Some(q), "ts") == m.ts && @sfbase.text(Some(q), "text") == trimmed
            })
          })
          if !dup {
            chat_quote_text(src, draft, trimmed, m)
          }
          @ui.picked_let_go()
        }
        None => ()
      }
    },
  )
  // (a finger's pick: the bar over it, the page's own, not the system's text menu: 引用, 复制, 全选, and what the message
  // offers of itself, its turn shared and its link copied; one bar for each pick as it is let go of, made anew as what
  // is picked changes, 全选's too)
  @ui.picked_bar(v) |> ignore
  // (the pick whose 全选 was pressed: its bar made again offers no 全选)
  let alled : Ref[Int] = Ref(-1)
  // (in the layer over all of the window (@sf.window_tips), as a tip is: over the rows round what is picked, whose own
  // presses it covers while it shows; made there as a finger first picks, where there is one, living with the list;
  // else over the list itself. Drawn only while where the pick ends is seen in the list, under its bar and over its
  // composer (View::beside's `while_seen`): its words scrolled out of sight, along or across, none over what is round
  // the list, back as they are; the bar and the pill alike)
  let bar_in = fn(at : @view.View) {
    at.pick(fn() { chat_finger_picked(v, rows).map(fn(q) { q.0 }) }, fn(holds, picked) {
      guard picked is Some(p) && @signals.untracked(fn() { chat_finger_picked(v, rows) }) is Some((_, m)) else { return }
      // (where the words it ends in are no more, made of none of a list's rows round what shows as it was moved on, or
      // put by to be another's: no bar beside nothing, and what was picked let go as they go, the bar with it)
      guard @ui.view_tree().bind(fn(tree) { tree.view_of(p.ends_in) }) is Some(end) && !end.shown_nowhere() else { return }
      // (all of the message picked by 全选: its words whole, quoted and copied)
      let whole = alled.val == p.made
      let items : Array[@sf.PickBarItem] = [
        {
          label: @sf.t("android-chat.pick.quote"),
          icon: if p.ends_at_start { "quote-open" } else { "quote" },
          mark: false,
          press: fn() { chat_quote_of(src, draft, p, m, whole~) },
        },
      ]
      if @sfbase.bookmarks_feature.get() {
        match @signals.untracked(fn() { (here.view)().thread }) {
          Some(thread) =>
            items.push({
              label: @sf.t("web-main.bookmarks.createAction"),
              icon: "pin",
              mark: false,
              press: fn() { chat_bookmark_of(src, r, thread, p, m, whole~) },
            })
          None => ()
        }
      }
      if @sfbase.selection_intent_feature.get() {
        match @signals.untracked(fn() { (here.view)().thread }) {
          Some(thread) =>
            items.push({
              label: @sf.t("web-main.chat.inferIntent"),
              icon: "poke",
              mark: false,
              press: fn() { chat_intent_of(src, r, thread, draft, p, m, @sf.Anchor::Node(end), @signals.untracked(here.width), whole~) },
            })
          None => ()
        }
      }
      items.push({
        label: @sf.t("common.copy"),
        icon: "copy",
        mark: false,
        press: fn() {
          @sfbase.copy_out(chat_picked_words(p, m, whole), said=@sf.t("android-chat.annotate.copied"))
          @ui.picked_let_go()
        },
      })
      items.push({
        label: @sf.t("web-main.chat.shareExcerpt.pill"),
        icon: "share",
        mark: false,
        press: fn() { chat_excerpt_share_of(src, here, p, m, whole~) },
      })
      if !whole {
        items.push({
          label: @sf.t("android-chat.annotate.selectAll"),
          icon: "",
          mark: false,
          press: fn() {
            alled.val = p.made
            @ui.picked_select_all()
          },
        })
      }
      // Whole-message actions (复制消息 / 复制消息链接 / 多选) live behind a single labeled ⋯ menu rather than
      // unlabeled bare icons beside text-selection actions.
      let bar_box : Ref[@view.View?] = Ref(None)
      match (if m.ts == "" { None } else { @signals.untracked(fn() { message_share_of(src, here, fn() { m }) }) }) {
        Some(s) =>
          items.push({
            label: @sf.t("web-main.menu.more"),
            icon: "more",
            mark: true,
            press: fn() {
              let anchor : @sf.Beside = match bar_box.val {
                Some(bx) => {
                  let rect = bx.placed_window_now()
                  At(rect.0, rect.1, rect.2, rect.3)
                }
                None => Node(end)
              }
              let k = @signals.untracked(s.key)
              let link = @signals.untracked(s.link)
              let words = @signals.untracked(s.words)
              let clear_more = fn() {
                if @signals.untracked(fn() { @sfbase.message_more.get() }) == k {
                  @sfbase.message_more.set("")
                }
              }
              let menu_items = @sfbase.message_items(link, words, s.go, bookmark=s.bookmark).map(fn(it) {
                it.map(fn(mi) {
                  @sf.MenuItem::{
                    ..mi,
                    select: fn() {
                      clear_more()
                      (mi.select)()
                    },
                  }
                })
              })
              @sfbase.message_more.set(k)
              @ui.picked_let_go()
              @sf.menu(menu_items, from=anchor, along=End, gone=clear_more)
            },
          })
        None => ()
      }
      holds.box(fn(b) {
        bar_box.val = Some(b)
        @ui.keeps_picked(b)
        .beside(p.ends_in, side=Top, offset=chat_pick_bar_over, piece=@ui.picked_end_piece(p), while_seen=true)
        |> ignore
        @sf.pick_bar_node(b, items, compact=@signals.untracked(here.width) < 420.0) |> ignore
      })
      |> ignore
    })
  }
  let made = Ref(false)
  let make = fn() {
    guard !made.val else { return }
    made.val = true
    match (@sf.window_tips().layer)() {
      Some(l) => bar_in(l.box(fn(h) { h.over(Is(true)) |> ignore }).lives_with(v))
      None => bar_in(v)
    }
  }
  v.reacts(fn() { chat_finger_picked(v, rows) is Some(_) }, fn(on) { if on { make() } })
  let quote_in = fn(host : @view.View) {
    host.pick(
      fn() {
        // Hide this window's floating selection pill while a right-click context menu is open in the same window.
        if context_menu_window.get() == Some(wid) {
          return None
        }
        chat_quotable(v, rows).map(fn(q) {
          let has_th = (here.view)().thread is Some(_)
          (q.0.made, q.0.ends_in, @sfbase.selection_intent_feature.get() && has_th, @sfbase.bookmarks_feature.get() && has_th)
        })
      },
      fn(holds, made) {
        guard made is Some((_, _, with_intent, with_bookmark)) && @signals.untracked(fn() { chat_quotable(v, rows) }) is Some((p, _)) else {
          return
        }
        guard @ui.view_tree().bind(fn(tree) { tree.view_of(p.ends_in) }) is Some(end) && !end.shown_nowhere() else {
          return
        }
        let actions : Array[@sf.PickBarAction] = [
          @sf.pick_bar_action(
            fn() { @sf.t("web-main.chat.quote") },
            icon=if p.ends_at_start { "quote-open" } else { "quote" },
            fn(_) { chat_quote_take(v, src, draft, rows) },
          ),
        ]
        if with_bookmark {
          actions.push(
            @sf.pick_bar_action(
              fn() { @sf.t("web-main.bookmarks.createAction") },
              icon="pin",
              fn(_) { chat_bookmark_take(v, src, r, here, rows) },
            ),
          )
        }
        if p.text.trim(chars=" \n\t\r") != "" {
          actions.push(
            @sf.pick_bar_action(
              fn() { @sf.t("web-main.chat.shareExcerpt.pill") },
              icon="share",
              fn(_) { chat_excerpt_share_take(v, src, here, rows) },
            ),
          )
        }
        if with_intent {
          actions.push(
            @sf.pick_bar_action(
              fn() { @sf.t("web-main.chat.inferIntent") },
              icon="poke",
              // (beside the pill where it was pressed, as a menu opens from its key: the pill goes as the words are let
              // go, so where it was is taken now)
              fn(rect) {
                chat_intent_take(v, src, r, here, draft, rows, At(rect.0, rect.1, rect.2, rect.3))
              },
            ),
          )
        }
        let pill = @sf.pick_bar_desk_node(holds, actions)
        @ui.keeps_picked(pill)
        .beside(p.ends_in, side=Top, offset=chat_pick_bar_over, piece=@ui.picked_end_piece(p), while_seen=true)
        |> ignore
      },
    )
  }
  let quote_made = Ref(false)
  let make_quote = fn() {
    guard !quote_made.val else { return }
    quote_made.val = true
    match (@sf.window_tips().layer)() {
      Some(l) => quote_in(l.box(fn(h) { h.over(Is(true)) |> ignore }).lives_with(v))
      None => quote_in(v)
    }
  }
  v.reacts(fn() { chat_quotable(v, rows) is Some(_) }, fn(on) { if on { make_quote() } })
}

///|
/// How far over where a finger's pick ends its bar stands (pick_bar's: 52 over the line's top, the bar 40 high).
let chat_pick_bar_over : Double = 12.0
