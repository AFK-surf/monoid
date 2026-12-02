// The workspace's page, one in every frame and the same on every width (the user, 2026-10-26: 「设置感觉很乱」; it was
// the web's desktop page wide and the narrow app's page narrow, two pages): who the viewer is there and how many it
// holds; its name and its mark, renamed and picked by its managers; its people in one list (those in it, those added
// who have not signed in, the invitations out), each pressed by a manager for what can be done about them (their role
// by the owner, moving them out: a panel, popover or sheet as the presenters say); 添加成员 at the title's end; its
// 中继 a row, its relays and the ways to its stations in a panel it opens (2026-10-29 the user: 不要平铺这么多
// 设置); leaving or deleting it in red at its foot, asked first. Its rows a list card's on either width (group_node; its
// people a block each, a piece of their card: card_piece_node), laid out by the page's width; made once as nodes of the
// window's tree (page_node).

///|
/// The workspace's page (WorkspaceSettings, WorkspaceScreen) made once as nodes (page_node, laid out by the `width` its
/// frame gives it, narrow where none is given) in node `v`: titled by its name, who the viewer is there and how many it
/// holds under that, adding people at its title's end (its managers'), then its blocks (workspace_block_node), each as
/// the core says it now; while it is read the first time, its blocks in their bones (waiting_node: a made-up
/// workspace's, the core asked nothing for it), what could not be read said over them. `here`: who and where, as that
/// changes; `stint`: the page's time on top (a person's picture, a mark's, asked for on it); a failure's why in `tips`.
pub fn workspace_node(
  v : @view.View,
  core : Core,
  here : () -> Here,
  on_back~ : () -> Unit,
  frame~ : () -> PageFrame,
  stint~ : () -> Int,
  said? : (@sf.PageSaid) -> Unit,
  width? : () -> Double,
  tips? : @sf.TipLayer,
) -> Unit {
  let topic = fn() { workspace_view(core, here()) }
  let view = fn() { topic().value }
  let manager = fn() {
    let role = text(view(), "role")
    role == "owner" || role == "admin"
  }
  // (how its members' devices reach its stations: the core's `workspaceWays`, from what `/v1/me` said, there at once)
  let ways = fn() { (core.topic)("workspaceWays", { "workspace": str(text(view(), "id")) }).get().value }
  // (every shell already subscribes to the workspace's `lock`; only shows the switch card while a legacy still.fail origin is active)
  let lock = fn() { (core.topic)("lock", { "workspace": str(here().workspace) }).get().value }
  // (its people each by who they are, and where each is among them: one computed for every row's block, with the viewer pinned first)
  let people = ws_people_at(view, manager, fn() { here().sub })
  @sf.page_node(
    v,
    fn() {
      match view() {
        None => @sf.t("android-settings.workspace.title")
        w => text(w, "name")
      }
    },
    on_back~,
    frame~,
    said?,
    width?,
    tips?,
    // who the viewer is there and how many it holds
    lead=fn() {
      match view() {
        None => ""
        w => {
          let role = text(w, "role")
          @sf.t(if manager() { "android-settings.workspace.aboutRename" } else { "android-settings.workspace.about" }, args=[
            ("role", role_label(role)),
            ("people", @sf.t("android-settings.members.count", args=[("n", items(w, "members").length().to_string())])),
            ("stations", @sf.t("android-settings.workspace.stations", args=[("n", items(w, "stations").length().to_string())])),
          ])
        }
      }
    },
    // adding people, by email or from Slack: its managers'
    actions=fn(a) {
      a.show(manager, fn(s) {
        @sf.icon_action_opens_node(s, "user-plus", fn() { @sf.t("web-pages.settings.members.add") }, fn(k) {
          open_add_people(core, @signals.untracked(here), @signals.untracked(view), from=Node(k))
        })
        |> ignore
      })
    },
    fn() {
      match view() {
        None => ["waiting"]
        w => {
          let l = lock()
          ws_block_keys(
            people().0,
            manager() || strings(w, "relays").length() > 0 || number(ways(), "off") > 0.0,
            auto_chats=items(w, "stations").length() > 0,
            switch_monoid=flag(l, "locked") && text(l, "legacyOrigin") != "",
          )
        }
      }
    },
    fn(b, key) {
      if key == "waiting" {
        // (read the first time: a made-up workspace's blocks, in their bones)
        @sf.waiting_node(
          b,
          fn(s) {
            let sample = Some(workspace_sample())
            let sample_people = ws_people_at(fn() { sample }, fn() { false }, fn() { "" })
            for k in ws_block_keys(@signals.untracked(sample_people).0, false) {
              s.box(fn(k_b) { workspace_block_node(k_b, core.quiet(), here, fn() { sample }, fn() { None }, fn() { None }, sample_people, stint, tips, k) }) |> ignore
            }
          },
          error=fn() {
            match topic().error {
              Some(e) => error_text(e)
              None => ""
            }
          },
        )
      } else {
        workspace_block_node(b, core, here, view, lock, ways, people, stint, tips, key)
      }
    },
  )
}

