// What a person wrote as nodes (message_words_node.mbt): the viewer's own in their bubble (mine_said_node), someone
// else's under their head (person_said_node), set beside the old view's (message.mbt message_row, person_words) on the
// same fixture: the same words where they were, the same rectangles drawn, wide and narrow, short and wrapped, with
// links and a chat's chip, followed by the next, its time pressed, its words at 1.3, words found.

///|
/// The fixture's web link, and the chat its reference is to.
// kept across runs: a value
let said_link : String = "https://example.com/release/notes"

///|
// kept across runs: a value
let said_chat : String = "https://still.fail/c/ws1/st1/s2"

///|
/// A message's words in pieces as the core gives them: each its words, where it leads ("" nowhere), whether it is a
/// chat's reference. A long one wraps in a bubble and a row, a link and a chat's reference among its words.
fn said_parts(long : Bool) -> Array[(String, String, Bool)] {
  if long {
    [
      ("安装包签名已经核对完了，发布说明在 ", "", false),
      (said_link, said_link, false),
      ("，测试的结果也和昨天的一样，接下来按 ", "", false),
      (said_chat, said_chat, true),
      (" 里说好的顺序一台一台换，换完一台在这里说一声，有问题随时停下来。", "", false),
    ]
  } else {
    [("好，就这么办", "", false)]
  }
}

///|
/// One of the fixture's messages: the viewer's (`mine`) or Ana's; `long` its words wrapped, with links; `followed` by
/// their next; `from`, the chat Ana's name is a link to; its agents yet to take it (`waiting`); the runtime it waits
/// for, as the core says it (`blocked`: missing, installing).
fn said_msg(
  mine? : Bool = false,
  long? : Bool = false,
  followed? : Bool = false,
  from? : String = "",
  waiting? : Bool = false,
  blocked? : String = "",
) -> Message {
  let parts = said_parts(long)
  let runs = parts.map(fn(p) {
    let o : Map[String, Json] = { "text": Json::string(p.0) }
    if p.1 != "" {
      o["link"] = Json::string(p.1)
    }
    if p.2 {
      o["ref"] = Json::boolean(true)
    }
    Json::object(o)
  })
  @sfbase.message_of({
    "seq": 5,
    "thread": 7,
    "ts": "ts5",
    "authorKind": "person",
    "author": "ana@example.com",
    "mine": mine,
    "text": Json::string(parts.map(fn(p) { p.0 }).join("")),
    "words": Json::array(runs),
    "chats": [{ "href": Json::string(said_chat), "title": "发布" }],
    "by": { "name": "Ana", "from": Json::string(from) },
    "followed": followed,
    "waiting": waiting,
    "blocked": if blocked == "" {
      Json::null()
    } else {
      {
        "runtime": "codex",
        "state": Json::string(blocked),
        "title": "Willow 上没有 codex",
        "action": "安装",
        "percent": if blocked == "installing" { Json::number(40.0) } else { Json::null() },
      }
    },
    "createdAt": 5,
    "time": @sffixture.ago("2 分钟前", "2026-11-11 21:06"),
  })
}

///|
/// The middle of where the words `s` of a paragraph in pieces are drawn, its first line's (a link's, a line's).
fn said_piece(t : @ui.Tester, s : String) -> (Double, Double) {
  match t.run_rects(s).get(0) {
    Some(r) => (r.0 + r.2 / 2.0, r.1 + r.3 / 2.0)
    None => @halt.saying("no words drawn holding \{s}")
  }
}

///|
/// The fixture's chat's view.
fn said_view() -> ChatView {
  @sfbase.chat_view_made({ "title": "发布", "messages": [], "agents": [{ "session": { "key": "s-c1" } }] })
}

///|
/// What the nodes draw by `draw` (a column's node, the fixture's source, where it is: its list `w` wide, or as
/// `width_now` says), `w` wide; what is presented over it drawn where `presents`; the source `src` where it is given
/// (else history's).
fn said_new(
  w : Double,
  draw : (@view.View, Source, MessageNodeHere) -> Unit,
  platform? : Int = 0,
  width_now? : @signals.Signal[Double],
  presents? : Bool = false,
  src? : Source,
  h? : Double = 320.0,
) -> @ui.Tester {
  @sf.set_words(@sfbase.fill)
  absolute_times.set(false)
  let src = src.unwrap_or(@sffixture.fixture("history"))
  let view = said_view()
  @ui.Tester::new(
    fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
    tree=fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      let tips = @sf.TipLayer::new(fn() { Some(root) })
      let here : MessageNodeHere = {
        station: "ws1/st1",
        session: "s1",
        view: fn() { view },
        width: match width_now {
          Some(s) => fn() { s.get() }
          None => fn() { w }
        },
        tips,
        stint: fn() { 0 },
        jump: None,
        picture: None,
      }
      root.box(fn(f) {
        @sf.style_node(f, fn() { head_frame })
        draw(f, src, here)
      })
      |> ignore
      if presents {
        @sf.presented_nodes(root)
      }
    },
    w~,
    h~,
    platform~,
  )
}

