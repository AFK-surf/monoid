// Rounded exclusion clip (`View::clip_out`, negative `orc` slots 44..47):
// verifies exact curved-boundary exclusion (`in_inst_clip`), corner-crescent visibility, dynamic updates/damage,
// `words_over` zero false positive against an inner `content_lens` layer, and `Damage::occlude` safety.

///|
test "clip_out: emits negative outer radii, preserves corner crescents outside the capsule, and excludes interior" {
  let cutout : @signals.Signal[(Double, Double, Double, Double, Double)?] = @signals.signal(
    Some((50.0, 0.0, 100.0, 60.0, 30.0)),
    same=fn(a, b) { a == b },
  )
  let t = Tester::tree(
    fn(root) {
      root.box(fn(b) {
        b
        .width(Is(Some(200.0)))
        .height(Is(Some(60.0)))
        .radius(Is(30.0))
        .clips(Is(true))
        .clip_out(By(fn() { cutout.get() }))
        |> ignore
        b.box(fn(k) { k.width(Is(Some(200.0))).height(Is(Some(60.0))).ground(Is(0x3366CCFFL)) |> ignore }) |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=200.0,
  )
  t.frame()
  let c = g()
  let mut found = -1
  for i in 0..<c.ninst {
    let b = i * inst_size
    if c.inst[b + 5] == 0.0 && c.inst[b + 2] == 200.0 && c.inst[b + 3] == 60.0 {
      found = i
      break
    }
  }
  assert_true(found >= 0, msg="expected clipped child fill instance")
  let b = found * inst_size
  assert_true(inst_has_outer(c.inst, b), msg="exclusion clip must count as outer clip")
  assert_false(inst_has_outer_in(c.inst, b), msg="exclusion clip must not count as positive intersection outer clip")
  assert_true(inst_has_outer_out(c.inst, b), msg="exclusion clip must set negative outer radii")
  assert_eq(c.inst[b + 40], 50.0)
  assert_eq(c.inst[b + 41], 0.0)
  assert_eq(c.inst[b + 42], 150.0)
  assert_eq(c.inst[b + 43], 60.0)
  assert_eq(c.inst[b + 44], -30.0)
  assert_eq(c.inst[b + 45], -30.0)
  assert_eq(c.inst[b + 46], -30.0)
  assert_eq(c.inst[b + 47], -30.0)
  // Center of capsule (100, 30) is excluded.
  assert_false(in_inst_clip(c.inst, b, 100.0, 30.0), msg="capsule center must be excluded")
  // Just inside the left semicircle (52, 30) is excluded.
  assert_false(in_inst_clip(c.inst, b, 52.0, 30.0), msg="capsule left mid must be excluded")
  // Corner crescent INSIDE bbox [50..150, 0..60] but OUTSIDE curved radius-30 semicircle:
  // At (54, 54), distance from bottom-left arc center (80, 30) is sqrt(26^2 + 24^2) = 35.38 > 30 -> MUST BE VISIBLE!
  assert_true(in_inst_clip(c.inst, b, 54.0, 54.0), msg="bottom-left corner crescent outside curved capsule must stay visible")
  assert_true(in_inst_clip(c.inst, b, 146.0, 54.0), msg="bottom-right corner crescent outside curved capsule must stay visible")
  // Far left / right outside cutout bbox must stay visible.
  assert_true(in_inst_clip(c.inst, b, 30.0, 30.0), msg="left outside cutout must stay visible")
  assert_true(in_inst_clip(c.inst, b, 170.0, 30.0), msg="right outside cutout must stay visible")
  // Clearing clip_out to None restores full visibility and zero outer radii.
  cutout.set(None)
  t.frame()
  let c2 = g()
  let mut found2 = -1
  for i in 0..<c2.ninst {
    let o = i * inst_size
    if c2.inst[o + 5] == 0.0 && c2.inst[o + 2] == 200.0 && c2.inst[o + 3] == 60.0 {
      found2 = i
      break
    }
  }
  assert_true(found2 >= 0)
  let b2 = found2 * inst_size
  assert_false(inst_has_outer(c2.inst, b2), msg="None clip_out must emit zero outer radii")
  assert_true(in_inst_clip(c2.inst, b2, 100.0, 30.0), msg="center visible once clip_out cleared")
}

///|
test "clip_out: Damage::occlude never treats a cutout-punched opaque fill as a full occluder" {
  let t = Tester::tree(
    fn(root) {
      root.box(fn(bg) { bg.over(Is(true)).width(Is(Some(300.0))).height(Is(Some(200.0))).ground(Is(0xFF0000FFL)) |> ignore }) |> ignore
      root.box(fn(cover) {
        cover
        .over(Is(true))
        .width(Is(Some(300.0)))
        .height(Is(Some(200.0)))
        .clip_out(Is(Some((100.0, 50.0, 100.0, 100.0, 50.0))))
        |> ignore
        cover.box(fn(fill) { fill.width(Is(Some(300.0))).height(Is(Some(200.0))).ground(Is(0x00FF00FFL)) |> ignore }) |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=200.0,
  )
  t.frame()
  let c = g()
  let dm = @damage.Damage::new()
  let (_, shown_n) = dm.occlude(c.inst, c.ninst, 300.0, 200.0)
  assert_eq(shown_n, c.ninst, msg="opaque rect with clip_out hole must not occlude background instances")
}

///|
test "clip_out: complementary outer clip_out + inner rounded clip triggers zero words_over overlap" {
  let t = Tester::tree(
    fn(root) {
      // Inner text clipped to capsule [80..180, 10..70] r=30
      root.box(fn(inner) {
        inner
        .over(Is(true))
        .width(Is(Some(260.0)))
        .height(Is(Some(80.0)))
        .clips(Is(true))
        .ground_drawn(Is({ dx: 80.0, dy: 10.0, dw: -160.0, dh: -20.0, corners: Some((30.0, 30.0, 30.0, 30.0)) }))
        |> ignore
        inner.box(fn(w) { w.offset(Is((90.0, 30.0))).words(Is("对话 Profile")).ink(Is(0x007AFFFFL)) |> ignore }) |> ignore
      })
      |> ignore
      // Outer text excluding the exact same capsule [80..180, 10..70] r=30
      root.box(fn(outer) {
        outer
        .over(Is(true))
        .width(Is(Some(260.0)))
        .height(Is(Some(80.0)))
        .clips(Is(true))
        .clip_out(Is(Some((80.0, 10.0, 100.0, 60.0, 30.0))))
        |> ignore
        outer.box(fn(w) { w.offset(Is((90.0, 30.0))).words(Is("对话 Profile")).ink(Is(0x111111FFL)) |> ignore }) |> ignore
      })
      |> ignore
    },
    w=260.0,
    h=80.0,
  )
  t.frame()
  assert_eq(g().words_over_details().length(), 0, msg="complementary clip_out and inner rounded clip must not report words_over overlap")
}

///|
test "clip_out: nested clipped descendant disjoint from cutout preserves parent rounded corners" {
  let t = Tester::tree(
    fn(root) {
      root.box(fn(p) {
        p
        .width(Is(Some(200.0)))
        .height(Is(Some(60.0)))
        .radius(Is(30.0))
        .clips(Is(true))
        .clip_out(Is(Some((120.0, 0.0, 70.0, 60.0, 30.0))))
        |> ignore
        // Child clipped to [0..80, 4..56] (inset vertically so it relies on outer clip for parent's r=30 left corners,
        // and completely disjoint from cutout [120..190]).
        p.box(fn(child) {
          child
          .over(Is(true))
          .offset(Is((0.0, 4.0)))
          .width(Is(Some(80.0)))
          .height(Is(Some(52.0)))
          .clips(Is(true))
          |> ignore
          child.box(fn(fill) { fill.width(Is(Some(80.0))).height(Is(Some(52.0))).ground(Is(0xFF0000FFL)) |> ignore }) |> ignore
        })
        |> ignore
      })
      |> ignore
    },
    w=220.0,
    h=80.0,
  )
  t.frame()
  let c = g()
  let mut found = -1
  for i in 0..<c.ninst {
    let b = i * inst_size
    if c.inst[b + 5] == 0.0 && c.inst[b + 2] == 80.0 && c.inst[b + 3] == 52.0 {
      found = i
      break
    }
  }
  assert_true(found >= 0)
  let b = found * inst_size
  assert_true(inst_has_outer_in(c.inst, b), msg="disjoint child must inherit parent rounded outer clip")
  assert_false(in_inst_clip(c.inst, b, 6.0, 8.0), msg="top-left corner outside parent r=30 capsule must remain clipped")
  assert_true(in_inst_clip(c.inst, b, 40.0, 30.0), msg="child interior must stay visible")
}

///|
test "clip_out: scaled child under ancestor clip_out keeps exact unscaled screen-space cutout" {
  let t = Tester::tree(
    fn(root) {
      root.box(fn(p) {
        p
        .width(Is(Some(300.0)))
        .height(Is(Some(80.0)))
        .radius(Is(40.0))
        .clips(Is(true))
        .clip_out(Is(Some((100.0, 4.0, 100.0, 72.0, 36.0))))
        |> ignore
        // Scaled child overlapping the cutout (like a 1.04x / 1.16x pressed tab slot under bar_places_node):
        // transform_insts_raw must NOT scale or shift the ancestor's screen-space clip_out!
        p.box(fn(scaled_in) {
          scaled_in
          .over(Is(true))
          .offset(Is((110.0, 20.0)))
          .width(Is(Some(80.0)))
          .height(Is(Some(40.0)))
          .scale(Is(1.16))
          .ground(Is(0x00AA44FFL))
          |> ignore
        })
        |> ignore
        // Scaled child whose unscaled box [20..96] is outside [100..200], but scaling 1.2x about its center expands
        // its right edge into [100..200] -> must pick up the exact ancestor cutout after transform!
        p.box(fn(scaled_into) {
          scaled_into
          .over(Is(true))
          .offset(Is((20.0, 20.0)))
          .width(Is(Some(76.0)))
          .height(Is(Some(40.0)))
          .scale(Is(1.2))
          .ground(Is(0xAA4400FFL))
          |> ignore
        })
        |> ignore
      })
      |> ignore
    },
    w=320.0,
    h=100.0,
  )
  t.frame()
  let c = g()
  let mut in_b = -1
  let mut into_b = -1
  for i in 0..<c.ninst {
    let b = i * inst_size
    if c.inst[b + 5] == 0.0 && c.inst[b + 9] > 0.6 && c.inst[b + 8] < 0.1 {
      in_b = b
    } else if c.inst[b + 5] == 0.0 && c.inst[b + 8] > 0.6 && c.inst[b + 9] > 0.2 {
      into_b = b
    }
  }
  assert_true(in_b >= 0, msg="expected green scaled-inside instance")
  assert_eq(c.inst[in_b + 40], 100.0)
  assert_eq(c.inst[in_b + 41], 4.0)
  assert_eq(c.inst[in_b + 42], 200.0)
  assert_eq(c.inst[in_b + 43], 76.0)
  assert_eq(c.inst[in_b + 44], -36.0)
  assert_eq(c.inst[in_b + 47], -36.0)
  assert_true(into_b >= 0, msg="expected orange scaled-into instance")
  assert_eq(c.inst[into_b + 40], 100.0)
  assert_eq(c.inst[into_b + 41], 4.0)
  assert_eq(c.inst[into_b + 42], 200.0)
  assert_eq(c.inst[into_b + 43], 76.0)
  assert_eq(c.inst[into_b + 44], -36.0)
}

///|
test "clip_out single outer slot replaces ancestor rounded outer clip on overlap while keeping inner clip" {
  // Pin the documented single-slot contract:
  // - outer_rounded (clips=true, radius=24) sets an ancestor rounded clip;
  // - mid_clip (clips=true, radius=10) pushes an inner rounded clip, moving outer_rounded into outer slot (40..51);
  // - cutout_host sets clip_out=[100..180, 10..70] r=30.
  // A primitive overlapping the hole replaces outer slot (40..51) with the negative-radius hole while preserving its
  // inner rounded clip (16..19 / 24..27). A disjoint sibling retains outer_rounded's positive-radius outer clip.
  let t = Tester::tree(
    fn(root) {
      root.box(fn(outer_rounded) {
        outer_rounded
        .width(Is(Some(300.0)))
        .height(Is(Some(80.0)))
        .radius(Is(24.0))
        .clips(Is(true))
        |> ignore
        outer_rounded.box(fn(mid_clip) {
          mid_clip
          .over(Is(true))
          .offset(Is((8.0, 0.0)))
          .width(Is(Some(284.0)))
          .height(Is(Some(80.0)))
          .radius(Is(10.0))
          .clips(Is(true))
          .clip_out(Is(Some((100.0, 10.0, 80.0, 60.0, 30.0))))
          |> ignore
          // Disjoint sibling on the left (screen x=10..60): retains outer_rounded's positive radius 24 in outer slot.
          mid_clip.box(fn(left_box) {
            left_box
            .over(Is(true))
            .offset(Is((2.0, 16.0)))
            .width(Is(Some(50.0)))
            .height(Is(Some(48.0)))
            .ground(Is(0x0044AAFFL))
            |> ignore
          })
          |> ignore
          // Overlapping sibling (screen x=90..150 vs hole [108..188]): outer slot becomes -30, inner stays mid_clip r=10.
          mid_clip.box(fn(hit_box) {
            hit_box
            .over(Is(true))
            .offset(Is((82.0, 16.0)))
            .width(Is(Some(60.0)))
            .height(Is(Some(48.0)))
            .ground(Is(0xAA0044FFL))
            |> ignore
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
    },
    w=320.0,
    h=100.0,
  )
  t.frame()
  let c = g()
  let mut left_b = -1
  let mut hit_b = -1
  for i in 0..<c.ninst {
    let b = i * inst_size
    if c.inst[b + 5] == 0.0 && c.inst[b + 10] > 0.6 && c.inst[b + 8] < 0.1 {
      left_b = b
    } else if c.inst[b + 5] == 0.0 && c.inst[b + 8] > 0.6 && c.inst[b + 9] < 0.1 {
      hit_b = b
    }
  }
  assert_true(left_b >= 0, msg="expected blue disjoint sibling")
  assert_eq(c.inst[left_b + 16], 8.0)
  assert_eq(c.inst[left_b + 18], 292.0)
  assert_eq(c.inst[left_b + 24], 10.0)
  assert_eq(c.inst[left_b + 44], 24.0)
  assert_eq(c.inst[left_b + 47], 24.0)
  assert_true(hit_b >= 0, msg="expected magenta overlapping sibling")
  // Inner rounded clip from mid_clip is preserved intact.
  assert_eq(c.inst[hit_b + 16], 8.0)
  assert_eq(c.inst[hit_b + 18], 292.0)
  assert_eq(c.inst[hit_b + 24], 10.0)
  assert_eq(c.inst[hit_b + 27], 10.0)
  // Outer slot carries the exclusion cutout (mutually exclusive with ancestor outer_rounded).
  assert_eq(c.inst[hit_b + 40], 108.0)
  assert_eq(c.inst[hit_b + 41], 10.0)
  assert_eq(c.inst[hit_b + 42], 188.0)
  assert_eq(c.inst[hit_b + 43], 70.0)
  assert_eq(c.inst[hit_b + 44], -30.0)
  assert_eq(c.inst[hit_b + 47], -30.0)
}
