// alien-signals' signals, computeds and effects (https://github.com/stackblitz/alien-signals 3.2.1, src/index.ts;
// MIT, Copyright (c) 2024-present Johnson Chu), ported line for line over system.mbt's graph. What differs is
// MoonBit's: a signal and a computed are their node with `get` and `set` rather than functions bound to it, what
// index.ts's node of their kind holds besides the graph's fields kept in their Signal and Computed and their update,
// an effect's fn and a watch's in the node's `own` (system.mbt); an effect's cleanup is said by which of `effect` and `effect_cleanup` makes it;
// nothing throws, so nothing is put back in a `finally`; and "the same value" is `same`: by default the value
// (same_value: `signal` and `computed` ask `T : Eq`), the object only where that is asked by name (`signal_ref`,
// `computed_ref`: index.ts's `!==`), another said by `signal_by`, `computed_by`. A value made anew but equal is no
// change, so nothing that follows it runs again for it (the owner, 2026-11-15: 性能差的代码难以被写出来). Added for what keeps its own computeds: Computed::peek, Computed::dispose,
// Signal::watched, untracked; and for what holds what another computed builds after it ran: Computed::reading,
// Computed::lend; Computed::invalidate.

///|
/// A parent (an effect or a scope) whose deps include at least one effect of its own (HasChildEffect): what it runs
/// again or disposes of disposes of those first. Outside ReactiveFlags' range, never touched by system.mbt.
const HAS_CHILD_EFFECT : Int = 64

///|
// A computed lost its last reader while its getter was running. Its reads must remain linked until that getter ends.
const UNWATCH_AFTER_UPDATE : Int = 128

///|
// Explicit dispose applies even if another node still reads the computed.
const DISPOSE_AFTER_UPDATE : Int = 256

///|
// Additional reads made for a computed by Computed::reading, in call order.
let computed_extra_reads : Array[ReactiveNode?] = []

///|
fn computed_extra_reading(node : ReactiveNode) -> Bool {
  computed_extra_reads.iter().any(fn(entry) {
    match entry { Some(reading) => physical_equal(reading, node); None => false }
  })
}

///|
/// What the graph is doing: the cycle of reads (a link's version), how deep in effects' runs and in batches, the
/// effects notified and waiting to run, and the node reading (activeSub).
priv struct Run {
  mut cycle : Int
  mut run_depth : Int
  mut batch_depth : Int
  mut notify_index : Int
  mut queued_length : Int
  mut active_sub : ReactiveNode?
  mut untracked_depth : Int
  /// what owns what is made now (an effect, a scope): what is reading where something is, else this (Solid's Owner
  /// apart from its Listener: `untracked` stops following reads, never owning)
  mut owner : ReactiveNode?
  /// optional lazy owner materialized on first demand by `owner_maker(owner_arg)` (view nodes with no owned scopes/effects)
  mut owner_maker : ((Int) -> ReactiveNode?)?
  mut owner_arg : Int
  /// saved outer owner frames for `push_owner` / `push_lazy_owner` / `pop_owner`
  owner_stack : Array[ReactiveNode?]
  owner_maker_stack : Array[((Int) -> ReactiveNode?)?]
  owner_arg_stack : Array[Int]
  queued : Array[ReactiveNode?]
  /// how deep in flushes, and what is to be done once the outermost is over (after_flush): not this library's
  /// algorithm, a hook beside it for what reads where a change left things once all it told is told
  mut flushing : Int
  afters : Array[(() -> Unit)?]
  /// doing what waits for a change told whole (after_flush): one at a time, in order, whatever they set meanwhile
  mut draining : Bool
  /// how deep in computeds' getters, and what is to be done once the outermost is over (after_computing): not this
  /// library's either
  mut computing : Int
  computed_afters : Array[() -> Unit]
  /// the depth of getters (computing) whose effects are held by their computed, said so where it is made
  /// (held_while_read): an effect made deeper is told (effect_in_computed)
  mut held_at : Int
}

///|
let run : Run = {
  cycle: 0,
  run_depth: 0,
  batch_depth: 0,
  notify_index: 0,
  queued_length: 0,
  active_sub: None,
  untracked_depth: 0,
  owner: None,
  owner_maker: None,
  owner_arg: -1,
  owner_stack: [],
  owner_maker_stack: [],
  owner_arg_stack: [],
  queued: [],
  flushing: 0,
  afters: [],
  draining: false,
  computing: 0,
  computed_afters: [],
  held_at: 0,
}

///|
/// A signal (SignalNode): its node and its state.
struct Signal[T](ReactiveNode, SignalState[T])

///|
/// A signal's own: its value and the one set (pendingValue), what is the same as what.
priv struct SignalState[T] {
  mut current : T
  mut pending : T
  same : (T, T) -> Bool
}

///|
/// A computed (ComputedNode): its node and its state.
struct Computed[T](ReactiveNode, ComputedState[T])

///|
/// A computed's own: its getter, given the value it made last (none the first time), and that value.
priv struct ComputedState[T] {
  mut value : T?
  getter : (T?) -> T
  same : (T, T) -> Bool
  /// A resource-bearing computed does not keep its dependencies after a one-off, untracked read.
  mut untracked_dispose : Bool
  /// What a graph reader follows alongside this computed; one-off reads do not acquire it.
  mut read_dependency : Computed[Unit]?
  /// An optional direct answer for an untracked read, without installing graph dependencies.
  mut untracked_read : (() -> T?)?
  /// where it was made (computed's caller): said where it is read as its first value is worked out (Computed::get)
  made_at : SourceLoc
}

///|
/// The same value (what `signal` and `computed` take unless told another): the one object, or equal. A string, a
/// tuple, an array or a record made anew with what the last held is the same, never told as a change.
pub fn[T : Eq] same_value(a : T, b : T) -> Bool {
  physical_equal(a, b) || a == b
}

///|
/// The same object (index.ts's `===`): `signal_ref`'s and `computed_ref`'s, for what is told only by a new object.
pub fn[T] same_ref(a : T, b : T) -> Bool {
  physical_equal(a, b)
}

///|
/// A signal's update (updateSignal) for its node to call, over its state.
fn[T] signal_update(state : SignalState[T]) -> (ReactiveNode) -> Bool {
  fn(n) { update_signal(n, state) }
}

///|
/// A computed's update (updateComputed) for its node to call, over its state.
fn[T] computed_update(state : ComputedState[T]) -> (ReactiveNode) -> Bool {
  fn(n) { update_computed(n, state) }
}

// ── system.mbt's callbacks (createReactiveSystem's update, notify, unwatched) ─────────────────────────────

///|
fn update(node : ReactiveNode) -> Bool {
  match node.update {
    Some(u) => u(node)
    None => {
      node.flags = MUTABLE
      true
    }
  }
}

