// Settings and the pages under it, as still.fail's Android app has them (still.fail apps/android: app/screens/SettingsHome.kt
// and settings/*.kt: Me, Archive, Usage, Stations, Profiles, Connects, Vault, Security, Settings.kt's Workspace,
// Memory), over the core's topics and calls. The app (src/sfapp) pushes them on its page stack and hands them `Core`:
// what to read and call, and how to move between pages. Everything said is the core's (or the Chinese catalog's).

///|
/// A topic as it stands (the app's Topic): its value, why it could not be read, how often it changed.
pub(all) struct Read {
  value : Json?
  error : Json?
  version : Int
}

///|
/// The same topic as it stood: what derive(Eq) says, its version looked at first and its value last, the one JSON or
/// equal (a value set again is mostly the one it was).
pub impl Eq for Read with equal(a, b) {
  a.version == b.version && a.error == b.error && @signals.same_value(a.value, b.value)
}

///|
/// Whether this read is unconfirmed (`version < 0`: `-1` unheld placeholder, `-2` `Client::show_kept`,
/// or `<= -3` `LastSaid`) rather than a fresh value confirmed by the core (`version >= 0`).
pub fn Read::is_retained(self : Read) -> Bool {
  self.version < 0
}

///|
/// Whether this read is a fresh, confirmed value from the core (`version >= 0 && value is Some(_)`)
/// rather than an unconfirmed empty subscription (`version == 0, value == None`) or a retained/placeholder value (`version < 0`).
pub fn Read::is_confirmed(self : Read) -> Bool {
  self.version >= 0 && self.value is Some(_)
}

///|
/// Whether a station capability read (`screens` or `terminals`) is freshly confirmed by the station itself
/// in the current auth generation (`version >= 0`, `value is Some(_)`, `known == true`, `confirmed == true`, and `!outdated`).
pub fn Read::is_confirmed_known(self : Read) -> Bool {
  self.is_confirmed() && flag(self.value, "known") && flag(self.value, "confirmed") && !flag(self.value, "outdated")
}

