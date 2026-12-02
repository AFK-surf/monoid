// A new device asking for this one's code (the core's `lockPrompts`, views/pair.ts) puts up a panel over
// whichever page is open. 接受 reveals the code for this request. Typing it on the new device starts approval.
// 拒绝 invalidates the code (`lockPrompt.deny`). Closing before acceptance denies the request. After acceptance the code stays valid.

///|
/// The asks put up here (`ask_of`), then turned away or closed: not put up again while the core
/// has yet to drop them. The same device asking again (a new code) is put up again: it was not until the app started
/// again (2026-10-23, 弹窗不弹). What the core dropped is forgotten here too.
let prompts_closed : Array[String] = []

///|
fn ask_of(r : Json) -> String {
  let ask = Some(r)
  text(ask, "device") + " " + text(ask, "code") + " " + number(ask, "until").to_string()
}

///|
fn lock_prompts_reset() -> Unit {
  prompts_closed.clear()
}

///|
/// The oldest device waiting on this one's code, put up in a sheet when nothing else is (`free`: no sheet of the
/// app's up): done as what it reads changes, over the pages (sfapp's signed_in_prompts).
pub fn lock_prompts(core : Core, free : Bool) -> Unit {
  let prompts = (core.topic)("lockPrompts", Map([])).get().value
  let pairing = items(prompts, "pairing")
  if prompts is Some(_) {
    prompts_closed.retain(fn(d) {
      for i in 0..<pairing.length() {
        if ask_of(pairing[i]) == d {
          return true
        }
      }
      false
    })
  }
  let mut waiting : Json? = None
  for r in pairing {
    if !prompts_closed.contains(ask_of(r)) {
      waiting = Some(r)
      break
    }
  }
  match waiting {
    Some(r) if free && !@sf.presenting() => pair_sheet(core, r)
    _ => ()
  }
}

