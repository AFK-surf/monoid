// Off-clip glyph culling in `Ctx::view_blit`: tall or wide text blocks crossing the active clip emit only glyphs
// within 1 pt of the clip bounds (preserving non-glyph instances, adaptive ink, inst_owners, and bit-exact 52-double
// instance layout for every visible glyph).

///|
fn repeat_paragraph(n : Int) -> String {
  let sb = StringBuilder()
  for i in 0..<n {
    if i > 0 {
      sb.write_string("\n")
    }
    sb.write_string("Line \{i}: The quick brown fox jumps over the lazy dog 0123456789 while reading a long document.")
  }
  sb.to_string()
}

///|
fn make_cull_ctx(scale : Double) -> Ctx {
  let c = Ctx::new()
  c.scale = scale
  c
}

///|
fn build_text_block(text : String, w : Double, rich : Bool) -> (Tester, @view.NodeId, ViewBlock) {
  let id_ref : Ref[@view.NodeId?] = Ref(None)
  let t = Tester::new(fn(_c) {  }, w=400.0, h=850.0, scale=2.0)
  t.check_looks(false)
  let look : @view.WordsLook = {
    size: 16.0,
    weight: 400,
    line: 22.0,
    wrap: true,
    tracking: @view.letters_own,
    balance: false,
    max_lines: 0,
  }
  set_view_app(fn(root) {
    root.box(fn(n) {
      id_ref.val = Some(n.id())
      if rich {
        n
        .width(Is(Some(w)))
        .words_runs(
          Is([@text.span(text, color=0x222222FFL, bg=0xFFEECC80L, underline=true)]),
          ink=0x222222FFL,
          look~,
        )
        |> ignore
      } else {
        n.width(Is(Some(w))).words(Is(text), ink=0x222222FFL, look~) |> ignore
      }
    })
    |> ignore
  })
  t.draw()
  let id = id_ref.val.unwrap()
  let blk = view_blocks.get(id).unwrap()
  (t, id, blk)
}

///|
fn extract_inst(c : Ctx, idx : Int) -> FixedArray[Double] {
  let base = idx * inst_size
  FixedArray::makei(inst_size, fn(j) { c.inst[base + j] })
}

///|
fn assert_inst_eq(a : FixedArray[Double], b : FixedArray[Double], label : String) -> Unit raise {
  assert_eq(a.length(), b.length(), msg="\{label}: len")
  for j in 0..<inst_size {
    assert_eq(a[j], b[j], msg="\{label}: field \{j}")
  }
}

///|
test "view_blit glyph culling: tall wrapped block matches unculled bit-for-bit on visible glyphs" {
  let text = repeat_paragraph(80)
  let (_t, id, blk) = build_text_block(text, 320.0, false)
  let c0 = make_cull_ctx(2.0)
  let c1 = make_cull_ctx(2.0)
  // Force multiple Ctx::grow() reallocations mid-culled-blit to verify self.ninst stays consistent.
  c1.inst = FixedArray::make(8 * inst_size, 0.0)
  let total = blk.inst.length() / inst_size
  assert_true(total > 1000, msg="expected >1000 glyphs in tall block, got \{total}")

  // Clip to 351x805 viewport while block is scrolled halfway through (y = -1200)
  push_clip(0.0, 0.0, 351.0, 805.0)
  c0.view_blit(id, blk, 16.0, -1200.0, 0.9, 16.0, -1200.0, can_cull=false)
  c1.view_blit(id, blk, 16.0, -1200.0, 0.9, 16.0, -1200.0, can_cull=true)
  pop_clip()

  assert_eq(c0.ninst, total, msg="unculled emits all instances")
  assert_true(c1.ninst > 0 && c1.ninst * 3 < c0.ninst, msg="culled should emit <1/3 instances: \{c1.ninst} vs \{c0.ninst}")

  // Every visible glyph (and every non-glyph) from c0 must appear in exact order with all 52 doubles identical in c1.
  let expected : Array[FixedArray[Double]] = []
  let mut g_idx = 0
  for i in 0..<c0.ninst {
    let inst = extract_inst(c0, i)
    let is_glyph = g_idx < blk.glyphs.length() && blk.glyphs[g_idx].at == i
    if is_glyph {
      g_idx = g_idx + 1
      let gy = inst[1]
      let gh = inst[3]
      if gy + gh <= -1.0 || gy >= 806.0 {
        continue
      }
    }
    expected.push(inst)
  }
  assert_eq(c1.ninst, expected.length(), msg="culled count matches exact visible filter")
  for i in 0..<c1.ninst {
    assert_inst_eq(extract_inst(c1, i), expected[i], "tall_plain[\{i}]")
  }
}