///|
/// What the pages need of the app around them.
pub(all) struct Core {
  /// the topic `name` with its params (the core's `subscribe`)
  topic : (String, Map[String, Json]) -> @signals.Computed[Read]
  /// the core's lifetime generation and whether a retained topic value came from it; does not acquire the topic
  generation : (String, Map[String, Json]) -> (Int, Bool)
  /// a call to the core, its answer or its error to `done`
  call : (String, Json, (Result[Json, Json]) -> Unit) -> Unit
  /// a page pushed over this one
  push : (Route) -> Unit
  /// back to the page under this one
  pop : () -> Unit
  /// this page left for another in its place (a step on from it: a profile added on to choosing its models, those
  /// chosen on to its page), over the page under it as this one was
  in_place : (Route) -> Unit
  /// back to the chats (a workspace left)
  home : () -> Unit
  /// a chat opened: its station, its session, its title
  open_chat : (String, String, String) -> Unit
  /// a station's drive opened (its folders lent: src/sfapp/files_narrow.mbt), by its address
  open_drive : (String) -> Unit
  /// A pinned folder opened in the same destination as the station's files.
  open_folder : (String, String) -> Unit
  /// signing another account in (登录其他账号)
  sign_in : () -> Unit
  /// a toast
  say : (String) -> Unit
  /// a person's picture by its URL: an image's key once it is here, "" until then
  picture : (String, Int) -> String
  /// notifications turned on here: the system asked to allow them
  notify_ask : () -> Unit
  /// this device's push registration as the core now wants it (Push.sync): what `notify.set` answered (`push`), or
  /// None for what the core's `notify` says
  push_sync : (Bool?) -> Unit
  /// what the page under this one is: "chats" (Home), "settings", or "" (another)
  under : () -> String
  /// how this build's update stands (关于's version row, settings' 关于 row)
  version_now : () -> VersionNow
  /// the update's row pressed (a newer build known): downloaded now, put in place now, or the update dialog saying how
  /// it goes
  version_tap : () -> Unit
  /// 检查更新 pressed: the update dialog, still.fail cloud asked now unless a newer build is known already
  version_check : () -> Unit
  /// 自动更新 turned on (the prefs' `appUpdate` kept by the page): the newer build known downloaded as one found by itself
  update_auto_on : () -> Unit
  /// 本机 Station's installer run (the app's local_station.mbt): `true` a station downloaded and joined to this
  /// workspace (none here), `false` the one here brought up to the latest release and run as a service
  local_install : (Bool) -> Unit
  /// a web page to open (a sign-in's, Slack's): handed to the system's browser (@ui.open_url), said so where nothing
  /// took it
  open_link : (String) -> Unit
  /// a sign-in to a service as the person, its token kept in their vault (添加 › Slack 账号, an agent's card asking for
  /// one): by workspace, vault ("plain": the plain library), provider and the agent's request it answers ("" none);
  /// `done` the item's name, "" where the web's own page finishes it, or why not ("cancelled": given up)
  vault_oauth : (String, String, String, String, (Result[String, String]) -> Unit) -> Unit
  /// a page opened in the station's own browser (a sign-in's): its tab's screen in the viewer, by station and screen,
  /// gone back from by itself once the tab is gone (closed as the sign-in ends)
  open_screen : (String, String) -> Unit
  /// the system's photo picker asked for a picture (false: this host has none); its bytes given as it answers (None:
  /// called off, nothing read)
  pick_picture : ((Bytes?) -> Unit) -> Bool
  /// this device's bottom bars in the workspace in view, and the one shown
  bars : () -> (Array[Array[String]], Int)
  /// the bars changed (kept as the workspace's), the one shown
  set_bars : (Array[Array[String]], Int) -> Unit
  /// whether usage statistics and error reports go out from this device (Crashes.reporting); None where nothing is
  /// sent anyway (no host takes them, a build without PostHog's key): no row then
  reporting : () -> Bool?
  /// them turned on or off on this device (Crashes.setReporting)
  set_reporting : (Bool) -> Unit
  /// the card to share of the workspace's agents at work opened (sfpages' share_card_open)
  share_card : () -> Unit
  /// face `id` (at `index` in the faces' list; `variable`: one file for every weight) shown in itself on the fonts
  /// page: the host face its preview is given to, 0 until it is here (src/sfapp/faces.mbt)
  face_preview : (String, Int, Bool) -> Int
  /// whether face `id` is what a place is set in now (all its files here)
  face_here : (String) -> Bool
  /// why face `id` could not be had here (its files unzipped wrong), "" none
  face_failed : (String) -> String
  /// the host face the app's own code face is in, for the fonts page's 默认
  own_code_face : () -> Int
  /// the time of day (ms), for what is shown of it (剩余 N 分钟): the source's `now`
  now : () -> Double
  /// run with MBUI_READONLY=1: what is said in place of an answer sent (a vault request's); "" where answers go
  read_only : String
  /// whether the workspace's devices are asked for (the source's `asks_devices`: not in a replay of a run from before)
  devices_on : () -> Bool
  /// whether a station's page asks what of it moves (its 迁移 row: sfpages station_node.mbt): the source's
  /// `asks_station_move`, not in a replay of a run from before; where the station offers it is its own to say
  /// (`move_said`: its overview's `move.offered`)
  move_on : () -> Bool
  /// whether a station's settings page asks for its workspace memberships (`memberships`: sfpages station_node.mbt):
  /// the source's `asks_station_workspaces`, not in a replay of a run from before
  workspaces_on : () -> Bool
  /// whether a station's terminals are asked for (the source's `asks_terminals`: not in a replay of a run from before);
  /// where the station offers them is its own to say (`station_capability(s, "terminal")`)
  terminals_on : () -> Bool
}