///|
fn notify(first : ReactiveNode) -> Unit {
  let mut effect = first
  let mut insert_index = run.queued_length
  let mut first_inserted = insert_index
  while true {
    // (queued[insertIndex++] = effect, the array grown as index.ts's is by its index)
    if insert_index < run.queued.length() {
      run.queued[insert_index] = Some(effect)
    } else {
      run.queued.push(Some(effect))
    }
    insert_index += 1
    // (a watch marked as it is notified, whatever batch it is in: what it holds told it may be stale before it is told
    // so as the batch ends: Watch::on_marked)
    if effect.kind is WatchNode {
      guard effect.own is WatchOwned(o) else { @halt.saying("a watch without its own") }
      o.marked_by = setting.val
      match o.marked {
        Some(f) if !o.resting => f()
        _ => ()
      }
    }
    effect.flags = effect.flags & WATCHING.lnot()
    match effect.subs {
      Some(l) => {
        effect = l.sub
        if (effect.flags & WATCHING) == 0 {
          break
        }
      }
      None => break
    }
  }
  run.queued_length = insert_index
  insert_index -= 1
  while first_inserted < insert_index {
    let left = run.queued[first_inserted]
    run.queued[first_inserted] = run.queued[insert_index]
    run.queued[insert_index] = left
    first_inserted += 1
    insert_index -= 1
  }
}

///|
fn unwatched(node : ReactiveNode) -> Unit {
  match node.kind {
    ComputedNode =>
      if (node.flags & RECURSED_CHECK) != 0 || computed_extra_reading(node) {
        node.flags = node.flags | UNWATCH_AFTER_UPDATE
      } else if node.deps is Some(_) {
        node.flags = MUTABLE | DIRTY
        dispose_all_deps_in_reverse(node)
      }
    // A resource can ask to be told when its signal loses its last reader.
    SignalNode =>
      match node.cleanup {
        Some(f) => untracked(f)
        None => ()
      }
    EffectNode => effect_oper(node)
    ScopeNode | TriggerNode | WatchNode => effect_scope_oper(node)
  }
}

///|
fn finish_computed_read(node : ReactiveNode) -> Unit {
  if (node.flags & (UNWATCH_AFTER_UPDATE | DISPOSE_AFTER_UPDATE)) == 0 { return }
  if (node.flags & RECURSED_CHECK) != 0 || computed_extra_reading(node) { return }
  let unwatched_during_read = (node.flags & UNWATCH_AFTER_UPDATE) != 0
  let disposed_during_read = (node.flags & DISPOSE_AFTER_UPDATE) != 0
  node.flags = node.flags & (UNWATCH_AFTER_UPDATE | DISPOSE_AFTER_UPDATE).lnot()
  if disposed_during_read || (unwatched_during_read && node.subs is None) {
    node.flags = MUTABLE | DIRTY
    dispose_all_deps_in_reverse(node)
  }
}

///|
/// Whether `dep` is neither a computed nor a signal (`!('getter' in dep) && !('currentValue' in dep)`).
fn effect_like(dep : ReactiveNode) -> Bool {
  match dep.kind {
    ComputedNode | SignalNode => false
    _ => true
  }
}

// ── index.ts ────────────────────────────────────────────────────────────────────────────────────────────────

///|
pub fn active_sub() -> ReactiveNode? {
  run.active_sub
}

///|
/// The node reading set; the one before.
pub fn set_active_sub(sub : ReactiveNode?) -> ReactiveNode? {
  let prev_sub = run.active_sub
  run.active_sub = sub
  prev_sub
}

///|
/// Materialize and return `run.owner`, invoking `run.owner_maker` at most once if a lazy owner is installed.
fn current_owner() -> ReactiveNode? {
  match run.owner {
    Some(o) => Some(o)
    None =>
      match run.owner_maker {
        Some(maker) => {
          let arg = run.owner_arg
          run.owner_maker = None
          run.owner_arg = -1
          let o = maker(arg)
          run.owner = o
          o
        }
        None => None
      }
  }
}

///|
/// What owns what is made now where nothing is reading (an effect or a scope made in `untracked`): set; the one before.
pub fn set_owner(owner : ReactiveNode?) -> ReactiveNode? {
  let prev = current_owner()
  run.owner = owner
  run.owner_maker = None
  run.owner_arg = -1
  prev
}

///|
/// Create an unattached scope node without allocating wrapper closures.
pub fn scope_new() -> ReactiveNode {
  ReactiveNode::new(MUTABLE, ScopeNode)
}

///|
/// Stop a scope node created with `scope_new`.
pub fn scope_stop(e : ReactiveNode) -> Unit {
  effect_scope_oper(e)
}

///|
/// Push the current owner state and install `owner` without materializing any outer lazy owner.
pub fn push_owner(owner : ReactiveNode?) -> Int {
  let depth = run.owner_stack.length()
  run.owner_stack.push(run.owner)
  run.owner_maker_stack.push(run.owner_maker)
  run.owner_arg_stack.push(run.owner_arg)
  run.owner = owner
  run.owner_maker = None
  run.owner_arg = -1
  depth
}

///|
/// Push the current owner state and install a lazy owner materialized on first demand by `maker(arg)`.
pub fn push_lazy_owner(maker : (Int) -> ReactiveNode?, arg : Int) -> Int {
  let depth = run.owner_stack.length()
  run.owner_stack.push(run.owner)
  run.owner_maker_stack.push(run.owner_maker)
  run.owner_arg_stack.push(run.owner_arg)
  run.owner = None
  run.owner_maker = Some(maker)
  run.owner_arg = arg
  depth
}

///|
/// Restore the owner state saved at `depth` by `push_owner` or `push_lazy_owner`.
pub fn pop_owner(depth : Int) -> Unit {
  let idx = run.owner_stack.length() - 1
  guard idx == depth && idx >= 0 else {
    @halt.saying("mismatched push_owner/pop_owner")
  }
  run.owner = run.owner_stack[idx]
  run.owner_maker = run.owner_maker_stack[idx]
  run.owner_arg = run.owner_arg_stack[idx]
  // Clear slots before popping so native RC releases any captured ReactiveNode/closure immediately.
  run.owner_stack[idx] = None
  run.owner_maker_stack[idx] = None
  run.owner_stack.unsafe_pop() |> ignore
  run.owner_maker_stack.unsafe_pop() |> ignore
  run.owner_arg_stack.unsafe_pop() |> ignore
}

///|
/// What is made now is owned by: what is reading, else the owner set (set_owner).
fn owner_now() -> ReactiveNode? {
  match run.active_sub {
    Some(s) => Some(s)
    None => current_owner()
  }
}

///|
pub fn batch_depth() -> Int {
  run.batch_depth
}

///|
pub fn start_batch() -> Unit {
  run.batch_depth += 1
}

///|
pub fn end_batch() -> Unit {
  run.batch_depth -= 1
  if run.batch_depth == 0 {
    flush()
  }
}

///|
/// The batch ended, as `end_batch`; but where a flush is under way, what it set is left to that flush, run in its turn
/// after what was queued before it, not in a flush begun inside it. Not alien-signals': its endBatch flushes inside the
/// effect that ends the batch, so a flush of N effects each ending a batch ran them each inside the one before, N deep
/// (Tree::at_cause: a change marking 400 structures overflowed the stack, 2026-11-12).
pub fn end_batch_in_turn() -> Unit {
  run.batch_depth -= 1
  if run.batch_depth == 0 && run.flushing == 0 {
    flush()
  }
}

///|
/// A signal holding `initial`, a value set the same as the last (same_value, or `same` said) told as no change.
pub fn[T : Eq] signal(initial : T, same? : (T, T) -> Bool) -> Signal[T] {
  signal_by(initial, same=same.unwrap_or(same_value))
}

