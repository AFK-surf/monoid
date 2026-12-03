// What the app does each frame and between frames whichever frame draws it (the phone's, the desktop's): its light
// or dark, accent and language as the prefs say, where its attention is (told the core), the system's say (a link it was
// opened with, back on screen, the menu bar's items, the network), the number on its icon.

///|
/// The words' language as the core says it (its prefs' `lang`: as chosen, else the device's), I18n.kt's follow, and the
/// product they name (its `product`): told
/// each frame (appearance) and as the app's tree is made, before any page of nodes says a word.
pub fn language_said(src : Source) -> Unit {
  language_from_prefs(src.topic("prefs", {}).get().value)
}

///|
/// The language and product named by a prefs value already read.
pub fn language_from_prefs(prefs : Json?) -> Unit {
  @sf.set_language(if prefs is Some(_) { Some(text(prefs, "lang")) } else { None })
  // and the product the words name, its cloud's (still.fail, monoid)
  @sf.set_product(text(prefs, "product"))
}

///|
/// Experimental switches on this device (实验性功能: `board`, `selectionIntent`, `cmdQuote`), told their signals as the
/// kept choices change and as the app's tree is made, before any page of nodes; turning `board` off puts away any
/// active board state and returns Home to the ordinary chat list.
pub fn features_from_prefs(prefs : Json?) -> Unit {
  let bd = @settings.feature_from(prefs, "board")
  if bd != board_told.val {
    let was_on = board_told.val
    board_told.val = bd
    board_feature.set(bd)
    if was_on && !bd {
      board_transient_reset()
      (board_listed.val)()
    }
  }
  let si = @settings.feature_from(prefs, "selectionIntent")
  if si != selection_intent_told.val {
    selection_intent_told.val = si
    selection_intent_feature.set(si)
  }
  let cq = @settings.feature_from(prefs, "cmdQuote")
  if cq != cmd_quote_told.val {
    cmd_quote_told.val = cq
    cmd_quote_feature.set(cq)
  }
}

///|
/// The experimental switches last told from `prefs`: none on as a run begins.
let board_told : Ref[Bool] = Ref(false)

///|
let selection_intent_told : Ref[Bool] = Ref(false)

///|
let cmd_quote_told : Ref[Bool] = Ref(false)

///|
/// Light or dark, as this device is set (the prefs' `appearance`), or as the system is (@hostapi.system_dark)
/// when it follows it; the host told when it changes (its bars follow, or are as dark as the frame's page says:
/// `page_dark`).
pub fn appearance(c : @ui.Ctx, src : Source, page_dark : Bool?) -> Unit {
  let prefs = src.topic("prefs", {}).get().value
  // the words' language too, the core's (its `lang`: as chosen, else the device's), I18n.kt's follow
  language_said(src)
  let dark = appearance_from_prefs(prefs, @ui.system_dark())
  // the system bars follow the page under them: the player's and a picture's or a video's in the viewer are dark
  // whatever the theme, a reader's as dark as its paper
  let bars = match page_dark {
    Some(d) => d
    None => dark
  }
  // (told once the frame's builds are over, as the last saw the page)
  if prefs is Some(_) && told_bars.val != Some(bars) {
    c.after_build("bars", fn() {
      if told_bars.val != Some(bars) {
        told_bars.val = Some(bars)
        @hostapi.set_dark(bars)
      }
    })
  }
}

///|
let told_bars : Ref[Bool?] = Ref(None)

///|
let told_dark : Ref[Bool?] = Ref(None)

///|
/// The theme the person chose on an earlier run ("light", "dark" or "system"), given by the host before the core's
/// `prefs` have been read so the first frame's ground matches the host window's.
pub let cached_theme_pref : Ref[String] = Ref("system")

///|
/// Called once `prefs` say the person's theme choice ("light", "dark" or "system") and whenever it changes, so the
/// host can persist it for the next cold start.
pub let on_theme_pref : Ref[((String) -> Unit)?] = Ref(None)

///|
let told_theme_pref : Ref[String?] = Ref(None)

///|
/// The workspace last in view on an earlier run, given by the host before `accounts`/`workspaces`/`prefs` arrive so
/// cold start can pre-subscribe its chat list on frame 0 in parallel (collapsing the 2-round-trip waterfall into 1).
pub let cached_workspace : Ref[String] = Ref("")

