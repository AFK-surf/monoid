// The sidebars of the rail's Station and Profile places (StationsNav, ProfilesNav), made once over the block as nodes of
// the window's tree (side_node's, as the chats' and the settings' are): under the band's top row, 添加 in the band (the
// update at its end where one is offered), then the list scrolling under it, a row each as places.mbt's lists have
// them; the one picked lit, its page beside it in the pane (stations_place_node, profiles_place_node).

///|
/// The stations' sidebar (StationsNav) in node `s` as wide as the sidebar, where `at` says the block has it: 添加
/// station in its band, then a row each of the workspace's stations, then those that only run tasks, then its
/// devices under their heading.
fn stations_side_node(s : @view.View, src : Source, tips : @sf.TipLayer, at : () -> SideAt) -> Unit {
  place_side_node(s, src, tips, at, "stations", fn(q, core, w, here, list_at, _action) {
    // (a station's page in the pane once what it shows is answered, where what opens waits for what it shows: its
    // station, then what its part shown reads, the pane as it was meanwhile; sfbase's route_open_asks, route_open_then)
    let pick = fn(address : String) {
      let route = Route::Station(address)
      let show = fn() {
        place_pick[place_key(w.id, "stations")] = route
        @sfbase.show_chosen()
      }
      if !(src.gates_opens)() || @signals.untracked(fn() { place_route(src, w, "stations") }) == Some(route) {
        show()
        return
      }
      @sfbase.show_answered(
        src,
        @sfbase.route_open_asks(src, w, route),
        @sfpages.station_shown_at(address),
        show,
        then?=@sfbase.route_open_then(src, w, route),
      )
    }
    // (its lines in their order: overview when any station/rig exists, the stations, those that only run tasks under
    // their heading, the devices under theirs)
    let lines = fn() -> Array[PlaceLine] {
      let out = []
      // Display this machine's station first (matching small-screen `stations_list.mbt`) without changing
      // `stations_listed`'s core order used by `place_route_first` and `place_reads`.
      let raw = stations_listed(src, w)
      let here_st = raw.filter(fn(st) { @settings.is_this_machine(Some(st)) })
      let listed = if here_st.length() == 0 {
        raw
      } else {
        here_st + raw.filter(fn(st) { !@settings.is_this_machine(Some(st)) })
      }
      let rigs = @settings.rigs_listed(core, here())
      if listed.length() > 0 || rigs.length() > 0 {
        // (a card as the stations' are: 6 above the first of them, a run of its own, with the room of its one line kept)
        out.push({ key: "ov", data: None, more: listed.length() > 0 })
      }
      for i, st in listed {
        let prefix = if @settings.is_this_machine(Some(st)) { "m/" } else { "s/" }
        out.push({ key: prefix + text(Some(st), "station"), data: Some(st), more: i + 1 < listed.length() })
      }
      if rigs.length() > 0 {
        out.push({ key: "rh", data: None, more: false })
      }
      for j, r in rigs {
        out.push({ key: "r/" + w.id + "/" + text(Some(r), "id"), data: Some(r), more: j + 1 < rigs.length() })
      }
      let devices = @settings.devices_listed(core, here())
      if devices.length() > 0 {
        out.push({ key: "dh", data: None, more: false })
      }
      for d in devices {
        out.push({ key: "d/" + text(Some(d), "station") + "/" + text(Some(d), "id"), data: Some(d), more: false })
      }
      out
    }
    // (the one picked, read by member: a choice that moves tells the two rows it concerns)
    // (worked out once as the list changes, told on only as it comes out otherwise)
    let chosen = @signals.computed(fn(_) {
      match place_route(src, w, "stations") {
        Some(StationsOverview) => Some("ov")
        Some(Station(a)) => Some(a)
        _ => None
      }
    })
    let lit = q.selected(fn() { chosen.get() })
    place_list_node(q, list_at, lines, stations_line_shape, fn(line, key, now) {
      let data = fn() { now().bind(fn(p) { p.data }) }
      // (told on only as it comes out otherwise: its line changed tells its room under it nothing)
      let more_c = @signals.computed(fn(_) { now().map(fn(p) { p.more }).unwrap_or(false) })
      let more = fn() { more_c.get() }
      // (a station's or a rig's address as its key now says it)
      let address = fn() {
        let k = key()
        k.unsafe_substring(start=2, end=k.length())
      }
      // (its make, which never changes for a block: stations_line_shape's)
      let made_as = stations_line_shape(@signals.untracked(key))
      if made_as == 6 {
        let summed = @signals.computed(fn(_) {
          @sfpages.stations_overview_summary(
            stations_listed(src, w),
            @settings.rigs_listed(core, here()),
            ws_view=src.topic("workspace", { "workspace": Json::string(w.id) }).get().value,
          )
        })
        let ov_label = fn() { @sf.t("web-pages.stations.overview.title") }
        @sf.nav_item_node(
          line,
          list_at,
          fn() { lit("ov") },
          ov_label,
          fn(_) {
            place_pick[place_key(w.id, "stations")] = Route::StationsOverview
            @sfbase.show_chosen()
          },
          fn(m) { @sf.icon_node(m, "chart", @sf.nav_mark_side, By(fn() { @sf.theme().p.text })) |> ignore },
          fn(t) { @sf.nav_title_node(t, ov_label) },
          lines=fn(ls) {
            ls.show(fn() { summed.get() != "" }, fn(k) {
              @sf.list_row_line_node(k, fn(r) { @sf.nav_meta_node(r, fn() { summed.get() }) })
            })
          },
          keep_lines=1,
          more~,
        )
      } else if made_as == 0 {
        @sf.list_heading_node(line, fn() { @sf.t("web-pages.devices.title") }, list_at)
      } else if made_as == 4 {
        @sf.list_heading_node(line, fn() { @sf.t("web-pages.rigs.mode.tasks") }, list_at)
      } else if made_as == 1 || made_as == 5 {
        let online = fn() { flag(data(), "online") }
        let ink = fn() { if online() { @sf.theme().p.text } else { @sf.theme().p.muted } }
        let is_local = made_as == 5
        @sf.nav_item_node(
          line,
          list_at,
          fn() { lit(address()) },
          fn() { text(data(), "name") },
          fn(_) { pick(address()) },
          fn(m) { @sfbase.station_mark_at_node(m, address, fn() { text(data(), "emoji") }, fn() { text(data(), "icon") }, Row, words=ink) },
          fn(t) {
            if is_local {
              @sf.nav_title_node(
                t,
                fn() { text(data(), "name") },
                away=fn() { !online() },
                after=fn(a) { @sf.row_tag_node(a, fn() { @sf.t("web-pages.stations.thisMachine") }) },
              )
            } else {
              @sf.nav_title_node(t, fn() { text(data(), "name") }, away=fn() { !online() })
            }
          },
          end=fn(e) { @sfpages.station_side_state_node(e, data) },
          lines=fn(ls) { @sfpages.station_side_line_node(ls, src, data) },
          keep_lines=1,
          more~,
        )
      } else if made_as == 2 {
        // those that only run tasks: whose each is and how it is, in the figures' place
        @sf.nav_item_node(
          line,
          list_at,
          fn() { lit(address()) },
          fn() { text(data(), "name") },
          fn(_) { pick(address()) },
          fn(m) { @sf.icon_node(m, "boxes", @sf.nav_mark_side, By(fn() { @sf.theme().p.text })) |> ignore },
          fn(t) { @sf.nav_title_node(t, fn() { text(data(), "name") }) },
          end=fn(e) { @sfpages.rig_state_node(e, data) },
          lines=fn(ls) { @sfpages.rig_figures_node(ls, data) },
          keep_lines=1,
          more~,
        )
      } else {
        // the workspace's devices (attached to a station, or a person's phone), each opening its panel
        @sf.nav_item_node(
          line,
          list_at,
          fn() { false },
          fn() { text(data(), "name") },
          fn(_) {
            let d = @signals.untracked(data)
            @settings.open_device(core, @signals.untracked(here), text(d, "station"), text(d, "id"), Unanchored)
          },
          fn(m) {
            m.pick(fn() { @settings.device_icon(data()) }, fn(k, icon) {
              @sf.icon_node(k, icon, @sf.nav_mark_side, By(fn() { @sf.theme().p.text })) |> ignore
            })
          },
          fn(t) { @sf.nav_title_node(t, fn() { text(data(), "name") }, away=fn() { field(data(), "online") is Some(False) }) },
          lines=fn(ls) {
            @sf.list_row_line_node(ls, fn(r) { @sf.nav_meta_node(r, fn() { @settings.device_said(data()) }) })
          },
          keep_lines=1,
        )
      }
    })
  })
}

