// An agent's ask to sign in to a site, in place of its post's words ( 登录态, "Signing in from a
// card"; station vault/signin.ts): the one card a sign-in takes. Its person signs in from it with their own password
// manager, asked here as a page's login is filled from the remote screen (screen_fill.mbt: 1Password's command-line
// tool, which asks them itself, or the system's autofill service), or from the Bitwarden plugin where it is on and
// connected on this device (`password.signinFill`: the core matches, reads and sends the login itself, so none of it
// comes here), and what it gives goes to the station
// (`signin.fill`), which types it into the chat's tab step by step and sends it; nothing of it is kept here, logged or
// shown. A code the page asks that the password manager did not give is typed on the card; where only the person can go
// on (a captcha, a code by mail), the card opens the tab's screen, and they say when they signed in. Signed in, kept in
// their vault as they chose on the card (登录后存入密钥库, the default, or not), approved here in place: no card of its
// own. Answered, on screen or not, the card goes as its room closes from that moment and one line saying how it went
// comes in its place, as a vault request's does (vault_ask_card).

///|
/// What the password manager is asked of for a sign-in's card, between frames: the run of `op` under way, the logins to
/// pick from (signals: what is made once of the card follows them), whose they are (`source`: "" 1Password's,
/// "bitwarden" the plugin's, picked by its item's id), and what was had of the one picked.
priv struct SignInRun {
  run : @signals.Signal[@hostapi.OpRun?]
  choices : @signals.Signal[Array[@hostapi.PasswordLogin]]
  /// Item waiting for explicit user confirmation in `confirm_manual`.
  confirm_item : @signals.Signal[@hostapi.PasswordLogin?]
  manual_query : @signals.Signal[String]
  manual_offset : @signals.Signal[Int]
  manual_total : @signals.Signal[Int]
  manual_has_more : @signals.Signal[Bool]
  mut manual_req_seq : Int
  mut source : String
  /// the chat's session, which the core finds where it is now by (a chat moved to another station: its card's)
  mut session : String
  /// the station the Bitwarden list said its logins go to (its address): a pick is held to it
  mut expect : String
  /// true when the login was manually picked without a URI match
  mut manual : Bool
  /// station and origin confirmed by the user for a manual 1Password fill (abort if either changes before send)
  mut confirmed_station : String
  mut confirmed_origin : String
  mut picked : String
  mut vault : String
  mut username : String
  mut password : String
}

///|
// kept across runs: emptied by signin_reset
let signin_runs : @sf.LiveMap[String, SignInRun] = @sf.LiveMap::new()

///|
/// Where each card's asking is (by its id): "" nothing asked, listing / getting / otp (1Password asked), auto (the
/// system's autofill service offers its logins), bitwarden (the Bitwarden plugin asked), choosing (logins to pick from),
/// sending / denying (to the station),
/// said (why it did not fill: `signin_notes`).
let signin_steps : @sf.LiveMap[String, String] = @sf.LiveMap::new()

///|
let signin_notes : @sf.LiveMap[String, String] = @sf.LiveMap::new()

///|
/// Where each card's Bitwarden login would go, as the core names it (the station's name): said over its logins to pick.
let signin_bitwarden_to : @sf.LiveMap[String, String] = @sf.LiveMap::new()

///|
/// Whether the current sign-in card filled via Bitwarden (so a follow-up code prompt names its exact `origin`).
let signin_bitwarden_used : @sf.LiveMap[String, Bool] = @sf.LiveMap::new()

///|
/// Whether each card's sign-in is to be kept in the vault (its menu's choice; kept unless said otherwise).
let signin_keep : @sf.LiveMap[String, Bool] = @sf.LiveMap::new()

///|
/// The keep menu open (its card's id).
let signin_menu : Ref[String] = Ref("")

///|
/// The vault requests keeping a sign-in this device approved (asked, or failed): approved once.
let signin_saving : @sf.LiveMap[String, String] = @sf.LiveMap::new()

