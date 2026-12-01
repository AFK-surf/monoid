// Shared UI helpers for safe-mode unprotected station hints and banners across new chat, model picker, station,
// station profiles, and account sharing pages. All decisions come from the core's unified `safeModeBlock` object
// (`{ reason: "unprotected" | "tooOld", canManage: Bool, canProtect?: Bool, canUpdate?: Bool }`).

///|
fn safe_mode_block_is_old(block : Json?) -> Bool {
  text(block, "reason") == "tooOld"
}

///|
fn safe_mode_block_can_manage(block : Json?) -> Bool {
  flag(block, "canManage")
}

///|
fn safe_mode_block_can_protect(block : Json?) -> Bool {
  flag(block, "canProtect")
}

///|
fn safe_mode_block_can_update(block : Json?) -> Bool {
  flag(block, "canUpdate")
}

///|
/// Splits a station address (`workspace/stationId`) into `(workspace, stationId)`.
fn safe_mode_addr_parts(addr : String) -> (String, String) {
  match addr.find("/") {
    Some(i) => (addr.unsafe_substring(start=0, end=i), addr.unsafe_substring(start=i + 1, end=addr.length()))
    None => ("", addr)
  }
}

///|
/// Concise one-line hint text for new chat and model picker.
fn safe_mode_model_hint(block : Json?) -> String {
  let old = safe_mode_block_is_old(block)
  let manage = safe_mode_block_can_manage(block)
  if old && manage {
    @sf.t("web-pages.stations.unprotected.modelHintTooOld")
  } else if old {
    @sf.t("web-pages.stations.unprotected.modelHintTooOldMember")
  } else if manage {
    @sf.t("web-pages.stations.unprotected.modelHint")
  } else {
    @sf.t("web-pages.stations.unprotected.modelHintMember")
  }
}

///|
/// Concise one-line banner text for an unprotected station's detail page or profiles page.
fn safe_mode_banner_body(block : Json?) -> String {
  let old = safe_mode_block_is_old(block)
  let manage = safe_mode_block_can_manage(block)
  if old && manage {
    @sf.t("web-pages.stations.unprotected.bannerBodyTooOld")
  } else if old {
    @sf.t("web-pages.stations.unprotected.bannerBodyTooOldMember")
  } else if manage {
    @sf.t("web-pages.stations.unprotected.bannerBody")
  } else {
    @sf.t("web-pages.stations.unprotected.bannerBodyMember")
  }
}

///|
/// Action kind for a safe-mode strip:
/// 0 = none (member), 1 = 1-click protect, 2 = 1-click update, 3 = go to station update, 4 = go to security settings.
fn safe_mode_action_kind(block : Json?, on_station_page : Bool) -> Int {
  if safe_mode_block_can_protect(block) {
    1
  } else if safe_mode_block_is_old(block) && safe_mode_block_can_update(block) {
    2
  } else if safe_mode_block_is_old(block) && safe_mode_block_can_manage(block) {
    if on_station_page { 4 } else { 3 }
  } else if safe_mode_block_can_manage(block) {
    4
  } else {
    0
  }
}

///|
/// Compact single-row safe-mode strip: short text on the left, direct 1-click action button on the right.
fn safe_mode_strip_node(
  parent : @view.View,
  block : () -> Json?,
  words : () -> String,
  on_protect : () -> Unit,
  on_update : () -> Unit,
  on_open_station : () -> Unit,
  on_open_security : () -> Unit,
  busy : () -> Bool,
  compact? : Bool = false,
  on_station_page? : Bool = false,
) -> Unit {
  parent.box(fn(row) {
    @sf.style_node(row, fn() { if compact { sm_strip_compact } else { sm_strip } })
    row.box(fn(left) {
      left.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
      @sf.words_node(left, words, fn() { if compact { sm_strip_words_compact } else { sm_strip_words } }) |> ignore
    })
    |> ignore
    row.pick(fn() { safe_mode_action_kind(block(), on_station_page) }, at_once=true, fn(act, kind) {
      match kind {
        1 =>
          @sf.button_node(act, fn() { @sf.t("web-pages.security.join") }, on_protect, tone=Primary, busy~) |> ignore
        2 =>
          @sf.button_node(act, fn() { @sf.t("web-main.versions.update") }, on_update, tone=Primary, busy~) |> ignore
        3 =>
          @sf.button_node(act, fn() { @sf.t("web-pages.stations.unprotected.goUpdate") }, on_open_station, tone=Plain)
          |> ignore
        4 =>
          @sf.button_node(
            act,
            fn() { @sf.t("web-pages.stations.unprotected.securityAction") },
            on_open_security,
            tone=Plain,
          )
          |> ignore
        _ => ()
      }
    })
  })
  |> ignore
}