///|
/// A message as the nodes draw it in its row: the viewer's (mine_said_node) or someone else's (person_said_node), as
/// `m` says as it changes; `made`, the row made; someone else's offering itself as `share` says (its ⋯), what is
/// presented over it drawn.
fn said_new_row(
  w : Double,
  m : () -> Message,
  platform? : Int = 0,
  width_now? : @signals.Signal[Double],
  made? : Ref[MessageRowNode?] = Ref(None),
  share? : MessageShare? = None,
) -> @ui.Tester {
  said_new(w, platform~, width_now?, presents=share is Some(_), fn(f, src, here) {
    let side = fn() { row_side((here.width)()) }
    let top = fn() { 0.0 }
    made.val = Some(
      if @signals.untracked(m).mine {
        mine_said_node(f, src, here, fn() { "m:ts5" }, side, top, m)
      } else {
        person_said_node(f, src, here, fn() { "m:ts5" }, side, top, m, share~)
      },
    )
  })
}

///|
/// The contrast faults `t.audit()` says of a chat's reference's `@` in what a person wrote: words drawn there in the
/// theme's accent made fainter (sfbase's ref_at_alpha). As the old view draws it, the same colours (on the bubble's
/// ground 2.43:1, on the pane's 2.64:1, under 4.5); its title in the accent itself passes. Kept as it is: its colour is
/// the product's, the owner's to change or not (the coordinator keeps it, 2026-11-11).
fn said_ref_at_faint(t : @ui.Tester) -> Array[String] {
  let accent = @sf.theme().p.accent
  let at = t
    .drawn_glyphs()
    .filter(fn(g) { (g.2 >> 8) == (accent >> 8) && (g.2 & 0xFFL) < (accent & 0xFFL) })
  t
  .audit()
  .filter(fn(f) { f.contains(":1, under ") && at.iter().any(fn(g) { f.contains(" at \{g.0.round()},\{g.1.round()} ") }) })
}

///|
/// What `t.audit()` says of these rows, but a chat's reference's `@` too faint (said_ref_at_faint), said exactly
/// `refs` times (one a reference drawn): one more or one fewer is a fault, so that its colour mended, this is taken out.
fn said_audit(t : @ui.Tester, refs : Int) -> Array[String] {
  let known = said_ref_at_faint(t)
  let faults = audit_but_card_marks(t).filter(fn(f) { !known.contains(f) })
  if known.length() != refs {
    faults.push("a chat's reference's @ too faint \{known.length()} times, \{refs} known: " + known.join(" | "))
  }
  faults
}

///|
/// The fixture's states, by name.
fn said_cases() -> Array[(String, Message)] {
  [
    ("mine", said_msg(mine=true)),
    ("mine long", said_msg(mine=true, long=true)),
    ("mine followed", said_msg(mine=true, followed=true)),
    ("mine waiting", said_msg(mine=true, waiting=true)),
    ("mine blocked", said_msg(mine=true, blocked="missing")),
    ("mine installing", said_msg(mine=true, blocked="installing", waiting=true)),
    ("ana", said_msg()),
    ("ana long", said_msg(long=true)),
    ("ana from a chat", said_msg(from=said_chat)),
  ]
}

///|
test "what a person wrote, made once as nodes: the viewer's and another's, short and wrapped, wide and narrow, its time pressed, at 1.3" {
  for c in said_cases() {
    for w in [760.0, 390.0] {
      let at = "\{c.0} at \{w}"
      let t = said_new_row(w, fn() { c.1 })
      t.run_for(@ui.move_most_ms)
      let faults = said_audit(t, if c.0.contains("long") { 1 } else { 0 })
      assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    }
  }
  // its time pressed: when it was
  for mine in [true, false] {
    absolute_times.set(false)
    let t = said_new_row(760.0, fn() { said_msg(mine~) })
    t.run_for(@ui.move_most_ms)
    t.tap_text("2 分钟前")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("2026-11-11 21:06") is Some(_), msg="mine \{mine}")
    absolute_times.set(false)
  }
  // the words at 1.3, narrow
  for mine in [true, false] {
    let t = said_new_row(390.0, fn() { said_msg(mine~, long=true) })
    t.set_font_scale(1.3)
    t.run_for(@ui.move_most_ms)
    let faults = said_audit(t, 1)
    assert_true(faults.is_empty(), msg=faults.join(" | "))
  }
}

///|
test "the words found are drawn by person_words_node" {
  let m = said_msg(long=true)
  let found = ["签名", "顺序"]
  let t = said_new(760.0, fn(f, _, _) { person_words_node(f, fn() { m }, found=fn() { found }) |> ignore })
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("签名") is Some(_))
  assert_true(t.find("顺序") is Some(_))
}

