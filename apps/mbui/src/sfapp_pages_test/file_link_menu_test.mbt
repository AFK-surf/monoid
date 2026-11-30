// A link within an agent's sentence to one of the message's files (MBUI_FIXTURE=chat-file-links), right clicked: the
// file's menu (message_files.mbt's message_file_held), not the link's own, whose address is only the file's name.

///|
/// The chat of chat-file-links in a wide window on `platform`, `download.saved` answered with `saved` ("" not here),
/// its link 发布节奏 (release.html) right clicked.
fn file_link_menu(platform : Int, saved : String) -> @ui.Tester {
  new_run()
  let base = fixture("chat-file-links")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      if name == "download.saved" {
        done(Ok({ "at": Json::string(saved) }))
      } else {
        (base.call)(name, params, done)
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform~)
  t.set_reveals(platform != 4)
  open_fixture_mode("chat-file-links")
  t.run_for(@ui.move_most_ms)
  let (x, y, w, h) = t.run_rects("发布节奏")[0]
  t.right_click(x + w / 2.0, y + h / 2.0)
  t.run_for(@sf.open_hold_ms + @motion.presence_in_ms)
  t
}

///|
test "file links: a link to the message's page right clicked: opened in the system's browser from where it was saved here" {
  let t = file_link_menu(0, "/Users/me/Downloads/发布 节奏.html")
  let browser = tr("web-main.preview.openInBrowser")
  assert_true(t.find(browser) is Some(_))
  assert_true(t.find(tr("web-main.preview.download")) is Some(_))
  assert_true(t.find(tr("web-main.preview.revealFinder")) is Some(_))
  assert_true(t.find("复制链接") is None, msg="not the link's own menu")
  t.tap_text(browser)
  t.frame()
  assert_eq(t.opened(), ["file:///Users/me/Downloads/%E5%8F%91%E5%B8%83%20%E8%8A%82%E5%A5%8F.html"])
}

///|
test "file links: a link to the message's page right clicked: its whole path copied, not the link's file name" {
  let t = file_link_menu(0, "")
  t.tap_text(tr("web-main.preview.copyPath"))
  t.frame()
  assert_eq(t.clipboard(), "work/s-c1/release.html")
}

///|
test "file links: a link to the message's page right clicked on Windows: no 在默认浏览器中打开, the rest of its menu" {
  let t = file_link_menu(3, "")
  assert_true(t.find(tr("web-main.preview.openInBrowser")) is None)
  assert_true(t.find(tr("web-main.preview.copyPath")) is Some(_))
}

///|
test "file links: a link to the message's page held with a finger in a wide window: the file's menu, the page not opened" {
  new_run()
  let src = fixture("chat-file-links")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1100.0, h=760.0, platform=1)
  open_fixture_mode("chat-file-links")
  t.run_for(@ui.move_most_ms)
  let (x, y, w, h) = t.run_rects("发布节奏")[0]
  t.press_at(x + w / 2.0, y + h / 2.0)
  t.run_for(@ui.long_press_ms)
  t.release(x + w / 2.0, y + h / 2.0)
  t.run_for(@sf.presented_rest() - t.time())
  assert_true(t.find(tr("web-main.preview.copyPath")) is Some(_), msg="no menu")
  assert_true(t.find("release.html") is None, msg="the page opened")
}
