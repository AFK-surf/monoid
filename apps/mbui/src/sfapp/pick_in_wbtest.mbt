// What the system's pickers answer (a recent photo or 照片 from ＋'s sheet or panel, ＋ or ⌘U on a computer, a station's
// mark, a vault item's file, a drive folder's 上传) comes in as the host's event tells it, with no other input,
// Tester::draw, or whole-frame comparison pass to build the kept view again.

///|
fn pick_test_source(calls : Array[Made], mode? : String = "chat") -> Source {
  let base = fixture(mode)
  {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      if name.has_prefix("composer.") || name == "prefs.set" {
        (base.call)(name, params, done)
      } else {
        done(Ok(Json::object({})))
      }
    },
    call_bytes: fn(name, params, bytes, done) {
      calls.push({ name, params, bytes: Some(bytes), done })
      (base.call_bytes)(name, params, bytes, done)
    },
    stream: fn(name, params, bytes, on_value, done) {
      if name != "station.upload.part" {
        return (base.stream)(name, params, bytes, on_value, done)
      }
      calls.push({ name, params, bytes, done })
      0
    },
  }
}

///|
fn pick_test_png() -> Bytes {
  @pixels.png(4, 4, FixedArray::make(4 * 4 * 4, b'\x80'))
}

///|
test "small touch ＋ → recent photo in the strip: what Picks.photo reads goes into the chat's composer as the host's event tells it" {
  new_run()
  let calls : Array[Made] = []
  let src = pick_test_source(calls)
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  t.check_looks(false)
  let shot : @hostapi.GalleryPhoto = {
    id: 1L,
    src: "content://media/external/images/media/1",
    added: 1_792_200_000L,
    modified: 1_792_200_000L,
    taken: -1L,
    video: false,
  }
  t.add_image(shot.src, 1080, 2400)
  t.gallery([shot])
  t.run_for(@ui.move_most_ms)
  t.picks_by_hand()
  let (rx, ry, rw, rh) = t.get(Button, label=@sf.t("web-main.composer.attach")).rect
  t.tap(rx + rw / 2.0, ry + rh / 2.0)
  t.run_for(@ui.move_most_ms)
  // the strip's first photo, below its selection ring
  let (tx, ty, tw, th) = t.get(Button, label=@sf.t("web-main.preview.kind.image")).rect
  t.tap(tx + tw / 2.0, ty + th * 0.75)
  t.run_for(@ui.move_most_ms)
  assert_true(t.pick_asks() == [Photos])
  assert_eq(named(calls, "composer.add").length(), 0)
  t.picks([("recent.png", pick_test_png())])
  t.pick_answer(1)
  t.run_for(@ui.move_most_ms)
  let added = named(calls, "composer.add")
  assert_eq(added.length(), 1)
  assert_eq(text(handed(added[0]), "name"), "recent.png")
  let remove = @sf.t("web-main.file.remove", args=[("name", "recent.png")])
  assert_true(
    t.query(Button, label=remove) is Some(_),
    msg="sems=\{Repr(t.semantics().map(fn(s) { (s.role, s.label, s.hidden) }))}",
  )
}

