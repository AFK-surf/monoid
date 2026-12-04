// White-box unit tests for `liquid_message_bubble_glass`, `liquid_message_bubble_corners`,
// and `liquid_message_bubble_node`:
// - Tail slot 23 packing (-1.0 trailing right, -2.0 leading left, 0.0 tailless)
// - Single-layer liquid glass (no nested glass-on-glass)
// - MBUI_GLASS=solid degradation preserves tail slot 23 on kind == 0 solid rect with zero kind == 6 glass
// - Symmetric 18pt ChatKit.framework corner radii across all BubbleGroup positions

///|
test "liquid_message_bubble_corners returns symmetric 18pt corners matching ChatKit" {
  assert_eq(liquid_message_bubble_corners(outgoing=true, tail=true, group=Solo), (18.0, 18.0, 18.0, 18.0))
  assert_eq(liquid_message_bubble_corners(outgoing=true, tail=false, group=First), (18.0, 18.0, 18.0, 18.0))
  assert_eq(liquid_message_bubble_corners(outgoing=true, tail=true, group=Last), (18.0, 18.0, 18.0, 18.0))
  assert_eq(liquid_message_bubble_corners(outgoing=true, tail=false, group=Middle), (18.0, 18.0, 18.0, 18.0))
  assert_eq(liquid_message_bubble_corners(outgoing=false, tail=true, group=Solo), (18.0, 18.0, 18.0, 18.0))
  assert_eq(liquid_message_bubble_corners(outgoing=false, tail=false, group=First), (18.0, 18.0, 18.0, 18.0))
  assert_eq(liquid_message_bubble_corners(outgoing=false, tail=true, group=Last), (18.0, 18.0, 18.0, 18.0))
  assert_eq(liquid_message_bubble_corners(outgoing=false, tail=true, group=First), (18.0, 18.0, 18.0, 18.0))
}

///|
test "liquid_message_bubble_glass sets tail polarity and optical parameters" {
  set_dark(Some(false))
  let out_tail = liquid_message_bubble_glass(outgoing=true, tail=true)
  assert_eq(out_tail.tail, 1)
  assert_eq(out_tail.liquid, true)
  assert_eq(out_tail.adaptive, false)
  assert_eq(out_tail.merge, 0.0)
  assert_eq(out_tail.blur, 2.4)

  let out_no_tail = liquid_message_bubble_glass(outgoing=true, tail=false)
  assert_eq(out_no_tail.tail, 0)

  let in_tail = liquid_message_bubble_glass(outgoing=false, tail=true)
  assert_eq(in_tail.tail, -1)
  assert_eq(in_tail.adaptive, true)
  assert_eq(in_tail.blur, 2.0)
  set_dark(None)
}

///|
test "neutral_bubble_glass is an opaque neutral ground with its tail in light and dark" {
  set_dark(Some(false))
  let light_out = neutral_bubble_glass(outgoing=true, tail=true)
  assert_eq(light_out.ground_only, true)
  assert_eq(light_out.liquid, false)
  assert_eq(light_out.tail, 1)
  // (its colour the theme drawn in's, as neutral_bubble_ground has it over that theme's grounds)
  let th = @ui.tree_theme()
  assert_eq(light_out.solid, if th.dark { 0xEAE8E4FFL } else { neutral_bubble_ground(dark=false, bg=th.bg, surface=th.surface) })
  assert_eq(neutral_bubble_glass(outgoing=true, tail=false).tail, 0)
  assert_eq(neutral_bubble_glass(outgoing=false, tail=true).tail, -1)

  set_dark(Some(true))
  let dark_out = neutral_bubble_glass(outgoing=true, tail=true)
  assert_eq(dark_out.ground_only, true)
  assert_eq(dark_out.tail, 1)
  assert_eq(dark_out.solid, if th.dark { neutral_bubble_ground(dark=true, bg=th.bg, surface=th.surface) } else { 0x292A2EFFL })
  // (a colour given: that one)
  assert_eq(neutral_bubble_glass(outgoing=true, solid=0x112233FFL).solid, 0x112233FFL)
  set_dark(None)
}

