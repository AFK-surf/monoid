///|
/// What takes a finger at each point of a grid over the window, found going through all that is drawn: what
/// Tree::target_at finds there, passing over what holds nothing that takes a point.
fn targets_whole(t : Tree) -> Array[Target] {
  let out = []
  for y = 5.0; y < 400.0; y = y + 10.0 {
    for x = 5.0; x < 390.0; x = x + 30.0 {
      let at = t.logic_at()
      let found : Array[Target] = []
      t.each_drawn_scaled(fn(c, cx, cy, _, s) {
        if t.finger_on(c, cx, cy, s, x, y, at, tracked=false) {
          let n = t.nodes[c.id.at]
          if n.on_drag is Some(_) && n.claims is None {
            found.push(Dragged(c.id))
          } else if n.on_press is Some(_) {
            found.push(Pressed(c.id))
          } else if n.hosted {
            found.push(Hosted(c.id))
          } else if n.top_row {
            found.push(TopRow(c.id))
          }
        }
      })
      out.push(t.chosen(found, x, y))
    }
  }
  out
}

///|
/// Each living node whose count of what takes a point in it is not what it holds counts, said.
fn inputs_miscounted(t : Tree) -> Array[String] {
  let out = []
  fn count(at : Int) -> Int {
    let n = t.nodes[at]
    let mut c = if n.inputs_own { 1 } else { 0 }
    for k in n.kids {
      c = c + count(k)
    }
    c
  }
  for i, n in t.nodes {
    if n.live && (n.parent >= 0 || i == 0) && n.inputs_in != count(i) {
      out.push("node \{i}: \{n.inputs_in} against \{count(i)}")
    }
  }
  out
}

///|
fn targets_found(t : Tree) -> Array[Target] {
  let out = []
  for y = 5.0; y < 400.0; y = y + 10.0 {
    for x = 5.0; x < 390.0; x = x + 30.0 {
      out.push(t.target_at(x, y))
    }
  }
  out
}

///|
test "what takes a finger found passing over what holds nothing that takes one is what all of it gone through finds: rows come, go and move, a sheet over them shown and gone" {
  let keys = @signals.signal([1, 2, 3, 4, 5], same=fn(a, b) { a == b })
  let sheet = @signals.signal(false, same=fn(a, b) { a == b })
  let t = Tree::new(
    fn(root) {
      root.box(fn(list) {
        list.each(at_once=true, fn() { keys.get() }, fn(k) { k }, fn(row, k) {
          let key = k.untracked()
          row.height(Is(Some(40.0))) |> ignore
          // (a row held where its key is even, a button pressed in it where it is a multiple of three, words alone
          // in the rest)
          if key % 2 == 0 {
            row.on_drag(fn(_) {  }) |> ignore
          }
          row.box(fn(b) {
            b.width(Is(Some(100.0))).height(Is(Some(20.0))) |> ignore
            if key % 3 == 0 {
              b.on_press(fn() {  }) |> ignore
            }
          })
          |> ignore
          row.box(fn(w) { w.width(Is(Some(60.0))).height(Is(Some(20.0))) |> ignore }) |> ignore
        })
      })
      |> ignore
      root.show(at_once=true, fn() { sheet.get() }, fn(s) {
        s
        .box(fn(p) {
          p.width(Is(Some(390.0))).height(Is(Some(200.0))) |> ignore
          p.box(fn(b) { b.width(Is(Some(80.0))).height(Is(Some(40.0))).on_press(fn() {  }) |> ignore }) |> ignore
        })
        .stacked(Is(1))
        |> ignore
      })
    },
    time=fn() { 0.0 },
  )
  t.frame(390.0, 844.0) |> ignore
  assert_eq(targets_found(t), targets_whole(t))
  let steps : Array[() -> Unit] = [
    fn() { keys.set([1, 2, 3, 4, 5, 6]) },
    fn() { keys.set([6, 3, 9, 2]) },
    fn() { sheet.set(true) },
    fn() { keys.set([12, 1, 3]) },
    fn() { sheet.set(false) },
    fn() { keys.set([]) },
    fn() { keys.set([4, 8, 9, 10, 15]) },
  ]
  for i, step in steps {
    step()
    t.frame(390.0, 844.0) |> ignore
    assert_eq(targets_found(t), targets_whole(t), msg="step \{i}")
    assert_eq(inputs_miscounted(t), [], msg="step \{i}")
  }
  // (what it counts as it lets each go: none left over the root once all of it is gone that took a point)
  keys.set([])
  t.frame(390.0, 844.0) |> ignore
  assert_eq(t.nodes[0].inputs_in, 0)
}

