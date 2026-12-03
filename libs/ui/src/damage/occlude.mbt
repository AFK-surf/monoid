// What of a frame cannot be seen, left out before a host draws it: an instance all of whose pixels a later one paints
// over wholly opaque (a sheet or a page over a list, the rows under it). Worked out here once, from the instances, for
// every host (as MyGo's builder does, github.com/egoist/mygo internal/gpu): the frame drawn without them is the same
// to the byte, so only what a host draws differs, never what a frame is compared as (Damage::next takes it whole).
//
// From the last instance back, the covers met so far are kept (cover_most, the largest): what an opaque fill (kind 0,
// its colour wholly opaque, its border too or inside it, not turned, nothing fading, no notch; an eighth of the window
// at least) covers wholly, each
// pixel by 1 exactly: its rect less its antialiased edge (reach_pad), less where its corners curve (twice a radius,
// so far as a smooth corner or a capsule's end reaches: corner.sl), in its clips as far: as two rects, one across
// and one up, inside every corner. An edge at or past the window's has no edge inside it. An instance all of whose
// reach (as @damage's, in its clip and the window) is in one of them is left out. What reads what is under it (glass,
// kinds 5, 6, 7; a header of a group holding glass, or one not known) sees what is before it: the covers after it are
// let go there. Never left out: glass, a native view's hole (kind 9), a stream's or a view's picture (its host shows
// what it draws), the pieces of shapes (kind 12, after every instance: the bands' 12 say where among them), a header
// not known; a header's group's room goes with it.

///|
/// How many covers are kept at once (two rects each of the opaque fills met: MyGo's eight).
let cover_most = 16

///|
/// The least share of the window an opaque fill is a cover from: a sheet, a page, a pane (and the frame's covers are
/// rarely more than a few, so what is before them is rarely asked).
let cover_least = 0.125

///|
// kept across runs: non-reentrant scratch rect cleared at entry of Damage::occlude
let occ_all : Rect = Rect::none()

///|
// kept across runs: non-reentrant scratch rect cleared before each reach_of in Damage::occlude/occlude_moved
let occ_r : Rect = Rect::none()

///|
// kept across runs: non-reentrant 8-double scratch pair of rects overwritten by cross_into/meet_into
let occ_box : FixedArray[Double] = FixedArray::make(8, 0.0)

///|
// kept across runs: non-reentrant 8-double scratch pair of rects overwritten by cross_into
let occ_clip : FixedArray[Double] = FixedArray::make(8, 0.0)

///|
// kept across runs: non-reentrant 8-double scratch pair of rects overwritten by cross_into
let occ_out : FixedArray[Double] = FixedArray::make(8, 0.0)

///|
// kept across runs: non-reentrant 8-double scratch pair of rects overwritten by meet_into
let occ_res : FixedArray[Double] = FixedArray::make(8, 0.0)

///|
// kept across runs: non-reentrant 16-double scratch array of 4 candidate rects overwritten by meet_into
let occ_cand : FixedArray[Double] = FixedArray::make(16, 0.0)