///|
test "neutral_bubble_ground: the warm paper's bubble as it was, a colour theme's grounds' hue at its lightness, untinted grounds' grey" {
  // the warm paper's own grounds (the page #F5F3EF by day, #26272B over it by night): the bubble's colours unchanged
  assert_eq(neutral_bubble_ground(dark=false, bg=0xF5F3EFFFL, surface=0xFFFFFFFFL), 0xEAE8E4FFL)
  assert_eq(neutral_bubble_ground(dark=true, bg=0x1B1C1FFFL, surface=0x26272BFFL), 0x292A2EFFL)
  // 蓝色's grounds (its page #EFF4FC by day, #23272F over it by night): blue-leaning, cool, as light as the orange's
  let blue_day = neutral_bubble_ground(dark=false, bg=0xEFF4FCFFL, surface=0xFFFFFFFFL)
  let blue_night = neutral_bubble_ground(dark=true, bg=0x181C24FFL, surface=0x23272FFFL)
  assert_eq(blue_day, 0xE4E9F1FFL)
  assert_eq(blue_night, 0x262A32FFL)
  let rgb = fn(c : Int64) { ((c >> 24) & 0xFFL, (c >> 16) & 0xFFL, (c >> 8) & 0xFFL) }
  for c in [blue_day, blue_night] {
    let (r, g, b) = rgb(c)
    assert_true(b > g && g > r, msg="cool: \{c}")
  }
  let (l_orange, _, _) = oklab_of(0xEAE8E4FFL)
  let (l_blue, _, _) = oklab_of(blue_day)
  assert_true((l_orange - l_blue).abs() < 0.003, msg="as light by day")
  // untinted grounds (背景着色 off: greys): a grey as light
  for c in [neutral_bubble_ground(dark=false, bg=0xF3F3F3FFL, surface=0xFFFFFFFFL), neutral_bubble_ground(dark=true, bg=0x1C1C1CFFL, surface=0x272727FFL)] {
    let (r, g, b) = rgb(c)
    assert_true(r == g && g == b, msg="grey: \{c}")
  }
  assert_eq(neutral_bubble_ground(dark=false, bg=0xF3F3F3FFL, surface=0xFFFFFFFFL), 0xE8E8E8FFL)
  assert_eq(neutral_bubble_ground(dark=true, bg=0x1C1C1CFFL, surface=0x272727FFL), 0x2A2A2AFFL)
}

///|
test "liquid_message_bubble_node packs slot 23 tail markers in liquid mode and MBUI_GLASS=solid fallback" {
  // 1. Liquid mode: 3 bubbles -> exactly 3 kind==6 single-layer liquid glass instances with slot 23 = -1.0, -2.0, 0.0
  let t = glass_case(true, false, fn(page) {
    liquid_message_bubble_node(page, fn(b) {
      b.box(fn(w) { w.words(Is("Outgoing tail"), look=words_at(16.0)).ink(Is(white)) |> ignore }) |> ignore
    }, outgoing=true, tail=true, accent=0x0055CCFFL) |> ignore
    liquid_message_bubble_node(page, fn(b) {
      b.box(fn(w) { w.words(Is("Incoming tail"), look=words_at(16.0)).ink(Is(white)) |> ignore }) |> ignore
    }, outgoing=false, tail=true) |> ignore
    liquid_message_bubble_node(page, fn(b) {
      b.box(fn(w) { w.words(Is("Grouped no tail"), look=words_at(16.0)).ink(Is(white)) |> ignore }) |> ignore
    }, outgoing=true, tail=false, group=First, accent=0x0055CCFFL) |> ignore
  })
  t.run_for(glass_springs_out)
  let liq = t.drawn_instances().filter(fn(a) { a.length() > 23 && a[5] == 6.0 })
  assert_eq(liq.length(), 3, msg="must emit exactly 3 single-layer liquid glass bubbles")
  assert_eq(liq[0][23], -1.0, msg="outgoing tail must pack slot 23 == -1.0")
  assert_eq(liq[1][23], -2.0, msg="incoming tail must pack slot 23 == -2.0")
  assert_eq(liq[2][23], 0.0, msg="tailless grouped bubble must pack slot 23 == 0.0")
  assert_eq((liq[2][36], liq[2][37], liq[2][38], liq[2][39]), (18.0, 18.0, 18.0, 18.0))
  assert_eq(t.audit(), [])

  // 2. Frosted material mode: kind==5 frosted glass instances preserve tail slot 23 (-1.0, -2.0),
  //    and fallback frosted_ring (kind==0, border_w==0.5) also propagates tail slot 23.
  @ui.set_glass_material(Frosted)
  t.draw()
  let frosted_insts = t.drawn_instances()
  let frosted_audit = t.audit()
  @ui.set_glass_material(Liquid)
  let frosted_tails = frosted_insts.filter(fn(a) {
    a.length() > 23 && a[5] == 5.0 && a[21] == 0.0 && a[22] == 0.0 && a[23] < -0.5 && a[23] > -2.5
  })
  assert_eq(frosted_tails.length(), 2, msg="frosted mode must emit 2 tailed kind==5 instances")
  assert_eq(frosted_tails[0][23], -1.0)
  assert_eq(frosted_tails[1][23], -2.0)
  let frosted_rings = frosted_insts.filter(fn(a) {
    a.length() > 23 && a[5] == 0.0 && a[6] == 0.5 && a[21] == 0.0 && a[22] == 0.0 && a[23] < -0.5 && a[23] > -2.5
  })
  assert_eq(frosted_rings.length(), 2, msg="frosted_ring fallback must propagate tail slot 23")
  assert_eq(frosted_rings[0][23], -1.0)
  assert_eq(frosted_rings[1][23], -2.0)
  assert_eq(frosted_audit, [])

  // 3. MBUI_GLASS=solid mode: 0 kind==6 glass instances, kind==0 solid rects carry tail slot 23 (-1.0, -2.0)
  @ui.set_glass_solid(Some(true))
  t.draw()
  let solid_insts = t.drawn_instances()
  let solid_audit = t.audit()
  @ui.set_glass_solid(None)
  set_dark(None)
  let liq_solid = solid_insts.filter(fn(a) { a.length() > 23 && a[5] == 6.0 })
  assert_eq(liq_solid.length(), 0, msg="solid mode must emit 0 liquid glass instances")
  let solid_tails = solid_insts.filter(fn(a) {
    a.length() > 23 && a[5] == 0.0 && a[21] == 0.0 && a[22] == 0.0 && a[23] < -0.5 && a[23] > -2.5
  })
  assert_eq(solid_tails.length(), 2, msg="solid mode must emit 2 tailed kind==0 rects")
  assert_eq(solid_tails[0][23], -1.0)
  assert_eq(solid_tails[1][23], -2.0)
  assert_eq(solid_audit, [])
}

