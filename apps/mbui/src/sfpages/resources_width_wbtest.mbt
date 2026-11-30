// Resource monitor process table and station overview width stability (`resources.mbt`, `resources_node.mbt`):
// live CPU / memory / network / disk rate polls stay column-aligned without jittering column widths or flipping
// stacked/share/beside breakpoints, narrow 360pt phone windows at 1.3x+ never overflow their 336pt page block,
// and genuine outliers still widen cleanly via `dmax`.

///|
/// Proportional ASCII advances (U+0020..U+007E, matching `squeeze_said_wbtest.mbt` `real_latin` / `real_latin_bold`)
/// so width tests exercise real glyph disparities (`M > G > K`, bold > regular, digit > `.`) instead of 0.5em FakeHost.
let rs_real_latin : FixedArray[Double] = [
  0.350, 0.350, 0.474, 0.633, 0.642, 0.982, 0.700, 0.350, 0.365, 0.365, 0.501, 0.662, 0.350, 0.460, 0.350, 0.413, 0.631,
  0.600, 0.610, 0.618, 0.646, 0.608, 0.620, 0.600, 0.619, 0.620, 0.350, 0.350, 0.662, 0.662, 0.662, 0.600, 1.015, 0.690,
  0.667, 0.730, 0.728, 0.667, 0.611, 0.778, 0.743, 0.304, 0.571, 0.672, 0.565, 0.903, 0.753, 0.778, 0.667, 0.778, 0.722,
  0.667, 0.646, 0.744, 0.690, 0.985, 0.682, 0.679, 0.629, 0.365, 0.411, 0.365, 0.604, 0.559, 0.606, 0.575, 0.618, 0.571,
  0.620, 0.583, 0.370, 0.613, 0.607, 0.275, 0.301, 0.552, 0.284, 0.926, 0.610, 0.606, 0.620, 0.620, 0.430, 0.528, 0.377,
  0.607, 0.562, 0.818, 0.546, 0.562, 0.552, 0.426, 0.350, 0.426, 0.680,
]

///|
let rs_real_latin_bold : FixedArray[Double] = [
  0.350, 0.350, 0.551, 0.649, 0.655, 1.016, 0.722, 0.350, 0.382, 0.382, 0.559, 0.679, 0.350, 0.468, 0.350, 0.388, 0.674,
  0.600, 0.629, 0.646, 0.676, 0.639, 0.652, 0.600, 0.651, 0.652, 0.350, 0.350, 0.679, 0.679, 0.679, 0.611, 1.016, 0.747,
  0.722, 0.740, 0.728, 0.667, 0.611, 0.778, 0.747, 0.304, 0.584, 0.722, 0.611, 0.932, 0.762, 0.778, 0.667, 0.778, 0.722,
  0.667, 0.667, 0.732, 0.747, 1.038, 0.738, 0.731, 0.664, 0.382, 0.422, 0.382, 0.647, 0.576, 0.500, 0.581, 0.630, 0.588,
  0.630, 0.596, 0.398, 0.632, 0.623, 0.278, 0.301, 0.580, 0.278, 0.913, 0.623, 0.613, 0.630, 0.630, 0.430, 0.560, 0.366,
  0.623, 0.600, 0.850, 0.580, 0.602, 0.573, 0.469, 0.372, 0.469, 0.679,
]

///|
fn rs_test_use(cpu : String, mem : String, net : String, disk : String) -> Json {
  Json::object({
    "cpu": Json::number(10.0),
    "memory": Json::number(100.0),
    "net": Json::number(10.0),
    "disk": Json::number(10.0),
    "cpuText": Json::string(cpu),
    "memoryText": Json::string(mem),
    "netText": Json::string(net),
    "diskText": Json::string(disk),
  })
}

///|
fn rs_test_group(cpu : String, mem : String, net : String, disk : String) -> Json {
  let u = rs_test_use(cpu, mem, net, disk)
  Json::object({
    "key": Json::string("st/chat1"),
    "kind": Json::string("chats"),
    "title": Json::string("Build runner"),
    "kindText": Json::string("对话"),
    "use": u,
    "processes": Json::array([
      Json::object({
        "key": Json::string("st/101"),
        "pid": Json::number(101.0),
        "name": Json::string("node"),
        "endable": Json::boolean(false),
        "use": u,
      }),
    ]),
  })
}