///|
/// A block of the workspace's page by its `key`, as its view (`view`) says it now: its name and its mark ("name",
/// renamed and picked by its managers), its people ("people"), how its members' devices reach its stations ("ways"),
/// switching a legacy still.fail workspace to monoid ("switch-monoid"), leaving or deleting it ("leave").
fn workspace_block_node(
  b : @view.View,
  core : Core,
  here : () -> Here,
  view : () -> Json?,
  lock : () -> Json?,
  ways : () -> Json?,
  people : () -> (Array[(String, Json)], Map[String, Int]),
  stint : () -> Int,
  tips : @sf.TipLayer?,
  key : String,
) -> Unit {
  let role = fn() { text(view(), "role") }
  let manager = fn() { role() == "owner" || role() == "admin" }
  let ws = fn() { text(view(), "id") }
  let name = fn() { text(view(), "name") }
  match key {
    // its name and its mark: renamed, picked by its managers
    "name" =>
      @sf.group_node(b, fn(g) {
        g.pick(manager, fn(p, managed) {
          @sf.link_row_node(
            p,
            fn() { @sf.t("android-settings.workspace.name") },
            fn() {
              let ws = @signals.untracked(ws)
              let name = @signals.untracked(name)
              ask(@sf.t("android-settings.workspace.name"), name, @sf.t("android-settings.workspace.namePlaceholder"), @sf.t("common.save"), fn(
                line,
              ) {
                @settings.act(
                  core,
                  @sf.t("android-settings.workspace.renameWhat"),
                  "workspace.rename",
                  obj([("workspace", str(ws)), ("name", str(line)), ("account", str(@signals.untracked(here).sub))]),
                  done=@sf.t("android-settings.renamed"),
                )
              })
            },
            value=name,
            chevron=managed,
            goes=managed,
          )
          if managed {
            let emoji = fn() { text(view(), "emoji") }
            let icon = fn() { text(view(), "icon") }
            let marked = fn() { @sf.has_station_mark(emoji(), icon()) }
            let on = fn() { [("workspace", ws())] }
            let busy = fn() { is_doing(core, ["workspace.rename"], on()) }
            let failed = fn() { failed_of(core, ["workspace.rename"], on()) }
            @sf.link_row_node(
              p,
              fn() { @sf.t("android-settings.workspace.icon") },
              fn() {
                let ws = @signals.untracked(ws)
                open_mark_pick(core, @signals.untracked(name), @signals.untracked(emoji), @signals.untracked(icon), @sf.t("android-settings.workspace.iconWhat"), fn(
                  emoji,
                  icon,
                  done,
                ) {
                  (core.call)(
                    "workspace.rename",
                    obj([("workspace", str(ws)), ("emoji", str(emoji)), ("icon", str(icon)), ("account", str(@signals.untracked(here).sub))]),
                    done,
                  )
                })
              },
              value=fn() { if marked() { "" } else { @sf.t("android-settings.workspace.iconNone") } },
              tail=fn(e) {
                e.gap(Is(ws_tail_gap)) |> ignore
                e.show(fn() { busy() || failed() is Some(_) }, fn(d) { doing_mark_node(d, busy, failed, tips?, size=ws_doing_mark) })
                e.show(marked, fn(m) { @sf.station_mark_node(m, emoji, icon, ws_mark_narrow, fn() { @sf.theme().p.text }, stint) })
              },
              tail_shown=fn() { busy() || failed() is Some(_) || marked() },
            )
          }
        })
      })
    // its people: its heading, then each of them a block, a piece of their list card each (a block is a row)
    "people" =>
      @sf.section_heading_node(b, fn() { @sf.t("android-settings.members.title") }, note=fn() {
        let n = items(view(), "members").length().to_string()
        let waiting = if manager() { items(view(), "added").length() + items(view(), "invitations").length() } else { 0 }
        if waiting > 0 {
          @sf.t("android-settings.members.waiting", args=[("n", n), ("waiting", waiting.to_string())])
        } else {
          @sf.t("android-settings.members.count", args=[("n", n)])
        }
      })
    k if k.has_prefix("p/") => {
      let who = k.exact_view(start=2).to_owned()
      // (where they stand among them and what they are: as last, once gone, while their block goes)
      let last : Ref[(@sf.CardPiece, Json)?] = Ref(None)
      let now = fn() {
        let (all, at) = people()
        match at.get(who) {
          Some(i) => last.val = Some((@sf.card_piece_of(i, all.length()), all[i].1))
          None => ()
        }
        last.val
      }
      guard @signals.untracked(now) is Some(_) else { return }
      // (as tall as its block, its piece of the card in it as tall: card_piece_node)
      b.grow(Is(1.0)) |> ignore
      @sf.card_piece_node(b, fn() { now().map(fn(n) { n.0 }).unwrap_or(@sf.CardPiece::CardWhole) }, wide_group=true, fn(card) {
        ws_people_row_node(card, core, here, view, ways, ws, who, fn() { now().map(fn(n) { n.1 }) }, stint, tips)
      })
    }
    // workspace-wide automatic assignment allowlist: one row; pressed, its stations in a panel (ws_auto_chats_panel),
    // which subscribes to `stations` only while open so cold workspace open reads nothing extra
    "autoChats" =>
      @sf.group_node(b, fn(g) {
        g.box(fn(at) {
          @sf.link_row_node(
            at,
            fn() { @sf.t("web-pages.workspace.autoChats.title") },
            fn() {
              let (x, y, w, h) = at.placed_window_now()
              ws_auto_chats_panel(core, @signals.untracked(here), At(x, y, w, h))
            },
          )
        })
        |> ignore
      })
    // how its members' devices reach its stations: one row, how many ways are turned off at its end; pressed, its relays
    // and the ways in a panel (ws_ways_panel)
    "ways" =>
      @sf.group_node(b, fn(g) {
        g.box(fn(at) {
          @sf.link_row_node(
            at,
            fn() { @sf.t("android-settings.ways.title") },
            fn() {
              let (x, y, w, h) = at.placed_window_now()
              ws_ways_panel(core, @signals.untracked(here), At(x, y, w, h))
            },
            value=fn() { text((core.topic)("workspaceWays", { "workspace": str(ws()) }).get().value, "offLabel") },
          )
        })
        |> ignore
      })
    // switch a workspace bound to a legacy still.fail origin over to monoid (`lock.switchToMonoid`), root owner only
    "switch-monoid" => switch_monoid_node(b, core, ws, name, here, lock)
    // leaving or deleting it, in red at the foot, asked first
    _ =>
      @sf.group_node(b, fn(g) {
        @sf.link_row_node(
          g,
          fn() { @sf.t("android-settings.workspace.leaveRow") },
          fn() {
            let ws = @signals.untracked(ws)
            let name = @signals.untracked(name)
            let sub = @signals.untracked(here).sub
            confirm(
              @sf.t("android-settings.workspace.leaveTitle"),
              @sf.t("android-settings.workspace.leaveText"),
              @sf.t("android-settings.workspace.leave"),
              danger=true,
              facts=[(@sf.t("common.confirmFact.workspace"), name)],
              fn() {
                ws_gone(
                  core,
                  ws,
                  @sf.t("android-settings.workspace.leaveWhat"),
                  "workspace.removeMember",
                  obj([("workspace", str(ws)), ("member", str(sub)), ("account", str(sub))]),
                  @sf.t("android-settings.workspace.left"),
                )
              },
            )
          },
          danger=true,
          chevron=false,
        )
        g.show(fn() { role() == "owner" }, fn(o) {
          @sf.link_row_node(
            o,
            fn() { @sf.t("android-settings.workspace.delete") },
            fn() {
              let v = @signals.untracked(view)
              let ws = text(v, "id")
              let name = text(v, "name")
              let sub = @signals.untracked(here).sub
              confirm(
                @sf.t("android-settings.workspace.deleteTitle"),
                @sf.t("android-settings.workspace.deleteText", args=[("n", items(v, "stations").length().to_string()), ("app", @sf.product())]),
                @sf.t("android-settings.workspace.delete"),
                danger=true,
                facts=[(@sf.t("common.confirmFact.workspace"), name)],
                fn() {
                  ws_gone(
                    core,
                    ws,
                    @sf.t("android-settings.workspace.deleteWhat"),
                    "workspace.delete",
                    obj([("workspace", str(ws)), ("account", str(sub))]),
                    @sf.t("android-settings.workspace.deleted"),
                  )
                },
              )
            },
            danger=true,
            chevron=false,
          )
        })
      })
  }
}