///|
/// Called when the workspace in view changes (or "" on sign-out) so the host can persist it for the next cold start.
pub let on_workspace_pref : Ref[((String) -> Unit)?] = Ref(None)

///|
let told_workspace_pref : Ref[String?] = Ref(None)

///|
/// Records the active workspace ID `ws` (or "" on sign-out) and forwards changes to `on_workspace_pref` once.
pub fn note_workspace_pref(ws : String) -> Unit {
  if told_workspace_pref.val == Some(ws) {
    return
  }
  let same_cached = cached_workspace.val == ws
  told_workspace_pref.val = Some(ws)
  cached_workspace.val = ws
  if !same_cached && on_workspace_pref.val is Some(tell) {
    tell(ws)
  }
}

///|
/// The active chat list filter/group preference last in view on an earlier run ("<ws>|<filter>|<group_by>"), given by
/// the host before `prefs` arrive so cold start can pre-subscribe the active filtered/grouped list on frame 0.
pub let cached_list_query : Ref[String] = Ref("")

///|
/// Called when the active workspace's chat list filter or grouping changes (or "" on sign-out / default "all") so the
/// host can persist it for the next cold start.
pub let on_list_query_pref : Ref[((String) -> Unit)?] = Ref(None)

///|
let told_list_query_pref : Ref[String?] = Ref(None)

///|
/// Records the active workspace's list `filter` and `group_by` (empty when `ws == ""` or default `"all"` + `""`) and
/// forwards changes to `on_list_query_pref` once.
pub fn note_list_query_pref(ws : String, filter : String, group_by : String) -> Unit {
  let encoded = if ws == "" || (filter == "all" && group_by == "") {
    ""
  } else {
    ws + "|" + filter + "|" + group_by
  }
  if told_list_query_pref.val == Some(encoded) {
    return
  }
  let same_cached = cached_list_query.val == encoded
  told_list_query_pref.val = Some(encoded)
  cached_list_query.val = encoded
  if !same_cached && on_list_query_pref.val is Some(tell) {
    tell(encoded)
  }
}

///|
/// Parses `cached_list_query` for workspace `ws`, returning `Some(ListQuery)` only when `ws` matches, `filter` and
/// `group_by` are allowlisted, and the query differs from the default `"all"` time-mode list.
pub fn cached_list_query_for(ws : String) -> ListQuery? {
  if ws == "" || cached_list_query.val == "" {
    return None
  }
  let parts : Array[String] = cached_list_query.val.split("|").map(fn(s) { s.to_owned() }).collect()
  if parts.length() != 3 || parts[0] != ws {
    return None
  }
  let filter = parts[1]
  let group_by = parts[2]
  let valid_filter = filter == "all" || filter == "mine" || filter == "watching" || filter == "hidden"
  let valid_group = group_by == "" || group_by == "project"
  if !valid_filter || !valid_group || (filter == "all" && group_by != "project") {
    return None
  }
  Some({ filter, group_by, project: All, tag: None })
}

///|
/// The glass chosen on this device, from the prefs' `glass` (`frosted`, `solid`; "" liquid glass, the default), or,
/// where none is set, from the frost an older app set (`glassFrost`, "0".."100": 100 solid, above 0 frosted).
// (`glassFrost` is read here only till 2026-12-03, 7 days after the three materials ship; then `glass` alone)
pub fn glass_chosen(glass : String, frost : String) -> String {
  match glass {
    "frosted" | "solid" => glass
    _ =>
      match frost {
        "" | "0" => ""
        "100" => "solid"
        _ => "frosted"
      }
  }
}

///|
/// The glass material chosen (glass_chosen's).
fn glass_material_of(chosen : String) -> @ui.GlassMaterial {
  match chosen {
    "frosted" => Frosted
    "solid" => Solid
    _ => Liquid
  }
}

