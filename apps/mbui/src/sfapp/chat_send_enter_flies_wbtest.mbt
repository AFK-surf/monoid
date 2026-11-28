// A chat's page made with its inside nodes (sfbase's chat_page_nodes on): words sent with Enter fly to their bubble
// from where they were typed, as words sent with the send button do (the user, 2026-11-17: 「chat 新架构大屏发消息没有
// 动效」: Enter sent as the composer's old view was built, where nothing batches what is set, and where the words stood
// was said after their row was in the list, its bubble made first and come in at its place; now where they stood is
// part of what is sent, sent_local's `from`, kept before the row is in the list). On 大屏 and 中屏, where Enter sends.

///|
let csef_words : String = "发布前再看一眼签名"

///|
/// Where the sent words are drawn a quarter of their way after they are sent with `send`, and where they rest (their
/// left edges: they go across first, from where they were typed at the field's start to the column's other side).
fn csef_way(screen : (String, Double, Double, Int), send : (@ui.Tester) -> Unit) -> (Double, Double) {
  let (name, w, h, platform) = screen
  new_run()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
  nav_rested(t)
  files_page_over(t, w, h)
  t.run_for(@ui.move_most_ms)
  guard composer_field(t) is Some((fx, fy, fw, fh)) else { @halt.saying("\{name}: no composer's field") }
  t.tap(fx + fw / 2.0, fy + fh / 2.0)
  t.type_text(csef_words)
  send(t)
  t.run_for(@sfbase.flight_desk_ms * 0.25)
  guard t.rect_of(csef_words) is Some((early, _, _, _)) else { @halt.saying("\{name}: the words not seen on their way") }
  t.run_for(@sfbase.flight_desk_ms * 2.0)
  guard t.rect_of(csef_words) is Some((rest_x, _, _, _)) else { @halt.saying("\{name}: the words not in the list") }
  (early, rest_x)
}

///|
test "words sent with Enter fly from the field as with the send button" {
  let screens : Array[(String, Double, Double, Int)] = [("大屏", 1280.0, 800.0, 0), ("中屏", 900.0, 760.0, 0)]
  for screen in screens {
    let (by_button, rest_b) = csef_way(screen, fn(t) { tap_send(t) })
    let (by_enter, rest_e) = csef_way(screen, fn(t) { t.key(@ui.key_code_enter) })
    let name = screen.0
    // (a quarter of the way: still well left of where they rest, flying across from the field, either way)
    assert_true(rest_b - by_button > 40.0, msg="\{name} button: at \{by_button}, resting at \{rest_b}")
    assert_true(rest_e - by_enter > 40.0, msg="\{name} Enter: at \{by_enter}, resting at \{rest_e}")
  }
}