///|
/// The workspace's blocks (`people`: its people each by who they are, ws_people's; `ways`: its 中继 row shown): its
/// name, its people's heading and each of them ("p/<who>"), its 中继, switching to monoid where legacy, leaving it.
fn ws_block_keys(
  people : Array[(String, Json)],
  ways : Bool,
  auto_chats? : Bool = false,
  switch_monoid? : Bool = false,
) -> Array[String] {
  let out = ["name"]
  if switch_monoid {
    out.push("switch-monoid")
  }
  out.push("people")
  for p in people {
    out.push("p/" + p.0)
  }
  if auto_chats {
    out.push("autoChats")
  }
  if ways {
    out.push("ways")
  }
  out.push("leave")
  out
}

///|
/// Switch a workspace bound to a legacy still.fail origin to monoid (`lock.switchToMonoid`),
/// shown in Workspace settings only to the root owner when `legacyOrigin` is set.
fn switch_monoid_node(
  parent : @view.View,
  core : Core,
  ws : () -> String,
  name : () -> String,
  here : () -> Here,
  lock : () -> Json?,
) -> Unit {
  let busy = fn() { is_doing(core, ["lock.switchToMonoid"], [("workspace", ws())]) }
  let label = fn() { @sf.t("web-pages.security.switchMonoidAction") }
  @sf.page_card_node(parent, fn(k) {
    @sf.words_node(k, fn() { @sf.t("web-pages.security.switchMonoidTitle") }, fn() { sec_state_lines }) |> ignore
    @sf.words_node(
      k,
      fn() { @sf.t("web-pages.security.switchMonoidLead", args=[("origin", host_of_origin(text(lock(), "legacyOrigin")))]) },
      fn() { sec_said },
    )
    |> ignore
    k.box(fn(a) {
      @sf.style_node(a, fn() { sec_actions.then(@sf.foot_reach(@sf.button_height())) })
      @sf.button_node(
        a,
        label,
        fn() {
          let origin = @signals.untracked(fn() { host_of_origin(text(lock(), "legacyOrigin")) })
          let ws_id = @signals.untracked(ws)
          let ws_name = match @signals.untracked(name) {
            "" => @signals.untracked(here).name
            n => n
          }
          switch_monoid_dialog(core, ws_id, ws_name, origin)
        },
        tone=Primary,
        busy~,
        card_words=true,
      )
      |> ignore
    })
    |> ignore
  })
}

///|
/// Confirmation dialog for switching a workspace to monoid (iOS 27 fixed short title + body facts card).
pub fn switch_monoid_dialog(core : Core, ws : String, ws_name : String, from_origin : String) -> Unit {
  @sf.confirm(
    @sf.t("web-pages.security.switchMonoidTitle"),
    @sf.t("web-pages.security.switchMonoidConfirmBody"),
    @sf.t("web-pages.security.switchMonoidAction"),
    facts=[
      (@sf.t("common.confirmFact.workspace"), ws_name),
      (@sf.t("common.confirmFact.fromOrigin"), from_origin),
      (@sf.t("common.confirmFact.toOrigin"), "app.monoid.build"),
    ],
    fn() {
      lock_call(core, ws, "switchToMonoid", @sf.t("web-pages.security.switchMonoidAction"), [], done=@sf.t("web-pages.security.switchMonoidDone"))
    },
  )
}

///|
/// The workspace's people as its view (`view`) says them now (ws_people's, `manager` and `my_sub` read as they are
/// now), each by who they are, and where each is among them: one computed for what each of their blocks reads.
fn ws_people_at(view : () -> Json?, manager : () -> Bool, my_sub : () -> String) -> () -> (Array[(String, Json)], Map[String, Int]) {
  let c = @signals.computed(fn(_) {
    let all = ws_people(view(), manager(), my_sub())
    let at : Map[String, Int] = Map([])
    for i, p in all {
      at[p.0] = i
    }
    (all, at)
  })
  fn() { c.get() }
}