///|
/// A page of the settings (the ones of these slices).
#derive(Eq)
pub(all) enum Route {
  /// settings itself, from the gear
  Home
  Me
  Appearance
  /// 设置 › 实验性功能
  Experimental
  /// 设置 › 项目与标签
  Projects
  /// 设置 › 项目详情（按项目名）
  Project(String)
  /// 外观 › 字体
  Fonts
  /// the workspace: its name, its people, its invitations
  Workspace
  /// security mode
  Security
  /// 安全 › 开启安全模式: what turning it on would sign
  SecurityOpen
  Vault
  Stations
  /// workspace stations overview (each station's workspaces and workspace owners)
  StationsOverview
  /// a station's page, by its address (ws/st)
  Station(String)
  /// the profiles, of every station ("") or of one
  Profiles(String)
  /// workspace profiles overview (quota pools & alerts)
  ProfilesOverview
  /// profiles sharing management, workspace-wide ("") or one station
  ProfilesManage(String)
  /// a profile's page: its station's address, its id
  Profile(String, String)
  /// the connects, of every station ("") or of one
  Connects(String)
  /// a connect's page: its station's address, its id
  Connect(String, String)
  /// every station's memory, a row each
  Memories
  /// every station's managed MCP servers
  McpServers
  /// a station's memory
  Memory(String)
  /// one of its pages: the station, the skill ("" the global memory), which part
  MemoryDoc(String, String, Int)
  Usage
  /// the archived chats (the list's filter menu, settings)
  Archive
  /// this device's adb lent to a station's agents, by the station's address
  AdbShare(String)
  /// built-in client plugins list (native apps only)
  Plugins
  /// a built-in client plugin's detail page (e.g. "bitwarden")
  Plugin(String)
  /// a new profile on a station (NewProfileScreen), by its address
  NewProfile(String)
  /// an account on several stations (ProfileAccountScreen), by its key in the workspace's profiles
  ProfileAccount(String)
  /// 全部密钥: what the vault keeps (VaultItemsScreen)
  VaultItems
  /// a secret's page (VaultItemScreen): its vault, its id
  VaultItem(String, String)
  /// the automatic decisions (AutomaticDecisionsScreen), the completion rule's page, a station's archive policy
  AutoDecisions
  /// how the person's agents are asked for progress (进度汇报)
  Progress
  AutoCompletion
  AutoPolicy(String)
  /// this device's bottom bars (BarSettingsScreen)
  BarSettings
  /// what this device keeps (KeptFilesScreen), a chat's of it: its station, its thread
  KeptFiles
  KeptChat(String, Int)
  /// what changed in still.fail (ChangelogScreen)
  Changelog
  /// about this app, from settings' 关于: this build, the changelog, the terms
  About
  /// the web desktop's page, one for every frame (src/sfpages shortcuts.mbt): 快捷键, each action's keys changed here
  Shortcuts
  /// this machine's station (local_station.mbt)
  LocalStation
  /// 网络与同步 (src/sfpages network.mbt): whether the workspaces not in view are synced too, whether stations are
  /// looked up in the DHT
  Network
  /// the wide frame's pages as the web's has them (src/sfpages notifications.mbt, permissions.mbt): 通知, 权限, 归档
  /// (whether a done chat suggests archiving it, each station's own), a station's archiving
  Notifications
  Permissions
  Archiving
  StationArchiving(String)
  /// 备份: workspace-wide backup settings and each station's backup status (src/sfpages station_copies_node.mbt)
  Backup
  /// a station's own backup configuration and restore offers, by its address
  StationBackup(String)
  /// moving a station's things to another, module by module (src/sfpages station_move_node.mbt), by its address
  StationMove(String)
  /// the prices the usage is counted at, over its days (UsagePricesScreen)
  UsagePrices(Int)
}

