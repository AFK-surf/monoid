// Regression tests for Perf-81: lazy View owner scopes, recycled flex/node parity, deferred soft_min, and scratch teardown.

///|
test "lazy View owner avoids allocating scopes on static boxes while owning bound/effect nodes and parking cleanly" {
  let static_id : Ref[NodeId?] = Ref(None)
  let bound_id : Ref[NodeId?] = Ref(None)
  let wrap_ref : Ref[View?] = Ref(None)
  let shown = @signals.signal(true)
  let txt = @signals.signal("hello")
  let cleaned = Ref(0)

  let t = Tree::new(
    fn(root) {
      root.show(at_once=true, fn() { shown.get() }, fn(wrap) {
        wrap_ref.val = Some(wrap)
        wrap.box(fn(s) {
          static_id.val = Some(s.id())
          s.width(Is(Some(100.0))).height(Is(Some(24.0))).ground(Is(0xFF112233L)) |> ignore
        }) |> ignore
        wrap.box(fn(b) {
          bound_id.val = Some(b.id())
          b.words(By(fn() { txt.get() })) |> ignore
          @signals.effect_cleanup(fn() { fn() { cleaned.val += 1 } }) |> ignore
        }) |> ignore
      })
    },
    time=fn() { 0.0 },
  )
  t.frame(320.0, 200.0) |> ignore

  let sid = static_id.val.unwrap()
  let bid = bound_id.val.unwrap()
  // Static box never allocated a scope node.
  assert_true(t.nodes[sid.at].owner is None)
  assert_true(t.nodes[sid.at].stop is None)
  // Bound/effect box materialized its scope node lazily without a stop closure.
  assert_true(t.nodes[bid.at].owner is Some(_))
  assert_true(t.nodes[bid.at].stop is None)

  // Park and wake subtree containing mixed None/Some owners.
  let wrap = wrap_ref.val.unwrap()
  let parent = wrap.parent().unwrap()
  let wake = parent.park(wrap)
  txt.set("while_parked")
  t.frame(320.0, 200.0) |> ignore
  parent.take_in(wrap)
  wake()
  t.frame(320.0, 200.0) |> ignore
  assert_eq(t.drawn_of(bid).unwrap().words, "while_parked")

  // Tear down subtree: effect cleanup runs, owners cleared, scratch stacks empty.
  shown.set(false)
  t.frame(320.0, 200.0) |> ignore
  assert_eq(cleaned.val, 1)
  assert_true(t.nodes[bid.at].owner is None)
  assert_eq(owner_trees.length(), 0)
  assert_eq(owner_ats.length(), 0)
  assert_eq(owner_gens.length(), 0)
  assert_eq(let_go_kids_at.length(), 0)
  assert_eq(let_go_kids_gen.length(), 0)
  assert_eq(stop_scratch.length(), 0)
  t.dispose()
}

///|
test "deferred soft_min matches immediate computation on overflow rows and dynamic on_press toggles" {
  let pressable = @signals.signal(false)
  let label_id : Ref[NodeId?] = Ref(None)
  let t = Tree::new(
    fn(root) {
      root.box(fn(r) {
        r.row(Is(true)).gap(Is(4.0)).width(Is(Some(120.0))) |> ignore
        r.box(fn(left) {
          left.width(Is(Some(80.0))).height(Is(Some(20.0))) |> ignore
        }) |> ignore
        r.box(fn(right) {
          label_id.val = Some(right.id())
          right.words(Is("a very long single line label"), one_line=true) |> ignore
          right.focusable(By(fn() { pressable.get() })) |> ignore
        }) |> ignore
      }) |> ignore
    },
    time=fn() { 0.0 },
  )
  t.frame(120.0, 100.0) |> ignore
  let lid = label_id.val.unwrap()
  // Not pressable -> eligible for soft_min (>= 0.0), squeezed to 36pt inside 120pt row.
  let w_soft = t.nodes[lid.at].flex.width
  assert_true(w_soft <= 40.0)
  assert_true(t.nodes[lid.at].flex.style.soft_min >= 0.0)

  // Toggling on_press on an already-laid-out tree must flip layout_due immediately and make soft_min NaN.
  assert_false(t.layout_due)
  pressable.set(true)
  t.frame(120.0, 100.0) |> ignore
  let sm = t.nodes[lid.at].flex.style.soft_min
  assert_true(sm != sm)
  assert_true(t.nodes[lid.at].flex.width > w_soft)
  t.dispose()
}

