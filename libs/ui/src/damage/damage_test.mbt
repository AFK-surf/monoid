///|
/// Instances as scene.mbt paints them: each a rect of `kind`, opaque white, clipped to all of a 400 × 300 window.
fn frame(rects : Array[(Double, Double, Double, Double, Int)]) -> FixedArray[Double] {
  let a = FixedArray::make(rects.length() * 60, 0.0)
  for k, r in rects {
    let o = k * 60
    let (x, y, w, h, kind) = r
    a[o] = x
    a[o + 1] = y
    a[o + 2] = w
    a[o + 3] = h
    a[o + 5] = kind.to_double()
    for j in 8..<12 {
      a[o + j] = 1.0
    }
    a[o + 16] = 0.0
    a[o + 17] = 0.0
    a[o + 18] = 1.0e9
    a[o + 19] = 1.0e9
  }
  a
}

///|
fn copy(a : FixedArray[Double]) -> FixedArray[Double] {
  let b = FixedArray::make(a.length(), 0.0)
  a.blit_to(b, len=a.length())
  b
}

///|
/// A damage that has seen `a`.
fn seen(a : FixedArray[Double]) -> @damage.Damage {
  let d = @damage.Damage::new()
  ignore(d.next(a, a.length() / 60, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0))
  d
}

///|
fn next(d : @damage.Damage, a : FixedArray[Double]) -> Array[(Double, Double, Double, Double)] {
  d.next(a, a.length() / 60, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0)
}

///|
test "the first frame whole, the same again none" {
  let a = frame([(10.0, 10.0, 20.0, 20.0, 0)])
  let d = @damage.Damage::new()
  debug_inspect(next(d, a), content="[(0, 0, -1, -1)]")
  debug_inspect(next(d, a), content="[]")
  d.forget()
  debug_inspect(next(d, a), content="[(0, 0, -1, -1)]")
}

///|
test "an instance that changed: where it is, its edge's reach round it" {
  let a = frame([(0.0, 0.0, 400.0, 300.0, 0), (100.0, 50.0, 20.0, 10.0, 0)])
  let d = seen(a)
  let b = copy(a)
  b[60 + 8] = 0.5
  debug_inspect(next(d, b), content="[(98, 48, 24, 14)]")
}

///|
test "moved: where it was and where it is" {
  let a = frame([(0.0, 0.0, 400.0, 300.0, 0), (100.0, 50.0, 20.0, 10.0, 0)])
  let d = seen(a)
  let b = copy(a)
  b[60] = 130.0
  debug_inspect(next(d, b), content="[(98, 48, 54, 14)]")
}

///|
test "another window, scale or ground: whole" {
  let a = frame([(10.0, 10.0, 20.0, 20.0, 0)])
  let d = seen(a)
  debug_inspect(d.next(a, 1, 401.0, 300.0, 2.0, 1.0, 1.0, 1.0), content="[(0, 0, -1, -1)]")
  debug_inspect(d.next(a, 1, 401.0, 300.0, 3.0, 1.0, 1.0, 1.0), content="[(0, 0, -1, -1)]")
  debug_inspect(d.next(a, 1, 401.0, 300.0, 3.0, 0.0, 1.0, 1.0), content="[(0, 0, -1, -1)]")
  debug_inspect(d.next(a, 1, 401.0, 300.0, 3.0, 0.0, 1.0, 1.0), content="[]")
}

///|
test "another number of instances: the same from the start and the end kept, what is between drawn again" {
  // a ground, a caret shown between two words, then hidden again
  let a = frame([(0.0, 0.0, 400.0, 300.0, 0), (10.0, 10.0, 40.0, 16.0, 1), (60.0, 10.0, 40.0, 16.0, 1)])
  let d = seen(a)
  let b = frame([
    (0.0, 0.0, 400.0, 300.0, 0),
    (10.0, 10.0, 40.0, 16.0, 1),
    (52.0, 10.0, 2.0, 16.0, 0),
    (60.0, 10.0, 40.0, 16.0, 1),
  ])
  debug_inspect(next(d, b), content="[(50, 8, 6, 20)]")
  debug_inspect(next(d, a), content="[(50, 8, 6, 20)]")
  // a word longer at the end
  let c = frame([(0.0, 0.0, 400.0, 300.0, 0), (10.0, 10.0, 40.0, 16.0, 1), (60.0, 10.0, 40.0, 16.0, 1), (100.0, 10.0, 8.0, 16.0, 1)])
  debug_inspect(next(d, c), content="[(98, 8, 12, 20)]")
}

