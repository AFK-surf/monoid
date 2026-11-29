// View::each's `keeps` (each_kept.mbt): a row whose key leaves while it is kept is put by at rest and taken in again,
// the same nodes, in its order, as its key comes back; out of the tree meanwhile (not laid out, drawn, pressed, focused
// or read out), what it held while it read let go of and asked again as it wakes; let go as it is no more kept, and
// with the each.

///|
/// What one case holds: the items and the kept keys, the rows made by key (how many times) and their nodes, what each
/// row's press did, how often a binding of each row's ran, a value held while it is read and how often it was let go.
priv struct KeptCase {
  t : Tree
  items : @signals.Signal[Array[String]]
  keeps : @signals.Signal[Array[String]]
  here : @signals.Signal[Bool]
  made : Map[String, Int]
  nodes : Map[String, View]
  keys : Map[String, View]
  pressed : Map[String, Int]
  widths : Map[String, Int]
  width : @signals.Signal[Double]
  held : @signals.Signal[Int]
  unheld : Ref[Int]
  owned : Map[String, Int]
  out : Array[String]
}

///|
/// Rows 50 high down a column, one for each key of `items` (each its words, the held value with them; pressed, taken
/// the focus, read out as a button by its key; as wide as `width`, how often that is worked out counted; a box going
/// from 0 to 90 across as the clock goes from 0 to 300; a moment asked at 100), `keeps` kept, all of it in a show.
fn kept_case(items : Array[String], keeps : Array[String]) -> KeptCase {
  let items = @signals.signal(items, same=fn(a, b) { a == b })
  let keeps = @signals.signal(keeps, same=fn(a, b) { a == b })
  let here = @signals.signal(true, same=fn(a, b) { a == b })
  let made : Map[String, Int] = Map([])
  let nodes : Map[String, View] = Map([])
  let keys : Map[String, View] = Map([])
  let pressed : Map[String, Int] = Map([])
  let widths : Map[String, Int] = Map([])
  let owned : Map[String, Int] = Map([])
  let width = @signals.signal(200.0, same=fn(a, b) { a == b })
  let held = @signals.signal(0, same=fn(a, b) { a == b })
  let unheld = Ref(0)
  held.on_unwatched(fn() { unheld.val += 1 })
  let out : Array[String] = []
  let t = Tree::new(fn(root) {
    root.show(fn() { here.get() }, fn(col) {
      col.each(
        fn() { items.get() },
        fn(k) { k },
        fn(r, item) {
          let k = item.untracked()
          made[k] = made.get(k).unwrap_or(0) + 1
          nodes[k] = r
          r.owns(fn() { owned[k] = owned.get(k).unwrap_or(0) + 1 }) |> ignore
          r.at_moment(100.0, fn() { out.push("\{k} moment 100 at \{r.cause_at()}") }) |> ignore
          r.box(fn(b) {
            keys[k] = b
            b
            .height(Is(Some(40.0)))
            .width(By(fn() {
              widths[k] = widths.get(k).unwrap_or(0) + 1
              Some(width.get())
            }))
            .words(By(fn() { "\{item.get()} held \{held.get()}" }))
            .on_press(fn() { pressed[k] = pressed.get(k).unwrap_or(0) + 1 })
            .focusable(Is(true))
            .says(Is(Some(said(Button, label=k))))
            |> ignore
          })
          |> ignore
          r.box(fn(m) {
            m
            .width(Is(Some(30.0)))
            .height(Is(Some(10.0)))
            .words(Is("\{k}~"))
            .offset(By(fn() {
              let d = m.drawn_while(fn(at) { at < 300.0 })
              if d == @double.infinity {
                (90.0, 0.0)
              } else {
                (d * 0.3, 0.0)
              }
            }))
            |> ignore
          })
          |> ignore
        },
        keeps=fn() { keeps.get() },
      )
    })
  })
  { t, items, keeps, here, made, nodes, keys, pressed, widths, width, held, unheld, owned, out }
}

///|
fn KeptCase::frame(self : KeptCase, at : Double) -> Unit {
  self.t.at(at)
  self.t.frame(390.0, 844.0, now=at) |> ignore
}

