// A device not yet confirmed in the workspace's safe mode (its lock): what it shows in the workspace's place, on every
// screen. Every station of a locked workspace refuses such a device, so its chats would only say they are offline.
// Nothing is asked by itself (the person who will compare the codes asks: 发送批准请求, the core's `lock.pair`); the
// core finds the person's trusted devices, one of them shows a code, it is typed here into six boxes (`lock.pairCode`),
// and how that goes is the lock's `me.pair` (finding, code, checking, wrong, none, failed, done). The shell puts it in
// the page's place while the lock's `me.waiting` says so, or its `me.needsAppText` (a web page nobody can approve there,
// which says only that: @settings.lock_waiting). Made once as nodes of the window's tree: the library's waiting page,
// then the steps as `me.pair` says them, each part bound to what it shows; the code typed into the code field's boxes
// (@ui.code_field_node), sent as it is complete, emptied for the next try where it is refused.

///|
/// The page in `parent`: the shield, 等待批准, what it waits for (who took its person out and whom to ask, where so),
/// then the steps (pair_steps_node); `clear()` of its top is under a bar (@sf.waiting_page_node). A web page nobody can approve here
/// (@settings.lock_needs_app): 请先安装客户端 and the core's words alone, nothing waited for and no trusted device to
/// name. The node.
pub fn lock_wait_node(
  parent : @view.View,
  core : Core,
  here : @settings.Here,
  clear? : () -> Double = fn() { 0.0 },
) -> @view.View {
  let waits : @signals.Signal[Json?] = @signals.signal(None)
  @sf.waiting_page_node(
    parent,
    "shield-check",
    fn() {
      // (its person's own lock begun anew on another device: what happened, the core's `me.replacedTitleText`)
      if @settings.lock_needs_app(core, here.workspace) != "" {
        @sf.t("web-pages.security.needsAppTitle")
      } else if waits.get() is Some(_) {
        @sf.t("web-pages.security.confirmed")
      } else {
        match lock_me_text(core, here.workspace, "replacedTitleText") {
          "" => @sf.t("web-pages.security.waitingTitle")
          title => title
        }
      }
    },
    fn() {
      // (first of the core's words that it says: a web page nobody can approve; its person's lock begun anew elsewhere,
      // and what that means; made their only trusted device here, whom to ask to take them out and add them again; its
      // person taken out of an upgraded workspace, by whom and when, and whom to ask, asked again by the steps once
      // added back)
      let ws = here.workspace
      match @settings.lock_needs_app(core, ws) {
        "" if waits.get() is Some(row) => pair_wait_text(Some(row))
        "" =>
          match lock_me_text(core, ws, "replacedNoteText") {
            "" =>
              match lock_me_text(core, ws, "reboundText") {
                "" =>
                  match lock_me_text(core, ws, "outText") {
                    "" => @sf.t("web-pages.security.waitingLead", args=[("name", here.name)])
                    out => out
                  }
                rebound => rebound
              }
            note => note
          }
        words => words
      }
    },
    fn(col) { pair_steps_node(col, core, fn() { here.workspace }, waits~) },
    clear~,
  )
}

///|
/// What the core's `lock` says of this device in workspace `ws` now, by `key` of its `me` (`outText`: who took its
/// person out and when, and whom to ask; `reboundText`, `replacedTitleText`, `replacedNoteText`), "" none.
fn lock_me_text(core : Core, ws : String, key : String) -> String {
  text(field((core.topic)("lock", { "workspace": Json::string(ws) }).get().value, "me"), key)
}

///|
/// Which of the steps shows: the code typed, one being found, or what is so and the request;
/// or, the code approved but no station of the lock having taken it yet, what it waits for (`Waits`); or, nothing to
/// ask, the page's lead saying why (`NeedsApp`: a web page nobody can approve here, the core's `me.needsAppText`; or
/// made its person's only trusted device while the workspace binds the lock of before, `me.reboundText`); or its
/// person's own lock begun anew on another device, 是我做的，继续 alone (`Replaced`, the core's `me.forgetText`).
#derive(Eq)
priv enum PairShows {
  Typing
  Finding
  Asked
  Waits
  NeedsApp
  Replaced
}