///|
/// A line of a place's sidebar list (place_side_node's): its key (what it is), what it shows, whether another row of
/// its run is under it.
#derive(Eq)
priv struct PlaceLine {
  key : String
  data : Json?
  more : Bool
}

///|
/// Station identity shown on a workspace profile row in `profiles_side_node`.
#derive(Eq)
priv struct ProfileStationInfo {
  address : String
  name : String
  emoji : String
  icon : String
  online : Bool
}

///|
/// The profiles' sidebar (ProfilesNav) in node `s` as wide as the sidebar, where `at` says the block has it:
/// three-tier layout — 1. Collection (概览 + 批量管理), 2. 新建动作 (＋ 添加 Profile), 3. Individual accounts grouped by
/// kind and machine logins offered.
fn profiles_side_node(s : @view.View, src : Source, tips : @sf.TipLayer, at : () -> SideAt) -> Unit {
  place_side_node(s, src, tips, at, "profiles", band_add=false, fn(q, core, w, here, list_at, action) {
    let topic_state = fn() { src.topic("profiles", { "scope": Json::string(w.id) }).get() }
    let topic = fn() { topic_state().value }
    let stations_map = @signals.computed(
      fn(_) {
        let out : Map[String, ProfileStationInfo] = Map([])
        for st in stations_listed(src, w) {
          let addr = text(Some(st), "station")
          let name = text(Some(st), "name")
          if addr != "" && name != "" {
            out[addr] = {
              address: addr,
              name,
              emoji: text(Some(st), "emoji"),
              icon: text(Some(st), "icon"),
              online: flag(Some(st), "online"),
            }
          }
        }
        out
      },
      same=fn(a, b) { a == b },
    )
    let station_of = fn(addr : String) -> ProfileStationInfo? { stations_map.get().get(addr) }
    let sorting_keys : @signals.Signal[Bool] = @signals.signal(false)
    let key_order : @signals.Signal[Array[String]?] = @signals.signal(None)
    let raw_list = fn() { items(topic(), "items") }
    let list = fn() { apply_key_order(raw_list(), fn(e) { text(Some(e), "key") }, key_order.get()) }
    let key_keys = fn() -> Array[String] {
      let out : Array[String] = []
      for e in list() {
        if text(Some(e), "group") == "key" {
          out.push(text(Some(e), "key"))
        }
      }
      out
    }
    // `profiles` strips `manages` from its `last_said` SWR cache (PR-B2s); while waiting on the live
    // response after waking a parked sidebar, fall back to the confirmed live workspace role so
    // 「批量管理」 never drops out for a frame and shifts the account list, without ever reading a
    // stale kept workspace copy.
    let manages = fn() {
      let ts = topic_state()
      if ts.kept() {
        @settings.workspace_view(core, here()).version >= 0 && @settings.manager_of(core, here()) == Some(true)
      } else {
        flag(ts.value, "manages")
      }
    }
    let can_sort_keys = fn() { manages() && key_keys().length() >= 2 }
    let move_key = fn(from : Int, to : Int) {
      let ks = @signals.untracked(key_keys)
      if from < 0 || to < 0 || from >= ks.length() || to >= ks.length() || from == to {
        return
      }
      let next = reordered_strings(ks, from, to)
      key_order.set(Some(next))
      (src.call)(
        "profiles.reorder",
        Json::object({
          "scope": Json::string(w.id),
          "keys": Json::array(next.map(Json::string)),
        }),
        fn(res) {
          match res {
            Ok(_) => ()
            Err(e) => {
              key_order.set(None)
              @sfbase.toast_later(@settings.error_text(e))
            }
          }
        },
      )
    }
    // each station's own logins, not profiles yet (under the profiles: each station up that offers one)
    let offered = fn() {
      @settings.profiles_offers(topic()).map(fn(o) {
        (o.0, o.1.filter(fn(l) { flag(Some(l), "offered") && text(field(Some(l), "quota"), "state") != "blocked" }))
      })
    }
    // Per-provider-group aligned quota column layout (`QuotaCompactGroup`, matching small-screen `profiles_list.mbt`):
    // computed once at sidebar level with digits normalized to `'8'` and shared text-measurement caching so
    // same-digit-width refreshes (e.g. `48% -> 47%`) produce an equal map and trigger zero row fanout or reflow.
    let quota_groups = @signals.computed(
      fn(_) {
        let by_quotas : Map[String, Array[Json?]] = Map([])
        let put = fn(k : String, quota : Json?) {
          if !@sfbase.has_quota(quota) {
            return
          }
          match by_quotas.get(k) {
            Some(arr) => arr.push(quota)
            None => by_quotas[k] = [quota]
          }
        }
        for e in list() {
          put(profile_kind(Some(e)), field(field(Some(e), "profile"), "quota"))
        }
        for o in offered() {
          for l in o.1 {
            put(offer_kind(Some(l)), field(Some(l), "quota"))
          }
        }
        let out : Map[String, @sfbase.QuotaCompactGroup] = Map([])
        for k, qs in by_quotas {
          out[k] = @sfbase.quota_compact_group(q, qs, tight=true)
        }
        out
      },
      same=fn(a, b) { a == b },
    )
    let group_of = fn(kind : String) {
      quota_groups.get().get(kind).unwrap_or(@sfbase.QuotaCompactGroup::empty())
    }
    let quota_room_w = profiles_side_quota_room_w(fn() { at().laid_w }, list_at)
    // Three-tier order: 1. Collection (ov, sh), 2. Add action (add), 3. Individual accounts + machine logins.
    let lines = fn() -> Array[PlaceLine] {
      let out = []
      let all = list()
      let manages = manages()
      if all.length() > 0 {
        out.push({ key: "ov", data: None, more: manages })
        if manages {
          out.push({ key: "sh", data: None, more: false })
        }
      }
      if action() is Some(_) {
        out.push({ key: "add", data: Some(Json::boolean(all.length() > 0)), more: false })
      }
      let mut group = ""
      for i, e in all {
        let g = text(Some(e), "group")
        if g != group {
          group = g
          out.push({ key: "h/" + g, data: Some(Json::string(text(Some(e), "groupTitle"))), more: false })
        }
        let more = i + 1 < all.length() && text(Some(all[i + 1]), "group") == g
        let prefix = if g == "key" { "pk/" } else { "p/" }
        out.push({ key: prefix + text(Some(e), "key"), data: Some(e), more })
      }
      for o in offered() {
        let station = text(Some(o.0), "station")
        if o.1.length() == 0 {
          continue
        }
        out.push({ key: "mh/" + station, data: Some(Json::string(text(Some(o.0), "name"))), more: false })
        for j, l in o.1 {
          let row : Json = Json::object({ "station": Json::string(station), "login": l })
          out.push({ key: "m/" + station + "/" + text(Some(l), "runtime"), data: Some(row), more: j + 1 < o.1.length() })
        }
      }
      out
    }
    let picked = fn() { place_route(src, w, "profiles") }
    // (the one picked, read by member: a choice that moves tells the two rows it concerns)
    // (worked out once as the list changes, told on only as it comes out otherwise)
    let chosen = @signals.computed(fn(_) {
      match picked() {
        Some(ProfilesOverview) | Some(Profiles("")) => Some("ov")
        Some(ProfilesManage(_)) => Some("sh")
        Some(Profile(a, id)) => Some(a + "/" + id)
        _ => None
      }
    })
    let lit = q.selected(fn() { chosen.get() })
    place_list_node(q, list_at, lines, profiles_line_shape, est=@signals.untracked(fn() { @sf.theme().chat_list.row_h + 24.0 }), fn(line, key, now) {
      let data = fn() { now().bind(fn(p) { p.data }) }
      // (told on only as it comes out otherwise: its line changed tells its room under it nothing)
      let more_c = @signals.computed(fn(_) { now().map(fn(p) { p.more }).unwrap_or(false) })
      let more = fn() { more_c.get() }
      // (its make, which never changes for a block: profiles_line_shape's)
      let made_as = profiles_line_shape(@signals.untracked(key))
      if made_as == 0 {
        // (what it says of all of them, told on only as that comes out otherwise: a quota changed tells it nothing)
        let summed = @signals.computed(fn(_) { @sfpages.profiles_side_summary(list()) })
        let summary = fn() { summed.get() }
        @sf.nav_item_node(
          line,
          list_at,
          fn() { lit("ov") },
          profiles_overview_label,
          fn(_) {
            place_pick[place_key(w.id, "profiles")] = Route::ProfilesOverview
            @sfbase.show_chosen()
          },
          fn(m) { @sf.icon_node(m, "chart", @sf.nav_mark_side, By(fn() { @sf.theme().p.text })) |> ignore },
          fn(t) { @sf.nav_title_node(t, profiles_overview_label) },
          lines=fn(ls) {
            ls.show(fn() { summary().0 != "" }, fn(k) {
              @sf.list_row_line_node(k, fn(r) {
                @sf.nav_meta_node(r, fn() { summary().0 }, look=fn() { trouble_ink(summary().1) })
              })
            })
          },
          more~,
        )
      } else if made_as == 5 {
        let share_sum = @signals.computed(fn(_) { @sfpages.profiles_sharing_summary(list()) }, same=fn(a, b) { a == b })
        @sf.nav_item_node(
          line,
          list_at,
          fn() { lit("sh") },
          fn() { @sf.t("web-pages.profiles.sharing.title") },
          fn(_) {
            place_pick[place_key(w.id, "profiles")] = Route::ProfilesManage("")
            @sfbase.show_chosen()
          },
          fn(m) { @sf.icon_node(m, "select-all", @sf.nav_mark_side, By(fn() { @sf.theme().p.text })) |> ignore },
          fn(t) { @sf.nav_title_node(t, fn() { @sf.t("web-pages.profiles.sharing.title") }) },
          lines=fn(ls) {
            ls.show(fn() { share_sum.get() != "" }, fn(k) {
              @sf.list_row_line_node(k, fn(r) { @sf.nav_meta_node(r, fn() { share_sum.get() }) })
            })
          },
          more~,
        )
      } else if made_as == 6 {
        let has_above = fn() { data() == Some(Json::boolean(true)) }
        line.show(has_above, at_once=true, fn(sep_wrap) {
          sep_wrap.padding(Is((0.0, 6.0, 0.0, 6.0))) |> ignore
          sep_wrap.box(fn(sep) { @sf.style_node(sep, fn() { @sf.rule_line }) }) |> ignore
        })
        @sf.nav_item_node(
          line,
          list_at,
          fn() { false },
          fn() { @sf.t("web-pages.settings.profiles.add") },
          fn(btn) {
            match @signals.untracked(action) {
              Some(go) => go(Node(btn))
              None => ()
            }
          },
          fn(m) { @sf.icon_node(m, "plus", @sf.nav_mark_side, By(fn() { @sf.theme().p.muted })) |> ignore },
          fn(t) { @sf.nav_title_node(t, fn() { @sf.t("web-pages.settings.profiles.add") }) },
        )
      } else if made_as == 7 {
        @sf.list_heading_with_ends_node(
          line,
          fn() { heading_words(data()) },
          list_at,
          fn(e) {
            e.show(at_once=true, can_sort_keys, fn(b) {
              @sf.words_button_node(
                b,
                fn() {
                  if sorting_keys.get() {
                    @sf.t("web-pages.profiles.priority.done")
                  } else {
                    @sf.t("web-pages.profiles.priority.sort")
                  }
                },
                fn() {
                  if sorting_keys.get() {
                    @ui.text_style(size=Caption, weight=Medium, color=AccentText, wrap=false)
                  } else {
                    @sf.theme().chat_list.heading_words
                  }
                },
                fn() {
                  let next = !@signals.untracked(fn() { sorting_keys.get() })
                  sorting_keys.set(next)
                  if !next {
                    key_order.set(None)
                  }
                },
              )
              |> ignore
            })
          },
        )
      } else if made_as == 1 {
        // (its words alone: a change of the account under it tells it nothing)
        @sf.list_heading_node(line, fn() { heading_words(data()) }, list_at)
      } else if made_as == 2 {
        @sf.list_heading_node(
          line,
          fn() {
            @sf.t("web-pages.profiles.machineSignedIn", args=[("station", heading_words(data()))])
          },
          list_at,
        )
      } else if made_as == 3 || made_as == 8 {
        profile_side_row_node(
          line,
          src,
          w,
          tips,
          list_at,
          data,
          more,
          lit,
          group_of,
          station_of,
          quota_room_w,
          is_key_shape=made_as == 8,
          sorting_keys=fn() { sorting_keys.get() },
          can_sort_keys~,
          key_keys~,
          move_key~,
        )
      } else {
        machine_side_row_node(line, src, core, here, tips, list_at, data, more, group_of, quota_room_w)
      }
    })
  })
}

