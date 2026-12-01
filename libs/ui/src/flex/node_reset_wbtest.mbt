// Parity and field-completeness tests for `Style::reset` and `Node::reset`.

///|
fn same_num(a : Double, b : Double) -> Bool {
  (a != a && b != b) || a == b
}

///|
test "Node::reset and Style::reset restore every field to Node::new defaults while reusing buffers" {
  let fresh = Node::new()
  let n = Node::new()
  let child = Node::new()
  child.style.set_width(Pt(40.0))
  child.style.set_height(Pt(20.0))
  child.style.set_gone_empty(true)
  n.add(child)

  // Dirty every Style field away from its default.
  let s = n.style
  s.display = DisplayNone
  s.position = Absolute
  s.direction = RowReverse
  s.wrap = WrapReverse
  s.justify = SpaceEvenly
  s.align_items = FirstLineCenter
  s.align_self = Center
  s.align_content = SpaceAround
  s.grow = 2.0
  s.shrink = 3.0
  s.aspect = 1.5
  s.set_box_sizing(ContentBox)
  s.overflow = Scroll
  s.drop = 2
  s.fits = true
  s.one_of = true
  s.fit_need = 42.0
  s.fit_whole = true
  s.cut_least = 36.0
  s.soft_min = 18.0
  s.stretch_past_max = true
  s.min_held = true
  s.wrap_least = true
  s.content_share = 0.5
  s.come_from = 10.0
  s.come_to = 1.0
  s.come_at = 100.0
  s.come_now = 150.0
  s.come_ends = 300.0
  s.come_k = 0.4
  s.come_v = 0.25
  s.come_goal = 80.0
  s.come_whole = 80.0
  s.come_plan = 80.0
  s.come_turn = Some({
    v: 0.1,
    far: 50.0,
    ends: 300.0,
    t1: 40.0,
    s: 1.0,
    a: 0.2,
    dur: 200.0,
    w: 0.03,
    curtain: None,
  })
  s.come_group = Some({
    at: 100.0,
    members: [],
    set: true,
    v: 0.0,
    d: 80.0,
    s: 1.0,
    t1: 40.0,
    a: 0.2,
    w: 0.03,
    dur: 200.0,
    spec: None,
  })
  s.come_fill = true
  s.come_across = true
  s.come_spec = Some((200.0, fn(t) { t }))
  s.come_foot = true
  s.come_grid = 2.0
  s.set_gone_empty(true)
  s.structural = true
  s.rows_grid = 2.0
  s.set_basis(Pt(50.0))
  s.set_width(Pct(80.0))
  s.set_height(Within(120.0))
  s.set_min_width(Pt(10.0))
  s.set_min_height(Pt(12.0))
  s.set_max_width(Pt(200.0))
  s.set_max_height(Pt(220.0))
  s.set_margin_left(Auto)
  s.set_margin_top(Pt(4.0))
  s.set_margin_right(Pct(5.0))
  s.set_margin_bottom(Pt(6.0))
  s.set_padding_left(Pt(7.0))
  s.set_padding_top(Pt(8.0))
  s.set_padding_right(Pt(9.0))
  s.set_padding_bottom(Pt(10.0))
  s.set_border_left(Pt(1.0))
  s.set_border_top(Pt(2.0))
  s.set_border_right(Pt(3.0))
  s.set_border_bottom(Pt(4.0))
  s.set_inset_left(Pt(5.0))
  s.set_inset_top(Pct(10.0))
  s.set_inset_right(Pt(6.0))
  s.set_inset_bottom(Pt(7.0))
  s.set_gap_row(Pt(11.0))
  s.set_gap_col(Pt(12.0))

  // Also exercise compute(reuse=true, grid=2.0) on a normal row to populate cache, box_memo, pre, p_ok, laid_gen.
  let row = Node::new()
  row.style.direction = Row
  let leaf = Node::new()
  leaf.style.set_width(Pt(60.0))
  leaf.style.set_height(Pt(30.0))
  row.add(leaf)
  compute(row, width=300.0, height=undef, round=false, reuse=true, grid=2.0)
  let had_box_memo = row.box_memo is Some(_)
  assert_true(had_box_memo)
  assert_true(row.p_ok)
  assert_true(row.laid_gen >= 0)

  // Dirty extra Node fields on `n` and reset both `n` and `row`.
  n.measure = Some(fn(_, _, _, _) { (10.0, 10.0) })
  n.left = 11.0
  n.top = 22.0
  n.width = 33.0
  n.height = 44.0
  n.line = -1
  n.pre_gen = 9
  n.cache_n = 8
  n.cache_gen = 9
  n.box_cbw = 100.0
  n.box_cbh = 200.0
  n.box_ver = s.ver
  n.dirty = false
  n.p_ok = true
  n.room = true
  n.p_kw = 50.0
  n.p_kh = 60.0
  n.p_cbw = 70.0
  n.p_cbh = 80.0
  n.p_w = 50.0
  n.p_h = 60.0
  n.laid_gen = 9
  n.skip_gen = 9
  n.hidden_gen = 9
  n.holds_gone = true
  n.first_baseline = 12.0
  n.first_line_mid = 8.0

  n.reset()
  row.reset()

  // Verify `row` kept its `box_memo` allocation while invalidating `laid_grid` and `box_ver`.
  assert_true(row.box_memo is Some(_))
  assert_true(same_num(row.box_memo.unwrap().laid_grid, undef))
  assert_eq(row.box_ver, -1)
  assert_true(row.box_ver != row.style.ver)

  // Verify every Style field on `n` equals `fresh.style`.
  let fs = fresh.style
  assert_true(s.display == fs.display)
  assert_true(s.position == fs.position)
  assert_true(s.direction == fs.direction)
  assert_true(s.wrap == fs.wrap)
  assert_true(s.justify == fs.justify)
  assert_true(s.align_items == fs.align_items)
  assert_true(s.align_self == fs.align_self)
  assert_true(s.align_content == fs.align_content)
  assert_eq(s.grow, fs.grow)
  assert_eq(s.shrink, fs.shrink)
  assert_eq(s.aspect, fs.aspect)
  assert_true(s.get_box_sizing() == fs.get_box_sizing())
  assert_true(s.overflow == fs.overflow)
  assert_eq(s.drop, fs.drop)
  assert_eq(s.fits, fs.fits)
  assert_eq(s.one_of, fs.one_of)
  assert_true(same_num(s.fit_need, fs.fit_need))
  assert_eq(s.fit_whole, fs.fit_whole)
  assert_true(same_num(s.cut_least, fs.cut_least))
  assert_true(same_num(s.soft_min, fs.soft_min))
  assert_eq(s.stretch_past_max, fs.stretch_past_max)
  assert_eq(s.min_held, fs.min_held)
  assert_eq(s.wrap_least, fs.wrap_least)
  assert_true(same_num(s.content_share, fs.content_share))
  assert_true(same_num(s.come_from, fs.come_from))
  assert_true(same_num(s.come_to, fs.come_to))
  assert_true(same_num(s.come_at, fs.come_at))
  assert_true(same_num(s.come_now, fs.come_now))
  assert_true(same_num(s.come_ends, fs.come_ends))
  assert_eq(s.come_k, fs.come_k)
  assert_eq(s.come_v, fs.come_v)
  assert_true(same_num(s.come_goal, fs.come_goal))
  assert_true(same_num(s.come_whole, fs.come_whole))
  assert_true(same_num(s.come_plan, fs.come_plan))
  assert_true(s.come_turn is None)
  assert_true(s.come_group is None)
  assert_eq(s.come_fill, fs.come_fill)
  assert_eq(s.come_across, fs.come_across)
  assert_true(s.come_spec is None)
  assert_eq(s.come_foot, fs.come_foot)
  assert_eq(s.come_grid, fs.come_grid)
  assert_eq(s.gone_empty, fs.gone_empty)
  assert_eq(s.structural, fs.structural)
  assert_eq(s.rows_grid, fs.rows_grid)
  assert_true(s.get_basis() == fs.get_basis())
  assert_true(s.get_width() == fs.get_width())
  assert_true(s.get_height() == fs.get_height())
  assert_true(s.get_min_width() == fs.get_min_width())
  assert_true(s.get_min_height() == fs.get_min_height())
  assert_true(s.get_max_width() == fs.get_max_width())
  assert_true(s.get_max_height() == fs.get_max_height())
  assert_true(s.get_margin_left() == fs.get_margin_left())
  assert_true(s.get_margin_top() == fs.get_margin_top())
  assert_true(s.get_margin_right() == fs.get_margin_right())
  assert_true(s.get_margin_bottom() == fs.get_margin_bottom())
  assert_true(s.get_padding_left() == fs.get_padding_left())
  assert_true(s.get_padding_top() == fs.get_padding_top())
  assert_true(s.get_padding_right() == fs.get_padding_right())
  assert_true(s.get_padding_bottom() == fs.get_padding_bottom())
  assert_true(s.get_border_left() == fs.get_border_left())
  assert_true(s.get_border_top() == fs.get_border_top())
  assert_true(s.get_border_right() == fs.get_border_right())
  assert_true(s.get_border_bottom() == fs.get_border_bottom())
  assert_true(s.get_inset_left() == fs.get_inset_left())
  assert_true(s.get_inset_top() == fs.get_inset_top())
  assert_true(s.get_inset_right() == fs.get_inset_right())
  assert_true(s.get_inset_bottom() == fs.get_inset_bottom())
  assert_true(s.get_gap_row() == fs.get_gap_row())
  assert_true(s.get_gap_col() == fs.get_gap_col())

  // Verify every Node field on `n` equals `fresh`.
  assert_eq(n.children.length(), 0)
  assert_true(n.measure is None)
  assert_eq(n.left, fresh.left)
  assert_eq(n.top, fresh.top)
  assert_eq(n.width, fresh.width)
  assert_eq(n.height, fresh.height)
  assert_eq(n.line, fresh.line)
  assert_eq(n.pre_gen, fresh.pre_gen)
  assert_eq(n.cache_n, fresh.cache_n)
  assert_eq(n.cache_gen, fresh.cache_gen)
  assert_eq(n.box_cbw, fresh.box_cbw)
  assert_eq(n.box_cbh, fresh.box_cbh)
  assert_eq(n.box_ver, fresh.box_ver)
  assert_eq(n.dirty, fresh.dirty)
  assert_eq(n.p_ok, fresh.p_ok)
  assert_eq(n.room, fresh.room)
  assert_eq(n.p_kw, fresh.p_kw)
  assert_eq(n.p_kh, fresh.p_kh)
  assert_eq(n.p_cbw, fresh.p_cbw)
  assert_eq(n.p_cbh, fresh.p_cbh)
  assert_eq(n.p_w, fresh.p_w)
  assert_eq(n.p_h, fresh.p_h)
  assert_eq(n.laid_gen, fresh.laid_gen)
  assert_eq(n.skip_gen, fresh.skip_gen)
  assert_eq(n.hidden_gen, fresh.hidden_gen)
  assert_eq(n.holds_gone, fresh.holds_gone)
  assert_true(same_num(n.first_baseline, fresh.first_baseline))
  assert_true(same_num(n.first_line_mid, fresh.first_line_mid))

  // Reuse `row` as a brand-new column with a different layout and compare to a fresh Node.
  let c1 = Node::new()
  c1.style.set_width(Pt(80.0))
  c1.style.set_height(Pt(25.0))
  row.add(c1)
  compute(row, width=200.0, height=undef, round=false, reuse=true, grid=0.0)

  let fresh_col = Node::new()
  let c2 = Node::new()
  c2.style.set_width(Pt(80.0))
  c2.style.set_height(Pt(25.0))
  fresh_col.add(c2)
  compute(fresh_col, width=200.0, height=undef, round=false, reuse=true, grid=0.0)

  assert_eq(row.width, fresh_col.width)
  assert_eq(row.height, fresh_col.height)
  assert_eq(c1.left, c2.left)
  assert_eq(c1.top, c2.top)
  assert_eq(c1.width, c2.width)
  assert_eq(c1.height, c2.height)
}
