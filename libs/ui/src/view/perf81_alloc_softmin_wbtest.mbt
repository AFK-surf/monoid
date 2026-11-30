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