///|
/// The steps in `col` (on the waiting page; `in_card`: last on 设置 › 安全's card): typing, 输入… over the six boxes,
/// then 正在核对 (turning), or how many tries are left in red, until when the code holds and 重新获取安全码; finding
/// one, turning, 没收到，重新申请 under it while nothing is asked; else what is so, 发送批准请求 under it. Last in each,
/// under its action, the trusted devices it is about (lock_devices_node). On the waiting page each in the middle of
/// its column; `in_card`, from where the card's words start, the action's row reaching into the card's foot corner,
/// concentric with it, where it is last (@sf.foot_reach), only its sides where the devices come under it (their rows
/// alone, no ground of their own: a ground in its foot corner would not follow it).
fn pair_steps_node(
  col : @view.View,
  core : Core,
  ws : () -> String,
  in_card? : Bool = false,
  waits? : @signals.Signal[Json?] = @signals.signal(None),
) -> Unit {
  let pair = fn() { field(field((core.topic)("lock", { "workspace": Json::string(ws()) }).get().value, "me"), "pair") }
  let me = fn() { field((core.topic)("lock", { "workspace": Json::string(ws()) }).get().value, "me") }
  let state = fn() { text(pair(), "state") }
  let on = fn() { [("workspace", ws())] }
  let asking = fn() { @settings.is_doing(core, ["lock.pair"], on()) }
  let checking = fn() { @settings.is_doing(core, ["lock.pairCode"], on()) || state() == "checking" }
  let needs_app = fn() { @settings.lock_needs_app(core, ws()) != "" || text(me(), "reboundText") != "" }
  let shows = fn() {
    match state() {
      _ if needs_app() => NeedsApp
      _ if text(me(), "forgetText") != "" => Replaced
      _ if waits.get() is Some(_) => Waits
      "code" | "wrong" | "checking" => Typing
      "finding" => Finding
      _ if asking() => Finding
      _ => Asked
    }
  }
  // (the devices it dials, the core's rows; typing, those showing the code alone)
  let dialled = fn() { items(pair(), "approvers") }
  let showing = fn() { dialled().filter(fn(d) { flag(Some(d), "showing") }) }
  let this_code = fn() { text(pair(), "thisDeviceCode") }
  // (what is typed, kept while the page shows: emptied as a code is refused or a new one asked for)
  let typed = @ui.Field::new()
  col.pick(shows, fn(v, shown) {
    lock_steps_node(v, in_card)
    match shown {
      Typing => {
        lock_note_node(v, fn() { @sf.t("web-pages.security.pairEnter") }, in_card~)
        v.show(fn() { this_code() != "" }, fn(c) { lock_this_code_node(c, this_code, in_card~) })
        @ui.code_field_node(
          v,
          typed,
          fn(code) {
            (core.call)("lock.pairCode", { "workspace": Json::string(ws()), "code": Json::string(code) }, fn(r) {
              match r {
                Err(_) => typed.set("")
                // (approved, but no station took it yet: the code put away as on approval, its sentence said)
                Ok(v) if field(Some(v), "pending") is Some(row) && text(Some(row), "state") == "waiting" => {
                  typed.set("")
                  waits.set(Some(row))
                  (core.say)(pair_wait_text(Some(row)))
                }
                Ok(_) => ()
              }
            })
          },
          label=@signals.untracked(fn() { @sf.t("web-pages.security.pairEnter") }),
          wrong=fn() { state() == "wrong" },
          enabled=fn() { !checking() },
          inks=fn() {
            let th = @ui.tree_theme()
            { digits: th.color(Fg), off: th.color(Muted), edge: th.color(@sf.code_edge), next: th.color(Fg), wrong: th.color(Danger) }
          },
        )
        |> ignore
        // (the trusted device asking its person there: where to look, as the core says it; till then 正在验证)
        v.show(checking, fn(n) {
          lock_note_node(
            n,
            fn() {
              match text(pair(), "checkingText") {
                "" => @sf.t("web-pages.security.pairChecking")
                words => words
              }
            },
            turning=true,
            in_card~,
          )
        })
        v.show(fn() { !checking() }, fn(n) {
          lock_steps_node(n, in_card)
          // (what the core says of it, the device showing the code maybe gone; a core of before says nothing)
          n.show(fn() { state() == "wrong" }, fn(w) {
            @sf.words_node(w, fn() {
              match text(pair(), "error") {
                "" => @sf.t("web-pages.security.pairWrong", args=[("n", count(pair(), "left").to_string())])
                words => words
              }
            }, fn() { lock_failed })
            .words_centered(Is(!in_card))
            |> ignore
          })
          // (how long the code holds, and a new one asked for at any time: the code gone or not read in time)
          n.show(fn() { text(pair(), "untilText") != "" }, fn(u) { lock_note_node(u, fn() { text(pair(), "untilText") }, in_card~) })
          lock_actions_node(n, in_card, showing, fn(a) {
            @sf.button_node(a, fn() { @sf.t("web-pages.security.pairAgain") }, fn() {
              typed.set("")
              @settings.lock_call(core, ws(), "pair", @sf.t("web-pages.security.pairAgain"), [])
            }, tone=Ghost, card_words=in_card)
            |> ignore
          })
        })
        lock_devices_node(v, showing, in_card)
        lock_unverified_node(v, pair, fn() { showing().length() > 0 }, in_card)
      }
      Finding => {
        lock_note_node(v, fn() { @sf.t("web-pages.security.pairFinding") }, turning=true, in_card~)
        v.show(fn() { this_code() != "" }, fn(c) { lock_this_code_node(c, this_code, in_card~) })
        // asked again while it looks: the person opened a trusted device and nothing came up (2026-11-06 the user:
        // 「直接加个没收到重新申请的按钮」)
        v.show(fn() { !asking() }, fn(n) {
          lock_actions_node(n, in_card, dialled, fn(a) {
            @sf.button_node(a, fn() { @sf.t("web-pages.security.pairRetry") }, fn() {
              @settings.lock_call(core, ws(), "pair", @sf.t("web-pages.security.pairRetry"), [])
            }, tone=Ghost, card_words=in_card)
            |> ignore
          })
        })
        lock_devices_node(v, dialled, in_card)
        lock_unverified_node(v, pair, fn() { dialled().length() > 0 }, in_card)
      }
      Waits => if in_card { lock_note_node(v, fn() { pair_wait_text(waits.get()) }, in_card~) }
      // (nobody could answer an ask: no button that asks, the core's words the page's lead; the owner, 2026-11-13: 「开了
      // 安全模式那就需要 app」)
      NeedsApp => ()
      // (what happened is the page's title and lead; the one press that says it was them, `lock.forgetOwn`, after
      // which it asks to join the lock begun anew)
      Replaced =>
        lock_actions_node(v, in_card, fn() { [] }, fn(a) {
          @sf.button_node(
            a,
            fn() { text(me(), "forgetText") },
            fn() { @settings.lock_call(core, ws(), "forgetOwn", text(me(), "forgetText"), []) },
            tone=Primary,
            busy=fn() { @settings.is_doing(core, ["lock.forgetOwn"], on()) },
            card_words=in_card,
          )
          |> ignore
        })
      Asked => {
        v.show(fn() { state() == "failed" }, fn(n) {
          @sf.words_node(n, fn() { text(pair(), "error") }, fn() { lock_failed }).words_centered(Is(!in_card)) |> ignore
        })
        v.show(fn() { state() != "failed" }, fn(n) {
          lock_note_node(n, fn() {
            match state() {
              "none" => @sf.t("web-pages.security.pairNone")
              _ =>
                @sf.t(
                  if flag(me(), "unsigned") {
                    "web-pages.security.upgradeNotAsked"
                  } else if flag(me(), "confirmed") && flag(me(), "ownLock") {
                    "web-pages.security.ownOutsideNotAsked"
                  } else {
                    "web-pages.security.notAsked"
                  },
                )
            }
          }, in_card~)
        })
        // (none found: which they are, its note having said to open one)
        let asked_devices = fn() { if state() == "none" { dialled() } else { [] } }
        // (none of its person's own devices answered: this device made their only trusted one, `lock.restartOwn`, a
        // second action beside the request, what it does said under them)
        let can_restart = fn() { text(me(), "restartText") != "" && (state() == "none" || state() == "failed") }
        lock_actions_node(v, in_card, asked_devices, below=can_restart, fn(a) {
          @sf.button_node(a, fn() { @sf.t("web-pages.security.request") }, fn() {
            @settings.lock_call(core, ws(), "pair", @sf.t("web-pages.security.request"), [])
          }, tone=Primary, card_words=in_card)
          |> ignore
          a.show(can_restart, fn(b) {
            @sf.button_node(
              b,
              fn() { text(me(), "restartText") },
              fn() { @settings.lock_call(core, ws(), "restartOwn", text(me(), "restartText"), []) },
              tone=Ghost,
              busy=fn() { @settings.is_doing(core, ["lock.restartOwn"], on()) },
              card_words=in_card,
            )
            |> ignore
          })
        })
        v.show(can_restart, fn(n) { lock_note_node(n, fn() { text(me(), "restartNoteText") }, in_card~) })
        lock_devices_node(v, asked_devices, in_card)
        lock_unverified_node(v, pair, fn() { asked_devices().length() > 0 }, in_card)
      }
    }
  })
}

