// Per-Tree auxiliary caches for hot view operations (layout dirty-mark early stop, O(1) alone_due dedup,
// O(1) drawn-pivot guard, O(1) marked_up kids-seek early stop, and lazy memoized `estimate_origin_x`),
// kept beside `Tree` so `Tree` and `Node` C struct layouts stay unchanged.

///|
priv struct PerfAux {
  mut layout_mark_epoch : Int
  layout_mark_seen : Array[Int]
  mut alone_epoch : Int
  alone_queued_epoch : Array[Int]
  mut drawn_pivots : Int
  mut kids_seek_epoch : Int
  kids_seek_seen : Array[Int]
  mut measuring_at : Int
  mut measuring_ox_ready : Bool
  mut ox_rev : Int
  mut ox_cache_rev : Int
  mut ox_cache_places_rev : Int
  mut ox_cache_draws_rev : Int
  mut ox_cache_flex_gen : Int
  mut ox_cache_epoch : Int
  mut ox_eval_ok : Bool
  ox_unplaced_epoch : Array[Int]
  ox_unplaced_val : Array[Double]
  ox_placed_epoch : Array[Int]
  ox_placed_val : Array[Double]
  soft_min_seen : Array[Int]
  soft_min_due : Array[Int]
}

///|
// kept across runs: per-Tree side table + 1-slot MRU cache, cleared on `Tree::dispose`
let tree_perf_auxs : Ref[Array[(Tree, PerfAux)]] = Ref([])

///|
// kept across runs: 1-slot MRU cache for `Tree::perf_aux` / `perf_aux_opt`, cleared on `Tree::dispose`
let last_perf_aux : Ref[(Tree, PerfAux)?] = Ref(None)

///|
// kept across runs: zero-alloc scratch accumulators reset at the start of every `estimate_row_before_fast` call
let est_row_acc : Ref[Double] = Ref(0.0)

///|
// kept across runs: zero-alloc scratch counter reset at the start of every `estimate_row_before_fast` call
let est_row_count : Ref[Int] = Ref(0)

///|
fn Tree::perf_aux_opt(self : Tree) -> PerfAux? {
  match last_perf_aux.val {
    Some((t, aux)) if physical_equal(t, self) => return Some(aux)
    _ => ()
  }
  for entry in tree_perf_auxs.val {
    if physical_equal(entry.0, self) {
      last_perf_aux.val = Some(entry)
      return Some(entry.1)
    }
  }
  None
}

///|
fn Tree::perf_aux(self : Tree) -> PerfAux {
  match self.perf_aux_opt() {
    Some(aux) => aux
    None => {
      let aux : PerfAux = {
        layout_mark_epoch: 1,
        layout_mark_seen: [],
        alone_epoch: 1,
        alone_queued_epoch: [],
        drawn_pivots: 0,
        kids_seek_epoch: 1,
        kids_seek_seen: [],
        measuring_at: -1,
        measuring_ox_ready: false,
        ox_rev: 1,
        ox_cache_rev: 0,
        ox_cache_places_rev: -1,
        ox_cache_draws_rev: -1,
        ox_cache_flex_gen: -1,
        ox_cache_epoch: 1,
        ox_eval_ok: true,
        ox_unplaced_epoch: [],
        ox_unplaced_val: [],
        ox_placed_epoch: [],
        ox_placed_val: [],
        soft_min_seen: [],
        soft_min_due: [],
      }
      let pair = (self, aux)
      tree_perf_auxs.val.push(pair)
      last_perf_aux.val = Some(pair)
      aux
    }
  }
}

///|
fn Tree::perf_aux_clear(self : Tree) -> Unit {
  match last_perf_aux.val {
    Some((t, _)) if physical_equal(t, self) => last_perf_aux.val = None
    _ => ()
  }
  let arr = tree_perf_auxs.val
  let mut found = -1
  for i = 0; i < arr.length(); i = i + 1 {
    if physical_equal(arr[i].0, self) {
      found = i
      break
    }
  }
  if found >= 0 {
    let (_, aux) = arr.remove(found)
    aux.layout_mark_seen.clear()
    aux.alone_queued_epoch.clear()
    aux.kids_seek_seen.clear()
    aux.ox_unplaced_epoch.clear()
    aux.ox_unplaced_val.clear()
    aux.ox_placed_epoch.clear()
    aux.ox_placed_val.clear()
    aux.soft_min_seen.clear()
    aux.soft_min_due.clear()
    tree_perf_auxs.val = if arr.is_empty() { [] } else { arr.copy() }
  }
}

///|
fn ensure_int_slot(arr : Array[Int], idx : Int) -> Unit {
  while arr.length() <= idx {
    arr.push(0)
  }
}

///|
fn ensure_ox_slot(epochs : Array[Int], vals : Array[Double], idx : Int) -> Unit {
  while epochs.length() <= idx {
    epochs.push(0)
    vals.push(0.0)
  }
}

