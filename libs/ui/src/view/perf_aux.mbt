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
  mut room_mark_epoch : Int
  mut room_mark_for : Int
  room_mark_seen : Array[Int]
  room_mark_path : Array[Int]
  paint_map_bits : Array[Int]
  hand_ends_arr : Array[Double]
  mut hand_ends_max : Double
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
        room_mark_epoch: 1,
        room_mark_for: -1,
        room_mark_seen: [],
        room_mark_path: [],
        paint_map_bits: [],
        hand_ends_arr: [],
        hand_ends_max: -1.0,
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
    aux.room_mark_seen.clear()
    aux.room_mark_path.clear()
    aux.paint_map_bits.clear()
    aux.hand_ends_arr.clear()
    aux.hand_ends_max = -1.0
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
      aux.room_mark_epoch = next_epoch(aux.room_mark_epoch, aux.room_mark_seen)
      aux.ox_rev = aux.ox_rev + 1
    }
    None => ()
  }
}

///|
fn Tree::room_marks_invalidate(self : Tree) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) => {
      aux.room_mark_epoch = next_epoch(aux.room_mark_epoch, aux.room_mark_seen)
      aux.room_mark_for = self.rooming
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
      aux.room_mark_epoch = next_epoch(aux.room_mark_epoch, aux.room_mark_seen)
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
      aux.room_mark_epoch = next_epoch(aux.room_mark_epoch, aux.room_mark_seen)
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
      if at < aux.room_mark_seen.length() {
        aux.room_mark_seen.unsafe_set(at, 0)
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
      if at < aux.paint_map_bits.length() {
        aux.paint_map_bits.unsafe_set(at, 0)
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

///|
/// Bitmask flags returned by `Tree::paint_flags_of` so `Ctx::view_paint` checks liveness once per painted node and
/// skips cold per-node getters and allocations when features are inactive.
pub const PAINT_TURN : Int = 1

///|
pub const PAINT_GROUND_DRAWN : Int = 2

///|
pub const PAINT_ROOT_STACK : Int = 4

///|
pub const PAINT_GROWN_CUT : Int = 8

///|
pub const PAINT_LIFT : Int = 16

///|
pub const PAINT_LENS : Int = 32

///|
pub const PAINT_FADES_OR_SOFT : Int = 64

///|
pub const PAINT_STRETCH : Int = 128

///|
pub const PAINT_SECTION_SLOT : Int = 256

///|
pub const PAINT_OVER_SCRIM : Int = 512

///|
pub const PAINT_WORDS_EDGE : Int = 1024

///|
pub const PAINT_RIDES_SCROLL : Int = 2048

///|
const PAINT_MAP_SHOWN_BY : Int = 1

///|
const PAINT_MAP_SECTION_SLOT : Int = 2

///|
const PAINT_MAP_WORDS_EDGE : Int = 4

///|
const PAINT_MAP_SCROLL_HELD : Int = 8

///|
const PAINT_MAP_STICKY : Int = 16

///|
const PAINT_MAP_SEC_STICKY : Int = 32

///|
const PAINT_MAP_REVEAL : Int = 64

///|
const PAINT_MAP_MAGNIFIES : Int = 128

///|
const PAINT_MAP_CUT_ACROSS : Int = 256

///|
const PAINT_MAP_NOTCH : Int = 512

///|
const PAINT_MAP_SHADOW_OUT : Int = 1024

///|
const PAINT_MAP_EDGE_DASHED : Int = 2048

///|
const PAINT_MAP_CLIP_OUT : Int = 4096

///|
// kept across runs: empty sentinel array, never mutated
let empty_paint_bits : Array[Int] = []

///|
fn Tree::paint_map_set(self : Tree, at : Int, bit : Int) -> Unit {
  if at < 0 {
    return
  }
  let aux = self.perf_aux()
  ensure_int_slot(aux.paint_map_bits, at)
  aux.paint_map_bits.unsafe_set(at, aux.paint_map_bits.unsafe_get(at) | bit)
}

///|
fn Tree::paint_map_clear(self : Tree, at : Int, bit : Int) -> Unit {
  match self.perf_aux_opt() {
    Some(aux) if at >= 0 && at < aux.paint_map_bits.length() => {
      let cur = aux.paint_map_bits.unsafe_get(at)
      if (cur & bit) != 0 {
        aux.paint_map_bits.unsafe_set(at, cur ^ bit)
      }
    }
    _ => ()
  }
}

///|
fn Tree::paint_map_has(self : Tree, at : Int, bit : Int) -> Bool {
  match self.perf_aux_opt() {
    Some(aux) if at >= 0 && at < aux.paint_map_bits.length() =>
      (aux.paint_map_bits.unsafe_get(at) & bit) != 0
    _ => false
  }
}

///|
fn Tree::hand_ends_add(self : Tree, at : Double) -> Unit {
  let aux = self.perf_aux()
  aux.hand_ends_arr.push(at)
  if at > aux.hand_ends_max {
    aux.hand_ends_max = at
  }
}

///|
fn Tree::hand_ends_remove(self : Tree, at : Double) -> Double {
  match self.perf_aux_opt() {
    Some(aux) => {
      let arr = aux.hand_ends_arr
      let n = arr.length()
      for i = 0; i < n; i = i + 1 {
        if arr.unsafe_get(i) == at {
          let last = n - 1
          if i != last {
            arr.unsafe_set(i, arr.unsafe_get(last))
          }
          arr.unsafe_pop() |> ignore
          break
        }
      }
      if arr.is_empty() {
        aux.hand_ends_max = -1.0
      } else if at >= aux.hand_ends_max {
        let mut m = -1.0
        for i = 0; i < arr.length(); i = i + 1 {
          let v = arr.unsafe_get(i)
          if v > m {
            m = v
          }
        }
        aux.hand_ends_max = m
      }
      aux.hand_ends_max
    }
    None => {
      let mut end = -1.0
      for e in self.hand_ends {
        if e > end {
          end = e
        }
      }
      end
    }
  }
}

///|
fn Tree::hand_ends_max(self : Tree) -> Double {
  if self.hand_ends.is_empty() {
    return -1.0
  }
  match last_perf_aux.val {
    Some((t, aux)) if physical_equal(t, self) => aux.hand_ends_max
    _ =>
      match self.perf_aux_opt() {
        Some(aux) => aux.hand_ends_max
        None => {
          let mut end = -1.0
          for e in self.hand_ends {
            if e > end {
              end = e
            }
          }
          end
        }
      }
  }
}

///|
fn Tree::paint_map_bits_arr(self : Tree) -> Array[Int] {
  match last_perf_aux.val {
    Some((t, aux)) if physical_equal(t, self) => aux.paint_map_bits
    _ =>
      match self.perf_aux_opt() {
        Some(aux) => aux.paint_map_bits
        None => empty_paint_bits
      }
  }
}

///|
/// Compute the `PAINT_*` bitmask for a live node `n` at slot `at` using pre-fetched `look`, `map_bits`, and optional
/// non-slot order holder `holder_at` (`>= 0` when called from `each_drawn_in_order`, `-1` to resolve via `n.parent`).
fn Tree::node_paint_flags_fast(
  self : Tree,
  at : Int,
  holder_at : Int,
  n : Node,
  look : Look,
  map_bits : Int,
  paint_bits : Array[Int],
  paint_bits_len : Int,
  flying : Bool,
) -> Int {
  let mut flags = 0
  if look.turn != 0.0 {
    flags = flags | PAINT_TURN
  }
  let fi1 = n.flip_in.1
  if fi1 != 0.0 {
    flags = flags | PAINT_GROUND_DRAWN
    if fi1 > 0.0 {
      flags = flags | PAINT_GROWN_CUT
    }
  } else if ((map_bits & PAINT_MAP_SHOWN_BY) != 0 && self.shown_bys.contains(at)) ||
    !physical_equal(look.ground_drawn, ground_as_laid) ||
    n.flip_across.1 != 0.0 ||
    n.flip_round is Some(_) {
    flags = flags | PAINT_GROUND_DRAWN
  }
  let has_lift = flying && n.lift is Some(_)
  if has_lift {
    flags = flags | PAINT_LIFT
  }
  if !physical_equal(look.content_lens, default_content_lens) &&
    (look.content_lens.blur > 0.05 || look.content_lens.refraction > 0.05) {
    flags = flags | PAINT_LENS
  }
  if look.cut_soft ||
    (!physical_equal(look.fades, zero_quad_d) &&
    (look.fades.0 > 0.0 || look.fades.1 > 0.0 || look.fades.2 > 0.0 || look.fades.3 > 0.0)) {
    flags = flags | PAINT_FADES_OR_SOFT
  }
  if look.stretch != 0.0 {
    flags = flags | PAINT_STRETCH
  }
  if n.over_scrim {
    flags = flags | PAINT_OVER_SCRIM
  }
  let mut is_sec_slot = false
  if map_bits != 0 {
    if (map_bits & PAINT_MAP_SECTION_SLOT) != 0 {
      is_sec_slot = true
      match self.section_slots.get(at) {
        Some((g, _, _)) if g == n.gen => flags = flags | PAINT_SECTION_SLOT
        _ => ()
      }
    }
    if (map_bits & PAINT_MAP_WORDS_EDGE) != 0 {
      match self.words_edges.get(at) {
        Some((g, e)) if g == n.gen && e.0 > 0.0 => flags = flags | PAINT_WORDS_EDGE
        _ => ()
      }
    }
  }
  // When `holder_at` comes from `order_holder` and the node is neither lifted nor a deferred section slot,
  // `holder_at` is already the exact nearest non-slot ancestor, avoiding per-node parent pointer chases.
  if holder_at >= 0 && !has_lift && !is_sec_slot {
    if holder_at == 0 {
      if at > 0 && !n.slot && (n.over_all || n.stack >= 0) {
        flags = flags | PAINT_ROOT_STACK
      }
    } else if holder_at < paint_bits_len && (paint_bits.unsafe_get(holder_at) & PAINT_MAP_SCROLL_HELD) != 0 {
      let nodes = self.nodes
      let s = nodes.unsafe_get(holder_at).parent
      if s >= 0 && nodes.unsafe_get(s).scroll_held == holder_at {
        flags = flags | PAINT_RIDES_SCROLL
      }
    }
    return flags
  }
  let mut p = n.parent
  if p == 0 {
    if at > 0 && !n.slot && (n.over_all || n.stack >= 0) {
      flags = flags | PAINT_ROOT_STACK
    }
  } else if p > 0 {
    let nodes = self.nodes
    let mut pn = nodes.unsafe_get(p)
    if pn.slot {
      while pn.slot {
        p = pn.parent
        if p < 0 {
          break
        }
        pn = nodes.unsafe_get(p)
      }
      if p == 0 {
        if at > 0 && !n.slot && (n.over_all || n.stack >= 0) {
          flags = flags | PAINT_ROOT_STACK
        }
      } else if p > 0 && p < paint_bits_len && (paint_bits.unsafe_get(p) & PAINT_MAP_SCROLL_HELD) != 0 {
        let s = pn.parent
        if s >= 0 && nodes.unsafe_get(s).scroll_held == p {
          flags = flags | PAINT_RIDES_SCROLL
        }
      }
    } else if p < paint_bits_len && (paint_bits.unsafe_get(p) & PAINT_MAP_SCROLL_HELD) != 0 {
      let s = pn.parent
      if s >= 0 && nodes.unsafe_get(s).scroll_held == p {
        flags = flags | PAINT_RIDES_SCROLL
      }
    }
  }
  flags
}

///|
/// Snapshot bitmask of optional paint features active on live node `id`, checked with a single liveness lookup.
pub fn Tree::paint_flags_of(self : Tree, id : NodeId) -> Int {
  let at = id.at
  let nodes = self.nodes
  if at < 0 || at >= nodes.length() {
    return 0
  }
  let n = nodes.unsafe_get(at)
  if !n.live || n.gen != id.gen {
    return 0
  }
  let paint_bits = self.paint_map_bits_arr()
  let paint_bits_len = paint_bits.length()
  let map_bits = if at < paint_bits_len { paint_bits.unsafe_get(at) } else { 0 }
  self.node_paint_flags_fast(at, -1, n, n.look, map_bits, paint_bits, paint_bits_len, self.flights.length() > 0)
}

///|
/// Like `Tree::each_drawn_laid_or_past`, also passing each visited node's index in `order` directly without a wrapper
/// closure or per-node `order_pos_of` lookup.
pub fn Tree::each_drawn_laid_or_past_ord(
  self : Tree,
  f : (Int, Content, Double, Double, Double, Double, Double, Double) -> Bool,
  draws? : (Content) -> Bool,
  offsets? : (Content) -> Bool,
  draws_rev? : Int = -1,
) -> Unit {
  self.each_drawn_in_order(
    fn(ord, _, c, x, y, a, s, ux, uy) { f(ord, c, x, y, a, s, ux, uy) },
    drawing?=draws,
    offsets?,
    drawing_rev=draws_rev,
  )
}

///|
/// Like `Tree::each_drawn_laid_or_past_ord`, also supplying each visited node's `PAINT_*` bitmask computed directly from
/// the already-loaded `Node` and `Look` without per-node `paint_flags_of` calls or repeated `PerfAux` lookups.
pub fn Tree::each_drawn_paint_ord(
  self : Tree,
  f : (Int, Int, Content, Double, Double, Double, Double, Double, Double) -> Bool,
  draws? : (Content) -> Bool,
  offsets? : (Content) -> Bool,
  draws_rev? : Int = -1,
) -> Unit {
  self.each_drawn_in_order(
    f,
    drawing?=draws,
    offsets?,
    drawing_rev=draws_rev,
    want_flags=true,
  )
}