///|
/// Format the approving device's station names in the language of this device.
fn pair_wait_text(row : Json?) -> String {
  let names = items(row, "stations").filter_map(fn(v) {
    match v {
      String(s) if s != "" => Some(s)
      _ => None
    }
  })
  match names {
    [] => @sf.t("web-pages.security.pairWaitStation")
    [name] => @sf.t("web-pages.security.pairWaitStationNamed", args=[("stations", name)])
    [.. others, last] =>
      @sf.t("web-pages.security.pairWaitStations", args=[
        ("others", others.to_owned().join(@sf.t("web-main.list.separator"))),
        ("last", last),
      ])
  }
}

///|
/// What holds some of the steps (`v`): as the page's column lays them out, 14 apart, each as wide as it is, in the
/// middle (wait_column's); `in_card`, from where the card's words start.
fn lock_steps_node(v : @view.View, in_card : Bool) -> Unit {
  @sf.style_node(v, fn() { if in_card { lock_steps_carded } else { lock_steps } })
}

///|
// kept across runs: a value (no field of it changes)
let lock_steps : @ui.Style = @ui.css("w=Full gap=S3_5 align=ACenter")

///|
/// On 设置 › 安全's card: from where the card's words start, 8 apart (the card's own lines', closer than the waiting
/// page's).
// kept across runs: a value (no field of it changes)
let lock_steps_carded : @ui.Style = @ui.css("w=Full gap=S2 align=AStart")