///|
fn rs_set_test_words(en : Bool) -> Unit {
  @sf.set_words(fn(key, args) {
    match (en, key) {
      (false, "web-main.resources.column.name") => "名称"
      (false, "web-main.resources.column.process") => "进程"
      (false, "web-main.resources.column.whose") => "所属"
      (false, "web-main.resources.column.cpu") => "CPU"
      (false, "web-main.resources.column.memory") => "内存"
      (false, "web-main.resources.column.net") => "网络"
      (false, "web-main.resources.column.disk") => "磁盘"
      (false, "web-pages.stations.uses") => args.get(0).map(fn(a) { a.1 }).unwrap_or("still.fail") + " 占用"
      (true, "web-main.resources.column.name") => "Name"
      (true, "web-main.resources.column.process") => "Process"
      (true, "web-main.resources.column.whose") => "Owner"
      (true, "web-main.resources.column.cpu") => "CPU"
      (true, "web-main.resources.column.memory") => "Memory"
      (true, "web-main.resources.column.net") => "Network"
      (true, "web-main.resources.column.disk") => "Disk"
      (true, "web-pages.stations.uses") => args.get(0).map(fn(a) { a.1 }).unwrap_or("still.fail") + " usage"
      (_, _) => key
    }
  })
}

///|
test "rs_layout_of keeps widths, stacked, and share invariant across live polls including 100.0%, 1024 MB, 10.00 GB under real proportional Latin metrics" {
  let polls : Array[(String, String, String, String)] = [
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
    ("12.8%", "412 MB", "84 KB/s", "4.2 KB/s"),
    ("99.9%", "1000 MB", "1023 KB/s", "18 MB/s"),
    ("100.0%", "1024 MB", "1024 MB/s", "999 MB/s"),
    ("999%", "10.00 GB", "1024 MB/s", "1024 MB/s"),
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
  ]
  let t = @ui.Tester::new(fn(_c) {  }, w=800.0, h=400.0, platform=0)
  t.latin_advances(rs_real_latin, rs_real_latin_bold)
  for en in [false, true] {
    rs_set_test_words(en)
    for scale in [1.0, 1.3] {
      let sz = 12.0 * scale
      for room in [720.0, 480.0] {
        for by in ["cpu", "memory", "net", "disk"] {
          for names in [1, 2] {
            let first_rows = [(Some(rs_test_use(polls[0].0, polls[0].1, polls[0].2, polls[0].3)), true)]
            let base = rs_layout_of(room, sz, sz, first_rows, rs_columns, by, names)
            for p in polls {
              let rows = [(Some(rs_test_use(p.0, p.1, p.2, p.3)), true)]
              let cur = rs_layout_of(room, sz, sz, rows, rs_columns, by, names)
              assert_eq(
                (cur.widths, cur.stacked, cur.share),
                (base.widths, base.stacked, base.share),
                msg="en=\{en} scale=\{scale} room=\{room} by=\{by} names=\{names} poll=\{Repr(p)}",
              )
            }
          }
        }
      }
    }
  }
  // Narrow 360pt/390pt phone page blocks (336pt / 358pt) at narrow Meta 13pt (1.0x) count share_w in the floor
  // budget so floors shrink before dropping the sorted column's share bar: 336pt keeps share == true on the sample
  // phone rows (matching main) and never overflows, 358pt keeps both share == true and invariant widths across
  // normal phone polls, and 1.3x (16.9pt) floors also never overflow 336pt.
  let phone336_polls : Array[(String, String, String, String)] = [
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
    ("25.9%", "59 MB", "0 B/s", "2.9 MB/s"),
    ("14.1%", "980 MB", "56 KB/s", "13 KB/s"),
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
  ]
  let phone358_polls : Array[(String, String, String, String)] = [
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
    ("25.9%", "59 MB", "0 B/s", "2.9 MB/s"),
    ("12.8%", "412 MB", "84 KB/s", "4.2 KB/s"),
    ("14.1%", "980 MB", "56 KB/s", "13 KB/s"),
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
  ]
  for en in [false, true] {
    rs_set_test_words(en)
    for by in ["cpu", "memory", "net", "disk"] {
      let base336 = rs_layout_of(336.0, 13.0, 13.0, [(Some(rs_test_use(phone336_polls[0].0, phone336_polls[0].1, phone336_polls[0].2, phone336_polls[0].3)), true)], rs_columns, by, 1)
      assert_true(base336.share, msg="en=\{en} by=\{by}: 336pt phone block at 1.0x must keep share bar")
      let total1x = base336.widths.fold(init=0.0, fn(s, w) { s + w }) + @ui.Space::S8.px()
      assert_true(total1x <= 336.01, msg="en=\{en} by=\{by}: 1.0x floor sum \{total1x} overflowed 336pt phone block")
      for p in phone336_polls {
        let cur = rs_layout_of(336.0, 13.0, 13.0, [(Some(rs_test_use(p.0, p.1, p.2, p.3)), true)], rs_columns, by, 1)
        if !en {
          assert_true(cur.share, msg="336pt phone en=\{en} by=\{by} poll=\{Repr(p)}: share bar dropped")
        }
        let tot = cur.widths.fold(init=0.0, fn(s, w) { s + w }) + @ui.Space::S8.px()
        assert_true(tot <= 336.01, msg="336pt phone en=\{en} by=\{by} poll=\{Repr(p)}: overflowed 336pt (\{tot})")
      }
      // On a 390pt phone page block (358pt), all sample phone polls keep share == true and Chinese stays invariant.
      let base358 = rs_layout_of(358.0, 13.0, 13.0, [(Some(rs_test_use(phone358_polls[0].0, phone358_polls[0].1, phone358_polls[0].2, phone358_polls[0].3)), true)], rs_columns, by, 1)
      assert_true(base358.share, msg="en=\{en} by=\{by}: 358pt phone block at 1.0x must keep share bar")
      for p in phone358_polls {
        let cur = rs_layout_of(358.0, 13.0, 13.0, [(Some(rs_test_use(p.0, p.1, p.2, p.3)), true)], rs_columns, by, 1)
        assert_true(cur.share, msg="358pt phone en=\{en} by=\{by} poll=\{Repr(p)}: share bar dropped")
        if !en {
          assert_eq(
            (cur.widths, cur.stacked, cur.share),
            (base358.widths, base358.stacked, base358.share),
            msg="358pt phone en=\{en} by=\{by} poll=\{Repr(p)}",
          )
        }
      }
      let lay13x = rs_layout_of(336.0, 16.9, 16.9, [(Some(rs_test_use("0%", "3.1 MB", "0 B/s", "0 B/s")), true)], rs_columns, by, 1)
      let total13x = lay13x.widths.fold(init=0.0, fn(s, w) { s + w }) + @ui.Space::S8.px()
      assert_true(total13x <= 336.01, msg="en=\{en} by=\{by}: 1.3x floor sum \{total13x} overflowed 336pt phone block")
    }
  }
  // Outlier rows beyond typical floors still widen their column via dmax so nothing clips
  rs_set_test_words(false)
  let base = rs_layout_of(720.0, 12.0, 12.0, [(Some(rs_test_use("0%", "3.1 MB", "0 B/s", "0 B/s")), true)], rs_columns, "cpu", 1)
  let outlier = rs_layout_of(720.0, 12.0, 12.0, [(Some(rs_test_use("12400%", "12800 GB", "0 B/s", "0 B/s")), true)], rs_columns, "cpu", 1)
  assert_true(outlier.widths[0] > base.widths[0], msg="outlier cpu column should widen: \{outlier.widths[0]} vs \{base.widths[0]}")
  assert_true(outlier.widths[1] > base.widths[1], msg="outlier memory column should widen: \{outlier.widths[1]} vs \{base.widths[1]}")
}

