// A card closed by a press outside it stays closed until the pointer has left what it is of, whatever the pointer is
// said to be on as the press is let go; a card whose owner is parked (a page switched away from, kept) closes at once
// and opens on no timer meanwhile: nothing of it drawn over the page come in its place, at the window's corner where its
// parked anchor is placed nowhere.

///|
/// What a dismiss_rig made: its Tester; the card's hand; what the card's `pointed` says (as a caller whose pointer is
/// said late: a link's runs_links' `pointed`); the page shown ("a" the anchor's, "b" another, "a" kept while "b" shows).
struct DismissRig {
  t : @ui.Tester
  hand : Ref[HoverHand?]
  said : @signals.Signal[Bool]
  page : @signals.Signal[String]
}

///|
/// 甲 120 by 44 at (40, 40) on page "a" (kept while page "b" shows), its card's `pointed` what `said` says; a window
/// 800 by 500, a mouse's.
fn dismiss_rig() -> DismissRig {
  let t = @ui.Tester::new(fn(_c) {  }, w=800.0, h=500.0, platform=0)
  t.check_looks(false)
  let hand : Ref[HoverHand?] = Ref(None)
  let said = @signals.signal(false)
  let page = @signals.signal("a")
  @ui.set_view_app(fn(root) {
    let layer : Ref[@view.View?] = Ref(None)
    let tips = TipLayer::new(fn() { layer.val })
    root.box(fn(col) {
      col.padding(Is((40.0, 40.0, 0.0, 40.0))) |> ignore
      col.switch_kept(fn() { page.get() }, fn(p, which) {
        if which == "a" {
          p.box(fn(k) {
            k.width(Is(Some(120.0))).height(Is(Some(44.0))).says(Is(Some(@view.said(Text, label="甲")))) |> ignore
            hand.val = Some(hover_card_node(tips, k, fn(b) { hover_card_body(b, "甲", Map([])) }, pointed=fn() { said.get() }))
          })
          |> ignore
        } else {
          p.box(fn(w) { w.words(Is("乙页")) |> ignore }) |> ignore
        }
      })
    })
    |> ignore
    layer.val = Some(root.box(fn(l) { l.over(Is(true)).over_all(Is(true)) |> ignore }))
  })
  t.draw()
  { t, hand, said, page }
}

///|
fn DismissRig::open(self : DismissRig) -> Bool {
  match self.hand.val {
    Some(h) => @signals.untracked(h.open)
    None => false
  }
}

///|
/// Whether the card's words are drawn anywhere.
fn DismissRig::card_drawn(self : DismissRig) -> Bool {
  self.t.rect_of("甲的卡") is Some(_)
}

///|
test "a card closed by a press outside stays closed though its pointer is still said to be on what it is of; open again once the pointer has left it and come back" {
  let r = dismiss_rig()
  r.t.move_to(100.0, 62.0)
  r.said.set(true)
  r.t.run_for(hover_card_open_ms + hover_settled_ms)
  assert_true(r.open(), msg="rested on: open")
  // (a press far off, the pointer still said to be on 甲 as it goes down and as it is let go)
  r.t.move_to(hover_away.0, hover_away.1)
  r.t.press_at(hover_away.0, hover_away.1)
  assert_false(r.open(), msg="a press outside: closed at once")
  r.t.run_for(hover_short_ms)
  r.t.release(hover_away.0, hover_away.1)
  for i in 0..<8 {
    r.t.run_for(hover_card_open_ms / 4.0)
    assert_false(r.open() || r.card_drawn(), msg="let go, \{(i + 1).to_double() * hover_card_open_ms / 4.0} ms after: still closed")
  }
  // (the pointer off it and back: a rest on it opens it again)
  r.said.set(false)
  r.t.run_for(hover_short_ms)
  r.said.set(true)
  r.t.run_for(hover_card_open_ms + hover_settled_ms)
  assert_true(r.open() && r.card_drawn(), msg="rested on again: open")
  assert_eq(r.t.audit(), [])
}

///|
test "a card's owner parked while it is open (its page switched away from, kept): closed at once, nothing of it drawn over the page come in its place; back, it opens again as the pointer rests" {
  let r = dismiss_rig()
  r.t.move_to(100.0, 62.0)
  r.said.set(true)
  r.t.run_for(hover_card_open_ms + hover_settled_ms)
  assert_true(r.open() && r.card_drawn(), msg="open")
  r.page.set("b")
  r.t.draw()
  r.t.run_for(hover_card_out_ms + hover_short_ms)
  assert_false(r.open(), msg="its page parked: closed")
  for i in 0..<8 {
    r.t.run_for(hover_card_open_ms / 4.0)
    assert_false(r.open() || r.card_drawn(), msg="parked, \{i}: nothing of it drawn")
  }
  assert_true(r.t.rect_of("乙页") is Some(_))
  r.said.set(false)
  r.page.set("a")
  r.t.draw()
  r.t.run_for(hover_settled_ms)
  r.said.set(true)
  r.t.run_for(hover_card_open_ms + hover_settled_ms)
  assert_true(r.open() && r.card_drawn(), msg="back and rested on: open")
  assert_eq(r.t.audit(), [])
}

///|
test "a card waiting to open as its owner is parked opens on no timer while parked" {
  let r = dismiss_rig()
  r.t.move_to(100.0, 62.0)
  r.said.set(true)
  r.t.run_for(hover_card_open_ms / 2.0)
  assert_false(r.open(), msg="not yet")
  r.page.set("b")
  r.t.draw()
  for i in 0..<8 {
    r.t.run_for(hover_card_open_ms / 4.0)
    assert_false(r.open() || r.card_drawn(), msg="parked, \{i}: not opened")
  }
  assert_eq(r.t.audit(), [])
}
