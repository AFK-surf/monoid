// What of a frame differs from the one presented before it: the parts a renderer that keeps
// its last picture (a canvas of its own, the window's size) draws again, the rest left as it drew it. Worked out here
// once, from the instances (src/ui/scene.mbt's 60 numbers), for every host: each renderer is told the rects
// (@hostapi.render_dirty) and only cuts its drawing to them. Parts near each other are one, and there are at most
// four (a spinner in a list and another in the chat beside it: two small ones, not the rect round both).
//
// An instance that differs in any number is drawn again where it was and where it is now: as far as any pixel of it
// reaches (its rect, a shadow's blur, a line's ends, the edge's antialiasing), turned (a circle about its point), in
// its clip. A band of a shape (kind 11) whose pieces (kind 12, after every instance drawn) differ is drawn again,
// and an instance showing a stream (slot 20 from `stream_tex_base`: its pictures change under the same numbers)
// always. Glass (kinds 5, 6, 7) shows a blur of what is drawn under it, copied out of the canvas: where the part
// drawn again reaches what a capture of glass copies (its rect and the blur's margin round it), all of that is drawn
// again in that part, so the copy is of this frame's drawing, never of the last frame's glass. Another number of
// instances (a caret shown, a row's actions under the pointer, a word typed): what is the same from the start and from
// the end kept, what is between drawn again. Another window, scale or ground, or parts more than half the window: the
// whole frame.

///|
/// The numbers of an instance (src/ui/scene.mbt).
let inst_size = 60

///|
/// What an instance's image (slot 20) is from here on, below `view_tex_base`: a stream's picture
/// (src/hostapi/stream.mbt), which changes while its numbers stay.
pub let stream_tex_base : Double = 4194304.0

///|
/// From here on a native view's (@hostapi.view_tex_base): a hole it shows through, on a host whose views are under its
/// canvas; one that draws a view's picture into its canvas (Android's) draws a frame with one whole.
pub let view_tex_base : Double = 8388608.0

///|
/// How far past what an instance says it covers its pixels may reach: the edge's antialiasing and a pixel's rounding,
/// at any scale down to 1.
let reach_pad = 2.0

///|
/// A part of the window larger than this share of it is drawn whole: one pass over all of it costs no more than
/// that, and the copy into the window none.
let whole_share = 0.5

///|
/// A rect, x0 y0 x1 y1 (empty where x1 <= x0 or y1 <= y0).
priv struct Rect {
  mut x0 : Double
  mut y0 : Double
  mut x1 : Double
  mut y1 : Double
}

///|
fn Rect::none() -> Rect {
  { x0: 1.0e18, y0: 1.0e18, x1: -1.0e18, y1: -1.0e18 }
}

///|
// kept across runs: non-reentrant scratch rect cleared before reach/reach_of in Damage::group_set (never stored in self.groups)
let dmg_r : Rect = Rect::none()

///|
// kept across runs: non-reentrant scratch rect cleared before every use in Damage::moved and Damage::changed (via Damage::next)
let dmg_was : Rect = Rect::none()

///|
// kept across runs: non-reentrant scratch rect cleared before every use in Damage::moved and Damage::changed (via Damage::next)
let dmg_now : Rect = Rect::none()

///|
// kept across runs: non-reentrant scratch window rect overwritten at entry of Damage::moved
let dmg_win : Rect = Rect::none()

///|
/// Made empty again (as Rect::none).
fn Rect::clear(self : Rect) -> Unit {
  self.x0 = 1.0e18
  self.y0 = 1.0e18
  self.x1 = -1.0e18
  self.y1 = -1.0e18
}

///|
/// Only what of it is in `w`.
fn Rect::cut_to(self : Rect, w : Rect) -> Unit {
  self.x0 = dmax(self.x0, w.x0)
  self.y0 = dmax(self.y0, w.y0)
  self.x1 = dmin(self.x1, w.x1)
  self.y1 = dmin(self.y1, w.y1)
}

///|
fn Rect::empty(self : Rect) -> Bool {
  self.x1 <= self.x0 || self.y1 <= self.y0
}

///|
fn Rect::add(self : Rect, x0 : Double, y0 : Double, x1 : Double, y1 : Double) -> Unit {
  if x1 <= x0 || y1 <= y0 {
    return
  }
  if x0 < self.x0 {
    self.x0 = x0
  }
  if y0 < self.y0 {
    self.y0 = y0
  }
  if x1 > self.x1 {
    self.x1 = x1
  }
  if y1 > self.y1 {
    self.y1 = y1
  }
}

///|
fn Rect::meets(self : Rect, o : Rect) -> Bool {
  !self.empty() && !o.empty() && self.x0 < o.x1 && o.x0 < self.x1 && self.y0 < o.y1 && o.y0 < self.y1
}

///|
/// Whether it meets `o` or is nearer it than `part_gap`.
fn Rect::near(self : Rect, o : Rect) -> Bool {
  self.x0 < o.x1 + part_gap && o.x0 < self.x1 + part_gap && self.y0 < o.y1 + part_gap && o.y0 < self.y1 + part_gap
}

///|
fn Rect::area(self : Rect) -> Double {
  if self.empty() {
    0.0
  } else {
    (self.x1 - self.x0) * (self.y1 - self.y0)
  }
}

///|
/// What of it is in `w`.
fn Rect::within(self : Rect, w : Rect) -> Rect {
  { x0: dmax(self.x0, w.x0), y0: dmax(self.y0, w.y0), x1: dmin(self.x1, w.x1), y1: dmin(self.y1, w.y1) }
}

///|
fn Rect::holds(self : Rect, o : Rect) -> Bool {
  o.x0 >= self.x0 && o.y0 >= self.y0 && o.x1 <= self.x1 && o.y1 <= self.y1
}

///|
/// The frame presented last, as the next is compared with it.
pub struct Damage {
  priv mut prev : FixedArray[Double]
  priv mut n : Int
  priv mut w : Double
  priv mut h : Double
  priv mut scale : Double
  priv mut r : Double
  priv mut g : Double
  priv mut b : Double
  priv mut light_angle : Double
  priv mut has : Bool
  /// why the last frame was drawn whole (Damage::why)
  priv mut why : Int
  /// the first instances that changed in it, said (Damage::told), while `telling`
  priv mut seen : Array[String]
  priv mut telling : Bool
  /// how far each group a host keeps reaches (Damage::group_set), wherever it is moved to: what a header of it (kind
  /// 13, src/ui/scene.mbt) covers, moved by its 0, 1
  priv mut groups : Map[Int, Rect]
  /// what of each group a header of it reads of what is under it: whether it holds glass, and the groups whose headers
  /// it holds (Damage::occlude)
  priv mut group_reads : Map[Int, (Bool, Array[Int])]
  /// Damage::occlude's: its covers (cover_most, four numbers each), where each unit of the frame starts, which are
  /// hidden, and the frame without them
  priv mut covers : FixedArray[Double]
  priv mut unit_at : FixedArray[Int]
  priv mut hidden : FixedArray[Bool]
  priv mut shown : FixedArray[Double]
  /// and as it last found them, for a frame that moves only headers of it (Damage::occlude_moved): whether it may be
  /// asked so, of how many instances and what window; how many units, where the pieces of shapes start, the last unit
  /// that may be hidden, how many are; each cover put as it went (the unit it looked at, where it put it (-1: all let
  /// go), its four numbers), and the covers as they were before one unit, worked out again from those; where each unit
  /// shown is in `shown`, and how many instances that is
  priv mut occ_ok : Bool
  priv mut occ_count : Int
  priv mut occ_w : Double
  priv mut occ_h : Double
  priv mut occ_units : Int
  priv mut occ_pieces : Int
  priv mut occ_last : Int
  priv mut occ_hid : Int
  priv mut cover_unit : Int
  priv mut cover_log : Array[Double]
  priv mut replay : FixedArray[Double]
  priv mut shown_at : FixedArray[Int]
  priv mut occ_shown : Int
  /// a frame with headers, each instance once and each header once, its group's room after it left out (Damage::next)
  priv mut units : FixedArray[Double]
  // each instance's hash (inst_hash) as it was worked out, the kept frame's and this one's, by the frame it was worked
  // out in (`stamp`): the kept frame's are this one's of the frame before, not worked out again
  priv mut prev_hash : FixedArray[Int64]
  priv mut prev_at : FixedArray[Int]
  priv mut cur_hash : FixedArray[Int64]
  priv mut cur_at : FixedArray[Int]
  priv mut stamp : Int
  priv mut prev_stamp : Int
  /// the kept frame as it was given (Damage::next): how many instances, headers and their groups' rooms among them,
  /// and where each header was among them and among its units (Damage::moved)
  priv mut given_n : Int
  priv mut heads_at : Array[(Int, Int)]
  /// of the kept frame, found as a frame of its headers alone is first compared with it (Damage::moved), what no
  /// header changes: whether a picture of it changes under the same numbers (a stream's), and what its glass copies
  priv mut kept_read : Bool
  priv mut kept_streams : Bool
  priv mut kept_glass : Array[Rect]
  /// where the pieces of shapes start in the kept frame (pieces_from), where it was found as it was given (-1: not),
  /// and in the frame being given
  priv mut kept_seg : Int
  priv mut seg_now : Int
  /// what the frame compared last moved by, its changes each an instance against the same one before it (pair_step):
  /// how far at most (points) and how much its colours at most (0 to 1); `step_known` false where a change was none
  /// such (one come or gone, a picture or a shape's pieces changed, a part known drawn anew, the frame drawn whole)
  priv mut step_far : Double
  priv mut step_ink : Double
  priv mut step_known : Bool
}

///|
/// Nothing presented yet: the next frame is drawn whole.
pub fn Damage::new() -> Damage {
  {
    prev: FixedArray::make(0, 0.0),
    n: 0,
    w: 0.0,
    h: 0.0,
    scale: 0.0,
    r: 0.0,
    g: 0.0,
    b: 0.0,
    light_angle: 0.0,
    has: false,
    why: 0,
    seen: [],
    telling: false,
    groups: {},
    group_reads: {},
    covers: FixedArray::make(cover_most * 4, 0.0),
    unit_at: FixedArray::make(0, 0),
    hidden: FixedArray::make(0, false),
    shown: FixedArray::make(0, 0.0),
    occ_ok: false,
    occ_count: 0,
    occ_w: 0.0,
    occ_h: 0.0,
    occ_units: 0,
    occ_pieces: 0,
    occ_last: -1,
    occ_hid: 0,
    cover_unit: -1,
    cover_log: [],
    replay: FixedArray::make(cover_most * 4, 0.0),
    shown_at: FixedArray::make(0, -1),
    occ_shown: 0,
    units: FixedArray::make(0, 0.0),
    prev_hash: FixedArray::make(0, 0L),
    prev_at: FixedArray::make(0, -1),
    cur_hash: FixedArray::make(0, 0L),
    cur_at: FixedArray::make(0, -1),
    stamp: 0,
    prev_stamp: -1,
    given_n: -1,
    heads_at: [],
    kept_read: false,
    kept_streams: false,
    kept_glass: [],
    kept_seg: -1,
    seg_now: -1,
    step_far: 0.0,
    step_ink: 0.0,
    step_known: false,
  }
}