///|
/// Each row's words drawn now, top to bottom, with where (y).
fn KeptCase::rows(self : KeptCase) -> Array[(String, Double)] {
  self.t.drawn().filter(fn(d) { d.words.contains(" held ") }).map(fn(d) { (d.words, d.y) })
}

///|
/// Whether key `k`'s row is drawn, focused, read out (any node of it).
fn KeptCase::seen(self : KeptCase, k : String) -> (Bool, Bool, Bool) {
  let r = self.nodes[k]
  let mine = fn(id : NodeId) { r.alive() && self.t.holds(r.id(), id) }
  let drawn = self.t.drawn().iter().any(fn(d) { mine(d.id) })
  let focused = match self.t.focused_now().0 {
    Some(f) => mine(f)
    None => false
  }
  let read_out = self.t.said_order().iter().any(fn(s) { mine(s.id) })
  (drawn, focused, read_out)
}

///|
test "a row kept as its key leaves is put by and taken in again: the same node, there at once, in its order among the others" {
  let c = kept_case(["a", "b", "c"], ["b"])
  c.frame(0.0)
  let b = c.nodes["b"]
  assert_eq(c.rows(), [("a held 0", 0.0), ("b held 0", 50.0), ("c held 0", 100.0)])
  c.items.set(["a", "c"])
  c.frame(1000.0)
  // (put by: held by no node, alive; what was after it in its place at once, no way closing)
  assert_eq(c.rows(), [("a held 0", 0.0), ("c held 0", 50.0)])
  assert_true(b.alive())
  assert_eq(c.t.nodes[b.at].parent, -1)
  // (back, after the others: the same node, made once, there whole at once)
  c.items.set(["a", "c", "b"])
  c.frame(2000.0)
  assert_eq(c.rows(), [("a held 0", 0.0), ("c held 0", 50.0), ("b held 0", 100.0)])
  assert_true(physical_equal(c.nodes["b"], b))
  assert_eq(c.made, Map([("a", 1), ("b", 1), ("c", 1)]))
  // (put by again, then back among them, first)
  c.items.set(["a", "c"])
  c.frame(3000.0)
  c.items.set(["b", "a", "c"])
  c.frame(3016.0)
  assert_eq(c.rows(), [("b held 0", 0.0), ("a held 0", 50.0), ("c held 0", 100.0)])
  assert_eq(c.made["b"], 1)
  assert_eq(c.owned.get("b"), None)
}

///|
test "a row put by is not laid out, drawn, pressed, focused or read out, and what it held while it read is let go of and asked again as it wakes" {
  let c = kept_case(["a", "b"], ["b"])
  c.frame(0.0)
  ignore(c.t.focus_to(Some(c.keys["b"].id())))
  c.frame(16.0)
  assert_eq(c.seen("b"), (true, true, true))
  assert_true(c.t.takes_keys(c.keys["b"].id()))
  assert_true(c.t.press(10.0, 70.0))
  assert_eq(c.pressed.get("b"), Some(1))
  assert_eq((c.held.watched(), c.unheld.val), (true, 0))
  let widths = c.widths["b"]
  c.items.set(["a"])
  c.frame(1000.0)
  // (out of the tree: nothing of it drawn, the focus let go, nothing read out, nothing pressed where it was)
  assert_eq(c.seen("b"), (false, false, false))
  assert_eq(c.t.focused_now().0, None)
  // (what Tab, what gives the focus and what gives it back ask: no for what is put by)
  assert_false(c.t.takes_keys(c.keys["b"].id()))
  assert_false(c.t.press(10.0, 70.0))
  assert_eq(c.pressed.get("b"), Some(1))
  // (what it held while it read let go of; another row still reads it: held for that one)
  assert_eq(c.unheld.val, 0)
  // (what it binds changed as it rests: nothing worked out)
  c.width.set(150.0)
  c.held.set(7)
  c.frame(1100.0)
  assert_eq(c.widths["b"], widths)
  // (back: worked out anew as it wakes, as it is now; the focus not given back)
  c.items.set(["a", "b"])
  c.frame(2000.0)
  assert_eq(c.rows(), [("a held 7", 0.0), ("b held 7", 50.0)])
  assert_eq(c.widths["b"], widths + 1)
  assert_eq(c.seen("b"), (true, false, true))
  assert_true(c.t.takes_keys(c.keys["b"].id()))
  assert_true(c.t.press(10.0, 70.0))
  assert_eq(c.pressed.get("b"), Some(2))
}