///|
/// How this build's update stands, as 关于's update row says it (sfbase updates.mbt update_stands): whether a newer
/// build is known at all (the row shown only then, 检查更新 a row of its own), its stage in words (有新版本 …, 正在下载 …,
/// 重启以更新到 …), the line under it ("" none), whether something is under way (a bar under them, how far as `part`: 0
/// to 1 where known), the newer build's version where one waits for the person's word ("": none), and whether newer
/// builds are asked for here at all (not on iOS, nor run from the sources).
pub(all) struct VersionNow {
  newer : Bool
  label : String
  note : String
  going : Bool
  part : Double?
  ready : String
  asks : Bool
}

///|
/// The workspace in view and the account it is reached through (AppState's WorkspaceEntry).
pub(all) struct Here {
  workspace : String
  name : String
  sub : String
  email : String
  person : String
  picture : String
}

// ---------------------------------------------------------------------------
// Reading the core's JSON (a field left out reads as nothing): the app's one reading of it, sfbase passing it on

///|
pub fn field(v : Json?, key : String) -> Json? {
  match v {
    Some(Object(m)) => m.get(key)
    _ => None
  }
}

///|
pub fn text(v : Json?, key : String) -> String {
  match field(v, key) {
    Some(String(s)) => s
    _ => ""
  }
}

///|
pub fn opt_text(v : Json?, key : String) -> String? {
  match field(v, key) {
    Some(String(s)) => Some(s)
    _ => None
  }
}

///|
pub fn flag(v : Json?, key : String) -> Bool {
  match field(v, key) {
    Some(True) => true
    _ => false
  }
}

///|
pub fn has(v : Json?, key : String) -> Bool {
  match field(v, key) {
    Some(Null) | None => false
    _ => true
  }
}

///|
pub fn number(v : Json?, key : String) -> Double {
  match field(v, key) {
    Some(Number(n, ..)) => n
    _ => 0.0
  }
}

///|
fn count(v : Json?, key : String) -> Int {
  number(v, key).to_int()
}

///|
pub fn items(v : Json?, key : String) -> Array[Json] {
  match field(v, key) {
    Some(Array(a)) => a
    _ => []
  }
}

///|
pub fn strings(v : Json?, key : String) -> Array[String] {
  items(v, key).filter_map(fn(x) {
    match x {
      String(s) => Some(s)
      _ => None
    }
  })
}

///|
/// A time of `v` in words (`time.<key>.<how>`: ago, until, full), as the core puts them in.
pub fn stamp(v : Json?, key : String, how : String) -> String {
  text(field(field(v, "time"), key), how)
}

///|
/// What a call's error says (errorText): its message, else its code.
pub fn error_text(e : Json) -> String {
  match text(Some(e), "message") {
    "" => text(Some(e), "code")
    m => m
  }
}

///|
pub fn obj(pairs : Array[(String, Json)]) -> Json {
  let m : Map[String, Json] = Map([])
  for p in pairs {
    m[p.0] = p.1
  }
  Json::object(m)
}

///|
pub fn str(v : String) -> Json {
  Json::string(v)
}

///|
pub fn join(parts : Array[String], sep : String) -> String {
  let b = StringBuilder()
  let mut first = true
  for p in parts {
    if p == "" {
      continue
    }
    if !first {
      b.write_string(sep)
    }
    b.write_string(p)
    first = false
  }
  b.to_string()
}

// ---------------------------------------------------------------------------
// What was set going (the core's `doing`: AppState.isDoing, failedOf, act)

///|
/// Whether one of `calls` about what `on` names is under way (the core's `doing` topic: its params as words).
pub fn is_doing(core : Core, calls : Array[String], on : Array[(String, String)]) -> Bool {
  for d in doing_items(core) {
    if text(Some(d), "stage") != "failed" && doing_matches(d, calls, on) {
      return true
    }
  }
  false
}

///|
/// Why one of `calls` about what `on` names failed a moment ago (the core keeps it a few seconds), if it did.
pub fn failed_of(core : Core, calls : Array[String], on : Array[(String, String)]) -> String? {
  let mut why : String? = None
  for d in doing_items(core) {
    if text(Some(d), "stage") == "failed" && doing_matches(d, calls, on) {
      why = Some(
        match text(Some(d), "error") {
          "" => tr("android-misc.failed")
          e => e
        },
      )
    }
  }
  why
}

