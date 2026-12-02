// What a node lends what it holds (View::lends): a value of a kind (a Lent), found by any node under it however late
// it is made (shown by a structure's binding long after what made the lender returned), from itself up (View::lent):
// the nearest lender's. Nothing global said round a making and taken back after it: what is made later is under the
// same nodes, and finds the same. Of a node's making, not followed: what changes is a signal's, read through it.

///|
/// Non-generic storage & flat open-addressed `node.at -> index` lookup table for `Lent[T]`, keeping `View::lends` and
/// `View::lent` as thin generic shells over non-generic bodies so MoonBit C builds do not monomorphize the ancestor
/// walk and hash table per `T`.
priv struct LentIndex {
  views : Array[View]
  mut idx_keys : FixedArray[Int]
  mut idx_vals : FixedArray[Int]
  mut idx_dirty : Bool
}

///|
/// A kind of value nodes lend what they hold (View::lends), each lender's kept by it till it is let go.
pub struct Lent[T] {
  priv index : LentIndex
  priv values : Array[T]
}

///|
/// A kind of value lent, none lent yet.
pub fn[T] Lent::new() -> Lent[T] {
  { index: { views: [], idx_keys: [], idx_vals: [], idx_dirty: false }, values: [] }
}

///|
fn lent_insert_slot(keys : FixedArray[Int], vals : FixedArray[Int], at : Int, j : Int) -> Unit {
  let mask = keys.length() - 1
  let mut slot = (at * 0x9e3779b1) & mask
  while true {
    let k = keys.unsafe_get(slot)
    if k < 0 {
      keys.unsafe_set(slot, at)
      vals.unsafe_set(slot, j)
      return
    }
    if k == at {
      vals.unsafe_set(slot, -2)
      return
    }
    slot = (slot + 1) & mask
  }
}

///|
fn lent_rebuild_index(idx : LentIndex) -> Unit {
  let n = idx.views.length()
  let need = n * 2 + 4
  let (keys, vals) = if idx.idx_keys.length() >= need {
    idx.idx_keys.fill(-1)
    idx.idx_vals.fill(-1)
    (idx.idx_keys, idx.idx_vals)
  } else {
    let mut cap = 16
    while cap < need {
      cap = cap << 1
    }
    let k = FixedArray::make(cap, -1)
    let v = FixedArray::make(cap, -1)
    idx.idx_keys = k
    idx.idx_vals = v
    (k, v)
  }
  for j = 0; j < n; j = j + 1 {
    lent_insert_slot(keys, vals, idx.views.unsafe_get(j).at, j)
  }
  idx.idx_dirty = false
}

///|
fn lent_index_get(keys : FixedArray[Int], vals : FixedArray[Int], at : Int) -> Int {
  if at < 0 {
    return -1
  }
  let mask = keys.length() - 1
  let mut slot = (at * 0x9e3779b1) & mask
  while true {
    let k = keys.unsafe_get(slot)
    if k == at {
      return vals.unsafe_get(slot)
    }
    if k < 0 {
      return -1
    }
    slot = (slot + 1) & mask
  }
  -1
}

///|
fn lent_search(idx : LentIndex, target : View) -> Int {
  let views = idx.views
  let n = views.length()
  if n > 4 {
    if idx.idx_dirty || idx.idx_keys.length() < n * 2 + 4 {
      lent_rebuild_index(idx)
    }
    let h = lent_index_get(idx.idx_keys, idx.idx_vals, target.at)
    if h >= 0 {
      return if views.unsafe_get(h).same(target) { h } else { -1 }
    }
    if h == -1 {
      return -1
    }
  }
  for i = 0; i < n; i = i + 1 {
    if views.unsafe_get(i).same(target) {
      return i
    }
  }
  -1
}

///|
fn lent_push_view(idx : LentIndex, v : View) -> Unit {
  let j = idx.views.length()
  idx.views.push(v)
  let n = j + 1
  if !idx.idx_dirty && idx.idx_keys.length() >= n * 2 + 4 {
    lent_insert_slot(idx.idx_keys, idx.idx_vals, v.at, j)
  } else {
    idx.idx_dirty = true
  }
}

