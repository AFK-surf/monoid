// Regression tests for Perf-82 ui hot paths:
// - `inst_copy` blit path (0-length, sliced, independent copy).
// - `inst_cut_to` fast paths (all-zero no-op, square clip, square clip with residual smoothness, rounded clip
//   corner-squaring vs untouched corners, rounded clip with active outer clip).
// - `list_move` zero-shift no-op and all 13 bitmask flags.
// - `Ctx::view_paint` O(1) order-interval stack closing across nested clips, borders/rings, fades, adaptive ink,
//   and `RideKept` / `ListRiding` replays.

///|
test "inst_copy copies empty and sliced ranges independently" {
  let src = FixedArray::make(inst_size * 3, 0.0)
  for i in 0..<src.length() {
    src[i] = (i * 3 + 7).to_double()
  }
  let empty = inst_copy(src, inst_size, 0)
  assert_eq(empty.length(), 0)
  let slice = inst_copy(src, inst_size, inst_size)
  assert_eq(slice.length(), inst_size)
  for j in 0..<inst_size {
    assert_eq(slice[j], src[inst_size + j])
  }
  src[inst_size + 5] = -999.0
  assert_eq(slice[5], ((inst_size + 5) * 3 + 7).to_double())
}

///|
test "inst_cut_to handles no-op, square, smoothness, rounded, and outer clip cases" {
  // 1. All-zero header clip is a no-op.
  let a = FixedArray::make(inst_size, 0.0)
  a[16] = 10.0
  a[17] = 20.0
  a[18] = 100.0
  a[19] = 200.0
  a[24] = 8.0
  inst_cut_to(a, 0, 0.0, 0.0, 0.0, 0.0)
  assert_eq(a[16], 10.0)
  assert_eq(a[24], 8.0)

  // 2. Square clip with zero smoothness clamps 16..19 without touching 40..43.
  let sq = FixedArray::make(inst_size, 0.0)
  sq[16] = 10.0
  sq[17] = 20.0
  sq[18] = 100.0
  sq[19] = 200.0
  sq[40] = 5.0
  sq[41] = 5.0
  sq[42] = 50.0
  sq[43] = 50.0
  inst_cut_to(sq, 0, 15.0, 10.0, 90.0, 250.0)
  assert_eq(sq[16], 15.0)
  assert_eq(sq[17], 20.0)
  assert_eq(sq[18], 90.0)
  assert_eq(sq[19], 200.0)
  assert_eq(sq[40], 5.0)

  // 3. Square radii (0) with residual smoothness still clears smoothness on moved edges.
  let sm = FixedArray::make(inst_size, 0.0)
  sm[16] = 10.0
  sm[17] = 20.0
  sm[18] = 100.0
  sm[19] = 200.0
  sm[28] = 0.6
  sm[29] = 0.6
  sm[30] = 0.6
  sm[31] = 0.6
  inst_cut_to(sm, 0, 30.0, 20.0, 100.0, 200.0)
  // Left edge moved -> TL (28) and BL (31) zeroed; TR (29) and BR (30) untouched.
  assert_eq(sm[28], 0.0)
  assert_eq(sm[29], 0.6)
  assert_eq(sm[30], 0.6)
  assert_eq(sm[31], 0.0)

  // 4. Rounded clip without outer squares only corners whose edge moved > clip_hair.
  let rd = FixedArray::make(inst_size, 0.0)
  rd[16] = 10.0
  rd[17] = 20.0
  rd[18] = 100.0
  rd[19] = 200.0
  rd[24] = 12.0
  rd[25] = 12.0
  rd[26] = 12.0
  rd[27] = 12.0
  rd[28] = 0.5
  rd[29] = 0.5
  rd[30] = 0.5
  rd[31] = 0.5
  // Move top edge only (20 -> 50); keep left/right/bottom unchanged.
  inst_cut_to(rd, 0, 10.0, 50.0, 100.0, 200.0)
  assert_eq(rd[17], 50.0)
  assert_eq(rd[24], 0.0)
  assert_eq(rd[25], 0.0)
  assert_eq(rd[28], 0.0)
  assert_eq(rd[29], 0.0)
  assert_eq(rd[26], 12.0)
  assert_eq(rd[27], 12.0)
  assert_eq(rd[30], 0.5)
  assert_eq(rd[31], 0.5)

  // 5. Rounded clip WITH active outer clamps outer 40..43 and leaves 16..19 & 24..31 untouched.
  let out = FixedArray::make(inst_size, 0.0)
  out[16] = 10.0
  out[17] = 20.0
  out[18] = 100.0
  out[19] = 200.0
  out[24] = 12.0
  out[40] = 0.0
  out[41] = 10.0
  out[42] = 120.0
  out[43] = 220.0
  inst_cut_to(out, 0, 5.0, 25.0, 110.0, 210.0)
  assert_eq(out[16], 10.0)
  assert_eq(out[17], 20.0)
  assert_eq(out[24], 12.0)
  assert_eq(out[40], 5.0)
  assert_eq(out[41], 25.0)
  assert_eq(out[42], 110.0)
  assert_eq(out[43], 210.0)
}