///|
test "a row put by lets go of what it alone held while it read, and asks it again as it wakes" {
  let c = kept_case(["b"], ["b"])
  c.frame(0.0)
  assert_eq((c.held.watched(), c.unheld.val), (true, 0))
  c.items.set([])
  c.frame(1000.0)
  assert_eq((c.held.watched(), c.unheld.val), (false, 1))
  c.held.set(3)
  c.frame(1100.0)
  assert_eq((c.held.watched(), c.unheld.val), (false, 1))
  c.items.set(["b"])
  c.frame(2000.0)
  assert_eq((c.held.watched(), c.unheld.val), (true, 1))
  assert_eq(c.rows(), [("b held 3", 0.0)])
}

///|
test "a row put by is let go as its key is no more kept, and with the each; one let go so is made anew as its key comes" {
  let c = kept_case(["a", "b"], ["b"])
  c.frame(0.0)
  let b = c.nodes["b"]
  c.items.set(["a"])
  c.frame(1000.0)
  assert_true(b.alive())
  c.keeps.set([])
  c.frame(1100.0)
  assert_false(b.alive())
  assert_eq(c.owned.get("b"), Some(1))
  // (its key again: a row made anew)
  c.items.set(["a", "b"])
  c.frame(2000.0)
  assert_eq(c.made["b"], 2)
  assert_false(physical_equal(c.nodes["b"], b))
  // (put by again, then the each let go: what it put by let go with it)
  c.keeps.set(["b"])
  c.frame(2100.0)
  let b2 = c.nodes["b"]
  c.items.set(["a"])
  c.frame(3000.0)
  assert_true(b2.alive())
  c.here.set(false)
  c.frame(4000.0)
  assert_false(b2.alive())
  assert_eq(c.owned.get("b"), Some(2))
  assert_eq(c.owned.get("a"), Some(1))
}

///|
test "a row put by and taken in within its way shows that way where the clock has it, its moment come due as it rested" {
  let c = kept_case(["b"], ["b"])
  c.frame(0.0)
  let way_x = fn() {
    match c.t.drawn().iter().find_first(fn(d) { d.words == "b~" }) {
      Some(d) => d.x
      None => -1.0
    }
  }
  c.frame(10.0)
  assert_eq(way_x(), 3.0)
  assert_true(c.t.clock_read(), msg="its way followed as it goes")
  c.items.set([])
  c.frame(50.0)
  assert_eq(way_x(), -1.0)
  // (put by mid-way: nothing drawn by the clock, so the tree is not moving for it)
  assert_false(c.t.clock_read(), msg="nothing follows the clock for a row put by")
  c.frame(110.0)
  c.frame(130.0)
  // (its moment done at its own moment as it rested)
  assert_eq(c.out, ["b moment 100 at 100"])
  // (back at 200: where its way is at 200, not where it was put by)
  c.t.event(200.0, fn() { c.items.set(["b"]) })
  c.frame(200.0)
  assert_eq(way_x(), 60.0)
  assert_true(c.t.clock_read(), msg="followed again as it is taken back within its way")
  c.frame(400.0)
  assert_eq(way_x(), 90.0)
}