///|
/// This device's verification code shown under the pairing instruction so the user can match it on their trusted device.
fn lock_this_code_node(parent : @view.View, code : () -> String, in_card? : Bool = false) -> Unit {
  parent.box(fn(box) {
    @sf.style_node(box, fn() { lock_this_code_box })
    box
    .words_runs(
      By(fn() {
        [
          @ui.span(@sf.t("web-pages.security.thisDeviceCodeLabel"), color=@sf.theme().p.muted),
          @ui.span(code(), mono=true, bold=true, color=@sf.theme().p.text),
        ]
      }),
      look=@ui.style_words(@sf.meta.then(@sf.full_words)),
    )
    .words_centered(Is(!in_card))
    |> ignore
  })
  |> ignore
}

///|
// kept across runs: a value (no field of it changes)
let lock_this_code_box : @ui.Style = @ui.css("w=Full")

///|
/// What is so (lock_note's): `words()`, a turning ring before it where `turning`; each line in the middle but
/// `in_card`.
fn lock_note_node(parent : @view.View, words : () -> String, turning? : Bool = false, in_card? : Bool = false) -> Unit {
  parent.box(fn(row) {
    @sf.style_node(row, fn() { if turning { lock_note_turning } else { lock_note } })
    if turning {
      // (the ring on the words' first line, in the middle of it, never on the middle of words of two lines; a line
      // after it starts where the first's words do: the row as wide as its words, in the middle of the steps)
      row.box(fn(g) {
        g
        .width(Is(Some(lock_spin)))
        .height(By(fn() { Some(@sf.node_sp(g, @ui.tree_theme().text_size(Meta).1)) }))
        .shrink(Is(0.0))
        .lines_up(Is(Some(Middle)))
        .lies_along(Is(Middle))
        |> ignore
        @sf.spinner_node(g, size=lock_spin) |> ignore
      })
      |> ignore
      row.box(fn(w) {
        w.shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
        @sf.words_node(w, words, fn() { lock_note_words }).words_centered(Is(false)) |> ignore
      })
      |> ignore
    } else {
      // (each line in the middle: lock_note_words' center; on a card from where its words start)
      @sf.words_node(row, words, fn() { lock_note_words }).words_centered(Is(!in_card)) |> ignore
    }
  })
  |> ignore
}

