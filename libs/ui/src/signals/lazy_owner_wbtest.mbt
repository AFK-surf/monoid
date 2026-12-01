// Unit tests for lazy owner scope materialization (`push_lazy_owner`, `push_owner`, `pop_owner`, `scope_new`, `scope_stop`).

///|
test "push_lazy_owner stays unmaterialized when nothing registers under it and isolates nested scopes" {
  let outer_calls = Ref(0)
  let inner_calls = Ref(0)
  let outer_scope : Ref[ReactiveNode?] = Ref(None)
  let inner_scope : Ref[ReactiveNode?] = Ref(None)

  let make_outer = fn(_arg : Int) -> ReactiveNode? {
    outer_calls.val += 1
    let o = scope_new()
    outer_scope.val = Some(o)
    Some(o)
  }
  let make_inner = fn(_arg : Int) -> ReactiveNode? {
    inner_calls.val += 1
    let o = scope_new()
    inner_scope.val = Some(o)
    Some(o)
  }

  // 1. No watch/effect/scope inside outer -> outer_calls remains 0.
  let s0 = push_lazy_owner(make_outer, 1)
  let s1 = push_lazy_owner(make_inner, 2)
  let sig = signal(0)
  let fired = Ref(0)
  let w = watch(fn() { fired.val += 1 })
  w.read(fn() { sig.get() |> ignore })
  pop_owner(s1)
  pop_owner(s0)

  // Inner materialized once for `w`, outer never materialized!
  assert_eq(outer_calls.val, 0)
  assert_eq(inner_calls.val, 1)
  assert_true(outer_scope.val is None)
  assert_true(inner_scope.val is Some(_))

  // Stopping inner_scope disposes `w`.
  sig.set(1)
  assert_eq(fired.val, 1)
  w.read(fn() { sig.get() |> ignore })
  scope_stop(inner_scope.val.unwrap())
  assert_true(w.gone())
  sig.set(2)
  assert_eq(fired.val, 1)
  assert_eq(run.owner_stack.length(), 0)
}

///|
test "push_lazy_owner materializes on effect, set_owner(None), and supports rest/wake" {
  let calls = Ref(0)
  let scope_ref : Ref[ReactiveNode?] = Ref(None)
  let maker = fn(_arg : Int) -> ReactiveNode? {
    calls.val += 1
    let o = scope_new()
    scope_ref.val = Some(o)
    Some(o)
  }
  let sig = signal(10)
  let eff_runs = Ref(0)
  let watch_fired = Ref(0)

  let saved = push_lazy_owner(maker, 42)
  // set_owner(None) and restore must preserve ownership for subsequent watch/effect.
  let prev = set_owner(None)
  assert_eq(calls.val, 1)
  assert_true(prev is Some(_))
  set_owner(prev) |> ignore

  let _ = effect(fn() {
    let _ = sig.get()
    eff_runs.val += 1
  })
  let w = watch(fn() { watch_fired.val += 1 })
  w.read(fn() { sig.get() |> ignore })
  pop_owner(saved)

  // Materialized only once across set_owner + effect + watch.
  assert_eq(calls.val, 1)
  assert_eq(eff_runs.val, 1)

  // Rest freezes `w`, wake fires it once.
  let owner = scope_ref.val.unwrap()
  let wake = rest(owner)
  sig.set(20)
  assert_eq(eff_runs.val, 2)
  assert_eq(watch_fired.val, 0)
  wake()
  assert_eq(watch_fired.val, 1)

  // scope_stop stops both the effect and the watch.
  scope_stop(owner)
  sig.set(30)
  assert_eq(eff_runs.val, 2)
  assert_true(w.gone())
  assert_eq(run.owner_stack.length(), 0)
}