///|
test "more than half the window: whole" {
  let a = frame([(0.0, 0.0, 300.0, 300.0, 0)])
  let d = seen(a)
  let b = copy(a)
  b[8] = 0.0
  debug_inspect(next(d, b), content="[(0, 0, -1, -1)]")
}

///|
test "in its clip, and in the window" {
  let a = frame([(100.0, 50.0, 200.0, 100.0, 0)])
  a[16] = 120.0
  a[17] = 60.0
  a[18] = 140.0
  a[19] = 70.0
  let d = seen(a)
  let b = copy(a)
  b[8] = 0.0
  debug_inspect(next(d, b), content="[(118, 58, 24, 14)]")
  let c = frame([(-10.0, -10.0, 20.0, 20.0, 0)])
  let d = seen(c)
  let e = copy(c)
  e[8] = 0.0
  debug_inspect(next(d, e), content="[(0, 0, 12, 12)]")
}

///|
test "turned: the circle about its point, its clip turned with it not cut by" {
  let a = frame([(100.0, 100.0, 20.0, 20.0, 0)])
  a[32] = 0.5
  a[33] = 110.0
  a[34] = 110.0
  a[16] = 105.0
  a[17] = 105.0
  a[18] = 115.0
  a[19] = 115.0
  let d = seen(a)
  let b = copy(a)
  b[32] = 0.6
  // (half its diagonal grown by the edge's reach: 12 √2)
  debug_inspect(next(d, b), content=(
    #|[
    #|  (
    #|    93.02943725152286,
    #|    93.02943725152286,
    #|    33.94112549695427,
    #|    33.94112549695427,
    #|  ),
    #|]
  ))
  // its clip where it is drawn (35): cut by it
  let c = copy(a)
  c[35] = 1.0
  let d = seen(c)
  let e = copy(c)
  e[32] = 0.6
  debug_inspect(next(d, e), content="[(103, 103, 14, 14)]")
}

///|
test "a shadow: its blur's reach" {
  let a = frame([(100.0, 100.0, 20.0, 20.0, 2)])
  a[7] = 4.0
  let d = seen(a)
  let b = copy(a)
  b[8] = 0.0
  // (3 sigma, 2 more, the edge's 2)
  debug_inspect(next(d, b), content="[(84, 84, 52, 52)]")
}

///|
test "a band whose pieces changed, the band the same" {
  // a band (11) of pieces 7 and 8 (the second piece instance's), then two piece instances (12)
  let a = frame([(50.0, 50.0, 30.0, 8.0, 11), (0.0, 0.0, 0.0, 0.0, 12), (0.0, 0.0, 0.0, 0.0, 12)])
  a[12] = 7.0
  a[13] = 2.0
  let d = seen(a)
  // a piece of the first piece instance: no band of it drawn
  let b = copy(a)
  b[60 + 0] = 0.25
  debug_inspect(next(d, b), content="[]")
  // the band's
  let c = copy(b)
  c[120 + 8] = 0.25
  debug_inspect(next(d, c), content="[(48, 48, 34, 12)]")
}

///|
test "a stream's picture: drawn again each frame" {
  let a = frame([(10.0, 10.0, 20.0, 20.0, 4)])
  a[20] = @damage.stream_tex_base + 3.0
  let d = seen(a)
  debug_inspect(next(d, a), content="[(8, 8, 24, 24)]")
  // a native view's hole: as its numbers say
  let b = copy(a)
  b[20] = @damage.view_tex_base + 3.0
  let d = seen(b)
  debug_inspect(next(d, b), content="[]")
}