///|
/// The trusted devices a step is about (`list()`, the core's LockApprover rows) on a quiet card under its action;
/// nothing where the list is empty. A device to a row (@sf.icon_point_row_node's Listed): its mark (a phone, a
/// computer) on the first line of which machine (the user, #4213, 2026-11-10: fewer words, and under the buttons, which
/// matter more and are never pushed out by it). `in_card` (设置 › 安全's): its rows alone, from where the card's words
/// start.
fn lock_devices_node(parent : @view.View, list : () -> Array[Json], in_card : Bool) -> Unit {
  parent.show(fn() { list().length() > 0 }, fn(room) {
    @sf.style_node(room, fn() { if in_card { lock_devices_carded } else { lock_devices } })
    room.box(fn(card) {
      @sf.style_node(card, fn() { if in_card { lock_devices_rows } else { lock_devices_card } })
      // (as wide as its rows, no wider than the steps: a long name goes on in another line)
      card.max_width(Is(Some(lock_devices_most)), within=true) |> ignore
      card.each(fn() { indexed(list()) }, fn(e) { e.0 }, fn(row, e) {
        let d = fn() { Some(e.get().1) }
        let kind = fn() { lock_device_icon(d()) }
        let hint = fn() { lock_device_hint(d()) }
        // (its mark on its name's first line: a long name goes on in another line under it;
        // app brand / approver owner shown quietly under the name so the user opens the right app)
        row.pick(fn() { hint() != "" }, fn(k, has_hint) {
          if has_hint {
            @sf.icon_point_row_node(k, @signals.untracked(kind), fn() { text(d(), "nameText") }, rest=hint, icon_now=kind, look=@sf.PointLook::Listed)
          } else {
            @sf.icon_point_row_node(k, @signals.untracked(kind), fn() { text(d(), "nameText") }, icon_now=kind, look=@sf.PointLook::Listed)
          }
        })
      })
    })
    |> ignore
  })
}