///|
test "a node put by and taken in elsewhere takes what takes a point in it with it" {
  let t = Tree::new(
    fn(root) {
      root.box(fn(a) { a.box(fn(b) { b.width(Is(Some(50.0))).height(Is(Some(50.0))).on_press(fn() {  }) |> ignore }) |> ignore })
      |> ignore
      root.box(fn(_) {  }) |> ignore
    },
    time=fn() { 0.0 },
  )
  t.frame(390.0, 844.0) |> ignore
  let a = t.handle(t.nodes[0].kids[0])
  let other = t.handle(t.nodes[0].kids[1])
  let b = t.handle(t.nodes[a.at].kids[0])
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[0].inputs_in), (1, 1))
  let wake = a.park(b)
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[0].inputs_in), (0, 0))
  other.take_in(b)
  wake()
  t.frame(390.0, 844.0) |> ignore
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[other.at].inputs_in, t.nodes[0].inputs_in), (0, 1, 1))
  assert_eq(inputs_miscounted(t), [])
  assert_eq(targets_found(t), targets_whole(t))
}

///|
fn assert_no_dup_free(t : Tree) -> Unit raise {
  let seen : Map[Int, Bool] = Map([])
  for f in t.free {
    assert_false(seen.contains(f), msg="duplicate free index \{f}")
    seen[f] = true
    assert_false(t.nodes[f].live, msg="free index \{f} still marked live")
  }
}

///|
test "let_go detaches inputs_in before drops so recycling the parent into a live row never zeroes the row's inputs_in" {
  // Reproduces the macOS sidebar bug directly: `inner.owns` synchronously drops `outer` (pushing `outer.at` onto
  // `t.free`) and allocates a new child inside an unrelated live `row` that pops that exact `outer.at` index.
  // Previously `inner.let_go()` subtracted `inputs_own` after `drops` via stale `n.parent`, stealing `-1` from `row`
  // until `row.inputs_in` reached 0 and `each_drawn_in_order(inputs_only=true)` skipped it permanently.
  let t = Tree::new(
    fn(root) {
      root.box(fn(row) { row.width(Is(Some(240.0))).height(Is(Some(50.0))).on_press(fn() {  }) |> ignore }) |> ignore
      root.box(fn(outer) {
        outer.box(fn(inner) { inner.width(Is(Some(10.0))).height(Is(Some(10.0))).on_press(fn() {  }) |> ignore }) |> ignore
      })
      |> ignore
    },
    time=fn() { 0.0 },
  )
  t.frame(390.0, 844.0) |> ignore
  let row = t.handle(t.nodes[0].kids[0])
  let outer = t.handle(t.nodes[0].kids[1])
  let inner = t.handle(t.nodes[outer.at].kids[0])
  let recycled = Ref(false)
  inner.owns(fn() {
    t.root().drop(outer)
    let b = row.box(fn(b) { b.points(Is(true)) |> ignore })
    recycled.val = b.at == outer.at
  })
  |> ignore
  outer.drop(inner)
  t.frame(390.0, 844.0) |> ignore
  assert_true(recycled.val, msg="expected row child to recycle freed outer.at index")
  assert_eq(inputs_miscounted(t), [])
  assert_eq(t.nodes[row.at].inputs_in, 2)
  assert_eq(targets_found(t), targets_whole(t))
  assert_eq(t.target_at(120.0, 25.0), Pressed(row.id()))
  assert_no_dup_free(t)
}

///|
test "re-entrant let_go on parent during child teardown does not double-free or miscount inputs_in" {
  let t = Tree::new(
    fn(root) {
      root.box(fn(outer) {
        outer.box(fn(child) { child.on_press(fn() {  }).owns(fn() { root.drop(outer) }) |> ignore }) |> ignore
      })
      |> ignore
    },
    time=fn() { 0.0 },
  )
  t.frame(390.0, 844.0) |> ignore
  let outer = t.handle(t.nodes[0].kids[0])
  t.root().drop(outer)
  t.frame(390.0, 844.0) |> ignore
  assert_eq(inputs_miscounted(t), [])
  assert_eq(t.nodes[0].inputs_in, 0)
  assert_no_dup_free(t)
}