///|
test "the viewer's words in their bubble at the column's end, as wide as the composer sets them at most; the list narrowed, at once as wide as it sets them then" {
  let now = @signals.signal(760.0)
  let t = said_new_row(760.0, fn() { said_msg(mine=true, long=true) }, width_now=now)
  t.run_for(@ui.move_most_ms)
  // (its ground: the neutral opaque bubble round its words, a solid rect)
  let bubble_of = fn(t : @ui.Tester) {
    let (wx, wy, _, _) = t.rect_of("安装包签名已经核对完了，发布说明在").unwrap()
    let glass_hit = t
      .drawn_glass()
      .filter(fn(g) { g.4 == 6 && g.0 < wx && g.1 < wy && g.0 + g.2 > wx && g.1 + g.3 > wy })
      .iter()
      .fold(
        init=None,
        fn(a : (Double, Double, Double, Double, Int64)?, g) {
          match a {
            Some(b) if b.2 * b.3 <= g.2 * g.3 => a
            _ => Some((g.0, g.1, g.2, g.3, g.5.to_int64()))
          }
        },
      )
    match glass_hit {
      Some(b) => b
      None =>
        t
        .drawn_rects()
        .filter(fn(r) { r.4 != 0L && r.0 < wx && r.1 < wy && r.0 + r.2 > wx && r.1 + r.3 > wy })
        .iter()
        .fold(
          init=None,
          fn(a : (Double, Double, Double, Double, Int64)?, r) {
            match a {
              Some(b) if b.2 * b.3 <= r.2 * r.3 => a
              _ => Some(r)
            }
          },
        )
        .unwrap()
    }
  }
  let b = bubble_of(t)
  assert_true(b.2 <= mine_most_of(760.0) + 0.5, msg="\{Repr(b)}")
  assert_true((b.0 + b.2 - (760.0 - row_side(760.0))).abs() < 0.5, msg="at the column's end: \{Repr(b)}")
  // (its time under it, at its end too)
  let (tx, ty, tw, _) = t.rect_of("2 分钟前").unwrap()
  assert_true(ty > b.1 + b.3 && (tx + tw - (b.0 + b.2)).abs() < 1.0, msg="\{Repr((tx, ty, tw))} \{Repr(b)}")
  // narrowed: drawn so in the frame it is, as one made so
  now.set(390.0)
  t.resize(390.0, 320.0)
  let turned = head_drawn(t)
  let made = said_new_row(390.0, fn() { said_msg(mine=true, long=true) })
  made.run_for(@ui.move_most_ms)
  assert_eq(turned, head_drawn(made))
  let faults = said_audit(made, 1)
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "the viewer's time goes once their next message follows it, making its way; and comes back as it does not" {
  let followed = @signals.signal(false)
  let t = said_new_row(760.0, fn() { said_msg(mine=true, followed=followed.get()) })
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("2 分钟前") is Some(_))
  followed.set(true)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("2 分钟前") is None)
  let gone = said_new_row(760.0, fn() { said_msg(mine=true, followed=true) })
  gone.run_for(@ui.move_most_ms)
  let was = head_drawn(gone)
  followed.set(false)
  let t2 = said_new_row(760.0, fn() { said_msg(mine=true, followed=followed.get()) })
  t2.run_for(@ui.move_most_ms)
  assert_true(t2.find("2 分钟前") is Some(_))
  followed.set(true)
  t2.run_for(@ui.move_most_ms)
  assert_eq(head_drawn(t2), was)
  let faults = said_audit(t2, 0)
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "a link in what a person wrote opens where it leads tapped; right clicked, its menu; the words beside it, neither" {
  @sf.presenters_reset()
  for mine in [true, false] {
    let t = said_new_row(760.0, fn() { said_msg(mine~, long=true) })
    t.run_for(@ui.move_most_ms)
    let (x, y) = said_piece(t, "https://example.com")
    t.tap(x, y)
    t.draw()
    assert_eq(t.opened(), [said_link], msg="mine \{mine}")
    t.right_click(x, y)
    t.draw()
    assert_true(@sf.presenting(), msg="mine \{mine}: its menu")
    @sf.close_all_presented()
    t.draw()
    assert_false(@sf.presenting())
    let (x, y) = said_piece(t, "安装包签名")
    t.right_click(x, y)
    t.draw()
    assert_false(@sf.presenting(), msg="mine \{mine}: the words beside it")
    let faults = said_audit(t, 1)
    assert_true(faults.is_empty(), msg="mine \{mine}: " + faults.join(" | "))
  }
  @sf.presenters_reset()
}

///|
test "someone else's: their picture out in the margin before the name, the time after it, the words under them; the row found by its key" {
  let made : Ref[MessageRowNode?] = Ref(None)
  let t = said_new_row(760.0, fn() { said_msg(long=true) }, made~)
  t.run_for(@ui.move_most_ms)
  let (nx, ny, _, _) = t.rect_of("Ana").unwrap()
  let (tx, ty, _, _) = t.rect_of("2 分钟前").unwrap()
  let (wx, wy, _, _) = t.rect_of("安装包签名已经核对完了，发布说明在").unwrap()
  assert_true(nx < tx && (ty - ny).abs() < 4.0 && wy > ny && wx < tx, msg="\{Repr((nx, ny, tx, ty, wx, wy))}")
  let picture = t.drawn_rects().filter(fn(r) { r.2 == 18.0 && r.3 == 18.0 })
  assert_true(picture.length() == 1 && picture[0].0 + picture[0].2 <= nx, msg="\{Repr(picture)}")
  guard made.val is Some(row) else { fail("no row") }
  assert_eq((row.key)(), "m:ts5")
  assert_true(row.node.alive())
  let faults = said_audit(t, 1)
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}


