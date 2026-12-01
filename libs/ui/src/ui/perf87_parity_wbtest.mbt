// Perf-87 parity tests for `libs/ui/src/ui`:
// - `ride_put` sparse `band_ats` / `glass_ats` post-pass + `e_valid` specialized fast paths (`has_dy && !has_dx`,
//   `!has_shift`, sub-slice `i0 > 0`) bit-exact against reference loop.
// - `emit_segs` / `SegPack` whole-run caching (`<6`-segment icon, `6k+r` tail icon, and dirty-tail fallback when
//   unpacked segments share the partial tail instance) bit-exact against uncached `SegPack::new()`.
// - `Ctx::view_blit` 3-tier `clip_tier` (`0`/`1`/`2`) and hoisted `on_glyph_row`/`on_glyph_col` (`ly == y`, `ly != y`,
//   `lx == x`, `lx != x`, culled & unculled) bit-exact against reference formulas.

///|
fn perf87_reference_ride_put_full(
  k : RideKept,
  i0 : Int,
  n : Int,
  s : FixedArray[Double],
  at : Int,
  dx : Double,
  dy : Double,
  seg_by : Double,
  h0 : Double,
  h1 : Double,
  h2 : Double,
  h3 : Double,
) -> Unit {
  k.inst.blit_to(s, len=n * inst_size, src_offset=i0 * inst_size, dst_offset=at * inst_size)
  let has_shift = dx != 0.0 || dy != 0.0
  let has_cut = h0 != 0.0 || h1 != 0.0 || h2 != 0.0 || h3 != 0.0
  for i in 0..<n {
    let b = (at + i) * inst_size
    let kind = s[b + 5]
    if has_shift {
      s[b] = s[b] + dx
      s[b + 1] = s[b + 1] + dy
      let m = k.moves[i0 + i]
      if (m & 1) != 0 { s[b + 16] = s[b + 16] + dx }
      if (m & 2) != 0 { s[b + 17] = s[b + 17] + dy }
      if (m & 4) != 0 { s[b + 18] = s[b + 18] + dx }
      if (m & 8) != 0 { s[b + 19] = s[b + 19] + dy }
      if (m & 16) != 0 { s[b + 40] = s[b + 40] + dx }
      if (m & 32) != 0 { s[b + 41] = s[b + 41] + dy }
      if (m & 64) != 0 { s[b + 42] = s[b + 42] + dx }
      if (m & 128) != 0 { s[b + 43] = s[b + 43] + dy }
      if (m & 256) != 0 {
        s[b + 33] = s[b + 33] + dx
        s[b + 34] = s[b + 34] + dy
      }
      if (m & 512) != 0 { s[b + 52] = s[b + 52] + dy }
      if (m & 1024) != 0 { s[b + 54] = s[b + 54] + dy }
      if (m & 2048) != 0 { s[b + 56] = s[b + 56] + dx }
      if (m & 4096) != 0 { s[b + 58] = s[b + 58] + dx }
    }
    if kind == 11.0 && seg_by != 0.0 {
      s[b + 12] = s[b + 12] + seg_by
    }
    if has_cut {
      inst_cut_to_unchecked(s, b, h0, h1, h2, h3)
    }
  }
}

