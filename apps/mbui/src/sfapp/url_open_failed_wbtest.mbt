// Async URL launch failure reported on @hostapi.system_channel (`{"url_failed": ...}`): shows the "cannot open link"
// toast so offloading Android PackageManager resolution off mbui-logic never silently drops user-visible failure feedback.

///|
test "system_said: async url_failed event shows cantOpen toast" {
  new_run()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=1)
  t.frame()
  t.post(@hostapi.system_channel, "{\"url_failed\":\"https://example.com\"}")
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("android-misc.link.cantOpen")) is Some(_), msg="expected cantOpen toast after url_failed event")
}