///|
test "recycled view slots with reset flex nodes match fresh trees across styles" {
  let phase = @signals.signal(0)
  let box_id : Ref[NodeId?] = Ref(None)
  let t = Tree::new(
    fn(root) {
      root.pick(at_once=true, fn() { phase.get() }, fn(slot, k) {
        if k == 0 {
          slot.box(fn(b) {
            box_id.val = Some(b.id())
            b
            .width(Is(Some(200.0)))
            .height(Is(Some(60.0)))
            .pad(Is(12.0))
            .gone_empty(Is(true))
            .clips(Is(true))
            |> ignore
            b.box(fn(c) { c.height(Is(Some(20.0))) |> ignore }) |> ignore
          }) |> ignore
        } else {
          slot.box(fn(b) {
            box_id.val = Some(b.id())
            b.width(Is(Some(90.0))).height(Is(Some(30.0))) |> ignore
          }) |> ignore
        }
      })
    },
    time=fn() { 0.0 },
  )
  t.frame(300.0, 200.0) |> ignore
  let id0 = box_id.val.unwrap()
  assert_eq(t.nodes[id0.at].flex.width, 200.0)
  assert_eq(t.nodes[id0.at].flex.height, 60.0)

  phase.set(1)
  t.frame(300.0, 200.0) |> ignore
  let id1 = box_id.val.unwrap()
  assert_true(id1.gen > 0)
  assert_eq(t.nodes[id1.at].flex.width, 90.0)
  assert_eq(t.nodes[id1.at].flex.height, 30.0)
  assert_eq(t.nodes[id1.at].flex.style.padding_left_value(), 0.0)
  assert_false(t.nodes[id1.at].flex.style.gone_empty)
  assert_false(t.nodes[id1.at].look.clips)
  t.dispose()
}

///|
test "reentrant flush_soft_min via on_due drains cleanly without OOB or dropped slots" {
  let id_a : Ref[NodeId?] = Ref(None)
  let id_b : Ref[NodeId?] = Ref(None)
  let id_c : Ref[NodeId?] = Ref(None)
  let t = Tree::new(
    fn(root) {
      root.box(fn(r) {
        r.row(Is(true)).width(Is(Some(120.0))) |> ignore
        r.box(fn(a) {
          id_a.val = Some(a.id())
          a.words(Is("long label alpha"), one_line=true) |> ignore
        }) |> ignore
        r.box(fn(b) {
          id_b.val = Some(b.id())
          b.words(Is("long label beta"), one_line=true) |> ignore
        }) |> ignore
        r.box(fn(c) {
          id_c.val = Some(c.id())
          c.words(Is("long label gamma"), one_line=true) |> ignore
        }) |> ignore
      }) |> ignore
    },
    time=fn() { 0.0 },
  )
  t.frame(120.0, 100.0) |> ignore
  let a = id_a.val.unwrap().at
  let b = id_b.val.unwrap().at
  let c = id_c.val.unwrap().at

  // Corrupt soft_min on all 3 nodes to sentinel values and mark focusable so soft_min_applied_now must update them.
  t.nodes[a].focusable = true
  t.nodes[b].focusable = true
  t.nodes[c].focusable = true
  t.nodes[a].flex.style.soft_min = 42.0
  t.nodes[b].flex.style.soft_min = 42.0
  t.nodes[c].flex.style.soft_min = 42.0
  t.layout_due = false

  // Reenter flush_soft_min and queue `c` synchronously when `on_due` fires during the outer flush.
  let reentered = Ref(false)
  t.on_due(fn() {
    if !reentered.val {
      reentered.val = true
      t.soft_min_queue(c)
      t.flush_soft_min()
    }
  })

  t.soft_min_queue(a)
  t.soft_min_queue(b)
  t.flush_soft_min()

  assert_true(reentered.val)
  assert_true(t.nodes[a].flex.style.soft_min != t.nodes[a].flex.style.soft_min)
  assert_true(t.nodes[b].flex.style.soft_min != t.nodes[b].flex.style.soft_min)
  assert_true(t.nodes[c].flex.style.soft_min != t.nodes[c].flex.style.soft_min)
  assert_eq(t.perf_aux().soft_min_due.length(), 0)
  t.dispose()
}

///|
test "parent drop callback synchronously boxing a new node reusing freed child slot keeps old host flex clean" {
  let shown = @signals.signal(true)
  let root_ref : Ref[View?] = Ref(None)
  let parent_id : Ref[NodeId?] = Ref(None)
  let child_id : Ref[NodeId?] = Ref(None)
  let reused_id : Ref[NodeId?] = Ref(None)

  let t = Tree::new(
    fn(root) {
      root_ref.val = Some(root)
      root.show(at_once=true, fn() { shown.get() }, fn(wrap) {
        wrap.box(fn(p) {
          parent_id.val = Some(p.id())
          p.width(Is(Some(100.0))).height(Is(Some(50.0))) |> ignore
          p.box(fn(c) {
            child_id.val = Some(c.id())
            c.width(Is(Some(40.0))).height(Is(Some(20.0))) |> ignore
          }) |> ignore
        }) |> ignore
      })
    },
    time=fn() { 0.0 },
  )
  t.frame(300.0, 200.0) |> ignore

  let pid = parent_id.val.unwrap()
  let cid = child_id.val.unwrap()
  let root = root_ref.val.unwrap()
  // Child slot is freed before parent's drops run; synchronously boxing on root reuses child's slot.
  t.nodes[pid.at].drops.push(
    (
      1,
      fn() {
        let nb = root.box(fn(b) {
          b.width(Is(Some(77.0))).height(Is(Some(33.0))) |> ignore
        })
        reused_id.val = Some(nb.id())
      },
    ),
  )

  shown.set(false)
  t.frame(300.0, 200.0) |> ignore

  let rid = reused_id.val.unwrap()
  assert_eq(rid.at, cid.at)
  assert_true(rid.gen > cid.gen)
  assert_true(t.nodes[rid.at].live)
  assert_eq(t.nodes[pid.at].flex.children.length(), 0)
  assert_eq(t.nodes[rid.at].flex.width, 77.0)
  assert_eq(t.nodes[rid.at].flex.height, 33.0)
  t.dispose()
}