///|
test "sent liquid glass bubble (kind==6) animates x and alpha across flight and lands cleanly" {
  new_run()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  nav_rested(t)
  files_page_over(t, 1280.0, 800.0)
  t.run_for(@ui.move_most_ms)
  guard composer_field(t) is Some((fx, fy, fw, fh)) else { @halt.saying("no composer field") }
  t.tap(fx + fw / 2.0, fy + fh / 2.0)
  t.type_text(csef_words)
  let bottom_outgoing_bubble = fn(insts : Array[Array[Double]]) -> (Double, Double, Double)? {
    let mut best : (Double, Double, Double)? = None
    for inst in insts {
      if inst.length() > 23 && inst[5] == 6.0 && inst[23] == -1.0 {
        match best {
          None => best = Some((inst[0], inst[1], inst[15]))
          Some((_, by, _)) => if inst[1] > by { best = Some((inst[0], inst[1], inst[15])) }
        }
      }
    }
    best
  }
  let before_y = match bottom_outgoing_bubble(t.drawn_instances()) {
    Some((_, by, _)) => by
    None => -1000.0
  }
  t.key(@ui.key_code_enter)
  t.run_for(@sfbase.flight_desk_ms * 0.15)
  let early_w = t.rect_of(csef_words).unwrap().0
  let early_insts = t.drawn_instances()
  t.run_for(@sfbase.flight_desk_ms * 0.63)
  let mid_w = t.rect_of(csef_words).unwrap().0
  let mid_insts = t.drawn_instances()
  t.run_for(@sfbase.flight_desk_ms * 2.0)
  let landed_w = t.rect_of(csef_words).unwrap().0
  let find_new_bubble = fn(insts : Array[Array[Double]]) -> (Double, Double)? {
    match bottom_outgoing_bubble(insts) {
      Some((bx, by, ba)) if by > before_y + 20.0 => Some((bx, ba))
      _ => None
    }
  }
  let early_b = find_new_bubble(early_insts)
  let mid_b = find_new_bubble(mid_insts)
  let landed_b = find_new_bubble(t.drawn_instances())
  // Words travel smoothly across flight (never stuck at origin)
  assert_true(early_w < mid_w && mid_w < landed_w, msg="words must advance across flight: \{early_w} -> \{mid_w} -> \{landed_w}")
  // Early takeoff: bare flight has not materialized kind==6 bubble yet (no solid ghost at t=0.15)
  match early_b {
    Some((_, ea)) => assert_true(ea < 0.05, msg="early kind==6 bubble must not show opaque ghost: \{ea}")
    None => ()
  }
  // Mid flight (t=0.78): kind==6 bubble fades in smoothly at destination; landed: reaches full alpha=1.0
  guard (mid_b, landed_b) is (Some((mx, ma)), Some((lx, la))) else {
    @halt.saying("missing kind==6 bubble in mid/landed flight: mid=\{Repr(mid_b)} landed=\{Repr(landed_b)}")
  }
  assert_true((mx - lx).abs() < 4.0, msg="bare flight bubble must materialize at destination x: \{mx} vs \{lx}")
  assert_true(ma > 0.05 && ma < 0.99, msg="mid kind==6 bubble alpha must ramp smoothly, got \{ma}")
  assert_true(la >= 0.99, msg="landed kind==6 bubble alpha must reach 1.0, got \{la}")
}

///|
test "embedded quote send launches reply words from composer field height without card offset" {
  new_run()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  nav_rested(t)
  files_page_over(t, 1280.0, 800.0)
  t.run_for(@ui.move_most_ms)
  let wr = @sfbase.writing(src, "ws1/st1:s-c1")
  @sfbase.writing_quote(src, wr, { "author": "Ana", "text": "先把发布清单第三项再核对一遍", "ts": "ts5" })
  t.run_for(@ui.move_most_ms)
  guard composer_field(t) is Some((fx, fy, fw, fh)) else { @halt.saying("no composer field") }
  t.tap(fx + fw / 2.0, fy + fh / 2.0)
  let reply = csef_words
  t.type_text(reply)
  t.key(@ui.key_code_enter)
  t.run_for(@sfbase.flight_desk_ms * 0.05)
  guard t.rect_of(reply) is Some((sx, sy, _, _)) else { @halt.saying("sent reply words not visible at takeoff") }
  assert_true((sy - fy).abs() < 28.0, msg="takeoff y (\{sy}) must align with composer field y (\{fy}), not offset by embedded quote height")
  assert_true((sx - fx).abs() < 60.0, msg="takeoff x (\{sx}) must launch near composer field x (\{fx})")
  t.run_for(@sfbase.flight_desk_ms * 2.0)
  let (rx, ry, rw, rh) = t.rect_of(reply).unwrap()
  let (_, qy, _, qh) = t.rect_of("先把发布清单").unwrap()
  assert_true(rx > sx + 40.0, msg="reply must land right-aligned: \{sx} -> \{rx}")
  assert_true(qy + qh <= ry + 2.0, msg="embedded quote must sit above reply words after landing")
  ignore((rw, rh))
}