///|
test "order_spliced handles sibling lives_with tip dropped mid-ancestor teardown and outer dropped in inner drop" {
  // Order 1 (B): ancestor `n` queued in `order_outs` before sibling `lives_with` tip dropped during `row`'s teardown.
  let on = @signals.signal(true, same=fn(a, b) { a == b })
  let t1 = Tree::new(
    fn(root) {
      root.box(fn(page) {
        page.box(fn(x) { x.width(Is(Some(10.0))).height(Is(Some(10.0))) |> ignore }) |> ignore
        page.show(at_once=true, fn() { on.get() }, fn(n) {
          let row = n.box(fn(a) { a.width(Is(Some(5.0))).height(Is(Some(5.0))) |> ignore })
          n.box(fn(tips) {
            let tip = tips.box(fn(k) { k.width(Is(Some(5.0))).height(Is(Some(5.0))).on_press(fn() {  }) |> ignore })
            tip.lives_with(row) |> ignore
          })
          |> ignore
        })
      })
      |> ignore
    },
    time=fn() { 0.0 },
  )
  t1.frame(390.0, 844.0) |> ignore
  on.set(false)
  t1.frame(390.0, 844.0) |> ignore
  assert_eq(inputs_miscounted(t1), [])
  assert_no_dup_free(t1)

  // Order 2 (G): `inner` queued in `order_outs` before `outer` dropped from `inner`'s `owns` callback.
  let t2 = Tree::new(
    fn(root) {
      root.box(fn(page) {
        page.box(fn(x) { x.width(Is(Some(10.0))) |> ignore }) |> ignore
        page.box(fn(outer) {
          outer.box(fn(inner) { inner.owns(fn() { page.drop(outer) }) |> ignore }) |> ignore
        })
        |> ignore
      })
      |> ignore
    },
    time=fn() { 0.0 },
  )
  t2.frame(390.0, 844.0) |> ignore
  let page = t2.handle(t2.nodes[0].kids[0])
  let outer = t2.handle(t2.nodes[page.at].kids[1])
  outer.drop(t2.handle(t2.nodes[outer.at].kids[0]))
  t2.frame(390.0, 844.0) |> ignore
  assert_eq(inputs_miscounted(t2), [])
  assert_no_dup_free(t2)
}

///|
test "tearing down a sleeping or ancestor-sleeping subtree does not spuriously wake inner when_active hooks" {
  // Parked subtree root `n` with inner `wake` called from sibling `a`'s drop.
  let log1 : Array[String] = []
  let held : Ref[View?] = Ref(None)
  let slot : Ref[View?] = Ref(None)
  let t1 = Tree::new(
    fn(root) {
      slot.val = Some(root.box(fn(s) {
        held.val = Some(s.box(fn(n) {
          let wake : Ref[() -> Unit] = Ref(fn() {  })
          n.box(fn(a) { a.width(Is(Some(5.0))).owns(fn() { (wake.val)() }) |> ignore }) |> ignore
          n.box(fn(b) {
            b.when_active(fn() {
              log1.push("enter")
              fn() { log1.push("leave") }
            })
            |> ignore
            wake.val = b.rests()
          })
          |> ignore
        }))
      }))
    },
    time=fn() { 0.0 },
  )
  t1.frame(390.0, 844.0) |> ignore
  slot.val.unwrap().park(held.val.unwrap()) |> ignore
  log1.push("--")
  held.val.unwrap().let_go()
  assert_eq(log1.join(","), "enter,leave,--")

  // Child subtree `n` torn down while its enclosing ancestor `anc` is resting.
  let log2 : Array[String] = []
  let anc_ref : Ref[View?] = Ref(None)
  let sub_ref : Ref[View?] = Ref(None)
  let t2 = Tree::new(
    fn(root) {
      anc_ref.val = Some(root.box(fn(anc) {
        sub_ref.val = Some(anc.box(fn(n) {
          let wake : Ref[() -> Unit] = Ref(fn() {  })
          n.box(fn(a) { a.width(Is(Some(5.0))).owns(fn() { (wake.val)() }) |> ignore }) |> ignore
          n.box(fn(b) {
            b.when_active(fn() {
              log2.push("enter")
              fn() { log2.push("leave") }
            })
            |> ignore
            wake.val = b.rests()
          })
          |> ignore
        }))
      }))
    },
    time=fn() { 0.0 },
  )
  t2.frame(390.0, 844.0) |> ignore
  let anc_wake = anc_ref.val.unwrap().rests()
  log2.push("--")
  anc_ref.val.unwrap().drop(sub_ref.val.unwrap())
  anc_wake()
  assert_eq(log2.join(","), "enter,leave,--")
}