///|
/// What the prefs say of how the app looks and moves (`prefs`, as read), with the system dark or not (`system_dark`):
/// motion, haptics, the experimental switches, light or dark and the accent, told as the frame (appearance) and the
/// app's tree tell them, before any page of nodes is made and laid out in what they were before; whether dark.
pub fn appearance_from_prefs(prefs : Json?, system_dark : Bool) -> Bool {
  // motion as this device is set (the prefs' `motion`: reduce, full), else as the system's
  @ui.set_motion_chosen(match text(prefs, "motion") {
    "reduce" => Some(true)
    "full" => Some(false)
    _ => None
  })
  // every glass surface liquid, frosted or solid as this device is set (glass_chosen), drawn so by mbui
  @ui.set_glass_material(
    glass_material_of(glass_chosen(@settings.pref_from(prefs, "glass"), @settings.pref_from(prefs, "glassFrost"))),
  )
  // haptics as this device is set (the prefs' `haptics`: off), else on
  @ui.set_haptics(text(prefs, "haptics") != "off")
  // the experimental switches as chosen here (the prefs' `features`)
  features_from_prefs(prefs)
  let dark = match prefs {
    Some(_) => @settings.dark(prefs, system_dark)
    None =>
      match cached_theme_pref.val {
        "dark" => true
        "light" => false
        _ => system_dark
      }
  }
  @sf.set_dark(Some(dark))
  // the accent as this device is set (the prefs' `accent`, as chosen here a moment ago), else still.fail's orange; one
  // shown a moment over it while 外观's dot is pointed at (accent_preview) kept till it ends
  accent_set_here.val = @settings.pref_from(prefs, "accent")
  @sf.set_accent(accent_shown.val.unwrap_or(accent_set_here.val))
  // the grounds in the accent's hue unless this device turned that off (the prefs' `groundTint`: off): then in none
  @sf.set_ground_tint(@settings.pref_from(prefs, "groundTint") != "off")
  // (the host told once the prefs are read: not the system's first, then the one chosen)
  if prefs is Some(_) {
    let mode = @settings.appearance(prefs)
    if told_theme_pref.val != Some(mode) {
      told_theme_pref.val = Some(mode)
      cached_theme_pref.val = mode
      if on_theme_pref.val is Some(tell) {
        tell(mode)
      }
    }
    if told_dark.val != Some(dark) {
      told_dark.val = Some(dark)
      // (said on the log for scripted runs: e2e/flows checks the theme was taken)
      @hostapi.log(if dark { "theme: dark" } else { "theme: light" })
    }
  }
  dark
}

///|
/// The accent the prefs say (appearance_from_prefs), and one shown a moment over it (外观's dot pointed at, unchosen:
/// accent_preview): None, none.
// kept across runs: put back by accent_preview_reset (reset)
let accent_set_here : Ref[String] = Ref("")

///|
// kept across runs: put back by accent_preview_reset (reset)
let accent_shown : Ref[String?] = Ref(None)

///|
// kept across runs: put back by accent_preview_reset (reset)
let rainbow_seeded : Ref[Bool] = Ref(false)

///|
/// Picks this run's colour for 五彩色 (`rainbow`) once from the opening wall time `now_ms`, so each page load or app
/// launch lands on a fresh hue while staying deterministic for a given clock in tests.
pub fn rainbow_seed_once(now_ms : Double) -> Unit {
  if !rainbow_seeded.val {
    rainbow_seeded.val = true
    @sf.set_rainbow_hue(@sf.rainbow_hue_of_seed(now_ms.to_int64()))
  }
}

///|
/// Owner instance id of the active accent hover preview (0 = none), so resting/disposing an old Appearance instance
/// never clears a newer instance's preview.
// kept across runs: reset in accent_preview_reset
let accent_preview_owner : Ref[Int] = Ref(0)

///|
/// The window shown a moment in the colour theme `key` (its dot pointed at in 外观), over the one set, till
/// accent_preview_end; or, None, back to the one set.
pub fn accent_preview(key : String?) -> Unit {
  accent_shown.val = key
  @sf.set_accent(key.unwrap_or(accent_set_here.val))
}

///|
/// Instance-owned variant of `accent_preview`: `Some(k)` claims ownership for `owner`, and `None` clears the preview
/// only when `owner` is still the active preview owner.
pub fn accent_preview_by(owner : Int, key : String?) -> Unit {
  match key {
    Some(_) => {
      accent_preview_owner.val = owner
      accent_preview(key)
    }
    None =>
      if accent_preview_owner.val == owner {
        accent_preview_owner.val = 0
        accent_preview(None)
      }
  }
}