///|
/// Show the device and what it asks for before revealing the code. Close when this request ends.
fn pair_sheet(core : Core, r : Json) -> Unit {
  let rv = Some(r)
  let device = text(rv, "device")
  let ask = ask_of(r)
  let now = fn() { prompt_now(core, "pairing", fn(x) { ask_of(x) == ask }) }
  let live = fn() { now() is Some(Some(_)) }
  let accepted = @signals.signal(false)
  // (put up once: closed by hand or by the core's drop alike, not again)
  prompts_closed.push(ask)
  // A request from the same device may have replaced this one while the panel closes.
  let mut finished = false
  let finish = fn(deny : Bool) {
    if !finished && live() {
      finished = true
      let args = obj([("device", str(device))])
      if deny {
        act(core, tr("web-pages.security.denyDevice"), "lockPrompt.deny", args)
      } else {
        (core.call)("lockPrompt.hide", args, answer_unread)
      }
    }
  }
  let foot = fn(v, close : () -> Unit) {
    @sf.button_node(v, fn() { tr("web-pages.security.pairDeny") }, fn() {
      finish(true)
      close()
    })
    |> ignore
    @sf.foot_place_node(v, fn() { !accepted.get() }, fn(actions) {
      @sf.button_node(
        actions,
        fn() { tr("web-pages.security.pairAccept") },
        fn() {
          if live() {
            accepted.set(true)
          }
        },
        tone=Primary,
        disabled=fn() { !live() },
      )
      |> ignore
    })
  }
  @sf.panel_nodes(tr("web-pages.security.pairTitle"), from=Unanchored, gone=fn() { finish(!accepted.get()) }, foot~, fn(v, close) {
    // done or turned away on another device: gone here too, as the core says so; asked in one more workspace
    // meanwhile, named too (what it shows bound to the ask as the core holds it now, as it was put up till then)
    prompt_goes(v, now, close)
    let shown = fn() -> Json? {
      match now() {
        Some(Some(x)) => Some(x)
        _ => rv
      }
    }
    let places = fn() { items(shown(), "workspaces") }
    let handover = fn() { items(shown(), "handoverVaults") }
    let has_grants = fn() { flag(shown(), "willSign") || !handover().is_empty() }
    let person_text = fn() {
      let s = shown()
      let name_part = match text(s, "name") {
        "" => text(s, "email")
        n => n
      }
      let email = text(s, "email")
      if email != "" && email != name_part { name_part + " · " + email } else { name_part }
    }
    let has_meta = fn() {
      let s = shown()
      text(s, "deviceText") != "" || person_text() != "" || text(s, "deviceCode") != "" || text(s, "build") != ""
    }
    let code = fn() {
      match now() {
        Some(Some(x)) if accepted.get() => text(Some(x), "code")
        _ => ""
      }
    }
    v.box(fn(col) {
      @sf.style_node(col, fn() { pair_column })
      // Prominent requester + device + verification code block at top of body so variable-length identity details
      // stay scannable and never stretch the dialog/sheet title.
      col.show(has_meta, fn(m) {
        @sf.style_node(m, fn() { pair_meta_box.then(@sf.panel_card_out_node(m)) })
        m.radius(Is(@sf.quiet_card_corner)) |> ignore
        m.show(fn() { text(shown(), "deviceText") != "" }, fn(dev) {
          @sf.words_node(dev, fn() { text(shown(), "deviceText") }, fn() { pair_device_hero }) |> ignore
        })
        m.show(fn() { person_text() != "" }, fn(line) {
          @sf.style_node(line, fn() { pair_meta_kv })
          line.wraps(Is(Some(2.0))) |> ignore
          @sf.words_node(line, fn() { tr("web-pages.security.pairRequester") }, fn() { pair_meta_key }).shrink(Is(0.0)) |> ignore
          @sf.words_node(line, person_text, fn() { pair_meta_val }).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
        })
        m.show(fn() { text(shown(), "deviceCode") != "" }, fn(line) {
          @sf.style_node(line, fn() { pair_meta_kv })
          line.wraps(Is(Some(2.0))) |> ignore
          @sf.words_node(line, fn() { tr("web-pages.security.pairDeviceCode") }, fn() { pair_meta_key }).shrink(Is(0.0)) |> ignore
          line.box(fn(code_box) {
            code_box
            .shrink(Is(1.0))
            .min_width(Is(Some(0.0)))
            .words_runs(
              By(fn() { [@ui.span(text(shown(), "deviceCode"), mono=true, bold=true, color=@sf.theme().p.text)] }),
              look=@ui.style_words(pair_code_val),
            )
            |> ignore
          })
          |> ignore
        })
        m.show(fn() { text(shown(), "build") != "" }, fn(line) {
          @sf.words_node(line, fn() { fill("web-pages.security.pairBuild", [("build", text(shown(), "build"))]) }, fn() { pair_body })
          |> ignore
        })
      })
      @sf.words_node(
        col,
        fn() { tr(if accepted.get() { "web-pages.security.pairCodeShown" } else { "web-pages.security.pairBody" }) },
        fn() { pair_body },
      )
      |> ignore
      // (asked into the person's own lock, no workspace's: said so)
      col.show(fn() { places().is_empty() }, fn(p) {
        @sf.words_node(p, fn() { tr("web-pages.security.pairPersonal") }, fn() { pair_places_head }) |> ignore
      })
      col.show(fn() { !places().is_empty() }, fn(p) {
        @sf.style_node(p, fn() { pair_places })
        @sf.words_node(p, fn() { tr("web-pages.security.promptFor") }, fn() { pair_places_head }) |> ignore
        p.each(places, fn(w) { text(Some(w), "id") }, fn(line, w) {
          let wv = fn() { Some(w.get()) }
          // its mark before its name, its letter where it has none
          @sf.style_node(line, fn() { pair_place_line })
          @sf.workspace_badge_node(line, fn() { text(wv(), "name") }, fn() { text(wv(), "emoji") }, fn() { text(wv(), "icon") }, pair_place_mark)
          @sf.words_node(line, fn() { text(wv(), "name") }, fn() { pair_place }) |> ignore
        })
        // (someone's first device in an upgraded workspace: the role approving lets them in as, the core's `roleText`,
        // from where 申请访问 and the workspaces' marks start)
        p.show(fn() { text(shown(), "roleText") != "" }, fn(r) {
          @sf.words_node(r, fn() { text(shown(), "roleText") }, fn() { pair_body }) |> ignore
        })
      })
      // explicit grant scope: signing capability and vaults whose keys will be handed over automatically
      col.show(has_grants, fn(g) {
        @sf.style_node(g, fn() { pair_places })
        @sf.words_node(g, fn() { tr("web-pages.security.pairGrantHead") }, fn() { pair_places_head }) |> ignore
        g.show(fn() { flag(shown(), "willSign") }, fn(s) {
          @sf.words_node(s, fn() {
            if flag(shown(), "ownRequest") { tr("web-pages.security.pairGrantSignOwn") } else { tr("web-pages.security.pairGrantSign") }
          }, fn() { pair_grant_item }) |> ignore
        })
        g.each(handover, fn(v) { text(Some(v), "id") }, fn(row, v) {
          let vv = fn() { Some(v.get()) }
          @sf.words_node(
            row,
            fn() {
              let name = text(vv(), "name")
              let n = count(vv(), "items").to_string()
              let ws_name = text(vv(), "workspaceName")
              let multi_ws = places().length() > 1 && ws_name != ""
              let is_ws = text(vv(), "scope") == "workspace"
              match (is_ws, multi_ws) {
                (true, true) => fill("web-pages.security.pairGrantVaultWorkspaceIn", [("name", name), ("workspace", ws_name), ("n", n)])
                (true, false) => fill("web-pages.security.pairGrantVaultWorkspace", [("name", name), ("n", n)])
                (false, true) => fill("web-pages.security.pairGrantVaultPersonalIn", [("name", name), ("workspace", ws_name), ("n", n)])
                (false, false) => fill("web-pages.security.pairGrantVaultPersonal", [("name", name), ("n", n)])
              }
            },
            fn() { pair_grant_item },
          )
          |> ignore
        })
      })
      col.show(fn() { code() != "" }, fn(revealed) {
        @sf.style_node(revealed, fn() { pair_column })
        @sf.code_display_node(revealed, code) |> ignore
        revealed.show(fn() { text(shown(), "untilText") != "" }, fn(u) {
          @sf.words_node(u, fn() { text(shown(), "untilText") }, fn() { pair_until }) |> ignore
        })
        @sf.words_node(revealed, fn() { tr("web-pages.security.pairNote") }, fn() { @sf.note.then(@sf.full_words) }) |> ignore
      })
    })
    |> ignore
  })
}