///|
fn Tree::ox_invalidate(self : Tree) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => aux.ox_rev = aux.ox_rev + 1
    None => ()
  }
}

///|
/// Run `@flex.measured_height` and invalidate `layout_mark_epoch` because `size_node -> touch`
/// clears `dirty = false` outside `@flex.compute` without advancing `@flex.computes()`.
fn Tree::measured_height_of(self : Tree, node : @flex.Node, width : Double) -> Double {
  self.flush_soft_min()
  let h = @flex.measured_height(node, width)
  self.layout_marks_invalidate()
  h
}

///|
/// Run `@flex.measured_width` and invalidate `layout_mark_epoch` for the same reason as `measured_height_of`.
fn Tree::measured_width_of(self : Tree, node : @flex.Node, height : Double) -> Double {
  self.flush_soft_min()
  let w = @flex.measured_width(node, height)
  self.layout_marks_invalidate()
  w
}

///|
/// Queue node `at` for deferred `soft_min_applied_now` before the next flex compute/measure,
/// deduplicating repeated setter calls on the same dirty node in O(1).
fn Tree::soft_min_queue(self : Tree, at : Int) -> Unit {
  let aux = self.perf_aux()
  ensure_int_slot(aux.soft_min_seen, at)
  if aux.soft_min_seen.unsafe_get(at) == 0 {
    aux.soft_min_seen.unsafe_set(at, 1)
    aux.soft_min_due.push(at)
  }
}

///|
/// Recompute queued `soft_min` values once per dirty node right before flex layout or measurement.
/// Pops entries and clears `soft_min_seen` before running `soft_min_applied_now` so reentrant
/// `flush_soft_min` calls (e.g. a synchronous frame inside `on_due`) cannot read past `due` or drop
/// newly queued slots.
fn Tree::flush_soft_min(self : Tree) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => {
      let due = aux.soft_min_due
      if due.is_empty() {
        return
      }
      let seen = aux.soft_min_seen
      while !due.is_empty() {
        let at = due.unsafe_pop()
        if at >= 0 && at < seen.length() {
          seen.unsafe_set(at, 0)
        }
        if at >= 0 && at < self.nodes.length() && self.nodes.unsafe_get(at).live {
          self.soft_min_applied_now(at)
        }
      }
    }
    None => ()
  }
}

///|
/// Advance a positive monotonic epoch stamp, clearing `stamps` on 32-bit signed
/// wrap-around (`Int` max = 2147483647) so stale stamps never collide with epoch `1`.
fn next_epoch(cur : Int, stamps : Array[Int]) -> Int {
  if cur >= 2147483647 || cur < 0 {
    for i = 0; i < stamps.length(); i = i + 1 {
      stamps.unsafe_set(i, 0)
    }
    1
  } else {
    cur + 1
  }
}

///|
/// Advance a positive monotonic epoch stamp backed by two parallel stamp arrays.
fn next_epoch_pair(cur : Int, stamps_a : Array[Int], stamps_b : Array[Int]) -> Int {
  if cur >= 2147483647 || cur < 0 {
    for i = 0; i < stamps_a.length(); i = i + 1 {
      stamps_a.unsafe_set(i, 0)
    }
    for i = 0; i < stamps_b.length(); i = i + 1 {
      stamps_b.unsafe_set(i, 0)
    }
    1
  } else {
    cur + 1
  }
}

///|
fn Tree::layout_marks_invalidate(self : Tree) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => {
      aux.layout_mark_epoch = next_epoch(aux.layout_mark_epoch, aux.layout_mark_seen)
      aux.ox_rev = aux.ox_rev + 1
    }
    None => ()
  }
}

///|
fn Tree::alone_marks_invalidate(self : Tree) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => {
      aux.alone_epoch = next_epoch(aux.alone_epoch, aux.alone_queued_epoch)
      aux.layout_mark_epoch = next_epoch(aux.layout_mark_epoch, aux.layout_mark_seen)
      aux.ox_rev = aux.ox_rev + 1
    }
    None => ()
  }
}

///|
fn Tree::kids_seek_invalidate(self : Tree) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => aux.kids_seek_epoch = next_epoch(aux.kids_seek_epoch, aux.kids_seek_seen)
    None => ()
  }
}

///|
fn Tree::reparent_invalidate(self : Tree) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => {
      aux.layout_mark_epoch = next_epoch(aux.layout_mark_epoch, aux.layout_mark_seen)
      aux.kids_seek_epoch = next_epoch(aux.kids_seek_epoch, aux.kids_seek_seen)
      aux.ox_rev = aux.ox_rev + 1
    }
    None => ()
  }
}