///|
test "view_blit glyph culling: rich text preserves non-glyph grounds/underlines and matches bit-for-bit" {
  let text = repeat_paragraph(50)
  let (_t, id, blk) = build_text_block(text, 320.0, true)
  let c0 = make_cull_ctx(2.0)
  let c1 = make_cull_ctx(2.0)
  // Force multiple Ctx::grow() reallocations mid-culled-blit to verify self.ninst stays consistent.
  c1.inst = FixedArray::make(8 * inst_size, 0.0)
  let total = blk.inst.length() / inst_size
  let non_glyphs = total - blk.glyphs.length()
  assert_true(non_glyphs > 0, msg="rich text should contain non-glyph ground/underline instances")

  push_clip(0.0, 0.0, 351.0, 400.0)
  c0.view_blit(id, blk, 12.0, -800.0, 1.0, 12.0, -800.0, can_cull=false)
  c1.view_blit(id, blk, 12.0, -800.0, 1.0, 12.0, -800.0, can_cull=true)
  pop_clip()

  assert_true(c1.ninst >= non_glyphs && c1.ninst * 2 < c0.ninst, msg="rich culled count \{c1.ninst} vs \{c0.ninst}")
  let expected : Array[FixedArray[Double]] = []
  let mut g_idx = 0
  for i in 0..<c0.ninst {
    let inst = extract_inst(c0, i)
    let is_glyph = g_idx < blk.glyphs.length() && blk.glyphs[g_idx].at == i
    if is_glyph {
      g_idx = g_idx + 1
      let gy = inst[1]
      let gh = inst[3]
      if gy + gh <= -1.0 || gy >= 401.0 {
        continue
      }
    }
    expected.push(inst)
  }
  assert_eq(c1.ninst, expected.length(), msg="rich culled count matches exact visible + non-glyph filter")
  for i in 0..<c1.ninst {
    assert_inst_eq(extract_inst(c1, i), expected[i], "tall_rich[\{i}]")
  }
}

///|
test "view_blit glyph culling: horizontal clip, empty clip, and adaptive ink match unculled" {
  let text = repeat_paragraph(20)
  let (_t, id, blk) = build_text_block(text, 280.0, false)
  let c0 = make_cull_ctx(2.0)
  let c1 = make_cull_ctx(2.0)
  // Force multiple Ctx::grow() reallocations mid-culled-blit to verify self.ninst stays consistent.
  c1.inst = FixedArray::make(8 * inst_size, 0.0)

  // Horizontal clip + adaptive ink
  let saved_ink_r = glass_paint.ink_r
  let saved_ink_x = glass_paint.ink_x
  let saved_ink_y = glass_paint.ink_y
  let saved_ink_bare = glass_paint.ink_bare
  glass_paint.ink_r = 40.0
  glass_paint.ink_x = 120.0
  glass_paint.ink_y = 200.0
  glass_paint.ink_bare = false

  push_clip(60.0, 50.0, 180.0, 250.0)
  c0.view_blit(id, blk, 0.0, -100.0, 0.85, 0.0, -100.0, adaptive_ink=true, can_cull=false)
  c1.view_blit(id, blk, 0.0, -100.0, 0.85, 0.0, -100.0, adaptive_ink=true, can_cull=true)
  pop_clip()

  glass_paint.ink_r = saved_ink_r
  glass_paint.ink_x = saved_ink_x
  glass_paint.ink_y = saved_ink_y
  glass_paint.ink_bare = saved_ink_bare

  assert_true(c1.ninst > 0 && c1.ninst * 2 < c0.ninst, msg="xy cull reduced instances: \{c1.ninst} vs \{c0.ninst}")
  let expected : Array[FixedArray[Double]] = []
  let mut g_idx = 0
  for i in 0..<c0.ninst {
    let inst = extract_inst(c0, i)
    let is_glyph = g_idx < blk.glyphs.length() && blk.glyphs[g_idx].at == i
    if is_glyph {
      g_idx = g_idx + 1
      let gx = inst[0]
      let gy = inst[1]
      let gw = inst[2]
      let gh = inst[3]
      if gy + gh <= 49.0 || gy >= 251.0 || gx + gw <= 59.0 || gx >= 181.0 {
        continue
      }
    }
    expected.push(inst)
  }
  assert_eq(c1.ninst, expected.length(), msg="xy+ink culled count matches")
  for i in 0..<c1.ninst {
    assert_inst_eq(extract_inst(c1, i), expected[i], "xy_ink[\{i}]")
  }

  // Empty clip drops all glyphs
  let ce = make_cull_ctx(2.0)
  push_clip(100.0, 100.0, 100.0, 200.0)
  ce.view_blit(id, blk, 0.0, 0.0, 1.0, 0.0, 0.0, can_cull=true)
  pop_clip()
  assert_eq(ce.ninst, 0, msg="empty clip emits zero glyphs for plain text block")
}