///|
/// Each card's code field.
let signin_code : Map[String, @ui.Field] = Map([])

///|
fn signin_reset() -> Unit {
  signin_runs.clear()
  signin_steps.clear()
  signin_notes.clear()
  signin_bitwarden_to.clear()
  signin_bitwarden_used.clear()
  signin_keep.clear()
  signin_menu.val = ""
  signin_saving.clear()
  signin_code.clear()
  @hostapi.op_list_cache_reset()
}

///|
fn signin_run(id : String) -> SignInRun {
  match signin_runs.get(id) {
    Some(r) => r
    None => {
      let r = {
        run: @signals.signal_ref(None),
        choices: @signals.signal([]),
        confirm_item: @signals.signal(None),
        manual_query: @signals.signal(""),
        manual_offset: @signals.signal(0),
        manual_total: @signals.signal(0),
        manual_has_more: @signals.signal(false),
        manual_req_seq: 0,
        source: "",
        session: "",
        expect: "",
        manual: false,
        confirmed_station: "",
        confirmed_origin: "",
        picked: "",
        vault: "",
        username: "",
        password: "",
      }
      signin_runs[id] = r
      r
    }
  }
}

///|
/// Let go of what was asked for card `id`: the run stopped, what it gave forgotten.
fn signin_stop(id : String) -> Unit {
  match signin_runs.get(id) {
    Some(r) => {
      match r.run.untracked() {
        Some(run) => run.end()
        None => ()
      }
      if signin_steps.get(id) == Some("auto") {
        @hostapi.autofill_end()
      }
    }
    None => ()
  }
  signin_runs.remove(id)
  signin_steps.remove(id)
  signin_notes.remove(id)
  signin_bitwarden_to.remove(id)
}

///|
fn signin_said(id : String, note : String) -> Unit {
  signin_stop(id)
  signin_notes[id] = note
  signin_steps[id] = "said"
}

///|
/// Whether this device can ask a password manager for a login: 1Password's tool (macOS, Windows), else the system's
/// autofill service (Android).
fn signin_manager() -> Bool {
  @hostapi.passwords() || @hostapi.autofill()
}

///|
/// 用 1Password 登录 pressed: the password manager asked for the site's logins.
fn signin_start(core : @settings.Core, station : String, ask : SignInAsk) -> Unit {
  signin_stop(ask.id)
  signin_bitwarden_used.remove(ask.id)
  if !@hostapi.passwords() && @hostapi.autofill_ask(ask.site) {
    signin_steps[ask.id] = "auto"
    return
  }
  let cached = @hostapi.op_list_cached_for(ask.site)
  if cached.length() == 1 {
    signin_pick(core, station, ask, cached[0])
    return
  }
  if cached.length() > 1 {
    signin_run(ask.id).choices.set(cached)
    signin_steps[ask.id] = "choosing"
    return
  }
  let cached_all = signin_op_cached_all()
  if !cached_all.is_empty() && signin_op_can_manual(ask) {
    signin_op_no_match(ask, cached_all)
    return
  }
  signin_op(core, station, ask, ["item", "list", "--categories", "Login", "--format", "json"], "listing")
}

let signin_op_all_cache_json : Ref[String] = Ref("")

let signin_op_all_cache_at : Ref[Double] = Ref(-1.0)

let signin_op_all_ttl_ms : Double = 60000.0

fn signin_op_all_cache_keep(listed : String) -> Unit {
  signin_op_all_cache_json.val = listed
  signin_op_all_cache_at.val = @hostapi.now()
}

fn signin_op_all_cache_reset() -> Unit {
  signin_op_all_cache_json.val = ""
  signin_op_all_cache_at.val = -1.0
}