///|
fn doing_items(core : Core) -> Array[Json] {
  items((core.topic)("doing", Map([])).get().value, "doing")
}

///|
fn doing_matches(d : Json, calls : Array[String], on : Array[(String, String)]) -> Bool {
  guard calls.contains(text(Some(d), "call")) else { return false }
  let params = field(Some(d), "params")
  for kv in on {
    if text(params, kv.0) != kv.1 {
      return false
    }
  }
  true
}

///|
/// What a call's answer says in place of its done words where what it asked is a change of a lock no station took yet:
/// its `pending` row's sentence (lock-pending.ts: what it does and what it waits for); "" where it carries none. Any
/// call's answer may carry one: every caller that says how a call ended asks this first (act, adding people, a device
/// approved face to face).
pub fn pending_said(answer : Json) -> String {
  text(field(Some(answer), "pending"), "text")
}

///|
/// What a person did, let go on by itself (AppState.act): the call made; failed, `没能<what>：<why>` said (felt as
/// something refused); gone through, `done` (when there is one) said (felt as something done) and `then` run. Answered
/// with a change of a lock no station took yet (its `pending` row: lock-pending.ts), that row's sentence is said in
/// `done`'s place, whatever the caller's words, with nothing felt: it is not done yet, and says what it waits for.
pub fn act(
  core : Core,
  what : String,
  name : String,
  params : Json,
  done? : String = "",
  then? : (Json) -> Unit = fn(_) {  },
  failed? : () -> Unit = fn() {  },
) -> Unit {
  (core.call)(name, params, fn(r) {
    match r {
      Ok(v) => {
        match pending_said(v) {
          "" =>
            if done != "" {
              (core.say)(done)
              @ui.haptic(Confirm)
            }
          waits => (core.say)(waits)
        }
        then(v)
      }
      Err(e) => {
        failed()
        // The person turned the system's prompt down themselves: nothing to say (as vault_act).
        if text(Some(e), "code") == "user_cancelled" {
          return
        }
        @ui.haptic(Reject)
        (core.say)(
          fill(
            if text(Some(e), "code") == "unconfirmed" {
              "android-misc.act.unconfirmed"
            } else {
              "android-misc.act.failed"
            },
            [("what", what), ("error", error_text(e))],
          ),
        )
      }
    }
  })
}

///|
/// The workspace's view (`workspace`, still.fail cloud's: its role, members, stations, added, invitations, relays).
pub fn workspace_view(core : Core, here : Here) -> Read {
  (core.topic)("workspace", { "workspace": str(here.workspace) }).get()
}

///|
/// The workspace's stations as a list's rows (`stations`: each one's mark, name, how it is, its machine's meters, how
/// many agents run on it, its drive), asked one way wherever a list shows them, so the core is asked them once. What a
/// row does not carry is one station's page (station_of) or a part of its overview (station_part): a list never holds
/// each station whole (the user, 2026-11-10: only what the UI shows or may show is subscribed to).
pub fn stations_of(core : Core, here : Here) -> Read {
  (core.topic)("stations", { "scope": str(here.workspace) }).get()
}

///|
/// Whether the viewer is one of the workspace's owners or admins; None until the workspace is read (Settings.kt
/// managerOf).
pub fn manager_of(core : Core, here : Here) -> Bool? {
  let w = workspace_view(core, here)
  match w.value {
    Some(_) => {
      let role = text(w.value, "role")
      Some(role == "owner" || role == "admin")
    }
    None => if w.error is Some(_) { Some(false) } else { None }
  }
}

///|
/// A role in words.
pub fn role_label(role : String) -> String {
  match role {
    "owner" => "Owner"
    "admin" => tr("android-misc.role.admin")
    "member" => tr("android-misc.role.member")
    r => r
  }
}