///|
/// What the fixture's message offers of itself (MessageShare): its key, a link, its words; its turn shared counted in
/// `went`.
fn said_share(m : Message, went : Ref[Int]) -> MessageShare {
  { key: fn() { "m:ts5" }, link: fn() { "https://app.still.fail/m/5" }, words: fn() { m.text }, go: fn() { went.val += 1 } }
}

///|
/// Where a Tester has the ⋯ of a message (its button, as a screen reader is told it: none while it is not shown).
fn said_more(t : @ui.Tester) -> (Double, Double, Double, Double)? {
  t.query(Button, label=@sf.t("web-main.menu.more")).map(fn(s) { s.rect })
}

///|
test "someone else's offering itself: its ⋯ at the head's end shown under the pointer alone, wide and narrow" {
  for w in [760.0, 390.0] {
    for long in [false, true] {
      let m = said_msg(long~)
      let at = "\{w} long \{long}"
      let t = said_new_row(w, fn() { m }, share=Some(said_share(m, Ref(0))))
      t.run_for(@ui.move_most_ms)
      assert_true(said_more(t) is None, msg=at + ": its ⋯ not under the pointer")
      let (wx, wy) = said_piece(t, if long { "安装包签名" } else { "好，就这么办" })
      t.move_to(wx, wy)
      t.run_for(@ui.move_most_ms)
      assert_true(said_more(t) is Some(_), msg=at + ": its ⋯ under the pointer")
      let faults = said_audit(t, if long { 1 } else { 0 })
      assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    }
  }
  @sf.presenters_reset()
}

///|
test "its ⋯ opens the message's menu beside it, the row saying so; closed with the pointer gone, the ⋯ goes and nothing has the focus" {
  @sf.presenters_reset()
  let m = said_msg()
  let went = Ref(0)
  let made : Ref[MessageRowNode?] = Ref(None)
  let t = said_new_row(760.0, fn() { m }, share=Some(said_share(m, went)), made~)
  t.run_for(@ui.move_most_ms)
  guard made.val is Some(row) else { fail("no row") }
  assert_false((row.menu_on)())
  let (wx, wy) = said_piece(t, "好，就这么办")
  t.move_to(wx, wy)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label=@sf.t("web-main.menu.more"))
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.presenting())
  assert_true((row.menu_on)())
  // (its items: its words, its link, its turn)
  assert_true(t.find(@sf.t("web-main.chat.copyMessage")) is Some(_))
  assert_true(t.find(@sf.t("web-main.chat.copyMessageLink")) is Some(_))
  assert_true(t.find(@sf.t("web-main.chat.selectMessages")) is Some(_))
  // (the pointer off the row, the menu open: its ⋯ still there)
  t.move_to(5.0, 300.0)
  t.run_for(@ui.move_most_ms)
  // (what is under a modal menu is hidden from a screen reader: its ⋯ is there as the row says its menu open)
  assert_true((row.menu_on)())
  t.key(@ui.key_escape)
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.presenting())
  assert_false((row.menu_on)())
  assert_true(said_more(t) is None)
  // (its menu opened by the pointer, nothing had the focus: none has it as it closes, none left on a ⋯ gone)
  assert_true(t.focused() is None, msg="\{Repr(t.focused().map(fn(s) { s.label }))}")
  // chosen: its turn shared
  t.move_to(wx, wy)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label=@sf.t("web-main.menu.more"))
  t.run_for(@ui.move_most_ms)
  t.tap_text(@sf.t("web-main.chat.selectMessages"))
  t.run_for(@ui.move_most_ms)
  assert_eq(went.val, 1)
  assert_false((row.menu_on)())
  @sf.presenters_reset()
  @sfbase.pick_reset()
}

///|
test "right clicked, someone else's offers itself to the window's menu, at the click, as the old one did" {
  @sfbase.pick_reset()
  let m = said_msg()
  let t = said_new_row(760.0, fn() { m }, share=Some(said_share(m, Ref(0))))
  t.run_for(@ui.move_most_ms)
  let (x, y) = said_piece(t, "好，就这么办")
  t.right_click(x, y)
  t.draw()
  match @sfbase.share_offered.get() {
    Some((ox, oy, _, link, words, key)) => {
      assert_eq((ox, oy), (x, y))
      assert_eq((link, words, key), ("https://app.still.fail/m/5", m.text, "m:ts5"))
    }
    None => fail("nothing offered")
  }
  @sfbase.pick_reset()
}

///|
/// A right click on its name or its time (each pressed, neither with a menu of its own) asks outward to the first that
/// holds it and says on_menu (mbui's Tree::asked_at): the row, as the old view's row offered it there.
test "right clicked on its name or its time, the row's offer: the window's tree asks out to the first that holds it and has one" {
  for words in ["Ana", "2 分钟前"] {
    @sfbase.pick_reset()
    let m = said_msg(from=said_chat)
    let t = said_new_row(760.0, fn() { m }, share=Some(said_share(m, Ref(0))))
    t.run_for(@ui.move_most_ms)
    let (x, y) = t.find(words).unwrap()
    t.right_click(x, y)
    t.draw()
    assert_true(@sfbase.share_offered.get() is Some(_), msg=words)
  }
  @sfbase.pick_reset()
}