///|
/// The frame `inst` (`count` instances, a window `w` × `h` points) without what of it cannot be seen, and how many
/// instances that is: `inst` itself where nothing is hidden, else a copy (kept, made again by the next call).
pub fn Damage::occlude(
  self : Damage,
  inst : FixedArray[Double],
  count : Int,
  w : Double,
  h : Double,
) -> (FixedArray[Double], Int) {
  if self.unit_at.length() < count {
    self.unit_at = FixedArray::make(count * 2, 0)
    self.hidden = FixedArray::make(count * 2, false)
    self.shown_at = FixedArray::make(count * 2, -1)
  }
  // (what it found kept for the next frame that moves only headers of it: Damage::occlude_moved)
  self.occ_ok = false
  self.occ_count = count
  self.occ_w = w
  self.occ_h = h
  self.occ_hid = 0
  self.occ_last = -1
  self.cover_log.clear()
  // each unit: an instance, or a header with its group's room after it; the pieces of shapes from the first of them.
  // (Nothing after the last that may be a cover is hidden: from there back.)
  let least = w * h * cover_least
  let mut units = 0
  let mut last = -1
  let mut k = 0
  while k < count && kind_at(inst, k) != 12 {
    self.unit_at[units] = k
    self.hidden[units] = false
    let o = k * inst_size
    let kind = kind_at(inst, k)
    if kind == 0 && inst[o + 11] == 1.0 && inst[o + 2] * inst[o + 3] >= least {
      last = units
    }
    units = units + 1
    k = k +
      (if kind == 13 {
        dmax(inst[o + 14], 1.0).to_int()
      } else if kind == 8 {
        1 + dmax(inst[o + 12], 0.0).to_int()
      } else {
        1
      })
  }
  let pieces = if k < count { k } else { count }
  self.occ_units = units
  self.occ_pieces = pieces
  if last <= 0 {
    self.occ_ok = true
    return (inst, count)
  }
  self.occ_last = last
  let mut covers = 0
  let mut hid = 0
  // (all the covers lie in: what is not, by its rect, is not looked at more)
  let all = occ_all
  all.clear()
  let r = occ_r
  r.clear()
  let mut u = last
  while u >= 0 {
    let k = self.unit_at[u]
    let o = k * inst_size
    let kind = kind_at(inst, k)
    // (what the covers become from here on said as of this unit: Damage::cover_log)
    self.cover_unit = u
    if covers > 0 &&
      (
        kind == 13 ||
        (inst[o] >= all.x0 &&
        inst[o + 1] >= all.y0 &&
        inst[o] + inst[o + 2] <= all.x1 &&
        inst[o + 1] + inst[o + 3] <= all.y1)
      ) &&
      self.hideable(inst, k, kind) {
      r.clear()
      self.reach_of(inst, k, r)
      r.x0 = dmax(r.x0, 0.0)
      r.y0 = dmax(r.y0, 0.0)
      r.x1 = dmin(r.x1, w)
      r.y1 = dmin(r.y1, h)
      if !r.empty() && self.covered(covers, r) {
        self.hidden[u] = true
        hid = hid + 1
        u = u - 1
        continue
      }
    }
    if is_glass(kind) || (kind == 13 && self.reads_under(inst[o + 12].to_int(), 0)) {
      if covers > 0 {
        covers = 0
        all.clear()
        self.cover_logged_clear()
      }
    } else if kind == 0 {
      let was = self.cover_log.length()
      covers = self.cover_add(inst, k, w, h, covers)
      if self.cover_log.length() != was {
        all.clear()
        for j in 0..<covers {
          let c = j * 4
          all.add(self.covers[c], self.covers[c + 1], self.covers[c + 2], self.covers[c + 3])
        }
      }
    }
    u = u - 1
  }
  self.occ_hid = hid
  self.occ_ok = true
  if hid == 0 {
    return (inst, count)
  }
  self.shown_put(inst)
}

///|
/// The frame `inst` (as many instances, in the same window as the last given Damage::occlude) without what of it cannot
/// be seen, where it is that frame with only the headers at `moved` (their indices among its instances) written anew
/// (a frame of its looks alone, its lists moved by their headers: src/ui/frame_watch.mbt's looks_frame): only those
/// asked again, against the covers met before each of them last time (nothing else of the frame moved: none of them,
/// nor what reads what is under it), nothing else of it gone through. None where it cannot be (another number of
/// instances or window, a group set or let go since, an index not a header's): Damage::occlude then.
pub fn Damage::occlude_moved(
  self : Damage,
  inst : FixedArray[Double],
  count : Int,
  w : Double,
  h : Double,
  moved : Array[Int],
) -> (FixedArray[Double], Int)? {
  guard self.occ_ok && count == self.occ_count && w == self.occ_w && h == self.occ_h else { return None }
  let mut flipped = false
  let r = occ_r
  r.clear()
  for k in moved {
    guard k >= 0 && k < count && kind_at(inst, k) == 13 else { return None }
    guard self.unit_at_k(k) is Some(u) else { return None }
    let hide = u <= self.occ_last &&
      self.hideable(inst, k, 13) &&
      {
        let n = self.covers_at(u)
        n > 0 &&
        {
          r.clear()
          self.reach_of(inst, k, r)
          r.x0 = dmax(r.x0, 0.0)
          r.y0 = dmax(r.y0, 0.0)
          r.x1 = dmin(r.x1, w)
          r.y1 = dmin(r.y1, h)
          !r.empty() && covered_in(self.replay, n, r)
        }
      }
    if hide != self.hidden[u] {
      // (one that reads what is under it, hidden or shown now: what is before it sees otherwise, all of it asked again)
      if self.reads_under(inst[k * inst_size + 12].to_int(), 0) {
        return None
      }
      self.hidden[u] = hide
      self.occ_hid = self.occ_hid + (if hide { 1 } else { -1 })
      flipped = true
    }
  }
  if self.occ_hid == 0 {
    return Some((inst, count))
  }
  if flipped {
    return Some(self.shown_put(inst))
  }
  // (the rest of it as it was kept: only the headers moved that show written where they are in it)
  for k in moved {
    guard self.unit_at_k(k) is Some(u) && !self.hidden[u] else { continue }
    inst.blit_to(self.shown, len=inst_size, src_offset=k * inst_size, dst_offset=self.shown_at[u] * inst_size)
  }
  Some((self.shown, self.occ_shown))
}