///|
/// A station's name from its address: what is after the workspace.
pub fn station_name(address : String) -> String {
  match address.find("/") {
    Some(i) => address.unsafe_substring(start=i + 1, end=address.length())
    None => address
  }
}

///|
/// The workspace an address (`<workspace>/<station>`) is of (the app's one reading of it: sfbase passes it on).
pub fn workspace_of(address : String) -> String {
  match address.find("/") {
    Some(i) => address.unsafe_substring(start=0, end=i)
    None => address
  }
}

///|
/// The workspace `id` and the account it is reached through, from the `workspaces` topic (AccountWorkspaces).
pub fn here_of(core : Core, id : String, name : String) -> Here {
  let ws = (core.topic)("workspaces", Map([])).get()
  match ws.value {
    Some(Array(accounts)) =>
      for a in accounts {
        for w in items(Some(a), "workspaces") {
          if text(Some(w), "id") == id {
            let acc = field(Some(a), "account")
            return {
              workspace: id,
              name: text(Some(w), "name"),
              sub: text(acc, "sub"),
              email: text(acc, "email"),
              person: text(acc, "name"),
              picture: text(acc, "picture"),
            }
          }
        }
      }
    _ => ()
  }
  { workspace: id, name, sub: "", email: "", person: "", picture: "" }
}

///|
/// The core the pages were last drawn with (what a page left lets go of: a draft of the core's).
let left_core : Ref[Core?] = Ref(None)

///|
/// A page of the settings left the stack: what it kept goes (its words looked for, a sheet of its own).
pub fn left(route : Route) -> Unit {
  match route {
    Connects(_) => connects_mine.val = false
    Station(a) => station_parts.remove(a)
    NewProfile(a) =>
      match left_core.val {
        Some(core) => new_profile_left(core, a)
        None => ()
      }
    // Each VaultItem page instance owns and disposes its own plaintext/visibility/pending state via View::on_rest and
    // View::owns so leaving one instance never clears another concurrent instance of the same item.
    VaultItem(_, _) => ()
    AutoCompletion | AutoPolicy(_) =>
      match left_core.val {
        Some(core) => decisions_left(core, route)
        None => ()
      }
    KeptFiles => {
      kept.chats.set(None)
      kept.drive.set(0.0)
      kept.loose.set([])
      kept.asked.set(kept.asked.get() + 1)
      kept_all.set(false)
    }
    _ => ()
  }
}

///|
/// A place of the bottom bar's left the stack for good: what its page kept goes (Profile's 概览 its own).
pub fn place_left(name : String) -> Unit {
  match route_of(name) {
    Some(r) => left(r)
    None => ()
  }
}

///|
/// As at the start: nothing chosen, no sheet (tests).
pub fn reset() -> Unit {
  local_said_kept.val = None
  browser_tabs_seen.clear()
  tabs_made.val = 0
  vault_ask_reset()
  keymap_reset()
  login_marked.val = None
  station_parts.clear()
  station_network_open.clear()
  lock_prompts_reset()
  vault_prompts_reset()
  fonts_at.set(0)
  fonts_script_at.set(0)
  adb_reset()
  keyed_fields.clear()
  notify_switched.set(None)
  connects_mine.val = false
  chosen.clear()
  chosen_seq.clear()
  features_reset()
  builtin_open.clear()
  panels_core.set(None)
  frame_core.val = None
  at_root.val = false
  root_top.val = 0.0
  @sf.named_actions.val = None
  wide.val = false
  status_top.val = 0.0
  nav_foot.val = 0.0
  bar_room.val = 0.0
  wide_deep.val = false
  // the pages' own state (settings complete): drafts, fields filled once, what was being done, as a run starts
  login_state.copied.clear()
  login_state.manual.clear()
  login_state.error.clear()
  login_state.seen.clear()
  profile_forms.val = 0
  machine_sessions.clear()
  machine_sessions_asked.clear()
  adding.existing.set(false)
  adding.made.set(None)
  adding.error.set("")
  adding.known.set([])
  adding.took.clear()
  adding.order.clear()
  adding.picked.set("")
  adding.serial.set(0)
  mark_pictures.val = 0
  env_form.val = 0
  versions_state.updating.clear()
  versions_state.checking.clear()
  versions_state.switching.clear()
  versions_state.turning.clear()
  versions_state.failed.clear()
  recovery_words.clear()
  recovery_words_turned.set(0)
  vault_serial.val = 0
  // the drafts each page opened of the core (a form a station, a new connect's, a profile's, a Slack app's): a run
  // opens its own
  policy_forms.clear()
  // what this device keeps, asked of a run's own core
  kept.chats.set(None)
  kept.drive.set(0.0)
  kept.loose.set([])
  kept.asked.set(0)
  kept.read.set(-1)
  kept_all.set(false)
  new_profiles.clear()
  vault_instances_reset()
  left_core.val = None
  fixture_reset()
}