///|
/// The next frame drawn whole, whatever it is (the picture kept lost: a host's, said by it).
pub fn Damage::forget(self : Damage) -> Unit {
  self.has = false
}

///|
/// The parts of the frame `inst` (`count` instances, a window `w` × `h` points at `scale`, its ground `r`, `g`, `b`)
/// that differ from the frame given before it, in points: each (x, y, w, h), at most `most_parts`, apart; one with w < 0
/// all of it; none, nothing. The frame is kept, the next compared with it. `groups`: it holds headers (kind 13), each
/// compared as itself, a group's number never another's, the room after it its group's. `known`: what is drawn anew
/// whatever the instances say (x0, y0, x1, y1: where a list scrolled shows), parts from the start.
pub fn Damage::next(
  self : Damage,
  inst : FixedArray[Double],
  count : Int,
  w : Double,
  h : Double,
  scale : Double,
  r : Double,
  g : Double,
  b : Double,
  groups? : Bool = false,
  known? : Array[(Double, Double, Double, Double)] = [],
  light_angle? : Double = 0.0,
  track_step? : Bool = true,
) -> Array[(Double, Double, Double, Double)] {
  let given = count
  self.heads_at.clear()
  let (inst, count) = if groups { self.units_of(inst, count) } else { (inst, count) }
  self.given_n = given
  self.stamp = self.stamp + 1
  let same_frame = self.has &&
    w == self.w &&
    h == self.h &&
    scale == self.scale &&
    r == self.r &&
    g == self.g &&
    b == self.b
  let light_changed = self.has && light_angle != self.light_angle
  self.why = if !self.has {
    1
  } else if !same_frame {
    3
  } else {
    0
  }
  // (where the pieces of shapes start in it, where it is compared: kept with it, the next frame compared there)
  self.seg_now = -1
  self.step_far = 0.0
  self.step_ink = 0.0
  self.step_known = track_step && same_frame && known.is_empty() && !light_changed
  let out = if same_frame {
    self.changed(inst, count, w, h, known, light_changed)
  } else {
    [(0.0, 0.0, -1.0, -1.0)]
  }
  // (nothing changed of as many: what is kept is it already, every number the same, not copied again)
  if !(same_frame && !light_changed && out.is_empty() && count == self.n) {
    self.keep(inst, count, w, h, scale, r, g, b, light_angle)
  }
  out
}

///|
/// Group `id` of a host's (@hostapi.group_set: `n` instances in `inst`) kept, as far as it reaches wherever it is
/// moved, for a header of it to be compared: a header it holds (a list's rows kept, in the list's group, each in one
/// place of it) as far as its own group reaches, moved where it says.
pub fn Damage::group_set(self : Damage, id : Int, inst : FixedArray[Double], n : Int) -> Unit {
  guard n >= 0 && n * inst_size <= inst.length() else {
    @halt.saying("damage: group_set out of bounds")
  }
  let r = dmg_r
  r.clear()
  let mut rx0 = 1.0e18
  let mut ry0 = 1.0e18
  let mut rx1 = -1.0e18
  let mut ry1 = -1.0e18
  let mut glass = false
  let heads = []
  let mut o = 0
  for k in 0..<n {
    let kind = inst.unsafe_get(o + 5).to_int()
    if kind == 1 {
      let ax = inst.unsafe_get(o)
      let ay = inst.unsafe_get(o + 1)
      let mut x0 = ax - reach_pad
      let mut y0 = ay - reach_pad
      let mut x1 = ax + inst.unsafe_get(o + 2) + reach_pad
      let mut y1 = ay + inst.unsafe_get(o + 3) + reach_pad
      if inst.unsafe_get(o + 32) != 0.0 {
        let px = inst.unsafe_get(o + 33)
        let py = inst.unsafe_get(o + 34)
        let dx = dmax((x0 - px).abs(), (x1 - px).abs())
        let dy = dmax((y0 - py).abs(), (y1 - py).abs())
        let rr = (dx * dx + dy * dy).sqrt()
        x0 = px - rr
        y0 = py - rr
        x1 = px + rr
        y1 = py + rr
      }
      if x1 > x0 && y1 > y0 {
        if x0 < rx0 { rx0 = x0 }
        if y0 < ry0 { ry0 = y0 }
        if x1 > rx1 { rx1 = x1 }
        if y1 > ry1 { ry1 = y1 }
      }
    } else if kind == 0 {
      let s23 = inst.unsafe_get(o + 23)
      let grow = if s23 < -0.5 &&
        s23 > -2.5 &&
        inst.unsafe_get(o + 21) == 0.0 &&
        inst.unsafe_get(o + 22) == 0.0 {
        reach_pad + 8.0
      } else {
        reach_pad
      }
      let ax = inst.unsafe_get(o)
      let ay = inst.unsafe_get(o + 1)
      let mut x0 = ax - grow
      let mut y0 = ay - grow
      let mut x1 = ax + inst.unsafe_get(o + 2) + grow
      let mut y1 = ay + inst.unsafe_get(o + 3) + grow
      if inst.unsafe_get(o + 32) != 0.0 {
        let px = inst.unsafe_get(o + 33)
        let py = inst.unsafe_get(o + 34)
        let dx = dmax((x0 - px).abs(), (x1 - px).abs())
        let dy = dmax((y0 - py).abs(), (y1 - py).abs())
        let rr = (dx * dx + dy * dy).sqrt()
        x0 = px - rr
        y0 = py - rr
        x1 = px + rr
        y1 = py + rr
      }
      if x1 > x0 && y1 > y0 {
        if x0 < rx0 { rx0 = x0 }
        if y0 < ry0 { ry0 = y0 }
        if x1 > rx1 { rx1 = x1 }
        if y1 > ry1 { ry1 = y1 }
      }
    } else if kind == 13 {
      r.x0 = rx0
      r.y0 = ry0
      r.x1 = rx1
      r.y1 = ry1
      self.reach_of(inst, k, r)
      rx0 = r.x0
      ry0 = r.y0
      rx1 = r.x1
      ry1 = r.y1
      heads.push(inst.unsafe_get(o + 12).to_int())
    } else if kind != 12 {
      r.x0 = rx0
      r.y0 = ry0
      r.x1 = rx1
      r.y1 = ry1
      reach(inst, k, r, cut=false)
      rx0 = r.x0
      ry0 = r.y0
      rx1 = r.x1
      ry1 = r.y1
      if is_glass(kind) {
        glass = true
      }
    }
    o = o + inst_size
  }
  match self.groups.get(id) {
    Some(g) => {
      g.x0 = rx0
      g.y0 = ry0
      g.x1 = rx1
      g.y1 = ry1
    }
    None => self.groups[id] = { x0: rx0, y0: ry0, x1: rx1, y1: ry1 }
  }
  self.group_reads[id] = (glass, heads)
  // (what a header of it hides or reads under it otherwise: the next frame's occluded whole)
  self.occ_ok = false
}

///|
/// Group `id` let go.
pub fn Damage::group_drop(self : Damage, id : Int) -> Unit {
  self.groups.remove(id)
  self.group_reads.remove(id)
  self.occ_ok = false
}

///|
/// The frame `inst` (`count` instances, headers among them) as its units: each instance, each header, its group's room
/// after it left out.
fn Damage::units_of(self : Damage, inst : FixedArray[Double], count : Int) -> (FixedArray[Double], Int) {
  guard count >= 0 && count * inst_size <= inst.length() else {
    @halt.saying("damage: units_of out of bounds")
  }
  // (twice as many as asked where it grows, as `prev` does: not made again, all of it zeroed, for each one more)
  if self.units.length() < count * inst_size {
    self.units = FixedArray::make(count * inst_size * 2, 0.0)
  }
  let u = self.units
  let mut k = 0
  let mut n = 0
  // (each run up to a header and the header copied as one: the frame's instances moved a run at a time, not one by one)
  while k < count {
    let mut e = k
    let mut off = k * inst_size + 5
    while e < count && inst.unsafe_get(off) != 13.0 {
      e = e + 1
      off = off + inst_size
    }
    let run = if e < count { e - k + 1 } else { e - k }
    inst.blit_to(u, len=run * inst_size, src_offset=k * inst_size, dst_offset=n * inst_size)
    n = n + run
    if e < count {
      self.heads_at.push((e, n - 1))
      k = e + inst.unsafe_get(off + 9).to_int()
    } else {
      k = e
    }
  }
  (u, n)
}