///|
/// What the panel holds, 12 apart.
// kept across runs: a value (no field of it changes)
let pair_column : @ui.Style = @ui.css("w=Full gap=S3")

///|
/// Whose device it is and what.
// kept across runs: a value (no field of it changes)
let pair_body : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, dark=@ui.text_patch(color=Over(Muted, A(Fg, O95))), w=Full)

///|
/// Concentric quiet verification card (`bg=A(Fg,O5)`, `card_radius`, `panel_card_in` from panel edges)
/// for device name, requester, verification code, and client build.
// kept across runs: a value (no field of it changes)
let pair_meta_box : @ui.Style = @ui.css("w=Full p=S4 gap=S1_5 bg=A(Fg,O5) clip")

///|
/// Requesting device name highlighted prominently inside the pairing verification card.
// kept across runs: a value (no field of it changes)
let pair_device_hero : @ui.TextStyle = @ui.text_style(size=Title, weight=Semibold, color=Fg, w=Full)

///|
/// Key-value row inside the pairing verification card (label + value separated by 8pt gap, wrapping cleanly).
// kept across runs: a value (no field of it changes)
let pair_meta_kv : @ui.Style = @ui.css("row w=Full gap=S2 align=AFirstLine")

///|
// kept across runs: a value (no field of it changes)
let pair_meta_key : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, dark=@ui.text_patch(color=Over(Muted, A(Fg, O95))))

///|
// kept across runs: a value (no field of it changes)
let pair_meta_val : @ui.TextStyle = @ui.text_style(size=Meta, weight=Semibold, color=Fg)

///|
/// Prominent verification code value inside the pairing verification card.
// kept across runs: a value (no field of it changes)
let pair_code_val : @ui.TextStyle = @ui.text_style(size=Body, weight=Semibold, color=Fg, tracking=Wider)

///|
/// A granted capability or handed-over vault row under 批准后将授予.
// kept across runs: a value (no field of it changes)
let pair_grant_item : @ui.TextStyle = @ui.text_style(size=Meta, leading=L5, color=Fg, w=Full)

///|
/// Where it asks to be let in: 申请访问 (13 muted), each workspace's name under it (16 semibold), 4 apart.
// kept across runs: a value (no field of it changes)
let pair_places : @ui.Style = @ui.css("w=Full gap=S1")

///|
// kept across runs: a value (no field of it changes)
let pair_places_head : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted)

///|
// kept across runs: a value (no field of it changes)
let pair_place : @ui.TextStyle = @ui.text_style(size=Title, weight=Semibold, color=Fg)

///|
/// A workspace asked into: its mark 8 before its name, as tall as its words.
// kept across runs: a value (no field of it changes)
let pair_place_line : @ui.Style = @ui.css("row gap=S2 align=ACenter")

///|
let pair_place_mark : Double = 20.0

///|
/// Until when the code holds, under it (13 muted, centred).
// kept across runs: a value (no field of it changes)
let pair_until : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, center=true, w=Full)
