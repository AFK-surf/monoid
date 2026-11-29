// An agent's request for a third-party password manager item (`$.password` / `passwordAsk`) rendered as a card in chat
// or on the Password manager settings page. Separate from the built-in vault (`vault_ask_node.mbt`).
//
// Follows iOS 27 pane/card rules:
// - Fixed short title ("密码管理器授权" / "Password manager request")
// - Key verification details (requested query, matched Bitwarden item name, allowed hosts, command) clearly shown in body
// - Approve triggers `password.approve` (which always prompts for biometric presence); Refuse triggers `password.deny`
// - Actionable next steps when disconnected ("连接 Bitwarden"), locked ("解锁 Bitwarden"), or on web ("请在原生客户端批准")

///|
#derive(Eq)
pub(all) struct PasswordAsked {
  request : String
  query : String
  uri : String
  kind : String
  reason : String
  mode : String
  hosts : Array[String]
  how_text : String
  command : String
  status : String
  provider : String
  matched_name : String
  answer : String
  matched_id : String
  matched_item_name : String
  matched_kind : String
}

///|
let pw_pending : @sf.LiveMap[String, Bool] = @sf.LiveMap::new()

///|
pub fn password_ask_reset() -> Unit {
  pw_pending.clear()
}

///|
// kept across runs: immutable styles
let pw_card_body : @ui.Style = @ui.css("w=Full gap=S1_5")

///|
// kept across runs: immutable styles
let pw_card_foot : @ui.Style = @ui.css("row w=Full gap=S2 align=ACenter")

///|
// kept across runs: immutable styles
let pw_card_foot_col : @ui.Style = @ui.css("w=Full gap=S1_5")

///|
// kept across runs: immutable styles
let pw_detail_strong : @ui.TextStyle = @ui.text_style(size=Ui, leading=L5, weight=Medium, color=Fg, w=Full)

///|
// kept across runs: immutable styles
let pw_detail_muted : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, color=Muted, w=Full)

///|
/// Render the body details of a password manager request (shared by active card and history details panel).
pub fn password_ask_details_node(v : @view.View, ask : () -> PasswordAsked) -> Unit {
  v.box(fn(b) {
    @sf.style_node(b, fn() { pw_card_body })
    // Fixed short title
    @sf.words_node(b, fn() { tr("web-pages.passwords.card.title") }, fn() { pw_detail_strong }) |> ignore
    // Reason / query
    b.show(fn() { ask().reason != "" }, fn(s) {
      @sf.words_node(s, fn() { ask().reason }, fn() { @sf.ask_note }) |> ignore
    })
    // Matched Bitwarden item (when unlocked & found)
    b.show(fn() { ask().matched_item_name != "" }, fn(s) {
      @sf.words_node(
        s,
        fn() { fill("web-pages.passwords.card.matched", [("name", ask().matched_item_name)]) },
        fn() { pw_detail_strong },
      )
      |> ignore
    })
    // Requested item query when not matched yet
    b.show(fn() { ask().matched_item_name == "" && (ask().query != "" || ask().uri != "") }, fn(s) {
      @sf.words_node(
        s,
        fn() {
          let a = ask()
          if a.query != "" && a.uri != "" && a.query != a.uri {
            a.query + " · " + a.uri
          } else if a.query != "" {
            a.query
          } else {
            a.uri
          }
        },
        fn() { pw_detail_muted },
      )
      |> ignore
    })
    // Allowed hosts
    b.show(fn() { !ask().hosts.is_empty() }, fn(s) {
      @sf.words_node(
        s,
        fn() { fill("web-pages.passwords.card.hosts", [("hosts", ask().hosts.join(", "))]) },
        fn() { pw_detail_muted },
      )
      |> ignore
    })
    // Command
    b.show(fn() { ask().command != "" }, fn(s) {
      @sf.words_node(s, fn() { ask().command }, fn() { ask_command }) |> ignore
    })
  })
  |> ignore
}