///|
/// Whether every frame makes `r`'s page once as nodes of the window's tree (narrow_made, pane_made, tape_made), as a page
/// of the stack and as a place: its old view gone.
pub fn made_once(r : Route) -> Bool {
  r is (About | Changelog | Memories | McpServers | Memory(_) | MemoryDoc(_, _, _) | Archive | Archiving | StationArchiving(_) | Backup | StationBackup(_) | StationMove(_) | AutoDecisions | Progress | Usage | UsagePrices(_) | Shortcuts | Network | Notifications | AutoCompletion | Permissions | AutoPolicy(_) | Appearance | Experimental | Projects | Project(_) | LocalStation | Security | SecurityOpen | Workspace | Vault | VaultItems | VaultItem(_, _) | AdbShare(_) | Plugins | Plugin(_) | KeptFiles | KeptChat(_, _) | Connects(_) | Connect(_, _) | Profile(_, _) | NewProfile(_) | Station(_) | Me | Fonts | BarSettings | Home | Stations | StationsOverview | Profiles(_) | ProfilesOverview | ProfilesManage(_) | ProfileAccount(_))
}

///|
/// A page by its name, for opening one from the start (MBUI_FIXTURE=settings-<name>, a scripted run): home, me,
/// appearance, fonts, workspace, security, vault, vault-items, stations, station:<address>, profiles, profile-account:<key>, connects, memories, memory:<address>,
/// usage, archive.
pub fn route_of(name : String) -> Route? {
  match name {
    "" | "home" => Some(Home)
    "me" => Some(Me)
    "appearance" => Some(Appearance)
    "experimental" => Some(Experimental)
    "projects" => Some(Projects)
    "fonts" => Some(Fonts)
    "workspace" => Some(Workspace)
    "security" => Some(Security)
    "security-open" => Some(SecurityOpen)
    "vault" => Some(Vault)
    "vault-items" => Some(VaultItems)
    "plugins" => Some(Plugins)
    "plugin-bitwarden-connect" | "plugin-bitwarden-connected" => Some(Plugin("bitwarden"))
    "stations" => Some(Stations)
    "stations-overview" => Some(StationsOverview)
    "profiles" => Some(Profiles(""))
    "profiles-overview" => Some(ProfilesOverview)
    "profiles-manage" => Some(ProfilesManage(""))
    "connects" => Some(Connects(""))
    "memories" => Some(Memories)
    "mcp" => Some(McpServers)
    "usage" => Some(Usage)
    "archive" => Some(Archive)
    "decisions-settings" => Some(AutoDecisions)
    "progress" => Some(Progress)
    "completion" => Some(AutoCompletion)
    "bars" => Some(BarSettings)
    "kept" => Some(KeptFiles)
    "changelog" => Some(Changelog)
    "about" => Some(About)
    "shortcuts" => Some(Shortcuts)
    "network" => Some(Network)
    // (版本, a page of the desktop's once: this build and a newer one are 关于's on every screen)
    "version" => Some(About)
    "local-station" => Some(LocalStation)
    "notifications" => Some(Notifications)
    "permissions" => Some(Permissions)
    "archiving" => Some(Archiving)
    "backup" => Some(Backup)
    _ =>
      match name.find(":") {
        Some(i) => {
          let what = name.unsafe_substring(start=0, end=i)
          let arg = name.unsafe_substring(start=i + 1, end=name.length())
          // address#id where a page is something of a station's
          let (address, id) = match arg.find("#") {
            Some(k) => (arg.unsafe_substring(start=0, end=k), arg.unsafe_substring(start=k + 1, end=arg.length()))
            None => (arg, "")
          }
          match what {
            "project" => Some(Project(arg))
            "station" => Some(Station(arg))
            "adb" => Some(AdbShare(arg))
            "plugin" => Some(Plugin(arg))
            // (the person's own lock's page of before: the devices that approve phone debugging are 共享调试's now,
            // the user, 2026-11-10; its links keep working)
            "personal-lock" => Some(AdbShare(""))
            "new-profile" => Some(NewProfile(arg))
            "vault-item" => Some(VaultItem(address, id))
            "policy" => Some(AutoPolicy(arg))
            "archiving" => Some(StationArchiving(arg))
            "backup" => Some(StationBackup(arg))
            "move" => Some(StationMove(arg))
            "prices" => Some(UsagePrices(int_of(arg, 7)))
            "memory" => Some(Memory(arg))
            "memory-doc" => Some(MemoryDoc(address, id, 0))
            "profiles" => Some(Profiles(arg))
            "profiles-manage" => Some(ProfilesManage(arg))
            "profile" => Some(Profile(address, id))
            // (an account on several stations, by its key in the workspace's profiles)
            "profile-account" => Some(ProfileAccount(arg))
            // (the pages its models were ticked on, gone: every model it lists runs, 2026-11-02)
            "pick-models" | "profile-models" => Some(Profile(address, id))
            "connects" => Some(Connects(arg))
            "connect" => Some(Connect(address, id))
            _ => None
          }
        }
        None => None
      }
  }
}