///|
/// Which block of the stations' sidebar a line takes as it comes to show (place_list_node's `shape`, by its key): the
/// devices' heading, a station, a rig, a device, each its own make.
fn stations_line_shape(key : String) -> Int {
  if key == "ov" {
    6
  } else if key == "dh" {
    0
  } else if key == "rh" {
    4
  } else if key.has_prefix("s/") {
    1
  } else if key.has_prefix("m/") {
    5
  } else if key.has_prefix("r/") {
    2
  } else {
    3
  }
}

///|
/// Which block of the accounts' sidebar a line takes as it comes to show (place_list_node's `shape`, by its key): the
/// overview, a heading, a machine's heading, an account, a machine's sign-in, each its own make.
fn profiles_line_shape(key : String) -> Int {
  if key == "ov" {
    0
  } else if key == "sh" {
    5
  } else if key == "add" {
    6
  } else if key == "h/key" {
    7
  } else if key.has_prefix("h/") {
    1
  } else if key.has_prefix("mh/") {
    2
  } else if key.has_prefix("pk/") {
    8
  } else if key.has_prefix("p/") {
    3
  } else {
    4
  }
}

///|
/// Reorders `key` group rows according to an optimistic `order` list of keys, keeping all other groups intact.
fn apply_key_order(rows : Array[Json], key_of : (Json) -> String, order : Array[String]?) -> Array[Json] {
  match order {
    None => rows
    Some(wanted) => {
      let by : Map[String, Json] = Map([])
      for r in rows {
        if text(Some(r), "group") == "key" {
          by[key_of(r)] = r
        }
      }
      if by.length() == 0 {
        return rows
      }
      let ordered_keys : Array[Json] = []
      let seen : Map[String, Bool] = Map([])
      for k in wanted {
        match by.get(k) {
          Some(r) => {
            ordered_keys.push(r)
            seen[k] = true
          }
          None => ()
        }
      }
      for r in rows {
        if text(Some(r), "group") == "key" && !seen.contains(key_of(r)) {
          ordered_keys.push(r)
        }
      }
      let out : Array[Json] = []
      let mut ki = 0
      for r in rows {
        if text(Some(r), "group") == "key" {
          out.push(ordered_keys[ki])
          ki += 1
        } else {
          out.push(r)
        }
      }
      out
    }
  }
}