///|
test "glass: the part reaching what its capture copies takes all of that in" {
  // frosted glass (5) over a ground, blur 4, its capture -1; a dot that changed under its margin, outside the glass
  let a = frame([(0.0, 0.0, 400.0, 300.0, 0), (200.0, 10.0, 4.0, 4.0, 0), (100.0, 20.0, 80.0, 20.0, 5)])
  a[120 + 7] = 4.0
  a[120 + 20] = -1.0
  let d = seen(a)
  let b = copy(a)
  b[60] = 190.0
  // (the glass's rect, 3 sigma, 2, and the edge's 2 round it: 84 … 196, 4 … 56; the dot's 188 … 206)
  debug_inspect(next(d, b), content="[(84, 4, 122, 52)]")
  // far from it: only the dot
  let c = frame([(0.0, 0.0, 400.0, 300.0, 0), (300.0, 200.0, 4.0, 4.0, 0), (100.0, 20.0, 80.0, 20.0, 5)])
  c[120 + 7] = 4.0
  c[120 + 20] = -1.0
  let d = seen(c)
  let e = copy(c)
  e[60 + 8] = 0.0
  debug_inspect(next(d, e), content="[(298, 198, 8, 8)]")
}

///|
test "glass: a Backdrop lens's spot packed below 0 in its 23 reaches no further than none" {
  // liquid glass (6) bending by 6 over a ground, its capture -1; the dot under its margin changed
  let lens = fn(rim : Double) {
    let a = frame([(0.0, 0.0, 400.0, 300.0, 0), (186.0, 10.0, 4.0, 4.0, 0), (100.0, 20.0, 80.0, 20.0, 6)])
    a[120 + 14] = -1.0
    a[120 + 20] = -1.0
    a[120 + 21] = 6.0
    a[120 + 23] = rim
    let d = seen(a)
    let b = copy(a)
    b[60] = 184.0
    next(d, b)
  }
  assert_eq(lens(-8388607.0), lens(0.0))
  // (a radius said as ever reaches that much further)
  assert_true(lens(8.0) != lens(0.0))
}

///|
test "parts far apart: each its own, up to four; near: one" {
  let a = frame([
    (0.0, 0.0, 400.0, 300.0, 0),
    (10.0, 10.0, 4.0, 4.0, 0),
    (300.0, 10.0, 4.0, 4.0, 0),
    (10.0, 200.0, 4.0, 4.0, 0),
    (300.0, 200.0, 4.0, 4.0, 0),
    (200.0, 100.0, 4.0, 4.0, 0),
    (20.0, 10.0, 4.0, 4.0, 0),
  ])
  let d = seen(a)
  let b = copy(a)
  for k in 1..<7 {
    b[k * 60 + 8] = 0.0
  }
  // (the dot at 20 near the one at 10: one part; five left, the pair whose rect grows least merged)
  debug_inspect(
    next(d, b),
    content="[(8, 8, 18, 198), (298, 8, 8, 8), (298, 198, 8, 8), (198, 98, 8, 8)]",
  )
}

///|
test "another number of instances, two changes far apart: each its own, what is between kept" {
  // a dot near the top that changes colour, rows between, and a caret shown at the foot
  let rows = [(0.0, 0.0, 400.0, 300.0, 0), (10.0, 10.0, 4.0, 4.0, 0)]
  for k in 0..<20 {
    rows.push((20.0, 30.0 + k.to_double() * 10.0, 100.0, 8.0, 1))
  }
  let a = frame(rows)
  let d = seen(a)
  let more = rows.copy()
  more.push((300.0, 280.0, 2.0, 12.0, 0))
  let b = frame(more)
  b[60 + 8] = 0.0
  debug_inspect(next(d, b), content="[(8, 8, 8, 8), (298, 278, 6, 16)]")
}

///|
test "a list scrolled, a row more: each row where it was and where it is, one part, what is beside it kept" {
  // rows moved up 3 points with one more come in at the foot, none of them the same as any before, and a dot drawn
  // among them that stays
  let rows = [(0.0, 0.0, 400.0, 300.0, 0)]
  let moved = [(0.0, 0.0, 400.0, 300.0, 0)]
  for k in 0..<21 {
    if k < 20 {
      rows.push((20.0, 30.0 + k.to_double() * 10.0, 100.0, 8.0, 1))
    }
    moved.push((20.0, 27.0 + k.to_double() * 10.0, 100.0, 8.0, 1))
    if k == 9 {
      rows.push((300.0, 150.0, 4.0, 4.0, 0))
      moved.push((300.0, 150.0, 4.0, 4.0, 0))
    }
  }
  let d = seen(frame(rows))
  debug_inspect(next(d, frame(moved)), content="[(18, 25, 104, 212)]")
}