///|
test "perf87: ride_put with band_ats, e_valid vertical/zero shift, and sub-slice i0>0 matches reference" {
  let clip = FixedArray::make(clip_n, 0.0)
  clip[0] = 10.0
  clip[1] = 20.0
  clip[2] = 310.0
  clip[3] = 420.0

  // 5 instances: rect (0), band (1), glyph (2), band (3), inner-clipped rect (4).
  let n_all = 5
  let inst = FixedArray::make(n_all * inst_size, 0.0)
  for i in 0..<n_all {
    let b = i * inst_size
    inst[b] = 20.0 + i.to_double() * 15.0
    inst[b + 1] = 30.0 + i.to_double() * 12.0
    inst[b + 2] = 40.0
    inst[b + 3] = 24.0
    inst[b + 16] = 10.0
    inst[b + 17] = 20.0
    inst[b + 18] = 310.0
    inst[b + 19] = 420.0
  }
  inst[1 * inst_size + 5] = 11.0
  inst[1 * inst_size + 12] = 6.0
  inst[2 * inst_size + 5] = 1.0
  inst[3 * inst_size + 5] = 11.0
  inst[3 * inst_size + 12] = 18.0
  // Instance 4 has tighter inner clip.
  inst[4 * inst_size + 16] = 35.0
  inst[4 * inst_size + 17] = 45.0
  inst[4 * inst_size + 18] = 250.0
  inst[4 * inst_size + 19] = 300.0

  let mv : FixedArray[Int] = [0, 0, 0, 0, 15]
  let k : RideKept = {
    ..perf86_make_ride_kept(inst, clip, mv, 15),
    band_ats: [1, 3],
    clips_match_e: false,
  }
  let cases : Array[(Int, Int, Double, Double, Double, Double, Double, Double, Double)] = [
    (0, 5, 0.0, 0.0, 24.0, 20.0, 30.0, 200.0, 350.0), // !has_shift + e_valid + seg_by
    (0, 5, 0.0, -32.0, 12.0, 20.0, 30.0, 200.0, 350.0), // has_dy && !has_dx + e_valid + seg_by
    (0, 5, 14.0, 0.0, 6.0, 20.0, 30.0, 200.0, 350.0), // has_dx + e_valid + seg_by
    (0, 5, 8.0, -16.0, 18.0, 5.0, 10.0, 400.0, 500.0), // clip unchanged + seg_by
    (1, 3, 0.0, -20.0, 30.0, 15.0, 25.0, 220.0, 360.0), // sub-slice i0=1, n=3 (bands 1 and 3 inside)
    (2, 2, 0.0, -20.0, 30.0, 15.0, 25.0, 220.0, 360.0), // sub-slice i0=2, n=2 (only band 3 inside)
    (0, 2, 0.0, 0.0, 12.0, 0.0, 0.0, 0.0, 0.0), // !has_shift, !has_cut, band 1 only
  ]
  for c in cases {
    let (i0, n, dx, dy, seg_by, h0, h1, h2, h3) = c
    let got = FixedArray::make(n * inst_size, 0.0)
    let want = FixedArray::make(n * inst_size, 0.0)
    ride_put(k, i0, n, got, 0, dx, dy, seg_by, h0, h1, h2, h3)
    perf87_reference_ride_put_full(k, i0, n, want, 0, dx, dy, seg_by, h0, h1, h2, h3)
    perf86_assert_same_bits(got, want)
  }
}