///|
/// The parts of the frame `inst` (`count` instances, a window `w` × `h` points at `scale`, its ground `r`, `g`, `b`)
/// that differ from the frame given before it, where it is that frame with only the headers at `moved` (their indices
/// among its instances) written anew (a frame of its looks alone, a list moved by its header: src/ui/frame_watch.mbt's
/// looks_frame): each of them compared as Damage::next compares it, nothing else gone through; `known` as Damage::next's.
/// None where it cannot be (another window, scale, ground or number of instances; a header not among the kept frame's;
/// a picture that changes under the same numbers, glass): Damage::next then.
pub fn Damage::moved(
  self : Damage,
  inst : FixedArray[Double],
  count : Int,
  w : Double,
  h : Double,
  scale : Double,
  r : Double,
  g : Double,
  b : Double,
  moved : Array[Int],
  known? : Array[(Double, Double, Double, Double)] = [],
  light_angle? : Double = 0.0,
  track_step? : Bool = true,
) -> Array[(Double, Double, Double, Double)]? {
  guard self.has &&
    count == self.given_n &&
    w == self.w &&
    h == self.h &&
    scale == self.scale &&
    r == self.r &&
    g == self.g &&
    b == self.b &&
    light_angle == self.light_angle else {
    return None
  }
  // (each header where it is among the kept frame's units)
  let units = []
  for k in moved {
    let mut u = -1
    for p in self.heads_at {
      if p.0 == k {
        u = p.1
        break
      }
    }
    guard u >= 0 && u < self.n && kind_at(inst, k) == 13 else { return None }
    units.push(u)
  }
  // (what is drawn anew under the same numbers: compared whole, Damage::next)
  let prev = self.prev
  if !self.kept_read {
    // (of what is drawn alone: the pieces of shapes after it show no picture, nor are glass; where they start found
    // as it was compared, Damage::next)
    if self.kept_seg < 0 {
      self.kept_seg = pieces_from(prev, self.n)
    }
    self.kept_streams = false
    for k in 0..<self.kept_seg {
      let t = prev[k * inst_size + 20]
      if t >= stream_tex_base && t < view_tex_base {
        self.kept_streams = true
        break
      }
    }
    self.kept_glass = glass_groups(prev, self.kept_seg)
    self.kept_read = true
  }
  if self.kept_streams {
    return None
  }
  self.stamp = self.stamp + 1
  self.why = 0
  self.seen.clear()
  self.step_far = 0.0
  self.step_ink = 0.0
  self.step_known = track_step && known.is_empty()
  let window = dmg_win
  window.x0 = 0.0
  window.y0 = 0.0
  window.x1 = w
  window.y1 = h
  let parts : Array[Rect] = []
  let most_area = whole_share * w * h
  for kr in known {
    let (x0, y0, x1, y1) = kr
    let p = { x0, y0, x1, y1 }
    p.cut_to(window)
    add_part(parts, p) |> ignore
  }
  let was = dmg_was
  let now = dmg_now
  was.clear()
  now.clear()
  for i, k in moved {
    let u = units[i]
    let diff = same_pair_diff(prev, u, inst, k)
    if diff < 0 {
      continue
    }
    if self.step_known {
      self.pair_step_from(prev, u, inst, k, diff)
    }
    was.clear()
    now.clear()
    self.reach_of(prev, u, was)
    was.cut_to(window)
    // (kept as it is now: the kept frame this one, its hash worked out again when it is asked)
    inst.blit_to(prev, len=inst_size, src_offset=k * inst_size, dst_offset=u * inst_size)
    if u < self.prev_at.length() {
      self.prev_at[u] = -1
    }
    self.reach_of(prev, u, now)
    now.cut_to(window)
    if !was.empty() && !now.empty() && was.near(now) {
      was.add(now.x0, now.y0, now.x1, now.y1)
      add_part(parts, was) |> ignore
    } else {
      add_part(parts, was) |> ignore
      add_part(parts, now) |> ignore
    }
  }
  if parts.is_empty() {
    return Some([])
  }
  // (what captures of glass copy, where a part reaches it: all of it in that part, as Damage::changed takes it in)
  let groups = self.kept_glass
  let mut grew = true
  while grew {
    grew = false
    for gr in groups {
      for p in parts {
        if p.meets(gr) && !p.holds(gr.within(window)) {
          let g = gr.within(window)
          p.add(g.x0, g.y0, g.x1, g.y1)
          grew = true
        }
      }
      if grew {
        settle(parts)
        break
      }
    }
  }
  if parts_area(parts) > most_area {
    self.why = 5
    self.step_known = false
    return Some([(0.0, 0.0, -1.0, -1.0)])
  }
  Some(parts.map(fn(p) { (p.x0, p.y0, p.x1 - p.x0, p.y1 - p.y0) }))
}

///|
/// As far as any pixel of unit `k` of `a` reaches (reach), a header's its group's moved where it says.
fn Damage::reach_of(self : Damage, a : FixedArray[Double], k : Int, into : Rect) -> Unit {
  let o = k * inst_size
  if kind_at(a, k) != 13 {
    reach(a, k, into)
    return
  }
  match self.groups.get(a[o + 12].to_int()) {
    // (cut to its clip where it says one, 16-19: a list's whole, cut to its column, src/ui/view_ride.mbt's ListRiding)
    Some(g) if !g.empty() &&
      !(a[o + 16] == 0.0 && a[o + 17] == 0.0 && a[o + 18] == 0.0 && a[o + 19] == 0.0) => {
      let x0 = dmax(g.x0 + a[o], a[o + 16] - reach_pad)
      let y0 = dmax(g.y0 + a[o + 1], a[o + 17] - reach_pad)
      let x1 = dmin(g.x1 + a[o], a[o + 18] + reach_pad)
      let y1 = dmin(g.y1 + a[o + 1], a[o + 19] + reach_pad)
      if x0 < x1 && y0 < y1 {
        into.add(x0, y0, x1, y1)
      }
    }
    Some(g) if !g.empty() => into.add(g.x0 + a[o], g.y0 + a[o + 1], g.x1 + a[o], g.y1 + a[o + 1])
    Some(_) => ()
    // (one not known: all of it)
    None => into.add(-1.0e9, -1.0e9, 1.0e9, 1.0e9)
  }
}

///|
/// Why the last frame was drawn whole (a probe's, by hand): 0 it was not, 1 none before it (or forgotten), 3 another
/// window, scale or ground, 5 the parts more than half the window (2 and 4 no longer: another number of instances or
/// of shapes' pieces is compared from its start and its end).
pub fn Damage::why(self : Damage) -> Int {
  self.why
}

///|
/// Whether what changed is said (Damage::told).
pub fn Damage::tell(self : Damage, on : Bool) -> Unit {
  self.telling = on
}

///|
/// Whether what changed is said.
pub fn Damage::telling(self : Damage) -> Bool {
  self.telling
}

///|
/// While told to (Damage::tell; a probe's, by hand): the first instances (at most 8) that changed in the last frame compared, each
/// its index, kind, rect now and before, and the numbers that differ.
pub fn Damage::told(self : Damage) -> String {
  let n = self.seen.length()
  "\{n} changed; the first: " + self.seen[0:if n > 6 { 6 } else { n }].iter().map(fn(x) { x.to_string() }).collect().join("; ")
}

///|
fn Damage::keep(
  self : Damage,
  inst : FixedArray[Double],
  count : Int,
  w : Double,
  h : Double,
  scale : Double,
  r : Double,
  g : Double,
  b : Double,
  light_angle : Double,
) -> Unit {
  let len = count * inst_size
  if self.prev.length() < len {
    self.prev = FixedArray::make(len * 2, 0.0)
  }
  inst.blit_to(self.prev, len~)
  // (what was worked out of this frame's hashes, the kept frame's now)
  let was_hash = self.prev_hash
  let was_at = self.prev_at
  self.prev_hash = self.cur_hash
  self.prev_at = self.cur_at
  self.cur_hash = was_hash
  self.cur_at = was_at
  self.prev_stamp = self.stamp
  self.kept_read = false
  self.kept_seg = self.seg_now
  self.n = count
  self.w = w
  self.h = h
  self.scale = scale
  self.r = r
  self.g = g
  self.b = b
  self.light_angle = light_angle
  self.has = true
}

///|
/// What the frame compared last moved by (Damage::next, Damage::moved), where every change of it was an instance
/// against the same one before it: how far any of their pixels went at most (points), and how much any of their colours
/// or opacities changed at most (0 to 1). None where a change was none such: an instance come or gone, a picture or a
/// shape's pieces changed under it, a header moved (a list's rows), a part known drawn anew, the frame drawn whole or
/// not compared, or step tracking was skipped (`track_step=false`). What moves on by
/// the clock is drawn as often as that asks (src/ui/frame_pace.mbt), not by what it is.
pub fn Damage::step(self : Damage) -> (Double, Double)? {
  if self.step_known {
    Some((self.step_far, self.step_ink))
  } else {
    None
  }
}