///|
test "shared to_stays detaching an input node from a leaving parent keeps inputs_in balanced" {
  let open = @signals.signal("", same=fn(a, b) { a == b })
  let now = Ref(0.0)
  let flight : Flight = { way: fn(_) { (200.0, fn(ms) { ms / 200.0 }) } }
  let t = Tree::new(
    fn(root) {
      root.box(fn(p) {
        p.grow(Is(1.0)) |> ignore
        p.box(fn(thumb) {
          thumb.width(Is(Some(40.0))).height(Is(Some(40.0))).shared(Is("k"), flight, stays=true) |> ignore
        })
        |> ignore
        p.show(fn() { open.get() != "" }, leave=120.0, fn(o) {
          o.over(Is(true)) |> ignore
          o.box(fn(b) {
            b
            .offset(Is((50.0, 200.0)))
            .width(Is(Some(120.0)))
            .height(Is(Some(120.0)))
            .on_press(fn() {  })
            .shared(By(fn() { open.get() }), flight)
            |> ignore
          })
          |> ignore
        })
      })
      |> ignore
    },
    time=fn() { now.val },
  )
  t.frame(390.0, 844.0) |> ignore
  t.event(0.0, fn() { open.set("k") })
  t.frame(390.0, 844.0) |> ignore
  now.val = 300.0
  t.frame(390.0, 844.0) |> ignore
  // Close while `o` stays leaving (leave=120.0): `to_stays` detaches `b` (with `on_press`) from still-live `o`.
  t.event(300.0, fn() { open.set("") })
  t.frame(390.0, 844.0) |> ignore
  assert_eq(inputs_miscounted(t), [])
  now.val = 600.0
  t.frame(390.0, 844.0) |> ignore
  assert_eq(inputs_miscounted(t), [])
  assert_eq(t.nodes[0].inputs_in, 0)
}

///|
test "parking an already-parked or mismatched-parent node does not double-subtract inputs_in" {
  let t = Tree::new(
    fn(root) {
      root.box(fn(a) {
        a.on_press(fn() {  }) |> ignore
        a.box(fn(b) { b.width(Is(Some(50.0))).height(Is(Some(50.0))).on_press(fn() {  }) |> ignore }) |> ignore
      })
      |> ignore
      root.box(fn(other) { other.on_press(fn() {  }) |> ignore }) |> ignore
    },
    time=fn() { 0.0 },
  )
  t.frame(390.0, 844.0) |> ignore
  let a = t.handle(t.nodes[0].kids[0])
  let other = t.handle(t.nodes[0].kids[1])
  let b = t.handle(t.nodes[a.at].kids[0])
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[other.at].inputs_in, t.nodes[0].inputs_in), (2, 1, 3))
  // Mismatched parent: `other` does not hold `b` -> must be a no-op
  let _ = other.park(b)
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[other.at].inputs_in, t.nodes[0].inputs_in), (2, 1, 3))
  // First valid park
  let wake = a.park(b)
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[other.at].inputs_in, t.nodes[0].inputs_in), (1, 1, 2))
  // Double-park of already-parked `b`: must be a no-op
  let _ = a.park(b)
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[other.at].inputs_in, t.nodes[0].inputs_in), (1, 1, 2))
  other.take_in(b)
  wake()
  t.frame(390.0, 844.0) |> ignore
  assert_eq(inputs_miscounted(t), [])
  assert_eq((t.nodes[a.at].inputs_in, t.nodes[other.at].inputs_in, t.nodes[0].inputs_in), (1, 2, 3))
}