///|
/// Removes unique key `at` from `(keys, vals)` using linear-probing backward-shift deletion. Returns `false` if `at`
/// is negative, missing, or marked `-2` (multi-tree duplicate `at`), in which case the caller falls back to
/// `idx.idx_dirty = true`.
fn lent_delete_slot(keys : FixedArray[Int], vals : FixedArray[Int], at : Int) -> Bool {
  if at < 0 {
    return false
  }
  let mask = keys.length() - 1
  let mut slot = (at * 0x9e3779b1) & mask
  while true {
    let k = keys.unsafe_get(slot)
    if k < 0 {
      return false
    }
    if k == at {
      if vals.unsafe_get(slot) == -2 {
        return false
      }
      break
    }
    slot = (slot + 1) & mask
  }
  let mut hole = slot
  let mut next = (hole + 1) & mask
  while true {
    let nk = keys.unsafe_get(next)
    if nk < 0 {
      keys.unsafe_set(hole, -1)
      vals.unsafe_set(hole, -1)
      return true
    }
    let home = (nk * 0x9e3779b1) & mask
    if ((hole - home) & mask) < ((next - home) & mask) {
      keys.unsafe_set(hole, nk)
      vals.unsafe_set(hole, vals.unsafe_get(next))
      hole = next
    }
    next = (next + 1) & mask
  }
  true
}

///|
/// Updates `at`'s slot value from `old_idx` to `new_idx` after a swap-remove. Multi-tree duplicate slots (`-2`) remain
/// valid without modification because the set of views sharing `at` still has at least two entries.
fn lent_update_slot(keys : FixedArray[Int], vals : FixedArray[Int], at : Int, old_idx : Int, new_idx : Int) -> Bool {
  if at < 0 {
    return false
  }
  let mask = keys.length() - 1
  let mut slot = (at * 0x9e3779b1) & mask
  while true {
    let k = keys.unsafe_get(slot)
    if k < 0 {
      return false
    }
    if k == at {
      let cur = vals.unsafe_get(slot)
      if cur == old_idx {
        vals.unsafe_set(slot, new_idx)
        return true
      }
      return cur == -2
    }
    slot = (slot + 1) & mask
  }
  false
}

///|
/// Swap-removes `target` from `idx.views`, returning `(removed_index, last_index)` so the caller can mirror the swap
/// on `values`, or `(-1, -1)` if `target` was already absent.
fn lent_remove_view(idx : LentIndex, target : View) -> (Int, Int) {
  let i = lent_search(idx, target)
  if i < 0 {
    return (-1, -1)
  }
  let last = idx.views.length() - 1
  let moved_at = if i != last {
    let moved = idx.views.unsafe_get(last)
    idx.views[i] = moved
    moved.at
  } else {
    -1
  }
  if last == 0 {
    idx.views.unsafe_pop() |> ignore
    idx.views.shrink_to_fit()
    idx.idx_keys = []
    idx.idx_vals = []
    idx.idx_dirty = false
  } else {
    // O(1) slot release: overwrite the popped slot with live element 0; only sweep the unused tail when index 0 itself
    // was replaced so no removed View or Tree reference is ever retained while avoiding O(N^2) bulk teardowns.
    let live0 = idx.views.unsafe_get(0)
    idx.views[last] = live0
    idx.views.unsafe_pop() |> ignore
    if i == 0 {
      idx.views.release_unused(placeholder=live0)
    }
    if !idx.idx_dirty && idx.idx_keys.length() > 0 {
      let ok = lent_delete_slot(idx.idx_keys, idx.idx_vals, target.at) &&
        (i == last || lent_update_slot(idx.idx_keys, idx.idx_vals, moved_at, last, i))
      if !ok {
        idx.idx_dirty = true
      }
    }
  }
  (i, last)
}