///|
/// A frame of a ground and a header (kind 13) of group `id` moved by `dy`, standing for `n` instances, the room after it
/// left as `junk` (what a host's frame holds there unwritten).
fn headed(id : Int, n : Int, dy : Double, junk : Double) -> FixedArray[Double] {
  let a = frame([(0.0, 0.0, 400.0, 300.0, 0)])
  let b = FixedArray::make((1 + n) * 60, junk)
  a.blit_to(b, len=60)
  for j in 60..<120 {
    b[j] = 0.0
  }
  b[60 + 1] = dy
  b[60 + 5] = 13.0
  b[60 + 12] = id.to_double()
  b[60 + 13] = 0.0
  b[60 + 14] = n.to_double()
  b
}

///|
test "a header compared as itself, its room passed over; moved, where its group was and is" {
  let d = @damage.Damage::new()
  d.group_set(7, frame([(100.0, 50.0, 20.0, 10.0, 0), (100.0, 70.0, 20.0, 10.0, 0)]), 2)
  let next_h = fn(a : FixedArray[Double]) {
    d.next(a, a.length() / 60, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true)
  }
  debug_inspect(next_h(headed(7, 2, 0.0, 3.0)), content="[(0, 0, -1, -1)]")
  // (the same header, whatever its room holds: nothing)
  debug_inspect(next_h(headed(7, 2, 0.0, 5.0)), content="[]")
  // (moved 40 down: the group's reach where it was and where it is)
  debug_inspect(next_h(headed(7, 2, 40.0, 5.0)), content="[(98, 48, 24, 74)]")
}

///|
test "a group holding a header of another reaches as far as that one does, moved where it stands in it" {
  let d = @damage.Damage::new()
  d.group_set(7, frame([(100.0, 50.0, 20.0, 10.0, 0), (100.0, 70.0, 20.0, 10.0, 0)]), 2)
  // (group 8: an instance, and group 7's header 100 down in one place of it, standing for its two)
  let inner = FixedArray::make(2 * 60, 0.0)
  frame([(10.0, 10.0, 10.0, 10.0, 0)]).blit_to(inner, len=60)
  inner[60 + 1] = 100.0
  inner[60 + 5] = 13.0
  inner[60 + 12] = 7.0
  inner[60 + 14] = 2.0
  d.group_set(8, inner, 2)
  let next_h = fn(a : FixedArray[Double]) {
    d.next(a, a.length() / 60, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true)
  }
  // (its header standing for the three it draws out to)
  ignore(next_h(headed(8, 3, 0.0, 3.0)))
  // (moved 40 down: from its own instance's top to group 7's foot where it stands in it, where it was and is)
  debug_inspect(next_h(headed(8, 3, 40.0, 3.0)), content="[(8, 8, 114, 214)]")
}