///|
/// A signal told only by a new object (same_ref): for what has no value to compare (a handle, a function, a Json
/// tree the core gives anew only as it changes), said by name where it is made.
pub fn[T] signal_ref(initial : T) -> Signal[T] {
  signal_by(initial, same=same_ref)
}

///|
/// A signal whose set is the same as the last as `same` says.
pub fn[T] signal_by(initial : T, same~ : (T, T) -> Bool) -> Signal[T] {
  let state : SignalState[T] = { current: initial, pending: initial, same }
  Signal(
    ReactiveNode::new(
      MUTABLE,
      SignalNode,
      update=signal_update(state),
    ),
    state,
  )
}

///|
/// A computed: `getter` worked out (given what it made last) as it is read after what it read changed, what follows it
/// told only where it came to another value (same_value, or `same` said). `loc`: where it was made, said should it be
/// read as its first value is worked out (Computed::get).
#callsite(autofill(loc))
pub fn[T : Eq] computed(getter : (T?) -> T, same? : (T, T) -> Bool, loc~ : SourceLoc) -> Computed[T] {
  computed_by(getter, same=same.unwrap_or(same_value), loc~)
}

///|
/// A computed told only by a new object (same_ref), said by name where it is made: see signal_ref.
#callsite(autofill(loc))
pub fn[T] computed_ref(getter : (T?) -> T, loc~ : SourceLoc) -> Computed[T] {
  computed_by(getter, same=same_ref, loc~)
}

///|
/// A computed whose value is the same as the last as `same` says.
#callsite(autofill(loc))
pub fn[T] computed_by(getter : (T?) -> T, same~ : (T, T) -> Bool, loc~ : SourceLoc) -> Computed[T] {
  let state : ComputedState[T] = {
    value: None,
    getter,
    same,
    untracked_dispose: false,
    read_dependency: None,
    untracked_read: None,
    made_at: loc,
  }
  Computed(
    ReactiveNode::new(
      NONE,
      ComputedNode,
      update=computed_update(state),
    ),
    state,
  )
}

///|
/// A computed of `compute` over what `input` gives, `compute` worked out again only as that comes to be otherwise
/// (`same_in`, else same_value): `input` is read as a getter reads, so what it reads is followed, let go of as the
/// computed is unwatched (a watch at rest that holds something outside lets go of all it read: rest) and read anew as
/// it is read again, while what `compute` made last is kept for an input the same as the one it was made of, through
/// that too. `compute` reads nothing that follows: what it is worked out of is all in what `input` gives (untracked).
/// Told as `same` says, else same_value.
#callsite(autofill(loc))
pub fn[K : Eq, V : Eq] memo(
  input : () -> K,
  compute : (K) -> V,
  same_in? : (K, K) -> Bool,
  same? : (V, V) -> Bool,
  loc~ : SourceLoc,
) -> Computed[V] {
  let in_same = same_in.unwrap_or(same_value)
  // (the input the value kept was made of: kept by the computed's own value, whatever it read let go of meanwhile)
  let last_in : Ref[K?] = Ref(None)
  computed_by(
    fn(last) {
      let k = input()
      match (last, last_in.val) {
        (Some(v), Some(was)) if in_same(was, k) => v
        _ => {
          last_in.val = Some(k)
          untracked(fn() { compute(k) })
        }
      }
    },
    same=same.unwrap_or(same_value),
    loc~,
  )
}

///|
/// A computed which releases its dependencies after a one-off read outside the graph. When read by another signal,
/// its dependencies stay until the last reader leaves, just as for any computed. Only for what is read as nothing
/// reads (`active_sub()` None, a one-off `get`): a node's own derived value is a plain `computed`, which rests as the
/// node is parked and keeps what it read (`View::park`).
#callsite(autofill(loc))
pub fn[T : Eq] computed_scoped(
  getter : (T?) -> T,
  same? : (T, T) -> Bool,
  untracked_read? : (() -> T?)? = None,
  loc~ : SourceLoc,
) -> Computed[T] {
  computed_scoped_by(getter, same=same.unwrap_or(same_value), untracked_read~, loc~)
}

///|
/// computed_scoped told only by a new object (same_ref): see signal_ref.
#callsite(autofill(loc))
pub fn[T] computed_scoped_ref(
  getter : (T?) -> T,
  untracked_read? : (() -> T?)? = None,
  loc~ : SourceLoc,
) -> Computed[T] {
  computed_scoped_by(getter, same=same_ref, untracked_read~, loc~)
}

///|
/// computed_scoped whose value is the same as the last as `same` says.
#callsite(autofill(loc))
pub fn[T] computed_scoped_by(
  getter : (T?) -> T,
  same~ : (T, T) -> Bool,
  untracked_read? : (() -> T?)? = None,
  loc~ : SourceLoc,
) -> Computed[T] {
  let c = computed_by(getter, same~, loc~)
  holds_up(c.0)
  c.1.untracked_dispose = true
  c.1.untracked_read = untracked_read
  c
}

///|
/// A value whose graph readers also follow a shared resource. A one-off read acquires no resource and leaves no links.
#callsite(autofill(loc))
pub fn[T : Eq] computed_following(
  getter : (T?) -> T,
  dependency : Computed[Unit],
  same? : (T, T) -> Bool,
  loc~ : SourceLoc,
) -> Computed[T] {
  computed_following_by(getter, dependency, same=same.unwrap_or(same_value), loc~)
}

///|
/// computed_following whose value is the same as the last as `same` says.
#callsite(autofill(loc))
pub fn[T] computed_following_by(
  getter : (T?) -> T,
  dependency : Computed[Unit],
  same~ : (T, T) -> Bool,
  loc~ : SourceLoc,
) -> Computed[T] {
  let c = computed_scoped_by(getter, same~, loc~)
  c.1.read_dependency = Some(dependency)
  c
}

///|
/// What `start` makes (its effects) held while something reads the computed returned, as a resource is: made as its
/// first reader comes (its getter runs), stopped as its last reader leaves (what the getter linked let go of,
/// unwatched) or it is disposed, and made again as a reader comes back. The one way an effect is made in a getter
/// (effect_in_computed): said so where it is made. Its value is nothing, never a change: what reads it only follows it
/// (computed_following's dependency).
#callsite(autofill(loc))
pub fn held_while_read(start : () -> Unit, loc~ : SourceLoc) -> Computed[Unit] {
  computed_by(
    fn(_) {
      let was = run.held_at
      run.held_at = run.computing
      start()
      run.held_at = was
    },
    same=fn(_, _) { true },
    loc~,
  )
}

///|
/// An effect: `fn` run now, and again as what it read changes; the function that stops it. `loc`: where it was made,
/// said only where it is made as a watch reads (effect_in_watch), kept nowhere.
#callsite(autofill(loc))
pub fn effect(f : () -> Unit, loc~ : SourceLoc) -> () -> Unit {
  effect_of(
    fn() {
      f()
      None
    },
    loc,
  )
}

///|
/// An effect whose run returns its cleanup, run before it runs again and as it is stopped.
#callsite(autofill(loc))
pub fn effect_cleanup(f : () -> (() -> Unit), loc~ : SourceLoc) -> () -> Unit {
  effect_of(fn() { Some(f()) }, loc)
}