///|
/// A person among the workspace's people (`who`: "m/" one in it, "a/" one added who has not signed in, "i/" an
/// invitation out; `pv` what the view says of them now) as a row of their list card in `row`.
fn ws_people_row_node(
  row : @view.View,
  core : Core,
  here : () -> Here,
  view : () -> Json?,
  ways : () -> Json?,
  ws : () -> String,
  who : String,
  pv : () -> Json?,
  stint : () -> Int,
  tips : @sf.TipLayer?,
) -> Unit {
  match who {
    k if k.has_prefix("m/") => ws_member_row_node(row, core, here, view, ways, pv, stint, tips)
    k if k.has_prefix("a/") => {
      let email = fn() { text(pv(), "email") }
      let on = fn() { [("workspace", ws()), ("email", email())] }
      ws_person_node(
        row,
        fn(l) { ws_avatar_node(l, core, email, email, fn() { "" }, stint) },
        email,
        fn() { @sf.t("android-settings.members.added", args=[("role", role_label(text(pv(), "role")))]) },
        control=fn(e) {
          ws_row_action_node(e, @sf.t("android-settings.members.remove"), core, ["workspace.removeAdded"], on, tips, fn() {
            @settings.act(
              core,
              @sf.t("android-settings.members.removeWhat"),
              "workspace.removeAdded",
              obj([("workspace", str(@signals.untracked(ws))), ("email", str(@signals.untracked(email))), ("account", str(@signals.untracked(here).sub))]),
              done=@sf.t("android-settings.members.removed"),
            )
          })
        },
      )
    }
    _ => {
      let id = fn() { text(pv(), "id") }
      let email = fn() { text(pv(), "email") }
      let on = fn() { [("workspace", ws()), ("invitation", id())] }
      ws_person_node(
        row,
        fn(l) {
          ws_avatar_node(l, core, fn() { if email() != "" { email() } else { id() } }, fn() { if email() != "" { email() } else { "?" } }, fn() {
            ""
          }, stint)
        },
        fn() { if email() != "" { email() } else { @sf.t("android-settings.members.anyone") } },
        fn() {
          @sf.t("android-settings.members.invitation", args=[("role", role_label(text(pv(), "role"))), ("until", stamp(pv(), "expires_at", "until"))])
        },
        control=fn(e) {
          ws_row_action_node(e, @sf.t("android-settings.members.revoke"), core, ["workspace.revokeInvitation"], on, tips, fn() {
            @settings.act(
              core,
              @sf.t("android-settings.members.revokeWhat"),
              "workspace.revokeInvitation",
              obj([("workspace", str(@signals.untracked(ws))), ("invitation", str(@signals.untracked(id))), ("account", str(@signals.untracked(here).sub))]),
              done=@sf.t("android-settings.members.revoked"),
            )
          })
        },
      )
    }
  }
}

///|
/// The workspace's people as its view (`v`) says them, each by who it is: those in it ("m/", with the signed-in viewer
/// pinned first so their own row is always reachable at the top); its managers' (`manager`) also those added who have
/// not signed in ("a/") and the invitations out ("i/").
fn ws_people(v : Json?, manager : Bool, my_sub : String) -> Array[(String, Json)] {
  let out : Array[(String, Json)] = []
  let rest : Array[(String, Json)] = []
  for m in items(v, "members") {
    let mv = Some(m)
    let sub = text(mv, "sub")
    let entry = ("m/" + (if sub != "" { sub } else { text(mv, "email") }), m)
    if my_sub != "" && sub == my_sub {
      out.push(entry)
    } else {
      rest.push(entry)
    }
  }
  out.append(rest)
  if manager {
    for a in items(v, "added") {
      out.push(("a/" + text(Some(a), "email"), a))
    }
    for i in items(v, "invitations") {
      out.push(("i/" + text(Some(i), "id"), i))
    }
  }
  out
}

///|
/// A person among the workspace's people, a row of its list card on either width (MemberRow) in `parent`: their
/// picture (`picture` makes it), their name (`badge` after it while it says one: 你), what is said under them, and at
/// its end on its first line `value` (their role) or `control` (移除, 撤回); pressed where it `goes` (what can be done
/// about them), `press` done then. Each as it is said now.
fn ws_person_node(
  parent : @view.View,
  picture : (@view.View) -> Unit,
  name : () -> String,
  under : () -> String,
  value? : () -> String = fn() { "" },
  tail? : (@view.View) -> Unit,
  tail_shown? : () -> Bool = fn() { true },
  control? : (@view.View) -> Unit,
  badge? : () -> String = fn() { "" },
  goes? : Bool = false,
  chevron? : Bool = false,
  press? : () -> Unit = fn() {  },
) -> Unit {
  @sf.link_row_node(
    parent,
    name,
    press,
    value~,
    note=under,
    lead=LeadMade(picture),
    face=true,
    tail?,
    tail_shown~,
    control?,
    title_after=fn(a) { ws_you_node(a, badge) },
    title_after_shown=fn() { badge() != "" },
    goes~,
    chevron~,
  )
}

