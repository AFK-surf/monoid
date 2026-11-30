///|
fn glass_scene(c : @ui.Ctx) -> Unit {
  let frost = @ui.Glass::frosted(blur=24.0, tint=0xF5F3EFB3L, solid=0xF5F3EFFFL)
  c.box(w=Fill(1.0), h=Fill(1.0), bg=0x1559C4FFL, fn() {
    c.layer(fn() {
      // two bars one after the other: one capture
      c.box(w=Fill(1.0), h=Px(50.0), glass=frost, fn() {  }) |> ignore
      c.box(w=Fill(1.0), h=Px(30.0), glass=frost, fn() {  }) |> ignore
      c.spacer()
      // a floating capsule with words in it, its shadow outside it
      c.box(
        w=Px(200.0),
        h=Px(44.0),
        radius=22.0,
        glass=@ui.Glass::frosted(blur=20.0, tint=0xFFFFFFB8L, solid=0xFFFFFFFFL),
        shadow=2.0,
        fn() { c.text("在这里输入", wrap=false) |> ignore },
      )
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
test "glass one after another shares a capture; glass after something drawn takes its own" {
  let t = @ui.Tester::new(glass_scene)
  let gs = t.drawn_glass()
  assert_eq(gs.length(), 3)
  let (_, y0, _, h0, k0, run0) = gs[0]
  let (_, y1, _, _, _, run1) = gs[1]
  let (_, _, w2, h2, _, run2) = gs[2]
  assert_eq((y0, h0, k0), (0.0, 50.0, 5))
  assert_eq(y1, 50.0)
  assert_eq(run0, run1)
  // the capsule's glass: a capture of its own
  assert_eq((w2, h2), (200.0, 44.0))
  assert_true(run2 != run0)
  // its ground is glass, not a rectangle of its tint
  assert_true(
    t.drawn_rects().iter().all(fn(r) { r.4 != 0xF5F3EFB3L && r.4 != 0xFFFFFFB8L }),
  )
}

///|
test "contained glass frosts its own box alone: a capture of its own even right after glass of the same blur" {
  let contained = @ui.Glass::frosted(blur=14.0, tint=0L, solid=0L, contained=true)
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x1559C4FFL, fn() {
      c.layer(fn() {
        c.box(w=Fill(1.0), h=Px(50.0), glass=contained, fn() {  }) |> ignore
        c.box(w=Fill(1.0), h=Px(30.0), glass=contained, fn() {  }) |> ignore
        c.box(w=Fill(1.0), h=Px(30.0), glass=@ui.Glass::frosted(blur=14.0, tint=0L, solid=0L), fn() {  }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  let gs = t.drawn_glass()
  assert_eq(gs.length(), 3)
  assert_eq(t.drawn_glass_contained(), [true, true, false])
  assert_true(gs[0].5 != gs[1].5)
  assert_true(gs[1].5 != gs[2].5)
}

///|
test "where less transparency is asked for, glass is its solid ground" {
  let t = @ui.Tester::new(glass_scene)
  t.set_reduce_transparency(true)
  t.frame()
  assert_eq(t.drawn_glass().length(), 0)
  let rects = t.drawn_rects()
  assert_true(rects.iter().any(fn(r) { r.1 == 0.0 && r.3 == 50.0 && r.4 == 0xF5F3EFFFL }))
  assert_true(rects.iter().any(fn(r) { r.2 == 200.0 && r.4 == 0xFFFFFFFFL }))
  t.set_reduce_transparency(false)
  t.frame()
  assert_eq(t.drawn_glass().length(), 3)
}

///|
test "frosted glass sharing a capture takes the last frosted one, past liquid glass drawn between" {
  let frost = @ui.Glass::frosted(blur=20.0, tint=0xFFFFFFB8L, solid=0xFDFCFBFFL)
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x1559C4FFL, fn() {
      c.box(w=Px(300.0), h=Px(60.0), glass=frost, fn() {  }) |> ignore
      c.box(w=Px(56.0), h=Px(56.0), radius=28.0, glass=@ui.Glass::liquid(), fn() {  }) |> ignore
      c.box(w=Px(56.0), h=Px(56.0), radius=28.0, glass=frost.sharing(), fn() {  }) |> ignore
    })
    |> ignore
  })
  let runs = t.drawn_glass().map(fn(g) { g.5 })
  assert_eq(runs.length(), 3)
  assert_true(runs[1] != runs[0])
  assert_eq(runs[2], runs[0])
}

///|
test "liquid glass of a group merges with none drawn right before or after it" {
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0xE5704AFFL, fn() {
      c.box(w=Px(56.0), h=Px(56.0), radius=28.0, glass=@ui.Glass::liquid(), fn() {  }) |> ignore
      c.box(dir=Row, gap=8.0, glass_group=true, fn() {
        for _ in 0..<2 {
          c.box(w=Px(56.0), h=Px(56.0), radius=28.0, glass=@ui.Glass::liquid(), fn() {  }) |> ignore
        }
      })
      |> ignore
      c.box(w=Px(56.0), h=Px(56.0), radius=28.0, glass=@ui.Glass::liquid(), fn() {  }) |> ignore
    })
    |> ignore
  })
  let runs = t.drawn_glass().map(fn(g) { g.5 })
  assert_eq(runs.length(), 4)
  assert_eq(runs[1], runs[2])
  assert_true(runs[0] != runs[1])
  assert_true(runs[3] != runs[2])
}

///|
test "liquid glass of a group is drawn first, as one capture, its words inked by what is under it" {
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0xE5704AFFL, fn() {
      c.box(dir=Row, gap=8.0, glass_group=true, fn() {
        for i in 0..<3 {
          c.box(w=Px(56.0), h=Px(56.0), radius=28.0, glass=@ui.Glass::liquid(), fn() {
            c.text("\{i}", wrap=false) |> ignore
          })
          |> ignore
        }
      })
      |> ignore
      c.box(
        w=Px(120.0),
        h=Px(40.0),
        glass=@ui.Glass::liquid(adaptive=false),
        fn() { c.text("plain", wrap=false) |> ignore },
      )
      |> ignore
    })
    |> ignore
  })
  let gs = t.drawn_glass()
  assert_eq(gs.length(), 4)
  let runs = gs.map(fn(g) { g.5 })
  assert_eq(runs[0], runs[1])
  assert_eq(runs[1], runs[2])
  assert_true(runs[3] != runs[0])
  assert_eq(gs.map(fn(g) { g.4 }), [6, 6, 6, 6])
  assert_eq(gs.map(fn(g) { g.0 }), [0.0, 64.0, 128.0, 0.0])
  // "0", "1", "2" inked by the glass; "plain" as it was asked
  assert_eq(t.adaptive_glyphs(), 3)
}