///|
fn Tree::perf_slot_recycled(self : Tree, at : Int) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => {
      if at < aux.layout_mark_seen.length() {
        aux.layout_mark_seen.unsafe_set(at, 0)
      }
      if at < aux.alone_queued_epoch.length() {
        aux.alone_queued_epoch.unsafe_set(at, 0)
      }
      if at < aux.kids_seek_seen.length() {
        aux.kids_seek_seen.unsafe_set(at, 0)
      }
      if at < aux.soft_min_seen.length() {
        aux.soft_min_seen.unsafe_set(at, 0)
      }
      aux.ox_rev = aux.ox_rev + 1
    }
    None => ()
  }
}

///|
fn Tree::drawn_pivots_add(self : Tree, delta : Int) -> Unit {
  let aux = self.perf_aux()
  aux.drawn_pivots = aux.drawn_pivots + delta
}

///|
fn Tree::has_drawn_pivots(self : Tree) -> Bool {
  match self.perf_aux_opt() {
    Some(aux) => aux.drawn_pivots > 0
    None => false
  }
}

///|
fn Tree::alone_due_push(self : Tree, aux : PerfAux, at : Int) -> Unit {
  ensure_int_slot(aux.alone_queued_epoch, at)
  let ep = aux.alone_epoch
  if aux.alone_queued_epoch.unsafe_get(at) != ep {
    aux.alone_queued_epoch.unsafe_set(at, ep)
    self.alone_due.push(at)
  }
}

///|
fn Tree::alone_due_popped(self : Tree, at : Int) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) if at >= 0 && at < aux.alone_queued_epoch.length() =>
      aux.alone_queued_epoch.unsafe_set(at, 0)
    _ => ()
  }
}

///|
fn Tree::estimate_row_before_fast(
  self : Tree,
  kids : Array[Int],
  target : Int,
  gap_col : Double,
) -> Bool {
  for k in kids {
    if k == target {
      return true
    }
    let s = self.nodes.unsafe_get(k)
    if !s.live || s.out {
      continue
    }
    if s.slot {
      if self.estimate_row_before_fast(s.kids, target, gap_col) {
        return true
      }
      continue
    }
    let st = s.flex.style
    if st.position is @flex.Absolute || st.display is @flex.DisplayNone {
      continue
    }
    let w_known = s.placed || st.width_kind() == @flex.LEN_PT
    if w_known {
      let w = if s.placed { s.lw } else { st.width_value() }
      if est_row_count.val > 0 {
        est_row_acc.val = est_row_acc.val + gap_col
      }
      let ml = if st.margin_left_kind() == @flex.LEN_PT { st.margin_left_value() } else { 0.0 }
      let mr = if st.margin_right_kind() == @flex.LEN_PT { st.margin_right_value() } else { 0.0 }
      est_row_acc.val = est_row_acc.val + ml + w + mr
      est_row_count.val = est_row_count.val + 1
    }
  }
  false
}

///|
fn Tree::ox_eval_placed(self : Tree, aux : PerfAux, epoch : Int, start : Int) -> Double {
  let len = self.nodes.length()
  let mut cur = start
  while cur >= 0 && cur < len && self.nodes.unsafe_get(cur).slot {
    cur = self.nodes.unsafe_get(cur).parent
  }
  if cur < 0 || cur >= len {
    aux.ox_eval_ok = true
    return 0.0
  }
  if cur < aux.ox_placed_epoch.length() && aux.ox_placed_epoch.unsafe_get(cur) == epoch {
    aux.ox_eval_ok = true
    return aux.ox_placed_val.unsafe_get(cur)
  }
  let m = self.nodes.unsafe_get(cur)
  let mut self_x = m.lx
  let mut cacheable = true
  if m.scroll_off is Some(_) {
    self_x = self_x + self.scroll_off_now(m).0
    cacheable = false
  }
  let above_x = self.ox_eval_placed(aux, epoch, m.parent)
  let total = self_x + above_x
  let ok = cacheable && aux.ox_eval_ok
  aux.ox_eval_ok = ok
  if ok {
    ensure_ox_slot(aux.ox_placed_epoch, aux.ox_placed_val, cur)
    aux.ox_placed_epoch.unsafe_set(cur, epoch)
    aux.ox_placed_val.unsafe_set(cur, total)
  }
  total
}