///|
/// A person in the workspace (MemberRow), `m` as it is now: their picture, name (你 for the viewer) and email, their
/// role at its end; pressed (where the viewer may), opens their own workspace settings panel (`ws_self_panel`, for
/// non-viewers) or what a manager can do about another member (`ws_member_panel`: a sheet with a finger, a popover
/// with a mouse, beside the row).
fn ws_member_row_node(
  row : @view.View,
  core : Core,
  here : () -> Here,
  view : () -> Json?,
  ways : () -> Json?,
  m : () -> Json?,
  stint : () -> Int,
  tips : @sf.TipLayer?,
) -> Unit {
  let sub = fn() { text(m(), "sub") }
  let email = fn() { text(m(), "email") }
  let name = fn() {
    match text(m(), "name") {
      "" => email()
      x => x
    }
  }
  let is_self = fn() { sub() != "" && sub() == here().sub }
  let can_self = fn() { is_self() && text(view(), "role") != "viewer" }
  let can_other = fn() {
    let role = text(view(), "role")
    let manager = role == "owner" || role == "admin"
    !is_self() && manager && (text(m(), "role") != "owner" || role == "owner")
  }
  let can = fn() { can_self() || can_other() }
  let ws_id = fn() { text(view(), "id") }
  let on = fn() { [("workspace", ws_id()), ("member", sub())] }
  let calls = ["workspace.setRole", "workspace.removeMember"]
  let self_calls = ["gitIdentity.setMine", "gitIdentity.clearMine", "gitIdentity.retry"]
  let busy = fn() {
    if is_self() {
      is_doing(core, self_calls, [("workspace", ws_id())])
    } else {
      is_doing(core, calls, on())
    }
  }
  let failed = fn() -> String? {
    if is_self() {
      match text(field(ways(), "gitIdentity"), "error") {
        "" => failed_of(core, self_calls, [("workspace", ws_id())])
        err => Some(err)
      }
    } else {
      failed_of(core, calls, on())
    }
  }
  row.pick(fn() { (can(), can_self()) }, fn(r, state) {
    let (goes, show_chevron) = state
    ws_person_node(
      r,
      fn(l) { ws_avatar_node(l, core, email, name, fn() { text(m(), "picture") }, stint) },
      name,
      email,
      value=fn() { role_label(text(m(), "role")) },
      tail=fn(e) { doing_mark_node(e, busy, failed, tips?, size=ws_doing_mark) },
      tail_shown=fn() { busy() || failed() is Some(_) },
      badge=fn() { if is_self() { @sf.t("android-settings.members.you") } else { "" } },
      goes~,
      chevron=show_chevron,
      press=fn() {
        let (x, y, w, h) = r.placed_window_now()
        if @signals.untracked(is_self) {
          ws_self_panel(core, @signals.untracked(here), @signals.untracked(name), @signals.untracked(email), At(x, y, w, h))
        } else {
          let mv = @signals.untracked(m)
          ws_member_panel(core, @signals.untracked(here), mv.unwrap_or(Json::null()), @signals.untracked(name), At(x, y, w, h))
        }
      },
    )
  })
}

///|
/// A person's picture on the workspace's page (avatar's, as a node): `picture` (the core's, asked for on the page's
/// time on top, `stint`) once it comes, their initial on their colour (by `id`) till then, 28 round.
fn ws_avatar_node(
  parent : @view.View,
  core : Core,
  id : () -> String,
  name : () -> String,
  picture : () -> String,
  stint : () -> Int,
) -> Unit {
  @sf.avatar_node(parent, id, name, fn() {
    let p = picture()
    if p == "" { "" } else { (core.picture)(p, stint()) }
  }, ws_avatar)
}

///|
/// A word in the accent's wash after a person's name (you's: 你), whole on its line, as `words` says it now.
fn ws_you_node(parent : @view.View, words : () -> String) -> Unit {
  parent.box(fn(g) {
    @sf.style_node(g, fn() { ws_you_ground })
    @sf.words_node(g, words, fn() { ws_you_words }) |> ignore
  })
  |> ignore
}

///|
/// You's wash: 6 in at its sides, 6 round.
// kept across runs: a value (no field of it changes)
let ws_you_ground : @ui.Style = @ui.css("px=S1_5 radius=Md bg=AccentBg")

///|
/// Small words in the accent's ink.
// kept across runs: a value (no field of it changes)
let ws_you_words : @ui.TextStyle = @sf.caption.then(@ui.text_style(color=AccentText, wrap=false))

///|
/// What a row does at its end (RowAction) in `e`: a quiet button as every row's on the settings' pages (账号's 退出),
/// turning while it is under way, the failure mark before it a moment after (why in `tips`); `run` done as it is
/// pressed.
fn ws_row_action_node(
  e : @view.View,
  words : String,
  core : Core,
  calls : Array[String],
  on : () -> Array[(String, String)],
  tips : @sf.TipLayer?,
  run : () -> Unit,
) -> Unit {
  e.row(Is(true)).gap(Is(ws_tail_gap)).lines_up(Is(Some(Middle))) |> ignore
  let failed = fn() { failed_of(core, calls, on()) }
  e.show(fn() { failed() is Some(_) }, fn(d) { doing_mark_node(d, fn() { false }, failed, tips?, size=ws_doing_mark) })
  @sf.row_end_button_node(e, fn() { words }, run, busy=fn() { is_doing(core, calls, on()) }) |> ignore
}

///|
/// The workspace `ws` left or deleted (`call`): another of the viewer's workspaces in view at once, at its Home, while
/// still.fail cloud is asked; `done` said once it answers. (Home on `ws` itself read as broken: its chats turned to
/// 已登录的账号均无法访问此 workspace as the cloud let it go, until the list dropped it.)
fn ws_gone(core : Core, ws : String, what : String, call : String, params : Json, done : String) -> Unit {
  let (all, _, _) = @sfbase.workspaces_of((core.topic)("workspaces", {}).get().value)
  match all.iter().find_first(fn(w) { w.id != ws }) {
    Some(o) => {
      app.picked.set(o.id)
      (core.call)("prefs.set", { "workspace": Json::string(o.id) }, @sfbase.answer_unread)
    }
    None => ()
  }
  (core.home)()
  @settings.act(core, what, call, params, done~)
}