///|
/// The actions' row (lock_actions'), what `make` puts in it; `in_card`, last on the card (devices under it: `devices()`
/// says none, nor anything else, `below()`) into its foot corner, concentric with it, else out to its sides alone
/// (@sf.foot_reach, over_foot_reach). Two that have not the room side by side go one over the other: on the card the
/// first (its main one) kept last, in the foot corner, the other over it (wrapped the other way); on the waiting page
/// each line in the middle.
fn lock_actions_node(
  parent : @view.View,
  in_card : Bool,
  devices : () -> Array[Json],
  below? : () -> Bool = fn() { false },
  make : (@view.View) -> Unit,
) -> Unit {
  parent.box(fn(row) {
    @sf.style_node(row, fn() {
      if !in_card {
        lock_actions_centred
      } else if devices().is_empty() && !below() {
        lock_actions.then(@sf.foot_reach(@sf.button_height()))
      } else {
        lock_actions.then(@sf.over_foot_reach(@sf.button_height()))
      }
    })
    row.wraps(Is(Some(@ui.Space::S2_5.px())), reverse=in_card) |> ignore
    make(row)
  })
  |> ignore
}

///|
/// What is so (waitingNote: a turning ring 8 before it, muted, the meta's size); why it failed (waitingFailed: red).
// kept across runs: a value (no field of it changes)
let lock_note : @ui.Style = @ui.css("row gap=S2 align=ACenter")

///|
/// With its turning ring: lock_note's, the ring on the first line (lock_note_node).
// kept across runs: a value (no field of it changes)
let lock_note_turning : @ui.Style = @ui.css("row gap=S2 align=AStart")
///|
// kept across runs: a value (no field of it changes)
let lock_note_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, center=true)
///|
// kept across runs: a value (no field of it changes)
let lock_failed : @ui.TextStyle = @ui.text_style(size=Meta, leading=L6, color=Danger, center=true)
///|
let lock_spin : Double = 12.0
///|
/// The trusted devices it dials: their card's place, in the middle under the step's action.
// kept across runs: a value (no field of it changes)
let lock_devices : @ui.Style = @ui.css("w=Full align=ACenter")
///|
/// Their card: a quiet ground over whatever it is on (the page, 设置 › 安全's card), 16 and 12 in, its rows 12 apart;
/// as wide as its rows, no wider than the steps (lock_devices_most, and the room there is).
// kept across runs: a value (no field of it changes)
let lock_devices_card : @ui.Style = @ui.css("px=S4 py=S3 gap=S3 radius=Xl bg=Tint").then(@ui.style(max_w=Fixed(lock_devices_most)))
///|
let lock_devices_most : Double = 412.0
///|
/// Quiet subtitle for an approver device row: its owner (when another member) and app brand (still.fail / monoid).
fn lock_device_hint(d : Json?) -> String {
  let owner = text(d, "ownerText")
  let app = text(d, "appText")
  if owner != "" && app != "" {
    owner + " · " + app
  } else if owner != "" {
    owner
  } else {
    app
  }
}

///|
/// A device's mark by what the core says it is (LockApprover `kind`): a phone, else a computer.
fn lock_device_icon(d : Json?) -> String {
  if text(d, "kind") == "phone" {
    "phone"
  } else {
    "monitor"
  }
}
///|
/// 发送批准请求's row (actions: 10 apart).
// kept across runs: a value (no field of it changes)
let lock_actions : @ui.Style = @ui.css("row gap=S2_5 align=ACenter")

///|
/// On the waiting page: each line of them in the middle, where two go one over the other.
// kept across runs: a value (no field of it changes)
let lock_actions_centred : @ui.Style = @ui.css("row gap=S2_5 align=ACenter justify=JCenter")

///|
/// Under the devices it dials (`lock_devices_node`): that some are named by the person's stations alone, as the try began
/// (`LockPair.approversUnverifiedText`), with what to do, while they are listed (`listed`); nothing where none is.
fn lock_unverified_node(v : @view.View, pair : () -> Json?, listed : () -> Bool, in_card : Bool) -> Unit {
  v.show(fn() { listed() && text(pair(), "approversUnverifiedText") != "" }, fn(u) {
    lock_note_node(u, fn() { text(pair(), "approversUnverifiedText") }, in_card~)
  })
}
