///|
/// What is kept for each of the window tree's nodes, by its index, the node's making kept with it (an index made again
/// is another node, none of this one's): looked up for each node drawn every frame, so by its index, no hash of its id.
priv struct ByNode[V] {
  mut gens : Array[Int]
  mut vals : Array[V?]
  mut count : Int
}

///|
fn[V] ByNode::new() -> ByNode[V] {
  { gens: [], vals: [], count: 0 }
}

///|
fn[V] ByNode::get(self : ByNode[V], id : @view.NodeId) -> V? {
  let at = id.at
  if at < 0 || at >= self.gens.length() {
    return None
  }
  if self.gens.unsafe_get(at) == id.gen {
    self.vals.unsafe_get(at)
  } else {
    None
  }
}

///|
fn[V] ByNode::contains(self : ByNode[V], id : @view.NodeId) -> Bool {
  let at = id.at
  at >= 0 && at < self.gens.length() && self.gens.unsafe_get(at) == id.gen
}

///|
/// `v` kept for node `id`, in place of what was kept for it or for another made at its index before.
#alias("_[_]=_")
fn[V] ByNode::put(self : ByNode[V], id : @view.NodeId, v : V) -> Unit {
  let at = id.at
  guard at >= 0 else { return }
  while self.gens.length() <= at {
    self.gens.push(-1)
    self.vals.push(None)
  }
  if self.gens.unsafe_get(at) < 0 {
    self.count = self.count + 1
  }
  self.gens.unsafe_set(at, id.gen)
  self.vals.unsafe_set(at, Some(v))
}

///|
fn[V] ByNode::remove(self : ByNode[V], id : @view.NodeId) -> Unit {
  if self.count == 0 {
    return
  }
  let at = id.at
  if at >= 0 && at < self.gens.length() && self.gens.unsafe_get(at) == id.gen {
    self.gens.unsafe_set(at, -1)
    self.vals.unsafe_set(at, None)
    self.count = self.count - 1
  }
}

///|
fn[V] ByNode::clear(self : ByNode[V]) -> Unit {
  self.gens = []
  self.vals = []
  self.count = 0
}

///|
/// The nodes something is kept for, by their index.
fn[V] ByNode::keys(self : ByNode[V]) -> Array[@view.NodeId] {
  let out = []
  let len = self.gens.length()
  for at = 0; at < len; at = at + 1 {
    let gen = self.gens.unsafe_get(at)
    if gen >= 0 {
      out.push(({ at, gen } : @view.NodeId))
    }
  }
  out
}

///|
/// What is kept of each exchanged with what `other` keeps (what draws a tree of its own keeps apart from the window's
/// tree's, its nodes' indexes their own: shot.mbt's tree_shot_paint).
fn[V] ByNode::swap(self : ByNode[V], other : ByNode[V]) -> Unit {
  let (gens, vals, count) = (self.gens, self.vals, self.count)
  self.gens = other.gens
  self.vals = other.vals
  self.count = other.count
  other.gens = gens
  other.vals = vals
  other.count = count
}