///|
/// A workspace made up, for what its page shows while it is read (workspace_block_node in its bones): its name, five
/// people.
fn workspace_sample() -> Json {
  {
    "name": Json::string(@sf.sample_words(4)),
    "role": "owner",
    "members": Json::array(
      [4, 3, 5, 3, 4].mapi(fn(i, n) {
        Json::object({
          "sub": Json::string("sample" + i.to_string()),
          "email": Json::string(@sf.sample_words(n + 8)),
          "name": Json::string(@sf.sample_words(n)),
          "role": "member",
        })
      }),
    ),
  }
}

///|
/// What can be done about person `m` (MemberSheet), by what pressed them: their role (by the owner: each with what it
/// may do, the one now checked, not picked again while one is being set), moving them out (in red, asked first: closed
/// for the asking, a step further in). A panel (a sheet with a finger) of nodes of the window's tree, made once as it
/// opens, bound to the workspace as the core says it now (`here`'s): their role set elsewhere moves the check, the
/// viewer made owner or no longer shows or hides the roles; closed once they are no longer in it or the viewer may no
/// longer do anything about them (ws_member_row_node's `can`), what it showed last kept as it goes.
fn ws_member_panel(core : Core, here : Here, m : Json, name : String, from : @sf.Anchor) -> Unit {
  let sub = text(Some(m), "sub")
  let email = text(Some(m), "email")
  let member_label = if email != "" && email != name { name + " · " + email } else { name }
  @sf.panel_nodes(@sf.t("android-settings.members.manageTitle"), from~, fn(v, close) {
    @sf.dialog_facts_card_node(v, [(@sf.t("common.confirmFact.member"), member_label)])
    // (the workspace and the person in it as the core says them now, while the viewer may act on them; else what was
    // last so, kept as the panel goes)
    let now = fn() -> (Json?, Json)? {
      let w = workspace_view(core, here).value
      guard w is Some(_) else { return None }
      match items(w, "members").iter().find_first(fn(x) { text(Some(x), "sub") == sub }) {
        Some(x) => {
          let role = text(w, "role")
          let may = (role == "owner" || role == "admin") && (text(Some(x), "role") != "owner" || role == "owner")
          if may { Some((w, x)) } else { None }
        }
        None => None
      }
    }
    let last : Ref[(Json?, Json)] = Ref((None, m))
    let shown = fn() {
      match now() {
        Some(x) => {
          last.val = x
          x
        }
        None => last.val
      }
    }
    v.reacts(fn() { workspace_view(core, here).value is Some(_) && now() is None }, fn(gone) { if gone { close() } })
    let ws = fn() { text(shown().0, "id") }
    let role = fn() { text(Some(shown().1), "role") }
    let setting = fn() { is_doing(core, ["workspace.setRole"], [("workspace", ws()), ("member", sub)]) }
    for r in ["owner", "admin", "member"] {
      v.show(fn() { text(shown().0, "role") == "owner" }, fn(row) {
        @sf.choice_row_node(
          row,
          fn() { role_label(r) },
          fn() { role() == r },
          note=fn() { @sf.t("android-misc.role." + r + ".hint") },
          disabled=setting,
          press=fn() {
            let was = @signals.untracked(role)
            let ws = @signals.untracked(ws)
            close()
            if r != was {
              @settings.act(
                core,
                @sf.t("android-settings.members.roleWhat"),
                "workspace.setRole",
                obj([("workspace", str(ws)), ("member", str(sub)), ("role", str(r)), ("account", str(here.sub))]),
                done=@sf.t("android-settings.members.roleSet"),
              )
            }
          },
        )
      })
    }
    @sf.choice_row_node(
      v,
      fn() { @sf.t("android-settings.members.moveOutRow") },
      fn() { false },
      ink=fn() { @sf.theme().p.red },
      press=fn() {
        let (w, x) = @signals.untracked(shown)
        let ws = text(w, "id")
        close()
        confirm(
          @sf.t("android-settings.members.moveOutTitle"),
          @sf.t("android-settings.members.moveOutText"),
          @sf.t("android-settings.members.moveOut"),
          danger=true,
          facts=[
            (@sf.t("common.confirmFact.member"), text(Some(x), "email")),
            (@sf.t("common.confirmFact.workspace"), text(w, "name")),
          ],
          fn() {
            @settings.act(
              core,
              @sf.t("android-settings.members.moveOutWhat"),
              "workspace.removeMember",
              obj([("workspace", str(ws)), ("member", str(sub)), ("account", str(here.sub))]),
              done=@sf.t("android-settings.members.movedOut"),
            )
          },
        )
      },
    )
  })
}