///|
test "perf87: emit_segs whole-run SegPack caching matches uncached emission for <6, 6k+r, and dirty-tail runs" {
  // Build a 3-segment run (<6) and a 9-segment run (6+3 tail).
  let segs3 : Array[Double] = []
  for i in 0..<12 {
    segs3.push((i + 1).to_double() * 0.5)
  }
  let segs9 : Array[Double] = []
  for i in 0..<36 {
    segs9.push((i + 10).to_double() * 0.25)
  }
  let pack3 = SegPack::new()
  let pack9 = SegPack::new()
  let run_frame = fn(p3 : SegPack, p9 : SegPack, dirty_after : Bool) -> FixedArray[Double] {
    let c = Ctx::new()
    seg_runs.clear()
    c.segs_put(segs3, p3)
    if dirty_after {
      // Append raw unpacked segment directly onto `c.segs` (sharing tail instance of segs3!)
      c.segs.push(99.0)
      c.segs.push(88.0)
      c.segs.push(77.0)
      c.segs.push(66.0)
    }
    c.segs_put(segs9, p9)
    c.emit_segs()
    let out = FixedArray::makei(c.ninst * inst_size, fn(i) { c.inst[i] })
    seg_runs.clear()
    out
  }
  // Clean frame: frame 1 sets seen=true, frame 2 builds packed instances, frame 3 blits from packed -> all bit-exact.
  let f1 = run_frame(pack3, pack9, false)
  assert_true(pack3.seen && pack3.packed is None, msg="frame 1 marks seen before caching")
  let f2 = run_frame(pack3, pack9, false)
  assert_true(
    match pack3.packed {
      Some(p) => p.length() == inst_size
      None => false
    },
    msg="<6-segment run must cache 1 full instance on frame 2",
  )
  assert_true(
    match pack9.packed {
      Some(p) => p.length() == 2 * inst_size
      None => false
    },
    msg="9-segment run must cache 2 full instances on frame 2",
  )
  let f3 = run_frame(pack3, pack9, false)
  let ref_clean = run_frame(SegPack::new(), SegPack::new(), false)
  perf86_assert_same_bits(f1, ref_clean)
  perf86_assert_same_bits(f2, ref_clean)
  perf86_assert_same_bits(f3, ref_clean)

  // Dirty-tail frame: raw segment shares partial tail of segs3 -> must fall back cleanly & match uncached bit-for-bit.
  let f_dirty = run_frame(pack3, pack9, true)
  let ref_dirty = run_frame(SegPack::new(), SegPack::new(), true)
  perf86_assert_same_bits(f_dirty, ref_dirty)

  // segs_cut into a previously `segs_whole()`-padded tail must clear `tail_clean` so subsequent raw segments aren't dropped.
  let c_cut = Ctx::new()
  seg_runs.clear()
  c_cut.segs_put(segs3, pack3)
  c_cut.segs_whole()
  c_cut.segs_cut(segs3.length())
  c_cut.segs.push(99.0)
  c_cut.segs.push(88.0)
  c_cut.segs.push(77.0)
  c_cut.segs.push(66.0)
  c_cut.segs_put(segs9, pack9)
  c_cut.emit_segs()
  let f_cut = FixedArray::makei(c_cut.ninst * inst_size, fn(i) { c_cut.inst[i] })
  seg_runs.clear()
  perf86_assert_same_bits(f_cut, ref_dirty)

  // Dirty-tail >=6-segment run still caches its full_len prefix on frame 2 and replays bit-exact on frame 3.
  let pack_dirty9 = SegPack::new()
  let run_dirty9 = fn(p : SegPack) -> FixedArray[Double] {
    let c = Ctx::new()
    seg_runs.clear()
    c.segs_put(segs9, p)
    c.segs.push(44.0)
    c.segs.push(33.0)
    c.segs.push(22.0)
    c.segs.push(11.0)
    c.emit_segs()
    let out = FixedArray::makei(c.ninst * inst_size, fn(i) { c.inst[i] })
    seg_runs.clear()
    out
  }
  let d1 = run_dirty9(pack_dirty9)
  let d2 = run_dirty9(pack_dirty9)
  assert_true(
    match pack_dirty9.packed {
      Some(p) => p.length() == inst_size
      None => false
    },
    msg="dirty-tail 9-segment run must cache its 1 full-instance prefix on frame 2",
  )
  let d3 = run_dirty9(pack_dirty9)
  let ref_d9 = run_dirty9(SegPack::new())
  perf86_assert_same_bits(d1, ref_d9)
  perf86_assert_same_bits(d2, ref_d9)
  perf86_assert_same_bits(d3, ref_d9)
}