///|
test "reentrant let_go inside drop callback preserves outer stop_scratch and kid stacks" {
  let root_ref : Ref[View?] = Ref(None)
  let sub_a_ref : Ref[View?] = Ref(None)
  let sub_b_ref : Ref[View?] = Ref(None)
  let calls : Array[String] = []
  let sig = @signals.signal(1)

  let t = Tree::new(
    fn(root) {
      root_ref.val = Some(root)
      sub_a_ref.val = Some(
        root.box(fn(a) {
          a.width(By(fn() { Some(10.0 * sig.get().to_double()) })) |> ignore
          a.box(fn(a1) {
            a1.height(By(fn() { Some(5.0 * sig.get().to_double()) })) |> ignore
          }) |> ignore
        }),
      )
      sub_b_ref.val = Some(
        root.box(fn(b) {
          b.width(By(fn() { Some(20.0 * sig.get().to_double()) })) |> ignore
          b.box(fn(b1) {
            b1.height(By(fn() { Some(8.0 * sig.get().to_double()) })) |> ignore
          }) |> ignore
        }),
      )
    },
    time=fn() { 0.0 },
  )
  t.frame(200.0, 200.0) |> ignore

  let root = root_ref.val.unwrap()
  let sub_a = sub_a_ref.val.unwrap()
  let sub_b = sub_b_ref.val.unwrap()
  t.nodes[sub_a.at].drops.push(
    (
      1,
      fn() {
        calls.push("a_drop_1")
        root.drop(sub_b)
      },
    ),
  )
  t.nodes[sub_a.at].drops.push((2, fn() { calls.push("a_drop_2") }))
  t.nodes[sub_b.at].drops.push((1, fn() { calls.push("b_drop_1") }))
  t.nodes[sub_b.at].drops.push((2, fn() { calls.push("b_drop_2") }))

  root.drop(sub_a)

  assert_eq(calls, ["a_drop_1", "b_drop_1", "b_drop_2", "a_drop_2"])
  assert_false(t.nodes[sub_a.at].live)
  assert_false(t.nodes[sub_b.at].live)
  assert_eq(stop_scratch.length(), 0)
  assert_eq(let_go_kids_at.length(), 0)
  assert_eq(let_go_kids_gen.length(), 0)
  t.dispose()
}

///|
test "push_lazy_owner survives nested View::owning inside an effect and materializes outer owner afterwards" {
  let shown = @signals.signal(true)
  let trig = @signals.signal(0)
  let outer_id : Ref[NodeId?] = Ref(None)
  let inner_ref : Ref[View?] = Ref(None)
  let outer_cleaned = Ref(0)
  let inner_cleaned = Ref(0)
  let was_still_lazy = Ref(false)

  // Detached effect whose run nests `View::owning` on `inner` while `outer`'s lazy owner is still unmaterialized.
  let stop_ext = @signals.effect(fn() {
    if trig.get() > 0 {
      match inner_ref.val {
        Some(inner_box) =>
          inner_box.owning(fn() {
            @signals.effect_cleanup(fn() { fn() { inner_cleaned.val += 1 } })
            |> ignore
          })
        None => ()
      }
    }
  })

  let t = Tree::new(
    fn(root) {
      root.show(at_once=true, fn() { shown.get() }, fn(wrap) {
        wrap.box(fn(outer) {
          outer_id.val = Some(outer.id())
          let inner_box = outer.box(fn(b) {
            b.width(Is(Some(40.0))) |> ignore
          })
          inner_ref.val = Some(inner_box)
          // Trigger detached effect -> `run_effect` -> nested `inner_box.owning` while `outer` is still lazy.
          trig.set(1)
          was_still_lazy.val = outer.tree.nodes[outer.at].owner is None
          // Now materialize `outer`'s lazy owner after returning from the nested effect.
          @signals.effect_cleanup(fn() { fn() { outer_cleaned.val += 1 } })
          |> ignore
        }) |> ignore
      })
    },
    time=fn() { 0.0 },
  )
  t.frame(200.0, 200.0) |> ignore

  let oid = outer_id.val.unwrap()
  let iid = inner_ref.val.unwrap().id()
  assert_true(was_still_lazy.val)
  assert_true(t.nodes[oid.at].owner is Some(_))
  assert_true(t.nodes[iid.at].owner is Some(_))

  shown.set(false)
  t.frame(200.0, 200.0) |> ignore
  stop_ext()
  assert_eq(outer_cleaned.val, 1)
  assert_eq(inner_cleaned.val, 1)
  assert_eq(owner_trees.length(), 0)
  assert_eq(owner_ats.length(), 0)
  assert_eq(owner_gens.length(), 0)
  t.dispose()
}