///|
test "neutral_bubble_glass draws one tailed opaque rect and no glass on every glass material" {
  for named in [("liquid", @ui.GlassMaterial::Liquid), ("frosted", Frosted), ("solid", Solid)] {
    let (name, material) = named
    let t = glass_case(false, false, fn(page) {
      page.box(fn(b) {
        b
        .radius(Is(18.0))
        .glass(By(fn() { Some(neutral_bubble_glass(outgoing=true, tail=true)) }))
        .box(fn(w) { w.words(Is("Neutral tail"), look=words_at(16.0)).ink(Is(0x1D1F21FFL)) |> ignore })
        |> ignore
      })
      |> ignore
    })
    @ui.set_glass_material(material)
    t.run_for(glass_springs_out)
    let insts = t.drawn_instances()
    let audit = t.audit()
    @ui.set_glass_material(Liquid)
    set_dark(None)
    let glass_insts = insts.filter(fn(a) { a.length() > 5 && (a[5] == 5.0 || a[5] == 6.0) })
    assert_eq(glass_insts.length(), 0, msg="\{name}: the neutral bubble must emit no kind 5/6 glass")
    let tails = insts.filter(fn(a) { a.length() > 23 && a[5] == 0.0 && a[4] == 18.0 && a[21] == 0.0 && a[22] == 0.0 && a[23] == -1.0 })
    assert_eq(tails.length(), 1, msg="\{name}: the neutral bubble must emit 1 tailed kind==0 rect")
    let rings = insts.filter(fn(a) { a.length() > 6 && a[5] == 0.0 && a[6] == 0.5 })
    assert_eq(rings.length(), 0, msg="\{name}: the neutral bubble must emit no frosted ring")
    assert_eq(audit, [])
  }
}

///|
test "neutral_bubble_decorate under bones suppresses live glass and emits bone solid rect" {
  let t = glass_case(false, false, fn(page) {
    page.box(fn(host) {
      host.bones(Is(0xCCCCCCFFL)) |> ignore
      host.box(fn(b) {
        neutral_bubble_decorate(b, outgoing=true, fn() { true }) |> ignore
        b.box(fn(w) { w.words(Is("Loading placeholder"), look=words_at(16.0)).ink(Is(0x1D1F21FFL)) |> ignore })
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.run_for(glass_springs_out)
  let insts = t.drawn_instances()
  let glass_insts = insts.filter(fn(a) { a.length() > 5 && (a[5] == 5.0 || a[5] == 6.0) })
  assert_eq(glass_insts.length(), 0, msg="bones skeleton must emit 0 kind 5/6 glass instances")
  let bone_rects = insts.filter(fn(a) { a.length() > 8 && a[5] == 0.0 && a[4] == 18.0 })
  assert_eq(bone_rects.length(), 1, msg="bones skeleton must emit 1 kind 0 bone-colored bubble rect")
  assert_eq(t.audit(), [])
}
