// 65-wide-places (e2e/traces/wide-places.trace: 1280 × 800): the rail's places: 文件 (the sidebar the stations'
// folders, the test station's home read through the core), the chats again, settings (the sidebar its list, the
// account's page beside it), 外观 picked in it: 深色 there turns the app dark at once (prefs.set appearance dark),
// 跟随系统 back (appearance system).

///|
test "65-wide-places" {
  @sfreplay.orders(fn(seed) {
    let f = @sfreplay.Flow::start(@sfreplay.trace("wide-places"), seed~, drop=wide_places_drop, w=1280.0, h=800.0)
    f.see("新建对话")
    f.tap("icon:folder")
    f.see("主目录")
    f.tap("icon:chats")
    f.see("新建对话")
    f.tap("icon:settings")
    f.see("返回会话")
    f.tap("=外观")
    f.see("跟随系统")
    f.tap("=深色")
    f.check(@sf.theme().dark, "not dark after 深色")
    f.tap("=跟随系统", top=true)
    // its thumb slides there (Ctx::cover), from this tap to the end of its slide
    f.run_for(@ui.cover_slide_ms)
    f.tap("返回会话")
    // The settings pane releases its reads when its return transition ends.
    f.run_for(@ui.move_most_ms)
    f.see("新建对话")
    f.end()
  })
}

///|
/// The run's app read `stationUpdates` from the chats sidebar, letting go of it (id 17, 30) and asking again (id 30,
/// 48) across Files and Settings; now the persistent left rail holds the initial watch (id 17) throughout.
let wide_places_drop : Array[String] = [
  "{\"id\":17,\"unsubscribe\":true,\"keep\":true}",
  "{\"id\":30,\"subscribe\":{\"topic\":\"stationUpdates\"",
  "{\"id\":30,\"unsubscribe\":true,\"keep\":true}",
  "{\"id\":48,\"subscribe\":{\"topic\":\"stationUpdates\"",
]
