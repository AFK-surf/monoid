// Regression and parity tests for Perf-83 ui paint/ride hot paths:
// - `ride_moves_fast` bit-for-bit parity across all 13 move bits (own clip, outer clip with/without e_none, turn, fades).
// - `inst_cut_to_unchecked` no-op interior early-return vs edge clipping parity.
// - `Ctx::view_paint` with `paint_flags_of` + `each_drawn_laid_or_past_ord` replay vs fresh draw parity.

///|
test "perf83: ride_moves_fast covers all 13 bits with and without outer clip" {
  // Instance matching `e` exactly (no outer clip) has move mask 0.
  let a = FixedArray::make(inst_size, 0.0)
  a[16] = 10.0
  a[17] = 20.0
  a[18] = 200.0
  a[19] = 300.0
  assert_eq(ride_moves_fast(a, 0, 10.0, 20.0, 200.0, 300.0, true, 0.0, 0.0, 0.0, 0.0), 0)

  // Every individual bit set.
  a[16] = 12.0
  a[17] = 22.0
  a[18] = 190.0
  a[19] = 290.0
  a[40] = 8.0
  a[41] = 18.0
  a[42] = 195.0
  a[43] = 295.0
  a[32] = 0.25
  a[53] = 4.0
  a[55] = 4.0
  a[57] = 4.0
  a[59] = 4.0
  assert_eq(ride_moves_fast(a, 0, 10.0, 20.0, 200.0, 300.0, true, 0.0, 0.0, 0.0, 0.0), (1 << 13) - 1)

  // Outer clip matching `eo` clears bits 4..7 when e_none=false.
  a[40] = 5.0
  a[41] = 15.0
  a[42] = 210.0
  a[43] = 310.0
  assert_eq(
    ride_moves_fast(a, 0, 10.0, 20.0, 200.0, 300.0, false, 5.0, 15.0, 210.0, 310.0),
    ((1 << 13) - 1) & (16 | 32 | 64 | 128).lnot(),
  )
}

///|
test "perf83: inst_cut_to_unchecked interior early-return preserves rounded corners and fades" {
  let a = FixedArray::make(inst_size, 0.0)
  a[16] = 20.0
  a[17] = 30.0
  a[18] = 100.0
  a[19] = 120.0
  a[24] = 8.0
  a[25] = 8.0
  a[26] = 8.0
  a[27] = 8.0
  a[28] = 1.0
  a[29] = 1.0
  a[30] = 1.0
  a[31] = 1.0
  // Header clip strictly contains instance clip => early-return no-op.
  inst_cut_to_unchecked(a, 0, 10.0, 20.0, 200.0, 220.0)
  assert_eq(a[16], 20.0)
  assert_eq(a[19], 120.0)
  assert_eq(a[24], 8.0)
  assert_eq(a[26], 8.0)
  assert_eq(a[28], 1.0)
  assert_eq(a[30], 1.0)

  // Cutting right edge clears only right-side corners (25, 26) and fades (29, 30).
  inst_cut_to_unchecked(a, 0, 10.0, 20.0, 80.0, 220.0)
  assert_eq(a[18], 80.0)
  assert_eq(a[24], 8.0)
  assert_eq(a[27], 8.0)
  assert_eq(a[25], 0.0)
  assert_eq(a[26], 0.0)
  assert_eq(a[29], 0.0)
  assert_eq(a[30], 0.0)
}

///|
test "perf83: view_paint paint_flags_of and RideKept replay match fresh draw" {
  let make_scene = fn(alpha_sig : @signals.Signal[Double], sc : @view.Scroll) -> Tester {
    let t = Tester::tree(
      fn(root) {
        root.width(Is(Some(240.0))).height(Is(Some(200.0))) |> ignore
        root.box(fn(box) {
          box
          .width(Is(Some(240.0)))
          .height(Is(Some(140.0)))
          .clips(Is(true))
          .fades(Is((0.0, 6.0, 0.0, 6.0)))
          .scrolls(sc, fn(inner) {
            for i in 0..<8 {
              inner.box(fn(row) {
                row
                .width(Is(Some(220.0)))
                .height(Is(Some(28.0)))
                .ground(Is(if i % 2 == 0 { 0xE8ECEFFFL } else { 0xDDE4EAFFL }))
                .radius(Is(6.0))
                .edge(Is((1.0, 0x00000022L)))
                .clips(Is(true))
                |> ignore
                row.box(fn(lbl) {
                  lbl.words(Is("row \{i}")).ink(Is(0x111111FFL)) |> ignore
                })
                |> ignore
              })
              |> ignore
            }
          })
          |> ignore
        })
        |> ignore
        root.box(fn(ov) {
          ov
          .stacked(Is(10))
          .ground(Is(0xFFFFFFEEL))
          .turn(Is(0.1))
          .ground_drawn(Is({ dx: 0.0, dy: 2.0, dw: 0.0, dh: -2.0, corners: None }))
          .width(Is(Some(120.0)))
          .height(Is(Some(24.0)))
          .alpha(By(fn() { alpha_sig.get() }))
          |> ignore
        })
        |> ignore
      },
      w=240.0,
      h=200.0,
    )
    t.check_looks(false)
    t.draw()
    t
  }
  let a1 = @signals.signal(1.0)
  let sc1 = @view.Scroll::list()
  let t1 = make_scene(a1, sc1)
  sc1.put(56.0)
  a1.set(0.8)
  t1.run_shown(16.0)
  let r1 = t1.drawn_rects()
  assert_true(r1.length() > 0)

  let a2 = @signals.signal(0.8)
  let sc2 = @view.Scroll::list()
  sc2.put(56.0)
  let t2 = make_scene(a2, sc2)
  let r2 = t2.drawn_rects()
  assert_eq(r1, r2)
}