///|
/// A colour theme chosen while one was shown a moment: shown as chosen at once, what the prefs say then taking over.
pub fn accent_chosen(key : String) -> Unit {
  accent_preview_owner.val = 0
  accent_shown.val = None
  @sf.set_accent(key)
}

///|
/// As at the start (the app's reset): nothing shown over the accent set.
pub fn accent_preview_reset() -> Unit {
  accent_set_here.val = ""
  accent_shown.val = None
  accent_preview_owner.val = 0
  rainbow_seeded.val = false
}

///|
/// What this app last told the core of its attention (`client.focus`): shown, in front, the workspace in view, whether
/// its new chat is the page shown; and where to tell it again when the system says the app left the front between
/// frames.
priv struct Attention {
  mut told : Bool
  mut visible : Bool
  mut focused : Bool
  mut workspace : String
  mut new_chat : Bool
  mut src : Source?
}

///|
/// The latest cellular network state told by the system before a source was available (flushed on attend).
// kept across runs: put back as a run begins (app_frame_reset)
let cellular_pending : Ref[Bool?] = Ref(None)

///|
let attention : Attention = {
  told: false,
  visible: false,
  focused: false,
  workspace: "",
  new_chat: false,
  src: None,
}

///|
/// The workspace currently in view as last told to the core (`attend`), or "" before any.
pub fn attention_workspace() -> String {
  attention.workspace
}

///|
/// Tells the core where this app's attention is, as the Android app's activity and App.kt do: shown and in front or
/// not (`client.focus {visible, focused}`, as the system says: @ui.app_visible, app_focused) and the workspace in view
/// (`workspace`); a chat's own place (`chat`, `left`) is chat.mbt's. Only a change is told. What is read follows from
/// it: the core marks a chat read only while a page in view (visible) shows its end, and shows no notice of a chat
/// one in front shows. `new_chat`: the page on top is the workspace's new chat (`newChat`), which the core keeps as
/// what the workspace goes back to (the wide frame lands on it as the app opens again: sfdesk's frame.mbt land) in
/// place of the chat shown before it.
pub fn attend(src : Source, workspace : String, new_chat : Bool) -> Unit {
  if attention.src is None {
    // the system's say between frames (Android's activity pausing: no frame comes after it)
    @ui.on_app_change(fn(_, _) {
      match attention.src {
        Some(s) => {
          attend(s, attention.workspace, attention.new_chat)
          // what lives only while shown let go as the app goes behind (the screens live in their cards: ScreenLinks.kt
          // Peek, under STARTED)
          if !@ui.app_visible() {
            (shell.val.behind)(s)
          }
        }
        None => ()
      }
      notices_app_change(@ui.app_visible(), @ui.app_awake())
    })
  }
  attention.src = Some(src)
  if !src.read_only && cellular_pending.val is Some(on) {
    cellular_pending.val = None
    (src.call)("client.network", { "cellular": Json::boolean(on) }, answer_unread)
  }
  let visible = @ui.app_visible()
  let focused = @ui.app_focused()
  if attention.told &&
    visible == attention.visible &&
    focused == attention.focused &&
    workspace == attention.workspace &&
    new_chat == attention.new_chat {
    return
  }
  attention.told = true
  attention.visible = visible
  attention.focused = focused
  attention.workspace = workspace
  attention.new_chat = new_chat
  let params : Map[String, Json] = {
    "visible": Json::boolean(visible),
    "focused": Json::boolean(focused),
    "workspace": Json::string(workspace),
  }
  if new_chat {
    params["newChat"] = Json::string(workspace)
  }
  (src.call)("client.focus", Json::object(params), answer_unread)
}

///|
/// What was chosen in the system's own bars (@hostapi.nav_bar) since the wide frame last took it, oldest first:
/// what takes them (sfdesk's rail_native.mbt, in the island under the frame) built again as one comes, not kept as it
/// was till something else of its changes (an iPhone Duo's ⓘ, 2026-11-01: its popover only once a finger moved).
// kept across runs: emptied as a run begins (sfbase's reset)
pub let nav_tapped : @signals.Signal[Array[String]] = @signals.signal([], same=fn(a, b) { a == b })

