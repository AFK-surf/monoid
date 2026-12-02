// Stations overview page (Route::StationsOverview): shows every full station and tasks-only rig in the current
// workspace together with its online status, every workspace it belongs to (home first), and each workspace's owner(s).
// Clicking any station or rig opens its detail page.

///|
/// Concise one-line summary of the workspace's stations for the Stations sidebar `概览` row and narrow list entry.
/// Counts multi-workspace stations and rigs from `ws_view.station_memberships` when available (including stations homed
/// here and shared elsewhere, and shared rigs); falls back to `joined` on full stations for non-managers or older clouds.
pub fn stations_overview_summary(stations : Array[Json], rigs : Array[Json], ws_view? : Json? = None) -> String {
  let total = stations.length() + rigs.length()
  if total == 0 {
    return ""
  }
  let mut online = 0
  let known : Map[String, Bool] = Map([])
  for st in stations {
    if flag(Some(st), "online") {
      online += 1
    }
    let id = text(Some(st), "id")
    if id != "" {
      known[id] = true
    }
  }
  for r in rigs {
    if flag(Some(r), "reached") {
      online += 1
    }
    let id = text(Some(r), "id")
    if id != "" {
      known[id] = true
    }
  }
  let mut shared = 0
  match field(ws_view, "station_memberships") {
    Some(Array(entries)) =>
      for e in entries {
        let id = text(Some(e), "id")
        if known.contains(id) && items(Some(e), "workspaces").length() >= 2 {
          shared += 1
        }
      }
    _ =>
      for st in stations {
        if flag(Some(st), "joined") {
          shared += 1
        }
      }
  }
  if shared > 0 {
    @sf.t("web-pages.stations.overview.summaryShared", args=[
      ("online", online.to_string()),
      ("total", total.to_string()),
      ("shared", shared.to_string()),
    ])
  } else {
    @sf.t("web-pages.stations.overview.summary", args=[
      ("online", online.to_string()),
      ("total", total.to_string()),
    ])
  }
}

///|
/// Formats a workspace's owners from `WorkspaceView.members` as a fallback for regular members who do not receive
/// cross-workspace `station_memberships`.
fn workspace_owners_from_view(ws_view : Json?) -> String {
  let parts : Array[String] = []
  for m in items(ws_view, "members") {
    if text(Some(m), "role") != "owner" {
      continue
    }
    let name = text(Some(m), "name").trim(chars=" \t\n").to_owned()
    let email = text(Some(m), "email").trim(chars=" \t\n").to_owned()
    let shown = if name != "" && email != "" && name.to_lower() != email.to_lower() {
      name + " (" + email + ")"
    } else if name != "" {
      name
    } else {
      email
    }
    if shown != "" {
      parts.push(shown)
    }
  }
  join(parts, ", ")
}

///|
/// Formats the note line for one workspace membership row: role/mode line, optional "当前" badge when in multiple
/// workspaces, workspace owner(s), and station name there when it differs from `current_station_name`.
pub fn station_workspace_note(w : Json?, current_station_name : String, total_workspaces : Int) -> String {
  let parts : Array[String] = []
  let line = text(w, "line")
  if line != "" {
    parts.push(line)
  }
  if flag(w, "here") && total_workspaces >= 2 {
    parts.push(@sf.t("web-pages.stations.workspaceCurrent"))
  }
  let owners = text(w, "ownersText")
  if owners != "" {
    parts.push(@sf.t("web-pages.stations.workspaceOwner", args=[("owner", owners)]))
  }
  let ws_station_name = text(w, "stationName")
  if ws_station_name != "" && current_station_name != "" && ws_station_name != current_station_name {
    parts.push(@sf.t("web-pages.stations.workspaceStationName", args=[("name", ws_station_name)]))
  }
  join(parts, " · ")
}