fn signin_op_all_logins(listed : String) -> Array[@hostapi.PasswordLogin] {
  let out : Array[@hostapi.PasswordLogin] = []
  let v = @json.parse(listed) catch { _ => return out }
  guard v is Array(items) else { return out }
  for it in items {
    guard it is Object(o) else { continue }
    let str = fn(k : String) {
      match o.get(k) {
        Some(String(s)) => s
        _ => ""
      }
    }
    let id = str("id")
    if id == "" {
      continue
    }
    let username = match o.get("additional_information") {
      Some(String(s)) => s
      _ => ""
    }
    let vault = match o.get("vault") {
      Some(Object(vo)) =>
        match vo.get("id") {
          Some(String(s)) => s
          _ => ""
        }
      _ => ""
    }
    out.push({ id, title: str("title"), username, vault })
  }
  out
}

fn signin_op_cached_all() -> Array[@hostapi.PasswordLogin] {
  if signin_op_all_cache_at.val < 0.0 || signin_op_all_cache_json.val == "" {
    return []
  }
  if @hostapi.now() - signin_op_all_cache_at.val >= signin_op_all_ttl_ms {
    signin_op_all_cache_reset()
    return []
  }
  signin_op_all_logins(signin_op_all_cache_json.val)
}

///|
/// Whether 1Password manual pick can be enforced with an exact-origin check at the station:
/// requires a canonical secure ASCII origin and a non-Farview Chrome tab (otherwise fall back to on-screen sign-in).
fn signin_op_can_manual(ask : SignInAsk) -> Bool {
  !ask.farview && is_canonical_ascii_origin(ask.origin)
}

///|
/// No 1Password login matched `ask.site`, though the vault has other logins and the station can enforce `ask.origin`:
/// offer one-use manual item selection.
fn signin_op_no_match(ask : SignInAsk, all : Array[@hostapi.PasswordLogin]) -> Unit {
  signin_stop(ask.id)
  let run = signin_run(ask.id)
  run.source = ""
  run.choices.set(all)
  run.manual_query.set("")
  run.manual_offset.set(0)
  run.manual_total.set(all.length())
  run.manual_has_more.set(all.length() > signin_manual_limit)
  signin_notes[ask.id] = @sf.t("android-misc.screen.fill.none", args=[("host", ask.site)])
  signin_steps[ask.id] = "no_match"
}

///|
/// 手动选择条目 pressed after no match: open paginated manual selection.
fn signin_pick_manual(core : @settings.Core, station : String, session : String, ask : SignInAsk) -> Unit {
  let run = signin_run(ask.id)
  run.confirm_item.set(None)
  run.confirmed_station = ""
  run.confirmed_origin = ""
  run.manual = true
  run.manual_query.set("")
  run.manual_offset.set(0)
  if run.source == "bitwarden" {
    let sess = if run.session != "" { run.session } else { session }
    signin_bitwarden_page(core, station, sess, ask, "", 0)
    return
  }
  let total = run.choices.untracked().length()
  run.manual_total.set(total)
  run.manual_has_more.set(total > signin_manual_limit)
  signin_steps[ask.id] = "choosing_manual"
}