///|
/// Moves item at `from` to `to` in a copy of `xs`.
fn reordered_strings(xs : Array[String], from : Int, to : Int) -> Array[String] {
  let out = xs.copy()
  let item = out.remove(from)
  out.insert(to, item)
  out
}

///|
/// 概览's words.
fn profiles_overview_label() -> String {
  @sf.t("web-pages.profiles.overview.title")
}

///|
/// Which kind of account a profile's entry `e` is, for provider-group quota alignment (`nav_quota_compact_node`):
/// its group, a key's its provider (else its kind).
fn profile_kind(e : Json?) -> String {
  let g = text(e, "group")
  if g != "key" {
    g
  } else {
    let a = field(field(e, "profile"), "access")
    let pv = text(a, "provider")
    if pv != "" {
      pv
    } else {
      text(a, "kind")
    }
  }
}

///|
/// Which kind of account a station's own login `l` is (profile_kind's): Codex's ChatGPT's, else its runtime's.
fn offer_kind(l : Json?) -> String {
  let rt = text(l, "runtime")
  if rt == "codex" {
    "chatgpt"
  } else {
    rt
  }
}

///|
/// The inner width available to `nav_quota_compact_node` inside a row of `profiles_side_node`, derived from the
/// sidebar's `laid_w()` without reading `at()` during tree construction: `from` (+side_into_rail) and `back`
/// (-side_into_rail) cancel out, leaving `side_list` (`band_in` per side) and `list_row_in(list_at)`
/// (`band_pad_in(list_at)` per side).
fn profiles_side_quota_room_w(laid_w : () -> Double, list_at : @sf.ListAt) -> () -> Double {
  fn() {
    let w = laid_w() - 2.0 * @sf.theme().chat_list.band_in - 2.0 * @sf.band_pad_in(list_at)
    if w > 0.0 { w } else { 0.0 }
  }
}