///|
test "rs_table_node keeps rendered column headers fixed on desktop and fits 336pt phone block at 1.3x without squeeze faults" {
  assert_eq(@ui.style_tabular(rs_tile_value), Some(true))
  assert_eq(@ui.style_tabular(rs_tile_sub), Some(true))
  let samples : Array[(String, String, String, String)] = [
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
    ("12.8%", "412 MB", "84 KB/s", "4.2 KB/s"),
    ("100.0%", "1024 MB", "1024 MB/s", "999 MB/s"),
    ("999%", "10.00 GB", "1024 MB/s", "1024 MB/s"),
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
  ]
  let phone_samples : Array[(String, String, String, String)] = [
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
    ("25.9%", "59 MB", "0 B/s", "2.9 MB/s"),
    ("12.8%", "412 MB", "84 KB/s", "4.2 KB/s"),
    ("14.1%", "980 MB", "56 KB/s", "13 KB/s"),
    ("0%", "3.1 MB", "0 B/s", "0 B/s"),
  ]
  for each in [
    (false, 0, 720.0, 1.0, samples, true),
    (false, 0, 720.0, 1.3, samples, true),
    (true, 0, 720.0, 1.3, samples, true),
    (false, 2, 420.0, 1.0, samples, true),
    (false, 2, 358.0, 1.0, phone_samples, true),
    (true, 2, 358.0, 1.0, phone_samples, false),
    (false, 2, 336.0, 1.0, phone_samples, false),
    (true, 2, 336.0, 1.0, phone_samples, false),
    (false, 2, 336.0, 1.3, [samples[0]], false),
    (true, 2, 336.0, 1.3, [samples[0]], false),
  ] {
    let (en, platform, w, scale, ticks, check_fixed) = each
    rs_set_test_words(en)
    rs_shown.clear()
    let groups = @signals.signal([rs_test_group(ticks[0].0, ticks[0].1, ticks[0].2, ticks[0].3)])
    let t = @ui.Tester::new(fn(_c) {  }, w=800.0, h=400.0, platform~)
    t.check_looks(false)
    t.latin_advances(rs_real_latin, rs_real_latin_bold)
    t.set_font_scale(scale)
    let core = @sfbase.settings_core(files_src(), rig_workspace)
    @ui.set_view_app(fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      root.box(fn(box) {
        box.width(Is(Some(w))) |> ignore
        rs_table_node(box, core, "st", fn() { groups.get() }, fn() { rs_columns }, false)
      })
      |> ignore
    })
    t.draw()
    let heads = if en { ["CPU ↓", "Memory", "Network", "Disk"] } else { ["CPU ↓", "内存", "网络", "磁盘"] }
    let head_rects = fn() { heads.map(fn(h) { (h, t.rect_of(h).unwrap()) }) }
    let h0 = head_rects()
    for s in ticks {
      groups.set([rs_test_group(s.0, s.1, s.2, s.3)])
      t.draw()
      assert_true(t.find(s.2) is Some(_), msg="en=\{en} platform=\{platform} scale=\{scale} w=\{w}: net \{s.2} missing")
      if check_fixed {
        let h = head_rects()
        for i in 0..<h0.length() {
          let (label, r0) = h0[i]
          let (_, r) = h[i]
          assert_true(
            (r.0 - r0.0).abs() < 0.01 && (r.2 - r0.2).abs() < 0.01,
            msg="en=\{en} scale=\{scale} w=\{w} \{label} shifted from (\{r0.0}, \{r0.2}) to (\{r.0}, \{r.2})",
          )
        }
      }
      assert_eq(t.audit(), [], msg="en=\{en} platform=\{platform} scale=\{scale} w=\{w} sample=\{Repr(s)}")
      assert_eq(t.fixed_outgrown(), [], msg="en=\{en} platform=\{platform} scale=\{scale} w=\{w} sample=\{Repr(s)}")
      assert_eq(t.squeeze_faults(), [], msg="en=\{en} platform=\{platform} scale=\{scale} w=\{w} sample=\{Repr(s)}")
      assert_eq(t.words_over_now(), [], msg="en=\{en} platform=\{platform} scale=\{scale} w=\{w} sample=\{Repr(s)}")
    }
    t.set_font_scale(1.0)
  }
}