///|
/// Request one paginated manual-search page from Bitwarden in core without clearing the card's search input.
fn signin_bitwarden_page(
  core : @settings.Core,
  station : String,
  session : String,
  ask : SignInAsk,
  query : String,
  offset : Int,
) -> Unit {
  let run = signin_run(ask.id)
  run.source = "bitwarden"
  run.session = session
  run.manual = true
  run.manual_query.set(query)
  run.manual_offset.set(offset)
  run.manual_req_seq = run.manual_req_seq + 1
  let seq = run.manual_req_seq
  if signin_steps.get(ask.id) != Some("choosing_manual") {
    signin_steps[ask.id] = "bitwarden"
  }
  let params : Array[(String, Json)] = [
    ("workspace", @settings.str(@settings.workspace_of(station))),
    ("station", @settings.str(station)),
    ("session", @settings.str(session)),
    ("id", @settings.str(ask.id)),
    ("site", @settings.str(ask.origin)),
    ("keep", Json::boolean(signin_keep.get(ask.id).unwrap_or(true))),
    ("manual", Json::boolean(true)),
    ("query", @settings.str(query)),
    ("offset", Json::number(offset.to_double())),
    ("limit", Json::number(signin_manual_limit.to_double())),
  ]
  (core.call)("password.signinFill", @settings.obj(params), fn(r) {
    match signin_runs.get(ask.id) {
      Some(cur) if cur.manual_req_seq == seq => ()
      _ => return
    }
    match r {
      Err(e) => signin_said(ask.id, @settings.error_text(e))
      Ok(v) => {
        let found = @settings.items(Some(v), "choices").map(fn(c) {
          ({ id: @settings.text(Some(c), "id"), title: @settings.text(Some(c), "name"), username: @settings.text(Some(c), "username"), vault: "" } : @hostapi.PasswordLogin)
        })
        let cur = signin_run(ask.id)
        cur.expect = @settings.text(Some(v), "stationAddress")
        signin_bitwarden_to[ask.id] = @settings.text(Some(v), "station")
        cur.choices.set(found)
        cur.manual_total.set(@settings.number(Some(v), "total").to_int())
        cur.manual_offset.set(@settings.number(Some(v), "offset").to_int())
        cur.manual_has_more.set(@settings.flag(Some(v), "hasMore"))
        signin_steps[ask.id] = "choosing_manual"
      }
    }
  })
}

///|
/// A manual choice was clicked in `choosing_manual`: require explicit confirmation of item, exact origin, and station.
fn signin_stage_manual(ask : SignInAsk, l : @hostapi.PasswordLogin) -> Unit {
  let r = signin_run(ask.id)
  r.manual = true
  r.confirmed_station = ""
  r.confirmed_origin = ""
  r.confirm_item.set(Some(l))
  signin_steps[ask.id] = "confirm_manual"
}

///|
/// User confirmed the staged manual item: bind confirmed station & origin and send via exact-origin `fill-for`.
fn signin_confirm_send(core : @settings.Core, station : String, ask : SignInAsk) -> Unit {
  let r = signin_run(ask.id)
  guard r.confirm_item.untracked() is Some(l) else { return }
  if r.source == "bitwarden" {
    signin_bitwarden(core, station, r.session, ask, item=l.id, account=l.username, expect=r.expect, manual=r.manual)
    return
  }
  if !signin_op_can_manual(ask) {
    signin_said(ask.id, @sf.t("android-misc.screen.fill.none", args=[("host", ask.site)]))
    return
  }
  r.choices.set([])
  r.confirm_item.set(None)
  r.confirmed_station = station
  r.confirmed_origin = ask.origin
  r.picked = l.id
  r.vault = l.vault
  signin_op(core, station, ask, op_item_get_args(l, fields=false), "getting")
}

///|
/// Return from `confirm_manual` back to the manual picker list.
fn signin_back_to_manual(ask : SignInAsk) -> Unit {
  let r = signin_run(ask.id)
  r.confirm_item.set(None)
  r.confirmed_station = ""
  r.confirmed_origin = ""
  signin_steps[ask.id] = "choosing_manual"
}

///|
fn signin_op(_core : @settings.Core, _station : String, ask : SignInAsk, args : Array[String], step : String) -> Unit {
  match @hostapi.op_run(args) {
    Some(r) => {
      signin_run(ask.id).run.set(Some(r))
      signin_steps[ask.id] = step
    }
    None => signin_said(ask.id, @sf.t("android-misc.screen.fill.noOp"))
  }
}

///|
/// One of the site's logins picked (or the only one): its account, password and any TOTP asked in one call.
fn signin_pick(core : @settings.Core, station : String, ask : SignInAsk, l : @hostapi.PasswordLogin) -> Unit {
  let r = signin_run(ask.id)
  if r.source == "bitwarden" {
    signin_bitwarden(core, station, r.session, ask, item=l.id, account=l.username, expect=r.expect, manual=r.manual)
    return
  }
  r.choices.set([])
  r.picked = l.id
  r.vault = l.vault
  signin_op(core, station, ask, op_item_get_args(l, fields=false), "getting")
}