///|
test "a frame with only its headers moved: those compared alone, the same parts as the whole frame compared; else none" {
  let whole = @damage.Damage::new()
  let alone = @damage.Damage::new()
  for d in [whole, alone] {
    d.group_set(7, frame([(100.0, 50.0, 20.0, 10.0, 0), (100.0, 70.0, 20.0, 10.0, 0)]), 2)
    ignore(d.next(headed(7, 2, 0.0, 3.0), 3, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true))
  }
  for dy in [40.0, 41.0, 41.0, 0.0] {
    let a = headed(7, 2, dy, 3.0)
    let by_whole = whole.next(a, 3, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true)
    assert_eq(alone.moved(a, 3, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, [1]), Some(by_whole), msg="moved to \{dy}")
  }
  // (glass over where the group moves: what it copies drawn again with it, as the whole frame compared has it)
  let glassed = fn(dy : Double) {
    let a = headed(7, 2, dy, 3.0)
    let g = frame([(90.0, 60.0, 60.0, 30.0, 5)])
    g[20] = -1.0
    let b = FixedArray::make(a.length() + 60, 0.0)
    a.blit_to(b, len=a.length())
    g.blit_to(b, len=60, dst_offset=a.length())
    b
  }
  let gw = @damage.Damage::new()
  let ga = @damage.Damage::new()
  for d in [gw, ga] {
    d.group_set(7, frame([(100.0, 50.0, 20.0, 10.0, 0), (100.0, 70.0, 20.0, 10.0, 0)]), 2)
    ignore(d.next(glassed(0.0), 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true))
  }
  for dy in [40.0, 41.0] {
    let a = glassed(dy)
    let by_whole = gw.next(a, 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true)
    assert_eq(ga.moved(a, 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, [1]), Some(by_whole), msg="under glass, moved to \{dy}")
  }
  // (as a host presents it (ui's h_present: next, then occlude), the kept frame's glass and pictures found of what is
  // drawn alone, its pieces of shapes passed over: the same parts)
  let go = @damage.Damage::new()
  go.group_set(7, frame([(100.0, 50.0, 20.0, 10.0, 0), (100.0, 70.0, 20.0, 10.0, 0)]), 2)
  ignore(go.next(glassed(0.0), 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true))
  ignore(go.occlude(glassed(0.0), 4, 400.0, 300.0))
  let gw2 = @damage.Damage::new()
  gw2.group_set(7, frame([(100.0, 50.0, 20.0, 10.0, 0), (100.0, 70.0, 20.0, 10.0, 0)]), 2)
  ignore(gw2.next(glassed(0.0), 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true))
  for dy in [40.0, 41.0] {
    let a = glassed(dy)
    let by_whole = gw2.next(a, 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true)
    assert_eq(go.moved(a, 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, [1]), Some(by_whole), msg="occluded, moved to \{dy}")
  }
  // (a stream's picture in it, found so: compared whole)
  let streamed = glassed(0.0)
  streamed[3 * 60 + 5] = 4.0
  streamed[3 * 60 + 20] = @damage.stream_tex_base
  let gs = @damage.Damage::new()
  gs.group_set(7, frame([(100.0, 50.0, 20.0, 10.0, 0), (100.0, 70.0, 20.0, 10.0, 0)]), 2)
  ignore(gs.next(streamed, 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, groups=true))
  ignore(gs.occlude(streamed, 4, 400.0, 300.0))
  let moved_streamed = copy(streamed)
  moved_streamed[60 + 1] = 40.0
  assert_eq(gs.moved(moved_streamed, 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, [1]), None)
  // (another number of instances, another window, or what was no header: not so)
  assert_eq(alone.moved(headed(7, 3, 0.0, 3.0), 4, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, [1]), None)
  assert_eq(alone.moved(headed(7, 2, 0.0, 3.0), 3, 500.0, 300.0, 2.0, 1.0, 1.0, 1.0, [1]), None)
  assert_eq(alone.moved(headed(7, 2, 0.0, 3.0), 3, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, [0]), None)
}

///|
test "known drawn anew: a part from the start, past half the window whole with nothing compared" {
  let a = frame([(10.0, 10.0, 20.0, 20.0, 0), (300.0, 200.0, 20.0, 20.0, 0)])
  let d = seen(a)
  let b = copy(a)
  debug_inspect(d.next(b, 2, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, known=[(0.0, 0.0, 100.0, 50.0)]), content="[(0, 0, 100, 50)]")
  // (the known part and what changed besides, each its own)
  b[60 + 8] = 0.5
  debug_inspect(
    d.next(b, 2, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, known=[(0.0, 0.0, 100.0, 50.0)]),
    content="[(0, 0, 100, 50), (298, 198, 24, 24)]",
  )
  debug_inspect(d.next(copy(b), 2, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, known=[(0.0, 0.0, 400.0, 200.0)]), content="[(0, 0, -1, -1)]")
}