///|
/// Stations overview page in node `v`, laid out by `width`: lists every full station (this machine first, then join
/// order) and every tasks-only rig, each in its own card with a clickable header leading to the station's detail page
/// and rows beneath showing every workspace it belongs to along with that workspace's owner(s).
pub fn stations_overview_node(
  v : @view.View,
  core : Core,
  here : () -> Here,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  open_station? : (String) -> Unit,
  bar_actions? : ((@view.View) -> Unit, (@sf.Look) -> Double) -> Unit,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
  tips? : @sf.TipLayer,
) -> Unit {
  let topic = fn() { @settings.stations_of(core, here()) }
  let stations_now : @signals.Computed[Array[Json]?] = @signals.computed(fn(_) {
    match topic().value {
      Some(Array(a)) => {
        let local_st = a.filter(fn(st) { @settings.is_this_machine(Some(st)) })
        Some(if local_st.length() == 0 { a } else { local_st + a.filter(fn(st) { !@settings.is_this_machine(Some(st)) }) })
      }
      _ => None
    }
  })
  let stations = fn() { stations_now.get() }
  let rigs_now = @signals.computed(fn(_) { if stations() is Some(_) { @settings.rigs_listed(core, here()) } else { [] } }, same=jsons_same)
  let stations_by = v.keyed_by(fn() { stations().unwrap_or([]) }, fn(st) { text(Some(st), "station") })
  let rigs_by = v.keyed_by(fn() { rigs_now.get() }, fn(r) { text(Some(r), "id") })
  let station_addrs = @signals.computed(
    fn(_) {
      match stations() {
        Some(a) => a.map(fn(st) { text(Some(st), "station") })
        None => []
      }
    },
    same=fn(a, b) { a == b },
  )
  let rig_ids = @signals.computed(fn(_) { rigs_now.get().map(fn(r) { text(Some(r), "id") }) }, same=fn(a, b) { a == b })
  let ws_view = fn() { workspace_view(core, here()).value }
  let manager = fn() {
    let r = role_of(core, here())
    r == "owner" || r == "admin"
  }
  let open = fn(address : String) {
    match open_station {
      Some(f) => f(address)
      None => (core.push)(Station(address))
    }
  }
  let add = fn() { @settings.place_action(core, here(), "stations") is Some(_) }
  let adding = fn(at : @view.View) {
    match @settings.place_action(core, @signals.untracked(here), "stations") {
      Some(run) => run(Node(at))
      None => ()
    }
  }
  let add_label = fn() { @sf.t("android-misc.bar.action.stations") }
  let actions = fn(l : @view.View) {
    l.show(fn() { add() && !frame().named }, fn(a) { @sf.page_add_node(a, add_label, adding) })
  }
  match bar_actions {
    Some(f) => f(fn(l) { l.show(add, fn(a) { @sf.page_add_node(a, add_label, adding) }) }, fn(_) { @sf.button_height() })
    None => ()
  }
  @sf.page_node(
    v,
    fn() { @sf.t("web-pages.stations.overview.title") },
    fn() {
      match stations() {
        None => ["waiting"]
        Some(_) => {
          let addrs = station_addrs.get()
          let rigs = rig_ids.get()
          let out : Array[String] = []
          if addrs.length() > 0 {
            out.push("stations_h")
            for a in addrs {
              out.push("station/" + a)
            }
          }
          if rigs.length() > 0 {
            out.push("rigs_h")
            for id in rigs {
              out.push("rig/" + id)
            }
          }
          if !manager() && (addrs.length() > 0 || rigs.length() > 0) {
            out.push("member_note")
          }
          out
        }
      }
    },
    fn(b, key) {
      match key {
        "waiting" =>
          @sf.waiting_node(
            b,
            fn(s) {
              @sf.group_node(s, fn(g) {
                said_row_node(g, fn() { @sf.sample_words(6) }, note=fn() { @sf.sample_words(12) })
                said_row_node(g, fn() { @sf.sample_words(5) }, note=fn() { @sf.sample_words(10) })
              })
            },
            error=fn() {
              match topic().error {
                Some(e) => error_text(e)
                None => ""
              }
            },
          )
        "stations_h" =>
          @sf.section_heading_node(b, fn() { @sf.t("web-pages.stations.overview.stationsTitle") })
        "rigs_h" =>
          @sf.section_heading_node(b, fn() { @sf.t("web-pages.rigs.mode.tasks") })
        "member_note" =>
          @sf.page_note_node(b, fn() { @sf.t("web-pages.stations.overview.noManagerNote") })
        k if k.has_prefix("station/") => {
          let address = k.exact_view(start=8).to_owned()
          let st = fn() { stations_by.get(address) }
          ov_station_card_node(b, core, here, ws_view, address, st, manager, fn() { open(address) })
        }
        k if k.has_prefix("rig/") => {
          let id = k.exact_view(start=4).to_owned()
          let r = fn() { rigs_by.get(id) }
          let address = @signals.untracked(here).workspace + "/" + id
          ov_rig_card_node(b, core, here, ws_view, address, r, manager, fn() { open(address) })
        }
        _ => ()
      }
    },
    lead=fn() { @sf.t("web-pages.stations.overview.lead") },
    on_back~,
    frame~,
    said?,
    width?,
    tips?,
    actions~,
  )
}