///|
/// Whether `s` is a canonical secure ASCII origin (`https://`, or loopback `http://localhost` / `http://127.0.0.1`,
/// with lower-case LDH labels or canonical IPv4 and optional non-default port 1..65535): anything else (non-loopback
/// `http:`, Unicode/IDNA, percent-encoding, IPv6, bare host, path) is not offered Bitwarden on the card.
fn is_canonical_ascii_origin(s : String) -> Bool {
  let (scheme, rest) = if s.has_prefix("https://") {
    ("https", s.exact_view(start=8).to_owned())
  } else if s.has_prefix("http://") {
    ("http", s.exact_view(start=7).to_owned())
  } else {
    return false
  }
  if rest == "" {
    return false
  }
  let (host, port) = match rest.find(":") {
    Some(i) => (rest.exact_view(end=i).to_owned(), rest.exact_view(start=i + 1).to_owned())
    None => (rest, "")
  }
  if scheme == "http" && host != "localhost" && host != "127.0.0.1" {
    return false
  }
  if port != "" {
    if port.length() > 5 {
      return false
    }
    let mut n = 0
    for idx, ch in port {
      if ch < '0' || ch > '9' {
        return false
      }
      if idx == 0 && ch == '0' {
        return false
      }
      n = n * 10 + (ch.to_int() - '0'.to_int())
    }
    if n < 1 || n > 65535 {
      return false
    }
    if (scheme == "http" && n == 80) || (scheme == "https" && n == 443) {
      return false
    }
  }
  if host == "" || host.length() > 253 {
    return false
  }
  let labels = host.split(".").map(fn(p) { p.to_owned() }).to_array()
  if labels.is_empty() {
    return false
  }
  // Check canonical IPv4 (4 decimal octets 0..255, no leading zeros)
  let mut all_numeric_ipv4 = labels.length() == 4
  if all_numeric_ipv4 {
    for lbl in labels {
      if lbl == "" || lbl.length() > 3 {
        all_numeric_ipv4 = false
        break
      }
      let mut v = 0
      for idx, ch in lbl {
        if ch < '0' || ch > '9' || (idx == 0 && lbl.length() > 1 && ch == '0') {
          all_numeric_ipv4 = false
          break
        }
        v = v * 10 + (ch.to_int() - '0'.to_int())
      }
      if !all_numeric_ipv4 || v > 255 {
        all_numeric_ipv4 = false
        break
      }
    }
  }
  if all_numeric_ipv4 {
    return true
  }
  // Reject all-numeric last label (e.g. IPv4 shorthand `127.1`)
  let last = labels[labels.length() - 1]
  let mut last_all_digits = last != ""
  for ch in last {
    if ch < '0' || ch > '9' {
      last_all_digits = false
      break
    }
  }
  if last_all_digits {
    return false
  }
  for lbl in labels {
    if lbl == "" || lbl.length() > 63 {
      return false
    }
    for idx, ch in lbl {
      let is_alnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
      if !is_alnum && !(ch == '-' && idx > 0 && idx < lbl.length() - 1) {
        return false
      }
    }
  }
  true
}

///|
/// Whether the Bitwarden plugin is on and connected on this device for `station`'s workspace (the core's `passwords`
/// view, read where the plugin can be: not on the web, not on Farview or older cards missing `farview`, and only when
/// `origin` is present and canonical ASCII): its button is offered only then.
fn signin_bitwarden_on(core : @settings.Core, station : String, ask : SignInAsk) -> Bool {
  if ask.farview || !is_canonical_ascii_origin(ask.origin) || @ui.platform() == 4 || !(@sfbase.passwords_plugin_enabled.val)() {
    return false
  }
  let view = (core.topic)("passwords", { "workspace": @settings.str(@settings.workspace_of(station)) }).get().value
  @settings.flag(view, "enabled") && @settings.flag(view, "connected")
}

