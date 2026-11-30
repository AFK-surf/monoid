///|
test "chat_move_watch toasts localized reason on newer moveFailed and releases subscription" {
  held_reset()
  chat_move_watch_reset()
  @sf.set_words(fill)
  @sf.set_language(Some("en"))
  app.toast.set({ words: "", n: 0, action: "", run: fn() {  } })
  let row : @signals.Signal[Json?] = @signals.signal(
    Some({ "session": "k1" }),
  )
  let released : Array[String] = []
  let made = made_source(topic=fn(name, _) {
    if name == "chatRow" {
      row.get()
    } else {
      None
    }
  })
  let src : Source = {
    ..made,
    leave: fn(name, _, reason) {
      if reason is TopicLeave::Owned(stop) {
        stop()
        return
      }
      released.push(name)
    },
    release: fn(name, _) { released.push(name) },
  }
  held_build()
  chat_move_watch(src, "s1", "k1", 100.0)
  // Next frame: stale failure (at <= prev_at) must not toast or release.
  held_build()
  row.set(
    Some({
      "session": "k1",
      "moveFailed": { "to": "s2", "toName": "Cedar", "error": "old error", "at": 100.0 },
    }),
  )
  assert_eq(toast_words(), "")
  assert_eq(released, [])
  // Newer failure (at > prev_at) must toast with localized template + full reason and release subscription.
  row.set(
    Some({
      "session": "k1",
      "moveFailed": { "to": "s2", "toName": "Cedar", "error": "disk full on Cedar", "at": 200.0 },
    }),
  )
  assert_eq(toast_words(), "Failed to move to “Cedar”: disk full on Cedar")
  assert_eq(released, ["chatRow"])
  @sf.set_language(None)
  chat_move_watch_reset()
  held_reset()
}

///|
test "chat_move_watch releases subscription without toasting when chatRow becomes Null" {
  held_reset()
  chat_move_watch_reset()
  @sf.set_words(fill)
  @sf.set_language(Some("en"))
  app.toast.set({ words: "", n: 0, action: "", run: fn() {  } })
  let row : @signals.Signal[Json?] = @signals.signal(
    Some({ "session": "k2" }),
  )
  let released : Array[String] = []
  let made = made_source(topic=fn(name, _) {
    if name == "chatRow" {
      row.get()
    } else {
      None
    }
  })
  let src : Source = {
    ..made,
    leave: fn(name, _, reason) {
      if reason is TopicLeave::Owned(stop) {
        stop()
        return
      }
      released.push(name)
    },
    release: fn(name, _) { released.push(name) },
  }
  held_build()
  chat_move_watch(src, "s1", "k2", 0.0)
  // Next frame: chat moved away -> chatRow becomes Null: stop watching with no toast.
  held_build()
  row.set(Some(Json::null()))
  assert_eq(toast_words(), "")
  assert_eq(released, ["chatRow"])
  @sf.set_language(None)
  chat_move_watch_reset()
  held_reset()
}