///|
test "liquid glass zoom margin includes refraction + abs(chroma), and light_angle rotation dirties glass frames only" {
  // 1. Non-glass frame: rotating light_angle causes zero dirty rects
  let plain = frame([(10.0, 10.0, 40.0, 20.0, 0)])
  let dp = @damage.Damage::new()
  ignore(dp.next(plain, 1, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, light_angle=0.0))
  assert_eq(dp.next(copy(plain), 1, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, light_angle=0.5), [])

  // 2. Liquid glass frame with zoom (slot 7 = -0.25) and negative chroma (slot 22 = -0.5):
  //    glass_margin must NOT treat negative slot 7 as frosted contained (which would drop refraction margin),
  //    and rotating light_angle must dirty the glass region.
  let gl = frame([(100.0, 80.0, 60.0, 40.0, 6), (170.0, 80.0, 10.0, 10.0, 0)])
  gl[7] = -0.25
  gl[20] = -1.0
  gl[21] = 10.0
  gl[22] = -0.5
  gl[23] = 0.0
  let dg = @damage.Damage::new()
  ignore(dg.next(gl, 2, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, light_angle=0.0))
  // Same light_angle, nothing changed -> empty
  assert_eq(dg.next(copy(gl), 2, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, light_angle=0.0), [])
  // Rotating light_angle -> dirties glass group region with full refraction*(1+abs(chroma)) = 15 + 4 = 19pt margin
  let rot_parts = dg.next(copy(gl), 2, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, light_angle=0.785)
  assert_eq(rot_parts, [(81.0, 61.0, 98.0, 78.0)])
  // Subsequent frame at same angle -> clean again
  assert_eq(dg.next(copy(gl), 2, 400.0, 300.0, 2.0, 1.0, 1.0, 1.0, light_angle=0.785), [])
}

///|
test "content_lens (kind 8): reach includes 3*blur + refraction + 4 + reach_pad" {
  let a = frame([(0.0, 0.0, 400.0, 300.0, 0), (100.0, 80.0, 60.0, 40.0, 8)])
  a[60 + 7] = 3.0 // blur
  a[60 + 14] = 6.0 // refraction
  let d = seen(a)
  let b = copy(a)
  b[60 + 7] = 3.5
  // max grow from b: 3*3.5 + 6 + 4 + 2 = 22.5 -> x0 = 77.5, y0 = 57.5, w = 105, h = 85
  debug_inspect(next(d, b), content="[(77.5, 57.5, 105, 85)]")
}

///|
test "bubble tail instances (kind 0, 5, 6) expand damage reach by at least 8pt past x1" {
  // 1. Solid bubble tail (kind 0, slots 21..22 == 0, slot 23 == -1.0)
  let a0 = frame([(0.0, 0.0, 400.0, 300.0, 0), (100.0, 80.0, 80.0, 40.0, 0)])
  a0[60 + 23] = -1.0
  let d0 = seen(a0)
  let b0 = copy(a0)
  b0[60 + 8] = 0.5
  let r0 = next(d0, b0)
  assert_eq(r0.length(), 1)
  assert_true(r0[0].0 + r0[0].2 >= 188.0, msg="kind 0 tail reach must cover x1+8: \{Repr(r0)}")

  // 2. Frosted bubble tail (kind 5, slots 21..22 == 0, slot 23 == -1.0)
  let a5 = frame([(0.0, 0.0, 400.0, 300.0, 0), (100.0, 80.0, 80.0, 40.0, 5)])
  a5[60 + 7] = 2.0
  a5[60 + 20] = -1.0
  a5[60 + 23] = -1.0
  let d5 = seen(a5)
  let b5 = copy(a5)
  b5[60 + 8] = 0.5
  let r5 = next(d5, b5)
  assert_eq(r5.length(), 1)
  assert_true(r5[0].0 + r5[0].2 >= 188.0, msg="kind 5 tail reach must cover x1+8: \{Repr(r5)}")

  // 3. Liquid bubble tail (kind 6, slot 23 == -1.0)
  let a6 = frame([(0.0, 0.0, 400.0, 300.0, 0), (100.0, 80.0, 80.0, 40.0, 6)])
  a6[60 + 7] = 2.0
  a6[60 + 20] = -1.0
  a6[60 + 21] = 22.0
  a6[60 + 22] = 0.05
  a6[60 + 23] = -1.0
  let d6 = seen(a6)
  let b6 = copy(a6)
  b6[60 + 8] = 0.5
  let r6 = next(d6, b6)
  assert_eq(r6.length(), 1)
  assert_true(r6[0].0 + r6[0].2 >= 188.0, msg="kind 6 tail reach must cover x1+8: \{Repr(r6)}")
}