///|
/// 用 Bitwarden 登录 pressed: the core matches the site's logins in the plugin, and they come to be picked (one too),
/// saying the station each would go to. One of them picked (`item`), the core asks the person's presence naming the
/// account and the station (the pick held to the station and account the list showed), and sends its account,
/// password, code and URI rules to the station itself, which decides by them which page takes it. Locked with biometrics,
/// the core unlocks it first; else it says where.
fn signin_bitwarden(
  core : @settings.Core,
  station : String,
  session : String,
  ask : SignInAsk,
  item? : String = "",
  account? : String = "",
  expect? : String = "",
  manual? : Bool = false,
) -> Unit {
  signin_stop(ask.id)
  signin_steps[ask.id] = "bitwarden"
  let params : Array[(String, Json)] = [
    ("workspace", @settings.str(@settings.workspace_of(station))),
    ("station", @settings.str(station)),
    ("session", @settings.str(session)),
    ("id", @settings.str(ask.id)),
    ("site", @settings.str(ask.origin)),
    ("keep", Json::boolean(signin_keep.get(ask.id).unwrap_or(true))),
  ]
  if manual {
    params.push(("manual", Json::boolean(true)))
  }
  if item != "" {
    params.push(("itemId", @settings.str(item)))
    params.push(("confirmed", Json::boolean(true)))
    params.push(("account", @settings.str(account)))
    params.push(("expect", @settings.str(expect)))
  }
  (core.call)("password.signinFill", @settings.obj(params), fn(r) {
    match r {
      Err(e) =>
        if !manual && item == "" && @settings.text(Some(e), "code") == "password_no_match" {
          signin_stop(ask.id)
          let run = signin_run(ask.id)
          run.source = "bitwarden"
          run.session = session
          signin_notes[ask.id] = @settings.error_text(e)
          signin_steps[ask.id] = "no_match"
        } else {
          signin_said(ask.id, @settings.error_text(e))
        }
      Ok(v) => {
        let found = @settings.items(Some(v), "choices").map(fn(c) {
          ({ id: @settings.text(Some(c), "id"), title: @settings.text(Some(c), "name"), username: @settings.text(Some(c), "username"), vault: "" } : @hostapi.PasswordLogin)
        })
        let is_manual = manual || @settings.flag(Some(v), "manual")
        if found.is_empty() {
          if item != "" {
            signin_bitwarden_used[ask.id] = true
          }
          signin_steps.remove(ask.id)
        } else {
          let run = signin_run(ask.id)
          run.source = "bitwarden"
          run.session = session
          run.expect = @settings.text(Some(v), "stationAddress")
          run.manual = is_manual
          signin_bitwarden_to[ask.id] = @settings.text(Some(v), "station")
          run.choices.set(found)
          if is_manual {
            run.manual_total.set(@settings.number(Some(v), "total").to_int())
            run.manual_offset.set(@settings.number(Some(v), "offset").to_int())
            run.manual_has_more.set(@settings.flag(Some(v), "hasMore"))
          }
          signin_steps[ask.id] = if is_manual { "choosing_manual" } else { "choosing" }
        }
      }
    }
  })
}