///|
test "under the viewer's message, its time gives way to the runtime it waits for, then to its agents yet to take it, then back, one in the other's place" {
  let state = @signals.signal(("", false))
  let t = said_new_row(760.0, fn() {
    let (blocked, waiting) = state.get()
    said_msg(mine=true, blocked~, waiting~)
  })
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("2 分钟前") is Some(_))
  // (each step's: what the row drew once the way was over, read before another Tester is made)
  let steps = [("missing", false), ("installed", true), ("", false)]
  let turned : Array[String] = []
  for step in steps {
    state.set(step)
    t.run_for(@ui.move_most_ms)
    turned.push(head_drawn(t))
    let faults = said_audit(t, 0)
    assert_true(faults.is_empty(), msg="\{Repr(step)}: " + faults.join(" | "))
  }
  for i, step in steps {
    let (blocked, waiting) = step
    let made = said_new_row(760.0, fn() { said_msg(mine=true, blocked~, waiting~) })
    made.run_for(@ui.move_most_ms)
    assert_eq(turned[i], head_drawn(made), msg="\{Repr(step)}")
  }
}

///|
test "a name pressed shorter than a press's room stands compactly with its time msg_head_gap after it: a keyboard and mouse's, a finger's" {
  let msg_head_gap = 6.0
  for platform in [0, 2] {
    let t = said_new_row(760.0, fn() { said_msg(from=said_chat) }, platform~)
    t.run_for(@ui.move_most_ms)
    let (nx, _, nw, _) = t.rect_of("Ana").unwrap()
    let (tx, _, _, _) = t.rect_of("2 分钟前").unwrap()
    assert_true((tx - (nx + nw + msg_head_gap)).abs() < 0.5, msg="platform \{platform}: \{Repr((nx, nw, tx))}")
    let faults = said_audit(t, 0)
    assert_true(faults.is_empty(), msg="platform \{platform}: " + faults.join(" | "))
  }
  // (not pressed: as it was, the time its gap after it)
  let t = said_new_row(760.0, fn() { said_msg() })
  t.run_for(@ui.move_most_ms)
  let (nx, _, nw, _) = t.rect_of("Ana").unwrap()
  let (tx, _, _, _) = t.rect_of("2 分钟前").unwrap()
  assert_true((tx - (nx + nw + msg_head_gap)).abs() < 0.5, msg="\{Repr((nx, nw, tx))}")
}

///|
/// One of the fixture's messages (said_msg's: the viewer's where `mine`) with files `names` (none a picture: their cards).
fn said_with_files(mine : Bool, names : Array[String]) -> Message {
  {
    ..said_msg(mine~),
    attachments: names.map(fn(n) {
      @sfbase.attachment_of({
        "name": Json::string(n),
        "path": Json::string("/w/uploads/" + n),
        "size": Json::number(12345.0),
      })
    }),
  }
}

///|
test "what a person wrote with files, made once as nodes: the viewer's between what it quotes and its words, another's under their words, wide and narrow" {
  for mine in [true, false] {
    for w in [760.0, 390.0] {
      let at = "\{if mine { "mine" } else { "ana" }} at \{w}"
      let m = said_with_files(mine, ["notes.pdf", "release.zip"])
      let t = said_new_row(w, fn() { m })
      t.run_for(@ui.move_most_ms)
      let now = head_drawn(t)
      // (a file's card says its name's stem and its kind apart: message_file_card_node's)
      assert_true(now.contains("notes@") && now.contains(".pdf@"), msg=at + ": draws its file")
      let faults = said_audit(t, 0)
      assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    }
  }
}

///|
test "what is sent from here flies as long as it is far up to flight_desk_ms, after its delay where it has one" {
  for far in [40.0, 120.0, 200.0, 420.0, 900.0] {
    let (ms, along) = (sent_part_flight.way)(far)
    assert_eq(ms, @sf.dmin(@sfbase.flight_way_ms(true, far), @sfbase.flight_desk_ms), msg="\{far} points")
    assert_eq(along(ms), 1.0, msg="\{far} points: at its end")
    // (a new chat's first words on 窄排法: as long again as their delay, still till it is out)
    let (late, along_late) = ((sent_flight(@sfbase.flight_carry_after_ms)).way)(far)
    assert_eq(late, ms + @sfbase.flight_carry_after_ms, msg="\{far} points, set out late")
    assert_eq(along_late(@sfbase.flight_carry_after_ms), 0.0, msg="\{far} points: still till it sets out")
  }
  assert_true((sent_part_flight.way)(40.0).0 < @sfbase.flight_desk_ms)
  // (going nowhere: none)
  assert_eq((sent_part_flight.way)(0.2).0, 0.0)
}