///|
/// How the workspace's members' devices reach its stations (cloud setWay, setRelays), by the row that opened it: the
/// workspace's own relays first (each removed, another added right in the panel), then still.fail's relays as one master
/// switch (turned off only while the workspace has a relay of its own). Its managers' to change; the others see them.
/// A panel of nodes of the window's tree, made once as it opens and bound to what the core says now (`here`'s workspace,
/// its `workspaceWays`): what a change brings back shows at once, the viewer no longer a manager turns nothing of it.
fn ws_ways_panel(core : Core, here : Here, from : @sf.Anchor) -> Unit {
  let new_relay = @ui.Field::new()
  @sf.panel_nodes(@sf.t("android-settings.ways.title"), from~, form=true, description=@sf.t("android-settings.ways.lead"), fn(v, _close) {
    let view = fn() { workspace_view(core, here).value }
    let manager = fn() {
      let role = text(view(), "role")
      role == "owner" || role == "admin"
    }
    let ws = fn() { text(view(), "id") }
    let ways = fn() { items((core.topic)("workspaceWays", { "workspace": str(ws()) }).get().value, "ways") }
    let ours_ways = fn() { ways().filter(fn(w) { text(Some(w), "kind") == "relay" && !flag(Some(w), "own") }) }
    let relays = fn() { ways().filter(fn(w) { flag(Some(w), "own") }).map(fn(w) { text(Some(w), "id") }) }
    // on only while every one of them is: one turned off alone (by the apps from before this one switch) shows it off,
    // and turning it on takes them all back (station's mesh/ways.ts `setWay` of `ours`)
    let ours_on = fn() { ours_ways().iter().all(fn(w) { flag(Some(w), "on") }) }
    let ours_note = fn() {
      if !manager() {
        ours_ways().map(fn(w) { text(Some(w), "name") }).filter(fn(n) { n != "" }).join("、")
      } else if relays().is_empty() && ours_on() {
        @sf.t("android-settings.ways.oursNeedOwn")
      } else {
        @sf.t("android-settings.ways.oursNote")
      }
    }
    let busy = fn() { is_doing(core, ["workspace.setWay"], [("workspace", ws())]) }
    let setting = fn() { is_doing(core, ["workspace.setRelays"], [("workspace", ws())]) }
    let id = fn(w : Json) { text(Some(w), "id") }
    let host = fn(url : String) { url.replace(old="https://", new="").replace(old="http://", new="") }
    // (who added each, as its stations keep it: an agent's chat, a person)
    let added_by = fn(url : String) {
      match ways().filter(fn(w) { id(w) == url }).get(0) {
        Some(w) => {
          let by = text(Some(w), "by")
          if by == "" { "" } else { @sf.t("android-settings.relays.by", args=[("by", by)]) }
        }
        None => ""
      }
    }
    let can_add = fn() { !setting() && !new_relay.text().trim(chars=" \t\n").is_empty() }
    let add_relay = fn() {
      guard @signals.untracked(can_add) else { return }
      let line = @signals.untracked(fn() { new_relay.text().trim(chars=" \t\n").to_owned() })
      new_relay.set("")
      let next = @signals.untracked(relays).copy()
      next.push(line)
      @settings.act(
        core,
        @sf.t("android-settings.relays.add"),
        "workspace.setRelays",
        obj([("workspace", str(@signals.untracked(ws))), ("relays", Json::array(next.map(str))), ("account", str(here.sub))]),
        done=@sf.t("android-settings.relays.added"),
      )
    }
    v.box(fn(body) {
      @sf.style_node(body, fn() { ws_way_body })
      // add a custom relay at the top of the panel
      body.show(fn() { manager() && relays().length() < 4 }, fn(row) {
        @sf.style_node(row, fn() { @sf.panel_words_in_node(row).then(ws_way_add_row) })
        row.box(fn(f) {
          @sf.style_node(f, fn() { ws_way_add_input }, in_row=true)
          @sf.input_node(
            f,
            new_relay,
            placeholder="https://relay.example.com",
            label=@sf.t("android-settings.relays.add"),
            disabled=setting,
            submitted=fn(_) { add_relay() },
          )
          |> ignore
        })
        |> ignore
        @sf.button_node(
          row,
          fn() { @sf.t("android-settings.relays.addAction") },
          add_relay,
          tone=Primary,
          busy=setting,
          disabled=fn() { !can_add() },
        )
        |> ignore
      })
      // its own relays: each removed right in the panel (one not wanted is taken away, not turned off)
      body.each(relays, fn(url) { url }, fn(row, url) {
        row.box(fn(b) {
          ws_way_row_node(b, fn() { host(url.get()) }, fn() { added_by(url.get()) }, fn(e) {
            e.show(manager, fn(k) {
              @sf.button_node(
                k,
                fn() { @sf.t("android-settings.members.remove") },
                fn() {
                  let url = @signals.untracked(fn() { url.get() })
                  let all = @signals.untracked(relays)
                  @settings.act(
                    core,
                    @sf.t("android-settings.relays.removeWhat"),
                    "workspace.setRelays",
                    obj([("workspace", str(@signals.untracked(ws))), ("relays", Json::array(all.filter(fn(r) { r != url }).map(str))), ("account", str(here.sub))]),
                    done=@sf.t("android-settings.relays.removed"),
                  )
                },
                tone=Plain,
                disabled=setting,
              )
              |> ignore
            })
          })
        })
        |> ignore
      })
      // still.fail's relays: one switch for all of them, what it does under it
      let title = fn() { @sf.t("android-settings.ways.ours") }
      ws_way_row_node(body, title, ours_note, last=true, fn(e) {
        e.show(busy, fn(s) { @sf.spinner_node(s, size=@sf.spinner_size) |> ignore })
        @sf.switch_node(
          e,
          ours_on,
          fn(on) {
            @settings.act(
              core,
              @sf.t("android-settings.ways.setWhat"),
              "workspace.setWay",
              obj([("workspace", str(@signals.untracked(ws))), ("way", str("ours")), ("on", Json::boolean(on)), ("account", str(here.sub))]),
            )
          },
          title,
          // turned off only while the workspace has a relay of its own; on, always
          disabled=fn() { !manager() || busy() || (relays().is_empty() && ours_on()) },
        )
      })
    })
    |> ignore
  })
}