///|
test "large touch ＋ → 照片 (an unfolded phone or tablet's panel beside ＋): the photo picked (including HEIC) goes into the composer with its bytes preview as the host's event tells it" {
  let heic : Bytes = Bytes::from_array([
    // ftyp heic (24 bytes)
    0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0,
    0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
    // meta (version 0: 12 + 14 + 49 = 75 bytes)
    0, 0, 0, 75, 0x6d, 0x65, 0x74, 0x61, 0, 0, 0, 0,
    // pitm (version 0: item_id = 1, 14 bytes)
    0, 0, 0, 14, 0x70, 0x69, 0x74, 0x6d, 0, 0, 0, 0, 0, 1,
    // iprp (8 + 28 + 13 = 49 bytes)
    0, 0, 0, 49, 0x69, 0x70, 0x72, 0x70,
    // ipco (8 + 20 = 28 bytes)
    0, 0, 0, 28, 0x69, 0x70, 0x63, 0x6f,
    // ispe (20 bytes: 4032 x 3024)
    0, 0, 0, 20, 0x69, 0x73, 0x70, 0x65, 0, 0, 0, 0, 0, 0, 0x0f, 0xc0, 0, 0, 0x0b, 0xd0,
    // ipma (version 0, flags 0, 1 item, item 1 -> 1 assoc: index 1 = 13 bytes)
    0, 0, 0, 13, 0x69, 0x70, 0x6d, 0x61, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0x81,
  ].map(fn(x) { x.to_byte() }))
  new_run()
  let calls : Array[Made] = []
  let src = pick_test_source(calls)
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=960.0, h=844.0, platform=2)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  t.picks_by_hand()
  let (rx, ry, rw, rh) = t.get(Button, label=@sf.t("web-main.composer.attach")).rect
  t.tap(rx + rw / 2.0, ry + rh / 2.0)
  t.run_for(@ui.move_most_ms)
  let (x, y) = t.locate("=照片和视频")[0]
  t.tap(x, y)
  t.run_for(@ui.move_most_ms)
  assert_true(t.pick_asks() == [Photos])
  assert_eq(named(calls, "composer.add").length(), 0)
  t.picks([("IMG_0001.HEIC", heic)])
  t.pick_answer(1)
  t.run_for(@ui.move_most_ms)
  let added = named(calls, "composer.add")
  assert_eq(added.length(), 1)
  let one = handed(added[0])
  assert_eq(text(one, "name"), "IMG_0001.HEIC")
  let pic = @sfbase.writing_pictures.get(text(one, "id")).unwrap_or("")
  assert_true(pic.has_prefix("mem:writing/"), msg="pic=\{pic}")
}

///|
test "pointer ＋ (with the field let go) and ⌘U: the file picked goes into the chat's composer as the host's event tells it" {
  for by_key in [false, true] {
    new_run()
    let calls : Array[Made] = []
    let src = pick_test_source(calls)
    open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
    t.check_looks(false)
    t.run_for(@ui.move_most_ms)
    // let go of the field first so clicking ＋ does not start composer/let-go
    t.tap(800.0, 200.0)
    t.run_for(@ui.move_most_ms)
    t.picks_by_hand()
    if by_key {
      t.key_told(@ui.key_of_char('u'), @ui.mod_cmd, t.time())
      t.frames_owed()
    } else {
      let (rx, ry, rw, rh) = t.get(Button, label=@sf.t("web-main.composer.attach")).rect
      t.tap(rx + rw / 2.0, ry + rh / 2.0)
    }
    t.run_for(@ui.move_most_ms)
    assert_true(t.pick_asks() == [Files], msg="by_key=\{by_key}")
    assert_eq(named(calls, "composer.add").length(), 0, msg="by_key=\{by_key}")
    t.picks([("photo.png", pick_test_png())])
    t.pick_answer(1)
    t.run_for(@ui.move_most_ms)
    let added = named(calls, "composer.add")
    assert_eq(added.length(), 1, msg="by_key=\{by_key}")
    assert_eq(text(handed(added[0]), "name"), "photo.png", msg="by_key=\{by_key}")
  }
}

///|
test "上传图片 in the mark sheet: answered through settings_core's pick_picture as the host's event tells it" {
  @sf.presenters_reset()
  new_run()
  let calls : Array[Made] = []
  let src = pick_test_source(calls)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=2)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  let set : Array[(String, String)] = []
  let w : Workspace = { id: "ws1", name: "星火工作室", emoji: "", icon: "", email: "lin@example.com" }
  let core = settings_core(src, w)
  @settings.open_mark_pick(core, "Willow", "🚀", "glyph:rocket:orange", "图标", fn(e, i, _) { set.push((e, i)) })
  t.frames_owed()
  t.run_for(@ui.move_most_ms)
  t.picks_by_hand()
  mark_press(t, "图片")
  let (x, y, bw, bh) = mark_word(t, "上传图片")
  t.tap(x + bw / 2.0, y + bh / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.pick_asks() == [Photos])
  assert_eq(set, [])
  t.picks([("mark.png", b"\x89PNG\r\n\x1a\nxyz")])
  t.pick_answer(1)
  t.run_for(@ui.move_most_ms)
  assert_eq(set, [("", "data:image/png;base64,iVBORw0KGgp4eXo=")])
  assert_false(@sf.presenter_visible())
  t.assert_idle()
}