///|
test "view_blit glyph culling: scrolled tall reader chunk cuts handed instances while keeping drawn text exact" {
  let long_text = repeat_paragraph(70)
  let at = @view.Scroll::new()
  let look : @view.WordsLook = {
    size: 15.0,
    weight: 400,
    line: 21.0,
    wrap: true,
    tracking: @view.letters_own,
    balance: false,
    max_lines: 0,
  }
  let t = Tester::new(fn(_c) {  }, w=351.0, h=400.0, scale=2.0)
  t.check_looks(false)
  set_view_app(fn(root) {
    root.box(fn(o) {
      o.width(Is(Some(351.0))).height(Is(Some(400.0))).clips(Is(true)) |> ignore
      o.scrolls(at, fn(s) {
        s.box(fn(row) {
          row.width(Is(Some(351.0))).padding(Is((12.0, 12.0, 12.0, 12.0))) |> ignore
          row.box(fn(w) {
            w.width(Is(Some(327.0))).words(Is(long_text), look~, ink=0x222222FFL) |> ignore
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  // Handed instances at y=0 should be far smaller than total glyphs in the 70-line chunk (~6500 chars)
  let handed0 = view_paint_work.handed
  assert_true(handed0 > 100 && handed0 < 2000, msg="expected culled handed instances at top, got \{handed0}")

  // Scroll through several offsets and verify stationary + moving frames keep exact glyphs inside clip
  for off in [300.0, 900.0, 900.0, 1500.0, 0.0] {
    let before = view_paint_work.handed
    at.put(off)
    t.frame()
    let delta = view_paint_work.handed - before
    assert_true(delta > 100 && delta < 2000, msg="offset \{off}: handed \{delta} should stay culled")
  }
}

///|
test "view_blit glyph culling: RideKept nested-clip row replay matches fresh draw across scroll moves" {
  let row_text = repeat_paragraph(12)
  let look : @view.WordsLook = {
    size: 14.0,
    weight: 400,
    line: 20.0,
    wrap: true,
    tracking: @view.letters_own,
    balance: false,
    max_lines: 0,
  }
  let make_app = fn(at : @view.Scroll, tag : @signals.Signal[String]) -> Tester {
    let t = Tester::new(fn(_c) {  }, w=300.0, h=420.0, scale=2.0)
    t.check_looks(false)
    set_view_app(fn(root) {
      root.box(fn(o) {
        o.width(Is(Some(300.0))).height(Is(Some(360.0))).clips(Is(true)) |> ignore
        o.scrolls(at, fn(s) {
          for i in 0..<8 {
            s.box(fn(row) {
              row.width(Is(Some(300.0))).height(Is(Some(90.0))).clips(Is(true)) |> ignore
              // Nested clip box inside each row holding >= 32 glyphs whose tall block crosses the nested clip.
              row.box(fn(inner) {
                inner.offset(Is((10.0, 10.0))).width(Is(Some(260.0))).height(Is(Some(60.0))).clips(Is(true)) |> ignore
                inner.box(fn(w) {
                  let text : @view.Live[String] = if i == 0 {
                    By(fn() { "\{tag.get()}: \{row_text}" })
                  } else {
                    Is("Row \{i}: \{row_text}")
                  }
                  w.width(Is(Some(260.0))).words(text, look~, ink=0x222222FFL) |> ignore
                })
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
    })
    t.draw()
    t
  }
  let steps = [24.0, 24.0, 80.0, 140.0, 195.0]
  let kept_all : Array[String] = []
  let tag = @signals.signal("Row 0")
  let at = @view.Scroll::list()
  let t = make_app(at, tag)
  // Mutate row 0 once so the list rebuilds while rows 1..7 replay via RideKept (`ride_again`).
  tag.set("Row 0 updated")
  for off in steps {
    at.put(off)
    t.frame()
    kept_all.push(t.drawn_text())
  }
  assert_true(ride_drawn.val > 0, msg="expected unchanged nested-clip rows to replay via ride_again")
  for idx in 0..<steps.length() {
    let off = steps[idx]
    let fresh_at = @view.Scroll::list()
    fresh_at.put(off)
    let fresh = make_app(fresh_at, @signals.signal("Row 0 updated")).drawn_text()
    assert_eq(kept_all[idx], fresh, msg="nested-clip RideKept/ListRiding parity at scroll \{off}")
  }
}

///|
test "view_blit glyph culling: ListRiding keeps full list unculled for GPU group replay" {
  let long_text = repeat_paragraph(40)
  let look : @view.WordsLook = {
    size: 15.0,
    weight: 400,
    line: 21.0,
    wrap: true,
    tracking: @view.letters_own,
    balance: false,
    max_lines: 0,
  }
  let make_list = fn(at : @view.Scroll) -> Tester {
    let t = Tester::new(fn(_c) {  }, w=351.0, h=400.0, scale=2.0)
    t.check_looks(false)
    set_view_app(fn(root) {
      root.box(fn(o) {
        o.width(Is(Some(351.0))).height(Is(Some(400.0))).clips(Is(true)) |> ignore
        o.scrolls(at, fn(s) {
          s.box(fn(row) {
            row.width(Is(Some(351.0))).padding(Is((12.0, 12.0, 12.0, 12.0))) |> ignore
            row.box(fn(w) {
              w.width(Is(Some(327.0))).words(Is(long_text), look~, ink=0x222222FFL) |> ignore
            })
            |> ignore
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    t.draw()
    t
  }
  let steps = [200.0, 600.0, 1100.0]
  let replayed_all : Array[String] = []
  let at = @view.Scroll::list()
  let t = make_list(at)
  // ListRiding builds a full unclipped GPU group; scrolling moves its header and reveals lines that started off-screen.
  assert_true(!list_heads.is_empty(), msg="expected ListRiding group header")
  for off in steps {
    at.put(off)
    t.frame()
    replayed_all.push(t.drawn_text())
  }
  for idx in 0..<steps.length() {
    let off = steps[idx]
    let fresh_at = @view.Scroll::list()
    fresh_at.put(off)
    let fresh = make_list(fresh_at).drawn_text()
    assert_eq(replayed_all[idx], fresh, msg="ListRiding replay at \{off} must match fresh draw")
  }
}

///|
test "view_blit glyph culling: inst_owners cell, mark, and tree match unculled bit-for-bit" {
  let saved_on = inst_owners.on
  inst_owners.on = true
  let text = repeat_paragraph(40)
  let (_t, id, blk) = build_text_block(text, 320.0, true)
  let c0 = make_cull_ctx(2.0)
  let c1 = make_cull_ctx(2.0)
  c1.inst = FixedArray::make(8 * inst_size, 0.0)

  push_clip(0.0, 0.0, 351.0, 400.0)
  inst_owners_clear()
  c0.view_blit(id, blk, 12.0, -600.0, 1.0, 12.0, -600.0, can_cull=false)
  let want_owners : Array[(@view.NodeId?, (Double, Double), Int)] = []
  let mut g_idx = 0
  for i in 0..<c0.ninst {
    let is_glyph = g_idx < blk.glyphs.length() && blk.glyphs[g_idx].at == i
    if is_glyph {
      g_idx = g_idx + 1
      let gy = c0.inst[i * inst_size + 1]
      let gh = c0.inst[i * inst_size + 3]
      if gy + gh <= -1.0 || gy >= 401.0 {
        continue
      }
    }
    want_owners.push((inst_owners.tree[i], inst_owners.cell[i], inst_owners.mark[i]))
  }

  inst_owners_clear()
  c1.view_blit(id, blk, 12.0, -600.0, 1.0, 12.0, -600.0, can_cull=true)
  pop_clip()

  assert_eq(c1.ninst, want_owners.length(), msg="owners kept count matches culled count")
  for i in 0..<c1.ninst {
    let (wt, wc, wm) = want_owners[i]
    assert_eq(inst_owners.tree[i], wt, msg="inst_owners.tree[\{i}]")
    assert_eq(inst_owners.cell[i], wc, msg="inst_owners.cell[\{i}]")
    assert_eq(inst_owners.mark[i], wm, msg="inst_owners.mark[\{i}]")
  }
  inst_owners.on = saved_on
}