///|
/// Instance `ka` of `a` against `kb` of `b`, which differ (Damage::changed's, Damage::moved's pairs): how far it moved
/// and how much its colours changed, added to the frame's (Damage::step), or the step not known where it is another
/// thing drawn. `first_diff` is the 8-slot chunk offset (`0, 8, 16, ..., 56`) from `same_pair_diff` where the first
/// numeric difference occurred (`-1` when all 60 numbers matched, e.g., a band whose pieces changed).
///
/// Slot classification (keep in sync with `src/ui/scene.mbt` and `perf88_ref_slot_is`):
///   0 = length or place (points; `|v| > 1e6` clip sentinel invalidates step)
///   1 = colour, opacity, or 0..1 share (`ink`)
///   2 = computed separately (rect `0..3`, line endpoints `12..15` when `kind == 10`, turn `32`)
///   3 = identity / flag change (invalidates step: `step_known = false`)
///   - `0..3`: 2 (rect)             - `4`: 0                 - `5`: 3 (kind)
///   - `6`: 3 if `kind == 11` else 0  - `7`: 0               - `8..11`: 1 (RGBA)
///   - `12..15`: `kind==0` => 1; `kind==2` => 0; `kind==10` => 2; `_` => 3
///   - `16..19`: 0 (clip)           - `20`: 3 (tex)          - `21..23`: `0|5|6` => 0; `4` => `22` is 3, `21,23` are 1; `_` => 3
///   - `24..27`: 0 (clip radii)     - `28..31`: 1 (clip soft) - `32`: 2 (turn)
///   - `33..34, 36..39`: 0          - `35`: 3 (flag)         - `40..47`: 0 (outer clip)
///   - `48..51`: 1 (colour2)        - `52..59`: 0 (tail / shadow / extra)
fn Damage::pair_step_from(
  self : Damage,
  a : FixedArray[Double],
  ka : Int,
  b : FixedArray[Double],
  kb : Int,
  first_diff : Int,
) -> Unit {
  if first_diff < 0 {
    self.step_known = false
    return
  }
  let oa = ka * inst_size
  let ob = kb * inst_size
  guard ka >= 0 && kb >= 0 && oa + inst_size <= a.length() && ob + inst_size <= b.length() else {
    @halt.saying("damage: an instance past its frame")
  }
  let kind = b.unsafe_get(ob + 5).to_int()
  // (a header moved is a list's rows moved by it, scrolled: drawn at every frame, src/ui/frame_pace.mbt)
  if (first_diff == 0 && a.unsafe_get(oa + 5) != b.unsafe_get(ob + 5)) || kind == 12 || kind == 13 {
    self.step_known = false
    return
  }
  let mut far = 0.0
  let mut ink = 0.0
  let mut any = false
  // Chunk 0 (slots 0..7): skipped completely when `same_pair_diff` proved slots 0..7 equal.
  if first_diff == 0 {
    let ax = a.unsafe_get(oa)
    let ay = a.unsafe_get(oa + 1)
    let aw = a.unsafe_get(oa + 2)
    let ah = a.unsafe_get(oa + 3)
    let bx = b.unsafe_get(ob)
    let by = b.unsafe_get(ob + 1)
    let w = b.unsafe_get(ob + 2)
    let h = b.unsafe_get(ob + 3)
    if ax != bx || ay != by || aw != w || ah != h {
      any = true
      let x0 = (bx - ax).abs()
      let y0 = (by - ay).abs()
      let x1 = (bx + w - ax - aw).abs()
      let y1 = (by + h - ay - ah).abs()
      far = dmax(far, dmax(dmax(x0, y0), dmax(x1, y1)))
    }
    let a4 = a.unsafe_get(oa + 4)
    let b4 = b.unsafe_get(ob + 4)
    if a4 != b4 {
      any = true
      if a4.abs() > 1.0e6 || b4.abs() > 1.0e6 {
        self.step_known = false
        return
      }
      far = dmax(far, (b4 - a4).abs())
    }
    let a6 = a.unsafe_get(oa + 6)
    let b6 = b.unsafe_get(ob + 6)
    if a6 != b6 {
      if kind == 11 {
        self.step_known = false
        return
      }
      any = true
      if a6.abs() > 1.0e6 || b6.abs() > 1.0e6 {
        self.step_known = false
        return
      }
      far = dmax(far, (b6 - a6).abs())
    }
    let a7 = a.unsafe_get(oa + 7)
    let b7 = b.unsafe_get(ob + 7)
    if a7 != b7 {
      any = true
      if a7.abs() > 1.0e6 || b7.abs() > 1.0e6 {
        self.step_known = false
        return
      }
      far = dmax(far, (b7 - a7).abs())
    }
  }
  // Chunk 8 (slots 8..15)
  if first_diff <= 8 {
    if a.unsafe_get(oa + 8) != b.unsafe_get(ob + 8) ||
      a.unsafe_get(oa + 9) != b.unsafe_get(ob + 9) ||
      a.unsafe_get(oa + 10) != b.unsafe_get(ob + 10) ||
      a.unsafe_get(oa + 11) != b.unsafe_get(ob + 11) {
      any = true
      for j in 8..<12 {
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          ink = dmax(ink, (v - u).abs())
        }
      }
    }
    if a.unsafe_get(oa + 12) != b.unsafe_get(ob + 12) ||
      a.unsafe_get(oa + 13) != b.unsafe_get(ob + 13) ||
      a.unsafe_get(oa + 14) != b.unsafe_get(ob + 14) ||
      a.unsafe_get(oa + 15) != b.unsafe_get(ob + 15) {
      any = true
      if kind == 0 {
        for j in 12..<16 {
          let u = a.unsafe_get(oa + j)
          let v = b.unsafe_get(ob + j)
          if u != v {
            ink = dmax(ink, (v - u).abs())
          }
        }
      } else if kind == 2 {
        for j in 12..<16 {
          let u = a.unsafe_get(oa + j)
          let v = b.unsafe_get(ob + j)
          if u != v {
            if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
              self.step_known = false
              return
            }
            far = dmax(far, (v - u).abs())
          }
        }
      } else if kind == 10 {
        let w = b.unsafe_get(ob + 2)
        let h = b.unsafe_get(ob + 3)
        let dx0 = ((b.unsafe_get(ob + 12) - a.unsafe_get(oa + 12)) * w).abs()
        let dy0 = ((b.unsafe_get(ob + 13) - a.unsafe_get(oa + 13)) * h).abs()
        let dx1 = ((b.unsafe_get(ob + 14) - a.unsafe_get(oa + 14)) * w).abs()
        let dy1 = ((b.unsafe_get(ob + 15) - a.unsafe_get(oa + 15)) * h).abs()
        far = dmax(far, dmax(dmax(dx0, dy0), dmax(dx1, dy1)))
      } else {
        self.step_known = false
        return
      }
    }
  }
  // Chunk 16 (slots 16..23)
  if first_diff <= 16 {
    if a.unsafe_get(oa + 16) != b.unsafe_get(ob + 16) ||
      a.unsafe_get(oa + 17) != b.unsafe_get(ob + 17) ||
      a.unsafe_get(oa + 18) != b.unsafe_get(ob + 18) ||
      a.unsafe_get(oa + 19) != b.unsafe_get(ob + 19) {
      any = true
      for j in 16..<20 {
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
            self.step_known = false
            return
          }
          far = dmax(far, (v - u).abs())
        }
      }
    }
    if a.unsafe_get(oa + 20) != b.unsafe_get(ob + 20) ||
      a.unsafe_get(oa + 21) != b.unsafe_get(ob + 21) ||
      a.unsafe_get(oa + 22) != b.unsafe_get(ob + 22) ||
      a.unsafe_get(oa + 23) != b.unsafe_get(ob + 23) {
      if a.unsafe_get(oa + 20) != b.unsafe_get(ob + 20) {
        self.step_known = false
        return
      }
      any = true
      if kind == 0 || kind == 5 || kind == 6 {
        for j in 21..<24 {
          let u = a.unsafe_get(oa + j)
          let v = b.unsafe_get(ob + j)
          if u != v {
            if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
              self.step_known = false
              return
            }
            far = dmax(far, (v - u).abs())
          }
        }
      } else if kind == 4 {
        if a.unsafe_get(oa + 22) != b.unsafe_get(ob + 22) {
          self.step_known = false
          return
        }
        let u21 = a.unsafe_get(oa + 21)
        let v21 = b.unsafe_get(ob + 21)
        if u21 != v21 {
          ink = dmax(ink, (v21 - u21).abs())
        }
        let u23 = a.unsafe_get(oa + 23)
        let v23 = b.unsafe_get(ob + 23)
        if u23 != v23 {
          ink = dmax(ink, (v23 - u23).abs())
        }
      } else {
        self.step_known = false
        return
      }
    }
  }
  // Chunk 24 (slots 24..31)
  if first_diff <= 24 {
    if a.unsafe_get(oa + 24) != b.unsafe_get(ob + 24) ||
      a.unsafe_get(oa + 25) != b.unsafe_get(ob + 25) ||
      a.unsafe_get(oa + 26) != b.unsafe_get(ob + 26) ||
      a.unsafe_get(oa + 27) != b.unsafe_get(ob + 27) ||
      a.unsafe_get(oa + 28) != b.unsafe_get(ob + 28) ||
      a.unsafe_get(oa + 29) != b.unsafe_get(ob + 29) ||
      a.unsafe_get(oa + 30) != b.unsafe_get(ob + 30) ||
      a.unsafe_get(oa + 31) != b.unsafe_get(ob + 31) {
      any = true
      for j in 24..<28 {
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
            self.step_known = false
            return
          }
          far = dmax(far, (v - u).abs())
        }
      }
      for j in 28..<32 {
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          ink = dmax(ink, (v - u).abs())
        }
      }
    }
  }
  // Chunk 32 (slots 32..39): slot 32 is rotation angle (handled below), 35 is flag (3), rest are length/place (0).
  let mut turn = 0.0
  if first_diff <= 32 {
    let a32 = a.unsafe_get(oa + 32)
    let b32 = b.unsafe_get(ob + 32)
    if a32 != b32 {
      any = true
      turn = (b32 - a32).abs()
    }
    if a.unsafe_get(oa + 33) != b.unsafe_get(ob + 33) ||
      a.unsafe_get(oa + 34) != b.unsafe_get(ob + 34) ||
      a.unsafe_get(oa + 35) != b.unsafe_get(ob + 35) ||
      a.unsafe_get(oa + 36) != b.unsafe_get(ob + 36) ||
      a.unsafe_get(oa + 37) != b.unsafe_get(ob + 37) ||
      a.unsafe_get(oa + 38) != b.unsafe_get(ob + 38) ||
      a.unsafe_get(oa + 39) != b.unsafe_get(ob + 39) {
      if a.unsafe_get(oa + 35) != b.unsafe_get(ob + 35) {
        self.step_known = false
        return
      }
      any = true
      for j in 33..<40 {
        if j == 35 {
          continue
        }
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
            self.step_known = false
            return
          }
          far = dmax(far, (v - u).abs())
        }
      }
    }
  }
  // Chunk 40 (slots 40..47): all length/place (0).
  if first_diff <= 40 {
    if a.unsafe_get(oa + 40) != b.unsafe_get(ob + 40) ||
      a.unsafe_get(oa + 41) != b.unsafe_get(ob + 41) ||
      a.unsafe_get(oa + 42) != b.unsafe_get(ob + 42) ||
      a.unsafe_get(oa + 43) != b.unsafe_get(ob + 43) ||
      a.unsafe_get(oa + 44) != b.unsafe_get(ob + 44) ||
      a.unsafe_get(oa + 45) != b.unsafe_get(ob + 45) ||
      a.unsafe_get(oa + 46) != b.unsafe_get(ob + 46) ||
      a.unsafe_get(oa + 47) != b.unsafe_get(ob + 47) {
      any = true
      for j in 40..<48 {
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
            self.step_known = false
            return
          }
          far = dmax(far, (v - u).abs())
        }
      }
    }
  }
  // Chunk 48 (slots 48..55): 48..51 are ink (1), 52..55 are length/place (0).
  if first_diff <= 48 {
    if a.unsafe_get(oa + 48) != b.unsafe_get(ob + 48) ||
      a.unsafe_get(oa + 49) != b.unsafe_get(ob + 49) ||
      a.unsafe_get(oa + 50) != b.unsafe_get(ob + 50) ||
      a.unsafe_get(oa + 51) != b.unsafe_get(ob + 51) ||
      a.unsafe_get(oa + 52) != b.unsafe_get(ob + 52) ||
      a.unsafe_get(oa + 53) != b.unsafe_get(ob + 53) ||
      a.unsafe_get(oa + 54) != b.unsafe_get(ob + 54) ||
      a.unsafe_get(oa + 55) != b.unsafe_get(ob + 55) {
      any = true
      for j in 48..<52 {
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          ink = dmax(ink, (v - u).abs())
        }
      }
      for j in 52..<56 {
        let u = a.unsafe_get(oa + j)
        let v = b.unsafe_get(ob + j)
        if u != v {
          if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
            self.step_known = false
            return
          }
          far = dmax(far, (v - u).abs())
        }
      }
    }
  }
  // Chunk 56 (slots 56..59): all length/place (0).
  if a.unsafe_get(oa + 56) != b.unsafe_get(ob + 56) ||
    a.unsafe_get(oa + 57) != b.unsafe_get(ob + 57) ||
    a.unsafe_get(oa + 58) != b.unsafe_get(ob + 58) ||
    a.unsafe_get(oa + 59) != b.unsafe_get(ob + 59) {
    any = true
    for j in 56..<60 {
      let u = a.unsafe_get(oa + j)
      let v = b.unsafe_get(ob + j)
      if u != v {
        if u.abs() > 1.0e6 || v.abs() > 1.0e6 {
          self.step_known = false
          return
        }
        far = dmax(far, (v - u).abs())
      }
    }
  }
  // (no number of it changed: a stream's picture, or a band whose pieces did; nothing known of how far)
  if !any {
    self.step_known = false
    return
  }
  // turned: as far round as its farthest pixel goes, the arc of its turn
  // (the short way round: a turn by the clock goes on from a whole turn to none)
  if turn > 0.0 {
    let bx = b.unsafe_get(ob)
    let by = b.unsafe_get(ob + 1)
    let w = b.unsafe_get(ob + 2)
    let h = b.unsafe_get(ob + 3)
    let px = b.unsafe_get(ob + 33)
    let py = b.unsafe_get(ob + 34)
    let reach = if kind == 10 {
      let sw = b.unsafe_get(ob + 4)
      let dx0 = bx + b.unsafe_get(ob + 12) * w - px
      let dy0 = by + b.unsafe_get(ob + 13) * h - py
      let dx1 = bx + b.unsafe_get(ob + 14) * w - px
      let dy1 = by + b.unsafe_get(ob + 15) * h - py
      dmax((dx0 * dx0 + dy0 * dy0).sqrt() + sw, (dx1 * dx1 + dy1 * dy1).sqrt() + sw)
    } else {
      let dx = dmax((bx - px).abs(), (bx + w - px).abs())
      let dy = dmax((by - py).abs(), (by + h - py).abs())
      (dx * dx + dy * dy).sqrt()
    }
    let round = 2.0 * 3.141592653589793
    let t = turn - (turn / round).floor() * round
    far = dmax(far, dmin(t, round - t) * reach)
  }
  self.step_far = dmax(self.step_far, far)
  self.step_ink = dmax(self.step_ink, ink)
}