///|
test "parked branch with lays_out_alone child after laid_nowhere wakes with every drawn node placed as laid out" {
  let now = Ref(0.0)
  let nowhere = @signals.signal(false)
  let active = @signals.signal("a")
  let child_h = @signals.signal(40.0)
  let alone_node : Ref[View?] = Ref(None)
  let tree = Tree::new(
    fn(root) {
      root.box(fn(cut) {
        cut.width(Is(Some(248.0))).height(Is(Some(400.0))).laid_nowhere(By(fn() { nowhere.get() })) |> ignore
        cut.each(
          fn() { [active.get()] },
          fn(k) { k },
          keeps=fn() { ["a", "b"] },
          at_once=true,
          fn(slot, k) {
            let key = @signals.untracked(fn() { k.get() })
            if key == "a" {
              slot.box(fn(box) {
                box.width(Is(Some(248.0))).height(Is(Some(49.0))).lays_out_alone() |> ignore
                alone_node.val = Some(box)
                box.box(fn(inner) {
                  inner.width(Is(Some(248.0))).height(By(fn() { Some(child_h.get()) })).words(Is("row")) |> ignore
                })
                |> ignore
              })
              |> ignore
            } else {
              slot.box(fn(other) {
                other.width(Is(Some(248.0))).height(Is(Some(49.0))).words(Is("other")) |> ignore
              })
              |> ignore
            }
          },
        )
      })
      |> ignore
    },
    time=fn() { now.val },
  )
  // 1. Initial visible frame
  tree.frame(300.0, 400.0) |> ignore
  // 2. Hide container via laid_nowhere (forget clears flex cache and walk zeroes lw/lh)
  nowhere.set(true)
  now.val = 16.0
  tree.frame(300.0, 400.0) |> ignore
  // 3. Park branch "a" and mark its alone child dirty while parked; run a frame
  active.set("b")
  child_h.set(49.0)
  if alone_node.val is Some(a) {
    tree.layout_marked_at(a.at)
  }
  now.val = 32.0
  tree.frame(300.0, 400.0) |> ignore
  // 4. Show container again and wake branch "a"
  nowhere.set(false)
  active.set("a")
  now.val = 48.0
  tree.frame(300.0, 400.0) |> ignore
  let drawn = tree.drawn()
  assert_true(drawn.length() > 0)
  for d in drawn {
    match tree.placed_against_laid(d.id) {
      Some((placed, pw, ph, lw, lh)) => {
        assert_true(placed, msg="node \{d.id.at} not placed")
        assert_true((pw - lw).abs() <= 0.5 && (ph - lh).abs() <= 0.5, msg="node \{d.id.at} placed \{pw}x\{ph} vs laid \{lw}x\{lh}")
      }
      None => ()
    }
  }
}

///|
test "parked branch after measured_now (unwalked layout) wakes with every drawn node placed as laid out" {
  let now = Ref(0.0)
  let nowhere = @signals.signal(false)
  let active = @signals.signal("a")
  let alone_node : Ref[View?] = Ref(None)
  let inner_node : Ref[View?] = Ref(None)
  let tree = Tree::new(
    fn(root) {
      root.box(fn(cut) {
        cut.width(Is(Some(248.0))).height(Is(Some(400.0))).laid_nowhere(By(fn() { nowhere.get() })) |> ignore
        cut.each(
          fn() { [active.get()] },
          fn(k) { k },
          keeps=fn() { ["a", "b"] },
          at_once=true,
          fn(slot, k) {
            let key = @signals.untracked(fn() { k.get() })
            if key == "a" {
              slot.box(fn(box) {
                box.width(Is(Some(248.0))).height(Is(Some(49.0))).lays_out_alone() |> ignore
                alone_node.val = Some(box)
                box.box(fn(inner) {
                  inner.width(Is(Some(248.0))).height(Is(Some(49.0))).words(Is("row")) |> ignore
                  inner_node.val = Some(inner)
                })
                |> ignore
              })
              |> ignore
            } else {
              slot.box(fn(other) {
                other.width(Is(Some(248.0))).height(Is(Some(49.0))).words(Is("other")) |> ignore
              })
              |> ignore
            }
          },
        )
      })
      |> ignore
    },
    time=fn() { now.val },
  )
  // 1. Initial visible frame
  tree.frame(300.0, 400.0) |> ignore
  // 2. Hide container via laid_nowhere (forget clears flex cache and walk zeroes lw/lh)
  nowhere.set(true)
  now.val = 16.0
  tree.frame(300.0, 400.0) |> ignore
  // 3. Unhide container, force measured_now via laid_window_now() (computes 248x49 without walking),
  //    then park branch "a" before the next frame walks it.
  nowhere.set(false)
  let _ = alone_node.val.unwrap().laid_window_now()
  active.set("b")
  now.val = 32.0
  tree.frame(300.0, 400.0) |> ignore
  // 4. Wake branch "a" and draw a frame; alone_node and inner_node must be placed 248x49 (not 0x0).
  active.set("a")
  now.val = 48.0
  tree.frame(300.0, 400.0) |> ignore
  let drawn = tree.drawn()
  assert_true(drawn.length() > 0)
  for d in drawn {
    match tree.placed_against_laid(d.id) {
      Some((placed, pw, ph, lw, lh)) => {
        assert_true(placed, msg="node \{d.id.at} not placed")
        assert_true((pw - lw).abs() <= 0.5 && (ph - lh).abs() <= 0.5, msg="node \{d.id.at} placed \{pw}x\{ph} vs laid \{lw}x\{lh}")
      }
      None => ()
    }
  }
  match tree.placed_against_laid(inner_node.val.unwrap().id()) {
    Some((placed, pw, ph, lw, lh)) => {
      assert_true(placed && (pw - 248.0).abs() <= 0.5 && (ph - 49.0).abs() <= 0.5 && (lw - 248.0).abs() <= 0.5 && (lh - 49.0).abs() <= 0.5)
    }
    None => fail("inner node missing")
  }
}