///|
/// Told as an effect is made while a watch reads (Watch::read): it is that watch's whatever owner is set (owner_now
/// takes what is reading first), and is let go as the watch reads anew, what it follows followed no longer (kitdemo's
/// pick and op checks, made in an after_build as a frame's watch read: nothing took the host's word, 2026-11-12). ui
/// says it as a fault (frame_watch.mbt), told where it was made; None: nothing told.
pub let effect_in_watch : Ref[((SourceLoc) -> Unit)?] = Ref(None)

///|
/// Told as an effect is made while a computed's getter runs (`run.computing`): a getter says what a value is and does
/// nothing; an effect made there follows on as the getter runs again (each run another) and is stopped by nothing
/// that reads the value, nor rests as its node is parked (sfbase's compose, a draft's effect, till 2026-11-16). ui
/// says it as a fault (frame_watch.mbt), told where it was made; None: nothing told.
pub let effect_in_computed : Ref[((SourceLoc) -> Unit)?] = Ref(None)

///|
/// Told as an effect is made while a view node is being constructed (view/untracked_read.mbt): bare effects do not
/// rest when their node is parked (`View::park`, `@signals.rest`). None: nothing told.
pub let on_effect_in_view : Ref[((SourceLoc) -> Unit)?] = Ref(None)

///|
fn effect_of(f : () -> (() -> Unit)?, loc : SourceLoc) -> () -> Unit {
  let e = ReactiveNode::new(WATCHING | RECURSED_CHECK, EffectNode, own=EffectOwn(f))
  if run.computing > run.held_at {
    match effect_in_computed.val {
      Some(told) => told(loc)
      None => ()
    }
  }
  match on_effect_in_view.val {
    Some(told) => told(loc)
    None => ()
  }
  let parent = owner_now()
  match parent {
    Some(p) if p.kind is WatchNode =>
      match effect_in_watch.val {
        Some(told) => told(loc)
        None => ()
      }
    _ => ()
  }
  let prev_sub = set_active_sub(Some(e))
  let saved_owner = push_owner(Some(e))
  match parent {
    Some(p) => {
      link(e, p, 0)
      p.flags = p.flags | HAS_CHILD_EFFECT
    }
    None => ()
  }
  run.run_depth += 1
  e.cleanup = f()
  run.run_depth -= 1
  run.active_sub = prev_sub
  pop_owner(saved_owner)
  if (e.flags & WATCHING) != 0 {
    e.flags = e.flags & (RECURSED_CHECK | RECURSED | DIRTY | PENDING).lnot()
  } else {
    e.flags = e.flags & RECURSED_CHECK.lnot()
  }
  fn() { effect_oper(e) }
}

///|
/// A scope: what `fn` makes (effects) stopped together by the function returned.
pub fn effect_scope(f : () -> Unit) -> () -> Unit {
  let e = ReactiveNode::new(MUTABLE, ScopeNode)
  let parent = owner_now()
  let prev_sub = set_active_sub(Some(e))
  let saved_owner = push_owner(Some(e))
  match parent {
    Some(p) => {
      link(e, p, 0)
      p.flags = p.flags | HAS_CHILD_EFFECT
    }
    None => ()
  }
  f()
  run.active_sub = prev_sub
  pop_owner(saved_owner)
  fn() { effect_scope_oper(e) }
}

///|
/// What `fn` reads told it changed (what follows it worked out again), whether or not it did.
pub fn trigger(f : () -> Unit) -> Unit {
  let sub = ReactiveNode::new(WATCHING | RECURSED_CHECK, TriggerNode)
  let prev_sub = set_active_sub(Some(sub))
  run.batch_depth += 1
  f()
  run.active_sub = prev_sub
  sub.flags = NONE
  let mut link = sub.deps
  enter_link_walk()
  while true {
    match link {
      Some(l) => {
        let dep = l.dep
        link = unlink(l, sub)
        match dep.subs {
          Some(subs) => {
            propagate(subs, run.run_depth != 0)
            shallow_propagate(subs)
          }
          None => ()
        }
      }
      None => break
    }
  }
  leave_link_walk()
  run.batch_depth -= 1
  if run.batch_depth == 0 {
    flush()
  }
}

///|
fn[T] update_computed(c : ReactiveNode, state : ComputedState[T]) -> Bool {
  if (c.flags & HAS_CHILD_EFFECT) != 0 {
    let mut link = c.deps_tail
    enter_link_walk()
    while true {
      match link {
        Some(l) => {
          let prev = l.prev_dep
          if effect_like(l.dep) {
            unlink(l, c) |> ignore
          }
          link = prev
        }
        None => break
      }
    }
    leave_link_walk()
  }
  c.deps_tail = None
  let deferred = c.flags & (UNWATCH_AFTER_UPDATE | DISPOSE_AFTER_UPDATE)
  c.flags = MUTABLE | RECURSED_CHECK | deferred
  let prev_sub = set_active_sub(Some(c))
  run.cycle += 1
  let old_value = state.value
  run.computing += 1
  let value = (state.getter)(old_value)
  run.computing -= 1
  state.value = Some(value)
  run.active_sub = prev_sub
  c.flags = c.flags & RECURSED_CHECK.lnot()
  purge_deps(c)
  finish_computed_read(c)
  computed_afters_due()
  match old_value {
    Some(old) => !(state.same)(old, value)
    None => true
  }
}

///|
fn[T] update_signal(s : ReactiveNode, state : SignalState[T]) -> Bool {
  s.flags = MUTABLE
  let was = state.current
  state.current = state.pending
  !(state.same)(was, state.current)
}

///|
fn run_effect(e : ReactiveNode) -> Unit {
  let flags = e.flags
  // (a watch told: what it read changed, it says so; what it read stays followed till it reads anew, Watch::read)
  if e.kind is WatchNode {
    guard e.own is WatchOwned(o) else { @halt.saying("a watch without its own") }
    // (at rest: stale, nothing it read asked whether it changed; it reads anew as it wakes, rest)
    if o.resting {
      e.flags = WATCHING
      o.stale = true
      o.marked_by = None
      return
    }
    let dirty = (flags & DIRTY) != 0 ||
      (
        (flags & PENDING) != 0 &&
        (match e.deps {
          Some(d) => check_dirty(d, e) is Dirty
          None => false
        })
      )
    e.flags = WATCHING
    if dirty {
      // (told where no set is under way (a batch's end): the set that marked it said, as it would be had it been told
      // as it was set)
      let was = setting.val
      if was is None {
        setting.val = o.marked_by
      }
      o.told()
      setting.val = was
    }
    o.marked_by = None
    return
  }
  if (flags & DIRTY) != 0 || ((flags & PENDING) != 0 && check_dirty(e.deps.unwrap(), e) is Dirty) {
    if (flags & HAS_CHILD_EFFECT) != 0 {
      let mut link = e.deps_tail
      enter_link_walk()
      while true {
        match link {
          Some(l) => {
            let prev = l.prev_dep
            if effect_like(l.dep) {
              unlink(l, e) |> ignore
            }
            link = prev
          }
          None => break
        }
      }
      leave_link_walk()
    }
    if e.cleanup is Some(_) {
      run_cleanup(e)
      if e.flags == 0 {
        return
      }
    }
    e.deps_tail = None
    e.flags = WATCHING | RECURSED_CHECK
    let prev_sub = set_active_sub(Some(e))
    let saved_owner = push_owner(Some(e))
    run.cycle += 1
    run.run_depth += 1
    if e.kind is EffectNode {
      guard e.own is EffectOwn(f) else { @halt.saying("an effect without its fn") }
      e.cleanup = f()
    }
    run.run_depth -= 1
    run.active_sub = prev_sub
    pop_owner(saved_owner)
    if (e.flags & WATCHING) != 0 {
      e.flags = e.flags & (RECURSED_CHECK | RECURSED | DIRTY | PENDING).lnot()
    } else {
      e.flags = e.flags & RECURSED_CHECK.lnot()
    }
    purge_deps(e)
  } else if e.deps is Some(_) {
    e.flags = WATCHING | (flags & HAS_CHILD_EFFECT)
  }
}