///|
/// Where the system said the item last chosen in its bars is (@hostapi.nav_tapped_at: x, y, width, height; no width:
/// none said), followed by what is put where one was chosen (its mark, over the frame): moved there as it is said.
// kept across runs: put back by what sets nav_tapped_at back (sfdesk's rail_native.mbt)
pub let nav_tapped_place : @signals.Signal[(Double, Double, Double, Double)] = @signals.signal(
  (0.0, 0.0, 0.0, 0.0),
  same=fn(a, b) { a == b },
)

///|
/// What the system said between frames (@hostapi.system_channel; its handler set as the package starts, before the first
/// frame takes what came with the app's start), to the core: back on screen after `away` ms off it, the
/// core gives up requests that went out before and reconnects links gone quiet (MainActivity.kt wake: `client.wake
/// {away}`, client/core-ts src/wake.ts), and a newer build is asked for again (onStart's checkUpdates); the default
/// network changed, every link it had is taken for dead (NetworkWatch: `client.wake {away: 0, network: true}`).
fn system_said(json : String) -> Unit {
  if (@json.parse(json) catch { _ => Json::null() }) is Object(m) && m.get("url_failed") is Some(True) {
    toast_later(@sf.t("android-misc.link.cantOpen"))
  }
  let said = @hostapi.system_said(json)
  for s in said {
    match s {
      // a link the system opened the app with (links.mbt): opened once the app can (signed in, its workspace known)
      Link(url) => link_opened_with(app_link(url))
      // shown over another app, or in its own window again (share.mbt)
      Over(over) => share_over.set(over)
      // a tab or an item of the system's own bars chosen (sfdesk's rail_native.mbt takes it as it draws)
      NavTapped(id) => {
        let at = @hostapi.nav_tapped_at
        nav_tapped_place.set((at[0], at[1], at[2], at[3]))
        let taps = nav_tapped.untracked().copy()
        taps.push(id)
        nav_tapped.set(taps)
      }
      // whether the default network is cellular: kept so startup reports before attend are sent once a source exists
      Cellular(on) => cellular_pending.val = Some(on)
      // (how far the bars reach in over the view: mbui keeps it, @ui.system_bars, bars.mbt)
      _ => ()
    }
  }
  let src = match attention.src {
    Some(s) => s
    None => return
  }
  if src.read_only {
    return
  }
  if cellular_pending.val is Some(on) {
    cellular_pending.val = None
    (src.call)("client.network", { "cellular": Json::boolean(on) }, answer_unread)
  }
  for s in said {
    match s {
      Shown(away~) => {
        (src.call)("client.wake", { "away": Json::number(away) }, answer_unread)
        update_check(src, false)
      }
      // 检查更新 from the menu bar (menu_bar.mbt)
      Menu("update.check") => update_from_menu(src)
      // one of the pages' actions from the menu bar: done as its keys are (keymap.mbt ask_action)
      Menu(action) => @settings.ask_action(action)
      // a package handed to the system's installer could not be installed
      InstallAllow(..) => toast_later(@sf.t("android-chat.file.allowInstall", args=[("app", @sf.product())]))
      InstallFailed(error~, ..) => toast_later(@sf.t("android-chat.file.installFailed", args=[("error", error)]))
      Network =>
        (src.call)(
          "client.wake",
          { "away": Json::number(0.0), "network": Json::boolean(true) },
          fn(_) {  },
        )
      _ => ()
    }
  }
}

///|
/// The system's say has its handler before the first frame (what is posted as the app starts, a link it was opened
/// with, would be left with none).
fn init {
  @ui.on_message(@hostapi.system_channel, fn(json, _) { system_said(json) })
  // what the phone has for 共享调试, as its host says by itself (the app's Android: AdbShare.java)
  @ui.on_message("native:adb.phone", fn(json, _) { @settings.adb_phone_said(json) })
  // its notifications' words, for a share a chat's grant starts with no page shown (AdbShare.java `adb.texts`)
  @ui.native_call("adb.texts", @settings.adb_texts()) |> ignore
}