///|
/// Compare instance `ka` of `a` and `kb` of `b`, returning `-1` when all 60 numbers match or the 8-slot chunk offset
/// (`0, 8, 16, ..., 56`) of the first differing chunk.
fn same_pair_diff(a : FixedArray[Double], ka : Int, b : FixedArray[Double], kb : Int) -> Int {
  let oa = ka * inst_size
  let ob = kb * inst_size
  guard oa >= 0 && ob >= 0 && oa + inst_size <= a.length() && ob + inst_size <= b.length() else {
    @halt.saying("damage: an instance past its frame")
  }
  if a.unsafe_get(oa) != b.unsafe_get(ob) ||
    a.unsafe_get(oa + 1) != b.unsafe_get(ob + 1) ||
    a.unsafe_get(oa + 2) != b.unsafe_get(ob + 2) ||
    a.unsafe_get(oa + 3) != b.unsafe_get(ob + 3) ||
    a.unsafe_get(oa + 4) != b.unsafe_get(ob + 4) ||
    a.unsafe_get(oa + 5) != b.unsafe_get(ob + 5) ||
    a.unsafe_get(oa + 6) != b.unsafe_get(ob + 6) ||
    a.unsafe_get(oa + 7) != b.unsafe_get(ob + 7) {
    return 0
  }
  if a.unsafe_get(oa + 8) != b.unsafe_get(ob + 8) ||
    a.unsafe_get(oa + 9) != b.unsafe_get(ob + 9) ||
    a.unsafe_get(oa + 10) != b.unsafe_get(ob + 10) ||
    a.unsafe_get(oa + 11) != b.unsafe_get(ob + 11) ||
    a.unsafe_get(oa + 12) != b.unsafe_get(ob + 12) ||
    a.unsafe_get(oa + 13) != b.unsafe_get(ob + 13) ||
    a.unsafe_get(oa + 14) != b.unsafe_get(ob + 14) ||
    a.unsafe_get(oa + 15) != b.unsafe_get(ob + 15) {
    return 8
  }
  if a.unsafe_get(oa + 16) != b.unsafe_get(ob + 16) ||
    a.unsafe_get(oa + 17) != b.unsafe_get(ob + 17) ||
    a.unsafe_get(oa + 18) != b.unsafe_get(ob + 18) ||
    a.unsafe_get(oa + 19) != b.unsafe_get(ob + 19) ||
    a.unsafe_get(oa + 20) != b.unsafe_get(ob + 20) ||
    a.unsafe_get(oa + 21) != b.unsafe_get(ob + 21) ||
    a.unsafe_get(oa + 22) != b.unsafe_get(ob + 22) ||
    a.unsafe_get(oa + 23) != b.unsafe_get(ob + 23) {
    return 16
  }
  if a.unsafe_get(oa + 24) != b.unsafe_get(ob + 24) ||
    a.unsafe_get(oa + 25) != b.unsafe_get(ob + 25) ||
    a.unsafe_get(oa + 26) != b.unsafe_get(ob + 26) ||
    a.unsafe_get(oa + 27) != b.unsafe_get(ob + 27) ||
    a.unsafe_get(oa + 28) != b.unsafe_get(ob + 28) ||
    a.unsafe_get(oa + 29) != b.unsafe_get(ob + 29) ||
    a.unsafe_get(oa + 30) != b.unsafe_get(ob + 30) ||
    a.unsafe_get(oa + 31) != b.unsafe_get(ob + 31) {
    return 24
  }
  if a.unsafe_get(oa + 32) != b.unsafe_get(ob + 32) ||
    a.unsafe_get(oa + 33) != b.unsafe_get(ob + 33) ||
    a.unsafe_get(oa + 34) != b.unsafe_get(ob + 34) ||
    a.unsafe_get(oa + 35) != b.unsafe_get(ob + 35) ||
    a.unsafe_get(oa + 36) != b.unsafe_get(ob + 36) ||
    a.unsafe_get(oa + 37) != b.unsafe_get(ob + 37) ||
    a.unsafe_get(oa + 38) != b.unsafe_get(ob + 38) ||
    a.unsafe_get(oa + 39) != b.unsafe_get(ob + 39) {
    return 32
  }
  if a.unsafe_get(oa + 40) != b.unsafe_get(ob + 40) ||
    a.unsafe_get(oa + 41) != b.unsafe_get(ob + 41) ||
    a.unsafe_get(oa + 42) != b.unsafe_get(ob + 42) ||
    a.unsafe_get(oa + 43) != b.unsafe_get(ob + 43) ||
    a.unsafe_get(oa + 44) != b.unsafe_get(ob + 44) ||
    a.unsafe_get(oa + 45) != b.unsafe_get(ob + 45) ||
    a.unsafe_get(oa + 46) != b.unsafe_get(ob + 46) ||
    a.unsafe_get(oa + 47) != b.unsafe_get(ob + 47) {
    return 40
  }
  if a.unsafe_get(oa + 48) != b.unsafe_get(ob + 48) ||
    a.unsafe_get(oa + 49) != b.unsafe_get(ob + 49) ||
    a.unsafe_get(oa + 50) != b.unsafe_get(ob + 50) ||
    a.unsafe_get(oa + 51) != b.unsafe_get(ob + 51) ||
    a.unsafe_get(oa + 52) != b.unsafe_get(ob + 52) ||
    a.unsafe_get(oa + 53) != b.unsafe_get(ob + 53) ||
    a.unsafe_get(oa + 54) != b.unsafe_get(ob + 54) ||
    a.unsafe_get(oa + 55) != b.unsafe_get(ob + 55) {
    return 48
  }
  if a.unsafe_get(oa + 56) != b.unsafe_get(ob + 56) ||
    a.unsafe_get(oa + 57) != b.unsafe_get(ob + 57) ||
    a.unsafe_get(oa + 58) != b.unsafe_get(ob + 58) ||
    a.unsafe_get(oa + 59) != b.unsafe_get(ob + 59) {
    return 56
  }
  -1
}

///|
/// Whether the `n` shapes' pieces from `first` (a band's: its 12 and 13) are the same in `a` (its pieces from
/// instance `seg_a`, `count_a` instances) and `b`: six to an instance, in the fours `seg_slots` says.
fn same_pieces(
  a : FixedArray[Double],
  seg_a : Int,
  count_a : Int,
  b : FixedArray[Double],
  seg_b : Int,
  count_b : Int,
  first : Int,
  n : Int,
) -> Bool {
  if n <= 0 {
    return true
  }
  let first_grp = first / 6
  let last_grp = (first + n - 1) / 6
  if first < 0 ||
    seg_a + first_grp < 0 ||
    seg_b + first_grp < 0 ||
    seg_a + last_grp >= count_a ||
    seg_b + last_grp >= count_b ||
    (seg_a + last_grp + 1) * inst_size > a.length() ||
    (seg_b + last_grp + 1) * inst_size > b.length() {
    return false
  }
  let mut base_a = (seg_a + first_grp) * inst_size
  let mut base_b = (seg_b + first_grp) * inst_size
  let mut rem = first - first_grp * 6
  let mut left = n
  while left > 0 {
    if rem == 0 && left >= 6 {
      if a.unsafe_get(base_a) != b.unsafe_get(base_b) ||
        a.unsafe_get(base_a + 1) != b.unsafe_get(base_b + 1) ||
        a.unsafe_get(base_a + 2) != b.unsafe_get(base_b + 2) ||
        a.unsafe_get(base_a + 3) != b.unsafe_get(base_b + 3) ||
        a.unsafe_get(base_a + 8) != b.unsafe_get(base_b + 8) ||
        a.unsafe_get(base_a + 9) != b.unsafe_get(base_b + 9) ||
        a.unsafe_get(base_a + 10) != b.unsafe_get(base_b + 10) ||
        a.unsafe_get(base_a + 11) != b.unsafe_get(base_b + 11) ||
        a.unsafe_get(base_a + 12) != b.unsafe_get(base_b + 12) ||
        a.unsafe_get(base_a + 13) != b.unsafe_get(base_b + 13) ||
        a.unsafe_get(base_a + 14) != b.unsafe_get(base_b + 14) ||
        a.unsafe_get(base_a + 15) != b.unsafe_get(base_b + 15) ||
        a.unsafe_get(base_a + 16) != b.unsafe_get(base_b + 16) ||
        a.unsafe_get(base_a + 17) != b.unsafe_get(base_b + 17) ||
        a.unsafe_get(base_a + 18) != b.unsafe_get(base_b + 18) ||
        a.unsafe_get(base_a + 19) != b.unsafe_get(base_b + 19) ||
        a.unsafe_get(base_a + 24) != b.unsafe_get(base_b + 24) ||
        a.unsafe_get(base_a + 25) != b.unsafe_get(base_b + 25) ||
        a.unsafe_get(base_a + 26) != b.unsafe_get(base_b + 26) ||
        a.unsafe_get(base_a + 27) != b.unsafe_get(base_b + 27) ||
        a.unsafe_get(base_a + 28) != b.unsafe_get(base_b + 28) ||
        a.unsafe_get(base_a + 29) != b.unsafe_get(base_b + 29) ||
        a.unsafe_get(base_a + 30) != b.unsafe_get(base_b + 30) ||
        a.unsafe_get(base_a + 31) != b.unsafe_get(base_b + 31) {
        return false
      }
      base_a = base_a + inst_size
      base_b = base_b + inst_size
      left = left - 6
      continue
    }
    let slot_off = seg_slots.unsafe_get(rem) * 4
    let oa = base_a + slot_off
    let ob = base_b + slot_off
    if a.unsafe_get(oa) != b.unsafe_get(ob) ||
      a.unsafe_get(oa + 1) != b.unsafe_get(ob + 1) ||
      a.unsafe_get(oa + 2) != b.unsafe_get(ob + 2) ||
      a.unsafe_get(oa + 3) != b.unsafe_get(ob + 3) {
      return false
    }
    rem = rem + 1
    if rem == 6 {
      rem = 0
      base_a = base_a + inst_size
      base_b = base_b + inst_size
    }
    left = left - 1
  }
  true
}