///|
fn flush() -> Unit {
  run.flushing += 1
  while run.notify_index < run.queued_length {
    let effect = run.queued[run.notify_index].unwrap()
    run.queued[run.notify_index] = None
    run.notify_index += 1
    run_effect(effect)
  }
  run.notify_index = 0
  run.queued_length = 0
  run.flushing -= 1
  // (the change told whole, every effect it set going run: what waits for that, in order; what one of them sets
  // flushed in its turn, what waits on that after it)
  if run.flushing == 0 && run.batch_depth == 0 && !run.draining {
    run.draining = true
    // (taken by where the queue is up to, not removed from its head: removing the first shifted all the rest down
    // each time, a change that asked 10⁴s of them (a long page's buttons each going together) held the desktop app's
    // main thread 3.2 s, 0.1.7302, 2026-11-05)
    let mut a = 0
    while a < run.afters.length() {
      let f = run.afters[a].unwrap()
      // Clearing an array keeps its unused slots. Drop the callback as it runs
      // so a completed change does not keep what its callbacks captured.
      run.afters[a] = None
      a += 1
      f()
    }
    run.afters.clear()
    run.draining = false
  }
}

///|
/// `f` done once the change being told now is told whole (the outermost flush of the batch or the set under way over,
/// every effect it set going run); none under way, now. Not alien-signals': a hook beside it, for what must see where
/// one change left things and never half of it (where a window's tree stands as the next change comes).
pub fn after_flush(f : () -> Unit) -> Unit {
  if run.flushing > 0 || run.batch_depth > 0 || run.draining {
    run.afters.push(Some(f))
  } else {
    f()
  }
}

///|
/// `f` done once no computed's getter runs (the outermost one over, its value kept); none running, now. Not
/// alien-signals': a hook beside it, for what comes from outside the graph as a getter runs (a made-up core answering
/// at once what a read asked it) and must be heard as a device's is, between what the app runs: told in the getter, it
/// runs what reads that computed, which reads it again half made. What it sets waits as ever for a change under way
/// (after_flush's).
pub fn after_computing(f : () -> Unit) -> Unit {
  if run.computing > 0 {
    run.computed_afters.push(f)
  } else {
    f()
  }
}

///|
/// The outermost getter over: what waited for it (after_computing) done, in order, read by nothing that reads now.
fn computed_afters_due() -> Unit {
  if run.computing > 0 || run.computed_afters.is_empty() {
    return
  }
  let due = run.computed_afters.copy()
  run.computed_afters.clear()
  // (an array emptied keeps what its slots held, counted as held: native's counting, moonbitlang/core's Array::clear)
  run.computed_afters.release_unused(placeholder=after_gone)
  let was = set_active_sub(None)
  for f in due {
    f()
  }
  run.active_sub = was
}

///|
/// Called when a graph node is read with no subscriber and outside an explicit untracked block.
// kept across runs: wire set by view/tester
// (held by its tests, not used by the app yet)
#warnings("-unused_value")
pub let on_untracked_read : Ref[((ReactiveNode) -> Unit)?] = Ref(None)

///|
fn report_untracked_read(node : ReactiveNode) -> Unit {
  if run.untracked_depth == 0 && on_untracked_read.val is Some(tell) {
    tell(node)
  }
}

///|
/// Number of newly queued readers at which a propagation is reported. Zero disables reporting.
// kept across runs: configured by the diagnostic consumer
// (held by its tests, not used by the app yet)
#warnings("-unused_value")
pub let fanout_limit : Ref[Int] = Ref(0)

///|
/// Called after propagation queues at least `fanout_limit` readers. The callback observes the graph without changing it.
// kept across runs: wire set by view/tester
// (held by its tests, not used by the app yet)
#warnings("-unused_value")
pub let on_fanout : Ref[((SourceLoc?, Int) -> Unit)?] = Ref(None)

///|
/// The computed's value, worked out again first if what it read changed since (computedOper).
pub fn[T] Computed::get(self : Computed[T]) -> T {
  let node = self.0
  let state = self.1
  if run.active_sub is None {
    match state.untracked_read {
      Some(read) => match read() {
        Some(value) => return value
        None => ()
      }
      None => ()
    }
  }
  if run.active_sub is Some(_) {
    match state.read_dependency {
      Some(dependency) => dependency.get()
      None => ()
    }
  }
  let untracked = state.untracked_dispose && run.active_sub is None
  let flags = node.flags
  let stale = if (flags & DIRTY) != 0 {
    true
  } else if (flags & PENDING) != 0 {
    match check_dirty(node.deps.unwrap(), node) {
      Dirty => true
      Clean => {
        node.flags = flags & PENDING.lnot()
        false
      }
      HoldPending => false
    }
  } else {
    false
  }
  if stale {
    if update_computed(node, state) {
      match node.subs {
        Some(subs) => shallow_propagate(subs)
        None => ()
      }
    }
  } else if flags == 0 {
    node.flags = MUTABLE | RECURSED_CHECK
    let prev_sub = set_active_sub(Some(node))
    run.computing += 1
    state.value = Some((state.getter)(None))
    run.computing -= 1
    run.active_sub = prev_sub
    node.flags = node.flags & RECURSED_CHECK.lnot()
    finish_computed_read(node)
    computed_afters_due()
  }
  track(node)
  // (read again from inside its own first working out: something its getter did ran what reads it, which read it back
  // half made; alien-signals' unwrap, silent on wasm-gc and leaving the graph mid-change)
  guard state.value is Some(value) else {
    @halt.saying(
      "a computed read as its first value is worked out (made at \{state.made_at}): what its getter did ran what reads it",
    )
  }
  if untracked && node.subs is None {
    unwatched(node)
  }
  value
}

///|
/// The signal's value (signalOper read): what was set, once it is read after.
pub fn[T] Signal::get(self : Signal[T]) -> T {
  let node = self.0
  let state = self.1
  if (node.flags & DIRTY) != 0 {
    if update_signal(node, state) {
      match node.subs {
        Some(subs) => shallow_propagate(subs)
        None => ()
      }
    }
  }
  track(node)
  state.current
}

///|
/// Where this computed was made.
// (held by its tests, not used by the app yet)
#warnings("-unused_value")
pub fn[T] Computed::made_at(self : Computed[T]) -> SourceLoc {
  self.1.made_at
}

///|
/// The signal set (signalOper write): what follows it told, unless it is the same as what was set.
#callsite(autofill(loc))
pub fn[T] Signal::set(self : Signal[T], value : T, loc~ : SourceLoc) -> Unit {
  let state = self.1
  let changed = !(state.same)(state.pending, value)
  state.pending = value
  if changed {
    let node = self.0
    node.flags = MUTABLE | DIRTY
    tell_set(node, loc)
  }
}