///|
/// A bar with a notch cut into its top, a line drawn over it, then a ball and a disc of glass over it that
/// frost what the bar frosts.
fn notched_scene(c : @ui.Ctx) -> Unit {
  let frost = @ui.Glass::frosted(blur=20.0, tint=0xFFFFFFB8L, solid=0xFDFCFBFFL)
  c.box(w=Fill(1.0), h=Fill(1.0), bg=0x1559C4FFL, fn() {
    c.layer(fn() {
      c.spacer()
      c.box(w=Px(346.0), h=Px(56.0), radius=28.0, glass=frost, notch_y=-4.0, notch_r=34.0, notch_fillet=8.0, fn() {
        c.box(w=Fill(1.0), h=Px(1.0), bg=0xFFFFFFB3L, fn() {  }) |> ignore
        c.box(w=Px(68.0), h=Px(68.0), radius=34.0, glass=frost.sharing(), shadow=4.0, fn() {  }) |> ignore
      })
      |> ignore
    })
    |> ignore
    c.layer(fn() {
      c.box(w=Px(56.0), h=Px(56.0), radius=28.0, glass=frost.sharing(), fn() {  }) |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
test "a notch is cut into a box's glass, and into its ground where glass is solid" {
  let t = @ui.Tester::new(notched_scene)
  let ns = t.drawn_notches()
  assert_eq(ns.length(), 1)
  let (kind, _, cy, r, f) = ns[0]
  assert_eq((kind, cy, r, f), (5, -4.0, 34.0, 8.0))
  t.set_reduce_transparency(true)
  t.frame()
  let ns = t.drawn_notches()
  assert_eq(ns.length(), 1)
  let (kind, _, cy, r, f) = ns[0]
  assert_eq((kind, cy, r, f), (0, -4.0, 34.0, 8.0))
  t.set_reduce_transparency(false)
  t.frame()
}

///|
test "glass made to share a capture frosts what the glass before it frosts, over it and after what is drawn between" {
  let t = @ui.Tester::new(notched_scene)
  let gs = t.drawn_glass()
  assert_eq(gs.length(), 3)
  let (_, _, _, _, _, bar) = gs[0]
  let (_, _, _, _, _, ball) = gs[1]
  let (_, _, _, _, _, disc) = gs[2]
  assert_eq(ball, bar)
  assert_eq(disc, bar)
  // the shared glass has no notch of its own
  assert_eq(t.drawn_notches().length(), 1)
}

///|
test "liquid glass says where the pointer lights it (14): none 0; a spot each of x and y at half a point from 256 before its top left" {
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0xE5704AFFL, gap=8.0, fn() {
      c.box(w=Px(120.0), h=Px(44.0), radius=22.0, glass=@ui.Glass::liquid(spot=Some((12.5, 8.0)), adaptive=false), fn() {  })
      |> ignore
      c.box(w=Px(60.0), h=Px(10.0), bg=0x000000FFL, fn() {  }) |> ignore
      c.box(w=Px(120.0), h=Px(44.0), radius=22.0, glass=@ui.Glass::liquid(adaptive=false), fn() {  }) |> ignore
      c.box(w=Px(60.0), h=Px(10.0), bg=0x000000FFL, fn() {  }) |> ignore
      // (far past its edge either way: held at the packing's ends)
      c.box(w=Px(120.0), h=Px(44.0), radius=22.0, glass=@ui.Glass::liquid(spot=Some((-900.0, 5000.0)), adaptive=false), fn() {  })
      |> ignore
      // (frosted glass's 14 is its rim's back, as ever)
      c.box(w=Px(120.0), h=Px(44.0), glass=@ui.Glass::frosted(blur=8.0, tint=0L, solid=0L, rim_back=0.25), fn() {  })
      |> ignore
    })
    |> ignore
  })
  let glass = t.drawn_instances().filter(fn(a) { a[5] == 6.0 || a[5] == 5.0 })
  assert_eq(glass.map(fn(a) { (a[5], a[14]) }), [
    (6.0, 537.0 * 4096.0 + 528.0 + 1.0),
    (6.0, 0.0),
    (6.0, 0.0 * 4096.0 + 4095.0 + 1.0),
    (5.0, 0.25),
  ])
  // (taken apart as the renderers take it, by a power of two: the point it said, from the glass's own top left)
  let q = glass[0][14] - 1.0
  let qx = (q * 0.000244140625).floor()
  let qy = q - qx * 4096.0
  assert_eq((qx * 0.5 - 256.0, qy * 0.5 - 256.0), (12.5, 8.0))
}

///|
test "unmerged liquid glass (merge=0) shares a capture across shadow when sharing() with matching blur, auto-merges when non-overlapping, and keeps per-corner radii" {
  let g21 = @ui.Glass::liquid(blur=2.1, merge=0.0, adaptive=false)
  let g21_spot = @ui.Glass::liquid(blur=2.1, merge=0.0, spot=Some((28.0, 28.0)), adaptive=false)
  let g40 = @ui.Glass::liquid(blur=4.0, merge=0.0, adaptive=false)
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0xE5704AFFL, gap=8.0, fn() {
      // first unmerged liquid with shadow (kind 2) drawn right after it
      c.box(w=Px(120.0), h=Px(44.0), radius=22.0, glass=g21, shadow=4.0, fn() {  }) |> ignore
      // second marked sharing() with same blur and its own spot: shares first's capture across the shadow
      c.box(w=Px(44.0), h=Px(44.0), radius=22.0, glass=g21_spot.sharing(), shadow=4.0, fn() {  }) |> ignore
      // third marked sharing() with different blur: must not share
      c.box(w=Px(44.0), h=Px(44.0), radius=22.0, glass=g40.sharing(), fn() {  }) |> ignore
      // fourth adjacent non-overlapping (gap=8 > 4) with same blur as third: shares third's capture
      c.box(w=Px(44.0), h=Px(44.0), radius=22.0, glass=g40, fn() {  }) |> ignore
    })
    |> ignore
  })
  let gs = t.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs.length(), 4)
  assert_true(gs[0][20] < 0.0)
  assert_eq(gs[1][20], gs[0][20])
  assert_true(gs[1][14] > 0.5)
  assert_true(gs[2][20] < 0.0 && gs[2][20] != gs[0][20])
  assert_eq(gs[3][20], gs[2][20])

  // overlapping (or within 2pt quad growth: gap < 4) unmerged liquid instances take separate captures
  let t2 = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0xE5704AFFL, gap=2.0, fn() {
      c.box(w=Px(80.0), h=Px(44.0), radius=22.0, glass=g21, fn() {  }) |> ignore
      c.box(w=Px(80.0), h=Px(44.0), radius=22.0, glass=g21, fn() {  }) |> ignore
    })
    |> ignore
  })
  let gs2 = t2.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs2.length(), 2)
  assert_true(gs2[0][20] != gs2[1][20])

  // unmerged liquid glass keeps per-corner radii in a[36..39]
  let t3 = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0xE5704AFFL, fn() {
      c.box(style=@ui.style(radius=Corners(20.0, 4.0, 12.0, 0.0)), w=Px(120.0), h=Px(60.0), glass=g21, fn() {  })
      |> ignore
    })
    |> ignore
  })
  let gs3 = t3.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs3.map(fn(a) { (a[4], a[36], a[37], a[38], a[39]) }), [(20.0, 20.0, 4.0, 12.0, 0.0)])
}