///|
test "vault editor 选择文件 on touch: the file picked shows in the dialog as the host's event tells it" {
  @sf.presenters_reset()
  new_run()
  let calls : Array[Made] = []
  let src = pick_test_source(calls)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  t.check_looks(false)
  t.run_for(@ui.move_most_ms)
  let w : Workspace = { id: "ws1", name: "星火工作室", emoji: "", icon: "", email: "lin@example.com" }
  let core = settings_core(src, w)
  @sfpages.vault_editor_dialog(core, "ws1", "v1", None, kind="file", kinds=false)
  t.frames_owed()
  t.run_for(@ui.move_most_ms)
  t.picks_by_hand()
  let (rx, ry, rw, rh) = t.get(Button, label=@sf.t("web-pages.vault.editor.pickFile")).rect
  t.tap(rx + rw / 2.0, ry + rh / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.pick_asks() == [Files])
  t.picks([("secret.pem", b"abcdef")])
  t.pick_answer(1)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("secret.pem · 6 B") is Some(_))
}

///|
test "drive folder 上传: the file picked goes up into the folder as the host's event tells it" {
  new_run()
  let calls : Array[Made] = []
  let base = fixture("home")
  let src : Source = {
    ..base,
    call_bytes: fn(name, params, bytes, done) {
      calls.push({ name, params, bytes: Some(bytes), done })
      if name != "drive.upload.part" {
        (base.call_bytes)(name, params, bytes, done)
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=2)
  t.check_looks(false)
  app.nav.replace(Files)
  app.nav.push(Drive({ station: "ws1/st1", root: Some(fix_docs), path: "" }))
  t.run_for(@ui.move_most_ms)
  t.picks_by_hand()
  let (rx, ry, rw, rh) = t.get(Button, label=@sf.t("web-pages.drive.upload")).rect
  t.tap(rx + rw / 2.0, ry + rh / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.pick_asks() == [Files])
  assert_eq(named(calls, "drive.upload.part").length(), 0)
  t.picks([("新建记录.txt", @utf8.encode("另一行\n"))])
  t.pick_answer(1)
  t.frame()
  let parts = named(calls, "drive.upload.part")
  assert_eq(parts.length(), 1)
  assert_eq(text(Some(parts[0].params), "path"), "新建记录.txt")
  assert_true(t.find("新建记录.txt") is Some(_))
  (parts[0].done)(Err(Json::object({ "message": Json::string("offline") })))
  t.run_for(@ui.move_most_ms)
}


///|
/// The chat's page on a phone `w` wide (Android's: `platform` 2), the gallery `photos` long (none: no gallery; `limited`:
/// only the photos chosen for the app), ＋ pressed and its sheet risen; ＋'s place as it was pressed.
fn attach_sheet_tester(
  w : Double,
  photos : Int,
  limited? : Bool = false,
  platform? : Int = 2,
  dark? : Bool = false,
  scale? : Double = 1.0,
  lang? : String = "",
  station? : String = "ws1/st1",
) -> (@ui.Tester, (Double, Double, Double, Double)) {
  new_run()
  let calls : Array[Made] = []
  let src = pick_test_source(calls)
  open_chat({ station, session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h=844.0, platform~)
  t.check_looks(false)
  t.set_dark(dark)
  t.set_font_scale(scale)
  if photos > 0 {
    let shots : Array[@hostapi.GalleryPhoto] = []
    for i in 1..=photos {
      let shot : @hostapi.GalleryPhoto = {
        id: i.to_int64(),
        src: "content://media/external/images/media/\{i}",
        added: 1_792_200_000L - i.to_int64(),
        modified: -1L,
        taken: -1L,
        video: i == 2,
      }
      t.add_image(shot.src, 1080, 2400)
      shots.push(shot)
    }
    t.gallery(shots, limited~)
  }
  t.run_for(@ui.move_most_ms)
  // (in another language as 设置 › 语言 makes it)
  if lang != "" {
    (src.call)("prefs.set", { "language": Json::string(lang) }, fn(_) {  })
    t.run_for(@ui.move_most_ms)
  }
  t.picks_by_hand()
  let plus = t.get(Button, label=@sf.t("web-main.composer.attach")).rect
  t.tap(plus.0 + plus.2 / 2.0, plus.1 + plus.3 / 2.0)
  t.run_for(@ui.move_most_ms)
  (t, plus)
}

///|
/// The middle of `r` (start, top, width, height).
fn rect_mid(r : (Double, Double, Double, Double)) -> (Double, Double) {
  (r.0 + r.2 / 2.0, r.1 + r.3 / 2.0)
}

///|
/// Whether `a` and `b` (start, top, width, height) stand within half a point of one another.
fn near(a : (Double, Double, Double, Double), b : (Double, Double, Double, Double)) -> Bool {
  (a.0 - b.0).abs() <= 0.5 && (a.1 - b.1).abs() <= 0.5 && (a.2 - b.2).abs() <= 0.5 && (a.3 - b.3).abs() <= 0.5
}

///|
/// Whether a button called `label` is read out (and so there to be pressed) now.
fn read_out(t : @ui.Tester, label : String) -> Bool {
  t.semantics().iter().any(fn(s) { s.role == Button && !s.hidden && s.label == label })
}

///|
test "small touch ＋: its floating parts stand with × where ＋ was, whole and unfaulted, light and dark, 390 and 320, Chinese and English, 1.3x words, every leave to the gallery" {
  let looks = [
    (390.0, false, "", 1.0, 2),
    (390.0, true, "", 1.0, 1),
    (320.0, false, "en", 1.0, 2),
    (320.0, true, "en", 1.3, 1),
    (390.0, false, "en", 1.3, 2),
    (320.0, true, "", 1.3, 2),
    (320.0, false, "ja", 1.3, 2),
    (390.0, true, "ja", 1.3, 1),
  ]
  for look in looks {
    let (w, dark, lang, scale, platform) = look
    for gallery in [(0, false), (4, true), (4, false)] {
      let (photos, limited) = gallery
      let (t, plus) = attach_sheet_tester(w, photos, limited~, platform~, dark~, scale~, lang~)
      let at = "\{w} dark=\{dark} lang=\{lang} \{scale}x photos=\{photos} limited=\{limited}"
      let station_words = match lang {
        "en" => "Station files"
        "ja" => "Station ファイル"
        _ => "Station 文件"
      }
      assert_true(read_out(t, station_words), msg="words (\{at})")
      assert_true(t.find(station_words) is Some(_), msg="\{station_words} cut (\{at})")
      assert_eq(t.squeeze_faults(), [], msg="squeezed (\{at}): \{Repr(t.squeeze_faults())}")
      let x = t.get(Button, label=@sf.t("common.close")).rect
      let (px, py) = rect_mid(plus)
      let (xx, xy) = rect_mid(x)
      assert_true((px - xx).abs() <= 0.5 && (py - xy).abs() <= 0.5, msg="× at \{Repr(x)}, ＋ at \{Repr(plus)} (\{at})")
      for words in ["android-chat.attach.files", "web-pages.chat.files", "android-chat.attach.photos"] {
        assert_true(read_out(t, @sf.t(words)), msg="\{@sf.t(words)} (\{at})")
      }
      // 照片和视频 whole however narrow, 拍照 there to press (its words gone first where the row is short)
      assert_true(t.find(@sf.t("android-chat.attach.photos")) is Some(_), msg="照片和视频 cut (\{at})")
      assert_true(read_out(t, @sf.t("android-chat.attach.camera")), msg="拍照 (\{at})")
      assert_true(!read_out(t, @sf.t("web-mobile.files.addCount", args=[("n", "1")])), msg="添加 1 个 read out unchosen (\{at})")
      if photos == 0 {
        assert_true(read_out(t, @sf.t("android-chat.attach.recent.allow")), msg="显示最近照片 (\{at})")
      }
      if limited {
        assert_true(read_out(t, @sf.t("android-chat.attach.recent.more")), msg="选择更多照片 (\{at})")
      }
      let faults = t.audit()
      assert_true(faults.is_empty(), msg="\{at}: \{Repr(faults)}")
      if photos > 0 {
        // two chosen by their rings: 添加 2 个 in the two's place, they no more read out nor pressed
        let rings = t.all(Checkbox, label=@sf.t("android-chat.marks.tool.select"))
        for r in rings[0:2] {
          let (rx, ry) = rect_mid(r.rect)
          t.tap(rx, ry)
        }
        t.run_for(@ui.move_most_ms)
        let add = @sf.t("web-mobile.files.addCount", args=[("n", "2")])
        assert_true(read_out(t, add), msg="添加 2 个 (\{at})")
        assert_true(!read_out(t, @sf.t("android-chat.attach.camera")), msg="拍照 read out under 添加 2 个 (\{at})")
        assert_true(!read_out(t, @sf.t("android-chat.attach.photos")), msg="照片和视频 read out under 添加 2 个 (\{at})")
        assert_eq(t.audit(), [], msg="chosen: \{at}")
      }
    }
  }
}

///|
test "small touch ＋: choosing photos and letting them go moves nothing over the foot, and only what shows is pressed" {
  let (t, _) = attach_sheet_tester(390.0, 4)
  let files = @sf.t("android-chat.attach.files")
  let station = @sf.t("web-pages.chat.files")
  let select = @sf.t("android-chat.marks.tool.select")
  let tops = fn() {
    let rings = t.all(Checkbox, label=select)
    (t.get(Button, label=files).rect, t.get(Button, label=station).rect, rings[0].rect)
  }
  let before = tops()
  let rings = t.all(Checkbox, label=select)
  let (r0, r0y) = rect_mid(rings[0].rect)
  let (r1, r1y) = rect_mid(rings[1].rect)
  // 0 → 1 → 2 → 0 chosen
  for step in [(r0, r0y, "1"), (r1, r1y, "2"), (r1, r1y, "1"), (r0, r0y, "")] {
    let (x, y, n) = step
    t.tap(x, y)
    t.run_for(@ui.move_most_ms)
    let (f, st, r) = tops()
    assert_true(near(f, before.0) && near(st, before.1) && near(r, before.2), msg="chosen \{n}: \{Repr(tops())} was \{Repr(before)}")
    if n == "" {
      assert_true(read_out(t, @sf.t("android-chat.attach.photos")))
      assert_true(!read_out(t, @sf.t("web-mobile.files.addCount", args=[("n", "1")])))
    } else {
      let add = @sf.t("web-mobile.files.addCount", args=[("n", n)])
      assert_true(read_out(t, add), msg=add)
      assert_true(!read_out(t, @sf.t("android-chat.attach.photos")))
    }
    assert_eq(t.audit(), [], msg="chosen \{n}")
  }
  // none chosen: a press where 添加 n 个 was is 照片和视频's (the system's picker), not 添加's
  let (px, py) = rect_mid(t.get(Button, label=@sf.t("android-chat.attach.photos")).rect)
  t.tap(px, py)
  t.run_for(@ui.move_most_ms)
  assert_true(t.pick_asks() == [Photos])
}

///|
/// How far into ＋'s sheet's rise it is closed in the test of that: its files' card still on their way in (50 ms late).
let attach_closed_midway_ms : Double = 120.0

///|
/// A moment after a cause: what moved by then moved from where it was at the cause, no further than a jump would.
let attach_moment_ms : Double = 1.0

///|
test "small touch ＋: closed while it comes out, its parts go back from where they are, and what is under it is pressed at once" {
  let (t, plus) = attach_sheet_tester(390.0, 4)
  // closed by ×, then opened again and closed 120 ms in, on its way out
  let close = @sf.t("common.close")
  let (xx, xy) = rect_mid(t.get(Button, label=close).rect)
  t.tap(xx, xy)
  t.run_for(@ui.move_most_ms)
  assert_true(!read_out(t, close))
  t.tap(plus.0 + plus.2 / 2.0, plus.1 + plus.3 / 2.0)
  t.run_for(attach_closed_midway_ms)
  // (where its words are drawn: read out no more as it goes)
  let files = @sf.t("android-chat.attach.files")
  let at_close = t.rect_of(files).unwrap()
  t.tap(xx, xy)
  t.run_for(attach_moment_ms)
  let after_close = t.rect_of(files).unwrap()
  assert_true((at_close.1 - after_close.1).abs() <= 1.0, msg="\{Repr(at_close)} → \{Repr(after_close)}")
  // what is under it pressed at once: ＋ opens it again in the closing's first frame
  t.tap(plus.0 + plus.2 / 2.0, plus.1 + plus.3 / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(read_out(t, close), msg="＋ under the closing sheet not pressed")
  assert_eq(t.audit(), [])
}

///|
test "small touch ＋ with reduced motion: its parts stand where they rest from the first" {
  let (t, plus) = attach_sheet_tester(390.0, 4)
  let close = @sf.t("common.close")
  let (xx, xy) = rect_mid(t.get(Button, label=close).rect)
  let rested = t.get(Button, label=@sf.t("android-chat.attach.files")).rect
  t.tap(xx, xy)
  t.run_for(@ui.move_most_ms)
  t.set_reduce_motion(true)
  t.tap(plus.0 + plus.2 / 2.0, plus.1 + plus.3 / 2.0)
  t.run_for(attach_moment_ms)
  let now = t.get(Button, label=@sf.t("android-chat.attach.files")).rect
  assert_true(near(now, rested), msg="\{Repr(now)} rests at \{Repr(rested)}")
  t.set_reduce_motion(false)
}

///|
test "small touch ＋: a finger beside its parts closes it, nothing of the sheet there to drag" {
  let (t, _) = attach_sheet_tester(390.0, 4)
  let files = @sf.t("android-chat.attach.files")
  let before = t.get(Button, label=files).rect
  let (_, fy) = rect_mid(before)
  // (文件 as wide as the files' card: what is beside it the bare sheet's own room, the page seen through it)
  assert_true(before.0 + before.2 < 340.0, msg="文件 \{Repr(before)}")
  // a finger down there: closing at once, as a press on a sheet's scrim (the sheet's own ground and top no more there
  // to hold it and drag what floats down)
  t.touch(0, 350.0, fy)
  t.run_for(attach_moment_ms)
  assert_true(!read_out(t, files) && !read_out(t, @sf.t("common.close")))
  t.touch(1, 350.0, fy + 120.0)
  t.touch(2, 350.0, fy + 120.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.rect_of(files) is None, msg="\{Repr(t.rect_of(files))}")
}

///|
test "small touch ＋: back from Station 文件, × stands where ＋ is again" {
  let (t, plus) = attach_sheet_tester(390.0, 4)
  let (sx, sy) = rect_mid(t.get(Button, label=@sf.t("web-pages.chat.files")).rect)
  t.tap(sx, sy)
  t.run_for(@ui.move_most_ms)
  assert_true(!read_out(t, @sf.t("android-chat.attach.files")))
  t.back()
  // (from the first: × laid out where ＋ is, nothing of the sheet it comes back from standing in its way)
  t.run_for(attach_moment_ms)
  let first = t.get(Button, label=@sf.t("common.close")).rect
  t.run_for(@ui.move_most_ms)
  let x = t.get(Button, label=@sf.t("common.close")).rect
  let (fx, fy) = rect_mid(first)
  let (lx, ly) = rect_mid(x)
  assert_true((fx - lx).abs() <= 0.5 && (fy - ly).abs() <= 0.5, msg="× came back at \{Repr(first)}, rests at \{Repr(x)}")
  let (px, py) = rect_mid(plus)
  let (xx, xy) = rect_mid(x)
  assert_true((px - xx).abs() <= 0.5 && (py - xy).abs() <= 0.5, msg="× at \{Repr(x)}, ＋ at \{Repr(plus)}")
  assert_eq(t.audit(), [])
}

///|
test "small touch ＋: the strip of photos goes out to both sides of the window" {
  let w = 390.0
  let (t, _) = attach_sheet_tester(w, 6)
  // (what each photo is cut by as it is drawn, its clip's start and end: the photos' pictures, drawn instances' 16, 18)
  let clips = fn() {
    t.drawn_instances().filter(fn(a) { a[5] == 4.0 && a[1] > 400.0 }).map(fn(a) { (a[16], a[18]) })
  }
  let ends = clips().map(fn(c) { c.1 })
  let most = ends.fold(init=0.0, fn(m, e) { if e > m { e } else { m } })
  assert_true(most >= w - 0.5, msg="the strip cut at \{most}: \{Repr(clips())}")
  // scrolled on, its first photos cut at the window's start, no sooner
  let tiles = t.all(Button, label=@sf.t("web-main.preview.kind.image"))
  let (x0, y0) = rect_mid(tiles[1].rect)
  t.drag(x0, y0, x0 - 200.0, y0, steps=20)
  t.run_for(@ui.move_most_ms)
  let starts = clips().map(fn(c) { c.0 })
  let least = starts.fold(init=w, fn(m, e) { if e < m { e } else { m } })
  assert_true(least <= 0.5, msg="the strip cut at \{least}: \{Repr(clips())}")
}

///|
/// How dark the sheets' scrim over the whole window is in the last frame drawn (its alpha, 0 where none is drawn).
fn attach_scrim(t : @ui.Tester) -> Int64 {
  t
  .drawn_rects()
  .filter(fn(r) { r.0 <= 0.0 && r.1 <= 0.0 && r.2 >= 390.0 && r.3 >= 844.0 && (r.4 >> 8) == (@sf.sheet_scrim >> 8) })
  .fold(init=0L, fn(a, r) { a + (r.4 & 0xFFL) })
}

///|
/// How far apart the moments the scrim is read at as it fades are.
let attach_scrim_step_ms : Double = 25.0

///|
test "small touch ＋: no scrim under its parts, the composer gone under them; Station 文件's own scrim fades in from none as it opens and out to none back, the composer gone all along" {
  let (t, plus) = attach_sheet_tester(390.0, 4)
  let whole = @sf.sheet_scrim & 0xFFL
  // (the composer's field, found by its hint: drawn while it is seen at all)
  let composer = fn() {
    t.drawn_words_found().iter().any(fn(e) { e.3.contains(attach_composer_words) && e.0.alpha > 0.01 })
  }
  // (its parts over the chat as it is, the composer faded out under them: none of it seen behind × and the photos' two)
  assert_eq(attach_scrim(t), 0L)
  assert_true(!composer(), msg="the composer seen under ＋'s parts")
  let (sx, sy) = rect_mid(t.get(Button, label=@sf.t("web-pages.chat.files")).rect)
  t.tap(sx, sy)
  // Station 文件's scrim from none to whole, never more than a step's share darker from one moment to the next (not
  // whole at once in the place of a scrim not there, nor held off till ＋'s parts are gone)
  let mut last = 0L
  let ins : Array[Int64] = []
  for at = 0.0; at < @ui.move_most_ms; at = at + attach_scrim_step_ms {
    t.run_for(attach_scrim_step_ms)
    let now = attach_scrim(t)
    ins.push(now)
    assert_true(now >= last && now - last <= whole / 2L, msg="in: \{Repr(ins)}")
    assert_true(!composer(), msg="the composer seen \{at} ms into Station 文件's way in")
    last = now
  }
  assert_eq(last, whole, msg="in: \{Repr(ins)}")
  // back: its scrim out from whole to none as it sinks, ＋'s parts out again over the chat as it is
  t.back()
  let outs : Array[Int64] = []
  for at = 0.0; at < @ui.move_most_ms; at = at + attach_scrim_step_ms {
    t.run_for(attach_scrim_step_ms)
    let now = attach_scrim(t)
    outs.push(now)
    assert_true(now <= last && last - now <= whole / 2L, msg="out: \{Repr(outs)}")
    assert_true(!composer(), msg="the composer seen \{at} ms into the way back")
    last = now
  }
  assert_eq(last, 0L, msg="out: \{Repr(outs)}")
  let x = t.get(Button, label=@sf.t("common.close")).rect
  let (px, py) = rect_mid(plus)
  let (xx, xy) = rect_mid(x)
  assert_true((px - xx).abs() <= 0.5 && (py - xy).abs() <= 0.5, msg="× at \{Repr(x)}, ＋ at \{Repr(plus)}")
  assert_eq(t.audit(), [])
  // closed: the composer back
  let (cx, cy) = rect_mid(x)
  t.tap(cx, cy)
  t.run_for(@ui.move_most_ms)
  assert_true(composer(), msg="the composer not back once ＋'s parts are gone")
}

///|
/// The composer's field's hint while it is empty.
let attach_composer_words : String = "发消息"

///|
test "small touch ＋: 文件 over Station 文件 in one card as wide whatever the station is called, cut short where it is long" {
  // (the station's name as the stations' list says it: Willow; one it lists not, its id, long)
  for named in [("ws1/st1", "Willow"), ("ws1/build-farm-tokyo-07", "ws1/b")] {
    let (station, seen) = named
    let (t, _) = attach_sheet_tester(390.0, 4, station~)
    let files = t.get(Button, label=@sf.t("android-chat.attach.files")).rect
    let st = t.get(Button, label=@sf.t("web-pages.chat.files")).rect
    // (one under the other, flush and as wide: the card's)
    assert_true((files.0 - st.0).abs() <= 0.5 && (files.2 - st.2).abs() <= 0.5, msg="\{station}: \{Repr(files)} \{Repr(st)}")
    assert_true((files.2 - 236.0).abs() <= 0.5, msg="\{station}: \{Repr(files)}")
    assert_true(st.1 >= files.1 + files.3 && st.1 - (files.1 + files.3) <= 1.0, msg="\{station}: \{Repr(files)} \{Repr(st)}")
    assert_true(t.find(@sf.t("web-pages.chat.files")) is Some(_), msg="\{station}: Station 文件 cut")
    // (its name at its end, seen, cut short where long)
    assert_true(t.drawn_of(seen) is Some(_), msg="\{station}: its name not seen")
    if seen == "Willow" {
      // (the same name as the narrow window's below finds it, seen here)
      assert_true(t.drawn_words_found().iter().any(fn(e) { e.3 == "Willow" && e.0.alpha > 0.01 }), msg="Willow not found")
    }
    assert_eq(t.squeeze_faults(), [], msg=station)
    assert_eq(t.audit(), [], msg=station)
  }
  // (320 wide, in Japanese at 1.3x: the row leaves the name less than attach_card_name_least, so it is not seen at
  // all, never an ellipsis alone, and nothing is squeezed)
  let (t, _) = attach_sheet_tester(320.0, 4, lang="ja", scale=1.3)
  let name_seen = t.drawn_words_found().iter().any(fn(e) { e.3 == "Willow" && e.0.alpha > 0.01 })
  assert_true(!name_seen, msg="Willow seen where the row has no room for it")
  assert_true(t.find("Station ファイル") is Some(_), msg="Station ファイル cut")
  assert_eq(t.squeeze_faults(), [], msg="320 ja 1.3x: \{Repr(t.squeeze_faults())}")
  assert_eq(t.audit(), [], msg="320 ja 1.3x")
}