///|
/// Update the signal from its current value without subscribing the caller to this signal.
#callsite(autofill(loc))
pub fn[T] Signal::update(self : Signal[T], f : (T) -> T, loc~ : SourceLoc) -> Unit {
  let prev = self.untracked()
  self.set(f(prev), loc~)
}

///|
/// Record a changed write and tell what follows it, keeping the write's location through propagation and flush.
fn tell_set(node : ReactiveNode, loc : SourceLoc) -> Unit {
  if watch_reading.depth > 0 && watch_reading.sets.length() < 4 {
    watch_reading.sets.push(loc.to_string())
  }
  set_at.val = Some(loc)
  sets_count.val += 1
  if node.subs is Some(subs) {
    let was = setting.val
    setting.val = Some(loc)
    propagate(subs, run.run_depth != 0)
    if run.batch_depth == 0 {
      flush()
    }
    setting.val = was
  }
}

///|
/// What is reading now reads `dep` (`link(dep, activeSub, cycle)`, as computedOper and signalOper say it). Link's two
/// first checks, one of which holds for nearly every read (`dep` read just before; read next where it was read last
/// time), are made here, on the fields as they are and before anything is called: a reference bound to a name and
/// passed on is counted, under reference counting, and these looks then cost a count each.
fn track(dep : ReactiveNode) -> Unit {
  match run.active_sub {
    Some(sub) => {
      match sub.deps_tail {
        Some(p) => {
          if physical_equal(p.dep, dep) {
            return
          }
          if p.next_dep is Some(n) && physical_equal(n.dep, dep) {
            n.version = run.cycle
            sub.deps_tail = p.next_dep
            return
          }
        }
        None =>
          if sub.deps is Some(n) && physical_equal(n.dep, dep) {
            n.version = run.cycle
            sub.deps_tail = sub.deps
            return
          }
      }
      link(dep, sub, run.cycle)
    }
    None => report_untracked_read(dep)
  }
}

///|
fn run_cleanup(e : ReactiveNode) -> Unit {
  let cleanup = e.cleanup.unwrap()
  e.cleanup = None
  let prev_sub = run.active_sub
  run.active_sub = None
  cleanup()
  run.active_sub = prev_sub
}

///|
fn effect_oper(e : ReactiveNode) -> Unit {
  effect_scope_oper(e)
  if e.cleanup is Some(_) {
    run_cleanup(e)
  }
}

///|
fn effect_scope_oper(e : ReactiveNode) -> Unit {
  // (a watch stopped, by itself or by what owns it: it follows nothing from here, so it is stale, and gone: what kept
  // it by what it read keeps nothing by it, Watch::gone)
  if e.kind is WatchNode {
    guard e.own is WatchOwned(o) else { @halt.saying("a watch without its own") }
    o.stale = true
    o.gone = true
  }
  e.flags = NONE
  dispose_all_deps_in_reverse(e)
  match e.subs {
    Some(sub) => unlink(sub, sub.sub) |> ignore
    None => ()
  }
}

///|
/// All `sub` read let go, the last first: all of it, past how far a read under way has got (`deps_tail` is only that,
/// what it read before still after it: a watch let go as it reads anew), from where the list ends as each goes (what
/// one let go lets go in turn may take another of them with it).
fn dispose_all_deps_in_reverse(sub : ReactiveNode) -> Unit {
  let mut last = match sub.deps_tail {
    Some(t) => Some(t)
    None => sub.deps
  }
  while last is Some(l) && l.next_dep is Some(n) {
    last = Some(n)
  }
  sub.deps_tail = last
  while sub.deps_tail is Some(l) {
    unlink(l, sub) |> ignore
  }
}

///|
fn purge_deps(sub : ReactiveNode) -> Unit {
  let mut dep = match sub.deps_tail {
    Some(t) => t.next_dep
    None => sub.deps
  }
  if dep is None {
    return
  }
  enter_link_walk()
  while true {
    match dep {
      Some(d) => dep = unlink(d, sub)
      None => break
    }
  }
  leave_link_walk()
}

// ── not alien-signals': for what keeps computeds of its own, and lets them go ──────────────────────────────

///|
/// What the computed made last, not worked out again (none before it was first read).
pub fn[T] Computed::peek(self : Computed[T]) -> T? {
  let state = self.1
  state.value
}

///|
/// The computed let go of what it read (as unwatched does with a computed nothing reads any more): what it read no
/// longer holds it, and it is worked out anew if it is read again.
pub fn[T] Computed::dispose(self : Computed[T]) -> Unit {
  let node = self.0
  if (node.flags & RECURSED_CHECK) != 0 || computed_extra_reading(node) {
    node.flags = node.flags | DISPOSE_AFTER_UPDATE
  } else {
    unwatched(node)
  }
}

///|
/// Whether anything reads the signal (a computed, an effect).
pub fn[T] Signal::watched(self : Signal[T]) -> Bool {
  self.0.subs is Some(_)
}

///|
/// Whether any non-resting reader (an effect, or a live non-resting watch, directly or through computeds) reads the
/// signal. Resting watches (`o.resting == true`, e.g. on a parked nav page keeping holds) do not count as awake.
pub fn[T] Signal::watched_awake(self : Signal[T]) -> Bool {
  has_awake_sub(self.0, [])
}

///|
fn has_awake_sub(node : ReactiveNode, seen : Array[ReactiveNode]) -> Bool {
  let mut l = node.subs
  while l is Some(link) {
    let s = link.sub
    l = link.next_sub
    match s.kind {
      EffectNode => return true
      WatchNode =>
        match s.own {
          WatchOwned(o) if !o.gone && !o.resting => return true
          _ => ()
        }
      ComputedNode => {
        let mut visited = false
        for prev in seen {
          if physical_equal(prev, s) {
            visited = true
            break
          }
        }
        if !visited {
          seen.push(s)
          if has_awake_sub(s, seen) {
            return true
          }
        }
      }
      _ => ()
    }
  }
  false
}

///|
/// Tell a resource when the last graph reader of this signal leaves. The callback stays installed for later readers.
pub fn[T] Signal::on_unwatched(self : Signal[T], f : () -> Unit) -> Unit {
  self.0.cleanup = Some(f)
  holds_up(self.0)
}

///|
/// Whether anything reads the computed (a computed, an effect): what follows it keeps it.
pub fn[T] Computed::watched(self : Computed[T]) -> Bool {
  self.0.subs is Some(_)
}

///|
/// What `f` makes, nothing it reads followed by what is reading now.
pub fn[T] untracked(f : () -> T) -> T {
  let prev_sub = start_untracked()
  let v = f()
  end_untracked(prev_sub)
  v
}

///|
/// Nesting depth of the explicit untracked read or block under way.
// (held by its tests, not used by the app yet)
#warnings("-unused_value")
pub fn untracked_depth() -> Int {
  run.untracked_depth
}

///|
fn start_untracked() -> ReactiveNode? {
  run.untracked_depth += 1
  set_active_sub(None)
}

///|
fn end_untracked(prev_sub : ReactiveNode?) -> Unit {
  run.untracked_depth -= 1
  run.active_sub = prev_sub
}