///|
/// Render an interactive password manager request card in a chat message.
pub fn password_card_node(
  v : @view.View,
  core : Core,
  ws : () -> String,
  ask : () -> PasswordAsked,
  mine : () -> Bool,
) -> Unit {
  @sf.ask_card_node(v, fn(c) {
    password_ask_details_node(c, ask)
    c.box(fn(f) {
      @sf.style_node(f, fn() { pw_card_foot }, in_row=true)
      f.pick(
        fn() {
          if !mine() {
            "theirs"
          } else {
            let a = ask().answer
            if a == "" { "approve" } else { a }
          }
        },
        fn(p, mode) {
          match mode {
            "approve" => {
              @sf.style_node(p, fn() { pw_card_foot }, in_row=true)
              let busy = fn() { pw_pending.contains(ask().request) }
              @sf.button_node(
                p,
                fn() { tr("web-pages.passwords.card.approve") },
                fn() {
                  let a = @signals.untracked(ask)
                  if a.request == "" || pw_pending.contains(a.request) {
                    return
                  }
                  pw_pending[a.request] = true
                  let params : Array[(String, Json)] = [
                    ("workspace", str(@signals.untracked(ws))),
                    ("request", str(a.request)),
                  ]
                  if a.matched_id != "" {
                    params.push(("itemId", str(a.matched_id)))
                  }
                  (core.call)("password.approve", obj(params), fn(res) {
                    pw_pending.remove(a.request)
                    match res {
                      Ok(_) => ()
                      Err(e) => (core.say)(error_text(e))
                    }
                  })
                },
                tone=Primary,
                disabled=busy,
              )
              |> ignore
              @sf.button_node(
                p,
                fn() { tr("web-pages.passwords.card.deny") },
                fn() {
                  let a = @signals.untracked(ask)
                  if a.request == "" || pw_pending.contains(a.request) {
                    return
                  }
                  pw_pending[a.request] = false
                  (core.call)(
                    "password.deny",
                    obj([("workspace", str(@signals.untracked(ws))), ("request", str(a.request))]),
                    fn(res) {
                      pw_pending.remove(a.request)
                      match res {
                        Ok(_) => ()
                        Err(e) => (core.say)(error_text(e))
                      }
                    },
                  )
                },
                disabled=busy,
              )
              |> ignore
            }
            "disconnected" =>
              @sf.button_node(
                p,
                fn() { tr("web-pages.passwords.card.connect") },
                fn() { (core.push)(Route::Passwords) },
                tone=Primary,
              )
              |> ignore
            "locked" =>
              @sf.button_node(
                p,
                fn() { tr("web-pages.passwords.card.unlock") },
                fn() { (core.push)(Route::Passwords) },
                tone=Primary,
              )
              |> ignore
            "notFound" => {
              @sf.style_node(p, fn() { pw_card_foot_col })
              @sf.words_node(p, fn() { tr("web-pages.passwords.card.notFound") }, fn() { pw_detail_muted }) |> ignore
              @sf.button_node(
                p,
                fn() { tr("web-pages.passwords.card.deny") },
                fn() {
                  let a = @signals.untracked(ask)
                  if a.request == "" {
                    return
                  }
                  (core.call)(
                    "password.deny",
                    obj([("workspace", str(@signals.untracked(ws))), ("request", str(a.request))]),
                    fn(res) {
                      match res {
                        Ok(_) => ()
                        Err(e) => (core.say)(error_text(e))
                      }
                    },
                  )
                },
              )
              |> ignore
            }
            "elsewhere" =>
              @sf.words_node(p, fn() { tr("web-pages.passwords.card.elsewhere") }, fn() { pw_detail_muted }) |> ignore
            _ => ()
          }
        },
      )
    })
    |> ignore
  })
  |> ignore
}

///|
/// Single-line outcome summary once a password manager request has been decided.
pub fn password_outcome_node(
  v : @view.View,
  ask : () -> PasswordAsked,
) -> Unit {
  @sf.words_node(
    v,
    fn() {
      let a = ask()
      match a.status {
        "granted" => {
          let label = if a.matched_name != "" {
            a.matched_name
          } else if a.matched_item_name != "" {
            a.matched_item_name
          } else if a.query != "" {
            a.query
          } else {
            a.uri
          }
          fill("web-pages.passwords.card.granted", [("name", label)])
        }
        "denied" => tr("web-pages.passwords.card.denied")
        "withdrawn" => tr("web-pages.passwords.card.withdrawn")
        _ => tr("web-pages.passwords.card.expired")
      }
    },
    fn() { pw_detail_muted },
  )
  |> ignore
}
