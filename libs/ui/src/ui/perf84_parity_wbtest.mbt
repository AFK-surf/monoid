///|
test "ui spring_pos_at matches spring_at.0 across under/critical/over-damped regimes" {
  let cases = [
    (120.0, 250.0, 18.0, 300.0), // under-damped
    (-40.0, 0.0, 400.0, 40.0), // critically damped (c = 2 * sqrt(k))
    (80.0, -50.0, 100.0, 30.0), // over-damped
  ]
  for item in cases {
    let (x0, v0, k, c) = item
    for t in [0.0, 0.01, 0.05, 0.2, 0.8] {
      assert_eq(spring_pos_at(x0, v0, k, c, t), spring_at(x0, v0, k, c, t).0)
    }
  }
}

///|
test "seg_inst_put full 6-segment fast path matches partial segment path" {
  for n in [1, 5, 6, 7, 12, 13] {
    let segs : Array[Double] = []
    for i in 0..<n {
      let f = i.to_double()
      segs.push(f * 10.0 + 1.0)
      segs.push(f * 10.0 + 2.0)
      segs.push(f * 10.0 + 3.0)
      segs.push(f * 10.0 + 4.0)
    }
    let k = (n + 5) / 6
    let out = FixedArray::make(k * inst_size, -99.0)
    for j in 0..<k {
      seg_inst_put(out, j * inst_size, segs, j, n)
    }
    for i in 0..<n {
      let f = i.to_double()
      assert_eq(seg_at(out, k, i), (f * 10.0 + 1.0, f * 10.0 + 2.0, f * 10.0 + 3.0, f * 10.0 + 4.0))
    }
  }
}

///|
test "ride_put interior clip fast-path matches unconditional inst_cut_to_unchecked" {
  // Build two RideKept blocks: one without outer clip and one with outer clip.
  let make_kept = fn(with_outer : Bool) -> RideKept {
    let inst = FixedArray::make(inst_size * 2, 0.0)
    // Instance 0: strictly inside (10, 10, 100, 100)
    inst[16] = 20.0
    inst[17] = 20.0
    inst[18] = 80.0
    inst[19] = 80.0
    // Instance 1: crosses top/right edge of (10, 10, 100, 100)
    inst[inst_size + 16] = 5.0
    inst[inst_size + 17] = 15.0
    inst[inst_size + 18] = 120.0
    inst[inst_size + 19] = 90.0
    if with_outer {
      // Rounded own clip + outer clip so inst_cut_to_unchecked cuts outer (40..43) instead of own (16..19).
      inst[24] = 8.0
      inst[40] = 0.0
      inst[41] = 0.0
      inst[42] = 200.0
      inst[43] = 200.0
    }
    {
      rev: 0,
      x: 0.0,
      y: 0.0,
      a: 1.0,
      ux: 0.0,
      uy: 0.0,
      scale: 1.0,
      zoom: 1.0,
      glyphs: 0,
      owned: false,
      clip: FixedArray::make(clip_n, 0.0),
      inst,
      moves: FixedArray::make(2, 0),
      segs: [],
      seg0: 0,
      pack: SegPack::new(),
      spots: [],
      owners: [],
      reach: (0.0, 0.0, 0.0, 0.0),
      inside_x: true,
      inside_y: true,
      nodes: 0,
      kept: [],
      group: -1,
      heads: false,
      out: 2,
      anew: false,
      pictures: [],
      scrims: 0,
      band_ats: empty_ride_ints,
      glass_ats: empty_ride_ints,
      has_outer_clip: with_outer,
      moves_union: 0,
      clips_match_e: false,
      round_clip: -1,
    }
  }
  for with_outer in [false, true] {
    let k = make_kept(with_outer)
    let got = FixedArray::make(inst_size * 2, 0.0)
    ride_put(k, 0, 2, got, 0, 0.0, 0.0, 0.0, 10.0, 10.0, 100.0, 100.0)
    let want = FixedArray::make(inst_size * 2, 0.0)
    k.inst.blit_to(want, len=inst_size * 2, src_offset=0, dst_offset=0)
    inst_cut_to_unchecked(want, 0, 10.0, 10.0, 100.0, 100.0)
    inst_cut_to_unchecked(want, inst_size, 10.0, 10.0, 100.0, 100.0)
    for i in 0..<(inst_size * 2) {
      assert_eq(got[i], want[i])
    }
  }
}

///|
test "view_made emits zero in clip slots 24..31 and 40..51 (clip_is_plain invariant)" {
  let t = Tester::tree(
    fn(root) {
      root.box(fn(b) {
        b
        .width(Is(Some(120.0)))
        .height(Is(Some(48.0)))
        .ground(Is(0x336699FFL))
        .radius(Is(12.0))
        .words(Is("Perf-84 invariant"))
        |> ignore
      })
      |> ignore
    },
    w=200.0,
    h=100.0,
  )
  t.draw()
  let mut checked = 0
  for id in view_blocks.keys() {
    match view_blocks.get(id) {
      Some(block) => {
        let n = block.inst.length() / inst_size
        for i in 0..<n {
          let b = i * inst_size
          for off in [24, 25, 26, 27, 28, 29, 30, 31, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51] {
            assert_eq(block.inst[b + off], 0.0)
          }
          checked = checked + 1
        }
      }
      None => ()
    }
  }
  assert_true(checked > 0)
}
