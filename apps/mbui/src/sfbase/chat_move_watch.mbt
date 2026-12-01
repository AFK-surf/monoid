// Reactive watcher for chats whose migration was started from the UI (`move.start` returned 202):
// listens to `chatRow` for `(station, session)` and surfaces a haptic + toast immediately when a newer
// `moveFailed` (`at > prev_at`) arrives, cleaning up once notified, replaced, or once the chat moves away.

///|
let chat_move_watchers : Map[String, () -> Unit] = Map([])

///|
fn chat_move_stop_watch(key : String) -> Unit {
  match chat_move_watchers.get(key) {
    Some(stop) => {
      chat_move_watchers.remove(key)
      stop()
    }
    None => ()
  }
}

///|
fn chat_move_watch_reset() -> Unit {
  let stops = chat_move_watchers.values().collect()
  chat_move_watchers.clear()
  for stop in stops {
    stop()
  }
}

///|
/// Watches `chatRow` for `(station, session)` after `move.start` succeeds: when a newer `moveFailed` (`at > prev_at`)
/// arrives, triggers haptic reject + toast with the failure reason and stops watching; stops when the chat leaves.
pub fn chat_move_watch(src : Source, station : String, session : String, prev_at : Double) -> Unit {
  let key = station + ":" + session
  chat_move_stop_watch(key)
  let scope = "chat-move-watch/" + key
  let sub = hold(src, scope, "chatRow", {
    "station": Json::string(station),
    "session": Json::string(session),
  })
  let stopped = Ref(false)
  let dispose : Ref[(() -> Unit)?] = Ref(None)
  let stop = fn() {
    if stopped.val {
      return
    }
    stopped.val = true
    match dispose.val {
      Some(off) => {
        dispose.val = None
        off()
      }
      None => ()
    }
    let_go(src, scope)
  }
  chat_move_watchers[key] = stop
  let off = @signals.effect(fn() {
    if stopped.val {
      return
    }
    let read = sub.get()
    match read.value {
      Some(Null) => chat_move_stop_watch(key)
      Some(Object(_)) as v =>
        match field(v, "moveFailed") {
          Some(Object(_)) as mf => {
            let at = number(mf, "at")
            let err = text(mf, "error")
            if at > prev_at && err != "" {
              let to_name = text(mf, "toName")
              @ui.haptic(Reject)
              let msg = if to_name != "" {
                @sf.t("web-main.chat.moveFailedToast", args=[("station", to_name), ("error", err)])
              } else {
                err
              }
              toast_later(msg)
              chat_move_stop_watch(key)
            }
          }
          _ => ()
        }
      _ => ()
    }
  })
  if stopped.val {
    off()
  } else {
    dispose.val = Some(off)
  }
}