///|
/// An account's row in the profiles' sidebar (profiles_side_node's), as `e()` says it now: its provider's logo, its
/// name (faint where it cannot be used); what is wrong in its tone, else a balance or why its allowance is not said; its
/// allowance's group-aligned micro-capsules across its foot where it has windows. Pressed, its page in the pane once
/// what it shows is answered, the pane as it was meanwhile, what it asked handed to that page (sfbase's
/// account_open.mbt).
fn profile_side_row_node(
  line : @view.View,
  src : Source,
  w : Workspace,
  tips : @sf.TipLayer,
  list_at : @sf.ListAt,
  e : () -> Json?,
  more : () -> Bool,
  lit : (String) -> Bool,
  group_of : (String) -> @sfbase.QuotaCompactGroup,
  station_of : (String) -> ProfileStationInfo?,
  room_w : () -> Double,
  is_key_shape? : Bool = false,
  sorting_keys~ : () -> Bool,
  can_sort_keys~ : () -> Bool,
  key_keys~ : () -> Array[String],
  move_key~ : (Int, Int) -> Unit,
) -> Unit {
  // (each part of it it shows worked out once as the row's account changes, told on only as it comes out otherwise:
  // an account's state changed runs only what shows it)
  let held = fn(f : () -> String) {
    let c = @signals.computed(fn(_) { f() })
    fn() { c.get() }
  }
  let p = fn() { field(e(), "profile") }
  let route_c = @signals.computed(fn(_) { profile_route(e()) })
  let route = fn() { route_c.get() }
  let usable_c = @signals.computed(fn(_) { flag(e(), "usable") })
  let usable = fn() { usable_c.get() }
  // how it is where that is not simply fine, as the core says it, in its tone: what needs a look in colour
  let trouble = held(fn() { text(field(e(), "state"), "text") })
  let tone = held(fn() { text(field(e(), "state"), "tone") })
  // its name, its plan and its allowance: where it can be used and which connects use it are its page's (the user,
  // 2026-11-14: 「额度的第二行感觉现在就一个有效信息」); the line under the name only for what is wrong, and a balance
  // where it has no windows
  let quota_c = @signals.computed(fn(_) { field(p(), "quota") })
  let quota = fn() { quota_c.get() }
  let ok = fn() { text(quota(), "state") == "ok" }
  let windows_c = @signals.computed(fn(_) { ok() && items(quota(), "windows").length() > 0 })
  let windows = fn() { windows_c.get() }
  let credits = fn() { ok() && !windows() && text(quota(), "creditsText") != "" }
  let sub_line = held(fn() {
    if credits() {
      text(quota(), "creditsText")
    } else if usable() && trouble() == "" && !windows() && !(text(e(), "group") is ("key" | "local")) {
      if quota() is (None | Some(Null)) {
        @sf.t("web-main.quota.unchecked")
      } else if text(quota(), "detail") != "" {
        text(quota(), "detail")
      } else if text(quota(), "state") == "unsupported" {
        @sf.t("android-settings.quota.none")
      } else if text(quota(), "state") != "ok" {
        @sf.t("web-main.quota.unknown")
      } else {
        ""
      }
    } else {
      ""
    }
  })
  // (its plan right after its name, leaving the line before the name is cut short for it: the user, 2026-11-17)
  let plan = held(fn() { text(p(), "planText") })
  // (a subscription by its account, a key by its name: the core's)
  let name = held(fn() { if text(p(), "name") != "" { text(p(), "name") } else { text(e(), "title") } })
  let picked_as = held(fn() {
    match route() {
      Route::Profile(a, id) => a + "/" + id
      _ => ""
    }
  })
  let kind = held(fn() { profile_kind(e()) })
  // (its provider group's compact quota column layout, told on only as that changes: another group's or same-digit-width
  // refresh runs nothing of this row's)
  let quota_grp_c = @signals.computed(fn(_) { group_of(kind()) }, same=fn(a, b) { a == b })
  let logo_c = @signals.computed(fn(_) {
    (text(p(), "runtime"), text(field(p(), "access"), "kind"), text(p(), "providerMark"))
  })
  let press_open = fn() {
    let route = @signals.untracked(route)
    // (the one shown already: nothing to ask, nothing made anew to take it)
    if @signals.untracked(fn() { place_route(src, w, "profiles") }) == Some(route) {
      @sfbase.show_chosen()
      return
    }
    let at = match route {
      Route::Profile(station, id) => @sfbase.profile_shown_at(station, id)
      Route::ProfilesOverview | Route::Profiles("") => @sfbase.profile_shown_at("", "")
      _ => ""
    }
    @sfbase.show_answered(src, @sfbase.route_asks(w.id, route), at, fn() {
      place_pick[place_key(w.id, "profiles")] = route
      @sfbase.show_chosen()
    })
  }
  let st_info_c = @signals.computed(fn(_) { station_of(text(e(), "station")) }, same=fn(a, b) { a == b })
  let st_name = fn() {
    match st_info_c.get() {
      Some(st) => st.name
      None => ""
    }
  }
  let row_lines = fn(ls : @view.View) {
    ls.show(at_once=true, fn() { st_name() != "" || trouble() != "" }, fn(k) {
      @sf.list_row_line_node(k, fn(r) {
        r.show(at_once=true, fn() { st_name() != "" }, fn(st) {
          @sf.style_node(st, fn() { profile_side_station })
          // No fixed width cap: shrink proportionally with the sibling trouble label when tight.
          st.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
          @sfbase.station_mark_at_node(
            st,
            fn() { st_info_c.get().map(fn(info) { info.address }).unwrap_or("") },
            fn() { st_info_c.get().map(fn(info) { info.emoji }).unwrap_or("") },
            fn() { st_info_c.get().map(fn(info) { info.icon }).unwrap_or("") },
            Inline,
            faint=fn() { st_info_c.get().map(fn(info) { !info.online }).unwrap_or(false) },
          )
          @sf.nav_meta_node(st, st_name)
        })
        r.show(at_once=true, fn() { trouble() != "" }, fn(tr) {
          tr.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
          @sf.nav_meta_node(tr, trouble, look=fn() { trouble_ink(tone()) })
        })
      })
    })
    ls.show(at_once=true, fn() { sub_line() != "" }, fn(k) {
      @sf.list_row_line_node(k, fn(r) { @sf.nav_meta_node(r, sub_line) })
    })
  }
  if !is_key_shape {
    // Non-key rows (subscriptions / services): zero sort wrappers or signals so initial-open budgets stay untouched.
    @sf.nav_item_node(
      line,
      list_at,
      fn() { lit(picked_as()) },
      name,
      fn(_) { press_open() },
      fn(m) { @sfbase.provider_mark_node(m, fn() { logo_c.get() }, @sf.nav_mark_side) },
      fn(t) {
        @sf.nav_title_node(t, name, away=fn() { !usable() }, after=fn(a) { @sf.row_tag_node(a, plan) }, after_shown=fn() {
          plan() != ""
        })
      },
      lines=row_lines,
      more~,
      foot=fn(f) { @sfbase.nav_quota_compact_node(f, quota, list_at, fn() { quota_grp_c.get() }, room_w, tips~) },
      foot_on=windows,
      foot_capsule=@sf.fill_chip_small_h,
    )
    return
  }
  let entry_key = held(fn() { text(e(), "key") })
  let rank_c = @signals.computed(fn(_) {
    let ks = key_keys()
    let k = entry_key()
    let mut idx = -1
    for i, x in ks {
      if x == k {
        idx = i
        break
      }
    }
    (idx, ks.length())
  })
  let rank = fn() { rank_c.get() }
  let sorting_this = fn() { sorting_keys() && rank().0 >= 0 }
  let press = fn(_ : @view.View) {
    if @signals.untracked(sorting_this) {
      return
    }
    press_open()
  }
  // (its allowance's chips across its foot while it has windows)
  @sf.nav_item_roomy_node(
    line,
    list_at,
    fn() { !sorting_this() && lit(picked_as()) },
    name,
    press,
    fn(m) { @sfbase.provider_mark_node(m, fn() { logo_c.get() }, @sf.nav_mark_side) },
    fn(t) {
      t.show(at_once=true, sorting_this, fn(rk) {
        rk.shrink(Is(0.0)).margin(Is((0.0, 0.0, 4.0, 0.0))).min_width(Is(Some(12.0))) |> ignore
        @sf.words_node(rk, fn() { (rank().0 + 1).to_string() }, fn() {
          @ui.text_style(size=Caption, weight=Medium, color=Muted, tabular=true, wrap=false)
        })
        |> ignore
      })
      @sf.nav_title_node(t, name, away=fn() { !usable() }, after=fn(a) { @sf.row_tag_node(a, plan) }, after_shown=fn() {
        !sorting_this() && plan() != ""
      })
    },
    end=fn(end_v) {
      end_v.show(at_once=true, sorting_this, fn(btns) {
        btns.row(Is(true)).gap(Is(2.0)).lines_up(Is(Some(Middle))) |> ignore
        @sf.icon_button_node(
          btns,
          "arrow-up",
          fn() { @sf.t("web-pages.profiles.priority.moveUp") },
          fn() {
            let (idx, _) = @signals.untracked(rank)
            if idx > 0 {
              move_key(idx, idx - 1)
            }
          },
          tips~,
          size=26.0,
          icon_size=14.0,
          grounded=false,
          disabled=fn() { rank().0 <= 0 },
        )
        |> ignore
        @sf.icon_button_node(
          btns,
          "arrow-down",
          fn() { @sf.t("web-pages.profiles.priority.moveDown") },
          fn() {
            let (idx, total) = @signals.untracked(rank)
            if idx >= 0 && idx + 1 < total {
              move_key(idx, idx + 1)
            }
          },
          tips~,
          size=26.0,
          icon_size=14.0,
          grounded=false,
          disabled=fn() {
            let (idx, total) = rank()
            idx < 0 || idx + 1 >= total
          },
        )
        |> ignore
      })
    },
    roomy=sorting_this,
    lines=row_lines,
    more~,
    foot=fn(f) { @sfbase.nav_quota_compact_node(f, quota, list_at, fn() { quota_grp_c.get() }, room_w, tips~) },
    foot_on=windows,
    foot_capsule=@sf.fill_chip_small_h,
    on_menu=fn(m) {
      if !@signals.untracked(can_sort_keys) {
        return
      }
      let (idx, total) = @signals.untracked(rank)
      if idx < 0 || total < 2 {
        return
      }
      let entries : Array[@sf.MenuItem?] = []
      if idx > 0 {
        entries.push(Some(@sf.menu_item_of(@sf.t("web-pages.profiles.priority.moveTop"), fn() { move_key(idx, 0) }, icon="arrow-up")))
        entries.push(Some(@sf.menu_item_of(@sf.t("web-pages.profiles.priority.moveUp"), fn() { move_key(idx, idx - 1) }, icon="arrow-up")))
      }
      if idx + 1 < total {
        entries.push(Some(@sf.menu_item_of(@sf.t("web-pages.profiles.priority.moveDown"), fn() { move_key(idx, idx + 1) }, icon="arrow-down")))
      }
      if entries.length() > 0 {
        @sf.menu(entries, from=@sf.at_point(m.wx, m.wy))
      }
    },
  )
}