///|
/// Workspace-level automatic assignment allowlist panel: subscribes to `stations` only while open, lets workspace
/// managers toggle `autoChats.save` per eligible online station, and keeps offline, tasks-only, and non-manager views
/// read-only.
fn ws_auto_chats_panel(core : Core, here : Here, from : @sf.Anchor) -> Unit {
  @sf.panel_nodes(
    @sf.t("web-pages.workspace.autoChats.title"),
    from~,
    form=true,
    description=@sf.t("web-pages.workspace.autoChats.lead"),
    fn(v, _close) {
      let view = fn() { workspace_view(core, here).value }
      let manager = fn() {
        let role = text(view(), "role")
        role == "owner" || role == "admin"
      }
      let ws = fn() { text(view(), "id") }
      let stations = fn() {
        let list = match (core.topic)("stations", { "scope": str(ws()) }).get().value {
          Some(Array(a)) => a
          _ => []
        }
        let n = list.length()
        list.mapi(fn(i, s) { (i, i + 1 == n, s) })
      }
      v.box(fn(body) {
        @sf.style_node(body, fn() { ws_way_body })
        body.each(stations, fn(x) { text(Some(x.2), "station") }, fn(row, item) {
          let st = fn() { Some(item.get().2) }
          let addr = fn() { text(st(), "station") }
          let title = fn() { text(st(), "name") }
          let tasks_only = fn() { text(st(), "mode") == "tasks" }
          let online = fn() { flag(st(), "online") }
          let on = fn() { !tasks_only() && flag(st(), "acceptAutoChats") }
          let busy = fn() { is_doing(core, ["autoChats.save"], [("station", addr())]) }
          let note = fn() {
            if tasks_only() {
              @sf.t("web-pages.workspace.autoChats.tasksOnly")
            } else if !online() {
              @sf.t("web-pages.workspace.autoChats.offline")
            } else if !manager() {
              @sf.t("web-pages.workspace.autoChats.readOnly")
            } else {
              ""
            }
          }
          let is_last = @signals.untracked(fn() { item.get().1 })
          ws_way_row_node(row, title, note, last=is_last, fn(e) {
            e.show(busy, fn(s) { @sf.spinner_node(s, size=@sf.spinner_size) |> ignore })
            @sf.switch_node(
              e,
              on,
              fn(next) {
                @settings.act(
                  core,
                  @sf.t("web-pages.stations.autoChats.what"),
                  "autoChats.save",
                  obj([("station", str(@signals.untracked(addr))), ("enabled", Json::boolean(next))]),
                )
              },
              title,
              disabled=fn() { tasks_only() || !online() || !manager() || busy() },
            )
          })
        })
      })
      |> ignore
    },
  )
}

///|
/// A row of the ways' panel in `parent`: its title, `note` under it (none where it says ""), what `end` makes at its end
/// (a switch, a button) aligned with its first line (`title`); on the panel's words' line, as its description and its
/// groups' labels are. Each as it is said now.
fn ws_way_row_node(
  parent : @view.View,
  title : () -> String,
  note : () -> String,
  end : (@view.View) -> Unit,
  last? : Bool = false,
) -> Unit {
  parent.box(fn(r) {
    let line = if last { ws_way_last_line } else { ws_way_line }
    @sf.style_node(r, fn() { @sf.panel_words_in_node(r).then(line) })
    r.box(fn(w) {
      @sf.style_node(w, fn() { ws_way_words }, in_row=true)
      @sf.words_node(w, title, fn() { ws_way_title }) |> ignore
      w.show(fn() { note() != "" }, fn(n) { @sf.words_node(n, note, fn() { @sf.meta.then(@sf.in_lines) }) |> ignore })
    })
    |> ignore
    r.box(fn(e) {
      @sf.style_node(e, fn() { ws_way_end_line }, in_row=true)
      end(e)
    })
    |> ignore
  })
  |> ignore
}

///|
/// A group's label in a panel in `parent` (station_retire_panel's): quiet, on the words' line, `words` as they are said
/// now.
fn ws_way_label_node(parent : @view.View, words : () -> String) -> Unit {
  parent.box(fn(l) {
    @sf.style_node(l, fn() { @sf.panel_words_in_node(l).then(ws_way_label_at) })
    @sf.words_node(l, words, fn() { ws_way_label_words }) |> ignore
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let ws_way_label_words : @ui.TextStyle = @ui.text_style(
  size=Meta,
  color=Muted,
  dark=@ui.text_patch(color=Over(Muted, A(Fg, O75))),
)

///|
// kept across runs: a value (no field of it changes)
let ws_way_body : @ui.Style = @ui.css("w=Full")

///|
// kept across runs: a value (no field of it changes)
let ws_way_line : @ui.Style = @ui.css("row w=Full gap=S3 align=AStart py=S2")

///|
// kept across runs: a value (no field of it changes)
let ws_way_last_line : @ui.Style = @ui.css("row w=Full gap=S3 align=AStart pt=S2")

///|
// kept across runs: a value (no field of it changes)
let ws_way_end_line : @ui.Style = @ui.css("row gap=S2 align=ACenter h=S5")

///|
// kept across runs: a value (no field of it changes)
let ws_way_words : @ui.Style = @ui.style(w=@sf.grow, gap=S0_5)

///|
// kept across runs: a value (no field of it changes)
let ws_way_label_at : @ui.Style = @ui.css("pt=S4 pb=S1")

///|
// kept across runs: a value (no field of it changes)
let ws_way_add_row : @ui.Style = @ui.css("row w=Full gap=S2 align=ACenter pt=S1_5 pb=S3")

///|
// kept across runs: a value (no field of it changes)
let ws_way_add_input : @ui.Style = @ui.style(w=@sf.grow)

///|
// kept across runs: a value (no field of it changes)
let ws_way_title : @ui.TextStyle = @ui.text_style(size=Ui, leading=L6, color=Fg)

///|
let ws_avatar : Double = 28.0

///|
let ws_mark_narrow : Double = 20.0

///|
/// What a person's row or the mark's says at its end, how it stands (doing_mark's, not inline: 14), and the room
/// between what stands there.
let ws_doing_mark : Double = 14.0

///|
let ws_tail_gap : Double = 12.0

///|
pub let ws_more_icon : Double = 16.0