///|
/// The number `s` writes (digits only), else `or_else`.
fn int_of(s : String, or_else : Int) -> Int {
  if s == "" {
    return or_else
  }
  let mut n = 0
  for ch in s {
    if ch < '0' || ch > '9' {
      return or_else
    }
    n = n * 10 + (ch.to_int() - 48)
  }
  n
}

///|
/// `core` as what a page will show is drawn over it in its bones (@sf.waiting's `sample`: made of made-up words): its
/// topics say nothing and its calls are never answered, so what is only shown asks the real core for nothing.
pub fn Core::quiet(self : Core) -> Core {
  {
    ..self,
    topic: fn(_, _) { @signals.computed(fn(_) { { value: None, error: None, version: 0 } }) },
    generation: fn(_, _) { (0, true) },
    call: fn(_, _, _) {  },
    picture: fn(_, _) { "" },
  }
}

///|
using @sf {
  dmax,
}

///|
/// The `done` of a call whose answer nobody reads (a call told and let go: `(core.call)("lockPrompt.hide", p,
/// answer_unread)`): what asks the core gives it no `on_done` (@core.call), so its answer, taken as it comes, runs
/// nothing, builds nothing and is awaited by nothing; the call goes all the same. An empty `done` of a call's own is
/// refused (detlint's `empty-on-done`): to the core it would be a reader, its answer awaited and the frame after it
/// built whole for nothing. sfbase's `answer_unread` is this one.
pub let answer_unread : (Result[Json, Json]) -> Unit = fn(_) { () }

///|
/// A station's terminal opened (`"new"` opens a new one), by station, terminal id and initial folder: the app's, set as
/// it makes its cores (sfbase's settings_core), not a field of `Core`, whose shape every unit that reads one is
/// compiled by.
// kept across runs: the app's, said once as it starts
pub let open_terminal_of : Ref[(String, String, String, Bool) -> Unit] = Ref(fn(_, _, _, _) {  })