///|
/// A link the system opened the app with, as the core reads it (`link.parse`): one of still.fail's desktop app's own
/// (stillfail://, stillfail-beta://: …//o/<workspace>/<station>/<chat>, as the web's /o/ page hands an item
/// to that app, which this one takes as it is built in its place: scripts/mac-app.sh) as the same page's on the
/// cloud; any other as it is.
pub fn app_link(url : String) -> String {
  for scheme in ["stillfail://", "stillfail-beta://", "monoid://", "monoid-beta://"] {
    if url.has_prefix(scheme) {
      return "\{cloud_origin()}/\{url.exact_view(start=scheme.length())}"
    }
  }
  url
}

///|
/// Shown over another app (the host's say, @hostapi.system_channel `over`): only the share sheet is drawn.
pub let share_over : @signals.Signal[Bool] = @signals.signal(false, same=fn(a, b) { a == b })

///|
// kept across runs: the inputs are immutable. Reuse their projection on hot frame reads.
let workspace_order_cache : Ref[(Array[Workspace], Array[Json], Array[Workspace])?] = Ref(None)

///|
fn ordered_workspaces(all : Array[Workspace], prefs : Json?) -> Array[Workspace] {
  guard field(prefs, "workspaceOrder") is Some(Array(order)) && !order.is_empty() else { return all }
  if workspace_order_cache.val is Some((memberships, choice, sorted)) &&
    physical_equal(all, memberships) && physical_equal(order, choice) { return sorted }
  let remaining = Map::from_array(all.map(fn(w) { (w.id, w) }))
  let sorted : Array[Workspace] = []
  for entry in order {
    if entry is String(id) && remaining.get(id) is Some(w) {
      sorted.push(w)
      remaining.remove(id)
    }
  }
  let result = sorted + all.filter(fn(w) { remaining.contains(w.id) })
  workspace_order_cache.val = Some((all, order, result))
  result
}

///|
pub fn move_workspace(src : Source, id : String, onto : String) -> Unit {
  let all = workspaces_of(src.topic("workspaces", {}).get().value).0
  guard all.iter().any(fn(w) { w.id == id }) && all.iter().any(fn(w) { w.id == onto }) else { return }
  // Keep the slots of accounts that have not answered yet when another account is reordered.
  let order : Array[String] = []
  for entry in items(src.topic("prefs", {}).get().value, "workspaceOrder") {
    if entry is String(key) && !order.contains(key) { order.push(key) }
  }
  for w in all {
    if !order.contains(w.id) { order.push(w.id) }
  }
  guard order.search(id) is Some(from) && order.search(onto) is Some(to) && from != to else { return }
  let next = order.filter(fn(key) { key != id })
  next.insert(to, id)
  (src.call)("prefs.set", { "workspaceOrder": Json::array(next.map(fn(w) { Json::string(w) })) }, fn(result) {
    if result is Err(e) { toast_later(@sf.t("android-chat.save.failed", args=[("error", error_words(e))])) }
  })
}

///|
/// The workspace in view (the one switched to here, else the one last open, else the first once every account has
/// answered; None while none is known yet: the prefs, which say the one last open, not read yet among them), every
/// workspace visible in navigation, whether every account has answered, whether invitations wait.
pub fn workspace_in_view(src : Source) -> (Workspace?, Array[Workspace], Bool, Bool) {
  let ws = src.topic("workspaces", {}).get().snapshot()
  let prefs = src.topic("prefs", {}).get().snapshot()
  let (memberships, answered, invited) = workspaces_of(ws.value)
  let all = ordered_workspaces(memberships, prefs.value)
  // (the first before the prefs are read, the one last open once they are: a workspace shown, then another)
  if app.picked.get() == "" && prefs.value is None && prefs.error is None {
    return (None, all, answered, invited)
  }
  let kept = if app.picked.get() != "" {
    app.picked.get()
  } else {
    text(prefs.value, "workspace")
  }
  let mut found_kept : Workspace? = None
  for w in all {
    if w.id == kept {
      found_kept = Some(w)
      break
    }
  }
  let hidden = field(prefs.value, "hiddenWorkspaces")
  let visible = match hidden {
    Some(Object(m)) if !m.is_empty() => all.filter(fn(w) { w.id == kept || !flag(hidden, w.id) })
    _ => all
  }
  // If the last visible membership disappeared, keep one workspace reachable.
  let visible = if visible.is_empty() && !all.is_empty() { [all[0]] } else { visible }
  let current = match found_kept {
    Some(w) => Some(w)
    None =>
      if visible.length() > 0 && (kept == "" || answered) {
        Some(visible[0])
      } else {
        None
      }
  }
  (current, visible, answered, invited)
}