///|
/// The unit instance `k` starts, as Damage::occlude last found them (they start in order): none where none does.
fn Damage::unit_at_k(self : Damage, k : Int) -> Int? {
  let mut lo = 0
  let mut hi = self.occ_units
  while lo < hi {
    let mid = (lo + hi) / 2
    let at = self.unit_at[mid]
    if at == k {
      return Some(mid)
    } else if at < k {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  None
}

///|
/// A cover put at `j` (-1: all let go) as Damage::occlude looks at unit `cover_unit`: what it is asked by from the unit
/// before it on (Damage::covers_at).
fn Damage::cover_logged_raw(self : Damage, j : Int, x0 : Double, y0 : Double, x1 : Double, y1 : Double) -> Unit {
  self.cover_log.push(self.cover_unit.to_double())
  self.cover_log.push(j.to_double())
  self.cover_log.push(x0)
  self.cover_log.push(y0)
  self.cover_log.push(x1)
  self.cover_log.push(y1)
}

///|
fn Damage::cover_logged_clear(self : Damage) -> Unit {
  self.cover_logged_raw(-1, 1.0e18, 1.0e18, -1.0e18, -1.0e18)
}

///|
/// The covers met before unit `u` as Damage::occlude last looked at it (those after it put, in the order they were),
/// written in `replay`: how many.
fn Damage::covers_at(self : Damage, u : Int) -> Int {
  let log = self.cover_log
  let mut n = 0
  let mut e = 0
  while e < log.length() && log[e].to_int() > u {
    let j = log[e + 1].to_int()
    if j < 0 {
      n = 0
    } else {
      for q in 0..<4 {
        self.replay[j * 4 + q] = log[e + 2 + q]
      }
      if j + 1 > n {
        n = j + 1
      }
    }
    e = e + 6
  }
  n
}

///|
/// Whether one of the first `n` covers in `c` holds `r`.
fn covered_in(c : FixedArray[Double], n : Int, r : Rect) -> Bool {
  for j in 0..<n {
    let o = j * 4
    if r.x0 >= c[o] && r.y0 >= c[o + 1] && r.x1 <= c[o + 2] && r.y1 <= c[o + 3] {
      return true
    }
  }
  false
}

///|
/// The frame `inst` without its units hidden (as Damage::occlude found them), written in `shown`, each unit's place
/// there kept: it, and how many instances it is.
fn Damage::shown_put(self : Damage, inst : FixedArray[Double]) -> (FixedArray[Double], Int) {
  let count = self.occ_count
  let units = self.occ_units
  let pieces = self.occ_pieces
  if self.shown.length() < count * inst_size {
    self.shown = FixedArray::make(count * inst_size * 2, 0.0)
  }
  let mut n = 0
  for v in 0..<units {
    if self.hidden[v] {
      continue
    }
    let at = self.unit_at[v]
    let end = if v + 1 < units { self.unit_at[v + 1] } else { pieces }
    self.shown_at[v] = n
    inst.blit_to(self.shown, len=(end - at) * inst_size, src_offset=at * inst_size, dst_offset=n * inst_size)
    n = n + end - at
  }
  inst.blit_to(self.shown, len=(count - pieces) * inst_size, src_offset=pieces * inst_size, dst_offset=n * inst_size)
  self.occ_shown = n + count - pieces
  (self.shown, self.occ_shown)
}

///|
/// Whether instance `k` (of `kind`) may be left out where it is covered.
fn Damage::hideable(self : Damage, a : FixedArray[Double], k : Int, kind : Int) -> Bool {
  if is_glass(kind) || kind == 8 || kind == 9 || kind == 12 {
    return false
  }
  if kind == 13 {
    return self.groups.contains(a[k * inst_size + 12].to_int())
  }
  !(kind == 4 && a[k * inst_size + 20] >= stream_tex_base)
}

///|
/// Whether a header of group `id` reads what is under it: the group holds glass, or a header of one that does, or one
/// not known.
fn Damage::reads_under(self : Damage, id : Int, depth : Int) -> Bool {
  match self.group_reads.get(id) {
    Some((glass, heads)) => {
      if glass || depth > 8 {
        return true
      }
      for g in heads {
        if self.reads_under(g, depth + 1) {
          return true
        }
      }
      false
    }
    None => true
  }
}

///|
/// Whether one of the first `n` covers holds `r`.
fn Damage::covered(self : Damage, n : Int, r : Rect) -> Bool {
  let c = self.covers
  for j in 0..<n {
    let o = j * 4
    if r.x0 >= c[o] && r.y0 >= c[o + 1] && r.x1 <= c[o + 2] && r.y1 <= c[o + 3] {
      return true
    }
  }
  false
}

///|
/// What instance `k` covers wholly added to the first `n` covers (the smallest let go past cover_most); how many there
/// are then.
fn Damage::cover_add(self : Damage, a : FixedArray[Double], k : Int, w : Double, h : Double, n : Int) -> Int {
  let o = k * inst_size
  let solid = a[o + 11] == 1.0 &&
    a[o + 7] == 0.0 &&
    a[o + 32] == 0.0 &&
    a[o + 21] == 0.0 &&
    a[o + 22] == 0.0 &&
    a[o + 23] == 0.0 &&
    a[o + 53] == 0.0 &&
    a[o + 55] == 0.0 &&
    a[o + 57] == 0.0 &&
    a[o + 59] == 0.0
  // (one smaller than cover_least of the window hides too little to be worth asking every instance before it)
  if !solid || a[o + 2] * a[o + 3] < w * h * cover_least {
    return n
  }
  // (a border not wholly opaque: only inside it)
  let border = if a[o + 6] > 0.0 && a[o + 15] != 1.0 { a[o + 6] } else { 0.0 }
  cross_into(
    occ_box,
    a[o] + border,
    a[o + 1] + border,
    a[o] + a[o + 2] - border,
    a[o + 1] + a[o + 3] - border,
    a[o + 36],
    a[o + 37],
    a[o + 38],
    a[o + 39],
    reach_pad,
    w,
    h,
  )
  // its clip: hard at its rect where it has no rounded corner
  let rounded = a[o + 24] > 0.0 || a[o + 25] > 0.0 || a[o + 26] > 0.0 || a[o + 27] > 0.0
  cross_into(
    occ_clip,
    a[o + 16],
    a[o + 17],
    a[o + 18],
    a[o + 19],
    a[o + 24],
    a[o + 25],
    a[o + 26],
    a[o + 27],
    if rounded { reach_pad } else { 0.0 },
    w,
    h,
  )
  meet_into(occ_res, occ_box, occ_clip)
  // (an instance with a rounded exclusion cutout has a hole and cannot act as an opaque full cover)
  if a[o + 44] < 0.0 || a[o + 45] < 0.0 || a[o + 46] < 0.0 || a[o + 47] < 0.0 {
    return n
  }
  // and its outer, where it has one
  let cores = if a[o + 44] > 0.0 || a[o + 45] > 0.0 || a[o + 46] > 0.0 || a[o + 47] > 0.0 {
    cross_into(
      occ_out,
      a[o + 40],
      a[o + 41],
      a[o + 42],
      a[o + 43],
      a[o + 44],
      a[o + 45],
      a[o + 46],
      a[o + 47],
      reach_pad,
      w,
      h,
    )
    meet_into(occ_box, occ_res, occ_out)
    occ_box
  } else {
    occ_res
  }
  let mut n = n
  for idx in 0..<2 {
    let co = idx * 4
    let cx0 = cores.unsafe_get(co)
    let cy0 = cores.unsafe_get(co + 1)
    let cx1 = cores.unsafe_get(co + 2)
    let cy1 = cores.unsafe_get(co + 3)
    if cx1 <= cx0 || cy1 <= cy0 {
      continue
    }
    if n < cover_most {
      self.cover_put_raw(n, cx0, cy0, cx1, cy1)
      n = n + 1
    } else {
      // (full: in the place of the smallest, where it is larger)
      let mut least = 0
      let mut least_area = 1.0e300
      for j in 0..<n {
        let p = j * 4
        let area = (self.covers[p + 2] - self.covers[p]) * (self.covers[p + 3] - self.covers[p + 1])
        if area < least_area {
          least_area = area
          least = j
        }
      }
      if (cx1 - cx0) * (cy1 - cy0) > least_area {
        self.cover_put_raw(least, cx0, cy0, cx1, cy1)
      }
    }
  }
  n
}

///|
fn Damage::cover_put_raw(self : Damage, j : Int, x0 : Double, y0 : Double, x1 : Double, y1 : Double) -> Unit {
  self.cover_logged_raw(j, x0, y0, x1, y1)
  self.covers[j * 4] = x0
  self.covers[j * 4 + 1] = y0
  self.covers[j * 4 + 2] = x1
  self.covers[j * 4 + 3] = y1
}

///|
/// What of the rect x0 y0 x1 y1, its corners `tl` `tr` `br` `bl` round, is wholly inside it, written into `out[0..8]`
/// as two rects: across (`[0..4]`), its top and foot left where the corners curve, and up (`[4..8]`), its sides so.
/// Each side `pad` in, except one at or past the window's edge (`w` × `h`), which has nothing past it.
fn cross_into(
  out : FixedArray[Double],
  x0 : Double,
  y0 : Double,
  x1 : Double,
  y1 : Double,
  tl : Double,
  tr : Double,
  br : Double,
  bl : Double,
  pad : Double,
  w : Double,
  h : Double,
) -> Unit {
  let left = if x0 <= 0.0 { -1.0e18 } else { x0 + pad }
  let top = if y0 <= 0.0 { -1.0e18 } else { y0 + pad }
  let right = if x1 >= w { 1.0e18 } else { x1 - pad }
  let foot = if y1 >= h { 1.0e18 } else { y1 - pad }
  // (no corner: the two the same, one kept)
  if tl <= 0.0 && tr <= 0.0 && br <= 0.0 && bl <= 0.0 {
    out.unsafe_set(0, left)
    out.unsafe_set(1, top)
    out.unsafe_set(2, right)
    out.unsafe_set(3, foot)
    out.unsafe_set(4, 1.0e18)
    out.unsafe_set(5, 1.0e18)
    out.unsafe_set(6, -1.0e18)
    out.unsafe_set(7, -1.0e18)
    return
  }
  // (a smooth corner's curve, or a capsule's end easing into its edge, reaches two radii along it: corner.sl)
  out.unsafe_set(0, left)
  out.unsafe_set(1, dmax(top, y0 + 2.0 * dmax(tl, tr) + pad))
  out.unsafe_set(2, right)
  out.unsafe_set(3, dmin(foot, y1 - 2.0 * dmax(bl, br) - pad))
  out.unsafe_set(4, dmax(left, x0 + 2.0 * dmax(tl, bl) + pad))
  out.unsafe_set(5, top)
  out.unsafe_set(6, dmin(right, x1 - 2.0 * dmax(tr, br) - pad))
  out.unsafe_set(7, foot)
}

///|
/// Where two crosses `a` and `b` (`8` doubles each) meet, written into `out[0..8]` as the largest two intersections
/// (preserving index order `0..3` on ties, identical to descending `sort_by`).
fn meet_into(out : FixedArray[Double], a : FixedArray[Double], b : FixedArray[Double]) -> Unit {
  let c = occ_cand
  let mut best0 = 0
  let mut best0_area = -1.0
  let mut best1 = 1
  let mut best1_area = -1.0
  for p in 0..<4 {
    let ai = (p >> 1) * 4
    let bi = (p & 1) * 4
    let x0 = dmax(a.unsafe_get(ai), b.unsafe_get(bi))
    let y0 = dmax(a.unsafe_get(ai + 1), b.unsafe_get(bi + 1))
    let x1 = dmin(a.unsafe_get(ai + 2), b.unsafe_get(bi + 2))
    let y1 = dmin(a.unsafe_get(ai + 3), b.unsafe_get(bi + 3))
    let co = p * 4
    c.unsafe_set(co, x0)
    c.unsafe_set(co + 1, y0)
    c.unsafe_set(co + 2, x1)
    c.unsafe_set(co + 3, y1)
    let area = if x1 <= x0 || y1 <= y0 { 0.0 } else { (x1 - x0) * (y1 - y0) }
    if area > best0_area {
      best1 = best0
      best1_area = best0_area
      best0 = p
      best0_area = area
    } else if area > best1_area {
      best1 = p
      best1_area = area
    }
  }
  let o0 = best0 * 4
  let o1 = best1 * 4
  out.unsafe_set(0, c.unsafe_get(o0))
  out.unsafe_set(1, c.unsafe_get(o0 + 1))
  out.unsafe_set(2, c.unsafe_get(o0 + 2))
  out.unsafe_set(3, c.unsafe_get(o0 + 3))
  out.unsafe_set(4, c.unsafe_get(o1))
  out.unsafe_set(5, c.unsafe_get(o1 + 1))
  out.unsafe_set(6, c.unsafe_get(o1 + 2))
  out.unsafe_set(7, c.unsafe_get(o1 + 3))
}