///|
fn Tree::ox_eval(self : Tree, aux : PerfAux, epoch : Int, at : Int) -> Double {
  let len = self.nodes.length()
  if at < 0 || at >= len {
    aux.ox_eval_ok = true
    return 0.0
  }
  if at < aux.ox_unplaced_epoch.length() && aux.ox_unplaced_epoch.unsafe_get(at) == epoch {
    aux.ox_eval_ok = true
    return aux.ox_unplaced_val.unsafe_get(at)
  }
  let n = self.nodes.unsafe_get(at)
  if n.placed {
    let mut self_x = n.lx
    let mut cacheable = true
    if n.scroll_off is Some(_) {
      self_x = self_x + self.scroll_off_now(n).0
      cacheable = false
    }
    let above_x = self.ox_eval_placed(aux, epoch, n.parent)
    let total = self_x + above_x
    let ok = cacheable && aux.ox_eval_ok
    aux.ox_eval_ok = ok
    if ok {
      ensure_ox_slot(aux.ox_unplaced_epoch, aux.ox_unplaced_val, at)
      aux.ox_unplaced_epoch.unsafe_set(at, epoch)
      aux.ox_unplaced_val.unsafe_set(at, total)
      ensure_ox_slot(aux.ox_placed_epoch, aux.ox_placed_val, at)
      aux.ox_placed_epoch.unsafe_set(at, epoch)
      aux.ox_placed_val.unsafe_set(at, total)
    }
    return total
  }
  let mut x = if n.flex.style.margin_left_kind() == @flex.LEN_PT {
    n.flex.style.margin_left_value()
  } else {
    0.0
  }
  let mut cur = n.parent
  while cur >= 0 && cur < len && self.nodes.unsafe_get(cur).slot {
    cur = self.nodes.unsafe_get(cur).parent
  }
  if cur < 0 || cur >= len {
    ensure_ox_slot(aux.ox_unplaced_epoch, aux.ox_unplaced_val, at)
    aux.ox_unplaced_epoch.unsafe_set(at, epoch)
    aux.ox_unplaced_val.unsafe_set(at, x)
    aux.ox_eval_ok = true
    return x
  }
  let m = self.nodes.unsafe_get(cur)
  let st = m.flex.style
  if st.padding_left_kind() == @flex.LEN_PT {
    x = x + st.padding_left_value()
  }
  if st.border_left_kind() == @flex.LEN_PT {
    x = x + st.border_left_value()
  }
  if st.direction is @flex.Row {
    let gap_col = if st.gap_col_kind() == @flex.LEN_PT { st.gap_col_value() } else { 0.0 }
    est_row_acc.val = 0.0
    est_row_count.val = 0
    if self.estimate_row_before_fast(m.kids, at, gap_col) && est_row_count.val > 0 {
      x = x + est_row_acc.val + gap_col
    }
  }
  let anc_x = self.ox_eval(aux, epoch, cur)
  let total = x + anc_x
  if aux.ox_eval_ok {
    ensure_ox_slot(aux.ox_unplaced_epoch, aux.ox_unplaced_val, at)
    aux.ox_unplaced_epoch.unsafe_set(at, epoch)
    aux.ox_unplaced_val.unsafe_set(at, total)
  }
  total
}

///|
fn Tree::estimate_origin_x_with_aux(self : Tree, aux : PerfAux, at : Int) -> Double {
  if at < 0 || at >= self.nodes.length() {
    return 0.0
  }
  let flex_gen = @flex.computes()
  if aux.ox_cache_rev != aux.ox_rev ||
    aux.ox_cache_places_rev != self.places_rev ||
    aux.ox_cache_draws_rev != self.draws_rev ||
    aux.ox_cache_flex_gen != flex_gen {
    aux.ox_cache_epoch = next_epoch_pair(
      aux.ox_cache_epoch,
      aux.ox_unplaced_epoch,
      aux.ox_placed_epoch,
    )
    aux.ox_cache_rev = aux.ox_rev
    aux.ox_cache_places_rev = self.places_rev
    aux.ox_cache_draws_rev = self.draws_rev
    aux.ox_cache_flex_gen = flex_gen
  }
  self.ox_eval(aux, aux.ox_cache_epoch, at)
}

///|
/// Revision of the tree's draw order when up to date and non-empty, or -1 when `order_due` or empty.
pub fn Tree::order_rev(self : Tree) -> Int {
  if self.order_due || self.order.is_empty() {
    -1
  } else {
    self.work.orders
  }
}

///|
/// Position of live node `id` in the current draw order (`>= 0`), or -1 when `order_due`, dead, or not in `order`.
pub fn Tree::order_pos_of(self : Tree, id : NodeId) -> Int {
  if self.order_due || id.at < 0 || id.at >= self.nodes.length() || id.at >= self.order_of.length() {
    return -1
  }
  let n = self.nodes.unsafe_get(id.at)
  if !n.live || n.gen != id.gen {
    return -1
  }
  self.order_of.unsafe_get(id.at)
}

///|
/// Exclusive end index in `order` of the subtree rooted at draw-order position `ord`, or -1 when `order_due` or out of
/// range.
pub fn Tree::order_end_at(self : Tree, ord : Int) -> Int {
  if self.order_due || ord < 0 || ord >= self.order_end.length() {
    -1
  } else {
    self.order_end.unsafe_get(ord)
  }
}