///|
/// Compact inline hint strip for New Chat and Model Picker.
/// Runs 1-click `lock.joinStation` or `software.update` directly in place without leaving the page/popover;
/// falls back to navigating to Station or Security settings only when in-place action is unavailable.
fn safe_mode_inline_hint_node(
  parent : @view.View,
  src : Source,
  station_addr : () -> String,
  station_name : () -> String,
  block : () -> Json?,
  on_navigate : (@settings.Route) -> Unit,
  compact? : Bool = false,
) -> Unit {
  let busy : @signals.Signal[Bool] = @signals.signal(false)
  let on_protect = fn() {
    if @signals.untracked(fn() { busy.get() }) {
      return
    }
    let addr = @signals.untracked(station_addr)
    let (ws, st_id) = safe_mode_addr_parts(addr)
    if ws == "" || st_id == "" {
      on_navigate(@settings.Route::Security)
      return
    }
    let name = @signals.untracked(station_name)
    busy.set(true)
    (src.call)("lock.joinStation", obj([("workspace", str(ws)), ("station", str(st_id))]), fn(res) {
      busy.set(false)
      match res {
        Ok(_) => {
          if name != "" {
            toast_later(@sf.t("web-pages.security.joined", args=[("name", name)]))
          }
          @ui.haptic(Confirm)
        }
        Err(e) => toast_later(error_words(e))
      }
    })
  }
  let on_update = fn() {
    if @signals.untracked(fn() { busy.get() }) {
      return
    }
    let addr = @signals.untracked(station_addr)
    if addr == "" {
      on_navigate(@settings.Route::Security)
      return
    }
    busy.set(true)
    (src.call)("software.update", obj([("station", str(addr)), ("id", str("station"))]), fn(res) {
      busy.set(false)
      match res {
        Ok(_) => @ui.haptic(Confirm)
        Err(e) => toast_later(error_words(e))
      }
    })
  }
  let on_open_station = fn() {
    let addr = @signals.untracked(station_addr)
    if addr != "" {
      on_navigate(@settings.Route::Station(addr))
    } else {
      on_navigate(@settings.Route::Security)
    }
  }
  let on_open_security = fn() { on_navigate(@settings.Route::Security) }
  safe_mode_strip_node(
    parent,
    block,
    fn() { safe_mode_model_hint(block()) },
    on_protect,
    on_update,
    on_open_station,
    on_open_security,
    fn() { busy.get() },
    compact~,
  )
}

///|
/// Compact top status strip on an unprotected station's detail page or profiles page.
/// Supports 1-click in-place `lock.joinStation` (when `canProtect`) or `software.update` (when `tooOld && canUpdate`).
fn safe_mode_banner_card_node(
  parent : @view.View,
  core : Core,
  here : () -> Here,
  station_id : () -> String,
  station_name : () -> String,
  block : () -> Json?,
  on_station_page? : Bool = false,
) -> Unit {
  let addr = fn() {
    let ws = here().workspace
    let id = station_id()
    if ws != "" && id != "" { ws + "/" + id } else { "" }
  }
  let busy = fn() {
    is_doing(core, ["lock.joinStation"], [("workspace", here().workspace), ("station", station_id())]) ||
    is_doing(core, ["software.update"], [("station", addr()), ("id", "station")])
  }
  let on_protect = fn() {
    let ws = @signals.untracked(here).workspace
    let id = @signals.untracked(station_id)
    let name = @signals.untracked(station_name)
    @settings.lock_call(
      core,
      ws,
      "joinStation",
      @sf.t("web-pages.security.join"),
      [("station", id)],
      done=@sf.t("web-pages.security.joined", args=[("name", name)]),
    )
  }
  let on_update = fn() {
    let a = @signals.untracked(addr)
    if a != "" {
      @settings.act(core, @sf.t("web-main.versions.update"), "software.update", obj([("station", str(a)), ("id", str("station"))]))
    }
  }
  let on_open_station = fn() {
    let a = @signals.untracked(addr)
    if a != "" {
      (core.push)(Station(a))
    } else {
      (core.push)(Security)
    }
  }
  let on_open_security = fn() { (core.push)(Security) }
  parent.box(fn(room) {
    @sf.style_node(room, fn() { sm_banner_room })
    safe_mode_strip_node(
      room,
      block,
      fn() { safe_mode_banner_body(block()) },
      on_protect,
      on_update,
      on_open_station,
      on_open_security,
      busy,
      on_station_page~,
    )
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let sm_banner_room : @ui.Style = @ui.css("w=Full pb=S5")

///|
// kept across runs: a value (no field of it changes)
let sm_strip : @ui.Style = @ui.css("row w=Full px=S3_5 py=S2_5 gap=S3 radius=Xl bg=A(Warn,O10) align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let sm_strip_compact : @ui.Style = @ui.css("row w=Full px=S3 py=S2 gap=S2 radius=Xl bg=A(Warn,O10) align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let sm_strip_words : @ui.TextStyle = @ui.text_style(size=Meta, leading=L4, color=Fg, wrap=true, w=Full)

///|
// kept across runs: a value (no field of it changes)
let sm_strip_words_compact : @ui.TextStyle = @ui.text_style(size=Meta, leading=L4, color=Fg, wrap=true, w=Full)