///|
test "merged liquid glass keeps independent 4-corner radii and Glass::clear defaults" {
  let cl = @ui.Glass::clear()
  assert_eq((cl.liquid, cl.blur, cl.tint, cl.solid, cl.saturation), (true, 0.0, 0xFFFFFF1AL, 0xECECF0FFL, 1.0))
  assert_eq((cl.rim, cl.bezel, cl.refraction, cl.chroma, cl.merge, cl.adaptive), (0.6, 14.0, 16.0, 0.0, 16.0, true))
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x111827FFL, fn() {
      c.box(dir=Row, gap=6.0, glass_group=true, fn() {
        c.box(
          style=@ui.style(radius=Corners(24.0, 24.0, 0.0, 0.0)),
          w=Px(140.0),
          h=Px(64.0),
          glass=@ui.Glass::liquid(merge=16.0),
          fn() {  },
        )
        |> ignore
        c.box(w=Px(48.0), h=Px(48.0), radius=24.0, glass=cl, fn() {  }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  let gs = t.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs.length(), 2)
  assert_eq((gs[0][4], gs[0][36], gs[0][37], gs[0][38], gs[0][39]), (24.0, 24.0, 24.0, 0.0, 0.0))
  assert_eq((gs[1][4], gs[1][36], gs[1][37], gs[1][38], gs[1][39]), (24.0, 24.0, 24.0, 24.0, 24.0))
  assert_eq((gs[1][7], gs[1][12], gs[1][13], gs[1][21], gs[1][22], gs[1][23]), (0.0, 0.6, 14.0, 16.0, 0.0, 16.0))
}

///|
test "liquid glass clear-lens zoom encodes negative slot 7, shares capture with blur=0 liquid, and light_angle signal resets cleanly" {
  let cl0 = @ui.Glass::clear(merge=0.0)
  let clz = @ui.Glass::clear(merge=0.0, zoom=1.25)
  let cl_clamp = @ui.Glass::liquid(blur=0.0, merge=0.0, zoom=5.0)
  let blurred_zoom = @ui.Glass::liquid(blur=2.0, merge=0.0, zoom=1.5)
  assert_eq((cl0.zoom, clz.zoom), (1.0, 1.25))
  let t = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x111827FFL, gap=8.0, fn() {
      c.box(w=Px(80.0), h=Px(44.0), radius=22.0, glass=cl0, fn() {  }) |> ignore
      // zoomed clear lens right after blur=0 clear glass shares the same capture (both effective blur 0.0)
      c.box(w=Px(80.0), h=Px(44.0), radius=22.0, glass=clz, fn() {  }) |> ignore
      // zoom > 3.0 clamps to 3.0 -> slot 7 = -2.0; sharing() also joins the blur=0 liquid capture
      c.box(w=Px(80.0), h=Px(44.0), radius=22.0, glass=cl_clamp.sharing(), fn() {  }) |> ignore
      // blur > 0 ignores zoom and writes positive blur
      c.box(w=Px(80.0), h=Px(44.0), radius=22.0, glass=blurred_zoom, fn() {  }) |> ignore
    })
    |> ignore
  })
  let gs = t.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs.length(), 4)
  assert_eq((gs[0][7], gs[1][7], gs[2][7], gs[3][7]), (0.0, -0.25, -2.0, 2.0))
  assert_eq(gs[1][20], gs[0][20])
  assert_eq(gs[2][20], gs[0][20])
  assert_true(gs[3][20] != gs[0][20])
  // negative slot 7 on liquid (kind 6) must never be reported as frosted `contained`
  assert_eq(t.drawn_glass_contained(), [false, false, false, false])

  // global ambient light angle signal updates and resets cleanly
  assert_eq(@ui.glass_light_angle(), 0.0)
  @ui.set_glass_light_angle(0.75)
  assert_eq(@ui.glass_light_angle(), 0.75)
  @ui.set_glass_light_angle(0.0)
  assert_eq(@ui.glass_light_angle(), 0.0)
}

