// Regression tests for Perf-82 view hot paths:
// - `Tree::order_rev`, `Tree::order_pos_of`, `Tree::order_end_at`, and `Tree::holds_in_order` parity across
//   order rebuilds, `order_due` invalidation, stale/disposed handles, and parked nodes.
// - `Tree::finger_on` AABB-before-pressless short-circuit parity (clickable, inert, bones).
// - `Tree::each_drawn_in_order` zero-closure sticky path parity with `Tree::drawn_one`.
// - `Tree::bone_as_at_with` parity for nested `View::bones` + `View::bone_whole`.

///|
test "order_rev, order_pos_of, order_end_at match holds_in_order and invalidate cleanly" {
  let ids : Array[NodeId] = []
  let extra_view : Ref[View?] = Ref(None)
  let parked_id : Ref[NodeId?] = Ref(None)
  let tree = Tree::new(fn(root) {
    ids.push(root.id())
    root.box(fn(a) {
      a.width(Is(Some(200.0))).height(Is(Some(200.0))) |> ignore
      ids.push(a.id())
      a.box(fn(a1) {
        a1.width(Is(Some(50.0))).height(Is(Some(50.0))) |> ignore
        ids.push(a1.id())
      })
      |> ignore
      let ex = a.box(fn(ex) {
        ex.width(Is(Some(40.0))).height(Is(Some(40.0))) |> ignore
        ids.push(ex.id())
      })
      extra_view.val = Some(ex)
    })
    |> ignore
    root.box(fn(b) {
      b.width(Is(Some(200.0))).height(Is(Some(100.0))) |> ignore
      ids.push(b.id())
      b.box(fn(b1) {
        b1.width(Is(Some(30.0))).height(Is(Some(30.0))) |> ignore
        ids.push(b1.id())
      })
      |> ignore
    })
    |> ignore
    let p = root.box(fn(pk) { pk.width(Is(Some(20.0))).height(Is(Some(20.0))) |> ignore })
    parked_id.val = Some(p.id())
    root.park(p) |> ignore
  })
  // Before layout/order is built, order_rev is -1 and lookups return -1.
  assert_eq(tree.order_rev(), -1)
  assert_eq(tree.order_pos_of(ids[0]), -1)
  assert_eq(tree.order_end_at(0), -1)
  tree.frame(300.0, 400.0) |> ignore
  let rev1 = tree.order_rev()
  assert_true(rev1 >= 0, msg="expected valid order_rev after frame")
  // Parked node is alive but absent from draw order.
  let pk = parked_id.val.unwrap()
  assert_eq(tree.order_pos_of(pk), -1)
  // Every pair of ordered nodes must agree across fast interval check, holds_in_order, and holds.
  for outer in ids {
    let oo = tree.order_pos_of(outer)
    let oe = tree.order_end_at(oo)
    assert_true(oo >= 0 && oe > oo, msg="ordered node must have non-empty [pos, end)")
    for inner in ids {
      let io = tree.order_pos_of(inner)
      let fast = io >= oo && io < oe
      assert_eq(fast, tree.holds_in_order(outer, inner))
      assert_eq(fast, tree.holds(outer, inner))
    }
  }
  // Structural mutation marks order_due -> order_rev/pos/end return -1 while holds_in_order falls back to holds.
  let ex_v = extra_view.val.unwrap()
  let gone = ex_v.id()
  ex_v.let_go()
  assert_eq(tree.order_rev(), -1)
  assert_eq(tree.order_pos_of(ids[0]), -1)
  assert_eq(tree.order_end_at(0), -1)
  assert_eq(tree.holds_in_order(ids[1], ids[2]), true)
  assert_eq(tree.holds_in_order(ids[1], gone), false)
  // After next frame, order_rev advances and disposed id remains invalid.
  tree.frame(300.0, 400.0) |> ignore
  let rev2 = tree.order_rev()
  assert_true(rev2 > rev1, msg="expected order_rev to advance after rebuild")
  assert_eq(tree.order_pos_of(gone), -1)
  assert_eq(tree.holds_in_order(ids[1], gone), false)
  assert_eq(tree.holds_in_order(ids[1], ids[2]), true)
  assert_eq(tree.holds_in_order(ids[1], ids[4]), false)
  tree.dispose()
  assert_eq(tree.order_rev(), -1)
}