///|
/// One full station's card on the Stations overview: clickable station header row + its workspace membership rows.
fn ov_station_card_node(
  b : @view.View,
  core : Core,
  here : () -> Here,
  ws_view : () -> Json?,
  address : String,
  st : () -> Json?,
  manager : () -> Bool,
  open : () -> Unit,
) -> Unit {
  let m = fn() {
    if manager() && (core.workspaces_on)() {
      station_part_read(core, address, station_memberships_ask(address)).value
    } else {
      None
    }
  }
  let ws_list = fn() { items(m(), "workspaces") }
  let unavail = fn() { text(m(), "unavailable") }
  let name = fn() {
    let n = text(st(), "name")
    if n != "" { n } else { address }
  }
  let online = fn() { flag(st(), "online") }
  let note = fn() {
    let parts : Array[String] = []
    if @settings.is_this_machine(st()) {
      parts.push(@sf.t("web-pages.stations.thisMachine"))
    }
    parts.push(@sf.t(if online() { "web-pages.stations.overview.online" } else { "web-pages.stations.overview.offline" }))
    let n = ws_list().length()
    if unavail() == "" && n > 0 {
      parts.push(@sf.t("web-pages.stations.overview.workspaceCount", args=[("n", n.to_string())]))
    } else {
      let jt = joined_text(st())
      if jt != "" {
        parts.push(jt)
      }
    }
    join(parts, " · ")
  }
  @sf.group_node(b, fn(g) {
    @sf.link_row_node(
      g,
      name,
      open,
      note~,
      lead=LeadLine(fn(l) {
        l.pick(fn() { @sf.has_station_mark(text(st(), "emoji"), text(st(), "icon")) }, fn(k, has) {
          if has {
            @sf.station_mark_node(k, fn() { text(st(), "emoji") }, fn() { text(st(), "icon") }, st_ws_mark, fn() { @sf.theme().p.text }, fn() { 0 })
          } else {
            @sf.icon_node(k, "monitor", st_row_glyph, By(fn() { @sf.theme().p.muted })) |> ignore
          }
        })
      }),
    )
    @sf.panel_rule_node(g)
    g.show(fn() { manager() && flag(m(), "manages") && unavail() != "" }, fn(uv) {
      said_row_node(uv, unavail)
    })
    g.show(fn() { manager() && flag(m(), "manages") && unavail() == "" && ws_list().length() > 0 }, fn(rows) {
      rows.each(fn() { ws_list().mapi(fn(i, w) { (i, w) }) }, fn(x) { x.0 }, fn(row, x) {
        let wv = fn() { Some(x.get().1) }
        row.pick(fn() { @sf.has_station_mark(text(wv(), "emoji"), text(wv(), "icon")) }, fn(r, marked) {
          said_row_node(
            r,
            fn() { text(wv(), "name") },
            note=fn() { station_workspace_note(wv(), name(), ws_list().length()) },
            lead=if marked {
              LeadLine(fn(l) { @sf.station_mark_node(l, fn() { text(wv(), "emoji") }, fn() { text(wv(), "icon") }, st_ws_mark, fn() { @sf.theme().p.text }, fn() { 0 }) })
            } else {
              NoLead
            },
          )
        })
      })
    })
    // Fallback for non-managers (or while memberships has not loaded): show the current workspace and its owner(s).
    g.show(fn() { !(manager() && flag(m(), "manages") && (unavail() != "" || ws_list().length() > 0)) }, fn(fallback) {
      let cur_note = fn() {
        let parts : Array[String] = []
        let jt = joined_text(st())
        if jt != "" {
          parts.push(jt)
        }
        let owners = workspace_owners_from_view(ws_view())
        if owners != "" {
          parts.push(@sf.t("web-pages.stations.workspaceOwner", args=[("owner", owners)]))
        }
        join(parts, " · ")
      }
      said_row_node(fallback, fn() { here().name }, note=cur_note)
    })
  })
}