///|
test "sharing() unmerged liquid glass shares across shadows and inner glyphs in same band, but splits on occluder or vertical gap > 64pt" {
  let g = @ui.Glass::liquid(blur=2.5, merge=0.0).sharing()
  // 1. Same horizontal band with shadows and inner text: shares one capture id
  let t1 = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x111827FFL, fn() {
      c.box(dir=Row, gap=12.0, fn() {
        c.box(w=Px(80.0), h=Px(40.0), radius=20.0, glass=g, shadow=4.0, fn() {
          c.text("A", wrap=false) |> ignore
        })
        |> ignore
        c.box(w=Px(80.0), h=Px(40.0), radius=20.0, glass=g, shadow=4.0, fn() {
          c.text("B", wrap=false) |> ignore
        })
        |> ignore
        c.box(w=Px(80.0), h=Px(40.0), radius=20.0, glass=g, shadow=4.0, fn() {
          c.text("C", wrap=false) |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  let gs1 = t1.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs1.length(), 3)
  assert_true(gs1[0][20] < 0.0)
  assert_eq(gs1[1][20], gs1[0][20])
  assert_eq(gs1[2][20], gs1[0][20])

  // 2. Occluder / scrim drawn between two same-blur liquid glasses covering the second: must start a new capture
  let t2 = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x111827FFL, fn() {
      c.layer(fn() {
        c.box(w=Px(80.0), h=Px(40.0), radius=20.0, glass=g, fn() {  }) |> ignore
      })
      |> ignore
      // full-screen page/scrim covering the second glass
      c.layer(fn() {
        c.box(w=Fill(1.0), h=Fill(1.0), bg=0x00000080L, fn() {
          c.box(dir=Row, fn() {
            c.box(w=Px(100.0), h=Px(1.0), fn() {  }) |> ignore
            c.box(w=Px(80.0), h=Px(40.0), radius=20.0, glass=g, fn() {  }) |> ignore
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  let gs2 = t2.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs2.length(), 2)
  assert_true(gs2[0][20] < 0.0 && gs2[1][20] < 0.0)
  assert_true(gs2[1][20] != gs2[0][20])

  // 3. Two same-blur liquid glasses separated vertically by > 64pt (top bar vs bottom bar): must start a new capture
  let t3 = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x111827FFL, fn() {
      c.box(w=Px(80.0), h=Px(40.0), radius=20.0, glass=g, fn() {  }) |> ignore
      c.box(w=Px(1.0), h=Px(100.0), fn() {  }) |> ignore
      c.box(w=Px(80.0), h=Px(40.0), radius=20.0, glass=g, fn() {  }) |> ignore
    })
    |> ignore
  })
  let gs3 = t3.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs3.length(), 2)
  assert_true(gs3[0][20] < 0.0 && gs3[1][20] < 0.0)
  assert_true(gs3[1][20] != gs3[0][20])

  // 4. Intervening frosted glass (or merged liquid glass) clears liquid_run so the following sharing() liquid starts a new capture
  let frost = @ui.Glass::frosted(blur=12.0, tint=0xFFFFFF80L, solid=0xFFFFFFFFL)
  let t4 = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x111827FFL, fn() {
      c.box(dir=Row, gap=12.0, fn() {
        c.box(w=Px(60.0), h=Px(40.0), radius=20.0, glass=g, fn() {  }) |> ignore
        c.box(w=Px(60.0), h=Px(40.0), radius=20.0, glass=frost, fn() {  }) |> ignore
        c.box(w=Px(60.0), h=Px(40.0), radius=20.0, glass=g, fn() {  }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  let gs4 = t4.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs4.length(), 2)
  assert_true(gs4[0][20] < 0.0 && gs4[1][20] < 0.0)
  assert_true(gs4[1][20] != gs4[0][20])
}

///|
test "Wave 7 adaptive liquid glass encodes negative slot 14, propagates ink to vector shapes/lines, and pauses on opaque children" {
  let sq : Array[@ui.Shape] = [@ui.shape_of([([0.0, 0.0, 12.0, 0.0, 12.0, 12.0, 0.0, 12.0], true)], fill=0x111111FFL)]
  // 1. Ctx path: adaptive slot 14 encoding + kind 11 shape ink propagation + opaque child opt-out
  let t1 = @ui.Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), bg=0x000000FFL, gap=8.0, fn() {
      c.box(w=Px(120.0), h=Px(44.0), radius=22.0, glass=@ui.Glass::liquid(adaptive=true), fn() {
        c.text("A", wrap=false) |> ignore
        c.shapes(sq, w=Px(12.0), h=Px(12.0)) |> ignore
        // opaque child (solid send button) pauses adaptive ink inheritance
        c.box(w=Px(32.0), h=Px(32.0), radius=16.0, bg=0x111111FFL, fn() {
          c.text("B", wrap=false) |> ignore
          c.shapes(sq, w=Px(12.0), h=Px(12.0)) |> ignore
        })
        |> ignore
      })
      |> ignore
      c.box(
        w=Px(120.0),
        h=Px(44.0),
        radius=22.0,
        glass=@ui.Glass::liquid(spot=Some((12.5, 8.0)), adaptive=true),
        fn() {  },
      )
      |> ignore
    })
    |> ignore
  })
  let gs1 = t1.drawn_instances().filter(fn(a) { a[5] == 6.0 })
  assert_eq(gs1.length(), 2)
  assert_eq(gs1[0][14], -1.0)
  assert_eq(gs1[1][14], -(537.0 * 4096.0 + 528.0 + 2.0))
  assert_eq(t1.adaptive_glyphs(), 1)
  let shapes1 = t1.drawn_instances().filter(fn(a) { a[5] == 11.0 })
  assert_true(shapes1.length() >= 2)
  assert_true(shapes1.iter().any(fn(a) { a[23] > 0.0 }))
  assert_true(shapes1.iter().any(fn(a) { a[23] == 0.0 }))

  // 2. Retained View tree path: adaptive ink propagates to text & vector shapes, and pauses on opaque children
  let t2 = @ui.Tester::tree(fn(root) {
    root.box(fn(gl) {
      gl
      .width(Is(Some(120.0)))
      .height(Is(Some(44.0)))
      .radius(Is(22.0))
      .glass(Is(Some(@ui.Glass::liquid(adaptive=true))))
      |> ignore
      gl.box(fn(lbl) { lbl.words(Is("Hi")) |> ignore }) |> ignore
      gl.box(fn(ico) { ico.width(Is(Some(12.0))).height(Is(Some(12.0))).shapes(Is(sq)) |> ignore }) |> ignore
      gl.box(fn(btn) {
        btn.width(Is(Some(32.0))).height(Is(Some(32.0))).ground(Is(0x111111FFL)) |> ignore
        btn.box(fn(blbl) { blbl.words(Is("Go")) |> ignore }) |> ignore
        btn.box(fn(bico) { bico.width(Is(Some(12.0))).height(Is(Some(12.0))).shapes(Is(sq)) |> ignore }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t2.draw()
  // "Hi" -> 2 adaptive kind-7 glyphs; "Go" inside opaque 0x111111FF button stays kind-1
  assert_eq(t2.adaptive_glyphs(), 2)
  let shapes2 = t2.drawn_instances().filter(fn(a) { a[5] == 11.0 })
  assert_true(shapes2.length() >= 2)
  assert_true(shapes2.iter().any(fn(a) { a[23] > 0.0 }))
  assert_true(shapes2.iter().any(fn(a) { a[23] == 0.0 }))
}

///|
test "adaptive glass slots 6-7 encode center-relative short-word/line/icon offsets; plain stays zero" {
  // Retained View tree path:
  // - short ASCII words (2..=12 chars, e.g. "Gemini", "Neon") share word_cx in slot 6 (center-relative);
  // - long ASCII words (> 12 chars, e.g. "Supercalifragili") and CJK ("发消息") keep slot 6 == 0.0;
  // - all adaptive glyphs on the same line share exact line_cy in slot 7 (center-relative);
  // - non-adaptive glyphs and shapes keep slots 6-7 at exact 0.0.
  let t = @ui.Tester::tree(fn(root) {
    root.box(fn(col) {
      col.box(fn(gl) {
        gl
        .width(Is(Some(480.0)))
        .height(Is(Some(44.0)))
        .radius(Is(22.0))
        .glass(Is(Some(@ui.Glass::liquid(adaptive=true))))
        |> ignore
        gl.box(fn(lbl) { lbl.words(Is("Gemini-4-Neon Supercalifragili 发消息")) |> ignore }) |> ignore
      })
      |> ignore
      col.box(fn(plain) {
        plain
        .width(Is(Some(320.0)))
        .height(Is(Some(44.0)))
        .radius(Is(22.0))
        .glass(Is(Some(@ui.Glass::liquid(adaptive=false))))
        |> ignore
        plain.box(fn(lbl) { lbl.words(Is("Host")) |> ignore }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let ad = t.drawn_instances().filter(fn(a) { a[5] == 7.0 })
  let pl = t.drawn_instances().filter(fn(a) { a[5] == 1.0 })
  // "Gemini"(0..5) "-"(6) "4"(7) "-"(8) "Neon"(9..12) "Supercalifragili"(13..28) "发消息"(29..31) = 32 glyphs
  assert_eq(ad.length(), 32)
  // All adaptive glyphs on the same line share exact line_cy = g[1] + g[3]*0.5 + g[7]
  let line_cy = ad[0][1] + ad[0][3] * 0.5 + ad[0][7]
  for g in ad {
    assert_true((g[1] + g[3] * 0.5 + g[7] - line_cy).abs() < 1.0e-6)
  }
  // "Gemini" (0..5): 6-char ASCII word shares exact word_cx = g[0] + g[2]*0.5 + g[6]
  let gem_cx = ad[0][0] + ad[0][2] * 0.5 + ad[0][6]
  for i in 1..<6 {
    assert_true((ad[i][0] + ad[i][2] * 0.5 + ad[i][6] - gem_cx).abs() < 1.0e-6)
  }
  // "Neon" (9..12): 4-char ASCII word shares its own word_cx, distinct from "Gemini"
  let neon_cx = ad[9][0] + ad[9][2] * 0.5 + ad[9][6]
  assert_true((neon_cx - gem_cx).abs() > 1.0)
  for i in 10..<13 {
    assert_true((ad[i][0] + ad[i][2] * 0.5 + ad[i][6] - neon_cx).abs() < 1.0e-6)
  }
  // "Supercalifragili" (13..28, 16 chars > 12): keeps slot 6 == 0.0 (own horizontal center)
  for i in 13..<29 {
    assert_eq(ad[i][6], 0.0)
  }
  // "发消息" (29..31, CJK): keeps slot 6 == 0.0 (no fake CJK word segmentation)
  for i in 29..<32 {
    assert_eq(ad[i][6], 0.0)
  }
  // Plain non-adaptive glyphs keep slots 6-7 at exact 0.0
  assert_eq(pl.length(), 4)
  for g in pl {
    assert_eq(g[6], 0.0)
    assert_eq(g[7], 0.0)
  }

  // Multi-band kind-11 vector shapes inside adaptive glass share exact joint icon center in slots 6-7
  // (center-relative); outside adaptive glass, slots 6-7 stay exact 0.0.
  let plus_icon : Array[@ui.Shape] = [
    @ui.shape_of([([8.0, 1.0, 8.0, 15.0], false)], stroke=0x111111FFL, width=1.6),
    @ui.shape_of([([1.0, 8.0, 15.0, 8.0], false)], stroke=0x111111FFL, width=1.6),
  ]
  let ts = @ui.Tester::tree(fn(root) {
    root.box(fn(col) {
      col.box(fn(gl) {
        gl
        .width(Is(Some(320.0)))
        .height(Is(Some(44.0)))
        .radius(Is(22.0))
        .glass(Is(Some(@ui.Glass::liquid(adaptive=true))))
        |> ignore
        gl.box(fn(ico) { ico.width(Is(Some(16.0))).height(Is(Some(16.0))).shapes(Is(plus_icon)) |> ignore }) |> ignore
      })
      |> ignore
      col.box(fn(plain) {
        plain
        .width(Is(Some(320.0)))
        .height(Is(Some(44.0)))
        .radius(Is(22.0))
        .glass(Is(Some(@ui.Glass::liquid(adaptive=false))))
        |> ignore
        plain.box(fn(ico) { ico.width(Is(Some(16.0))).height(Is(Some(16.0))).shapes(Is(plus_icon)) |> ignore }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  ts.draw()
  let sh_ad = ts.drawn_instances().filter(fn(a) { a[5] == 11.0 && a[23] > 0.0 })
  let sh_pl = ts.drawn_instances().filter(fn(a) { a[5] == 11.0 && a[23] == 0.0 })
  assert_true(sh_ad.length() >= 3)
  let icx = sh_ad[0][0] + sh_ad[0][2] * 0.5 + sh_ad[0][6]
  let icy = sh_ad[0][1] + sh_ad[0][3] * 0.5 + sh_ad[0][7]
  for b in sh_ad {
    assert_true((b[0] + b[2] * 0.5 + b[6] - icx).abs() < 1.0e-6)
    assert_true((b[1] + b[3] * 0.5 + b[7] - icy).abs() < 1.0e-6)
  }
  assert_true(sh_pl.length() >= 3)
  for b in sh_pl {
    assert_eq(b[6], 0.0)
    assert_eq(b[7], 0.0)
  }
}

///|
test "adaptive liquid glass encodes negative slot 23 on translucent borderless kind 0 fills only" {
  let t = @ui.Tester::tree(fn(root) {
    root.box(fn(gl) {
      gl
      .row(Is(true))
      .width(Is(Some(200.0)))
      .height(Is(Some(44.0)))
      .radius(Is(22.0))
      .glass(Is(Some(@ui.Glass::liquid(adaptive=true))))
      |> ignore
      // 1. Translucent borderless hover disc -> should encode negative slot 23
      gl.box(fn(b) {
        b.width(Is(Some(32.0))).height(Is(Some(32.0))).radius(Is(16.0)).ground(Is(0x0000001CL)) |> ignore
      })
      |> ignore
      // 2. Opaque solid button (>= 0xC0) -> must NOT encode negative slot 23
      gl.box(fn(b) {
        b.width(Is(Some(32.0))).height(Is(Some(32.0))).radius(Is(16.0)).ground(Is(0x000000FFL)) |> ignore
      })
      |> ignore
      // 3. Translucent bordered box -> must NOT encode negative slot 23
      gl.box(fn(b) {
        b
        .width(Is(Some(32.0)))
        .height(Is(Some(32.0)))
        .radius(Is(16.0))
        .ground(Is(0x0000001CL))
        .edge(Is((1.0, 0x00000040L)))
        |> ignore
      })
      |> ignore
      // 4. Translucent notched box -> notch slot 22 > 0, must NOT encode negative slot 23
      gl.box(fn(b) {
        b
        .width(Is(Some(32.0)))
        .height(Is(Some(32.0)))
        .radius(Is(16.0))
        .ground(Is(0x0000001CL))
        .notch(Is((0.0, 8.0, 2.0)))
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let rects = t.drawn_instances().filter(fn(a) { a[5] == 0.0 && (a[2] - 32.0).abs() < 0.01 })
  assert_eq(rects.length(), 4)
  // 1. Translucent borderless: negative slot 23
  assert_true(rects[0][23] < 0.0)
  // 2. Opaque: slot 23 == 0.0
  assert_eq(rects[1][23], 0.0)
  // 3. Bordered: slot 23 == 0.0
  assert_eq(rects[2][23], 0.0)
  // 4. Notched: slot 22 > 0, slot 23 >= 0.0
  assert_true(rects[3][22] > 0.0)
  assert_true(rects[3][23] >= 0.0)
}

///|
test "a glass drawn as its ground alone (Glass::ground) in adaptive liquid glass pauses adaptive ink as an opaque ground does" {
  let t = @ui.Tester::tree(fn(root) {
    root.box(fn(gl) {
      gl
      .width(Is(Some(160.0)))
      .height(Is(Some(44.0)))
      .radius(Is(22.0))
      .glass(Is(Some(@ui.Glass::liquid(adaptive=true))))
      |> ignore
      gl.box(fn(lbl) { lbl.words(Is("Hi")) |> ignore }) |> ignore
      gl.box(fn(bub) {
        bub.width(Is(Some(60.0))).height(Is(Some(32.0))).radius(Is(16.0)).glass(Is(Some(@ui.Glass::ground(solid=0xEAE8E4FFL))))
        |> ignore
        bub.box(fn(w) { w.words(Is("Go")) |> ignore }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  // ("Hi": 2 adaptive glyphs; "Go" on the opaque ground: plain)
  assert_eq(t.adaptive_glyphs(), 2)
  assert_eq(t.drawn_glass().length(), 1)
}