///|
/// A station's own login not made a profile yet in the profiles' sidebar (profiles_side_node's), as `row()` says it now
/// (the station's address, the login): its maker's mark, its runtime, its email and 使用此账号; its allowance under it
/// as a profile's row has it (the same chips), so an account not added yet shows what is left of its week as well.
/// Pressed, a new profile of it once what that shows is answered, the screen as it was meanwhile, as the page's own
/// choice of a station opens it (sfpages' open_new_profile).
fn machine_side_row_node(
  line : @view.View,
  src : Source,
  core : @settings.Core,
  here : () -> @settings.Here,
  tips : @sf.TipLayer,
  list_at : @sf.ListAt,
  row : () -> Json?,
  more : () -> Bool,
  group_of : (String) -> @sfbase.QuotaCompactGroup,
  room_w : () -> Double,
) -> Unit {
  let l = fn() { field(row(), "login") }
  let station = fn() { text(row(), "station") }
  // (what it shows worked out once as its login changes, told on only as each comes out otherwise)
  let quota_c = @signals.computed(fn(_) { field(l(), "quota") })
  let quota = fn() { quota_c.get() }
  let windows_c = @signals.computed(fn(_) { text(quota(), "state") == "ok" && items(quota(), "windows").length() > 0 })
  let windows = fn() { windows_c.get() }
  let kind_c = @signals.computed(fn(_) { offer_kind(l()) })
  let kind = fn() { kind_c.get() }
  // (its provider group's compact quota column layout, told on only as that changes)
  let quota_grp_c = @signals.computed(fn(_) { group_of(kind()) }, same=fn(a, b) { a == b })
  let label = fn() { @settings.runtime_label(text(l(), "runtime")) }
  let plan_c = @signals.computed(fn(_) { text(l(), "planText") })
  let plan = fn() { plan_c.get() }
  @sf.nav_item_node(
      line,
      list_at,
      fn() { false },
      label,
      fn(_) {
        let station = @signals.untracked(station)
        @sfpages.open_new_profile(src, core, @signals.untracked(here), station, fn() {
          @sfbase.history_push()
          app.nav.push(Setting(Route::NewProfile(station)))
          @sfbase.show_chosen()
        })
      },
      fn(m) {
        m.pick(fn() { text(l(), "runtime") }, fn(k, rt) { @sf.maker_mark_node(k, "", rt, @sf.nav_mark_side) |> ignore })
      },
      // (its plan after its runtime as an account's is after its name: the core's planText)
      fn(t) {
        @sf.nav_title_node(t, label, after=fn(a) { @sf.row_tag_node(a, plan) }, after_shown=fn() { plan() != "" })
      },
      lines=fn(ls) {
        @sf.list_row_line_node(ls, fn(r) {
          r.box(fn(g) {
            g.grow(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
            @sf.nav_meta_node(g, fn() { text(l(), "email") })
          })
          |> ignore
          @sf.words_node(r, fn() { @sf.t("android-settings.machine.use") }, fn() {
            @sf.theme().chat_list.last.then(place_use)
          })
          |> ignore
        })
      },
      more~,
      foot=fn(f) { @sfbase.nav_quota_compact_node(f, quota, list_at, fn() { quota_grp_c.get() }, room_w, tips~) },
      foot_on=windows,
      foot_capsule=@sf.fill_chip_small_h,
    )
}

///|
/// A place's sidebar (stations_side_node's, profiles_side_node's) in `s` as wide as the sidebar, where `at` says the
/// block has it, of the workspace in view (made again as that changes): its top row, the band (添加 where the viewer
/// may add one to `place`, the update at its end where one is offered), the list `rows` makes under it, scrolling
/// under the band, the room under its last.
fn place_side_node(
  s : @view.View,
  src : Source,
  tips : @sf.TipLayer,
  at : () -> SideAt,
  place : String,
  rows : (@view.View, @settings.Core, Workspace, () -> @settings.Here, @sf.ListAt, () -> ((@sf.Beside) -> Unit)?) -> Unit,
  band_add? : Bool = true,
) -> Unit {
  let workspace = fn() { @sfbase.workspace_in_view(src).0 }
  let list_at = side_list_at(@signals.untracked(at))
  let band_at = fn() { side_band_at(at(), false) }
  // (while the app's first page waits for what it shows: drawn at none, the splash in its place, as the old views are)
  s
  .grow(Is(1.0))
  .min_height(Is(Some(0.0)))
  .alpha(By(fn() { if @sfbase.first_page_waits.get() { 0.0 } else { 1.0 } }))
  .takes_unseen(Is(true))
  |> ignore
  s.pick(fn() { workspace().map(fn(w) { w.id }) }, fn(q, _id) {
    q.grow(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
    guard @signals.untracked(workspace) is Some(w) else { return }
    let core = settings_core(src, w)
    let here = fn() { @settings.here_of(core, w.id, w.name) }
    let action = fn() { @settings.place_action(core, here(), place) }
    let label = fn() {
      @sf.t(if place == "stations" { "web-pages.settings.stations.add" } else { "web-pages.settings.profiles.add" })
    }
    side_top_node(q, fn() { at().brand })
    let show_add = fn() { band_add && action() is Some(_) }
    let band_update = fn() { @sf.native_on() && update_shown() }
    // the band (NavAction): 添加 where `band_add` is on and the viewer may add one (updates live in the rail, and in
    // the band only when `native_on` hides the rail); on the floating tape (`list_at is Tape`), keep the band's top
    // clearance so the first row stays clear of the 42pt top-right corner
    q.show(fn() { show_add() || band_update() || list_at is Tape }, fn(band) {
      let tape = list_at is Tape
      @sf.style_node(band, fn() { if tape { band_new_tape(at=band_at()) } else { update_band(at=band_at()) } })
      band.box(fn(main) {
        @sf.style_node(main, fn() { side_full }, in_row=true)
        if tape {
          // Keep the band's inner height equal to band_row_h() when no add row is shown (e.g. Profiles), so the
          // top corner clearance stays aligned with the 42pt tape corner on touch (38pt row) and mouse (32pt row).
          main.min_height(By(fn() { if !show_add() { Some(band_row_h()) } else { None } })) |> ignore
          main.margin(By(fn() { (0.0, 0.0, if band_update() { 0.0 } else { update_key_side }, 0.0) })) |> ignore
        }
        main.show(show_add, fn(o) {
          // (what it puts up beside the row pressed: the row's box)
          o.row(Is(true)).grow(Is(1.0)) |> ignore
          @sf.band_row_node(o, fn() { false }, label, fn() {
            match @signals.untracked(action) {
              Some(go) => go(Node(o))
              None => ()
            }
          }, list_at, fn(b) {
            @sf.icon_node(b, "plus", @sf.theme().chat_list.band_icon, By(fn() { @sf.theme().p.muted })) |> ignore
            @sf.nav_words_node(b, label)
          })
        })
      })
      |> ignore
      band.show(band_update, fn(u) {
        @sf.update_key_node(
          u,
          tips,
          update_key_side,
          update_key_mark,
          fn() { update_said().0 },
          fn() { update_said().1 },
          fn() { update_said().2 },
          fn() {
            match update_now() {
              Coming(_, part) => Some(part)
              _ => None
            }
          },
          fn() { update_pressed(src) },
        )
      })
    })
    // the list under the band (side_scroll's): what scrolls, and takes the hand, starts at the rail's edge: the
    // sidebar's first 8 reach over the rail's empty side, which its places' keys take; its rows where they were, in from
    // the sidebar's edge, a row made only while it shows (place_list_node)
    q.box(fn(from) {
      from.grow(Is(1.0)).shrink(Is(1.0)).basis(Is(Some(0.0))).min_height(Is(Some(0.0))).margin(Is((side_into_rail, 0.0, 0.0, 0.0))) |> ignore
      from.box(fn(l) {
        @sf.style_node(l, fn() { @sf.side_list().then(@ui.style(px=S0)) })
        l.grow(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
        rows(l, core, w, here, list_at, action)
      })
      |> ignore
    })
    |> ignore
  })
}

///|
/// A place's sidebar's list in `l` (place_side_node's): a block a line of `lines()` by its key, made only while it
/// shows (View::scrolls_window), each in from the sidebar's edge as its rows are (the theme's side_list) and back over
/// the rail's empty side the list reaches into; `make` makes the line of a key in its block, given what says its key
/// and what that line is now (told on only as it comes out otherwise: a line changed tells the others nothing), a block
/// taken by the next line of its make (`shape`, by its key) to show as it no more does, its key that one's
/// (View::scrolls_reused); the room under its last.
fn place_list_node(
  l : @view.View,
  list_at : @sf.ListAt,
  lines : () -> Array[PlaceLine],
  shape : (String) -> Int,
  est? : Double,
  make : (@view.View, () -> String, () -> PlaceLine?) -> Unit,
) -> Unit {
  let est = est.unwrap_or_else(fn() { @signals.untracked(fn() { @sf.theme().chat_list.row_h }) })
  let held = l.keyed_by(lines, fn(p) { p.key })
  let keys = @signals.computed(fn(_) { held.keys().copy() })
  l.scrolls_reused(
    @view.Scroll::list(),
    fn() { keys.get() },
    shape~,
    est~,
    slop=@ui.touch_slop(),
    bar=@ui.tree_scroll_bar(),
    // (the room under its last: the list's end_room, no block of it, so lines told after it shows come in under its
    // top, never over a block of room alone in it)
    end_room=fn() { @sf.list_foot_in(list_at) },
    fn(b, k) {
      b.box(fn(back) {
        back.margin(Is((-side_into_rail, 0.0, 0.0, 0.0))) |> ignore
        @sf.style_node(back, fn() { @sf.theme().chat_list.side_list.then(@ui.style(h=Hug)) })
        make(back, k, fn() { held.get(k()) })
      })
      |> ignore
    },
  )
  |> ignore
}

///|
/// A heading line's words, as its line holds them (place_list_node's `data`: its words alone).
fn heading_words(d : Json?) -> String {
  match d {
    Some(String(s)) => s
    _ => ""
  }
}

///|
/// Inline station mark + name slot inside a profile sidebar row's meta line.
// kept across runs: a value (no field of it changes)
let profile_side_station : @ui.Style = @ui.css("row gap=S1 align=ACenter")