///|
test "perf87: Ctx::view_blit clip_tier 0/1/2 and hoisted glyph placement match reference bit-for-bit" {
  let n_glyphs = 40
  let inst = FixedArray::make(n_glyphs * inst_size, 0.0)
  let glyphs : Array[UnplacedGlyph] = []
  for i in 0..<n_glyphs {
    let b = i * inst_size
    inst[b] = (i % 10).to_double() * 8.0
    inst[b + 1] = (i / 10).to_double() * 18.0
    inst[b + 2] = 7.5
    inst[b + 3] = 14.0
    inst[b + 5] = 1.0
    inst[b + 11] = 1.0
    let row = i / 10
    glyphs.push({
      at: i,
      x: (i % 10).to_double() * 8.25,
      ox: if i % 3 == 0 { 0.0 } else { 0.5 },
      base: 14.0 + row.to_double() * 18.0,
      oy: if i % 4 == 0 { -11.0 } else { -9.5 },
      own_x: if i % 5 == 0 { 0.25 } else { 0.0 },
      own_y: if i % 7 == 0 { -0.5 } else { 0.0 },
      key: i + 1,
      z: if i == 3 { 1.5 } else { 1.0 },
    })
  }
  let blk : ViewBlock = {
    inst,
    cells: [],
    marks: [],
    segs: [],
    pack: SegPack::new(),
    glass_at: -1,
    glass_layer: 0,
    glass_merge: 0.0,
    glass_break_gap: 0.0,
    shares: false,
    solid: false,
    glass_material: glass_paint.material,
    glass_contrast: false,
    scale: 2.0,
    ux: 0.0,
    drawn_mid: (0.0, 0.0),
    ground_n: 0,
    edge_after: false,
    ring_at: -1,
    ring_n: 0,
    cut: (0, 0),
    w: 90.0,
    h: 80.0,
    glyphs,
    kept: [],
  }
  let prev_ink_r = glass_paint.ink_r
  glass_paint.ink_r = 0.0

  // Test 1: clip_tier == 1 (rounded clip, no outer) + unculled hoisted glyphs (both same and shifted lx/ly).
  push_clip(0.0, 0.0, 400.0, 400.0)
  push_box_clip(10.0, 10.0, 300.0, 300.0, 24.0, 24.0, 24.0, 24.0)
  let k1 = clip_top()
  let tier1 = clip_tier(k1)
  let got_pairs : Array[(FixedArray[Double], FixedArray[Double])] = []
  let pos_cases : Array[(Double, Double, Double, Double)] = [
    (20.3, 25.7, 20.3, 25.7),
    (20.3, 25.7, 15.1, 18.9),
  ]
  for pc in pos_cases {
    let (x, y, lx, ly) = pc
    let c = Ctx::new()
    c.scale = 2.0
    c.view_blit({ at: 2, gen: 1 }, blk, x, y, 1.0, lx, ly, can_cull=false)
    let want = FixedArray::make(n_glyphs * inst_size, 0.0)
    inst.blit_to(want, len=n_glyphs * inst_size)
    for i in 0..<n_glyphs {
      let b = i * inst_size
      want[b] = want[b] + x
      want[b + 1] = want[b + 1] + y
      view_blit_fix_inst(want, b, x, y, 1.0, 0.0, k1, 2, false, 0.0, false, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    }
    for gl in glyphs {
      let b = gl.at * inst_size
      want[b] = (if lx == x { on_glyph_col(x + gl.x, gl.ox, 2.0, z=gl.z) } else { x + on_glyph_col(lx + gl.x, gl.ox, 2.0, z=gl.z) - lx }) + gl.own_x
      want[b + 1] = (if ly == y { on_glyph_row(y, gl.base, gl.oy, 2.0) } else { y + on_glyph_row(ly, gl.base, gl.oy, 2.0) - ly }) + gl.own_y
    }
    let got = FixedArray::makei(c.ninst * inst_size, fn(i) { c.inst[i] })
    got_pairs.push((got, want))
  }

  // Test 2: clip_tier == 2 (square inner clip cutting across outer rounded corner) + culled path (n >= 32 crossing clip_y).
  push_box_clip(10.0, 15.0, 300.0, 45.0, 0.0, 0.0, 0.0, 0.0)
  let k2 = clip_top()
  let tier2 = clip_tier(k2)
  let c_cull = Ctx::new()
  c_cull.scale = 2.0
  c_cull.view_blit({ at: 2, gen: 1 }, blk, 20.3, 25.7, 1.0, 15.1, 18.9, can_cull=true)
  let c_full = Ctx::new()
  c_full.scale = 2.0
  c_full.view_blit({ at: 2, gen: 1 }, blk, 20.3, 25.7, 1.0, 15.1, 18.9, can_cull=false)
  // Always pop clips and restore global state before asserting so clip_stack never leaks on failure.
  pop_clip()
  pop_clip()
  pop_clip()
  glass_paint.ink_r = prev_ink_r

  assert_eq(tier1, 1)
  for pair in got_pairs {
    perf86_assert_same_bits(pair.0, pair.1)
  }
  assert_eq(tier2, 2)
  assert_true(c_cull.ninst > 0 && c_cull.ninst < n_glyphs)
  // Every culled-in glyph must match the corresponding unculled instance bit-for-bit.
  let mut matched = 0
  for ci in 0..<c_cull.ninst {
    let cb = ci * inst_size
    let cx = c_cull.inst[cb].reinterpret_as_int64()
    let cy = c_cull.inst[cb + 1].reinterpret_as_int64()
    let mut found = false
    for fi in 0..<c_full.ninst {
      let fb = fi * inst_size
      if c_full.inst[fb].reinterpret_as_int64() == cx && c_full.inst[fb + 1].reinterpret_as_int64() == cy {
        for j in 0..<inst_size {
          assert_eq(c_cull.inst[cb + j].reinterpret_as_int64(), c_full.inst[fb + j].reinterpret_as_int64())
        }
        found = true
        break
      }
    }
    assert_true(found)
    matched += 1
  }
  assert_eq(matched, c_cull.ninst)
}

///|
test "perf87: ride_put glass_ats remaps frost and liquid captures and updates glass_paint state in order" {
  let clip = FixedArray::make(clip_n, 0.0)
  clip[0] = 0.0
  clip[1] = 0.0
  clip[2] = 400.0
  clip[3] = 400.0
  // 4 instances: plain box (0), frost glass (1, cap -10), liquid glass (2, cap -11), liquid glass (3, cap -11).
  let inst = FixedArray::make(4 * inst_size, 0.0)
  for i in 0..<4 {
    let b = i * inst_size
    inst[b] = 10.0
    inst[b + 1] = 20.0 + i.to_double() * 30.0
    inst[b + 2] = 120.0
    inst[b + 3] = 24.0
    inst[b + 16] = 0.0
    inst[b + 17] = 0.0
    inst[b + 18] = 400.0
    inst[b + 19] = 400.0
  }
  inst[1 * inst_size + 5] = 5.0
  inst[1 * inst_size + 20] = -10.0
  inst[2 * inst_size + 5] = 6.0
  inst[2 * inst_size + 7] = 8.0
  inst[2 * inst_size + 20] = -11.0
  inst[3 * inst_size + 5] = 6.0
  inst[3 * inst_size + 7] = 8.0
  inst[3 * inst_size + 20] = -11.0
  let k : RideKept = {
    ..perf86_make_ride_kept(inst, clip, FixedArray::make(4, 0), 0),
    glass_ats: [1, 2, 3],
  }
  let saved_run = glass_paint.run
  let saved_frost = glass_paint.frost_run
  let saved_liq = glass_paint.liquid_run
  let saved_first = glass_paint.liquid_first
  let saved_blur = glass_paint.liquid_blur
  let saved_y0 = glass_paint.liquid_y0
  let saved_y1 = glass_paint.liquid_y1
  ride_caps.clear()
  glass_paint.run = 100
  glass_paint.frost_run = 0
  glass_paint.liquid_run = 0
  glass_paint.liquid_first = -1
  let out = FixedArray::make(4 * inst_size, 0.0)
  ride_put(k, 0, 4, out, 0, 0.0, 10.0, 0.0, 5.0, 5.0, 350.0, 350.0)
  let cap1 = out[1 * inst_size + 20]
  let cap2 = out[2 * inst_size + 20]
  let cap3 = out[3 * inst_size + 20]
  let frost_after = glass_paint.frost_run
  let liq_after = glass_paint.liquid_run
  let first_after = glass_paint.liquid_first
  let y0_after = glass_paint.liquid_y0
  let y1_after = glass_paint.liquid_y1
  // Restore global glass_paint state before asserting.
  ride_caps.clear()
  glass_paint.run = saved_run
  glass_paint.frost_run = saved_frost
  glass_paint.liquid_run = saved_liq
  glass_paint.liquid_first = saved_first
  glass_paint.liquid_blur = saved_blur
  glass_paint.liquid_y0 = saved_y0
  glass_paint.liquid_y1 = saved_y1
  assert_eq(cap1, -101.0)
  assert_eq(cap2, -102.0)
  assert_eq(cap3, -102.0)
  assert_eq(frost_after, 101)
  assert_eq(liq_after, 102)
  assert_eq(first_after, 2)
  // Instance 2: y = 80 + 10 = 90; instance 3: y = 110 + 10 = 120, h = 24 => iy1 = 144.
  assert_eq(y0_after, 90.0)
  assert_eq(y1_after, 144.0)
}

///|
test "perf87: view_paint min_close_end closes nested clip, ring, and fade scopes before outer sibling" {
  let t = Tester::new(fn(_c) {  }, w=320.0, h=240.0, scale=2.0)
  set_view_app(fn(root) {
    root.box(fn(col) {
      col.width(Is(Some(320.0))).height(Is(Some(240.0))) |> ignore
      // Nested clip + border ring + fade container holding a child box.
      col.box(fn(scoped) {
        scoped
        .width(Is(Some(120.0)))
        .height(Is(Some(80.0)))
        .clips(Is(true))
        .edge(Is((1.0, 0x112233FFL)))
        .fades(Is((0.0, 12.0, 0.0, 12.0)))
        |> ignore
        scoped.box(fn(child) {
          child.width(Is(Some(100.0))).height(Is(Some(60.0))).ground(Is(0x4488CCFFL)) |> ignore
        })
        |> ignore
      })
      |> ignore
      // Outer sibling immediately after the nested scope: must NOT inherit clip or fade from `scoped`.
      col.box(fn(sib) {
        sib.width(Is(Some(200.0))).height(Is(Some(50.0))).ground(Is(0xEE5522FFL)) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let c = g()
  let mut found_child = false
  let mut found_sib = false
  for i in 0..<c.ninst {
    let b = i * inst_size
    if c.inst[b + 5] == 0.0 && c.inst[b + 2] == 100.0 && c.inst[b + 3] == 60.0 {
      found_child = true
      // Child inside `scoped` receives clip x1 <= 120 and fade top == 12.0.
      assert_true(c.inst[b + 18] <= 120.0, msg="child must be clipped by scoped container")
      assert_eq(c.inst[b + 53], 12.0)
    }
    if c.inst[b + 5] == 0.0 && c.inst[b + 2] == 200.0 && c.inst[b + 3] == 50.0 {
      found_sib = true
      // Outer sibling must have window clip x1 >= 320 and zero fade (slots 53, 55 == 0).
      assert_true(c.inst[b + 18] >= 320.0, msg="outer sibling must not inherit scoped clip")
      assert_eq(c.inst[b + 53], 0.0)
      assert_eq(c.inst[b + 55], 0.0)
    }
  }
  assert_true(found_child, msg="expected child box instance")
  assert_true(found_sib, msg="expected outer sibling box instance")
}