///|
/// Fast unrolled 4-lane FNV-1a fingerprint over an instance's 24 core slots (`0..23`: rect, radius, kind,
/// style/border/glyphs, fill color, border/atlas/band slots, main clip rect, texture/ink). Used by `Damage::changed`
/// when `seg != seg_old` for `having()` pre-filtering, `common_sorted()`'s `most_edits` check, and
/// `match_between_checked()` pairing; instances whose mutation is confined to tail slots `24..59` pair through Myers
/// instead of dropping as unmatched, and every matched pair `(ko, kn)` is still unconditionally verified across all 60
/// slots (and band pieces) by `same_diff(ko, kn)` so damage coverage stays sound.
fn inst_hash(a : FixedArray[Double], k : Int) -> Int64 {
  let o = k * inst_size
  guard k >= 0 && o + inst_size <= a.length() else { @halt.saying("damage: an instance past its frame") }
  let prime = 1099511628211L
  let mut h0 = -3750763034362895579L
  let mut h1 = -3750763034362895579L ^ 0x9e3779b97f4a7c15L
  let mut h2 = -3750763034362895579L ^ 0x517cc1b727220a95L
  let mut h3 = -3750763034362895579L ^ 0x2545f4914f6cdd1dL
  h0 = (h0 ^ a.unsafe_get(o).reinterpret_as_int64()) * prime
  h1 = (h1 ^ a.unsafe_get(o + 1).reinterpret_as_int64()) * prime
  h2 = (h2 ^ a.unsafe_get(o + 2).reinterpret_as_int64()) * prime
  h3 = (h3 ^ a.unsafe_get(o + 3).reinterpret_as_int64()) * prime
  h0 = (h0 ^ a.unsafe_get(o + 4).reinterpret_as_int64()) * prime
  h1 = (h1 ^ a.unsafe_get(o + 5).reinterpret_as_int64()) * prime
  h2 = (h2 ^ a.unsafe_get(o + 6).reinterpret_as_int64()) * prime
  h3 = (h3 ^ a.unsafe_get(o + 7).reinterpret_as_int64()) * prime
  h0 = (h0 ^ a.unsafe_get(o + 8).reinterpret_as_int64()) * prime
  h1 = (h1 ^ a.unsafe_get(o + 9).reinterpret_as_int64()) * prime
  h2 = (h2 ^ a.unsafe_get(o + 10).reinterpret_as_int64()) * prime
  h3 = (h3 ^ a.unsafe_get(o + 11).reinterpret_as_int64()) * prime
  h0 = (h0 ^ a.unsafe_get(o + 12).reinterpret_as_int64()) * prime
  h1 = (h1 ^ a.unsafe_get(o + 13).reinterpret_as_int64()) * prime
  h2 = (h2 ^ a.unsafe_get(o + 14).reinterpret_as_int64()) * prime
  h3 = (h3 ^ a.unsafe_get(o + 15).reinterpret_as_int64()) * prime
  h0 = (h0 ^ a.unsafe_get(o + 16).reinterpret_as_int64()) * prime
  h1 = (h1 ^ a.unsafe_get(o + 17).reinterpret_as_int64()) * prime
  h2 = (h2 ^ a.unsafe_get(o + 18).reinterpret_as_int64()) * prime
  h3 = (h3 ^ a.unsafe_get(o + 19).reinterpret_as_int64()) * prime
  h0 = (h0 ^ a.unsafe_get(o + 20).reinterpret_as_int64()) * prime
  h1 = (h1 ^ a.unsafe_get(o + 21).reinterpret_as_int64()) * prime
  h2 = (h2 ^ a.unsafe_get(o + 22).reinterpret_as_int64()) * prime
  h3 = (h3 ^ a.unsafe_get(o + 23).reinterpret_as_int64()) * prime
  let mut h = (h0 ^ h1) * prime
  h = (h ^ h2) * prime
  (h ^ h3) * prime
}

///|
/// Hashes of `n` consecutive instances starting at `head` of the kept frame (`prev`) or this frame, cached per stamp.
fn Damage::hashes_of(self : Damage, prev : Bool, inst : FixedArray[Double], head : Int, n : Int) -> FixedArray[Int64] {
  if n <= 0 {
    return []
  }
  let last = head + n - 1
  let stamp = if prev { self.prev_stamp } else { self.stamp }
  if prev {
    if last >= self.prev_at.length() {
      self.prev_at = grown_at(self.prev_at, last)
      self.prev_hash = grown_hash(self.prev_hash, last)
    }
  } else if last >= self.cur_at.length() {
    self.cur_at = grown_at(self.cur_at, last)
    self.cur_hash = grown_hash(self.cur_hash, last)
  }
  let at = if prev { self.prev_at } else { self.cur_at }
  let hs = if prev { self.prev_hash } else { self.cur_hash }
  let out = FixedArray::make(n, 0L)
  for i in 0..<n {
    let k = head + i
    let h = if stamp >= 0 && at.unsafe_get(k) == stamp {
      hs.unsafe_get(k)
    } else {
      let computed = inst_hash(inst, k)
      if stamp >= 0 {
        hs.unsafe_set(k, computed)
        at.unsafe_set(k, stamp)
      }
      computed
    }
    out.unsafe_set(i, h)
  }
  out
}

///|
fn grown_at(a : FixedArray[Int], k : Int) -> FixedArray[Int] {
  let b = FixedArray::make((k + 1) * 2, -1)
  a.blit_to(b, len=a.length())
  b
}

///|
fn grown_hash(a : FixedArray[Int64], k : Int) -> FixedArray[Int64] {
  let b = FixedArray::make((k + 1) * 2, 0L)
  a.blit_to(b, len=a.length())
  b
}

///|
/// The most edits match_between looks for: more apart than this, the run is drawn again whole.
let most_edits = 512

///|
/// Number of matching elements (counting multiplicity) between two already-sorted hash arrays.
fn common_sorted(sa : FixedArray[Int64], sb : FixedArray[Int64]) -> Int {
  let la = sa.length()
  let lb = sb.length()
  let mut i = 0
  let mut j = 0
  let mut same = 0
  while i < la && j < lb {
    let a = sa.unsafe_get(i)
    let b = sb.unsafe_get(j)
    if a == b {
      same = same + 1
      i = i + 1
      j = j + 1
    } else if a < b {
      i = i + 1
    } else {
      j = j + 1
    }
  }
  same
}