///|
/// The run under way ended: what it said taken (once).
fn signin_took(core : @settings.Core, station : String, ask : SignInAsk) -> Unit {
  let r = signin_run(ask.id)
  guard r.run.untracked() is Some(run) else { return }
  guard @signals.untracked(fn() { run.done() }) is Some(d) else { return }
  run.end()
  r.run.set(None)
  let step = signin_steps.get(ask.id).unwrap_or("")
  if r.manual && r.source == "" && (step == "getting" || step == "otp") {
    if r.confirmed_station == "" || r.confirmed_station != station || r.confirmed_origin != ask.origin {
      signin_stop(ask.id)
      return
    }
  }
  // (a login without a one-time code: sent without one; the page asks it on the card if it wants one)
  if step == "otp" {
    let code = if d.code == 0 { d.out.trim(chars=" \n").to_owned() } else { "" }
    signin_send(core, station, ask, r.username, r.password, code)
    return
  }
  match d.trouble() {
    Some(t) => {
      if step == "getting" {
        @hostapi.op_list_cache_reset()
        signin_op_all_cache_reset()
      }
      signin_said(ask.id, op_trouble_words(t))
      return
    }
    None => ()
  }
  match step {
    "listing" => {
      @hostapi.op_list_cache_keep(d.out)
      signin_op_all_cache_keep(d.out)
      let found = @hostapi.logins_for(d.out, ask.site)
      if found.is_empty() {
        let all = signin_op_all_logins(d.out)
        if all.is_empty() || !signin_op_can_manual(ask) {
          signin_said(ask.id, @sf.t("android-misc.screen.fill.none", args=[("host", ask.site)]))
        } else {
          signin_op_no_match(ask, all)
        }
      } else if found.length() == 1 {
        signin_pick(core, station, ask, found[0])
      } else {
        r.choices.set(found)
        signin_steps[ask.id] = "choosing"
      }
    }
    "getting" => {
      let (username, password, code, has_otp) = @hostapi.login_secret(d.out)
      if username == "" && password == "" {
        signin_said(ask.id, @sf.t("android-misc.screen.fill.empty"))
        return
      }
      r.username = username
      r.password = password
      // (a full item JSON already holds the live `totp` code; fall back to `--otp` only when an OTP field lacked one)
      if has_otp && code == "" {
        signin_op(core, station, ask, op_item_otp_args(r.picked, r.vault), "otp")
      } else {
        signin_send(core, station, ask, username, password, code)
      }
    }
    _ => ()
  }
}

///|
/// What the password manager gave sent to the station, for the card's site only (the station types it into the tab
/// only while it is on that site); forgotten here once it went.
fn signin_send(core : @settings.Core, station : String, ask : SignInAsk, username : String, password : String, code : String) -> Unit {
  let manual_op = match signin_runs.get(ask.id) {
    Some(r) if r.manual && r.source == "" => true
    _ => false
  }
  if manual_op {
    let target_ok = match signin_runs.get(ask.id) {
      Some(r) => r.confirmed_station != "" && r.confirmed_station == station && r.confirmed_origin == ask.origin
      None => false
    }
    if !target_ok {
      signin_stop(ask.id)
      return
    }
    if !signin_op_can_manual(ask) {
      signin_said(ask.id, @sf.t("android-misc.screen.fill.none", args=[("host", ask.site)]))
      return
    }
  }
  let login : Map[String, Json] = Map([])
  if username != "" {
    login["username"] = Json::string(username)
  }
  if password != "" {
    login["password"] = Json::string(password)
  }
  if code != "" {
    login["code"] = Json::string(code)
  }
  signin_stop(ask.id)
  signin_steps[ask.id] = "sending"
  // (the login an object: the core's doing keeps no copy of it)
  let fields : Map[String, Json] = {
    "station": Json::string(station),
    "id": Json::string(ask.id),
    "login": Json::object(login),
    "keep": Json::boolean(signin_keep.get(ask.id).unwrap_or(true)),
  }
  if manual_op {
    fields["origin"] = Json::string(ask.origin)
  }
  let params : Json = Json::object(fields)
  (core.call)("signin.fill", params, fn(r) {
    match r {
      Ok(_) => signin_steps.remove(ask.id)
      Err(e) => signin_said(ask.id, @sf.t("android-misc.signin.failed", args=[("why", @settings.error_text(e))]))
    }
  })
}

///|
/// The person signs in on the tab's screen themselves (`done` false: the screen opened), or says they did.
fn signin_self(core : @settings.Core, station : String, ask : SignInAsk, done : Bool) -> Unit {
  if !done {
    (core.open_screen)(station, ask.screen)
  }
  (core.call)("signin.self", { "station": Json::string(station), "id": Json::string(ask.id), "done": Json::boolean(done) }, fn(r) {
    match r {
      Err(e) => (core.say)(@sf.t("android-misc.signin.failed", args=[("why", @settings.error_text(e))]))
      Ok(_) => ()
    }
  })
}