///|
test "mine_said_node pure text emits an opaque neutral bubble with tail when unfollowed and no tail when followed" {
  for followed in [false, true] {
    let t = said_new_row(760.0, fn() { said_msg(mine=true, followed~) })
    t.run_for(@ui.move_most_ms)
    assert_eq(t.drawn_glass().length(), 0, msg="followed=\{followed}: no glass")
    let liq = mine_grounds(t)
    assert_eq(liq.length(), 1, msg="followed=\{followed}: expected 1 opaque bubble")
    assert_eq(liq[0].4, if followed { 0.0 } else { -1.0 }, msg="followed=\{followed}: tail slot 23")
    let faults = said_audit(t, 0)
    assert_true(faults.is_empty(), msg="followed=\{followed}: " + faults.join(" | "))
  }
}

///|
test "the viewer's bubble in the colour theme's hue: still.fail's orange's warm grey as it was, 蓝色's a cool grey as light, at once as it is chosen; 背景着色 off, a grey" {
  let t = said_new_row(760.0, fn() { said_msg(mine=true) })
  t.run_for(@ui.move_most_ms)
  let drawn = fn(c : Int64) { t.drawn_rects().filter(fn(r) { r.4 == c }).length() }
  let one_in = fn(c : Int64, what : String) raise {
    assert_eq(@glass.neutral_bubble_glass(outgoing=true).solid, c, msg=what)
    assert_eq(mine_grounds(t).length(), 1, msg=what + ": the bubble drawn in it")
  }
  one_in(0xEAE8E4FFL, "orange by day")
  @sf.set_accent("blue")
  t.draw()
  one_in(0xE4E9F1FFL, "blue by day")
  assert_eq(drawn(0xEAE8E4FFL), 0, msg="no warm bubble left")
  let (r, g, b) = (0xE4L, 0xE9L, 0xF1L)
  assert_true(b > g && g > r, msg="cool")
  // (the words on it read as on the orange's: as light)
  let faults = said_audit(t, 0)
  assert_true(faults.is_empty(), msg=faults.join(" | "))
  @sf.set_dark(Some(true))
  t.draw()
  one_in(0x262A32FFL, "blue by night")
  @sf.set_ground_tint(false)
  t.draw()
  one_in(0x2A2A2AFFL, "blue by night, untinted")
  @sf.set_dark(Some(false))
  t.draw()
  one_in(0xE8E8E8FFL, "blue by day, untinted")
  @sf.set_ground_tint(true)
  @sf.set_accent("")
  t.draw()
  one_in(0xEAE8E4FFL, "orange again")
  @sf.set_dark(Some(true))
  t.draw()
  one_in(0x292A2EFFL, "orange by night as it was")
  @sf.set_dark(None)
}