///|
/// One tasks-only rig's card on the Stations overview: clickable rig header row + its workspace membership rows.
fn ov_rig_card_node(
  b : @view.View,
  core : Core,
  here : () -> Here,
  ws_view : () -> Json?,
  address : String,
  r : () -> Json?,
  manager : () -> Bool,
  open : () -> Unit,
) -> Unit {
  let m = fn() {
    if manager() && (core.workspaces_on)() {
      station_part_read(core, address, station_memberships_ask(address)).value
    } else {
      None
    }
  }
  let ws_list = fn() { items(m(), "workspaces") }
  let unavail = fn() { text(m(), "unavailable") }
  let name = fn() { text(r(), "name") }
  let note = fn() {
    let parts = [@settings.rig_whose(r()), @settings.rig_state(r())]
    let n = ws_list().length()
    if unavail() == "" && n > 0 {
      parts.push(@sf.t("web-pages.stations.overview.workspaceCount", args=[("n", n.to_string())]))
    }
    join(parts, " · ")
  }
  @sf.group_node(b, fn(g) {
    @sf.link_row_node(
      g,
      name,
      open,
      note~,
      lead=LeadLine(fn(l) { @sf.icon_node(l, "boxes", st_row_glyph, By(fn() { @sf.theme().p.muted })) |> ignore }),
    )
    @sf.panel_rule_node(g)
    g.show(fn() { manager() && flag(m(), "manages") && unavail() != "" }, fn(uv) {
      said_row_node(uv, unavail)
    })
    g.show(fn() { manager() && flag(m(), "manages") && unavail() == "" && ws_list().length() > 0 }, fn(rows) {
      rows.each(fn() { ws_list().mapi(fn(i, w) { (i, w) }) }, fn(x) { x.0 }, fn(row, x) {
        let wv = fn() { Some(x.get().1) }
        row.pick(fn() { @sf.has_station_mark(text(wv(), "emoji"), text(wv(), "icon")) }, fn(row_v, marked) {
          said_row_node(
            row_v,
            fn() { text(wv(), "name") },
            note=fn() { station_workspace_note(wv(), name(), ws_list().length()) },
            lead=if marked {
              LeadLine(fn(l) { @sf.station_mark_node(l, fn() { text(wv(), "emoji") }, fn() { text(wv(), "icon") }, st_ws_mark, fn() { @sf.theme().p.text }, fn() { 0 }) })
            } else {
              NoLead
            },
          )
        })
      })
    })
    g.show(fn() { !(manager() && flag(m(), "manages") && (unavail() != "" || ws_list().length() > 0)) }, fn(fallback) {
      let owners = fn() {
        let o = workspace_owners_from_view(ws_view())
        if o != "" { @sf.t("web-pages.stations.workspaceOwner", args=[("owner", o)]) } else { "" }
      }
      said_row_node(fallback, fn() { here().name }, note=owners)
    })
  })
}