///|
/// The person cancels the sign-in: stops any password manager ask in flight and tells the station (`signin.deny`).
fn signin_deny(core : @settings.Core, station : String, ask : SignInAsk) -> Unit {
  if core.read_only != "" {
    (core.say)(core.read_only)
    return
  }
  signin_stop(ask.id)
  signin_bitwarden_used.remove(ask.id)
  signin_steps[ask.id] = "denying"
  (core.call)("signin.deny", { "station": Json::string(station), "id": Json::string(ask.id) }, fn(r) {
    match r {
      Ok(_) => ()
      Err(e) => {
        signin_steps.remove(ask.id)
        (core.say)(
          @sf.t(
            "android-misc.act.failed",
            args=[("what", @sf.t("android-misc.signin.cancelWhat")), ("error", @settings.error_text(e))],
          ),
        )
      }
    }
  })
}

///|
/// Whether a sign-in's card has nothing more to answer: it ended, and what keeps it (where it is kept) was decided.
fn signin_over(ask : SignInAsk) -> Bool {
  match ask.status {
    "denied" | "withdrawn" | "expired" | "ended" => true
    "done" => ask.save == "" || ask.kept != ""
    _ => false
  }
}

///|
fn signin_outcome_words(ask : SignInAsk) -> String {
  let site = [("site", ask.site)]
  match ask.status {
    "done" if ask.kept == "granted" => @sf.t("android-misc.signin.outcome.kept", args=site)
    "done" if ask.save != "" || !ask.keep => @sf.t("android-misc.signin.outcome.notKept", args=site)
    "done" => @sf.t("android-misc.signin.outcome.done", args=site)
    "denied" => @sf.t("android-misc.signin.outcome.denied", args=site)
    "withdrawn" => @sf.t("android-misc.signin.outcome.withdrawn", args=site)
    "expired" => @sf.t("android-misc.signin.outcome.expired", args=site)
    _ => @sf.t("android-misc.signin.outcome.ended")
  }
}

///|
/// What the card says the person is needed for, where only they can go on.
fn signin_person_words(ask : SignInAsk) -> String {
  match ask.why {
    "blocked" | "refused" | "stuck" | "self" => @sf.t("android-misc.signin.person." + ask.why)
    "elsewhere" => @sf.t("android-misc.signin.person.elsewhere", args=[("site", ask.site)])
    "agent" => @sf.t("android-misc.signin.person.agent", args=[("said", ask.said)])
    _ => @sf.t("android-misc.signin.person.stuck")
  }
}

///|
/// A code's field or a site's logins over the card's buttons, as wide as the card's foot (vault_ask's ask_typed).
// kept across runs: a value (no field of it changes)
let signin_typed : @ui.Style = @ui.css("w=Full gap=S2")

///|
/// One of 1Password's logins for the site, in their order: a full-width capsule on the faint ground, its words on one
/// line cut short where an OAuth client id is long, a chevron at its end.
// kept across runs: a value (no field of it changes)
let signin_choice_base : @ui.Style = @ui.css("row w=Full radius=Full gap=S2 align=ACenter justify=JBetween")

///|
fn signin_choice_box() -> @ui.Style {
  let h = @sf.button_height()
  let padx = @sf.card_pad - @sf.card_foot_in(h)
  signin_choice_base.then(
    @ui.style(
      h=Fixed(h),
      pl=@sf.room_of(padx),
      pr=@sf.room_of(padx),
    ),
  )
}

///|
fn signin_choice_words() -> @ui.TextStyle {
  @ui.text_style(
    size=Ui,
    leading=L5,
    weight=if @sf.theme().touch { Semibold } else { Medium },
    color=Fg,
    wrap=false,
    w=Cut,
  )
}