///|
test "mine_said_node embeds single plain-text non-pin quote inside unified bubble with inline quote style" {
  let m : Message = {
    ..said_msg(mine=true),
    quotes: [{ author: "Ana", text: "先把签名核对一遍", comment: "", ts: "ts2", role: "person", file: "" }],
  }
  let t = said_new_row(760.0, fn() { m })
  t.run_for(@ui.move_most_ms)
  let liq = mine_grounds(t)
  assert_eq(liq.length(), 1, msg="must emit single opaque bubble")
  let b = liq[0]
  let (qx, qy, _, qh) = t.rect_of("Ana：先把签名核对一遍").unwrap()
  let (wx, wy, _, _) = t.rect_of("好，就这么办").unwrap()
  // inline quote text ("Ana：...") and reply text both live inside the same bubble
  assert_true(qx > b.0 && qy > b.1 && qx < b.0 + b.2 && qy + qh < wy && wy < b.1 + b.3, msg="\{Repr((b, (qx, qy, qh), (wx, wy)))}")
  let faults = said_audit(t, 0)
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "mine_said_node embeds single non-media file inside unified bubble" {
  let m = said_with_files(true, ["report.pdf"])
  let t = said_new_row(760.0, fn() { m })
  t.run_for(@ui.move_most_ms)
  let liq = mine_grounds(t)
  assert_eq(liq.length(), 1, msg="must emit single opaque bubble")
  let b = liq[0]
  let (fx, fy, _, _) = t.rect_of("report").unwrap()
  let (wx, wy, _, _) = t.rect_of("好，就这么办").unwrap()
  assert_true(fx > b.0 && fy > b.1 && fx < b.0 + b.2 && fy < wy && wy < b.1 + b.3, msg="\{Repr((b, (fx, fy), (wx, wy)))}")
  let faults = said_audit(t, 0)
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "mine_said_node keeps non-eligible attachments and quotes outside the bubble" {
  // 1. two files -> stay outside bubble
  let two_files = said_with_files(true, ["notes.pdf", "release.zip"])
  let t1 = said_new_row(760.0, fn() { two_files })
  t1.run_for(@ui.move_most_ms)
  let b1 = mine_grounds(t1)[0]
  let (_, fy1, _, fh1) = t1.rect_of("notes").unwrap()
  assert_true(fy1 + fh1 <= b1.1 + 1.0, msg="two files must stay above bubble: \{Repr((fy1, fh1, b1))}")
  assert_true(said_audit(t1, 0).is_empty())

  // 2. two quotes -> stay outside bubble
  let two_quotes : Message = {
    ..said_msg(mine=true),
    quotes: [
      { author: "Ana", text: "第一条引用", comment: "", ts: "ts1", role: "person", file: "" },
      { author: "Bo", text: "第二条引用", comment: "", ts: "ts2", role: "person", file: "" },
    ],
  }
  let t2 = said_new_row(760.0, fn() { two_quotes })
  t2.run_for(@ui.move_most_ms)
  let b2 = mine_grounds(t2)[0]
  let (_, qy2, _, qh2) = t2.rect_of("第一条引用").unwrap()
  assert_true(qy2 + qh2 <= b2.1 + 1.0, msg="two quotes must stay above bubble")
  assert_true(said_audit(t2, 0).is_empty())

  // 3. pin quote -> stays outside bubble
  let pin_quote : Message = {
    ..said_msg(mine=true),
    quotes: [{ author: "发布说明 · 标记 2", text: "第一行", comment: "", ts: "", role: "page", file: "" }],
  }
  let t3 = said_new_row(760.0, fn() { pin_quote })
  t3.run_for(@ui.move_most_ms)
  let b3 = mine_grounds(t3)[0]
  let (_, qy3, _, qh3) = t3.rect_of("第一行").unwrap()
  assert_true(qy3 + qh3 <= b3.1 + 1.0, msg="pin quote must stay above bubble")

  // 4. textless single file -> no bubble emitted
  let textless : Message = { ..said_with_files(true, ["report.pdf"]), text: "", words: None }
  let t4 = said_new_row(760.0, fn() { textless })
  t4.run_for(@ui.move_most_ms)
  assert_eq(mine_grounds(t4).length(), 0)
  assert_true(said_audit(t4, 0).is_empty())

  // 5. single file + pin quote (non-empty quotes) -> file stays outside bubble (P2-11)
  let file_and_pin : Message = {
    ..said_with_files(true, ["report.pdf"]),
    quotes: [{ author: "发布说明 · 标记 2", text: "第一行", comment: "", ts: "", role: "page", file: "" }],
  }
  let t5 = said_new_row(760.0, fn() { file_and_pin })
  t5.run_for(@ui.move_most_ms)
  let b5 = mine_grounds(t5)[0]
  let (_, fy5, _, fh5) = t5.rect_of("report").unwrap()
  assert_true(fy5 + fh5 <= b5.1 + 1.0, msg="file with external quote must stay outside bubble")
}

///|
test "mine_said_node embedded quote and file resize cleanly from 760 to 390" {
  let cases : Array[(String, Message)] = [
    ("quote", { ..said_msg(mine=true), quotes: [{ author: "Ana", text: "先把签名核对一遍", comment: "", ts: "ts2", role: "person", file: "" }] }),
    ("file", said_with_files(true, ["report.pdf"])),
  ]
  for c in cases {
    let now = @signals.signal(760.0)
    let t = said_new_row(760.0, fn() { c.1 }, width_now=now)
    t.run_for(@ui.move_most_ms)
    now.set(390.0)
    t.resize(390.0, 320.0)
    let turned = head_drawn(t)
    let made = said_new_row(390.0, fn() { c.1 })
    made.run_for(@ui.move_most_ms)
    assert_eq(turned, head_drawn(made), msg=c.0)
    let faults = said_audit(made, 0)
    assert_true(faults.is_empty(), msg="\{c.0}: " + faults.join(" | "))
  }
}

///|
test "mine_said_node bubble stays one tailed opaque rect on every glass material and under MBUI_GLASS=solid" {
  let t = said_new_row(760.0, fn() { said_msg(mine=true) })
  t.run_for(@ui.move_most_ms)
  let at_rest = mine_grounds(t)
  for named in [("frosted", @ui.GlassMaterial::Frosted), ("solid", Solid)] {
    @ui.set_glass_material(named.1)
    t.draw()
    assert_eq(t.drawn_glass().length(), 0, msg="\{named.0}: no glass")
    assert_eq(mine_grounds(t), at_rest, msg="\{named.0}: the same bubble as on liquid glass")
  }
  @ui.set_glass_material(Liquid)
  @ui.set_glass_solid(Some(true))
  t.draw()
  assert_eq(mine_grounds(t), at_rest, msg="MBUI_GLASS=solid: the same bubble")
  assert_eq(at_rest.length(), 1)
  assert_eq(at_rest[0].4, -1.0, msg="outgoing tail slot 23 == -1.0")
  let faults = said_audit(t, 0)
  @ui.set_glass_solid(None)
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "mine_said_node single outbox upload transitions to attachment without bubble geometry jump or duplicate card" {
  let uploading = @signals.signal(true)
  let up_entry : Outgoing = {
    ..out_entry("sending"),
    text: "好，就这么办",
    words: said_msg(mine=true).words,
    uploads: [("report.pdf", 2048, 1024)],
  }
  let sent_msg = said_with_files(true, ["report.pdf"])
  let t = said_new(760.0, fn(v, src, here) {
    mine_said_node(
      v,
      src,
      here,
      fn() { "o:o-1" },
      fn() { 0.0 },
      fn() { 0.0 },
      fn() { if uploading.get() { outgoing_row(up_entry) } else { sent_msg } },
      out=fn() { if uploading.get() { Some(up_entry) } else { None } },
    )
    |> ignore
  })
  t.run_for(@ui.move_most_ms)
  let b_before = mine_grounds(t)
  assert_eq(b_before.length(), 1, msg="uploading outbox must emit 1 bubble")
  let locs_before = t.locate("report")
  assert_eq(locs_before.length(), 1, msg="uploading file must appear once (embedded inside bubble)")
  let (_, ry0, _, rh0) = t.rect_of("report").unwrap()
  assert_true(ry0 >= b_before[0].1 && ry0 + rh0 <= b_before[0].1 + b_before[0].3, msg="uploading card must sit inside bubble")
  uploading.set(false)
  t.run_for(@ui.move_most_ms)
  let b_after = mine_grounds(t)
  assert_eq(b_after.length(), 1, msg="settled message must emit 1 bubble")
  let locs_after = t.locate("report")
  assert_eq(locs_after.length(), 1, msg="settled file must appear once (no duplicate card)")
  assert_true((b_after[0].3 - b_before[0].3).abs() <= 2.0, msg="bubble height must stay steady across upload->attachment transition: \{b_before[0].3} -> \{b_after[0].3}")
  let (_, ry1, _, rh1) = t.rect_of("report").unwrap()
  assert_true(ry1 >= b_after[0].1 && ry1 + rh1 <= b_after[0].1 + b_after[0].3, msg="settled file card must stay embedded inside bubble")
}

///|
test "mine_said_node keeps single file external via pic.file in share/publish picture mode" {
  let pic_file_called = Ref(false)
  let t = said_new(760.0, fn(v, src, here) {
    let pic_here : MessageNodeHere = {
      ..here,
      picture: Some({
        taking: true,
        file: fn(parent, _key, _a, draw) {
          pic_file_called.val = true
          draw(parent)
        },
        viz: fn(parent, _key, _a, draw) { draw(parent) },
      }),
    }
    mine_said_node(
      v,
      src,
      pic_here,
      fn() { "m:5" },
      fn() { 0.0 },
      fn() { 0.0 },
      fn() { said_with_files(true, ["report.pdf"]) },
    )
    |> ignore
  })
  t.run_for(@ui.move_most_ms)
  assert_true(pic_file_called.val, msg="publish/share mode must route single file through pic.file callback")
  let b = mine_grounds(t)[0]
  let (_, fy, _, fh) = t.rect_of("report").unwrap()
  assert_true(fy + fh <= b.1 + 1.0, msg="publish/share mode single file must stay external above bubble")
}

///|
test "sent_link_is_external excludes internal /w/.../screen|terminal|adb, /o/..., and /chats/... links" {
  // External web links (including sites like Wikipedia whose paths contain /w/)
  assert_true(sent_link_is_external("https://example.com/docs"))
  assert_true(sent_link_is_external("http://example.com"))
  assert_true(sent_link_is_external("https://en.wikipedia.org/w/index.php?title=Test"))
  assert_true(sent_link_is_external("https://github.com/org/repo/pull/42"))
  // Internal still.fail links: chat, service, screen, terminal, adb
  assert_false(sent_link_is_external("https://app.still.fail/o/ws1/st1/s-c1"))
  assert_false(sent_link_is_external("https://app.still.fail/o/ws1/st1/s-c1?service=j-web"))
  assert_false(sent_link_is_external("https://app.still.fail/chats/s-c1"))
  assert_false(sent_link_is_external("https://app.still.fail/w/ws1/s/st1/chats/s-c1"))
  assert_false(sent_link_is_external("https://app.still.fail/w/ws1/s/st1/screen/desktop"))
  assert_false(sent_link_is_external("https://app.still.fail/w/ws1/s/st1/screen/desktop/"))
  assert_false(sent_link_is_external("https://app.still.fail/w/ws1/s/st1/terminal/term-1"))
  assert_false(sent_link_is_external("https://app.still.fail/w/ws1/s/st1/adb"))
  assert_false(sent_link_is_external("https://app.still.fail/w/ws1/s/st1/adb/"))
  // Non-http schemes
  assert_false(sent_link_is_external("mailto:test@example.com"))
  assert_false(sent_link_is_external("/w/ws1/s/st1/adb"))
}

///|
/// The viewer's bubbles drawn (x, y, w, h, tail slot 23): opaque rects 18 round in the neutral bubble's colour.
fn mine_grounds(t : @ui.Tester) -> Array[(Double, Double, Double, Double, Double)] {
  let ground = @glass.neutral_bubble_glass(outgoing=true).solid
  let insts = t.drawn_instances()
  t
  .drawn_rects()
  .filter(fn(r) { r.4 == ground })
  .filter_map(fn(r) {
    insts
    .iter()
    .find_first(fn(a) {
      a.length() > 23 && a[5] == 0.0 && a[4] == 18.0 && a[21] == 0.0 && a[22] == 0.0 && a[0] == r.0 && a[1] == r.1 && a[2] == r.2 && a[3] == r.3
    })
    .map(fn(a) { (a[0], a[1], a[2], a[3], a[23]) })
  })
}
