// A key said drawn over the rest of what holds it (View::drawn_over_in), as the paint draws it: while it is said so,
// what it draws comes after what the rest of its column draws, where it is (moved over the next one); not said so, let
// go, or gone, in the tree's order again, nothing of it left raised.

///|
/// A column of keys 0, 1 and 2 (40 tall, 100, 110 and 120 wide), key 0 drawn 40 down (over key 1) and said drawn over
/// the column while `on`, there while `shown`. The Tester.
fn over_in_case(on : @signals.Signal[Bool], shown : @signals.Signal[Bool]) -> Tester {
  let t = Tester::new(fn(_c) {  }, w=300.0, h=300.0, platform=0)
  set_view_app(fn(root) {
    root.box(fn(col) {
      col.width(Is(Some(300.0))) |> ignore
      col.show(fn() { shown.get() }, fn(k) {
        k
        .width(Is(Some(100.0)))
        .height(Is(Some(40.0)))
        .shrink(Is(0.0))
        .ground(Is(0x204060FFL))
        .offset(Is((0.0, 40.0)))
        .drawn_over_in(col, By(fn() { on.get() }))
        |> ignore
      })
      for w in [110.0, 120.0] {
        col.box(fn(k) { k.width(Is(Some(w))).height(Is(Some(40.0))).shrink(Is(0.0)).ground(Is(0x406080FFL)) |> ignore })
        |> ignore
      }
    })
    |> ignore
  })
  t.draw()
  t
}

///|
/// Where among the grounds drawn the key `w` wide is (-1: not drawn), and where it is drawn (its y).
fn over_in_at(t : Tester, w : Double) -> (Int, Double) {
  let mut at = (-1, 0.0)
  for i, o in t.drawn_order() {
    let (kind, _, y, ow, _, _) = o
    if kind == 0 && (ow - w).abs() < 0.01 {
      at = (i, y)
    }
  }
  at
}

///|
fn over_in_raised() -> Int {
  match view_tree() {
    Some(tree) => tree.raised_blocks().length()
    None => 0
  }
}

///|
test "a key said drawn over its column is drawn after the rest of it where it is; not said so, in the tree's order; gone, nothing left raised" {
  let on = @signals.signal(false, same=fn(a, b) { a == b })
  let shown = @signals.signal(true, same=fn(a, b) { a == b })
  let t = over_in_case(on, shown)
  let (k0, y0) = over_in_at(t, 100.0)
  let (k1, y1) = over_in_at(t, 110.0)
  let (k2, _) = over_in_at(t, 120.0)
  assert_true(k0 >= 0 && k0 < k1 && k1 < k2, msg="in the tree's order: \{k0} \{k1} \{k2}")
  assert_eq(y0, y1, msg="drawn over key 1")
  assert_eq(over_in_raised(), 0)
  // said drawn over: after the rest, where it was
  view_event(fn() { on.set(true) })
  t.draw()
  let (k0, y) = over_in_at(t, 100.0)
  assert_true(k0 > over_in_at(t, 110.0).0 && k0 > over_in_at(t, 120.0).0, msg="drawn after the rest: \{k0}")
  assert_eq(y, y0, msg="where it was")
  assert_eq(over_in_raised(), 1)
  // not said so: in the tree's order again
  view_event(fn() { on.set(false) })
  t.draw()
  assert_true(over_in_at(t, 100.0).0 < over_in_at(t, 110.0).0, msg="in the tree's order again")
  assert_eq(over_in_raised(), 0)
  // said so, then gone: nothing of it left raised
  view_event(fn() { on.set(true) })
  t.draw()
  assert_eq(over_in_raised(), 1)
  view_event(fn() { shown.set(false) })
  t.run_for(move_most_ms)
  assert_eq(over_in_at(t, 100.0).0, -1, msg="gone")
  assert_eq(over_in_raised(), 0, msg="nothing left raised")
}

///|
test "a key said drawn over its column inside another said so is a fault and is not raised: one level only" {
  let told : Array[String] = []
  let stop_was = @view.faults_stop.val
  let told_was = @view.fault_told.val
  let t = Tester::new(fn(_c) {  }, w=300.0, h=300.0, platform=0)
  @view.faults_stop.val = false
  @view.fault_told.val = Some(fn(s) { told.push(s) })
  set_view_app(fn(root) {
    root.box(fn(col) {
      col.width(Is(Some(300.0))) |> ignore
      col.box(fn(outer) {
        outer.width(Is(Some(200.0))).height(Is(Some(80.0))).shrink(Is(0.0)).drawn_over_in(col, Is(true)) |> ignore
        outer.box(fn(inner) {
          inner.width(Is(Some(100.0))).height(Is(Some(40.0))).shrink(Is(0.0)).ground(Is(0x204060FFL)).drawn_over_in(outer, Is(true))
          |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let raised = over_in_raised()
  @view.faults_stop.val = stop_was
  @view.fault_told.val = told_was
  assert_eq(raised, 1, msg="the outer one alone raised")
  assert_true(told.iter().any(fn(s) { s.contains("one level only") }), msg="told: \{Repr(told)}")
}