///|
/// The workspaces hidden from navigation on this device (the prefs' `hiddenWorkspaces`), in the order the others go:
/// what workspace_in_view leaves out of its list (none before the prefs are read; never the one in view).
pub fn workspaces_hidden(src : Source) -> Array[Workspace] {
  let (_, shown, _, _) = workspace_in_view(src)
  let ws = src.topic("workspaces", {}).get().snapshot()
  let prefs = src.topic("prefs", {}).get().snapshot()
  guard prefs.value is Some(_) else { return [] }
  ordered_workspaces(workspaces_of(ws.value).0, prefs.value).filter(fn(w) { !shown.iter().any(fn(x) { x.id == w.id }) })
}

///|
/// Workspace `id` hidden from navigation on this device (`hide`), else shown there again (prefs.set's
/// `hiddenWorkspaces`, null taking it out): the one in view is never hidden; why not, said.
pub fn workspace_hide(src : Source, id : String, hide : Bool) -> Unit {
  if hide && @signals.untracked(fn() { workspace_in_view(src).0 }) is Some(w) && w.id == id { return }
  let entries = Map::from_array([(id, if hide { Json::boolean(true) } else { Json::null() })])
  (src.call)("prefs.set", { "hiddenWorkspaces": Json::object(entries) }, fn(result) {
    if result is Err(e) { toast_later(@sf.t("android-chat.save.failed", args=[("error", error_words(e))])) }
  })
}

///|
/// The number last put on the app's icon (-1 none yet), as a signal: what said to put it there, from what it read, is
/// built again as it is put (else what is kept of it says it again, the number put already).
// kept across runs: put back as a run begins (app_frame_reset)
let badge_told : @signals.Signal[Int] = @signals.signal(-1, same=fn(a, b) { a == b })

///|
/// Each frame signed in: the number on the app's icon (the desktop app's followBadge), the core's badge, else what is
/// wrong and what waits in every workspace; told as it changes, once the frame's builds are over.
pub fn badge_frame(c : @ui.Ctx, src : Source) -> Unit {
  let marks = src.topic("workspaceMarks", marks_asked()).get().value
  let badge = match field(marks, "badge") {
    Some(Number(_, ..)) => count(marks, "badge")
    _ =>
      match field(marks, "workspaces") {
        Some(Object(m)) => m.values().fold(init=0, fn(n, x) { n + count(Some(x), "alert") + count(Some(x), "wait") })
        _ => 0
      }
  }
  if marks is Some(_) && badge != badge_told.get() {
    c.after_build("badge", fn() {
      badge_told.set(badge)
      @ui.set_badge(badge)
    })
  }
}

///|
/// As at the start: nothing told the core, the host or the icon yet, nothing said by the system waiting.
fn app_frame_reset() -> Unit {
  badge_told.set(-1)
  told_bars.val = None
  told_dark.val = None
  cached_theme_pref.val = "system"
  on_theme_pref.val = None
  told_theme_pref.val = None
  cached_workspace.val = ""
  on_workspace_pref.val = None
  told_workspace_pref.val = None
  cached_list_query.val = ""
  on_list_query_pref.val = None
  told_list_query_pref.val = None
  board_told.val = false
  selection_intent_told.val = false
  cmd_quote_told.val = false
  attention.told = false
  attention.visible = false
  attention.focused = false
  attention.workspace = ""
  attention.new_chat = false
  attention.src = None
  cellular_pending.val = None
  share_over.set(false)
}

///|
/// Whether the app is shown (what it last told the core: `client.focus`); before it told anything, shown.
pub fn app_in_front() -> Bool {
  !attention.told || attention.visible
}