///|
/// The signal's value as `untracked(fn() { s.get() })` reads it, with no function made to read it in.
pub fn[T] Signal::untracked(self : Signal[T]) -> T {
  let prev_sub = start_untracked()
  let v = self.get()
  end_untracked(prev_sub)
  v
}

///|
/// The computed's value as `untracked(fn() { c.get() })` reads it, with no function made to read it in.
pub fn[T] Computed::untracked(self : Computed[T]) -> T {
  let prev_sub = start_untracked()
  let v = self.get()
  end_untracked(prev_sub)
  v
}

///|
fn release_unwatched_resource(node : ReactiveNode) -> Unit {
  if node.holds && node.subs is None {
    unwatched(node)
  }
}

///|
/// Keep one-off values cached when they hold no resource. A resource only stays held while a subscriber reads it.
fn[T] Computed::get_releasing(self : Computed[T]) -> T {
  let value = self.get()
  if run.active_sub is None {
    release_unwatched_resource(self.0)
  }
  value
}

///|
fn[T] Computed::untracked_releasing(self : Computed[T]) -> T {
  let prev_sub = start_untracked()
  let value = self.get_releasing()
  end_untracked(prev_sub)
  value
}

///|
/// The computed worked out again as it is next read, whatever it read (what reads it told, as a signal set tells it):
/// for one built again for what is no signal (a part kept, Ctx::kept_part: its key, the pointer over it).
pub fn[T] Computed::invalidate(self : Computed[T]) -> Unit {
  let node = self.0
  node.flags = node.flags | DIRTY
  match node.subs {
    Some(subs) => {
      propagate(subs, run.run_depth != 0)
      if run.batch_depth == 0 {
        flush()
      }
    }
    None => ()
  }
}

///|
/// What `f` makes, what it reads read by the computed as well, as though its run had read it after what it read: what
/// is built for it after it ran (a list's rows, laid out after the part they are in was built). Let go as the
/// computed's run reads anew, as what it read is.
pub fn[T, U] Computed::reading(self : Computed[T], f : () -> U) -> U {
  let depth = computed_extra_reads.length()
  computed_extra_reads.push(Some(self.0))
  let prev_sub = set_active_sub(Some(self.0))
  let v = f()
  run.active_sub = prev_sub
  computed_extra_reads[depth] = None
  computed_extra_reads.unsafe_pop() |> ignore
  finish_computed_read(self.0)
  v
}

///|
/// What the computed read read by `to` as well, as though `to`'s run had read it after what it read (as
/// Computed::reading: a row's build, run by a computed of its own, read for the part it is in).
pub fn[T, U] Computed::lend(self : Computed[T], to : Computed[U]) -> Unit {
  let mut l = self.0.deps
  while true {
    match l {
      Some(d) => {
        link(d.dep, to.0, run.cycle)
        l = d.next_dep
      }
      None => break
    }
  }
}

// ── not alien-signals': what follows what a run read without running it again ──────────────────────────────

///|
/// A watch: what a run of `Watch::read` read, followed; as any of it changes (a signal set to another value, a
/// computed worked out to another), the watch is stale and `changed` is called, once, nothing of the run run again.
/// What reads anew (the next read) follows what that run reads. For what is worked out when asked, and asked only as
/// it is stale: a window's frame, built anew only where what its last build read changed.
/// What a watch's node holds: what it calls as it is told (as the batch it was marked in ends), and what as it is marked
/// (Watch::on_marked). One object, its states its fields (no cell of its own for each: a binding of a node's has one
/// watch, made and let go with the node, and each object more is an allocation and a free of every node).
priv struct WatchOwn {
  changed : () -> Unit
  mut marked : (() -> Unit)?
  /// stale (what its last read read changed, or it was never read); and stopped (Watch::stop, or by what owns it as
  /// that one stops: Watch::gone)
  mut stale : Bool
  mut gone : Bool
  /// the set that marked it, as it marked it (`setting`, None: a trigger, …): said as it is told (setting_at), where
  /// that is later (a batch's end) and no set is under way then
  mut marked_by : SourceLoc?
  /// where what it read was set again as its last read ran, the first few (Watch::set_as_read; none: nowhere)
  mut set_by : Array[String]?
  /// at rest (rest): following nothing, what it reads read untracked, till it is woken
  mut resting : Bool
}

///|
/// Told: once till it reads anew, what changes again meanwhile adding nothing to its being stale.
fn WatchOwn::told(self : WatchOwn) -> Unit {
  // (at rest, following what it read: stale, told as it wakes)
  if self.resting {
    self.stale = true
    return
  }
  if !self.stale {
    self.stale = true
    (self.changed)()
  }
}

///|
pub struct Watch {
  priv node : ReactiveNode
  priv own : WatchOwn
}

///|
/// How deep in watches' reads the run is, and where values were set in them (Signal::set's callers, the first few).
priv struct WatchReading {
  mut depth : Int
  sets : Array[String]
}

///|
// kept across runs: counts back to 0 as each read ends
let watch_reading : WatchReading = { depth: 0, sets: [] }

///|
/// A watch (Watch): stale until it is first read; `changed` called as what a read read first changes after it, once
/// till the next read.
pub fn watch(changed : () -> Unit) -> Watch {
  // (told, it runs nothing of what it read: what it read stays followed till it reads anew, run_effect)
  let own : WatchOwn = { changed, marked: None, stale: true, gone: false, marked_by: None, set_by: None, resting: false }
  let node = ReactiveNode::new(NONE, WatchNode, own=WatchOwned(own))
  // (made where an owner is set (set_owner: a scope that is not reading, an old view's): that owner's, let go with it;
  // not what is reading's, whose reading anew would let it go)
  match current_owner() {
    Some(p) => {
      link(node, p, 0)
      p.flags = p.flags | HAS_CHILD_EFFECT
    }
    None => ()
  }
  { node, own }
}

///|
/// What `f` makes, all it reads followed by the watch in place of what the last read read; not stale after it unless
/// what it read changed as it ran (a value it read set later in it), and then `changed` is called at its end, or it
/// was touched as it ran (Watch::touch), which it keeps. What
/// was reading before it does not read what it reads. An effect `f` makes is the watch's, whatever owner is set, and
/// is let go as it reads anew (told: effect_in_watch).
pub fn[T] Watch::read(self : Watch, f : () -> T) -> T {
  // (at rest: read, nothing followed, till it wakes and reads anew)
  if self.own.resting {
    return untracked(f)
  }
  let e = self.node
  if watch_reading.depth == 0 {
    watch_reading.sets.clear()
  }
  watch_reading.depth += 1
  let own = self.own
  own.set_by = None
  e.deps_tail = None
  e.flags = WATCHING | RECURSED_CHECK
  // (fresh from here: made stale again as it reads (Watch::touch: what it holds told as it is built), it stays so)
  own.stale = false
  let prev_sub = set_active_sub(Some(e))
  run.cycle += 1
  let v = f()
  run.active_sub = prev_sub
  watch_reading.depth -= 1
  e.flags = e.flags & RECURSED_CHECK.lnot()
  purge_deps(e)
  // (let go as it read (what owned it let go meanwhile): what it read after that let go too, none of it kept as read)
  if own.gone {
    e.flags = NONE
    dispose_all_deps_in_reverse(e)
    own.stale = true
    return v
  }
  // (what it read set again as it ran, after it was read: told then as what reads it is, the run still going)
  if (e.flags & (DIRTY | PENDING)) != 0 {
    let dirty = (e.flags & DIRTY) != 0 ||
      (match e.deps {
        Some(d) => check_dirty(d, e) is Dirty
        None => false
      })
    e.flags = WATCHING
    if dirty {
      own.set_by = Some(watch_reading.sets.copy())
      own.told()
    }
  }
  v
}