///|
test "waking a kept branch settles scrolls_reused removals, reacts propagation, pick_kept, and first_told re-additions with zero row animations" {
  let active = @signals.signal("a", same=fn(a, b) { a == b })
  let rows = @signals.signal(["r1", "r2", "r3"], same=fn(a, b) { a == b })
  let after_wake = @signals.signal(0, same=fn(a, b) { a == b })
  let react_saw_answering : Ref[Bool?] = Ref(None)
  let post_wake_saw_answering : Ref[Bool?] = Ref(None)
  let now = Ref(0.0)
  let tree = Tree::new(
    fn(root) {
      root.box(fn(col) {
        col.width(Is(Some(260.0))).height(Is(Some(400.0))) |> ignore
        col.each(
          fn() { [active.get()] },
          fn(k) { k },
          keeps=fn() { ["a", "b"] },
          at_once=true,
          fn(slot, k) {
            slot.width(Is(Some(260.0))).height(Is(Some(400.0))) |> ignore
            if @signals.untracked(fn() { k.get() }) == "a" {
              slot.reacts(fn() { rows.get().length() }, at_start=false, fn(_) {
                react_saw_answering.val = Some(answering_now())
              })
              slot.reacts(fn() { after_wake.get() }, at_start=false, fn(_) {
                post_wake_saw_answering.val = Some(answering_now())
              })
              slot.scrolls_reused(
                Scroll::list(),
                fn() { rows.get() },
                shape=fn(_) { 0 },
                est=40.0,
                comes=fn(_) { true },
                goes=fn(_) { true },
                fn(b, key) {
                  b.width(Is(Some(260.0))).height(Is(Some(40.0))).words(By(fn() { key() })) |> ignore
                },
              )
              |> ignore
            } else {
              slot.box(fn(other) {
                other.width(Is(Some(260.0))).height(Is(Some(40.0))).words(Is("other")) |> ignore
              })
              |> ignore
            }
          },
        )
      })
      |> ignore
    },
    time=fn() { now.val },
  )
  // 1. Initial render on "a": all 3 rows laid out at rest.
  tree.at(0.0)
  tree.frame(260.0, 400.0, now=0.0) |> ignore
  let words_now = fn() { tree.drawn().filter(fn(d) { d.words != "" }).map(fn(d) { (d.words, d.y, d.h) }) }
  assert_eq(words_now(), [("r1", 0.0, 40.0), ("r2", 40.0, 40.0), ("r3", 80.0, 40.0)])

  // 2. Switch to "b" (parks "a"), and drop "r2" while parked (simulating SENSITIVE topic empty on wake).
  now.val = 100.0
  active.set("b")
  tree.at(100.0)
  tree.frame(260.0, 400.0, now=100.0) |> ignore
  rows.set(["r1", "r3"])

  // 3. Switch back to "a" inside at_cause (as a click event does) and also mutate a sibling signal in the same cause
  //    after waking: "r2" must vanish immediately with zero leave motion, and both reacts must observe answering_now() == true.
  react_saw_answering.val = None
  post_wake_saw_answering.val = None
  now.val = 200.0
  tree.at_cause(fn() {
    active.set("a")
    after_wake.set(1)
    true
  })
  tree.at(200.0)
  tree.frame(260.0, 400.0, now=200.0) |> ignore
  assert_eq(words_now(), [("r1", 0.0, 40.0), ("r3", 40.0, 40.0)])
  assert_eq(react_saw_answering.val, Some(true), msg="reacts inside woken kept branch must observe answering_now() == true")
  assert_eq(
    post_wake_saw_answering.val,
    Some(true),
    msg="reacts fired later in the same cause after wake must observe answering_now() == true via answer_holds",
  )
  assert_eq(tree.wake(), None, msg="waking parked branch must not start row leave animation: \{tree.wake_by()}")
  now.val = 216.0
  tree.at(216.0)
  assert_false(tree.frame(260.0, 400.0, now=216.0), msg="no follow-up animation frame after quiet wake")
  assert_true(!answer_marks_left(), msg="answer marks left set after wake")

  // 4. Live core delivers "r2" back in the middle via answering (@signals.first_told):
  //    "r2" must appear at full height (40pt) and "r3" at y=80 immediately on frame 0 with zero enter motion.
  now.val = 232.0
  answering(fn() { rows.set(["r1", "r2", "r3"]) })
  tree.at(232.0)
  tree.frame(260.0, 400.0, now=232.0) |> ignore
  assert_eq(words_now(), [("r1", 0.0, 40.0), ("r2", 40.0, 40.0), ("r3", 80.0, 40.0)])
  assert_eq(tree.wake(), None, msg="first_told re-addition must not start row enter animation: \{tree.wake_by()}")
  now.val = 248.0
  tree.at(248.0)
  assert_false(tree.frame(260.0, 400.0, now=248.0), msg="no follow-up animation frame after first_told re-addition")
  assert_true(!answer_marks_left(), msg="answer marks left set after first_told")

  // 5. Same quiet-wake invariant for View::pick(keeps_max=2): waking a parked pick branch propagates answer_holds
  //    into both reacts and scrolls_reused without starting row animations.
  let pick_key = @signals.signal("p1", same=fn(a, b) { a == b })
  let pick_rows = @signals.signal(["a1", "a2", "a3"], same=fn(a, b) { a == b })
  let pick_react_answering : Ref[Bool?] = Ref(None)
  let now2 = Ref(0.0)
  let tree2 = Tree::new(
    fn(root) {
      root.box(fn(col) {
        col.width(Is(Some(260.0))).height(Is(Some(400.0))) |> ignore
        col.pick(
          fn() { pick_key.get() },
          keeps=true,
          keeps_max=2,
          at_once=true,
          fn(slot, k) {
            slot.width(Is(Some(260.0))).height(Is(Some(400.0))) |> ignore
            if k == "p1" {
              slot.reacts(fn() { pick_rows.get().length() }, at_start=false, fn(_) {
                pick_react_answering.val = Some(answering_now())
              })
              slot.scrolls_reused(
                Scroll::list(),
                fn() { pick_rows.get() },
                shape=fn(_) { 0 },
                est=40.0,
                comes=fn(_) { true },
                goes=fn(_) { true },
                fn(b, key) {
                  b.width(Is(Some(260.0))).height(Is(Some(40.0))).words(By(fn() { key() })) |> ignore
                },
              )
              |> ignore
            } else {
              slot.box(fn(o) { o.width(Is(Some(260.0))).height(Is(Some(40.0))).words(Is("p2")) |> ignore }) |> ignore
            }
          },
        )
      })
      |> ignore
    },
    time=fn() { now2.val },
  )
  tree2.at(0.0)
  tree2.frame(260.0, 400.0, now=0.0) |> ignore
  now2.val = 100.0
  pick_key.set("p2")
  tree2.at(100.0)
  tree2.frame(260.0, 400.0, now=100.0) |> ignore
  pick_rows.set(["a1", "a3"])
  pick_react_answering.val = None
  now2.val = 200.0
  tree2.at_cause(fn() {
    pick_key.set("p1")
    true
  })
  tree2.at(200.0)
  tree2.frame(260.0, 400.0, now=200.0) |> ignore
  let words2 = tree2.drawn().filter(fn(d) { d.words != "" }).map(fn(d) { (d.words, d.y, d.h) })
  assert_eq(words2, [("a1", 0.0, 40.0), ("a3", 40.0, 40.0)])
  assert_eq(pick_react_answering.val, Some(true), msg="reacts inside woken pick_kept branch must observe answering_now() == true")
  assert_eq(tree2.wake(), None, msg="waking parked pick_kept branch must not start row leave animation: \{tree2.wake_by()}")
  assert_true(!answer_marks_left(), msg="answer marks left set after pick_kept wake")
}