///|
/// Which of the hashes `h` (instances, inst_hash) have an equal one in `sorted` (another run's, sorted): their places,
/// in order.
fn having(h : FixedArray[Int64], sorted : FixedArray[Int64]) -> Array[Int] {
  let out : Array[Int] = []
  let slen = sorted.length()
  if slen == 0 {
    return out
  }
  let hlen = h.length()
  for i = 0; i < hlen; i = i + 1 {
    let x = h.unsafe_get(i)
    let mut lo = 0
    let mut hi = slen
    while lo < hi {
      let mid = (lo + hi) >> 1
      if sorted.unsafe_get(mid) < x {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    if lo < slen && sorted.unsafe_get(lo) == x {
      out.push(i)
    }
  }
  out
}

///|
/// Two runs of instances, by their hashes `ha` and `hb` (inst_hash), matched in order where they are equal, the fewest
/// left over (Myers's O(ND) diff), assuming the caller already proved via `common_sorted(sa, sb)` that the unmatched
/// edit lower bound is `<= most_edits`: each pair (place in `ha`, place in `hb`), one of them -1 where the other has
/// no match. None past `most_edits`.
fn match_between_checked(ha : FixedArray[Int64], hb : FixedArray[Int64]) -> Array[(Int, Int)]? {
  let n = ha.length()
  let m = hb.length()
  let most = if n + m < most_edits { n + m } else { most_edits }
  let off = most + 1
  let v = FixedArray::make(2 * off + 1, 0)
  let trace : Array[FixedArray[Int]] = []
  let mut found = -1
  for d in 0..=most {
    trace.push(v.copy())
    let mut k = -d
    while k <= d {
      let mut x = if k == -d || (k != d && v.unsafe_get(off + k - 1) < v.unsafe_get(off + k + 1)) {
        v.unsafe_get(off + k + 1)
      } else {
        v.unsafe_get(off + k - 1) + 1
      }
      let mut y = x - k
      while x < n && y < m && ha.unsafe_get(x) == hb.unsafe_get(y) {
        x = x + 1
        y = y + 1
      }
      v.unsafe_set(off + k, x)
      if x >= n && y >= m {
        found = d
        break
      }
      k = k + 2
    }
    if found >= 0 {
      break
    }
  }
  if found < 0 {
    return None
  }
  // back from the end: the snakes matched, each step between an edit
  let out : Array[(Int, Int)] = []
  let mut x = n
  let mut y = m
  let mut d = found
  while d >= 0 {
    let tv = trace[d]
    let k = x - y
    let pk = if k == -d || (k != d && tv[off + k - 1] < tv[off + k + 1]) { k + 1 } else { k - 1 }
    let px = if d == 0 { 0 } else { tv[off + pk] }
    let py = if d == 0 { 0 } else { px - pk }
    while x > px && y > py {
      out.push((x - 1, y - 1))
      x = x - 1
      y = y - 1
    }
    if d > 0 {
      if x == px {
        out.push((-1, py))
      } else {
        out.push((px, -1))
      }
    }
    x = px
    y = py
    d = d - 1
  }
  Some(out)
}

///|
/// Where a piece of a shape is in its instance (kind 12: src/ui/shape.mbt `seg_slots`): its four numbers' first.
let seg_slots : FixedArray[Int] = [0, 2, 3, 4, 6, 7]

///|
fn kind_at(a : FixedArray[Double], k : Int) -> Int {
  (a[k * inst_size + 5] + 0.5).to_int()
}

///|
fn is_glass(kind : Int) -> Bool {
  kind == 5 || kind == 6 || kind == 7
}

///|
/// Liquid glass's 23 at `o`: liquid glass merge radius, or 8pt tail protrusion for bubble tails (`-1.0` / `-2.0`).
fn glass_rim(a : FixedArray[Double], o : Int) -> Double {
  if a[o + 23] < -0.5 && a[o + 23] > -2.5 {
    8.0
  } else {
    dmax(a[o + 23], 0.0)
  }
}

///|
/// How far round its rect what a capture of the glass instance `k` copies reaches (apple_render.m grab_of's margin,
/// every renderer's), and a pixel more.
fn glass_margin(a : FixedArray[Double], k : Int) -> Double {
  let o = k * inst_size
  let liquid = kind_at(a, k) == 6
  // (contained: its own box, its blur said below 0 — frosted kind 5 only)
  if !liquid && a[o + 7] < 0.0 {
    return 2.0 + reach_pad
  }
  let eff_blur = if liquid && a[o + 7] < 0.0 { 0.0 } else { a[o + 7] }
  3.0 * eff_blur +
  (if liquid { a[o + 21] * (1.0 + a[o + 22].abs()) + dmax(a[o + 23], 0.0) } else { 0.0 }) +
  2.0 +
  reach_pad
}

///|
/// What of instance `k` of `a` a capture of glass takes in (grab_of's): liquid glass its rect and its rim (23) round
/// it, frosted bubble tail its 8pt tail protrusion, the rest what its clip shows of its rect.
fn glass_box(a : FixedArray[Double], k : Int, into : Rect) -> Unit {
  let o = k * inst_size
  guard k >= 0 && o + inst_size <= a.length() else {
    @halt.saying("damage: an instance past its frame")
  }
  let kind = a.unsafe_get(o + 5).to_int()
  let ax = a.unsafe_get(o)
  let ay = a.unsafe_get(o + 1)
  let ax1 = ax + a.unsafe_get(o + 2)
  let ay1 = ay + a.unsafe_get(o + 3)
  if kind == 6 {
    let e = glass_rim(a, o)
    into.add(ax - e, ay - e, ax1 + e, ay1 + e)
  } else if kind == 5 &&
    a.unsafe_get(o + 21) == 0.0 &&
    a.unsafe_get(o + 22) == 0.0 &&
    a.unsafe_get(o + 23) < -0.5 &&
    a.unsafe_get(o + 23) > -2.5 {
    let e = 8.0
    into.add(ax - e, ay - e, ax1 + e, ay1 + e)
  } else {
    into.add(
      dmax(ax, a.unsafe_get(o + 16)),
      dmax(ay, a.unsafe_get(o + 17)),
      dmin(ax1, a.unsafe_get(o + 18)),
      dmin(ay1, a.unsafe_get(o + 19)),
    )
  }
}

///|
/// As far as any pixel of instance `k` of `a` reaches, added to `into`; `cut`, in its clip (not: wherever it is moved
/// with what cuts it or not).
fn reach(a : FixedArray[Double], k : Int, into : Rect, cut? : Bool = true) -> Unit {
  let o = k * inst_size
  guard k >= 0 && o + inst_size <= a.length() else {
    @halt.saying("damage: an instance past its frame")
  }
  let kind = a.unsafe_get(o + 5).to_int()
  let grow = if kind == 1 {
    reach_pad
  } else if kind == 0 {
    let s23 = a.unsafe_get(o + 23)
    if s23 < -0.5 && s23 > -2.5 && a.unsafe_get(o + 21) == 0.0 && a.unsafe_get(o + 22) == 0.0 {
      reach_pad + 8.0
    } else {
      reach_pad
    }
  } else if kind == 12 {
    return
  } else if is_glass(kind) {
    // (all a capture of it copies, and all it draws: its group's bounds, inside that)
    let m = glass_margin(a, k)
    let g = Rect::none()
    glass_box(a, k, g)
    if !g.empty() {
      into.add(g.x0 - m, g.y0 - m, g.x1 + m, g.y1 + m)
    }
    return
  } else if kind == 2 {
    reach_pad + 3.0 * a.unsafe_get(o + 7) + 2.0
  } else if kind == 8 {
    let b7 = a.unsafe_get(o + 7)
    let r14 = a.unsafe_get(o + 14)
    reach_pad + 3.0 * (if b7 > 0.0 { b7 } else { 0.0 }) + (if r14 > 0.0 { r14 } else { 0.0 }) + 4.0
  } else {
    reach_pad
  }
  let ax = a.unsafe_get(o)
  let ay = a.unsafe_get(o + 1)
  let mut x0 = ax - grow
  let mut y0 = ay - grow
  let mut x1 = ax + a.unsafe_get(o + 2) + grow
  let mut y1 = ay + a.unsafe_get(o + 3) + grow
  let turned = a.unsafe_get(o + 32) != 0.0
  if turned {
    // turned about its point: the circle through its farthest corner
    let px = a.unsafe_get(o + 33)
    let py = a.unsafe_get(o + 34)
    let dx = dmax((x0 - px).abs(), (x1 - px).abs())
    let dy = dmax((y0 - py).abs(), (y1 - py).abs())
    let rr = (dx * dx + dy * dy).sqrt()
    x0 = px - rr
    y0 = py - rr
    x1 = px + rr
    y1 = py + rr
  }
  // in its clip, where the clip is where it is drawn (not turned with it)
  if cut && (!turned || a.unsafe_get(o + 35) > 0.5) {
    let c0 = a.unsafe_get(o + 16) - reach_pad
    let c1 = a.unsafe_get(o + 17) - reach_pad
    let c2 = a.unsafe_get(o + 18) + reach_pad
    let c3 = a.unsafe_get(o + 19) + reach_pad
    x0 = if x0 > c0 { x0 } else { c0 }
    y0 = if y0 > c1 { y0 } else { c1 }
    x1 = if x1 < c2 { x1 } else { c2 }
    y1 = if y1 < c3 { y1 } else { c3 }
  }
  if x1 <= x0 || y1 <= y0 {
    return
  }
  if x0 < into.x0 {
    into.x0 = x0
  }
  if y0 < into.y0 {
    into.y0 = y0
  }
  if x1 > into.x1 {
    into.x1 = x1
  }
  if y1 > into.y1 {
    into.y1 = y1
  }
}

///|
/// Where the pieces of shapes start in `a` (`count` instances): those of kind 12 after every instance drawn.
fn pieces_from(a : FixedArray[Double], count : Int) -> Int {
  guard count >= 0 && count * inst_size <= a.length() else {
    @halt.saying("damage: pieces_from out of bounds")
  }
  let mut d = count
  let mut off = (count - 1) * inst_size + 5
  while d > 0 && a.unsafe_get(off) == 12.0 {
    d = d - 1
    off = off - inst_size
  }
  d
}

///|
/// The parts changed of a frame of as many instances in the same window as the last (Damage::next).
fn Damage::changed(
  self : Damage,
  inst : FixedArray[Double],
  count : Int,
  w : Double,
  h : Double,
  known : Array[(Double, Double, Double, Double)],
  light_changed : Bool,
) -> Array[(Double, Double, Double, Double)] {
  let prev = self.prev
  let n_old = self.n
  self.seen.clear()
  let window = { x0: 0.0, y0: 0.0, x1: w, y1: h }
  let parts : Array[Rect] = []
  // (the parts past whole_share of the window: the frame drawn whole, nothing more of it compared)
  let most_area = whole_share * w * h
  // (what is known drawn anew, parts from the start: past whole_share of it, nothing compared)
  for r in known {
    let (x0, y0, x1, y1) = r
    let p = { x0, y0, x1, y1 }
    p.cut_to(window)
    if add_part(parts, p) && parts_area(parts) > most_area {
      self.why = 5
      self.step_known = false
      return [(0.0, 0.0, -1.0, -1.0)]
    }
  }
  let seg = pieces_from(inst, count)
  self.seg_now = seg
  let seg_old = if self.kept_seg >= 0 { self.kept_seg } else { pieces_from(prev, n_old) }
  let mut whole = false
  // instance `k_old` of the last frame against `k` of this one: `-2` when identical (including band pieces), `-1` when
  // all 60 numbers matched but a band's pieces changed, or the 8-slot chunk offset (`0, 8, ..., 56`) of the first
  // differing chunk (streams return `0` so `pair_step_from` inspects them from slot 0).
  let same_diff = fn(k_old : Int, k : Int) -> Int {
    let o = k * inst_size
    let t = inst.unsafe_get(o + 20)
    if t >= stream_tex_base && t < view_tex_base {
      return 0
    }
    let diff = same_pair_diff(prev, k_old, inst, k)
    if diff >= 0 {
      return diff
    }
    if inst.unsafe_get(o + 5) != 11.0 ||
      inst.unsafe_get(o + 13) <= 0.0 ||
      same_pieces(prev, seg_old, n_old, inst, seg, count, inst.unsafe_get(o + 12).to_int(), inst.unsafe_get(o + 13).to_int()) {
      -2
    } else {
      -1
    }
  }
  // one that changed: where it was and where it is, in the window, each a part (one near the other, moved a little
  // or the same place: one, as two would be merged; far: two); -1 none. (Worked out in the same two rects for each:
  // a list scrolled changes every instance in it, and a part is made only where one adds to what the parts cover.)
  let was = dmg_was
  let now = dmg_now
  was.clear()
  now.clear()
  let changed = fn(k_old : Int, k : Int, diff : Int) {
    if self.telling && self.seen.length() < 400 && k >= 0 {
      self.seen.push("#\{k} kind \{inst[k * inst_size + 5]} at \{inst[k * inst_size]},\{inst[k * inst_size + 1]}")
    }
    if k_old < 0 || k < 0 {
      self.step_known = false
    } else if self.step_known {
      self.pair_step_from(prev, k_old, inst, k, diff)
    }
    was.clear()
    now.clear()
    if k_old >= 0 {
      self.reach_of(prev, k_old, was)
      was.cut_to(window)
    }
    if k >= 0 {
      self.reach_of(inst, k, now)
      now.cut_to(window)
    }
    let grew = if !was.empty() && !now.empty() && was.near(now) {
      was.add(now.x0, now.y0, now.x1, now.y1)
      add_part(parts, was)
    } else {
      let a = add_part(parts, was)
      add_part(parts, now) || a
    }
    if grew && parts_area(parts) > most_area {
      whole = true
    }
  }
  if seg == seg_old {
    // as many: each against the one where it was
    for k in 0..<seg {
      if whole {
        break
      }
      let diff = same_diff(k, k)
      if diff != -2 {
        changed(k, k, diff)
      }
    }
  } else {
    // another number (a caret shown or hidden, a row's actions under the pointer, a word typed): what is the same
    // from the start and from the end each against its own, what is between drawn again where it was and is
    let least = if seg < seg_old { seg } else { seg_old }
    let mut head = 0
    while head < least && same_diff(head, head) == -2 {
      head = head + 1
    }
    let mut tail = 0
    while tail < least - head && same_diff(seg_old - 1 - tail, seg - 1 - tail) == -2 {
      tail = tail + 1
    }
    // between: what has nothing equal in the other is drawn again where it was or is, however the rest is matched,
    // first (it may make the frame whole: a list scrolled moves every instance in it, each one another); the rest
    // matched in order (the fewest drawn again: Myers's diff of their numbers, over those alone: what has no equal is
    // in no match, so the same pairs as over all, its cost by how far apart those are), too far apart to match, all
    // of it
    let n_a = seg_old - tail - head
    let n_b = seg - tail - head
    let ha = self.hashes_of(true, prev, head, n_a)
    let hb = self.hashes_of(false, inst, head, n_b)
    let sa = ha.copy()
    let sb = hb.copy()
    sa.sort()
    sb.sort()
    let in_a = having(ha, sb)
    let in_b = having(hb, sa)
    let mut x = 0
    for i in 0..<n_a {
      if whole {
        break
      }
      if x < in_a.length() && in_a[x] == i {
        x = x + 1
      } else {
        changed(head + i, -1, 0)
      }
    }
    let mut y = 0
    for j in 0..<n_b {
      if whole {
        break
      }
      if y < in_b.length() && in_b[y] == j {
        y = y + 1
      } else {
        changed(-1, head + j, 0)
      }
    }
    if !whole {
      // Every element in `ra`/`rb` is present in both `sa` and `sb`, so the multiplicity intersection of `(ra, rb)`
      // equals `common_sorted(sa, sb)` without re-copying or re-sorting `ra` and `rb`.
      let min_edits = in_a.length() + in_b.length() - 2 * common_sorted(sa, sb)
      let matched = if min_edits > most_edits {
        None
      } else {
        let ra = FixedArray::makei(in_a.length(), fn(x) { ha.unsafe_get(in_a.unsafe_get(x)) })
        let rb = FixedArray::makei(in_b.length(), fn(y) { hb.unsafe_get(in_b.unsafe_get(y)) })
        match_between_checked(ra, rb)
      }
      match matched {
        Some(ps) =>
          for p in ps {
            if whole {
              break
            }
            let ko = if p.0 < 0 { -1 } else { head + in_a[p.0] }
            let kn = if p.1 < 0 { -1 } else { head + in_b[p.1] }
            if ko < 0 || kn < 0 {
              changed(ko, kn, 0)
            } else {
              let diff = same_diff(ko, kn)
              if diff != -2 {
                changed(ko, kn, diff)
              }
            }
          }
        None => {
          for i in in_a {
            if whole {
              break
            }
            changed(head + i, -1, 0)
          }
          for j in in_b {
            if whole {
              break
            }
            changed(-1, head + j, 0)
          }
        }
      }
    }
  }
  if !whole && light_changed {
    // Global ambient light axis rotated: mark all glass regions (in current or previous frame) dirty so specular
    // glints, inner bevel shadows, and external contours redraw cleanly under partial redraw.
    for gr in glass_groups(inst, seg) {
      if add_part(parts, gr.within(window)) && parts_area(parts) > most_area {
        whole = true
        break
      }
    }
    if !whole {
      for gr in glass_groups(prev, seg_old) {
        if add_part(parts, gr.within(window)) && parts_area(parts) > most_area {
          whole = true
          break
        }
      }
    }
  }
  if whole {
    self.why = 5
    self.step_known = false
    return [(0.0, 0.0, -1.0, -1.0)]
  }
  if parts.is_empty() {
    return []
  }
  // what captures of glass copy, where a part reaches it: all of it in that part, until no more is taken in
  let groups = glass_groups(inst, seg)
  let mut grew = true
  while grew {
    grew = false
    for gr in groups {
      for p in parts {
        if p.meets(gr) && !p.holds(gr.within(window)) {
          if self.telling {
            self.seen.push("glass \{gr.x0},\{gr.y0} to \{gr.x1},\{gr.y1} met by \{p.x0},\{p.y0} to \{p.x1},\{p.y1}")
          }
          let g = gr.within(window)
          p.add(g.x0, g.y0, g.x1, g.y1)
          grew = true
        }
      }
      if grew {
        settle(parts)
        break
      }
    }
  }
  if parts_area(parts) > most_area {
    self.why = 5
    self.step_known = false
    return [(0.0, 0.0, -1.0, -1.0)]
  }
  parts.map(fn(p) { (p.x0, p.y0, p.x1 - p.x0, p.y1 - p.y0) })
}

///|
/// How much of the window `parts` cover, together (apart, as settle leaves them).
fn parts_area(parts : Array[Rect]) -> Double {
  let mut area = 0.0
  for p in parts {
    area = area + (p.x1 - p.x0) * (p.y1 - p.y0)
  }
  area
}

///|
/// The most parts a frame is drawn again in: more are merged, the pair that grows least first.
let most_parts = 4

///|
/// Parts nearer than this (points) are one: two passes over all the instances cost more than the pixels between.
let part_gap = 16.0

///|
/// `r` (in the window) a part of `parts`, merged with those it meets or nears (settle): whether the parts grew. One
/// in a part already is nothing more (settle leaves none near another).
fn add_part(parts : Array[Rect], r : Rect) -> Bool {
  if r.empty() {
    return false
  }
  for p in parts {
    if p.holds(r) {
      return false
    }
  }
  parts.push({ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 })
  settle(parts)
  true
}

///|
/// Parts that meet or near each other merged, then the fewest-growing pairs until `most_parts` are left, and those
/// that then near each other merged too: none left near another.
fn settle(parts : Array[Rect]) -> Unit {
  merge_near(parts)
  if parts.length() > most_parts {
    fewer(parts)
    merge_near(parts)
  }
}

///|
/// Parts that meet or near each other merged.
fn merge_near(parts : Array[Rect]) -> Unit {
  let mut merged = true
  while merged {
    merged = false
    for i in 0..<parts.length() {
      for j in (i + 1)..<parts.length() {
        if parts[i].near(parts[j]) {
          let b = parts.remove(j)
          parts[i].add(b.x0, b.y0, b.x1, b.y1)
          merged = true
          break
        }
      }
      if merged {
        break
      }
    }
  }
}

///|
/// The pairs whose rect grows least merged until `most_parts` are left.
fn fewer(parts : Array[Rect]) -> Unit {
  while parts.length() > most_parts {
    let mut bi = 0
    let mut bj = 1
    let mut best = 1.0e300
    for i in 0..<parts.length() {
      for j in (i + 1)..<parts.length() {
        let a = parts[i]
        let b = parts[j]
        let u = (dmax(a.x1, b.x1) - dmin(a.x0, b.x0)) * (dmax(a.y1, b.y1) - dmin(a.y0, b.y0))
        let grows = u - a.area() - b.area()
        if grows < best {
          best = grows
          bi = i
          bj = j
        }
      }
    }
    let b = parts.remove(bj)
    parts[bi].add(b.x0, b.y0, b.x1, b.y1)
  }
}

///|
/// What each capture of glass in `a` (its first `seg` instances) copies: the glass sharing it (slot 20, negative)
/// together, the blur's margin round them.
fn glass_groups(a : FixedArray[Double], seg : Int) -> Array[Rect] {
  let ids : Array[Double] = []
  let boxes : Array[Rect] = []
  let margins : Array[Double] = []
  for k in 0..<seg {
    let id = a[k * inst_size + 20]
    if id >= 0.0 || !is_glass(kind_at(a, k)) {
      continue
    }
    let mut at = -1
    for j, x in ids {
      if x == id {
        at = j
        break
      }
    }
    if at < 0 {
      ids.push(id)
      boxes.push(Rect::none())
      margins.push(0.0)
      at = ids.length() - 1
    }
    glass_box(a, k, boxes[at])
    margins[at] = dmax(margins[at], glass_margin(a, k))
  }
  let out = []
  for j, bx in boxes {
    if !bx.empty() {
      let m = margins[j]
      out.push({ x0: bx.x0 - m, y0: bx.y0 - m, x1: bx.x1 + m, y1: bx.y1 + m })
    }
  }
  out
}

///|
fn dmax(a : Double, b : Double) -> Double {
  if a > b {
    a
  } else {
    b
  }
}

///|
fn dmin(a : Double, b : Double) -> Double {
  if a < b {
    a
  } else {
    b
  }
}

///|
/// What it compares with put aside (a window's, as another window of the same run is drawn): its putting back.
pub fn Damage::window_take(self : Damage) -> () -> Unit {
  let held = { ..self }
  fn() { self.window_put(held) }
}

///|
/// As it is made (a window made anew): nothing presented yet.
pub fn Damage::window_fresh(self : Damage) -> Unit {
  self.window_put(Damage::new())
}

///|
fn Damage::window_put(self : Damage, o : Damage) -> Unit {
  self.prev = o.prev
  self.n = o.n
  self.w = o.w
  self.h = o.h
  self.scale = o.scale
  self.r = o.r
  self.g = o.g
  self.b = o.b
  self.has = o.has
  self.why = o.why
  self.seen = o.seen
  self.telling = o.telling
  self.groups = o.groups
  self.group_reads = o.group_reads
  self.covers = o.covers
  self.unit_at = o.unit_at
  self.hidden = o.hidden
  self.shown = o.shown
  self.occ_ok = o.occ_ok
  self.occ_count = o.occ_count
  self.occ_w = o.occ_w
  self.occ_h = o.occ_h
  self.occ_units = o.occ_units
  self.occ_pieces = o.occ_pieces
  self.occ_last = o.occ_last
  self.occ_hid = o.occ_hid
  self.cover_unit = o.cover_unit
  self.cover_log = o.cover_log
  self.replay = o.replay
  self.shown_at = o.shown_at
  self.occ_shown = o.occ_shown
  self.units = o.units
  self.prev_hash = o.prev_hash
  self.prev_at = o.prev_at
  self.cur_hash = o.cur_hash
  self.cur_at = o.cur_at
  self.stamp = o.stamp
  self.prev_stamp = o.prev_stamp
  self.given_n = o.given_n
  self.heads_at = o.heads_at
  self.kept_read = o.kept_read
  self.kept_streams = o.kept_streams
  self.kept_glass = o.kept_glass
  self.kept_seg = o.kept_seg
  self.seg_now = o.seg_now
  self.step_far = o.step_far
  self.step_ink = o.step_ink
  self.step_known = o.step_known
}