///|
/// Non-generic self + ancestor lookup returning the matching lender index in `idx.views`, or `-1` if none.
fn lent_find(idx : LentIndex, self : View) -> Int {
  let views = idx.views
  let n_lenders = views.length()
  guard n_lenders > 0 else { return -1 }
  let tree = self.tree
  let nodes = tree.nodes
  let nlen = nodes.length()
  if n_lenders == 1 {
    let lender = views.unsafe_get(0)
    guard physical_equal(lender.tree, tree) else { return -1 }
    let lat = lender.at
    let lgen = lender.gen
    if self.at == lat && self.gen == lgen {
      return 0
    }
    guard self.live() is Some(first_n) else { return -1 }
    let mut cur = first_n.parent
    while cur >= 0 && cur < nlen {
      let n = nodes.unsafe_get(cur)
      if !n.live {
        return -1
      }
      if cur == lat && n.gen == lgen {
        return 0
      }
      cur = n.parent
    }
    return -1
  }
  if n_lenders > 4 {
    if idx.idx_dirty || idx.idx_keys.length() < n_lenders * 2 + 4 {
      lent_rebuild_index(idx)
    }
    let keys = idx.idx_keys
    let vals = idx.idx_vals
    let mask = keys.length() - 1
    let sat = self.at
    if sat >= 0 {
      let mut slot = (sat * 0x9e3779b1) & mask
      while true {
        let k = keys.unsafe_get(slot)
        if k == sat {
          let h0 = vals.unsafe_get(slot)
          if h0 >= 0 {
            let lender = views.unsafe_get(h0)
            if lender.gen == self.gen && physical_equal(lender.tree, tree) {
              return h0
            }
          } else if h0 == -2 {
            for j = 0; j < n_lenders; j = j + 1 {
              let lender = views.unsafe_get(j)
              if lender.at == sat && lender.gen == self.gen && physical_equal(lender.tree, tree) {
                return j
              }
            }
          }
          break
        }
        if k < 0 {
          break
        }
        slot = (slot + 1) & mask
      }
    }
    guard self.live() is Some(first_n) else { return -1 }
    let mut cur = first_n.parent
    while cur >= 0 && cur < nlen {
      let n = nodes.unsafe_get(cur)
      if !n.live {
        return -1
      }
      let mut slot = (cur * 0x9e3779b1) & mask
      while true {
        let k = keys.unsafe_get(slot)
        if k == cur {
          let h = vals.unsafe_get(slot)
          if h >= 0 {
            let lender = views.unsafe_get(h)
            if lender.gen == n.gen && physical_equal(lender.tree, tree) {
              return h
            }
          } else if h == -2 {
            let gen = n.gen
            for j = 0; j < n_lenders; j = j + 1 {
              let lender = views.unsafe_get(j)
              if lender.at == cur && lender.gen == gen && physical_equal(lender.tree, tree) {
                return j
              }
            }
          }
          break
        }
        if k < 0 {
          break
        }
        slot = (slot + 1) & mask
      }
      cur = n.parent
    }
    return -1
  }
  for j = 0; j < n_lenders; j = j + 1 {
    let lender = views.unsafe_get(j)
    if lender.at == self.at && lender.gen == self.gen && physical_equal(lender.tree, tree) {
      return j
    }
  }
  guard self.live() is Some(first_n) else { return -1 }
  let mut cur = first_n.parent
  while cur >= 0 && cur < nlen {
    let n = nodes.unsafe_get(cur)
    if !n.live {
      return -1
    }
    let gen = n.gen
    for j = 0; j < n_lenders; j = j + 1 {
      let lender = views.unsafe_get(j)
      if lender.at == cur && lender.gen == gen && physical_equal(lender.tree, tree) {
        return j
      }
    }
    cur = n.parent
  }
  -1
}

///|
/// It lends `value` of kind `key` to what it holds, made now or later, and to itself: kept till it is let go. A value
/// given as it is made, followed by nothing: what changes in it is a signal's to say (a reading of one lent), a lender
/// whose value is another made again (View::pick); lent again, those made before read the new one only as they read
/// it again.
pub fn[T] View::lends(self : View, key : Lent[T], value : T) -> View {
  guard self.alive() else { return self }
  let existing = lent_search(key.index, self)
  if existing >= 0 {
    key.values[existing] = value
    return self
  }
  lent_push_view(key.index, self)
  key.values.push(value)
  self.owns(fn() {
    let (i, last) = lent_remove_view(key.index, self)
    if i >= 0 {
      if i != last {
        key.values[i] = key.values.unsafe_get(last)
      }
      if last == 0 {
        key.values.unsafe_pop() |> ignore
        key.values.shrink_to_fit()
      } else {
        // O(1) slot release matching `lent_remove_view`: overwrite popped slot with live element 0; only sweep the
        // unused tail when index 0 itself was replaced.
        let live0 = key.values.unsafe_get(0)
        key.values[last] = live0
        key.values.unsafe_pop() |> ignore
        if i == 0 {
          key.values.release_unused(placeholder=live0)
        }
      }
    }
  })
  |> ignore
  self
}

///|
/// What of kind `key` is lent to it: its own, else the nearest of what holds it that lends one; None where none does.
pub fn[T] View::lent(self : View, key : Lent[T]) -> T? {
  let i = lent_find(key.index, self)
  if i >= 0 {
    Some(key.values.unsafe_get(i))
  } else {
    None
  }
}

///|
/// Whether it is the same node as `other` (of the same tree, the same making).
fn View::same(self : View, other : View) -> Bool {
  physical_equal(self.tree, other.tree) && self.at == other.at && self.gen == other.gen
}