///|
test "station_uses_node keeps metric positions steady and avoids wrapping onto a 3rd line on 390pt phones" {
  let samples : Array[(String, String, String)] = [
    ("0%", "3.1 MB", "0 B/s"),
    ("12.8%", "412 MB", "84 KB/s"),
    ("100.0%", "1024 MB", "1024 MB/s"),
    ("999%", "10.00 GB", "18 MB/s"),
    ("0%", "3.1 MB", "0 B/s"),
  ]
  let phone_samples : Array[(String, String, String)] = [
    ("0%", "3.1 MB", "0 B/s"),
    ("20.5%", "508 MB", "1.6 KB/s"),
    ("12.8%", "412 MB", "84 KB/s"),
    ("0%", "3.1 MB", "0 B/s"),
  ]
  for each in [
    (false, 420.0, 0, 1.0, samples, false),
    (true, 460.0, 0, 1.3, samples, false),
    (false, 326.0, 2, 1.0, phone_samples, true),
    (true, 360.0, 2, 1.0, phone_samples, true),
  ] {
    let (en, w, platform, scale, ticks, single_line) = each
    rs_set_test_words(en)
    let make_uv = fn(cpu : String, mem : String, net : String) -> Json {
      Json::object({
        "net": Json::boolean(true),
        "use": rs_test_use(cpu, mem, net, "0 B/s"),
      })
    }
    let live = @signals.signal(make_uv(ticks[0].0, ticks[0].1, ticks[0].2))
    let t = @ui.Tester::new(fn(_c) {  }, w=600.0, h=200.0, platform~)
    t.check_looks(false)
    t.latin_advances(rs_real_latin, rs_real_latin_bold)
    t.set_font_scale(scale)
    @ui.set_view_app(fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      root.box(fn(box) {
        box.width(Is(Some(w))) |> ignore
        station_uses_node(box, fn() { Some(live.get()) }, fn() {  })
      })
      |> ignore
    })
    t.draw()
    let mem_prefix = if en { "Memory " } else { "内存 " }
    let net_prefix = if en { "Network " } else { "网络 " }
    let c0 = t.rect_of("CPU " + ticks[0].0).unwrap()
    let m0 = t.rect_of(mem_prefix + ticks[0].1).unwrap()
    let n0 = t.rect_of(net_prefix + ticks[0].2).unwrap()
    if single_line {
      assert_true(
        (m0.1 - c0.1).abs() < 0.01 && (n0.1 - c0.1).abs() < 0.01,
        msg="en=\{en} w=\{w}: phone figures wrapped onto multiple lines: cpu_y=\{c0.1} mem_y=\{m0.1} net_y=\{n0.1}",
      )
    }
    for s in ticks {
      live.set(make_uv(s.0, s.1, s.2))
      t.draw()
      let c = t.rect_of("CPU " + s.0).unwrap()
      let m = t.rect_of(mem_prefix + s.1).unwrap()
      let n = t.rect_of(net_prefix + s.2).unwrap()
      if single_line {
        assert_true(
          (m.1 - c.1).abs() < 0.01 && (n.1 - c.1).abs() < 0.01,
          msg="en=\{en} w=\{w} sample=\{Repr(s)}: phone figures wrapped: cpu_y=\{c.1} mem_y=\{m.1} net_y=\{n.1}",
        )
      }
      assert_true(
        (m.0 - m0.0).abs() < 0.01 && (m.1 - m0.1).abs() < 0.01,
        msg="en=\{en} w=\{w} scale=\{scale}: memory shifted from (\{m0.0}, \{m0.1}) to (\{m.0}, \{m.1})",
      )
      assert_true(
        (n.0 - n0.0).abs() < 0.01 && (n.1 - n0.1).abs() < 0.01,
        msg="en=\{en} w=\{w} scale=\{scale}: network shifted from (\{n0.0}, \{n0.1}) to (\{n.0}, \{n.1})",
      )
      assert_eq(t.audit(), [], msg="en=\{en} w=\{w} scale=\{scale}")
      assert_eq(t.fixed_outgrown(), [], msg="en=\{en} w=\{w} scale=\{scale}")
    }
    t.set_font_scale(1.0)
  }
}