///|
test "list_move handles zero shift and all 13 bitmask flags" {
  let s = FixedArray::make(inst_size, 0.0)
  for i in 0..<inst_size {
    s[i] = i.to_double()
  }
  // Zero shift is a no-op even with all bits set.
  list_move(s, 0, 8191, 0.0, 0.0)
  for i in 0..<inst_size {
    assert_eq(s[i], i.to_double())
  }
  // Full mask (bits 0..12 = 8191) shifts exact slots by dx=3.5, dy=-2.25.
  let dx = 3.5
  let dy = -2.25
  list_move(s, 0, 8191, dx, dy)
  assert_eq(s[0], 0.0 + dx)
  assert_eq(s[1], 1.0 + dy)
  assert_eq(s[16], 16.0 + dx)
  assert_eq(s[17], 17.0 + dy)
  assert_eq(s[18], 18.0 + dx)
  assert_eq(s[19], 19.0 + dy)
  assert_eq(s[33], 33.0 + dx)
  assert_eq(s[34], 34.0 + dy)
  assert_eq(s[40], 40.0 + dx)
  assert_eq(s[41], 41.0 + dy)
  assert_eq(s[42], 42.0 + dx)
  assert_eq(s[43], 43.0 + dy)
  assert_eq(s[52], 52.0 + dy)
  assert_eq(s[54], 54.0 + dy)
  assert_eq(s[56], 56.0 + dx)
  assert_eq(s[58], 58.0 + dx)
  // Unmasked neighbor slots remain untouched.
  assert_eq(s[2], 2.0)
  assert_eq(s[32], 32.0)
  assert_eq(s[53], 53.0)
  assert_eq(s[55], 55.0)
  assert_eq(s[57], 57.0)
  assert_eq(s[59], 59.0)
}

///|
test "view_paint fast stack-closing preserves nested clip, ring, fade, and list replay" {
  let make_scene = fn(scroll : @view.Scroll) -> Tester {
    let t = Tester::tree(
      fn(root) {
        root.box(fn(page) {
          page.width(Is(Some(320.0))).height(Is(Some(400.0))).clips(Is(true)).radius(Is(16.0)) |> ignore
          page.box(fn(card) {
            card
            .width(Is(Some(300.0)))
            .height(Is(Some(260.0)))
            .clips(Is(true))
            .radius(Is(12.0))
            .edge(Is((1.0, 0x336699FFL)))
            .scrolls(scroll, fn(list) {
              for i in 0..<12 {
                list.box(fn(row) {
                  row
                  .width(Is(Some(280.0)))
                  .height(Is(Some(44.0)))
                  .ground(Is(if i % 2 == 0 { 0xF5F5F7FFL } else { 0xFFFFFFFFL }))
                  .edge(Is((1.0, 0xCCCCCCFFL)))
                  .clips(Is(true))
                  .radius(Is(8.0))
                  |> ignore
                  row.box(fn(inner) {
                    inner
                    .width(Is(Some(120.0)))
                    .height(Is(Some(20.0)))
                    .ground(Is(0x224488FFL))
                    |> ignore
                  })
                  |> ignore
                })
                |> ignore
              }
            })
            |> ignore
          })
          |> ignore
          page.box(fn(sibling) {
            sibling
            .width(Is(Some(200.0)))
            .height(Is(Some(40.0)))
            .ground(Is(0x118844FFL))
            |> ignore
          })
          |> ignore
        })
        |> ignore
      },
      w=320.0,
      h=400.0,
    )
    t.check_looks(false)
    t.draw()
    t
  }
  let scroll = @view.Scroll::list()
  let t = make_scene(scroll)
  // Clip stack must unwind back to the single base level (24 doubles).
  assert_eq(clip_stack.length(), clip_n)
  let base_n = t.drawn_rects().length()
  assert_true(base_n > 15, msg="expected painted rects for nested card + list + sibling, got \{base_n}")
  // Scroll via replay and compare drawn rects bit-for-bit against a fresh draw at the same scroll offset.
  scroll.put(112.0)
  t.frame()
  assert_eq(clip_stack.length(), clip_n)
  let replayed_rects = t.drawn_rects()
  let fresh_scroll = @view.Scroll::list()
  fresh_scroll.put(112.0)
  let t_fresh = make_scene(fresh_scroll)
  assert_eq(clip_stack.length(), clip_n)
  let fresh_rects = t_fresh.drawn_rects()
  assert_eq(replayed_rects.length(), fresh_rects.length())
  for i in 0..<replayed_rects.length() {
    assert_eq(replayed_rects[i], fresh_rects[i])
  }
}