///|
test "finger_on AABB-first check preserves hit/inert/bones semantics" {
  let clicks : Array[Int] = []
  let active_id : Ref[NodeId?] = Ref(None)
  let tree = Tree::new(fn(root) {
    root.box(fn(col) {
      col.width(Is(Some(200.0))).height(Is(Some(300.0))) |> ignore
      // Clickable at y=[0, 50)
      col.box(fn(b) {
        b.width(Is(Some(100.0))).height(Is(Some(50.0))).on_press(fn() { clicks.push(1) }) |> ignore
        active_id.val = Some(b.id())
      })
      |> ignore
      // Inert container at y=[50, 100) holding clickable child
      col.box(fn(inert_box) {
        inert_box.width(Is(Some(100.0))).height(Is(Some(50.0))).presses(Is(false)) |> ignore
        inert_box.box(fn(b) {
          b.width(Is(Some(100.0))).height(Is(Some(50.0))).on_press(fn() { clicks.push(2) }) |> ignore
        })
        |> ignore
      })
      |> ignore
      // Bones container at y=[100, 150) holding clickable child
      col.box(fn(bone_box) {
        bone_box.width(Is(Some(100.0))).height(Is(Some(50.0))).bones(Is(0x444444FFL)) |> ignore
        bone_box.box(fn(b) {
          b.width(Is(Some(100.0))).height(Is(Some(50.0))).on_press(fn() { clicks.push(3) }) |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  tree.frame(300.0, 300.0) |> ignore
  // Outside all hit boxes -> Nothing
  assert_eq(tree.target_at(250.0, 25.0), Nothing)
  // Inside active box -> Pressed(active_id)
  assert_eq(tree.target_at(50.0, 25.0), Pressed(active_id.val.unwrap()))
  // Inside inert box -> Nothing
  assert_eq(tree.target_at(50.0, 75.0), Nothing)
  // Inside bones box -> Nothing
  assert_eq(tree.target_at(50.0, 125.0), Nothing)
  tree.dispose()
}

///|
test "each_drawn_in_order zero-closure sticky path matches drawn_one for sticky and plain nodes" {
  let c = sticky_case(Is(Some(10.0)))
  c.tree.wheel_at(150.0, 150.0, 0.0, 90.0, 0, 10.0) |> ignore
  c.tree.frame(390.0, 844.0) |> ignore
  let walk_seen : Array[(NodeId, Double, Double, Double, Double)] = []
  c.tree.each_drawn_laid(fn(ct, x, y, a, s, _ux, _uy) {
    walk_seen.push((ct.id, x, y, a, s))
  })
  assert_true(walk_seen.length() > 4)
  for entry in walk_seen {
    let (id, wx, wy, wa, ws) = entry
    match c.tree.drawn_one(id) {
      Some((_, ox, oy, oa, os, _, _, _)) => {
        assert_eq(wx, ox)
        assert_eq(wy, oy)
        assert_eq(wa, oa)
        assert_eq(ws, os)
      }
      None => assert_true(false, msg="drawn_one missed walked node")
    }
  }
  c.tree.dispose()
}

///|
test "bone_as_at_with matches bones + bone_whole hierarchy" {
  let ids : Array[NodeId] = []
  let tree = Tree::new(fn(root) {
    root.box(fn(plain) {
      plain.width(Is(Some(100.0))).height(Is(Some(100.0))) |> ignore
      ids.push(plain.id())
      plain.box(fn(boned) {
        boned.width(Is(Some(80.0))).height(Is(Some(80.0))).bones(Is(0x888888FFL)) |> ignore
        ids.push(boned.id())
        boned.box(fn(whole) {
          whole.width(Is(Some(60.0))).height(Is(Some(40.0))).bone_whole(Is(true)) |> ignore
          ids.push(whole.id())
          whole.box(fn(inside) {
            inside.width(Is(Some(20.0))).height(Is(Some(20.0))) |> ignore
            ids.push(inside.id())
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  tree.frame(200.0, 200.0) |> ignore
  let c0 = tree.nodes[ids[0].at].content.unwrap()
  let c1 = tree.nodes[ids[1].at].content.unwrap()
  let c2 = tree.nodes[ids[2].at].content.unwrap()
  let c3 = tree.nodes[ids[3].at].content.unwrap()
  assert_eq(c0.bones, 0L)
  assert_eq(c0.bone_as, 0)
  assert_eq(c1.bones, 0x888888FFL)
  assert_eq(c1.bone_as, 0)
  assert_eq(c2.bones, 0x888888FFL)
  assert_eq(c2.bone_as, 1)
  assert_eq(c3.bones, 0x888888FFL)
  assert_eq(c3.bone_as, 2)
  tree.dispose()
}