///|
/// Where values were set as the last read ran, where what it read changed as it ran (the first few; none where it did
/// not): what changed what it read as it read.
pub fn Watch::set_as_read(self : Watch) -> Array[String] {
  match self.own.set_by {
    Some(s) => s.copy()
    None => []
  }
}

///|
/// Whether what the read under way has read may have changed since it read it (a value it read set again as it
/// reads, or a computed it read told as what that read was): what it makes may be from before that. Asked of nothing,
/// no computed worked out again for it.
pub fn Watch::changed_as_read(self : Watch) -> Bool {
  (self.node.flags & (DIRTY | PENDING)) != 0
}

///|
/// Whether what the watch's last read read changed since (or it was never read).
pub fn Watch::is_stale(self : Watch) -> Bool {
  self.own.stale
}

///|
/// The watch stale, as though what it read changed (`changed` not called): read anew before it is relied on.
pub fn Watch::touch(self : Watch) -> Unit {
  self.own.stale = true
}

///|
/// Whether the watch was stopped (Watch::stop, or by what owned it as that stopped: a scope, an effect run again): it
/// follows nothing, and nothing that kept a thing by it may keep it so; a new one, owned where it is made again, may.
pub fn Watch::gone(self : Watch) -> Bool {
  self.own.gone
}

///|
/// Whether it is at rest (rest): what it read followed by none of it till it wakes.
pub fn Watch::resting(self : Watch) -> Bool {
  self.own.resting
}

///|
/// The watch let go of what it read: it follows nothing, and is stale.
pub fn Watch::stop(self : Watch) -> Unit {
  effect_scope_oper(self.node)
  self.own.stale = true
}

///|
/// Like `rest`, but returns `None` without allocating when `owner` (and its nested scopes) contains no newly rested
/// watches (e.g. a scope that only owns cleanups, or watches already resting whose holds were released).
pub fn rest_opt(owner : ReactiveNode, drop_holds? : Bool = true) -> (() -> Unit)? {
  match rest_in_opt(owner, None, drop_holds) {
    None => None
    Some(rested) =>
      Some(fn() {
        for o in rested {
          if o.resting {
            o.resting = false
            if o.stale && !o.gone {
              o.stale = false
              o.told()
            }
          }
        }
      })
  }
}

///|
/// What `owner` owns at rest (a scope's watches, and those of each scope it owns), each reading untracked as it is read
/// meanwhile and told nothing: one whose read holds something outside (ReactiveNode's `holds`: a core's topic) lets
/// go of what it read, so that is held for none of them; one that holds nothing keeps following what it read, only
/// stale as that changes (nothing of it worked out meanwhile: what it read is not asked whether it changed). What it
/// gives wakes them: each that let go, or is stale, told as though what it read changed, to read anew; the others
/// as they were. For what is put by to be made another's (a list's block kept for the next to come: mbui's
/// View::park).
pub fn rest(owner : ReactiveNode, drop_holds? : Bool = true) -> () -> Unit {
  match rest_opt(owner, drop_holds~) {
    Some(wake) => wake
    None => fn() {  }
  }
}

///|
fn rest_in_opt(e : ReactiveNode, rested : Array[WatchOwn]?, drop_holds : Bool) -> Array[WatchOwn]? {
  let mut acc = rested
  let mut l = e.deps
  while l is Some(link) {
    let d = link.dep
    l = link.next_dep
    match d.kind {
      WatchNode =>
        match d.own {
          WatchOwned(o) if !o.gone =>
            if !o.resting {
              if drop_holds && d.holds {
                dispose_all_deps_in_reverse(d)
                o.stale = true
              }
              o.resting = true
              match acc {
                Some(arr) => arr.push(o)
                None => acc = Some([o])
              }
            } else if drop_holds && d.holds && d.deps is Some(_) {
              // (already resting with holds kept: release holds now as it moves to shelf/kept_left)
              dispose_all_deps_in_reverse(d)
              o.stale = true
            }
          _ => ()
        }
      ScopeNode => acc = rest_in_opt(d, acc, drop_holds)
      _ => ()
    }
  }
  acc
}

///|
/// Where a signal was last set to another value (Signal::set's caller): what a watch told as it is set says what told
/// it (frame_watch.mbt's layout watch).
// kept across runs: written by each set
let set_at : Ref[SourceLoc?] = Ref(None)

///|
/// The set telling what follows it now (Signal::set, as it propagates and flushes): None while what is told comes of
/// anything else (a trigger, a computed found changed, a batch's end).
// kept across runs: set and put back within each set
let setting : Ref[SourceLoc?] = Ref(None)

///|
/// Where the signal being set now was set, while what follows it is told (a watch told as it is set: the place that
/// told it; told as a batch ends, the set in it that marked it); None when what is told comes of anything else, so it
/// is not the place of some earlier set.
pub fn setting_at() -> SourceLoc? {
  setting.val
}

///|
/// How many sets changed a value so far: what reads it before and after says whether any came between (ui's
/// Ctx::held, whether more came after what told a build).
// kept across runs: a count read only as a difference
let sets_count : Ref[Int] = Ref(0)

///|
pub fn sets_said() -> Int {
  sets_count.val
}

///|
/// Where a signal was last set to another value, as words ("" none).
pub fn last_set_at() -> String {
  match set_at.val {
    Some(l) => l.to_string()
    None => ""
  }
}

///|
/// Whether what the watch's last read read has changed by now, told or not yet (in a batch, before it ends): what is
/// worked out of it is pulled (a computed it read worked out again where what that read changed), nothing told, nothing
/// run but that. For what must read the latest at once (a size asked mid-change), not what waits for the change's end.
/// Found the same, it is watching again: a change after it marks it again (Watch::on_marked), in the same batch too.
pub fn Watch::changed_now(self : Watch) -> Bool {
  if self.own.stale {
    return true
  }
  let e = self.node
  let flags = e.flags
  if (flags & DIRTY) != 0 {
    return true
  }
  if (flags & PENDING) == 0 {
    return false
  }
  let res = match e.deps {
    Some(d) => check_dirty(d, e)
    None => Clean
  }
  // (looked at and found the same: watching again, as a watch told is as it runs (run_effect), so that what changes
  // next in the same batch marks it again; its place in the queue, if it has one, runs to nothing)
  if res is Clean {
    e.flags = WATCHING
  }
  res is Dirty
}

///|
/// `f` called as what the watch read changes, at once, in a batch too (before it is told as the batch ends): only to
/// note that it may be stale (a flag, a list), nothing read or set there. Whether it is is Watch::changed_now's to say.
pub fn Watch::on_marked(self : Watch, f : () -> Unit) -> Unit {
  self.own.marked = Some(f)
}

///|
/// What a slot of `computed_afters` past its end holds once they are run (computed_afters_due): none.
let after_gone : () -> Unit = fn() {  }