///|
/// What its innermost parts that show words or a drawing (words, a picture, shapes, lines) span across, in the window
/// (left, right), of those within its own box: none of them laid out nowhere (View::laid_nowhere, left out of its
/// row: View::drops; or what holds them so), none clear (alpha 0), none within `but`; None where none shows. As things are at the moment it is read (Tree::laid_now: what changed since the last frame laid out with it,
/// as an event finds them), not as the last frame drew them. The old view's Ctx::shown_across for a node of the tree,
/// of these parts alone (an old view hosted in it, a field, a native view: none counted). Read where its cause asks it
/// (as a sidebar is shown a while), not each frame.
pub fn View::shown_across(self : View, but? : View) -> (Double, Double)? {
  // (held by no node from the root (put by: View::park): nothing of it shows)
  guard self.alive() && self.tree.held_from_root(self.at) else { return None }
  // (laid out as of the moment it is read, what changed since the last frame with it: where an event finds things)
  self.tree.laid_now(via=11) |> ignore
  let (left, top, w0, h0) = self.rect()
  let right = left + w0
  let foot = top + h0
  let lo = Ref(1.0e9)
  let hi = Ref(-1.0e9)
  fn walk(at : Int) -> Unit {
    let v = self.tree.handle(at)
    let n = self.tree.nodes[at]
    if !n.live || n.out || n.look.alpha <= 0.0 {
      return
    }
    match but {
      Some(b) if b.same(v) => return
      _ => ()
    }
    for k in n.kids {
      walk(k)
    }
    let shows = n.look.words != "" ||
      n.look.runs.length() > 0 ||
      n.look.rects.length() > 0 ||
      n.look.shapes.length() > 0 ||
      n.look.lines.length() > 0 ||
      n.look.image is Some(_) ||
      n.look.picture is Some(_)
    guard shows else { return }
    let (x, y, w, h) = v.rect()
    if w <= 0.0 || h <= 0.0 || y + h <= top || y >= foot || x + w <= left || x >= right {
      return
    }
    if x < lo.val {
      lo.val = x
    }
    if x + w > hi.val {
      hi.val = x + w
    }
  }

  // (it laid out nowhere, or what holds it: nothing of it shows)
  if !self.tree.held_from_root(self.at) || self.tree.out_at(self.at) {
    return None
  }
  for k in self.tree.nodes[self.at].kids {
    walk(k)
  }
  if hi.val < lo.val {
    None
  } else {
    Some((lo.val, hi.val))
  }
}

///|
/// The node `id` names, while it lives (that making of it); None let go.
pub fn Tree::view_of(self : Tree, id : NodeId) -> View? {
  if id.at < 0 || id.at >= self.nodes.length() {
    return None
  }
  let v = self.handle(id.at)
  if v.gen == id.gen && v.alive() {
    Some(v)
  } else {
    None
  }
}

///|
/// What of the window node `id` can be seen in as what holds it cuts it (View::clips: each that does, as it was last
/// placed, its scale with it): x0, y0, x1, y1 in the window, its own box not cut by itself.
pub fn Tree::seen_bounds(self : Tree, id : NodeId) -> (Double, Double, Double, Double) {
  let mut b = (-1.0e9, -1.0e9, 1.0e9, 1.0e9)
  if id.at < 0 || id.at >= self.nodes.length() {
    return b
  }
  let mut i = self.nodes[id.at].parent
  while i >= 0 {
    let n = self.nodes[i]
    if n.look.clips {
      let (x, y, sc) = self.placed(i, drawn=true)
      let (x1, y1) = (x + n.flex.width * sc, y + n.flex.height * sc)
      b = (dmax(b.0, x), dmax(b.1, y), dmin(b.2, x1), dmin(b.3, y1))
    }
    i = n.parent
  }
  b
}

///|
/// Laid out as of the logic's moment, what the change under way set so far counted (Tree::laid_now): where an event
/// finds things, for what reads where they are then (what words a press picks).
pub fn Tree::laid_as_now(self : Tree) -> Unit {
  self.laid_now(via=12) |> ignore
}

///|
/// The node that scrolls by it now (View::scrolls: its column, its row), while it does; None where none does (not said
/// yet, or let go).
pub fn Scroll::shown_by(self : Scroll) -> View? {
  match self.host {
    Some(v) if v.alive() => Some(v)
    _ => None
  }
}

///|
/// Whether it is laid out nowhere, or what holds it is (View::laid_nowhere, left out of its row: View::drops; a page
/// of a stack not shown), or it is held by no node from the root (put by: View::park): nothing of it shows, its place
/// none.
pub fn View::shown_nowhere(self : View) -> Bool {
  !self.alive() || !self.tree.held_from_root(self.at) || self.tree.out_at(self.at)
}
