// An agent's request for an external password (`$.password` / `passwordAsk`) rendered as a card in chat.
// Separate from the built-in vault (`vault_ask_node.mbt`).
//
// Universal external password flow:
// - Fixed short title ("密码管理器授权") + reason as lead line
// - Same 5 labelled rows in every state: 请求条目 / 匹配条目 (with source) / 方式 / 允许主机 / 命令 (monospaced, wrapped)
// - Base path: "这次手动填入（不保存）" is always available (token / login / ssh_key masked input with paste, cleared once sent)
// - Core-resident Bitwarden and desktop app-resident 1Password (`op`) both approve through the same `password.approve` path
// - Concentric card foot buttons via `@sf.ask_buttons_node` (zero corner faults)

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
let pw_typed_open : @sf.LiveMap[String, Bool] = @sf.LiveMap::new()

///|
pub fn password_ask_reset() -> Unit {
  pw_pending.clear()
  pw_typed_open.clear()
}

///|
// kept across runs: immutable styles
let pw_card_body : @ui.Style = @ui.css("w=Full gap=S1_5")

///|
// kept across runs: immutable styles
let pw_card_foot_col : @ui.Style = @ui.css("w=Full gap=S2")

///|
// kept across runs: immutable styles
let pw_detail_row : @ui.Style = @ui.css("w=Full gap=S0_5")

///|
// kept across runs: immutable styles
let pw_detail_strong : @ui.TextStyle = @ui.text_style(size=Ui, leading=L5, weight=Medium, color=Fg, w=Full)

///|
// kept across runs: immutable styles
let pw_detail_muted : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, color=Muted, w=Full)

///|
// kept across runs: immutable styles
let pw_detail_value : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, color=Fg, w=Full)

///|
// kept across runs: immutable styles
let pw_command_style : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4_75, color=Fg, wrap=true, w=Full)

///|
fn pw_provider_label(provider : String) -> String {
  match provider {
    "1password" => tr("web-pages.passwords.provider1Password")
    "typed" => tr("web-pages.passwords.providerTyped")
    _ => tr("web-pages.passwords.providerBitwarden")
  }
}

///|
fn pw_mode_label(mode : String) -> String {
  match mode {
    "env" => tr("web-pages.passwords.card.modeEnv")
    "file" => tr("web-pages.passwords.card.modeFile")
    "ssh" => tr("web-pages.passwords.card.modeSsh")
    _ => tr("web-pages.passwords.card.modeProxy")
  }
}

///|
fn pw_requested_text(a : PasswordAsked) -> String {
  if a.query != "" && a.uri != "" && a.query != a.uri {
    a.query + " · " + a.uri
  } else if a.query != "" {
    a.query
  } else {
    a.uri
  }
}

///|
fn pw_labelled_runs(label : String, value : String, emphasis~ : Bool = false, warn~ : Bool = false) -> Array[@ui.Run] {
  let t = @sf.theme()
  let val_color = if warn { t.p.warn_ink } else { t.p.text }
  let val_weight = if emphasis { 600 } else { 400 }
  [@ui.span(label + "：", color=t.p.muted), @ui.span(value, weight=val_weight, color=val_color)]
}

///|
/// Render the body details of an external password request (same 5 labelled rows in every state).
pub fn password_ask_details_node(v : @view.View, ask : () -> PasswordAsked) -> Unit {
  v.box(fn(b) {
    @sf.style_node(b, fn() { pw_card_body })
    // Fixed short title
    @sf.words_node(b, fn() { tr("web-pages.passwords.card.title") }, fn() { pw_detail_strong }) |> ignore
    // Reason as lead line
    b.show(fn() { ask().reason != "" }, fn(s) {
      @sf.words_node(s, fn() { ask().reason }, fn() { @sf.ask_note }) |> ignore
    })
    // 1. Requested item (query · uri) — shown in every state
    b.show(fn() { ask().query != "" || ask().uri != "" }, fn(s) {
      vault_runs_node(
        s,
        fn() { pw_labelled_runs(tr("web-pages.passwords.card.labelRequest"), pw_requested_text(ask())) },
        pw_detail_value,
      )
      |> ignore
    })
    // 2. Matched item with its source (Bitwarden / 1Password)
    b.show(fn() { ask().matched_item_name != "" }, fn(s) {
      vault_runs_node(
        s,
        fn() {
          let a = ask()
          let src = pw_provider_label(a.provider)
          pw_labelled_runs(tr("web-pages.passwords.card.labelMatched"), a.matched_item_name + "（" + src + "）", emphasis=true)
        },
        pw_detail_strong,
      )
      |> ignore
    })
    // 3. Delivery mode (proxy / env / file / ssh — env & file highlighted as warning)
    b.show(fn() { ask().mode != "" }, fn(s) {
      vault_runs_node(
        s,
        fn() {
          let m = ask().mode
          pw_labelled_runs(tr("web-pages.passwords.card.labelMode"), pw_mode_label(m), warn=m == "env" || m == "file")
        },
        pw_detail_value,
      )
      |> ignore
    })
    // 4. Allowed hosts
    b.show(fn() { !ask().hosts.is_empty() }, fn(s) {
      vault_runs_node(
        s,
        fn() { pw_labelled_runs(tr("web-pages.passwords.card.labelHosts"), ask().hosts.join(", ")) },
        pw_detail_value,
      )
      |> ignore
    })
    // 5. Command (monospaced, wrapped, never ellipsised)
    b.show(fn() { ask().command != "" }, fn(s) {
      @sf.style_node(s, fn() { pw_detail_row })
      @sf.words_node(s, fn() { tr("web-pages.passwords.card.labelCommand") + "：" }, fn() { pw_detail_muted }) |> ignore
      vault_runs_node(s, fn() { [@ui.span(ask().command, mono=true)] }, pw_command_style) |> ignore
    })
  })
  |> ignore
}

///|
/// Render an interactive external password request card in a chat message.
pub fn password_card_node(
  v : @view.View,
  core : Core,
  ws : () -> String,
  ask : () -> PasswordAsked,
  mine : () -> Bool,
) -> Unit {
  let typed_value_field = @ui.Field::new()
  let typed_user_field = @ui.Field::new()
  let typed_pass_field = @ui.Field::new()
  let typed_ssh_field = @ui.Field::new()
  let op_run_ref : Ref[@hostapi.OpRun?] = Ref(None)
  let op_run_ver : @signals.Signal[Int] = @signals.signal(0)

  let clear_typed = fn() {
    typed_value_field.set("")
    typed_user_field.set("")
    typed_pass_field.set("")
    typed_ssh_field.set("")
  }

  let deny_call = fn() {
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
          Ok(_) => {
            clear_typed()
            pw_typed_open.remove(a.request)
          }
          Err(e) => (core.say)(error_text(e))
        }
      },
    )
  }

  let open_typed = fn() {
    let id = @signals.untracked(ask).request
    if id != "" {
      pw_typed_open[id] = true
    }
  }

  @sf.ask_card_node(v, fn(c) {
    // Watch any in-flight 1Password `op item get` run and forward the read secret to `password.approve`
    c.reacts(
      fn() {
        let _ = op_run_ver.get()
        match op_run_ref.val {
          Some(r) => r.done()
          None => None
        }
      },
      fn(done_opt) {
        guard done_opt is Some(d) else { return }
        match op_run_ref.val {
          Some(r) => {
            r.end()
            op_run_ref.val = None
            op_run_ver.set(op_run_ver.untracked() + 1)
          }
          None => ()
        }
        let a = @signals.untracked(ask)
        if d.code != 0 {
          pw_pending.remove(a.request)
          (core.say)(tr("web-pages.passwords.opNotSignedInGuide"))
          return
        }
        let (val, user, pass, pk) = op_extract_secret(d.out, a.kind)
        let params : Array[(String, Json)] = [
          ("workspace", str(@signals.untracked(ws))),
          ("request", str(a.request)),
          ("provider", str("1password")),
          ("matchedName", str(if a.matched_item_name != "" { a.matched_item_name } else { a.query })),
        ]
        if pk != "" {
          params.push(("privateKey", str(pk)))
        } else if pass != "" {
          if user != "" {
            params.push(("username", str(user)))
          }
          params.push(("password", str(pass)))
        } else {
          params.push(("value", str(val)))
        }
        (core.call)("password.approve", obj(params), fn(res) {
          pw_pending.remove(a.request)
          match res {
            Ok(_) => ()
            Err(e) => (core.say)(error_text(e))
          }
        })
      },
    )

    password_ask_details_node(c, ask)
    c.pick(
      fn() {
        if !mine() {
          "theirs"
        } else {
          let a = ask()
          if a.answer == "typed" || pw_typed_open.get(a.request).unwrap_or(false) {
            "typed"
          } else if a.answer == "" {
            "approve"
          } else {
            a.answer
          }
        }
      },
      fn(p, mode) {
        let busy = fn() { pw_pending.contains(ask().request) }
        match mode {
          "typed" => {
            @sf.style_node(p, fn() { pw_card_foot_col })
            @sf.words_node(p, fn() { tr("web-pages.passwords.card.typedNote") }, fn() { pw_detail_muted }) |> ignore
            p.pick(
              fn() {
                let a = ask()
                if a.kind == "ssh_key" || a.mode == "ssh" {
                  "ssh"
                } else if a.kind == "login" {
                  "login"
                } else {
                  "token"
                }
              },
              fn(fp, fkind) {
                @sf.style_node(fp, fn() { pw_card_body })
                match fkind {
                  "login" => {
                    @sf.field_node(fp, fn() { tr("web-pages.passwords.card.typedUsername") }, fn(f) {
                      @sf.input_node(f, typed_user_field, label=tr("web-pages.passwords.card.typedUsername"), solid=true)
                      |> ignore
                    })
                    @sf.field_node(fp, fn() { tr("web-pages.passwords.card.typedPassword") }, fn(f) {
                      @sf.input_node(
                        f,
                        typed_pass_field,
                        label=tr("web-pages.passwords.card.typedPassword"),
                        solid=true,
                        secret=true,
                      )
                      |> ignore
                    })
                  }
                  "ssh" =>
                    @sf.field_node(fp, fn() { tr("web-pages.passwords.card.typedSshKey") }, fn(f) {
                      @sf.textarea_node(f, typed_ssh_field, label=tr("web-pages.passwords.card.typedSshKey"))
                      |> ignore
                    })
                  _ =>
                    @sf.field_node(fp, fn() { tr("web-pages.passwords.card.typedValue") }, fn(f) {
                      @sf.input_node(
                        f,
                        typed_value_field,
                        label=tr("web-pages.passwords.card.typedValue"),
                        solid=true,
                        secret=true,
                      )
                      |> ignore
                    })
                }
              },
            )
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.approveTyped") },
                fn() {
                  let a = @signals.untracked(ask)
                  if a.request == "" || pw_pending.contains(a.request) {
                    return
                  }
                  let params : Array[(String, Json)] = [
                    ("workspace", str(@signals.untracked(ws))),
                    ("request", str(a.request)),
                    ("provider", str("typed")),
                    ("matchedName", str(if a.query != "" { a.query } else { a.uri })),
                  ]
                  if a.kind == "ssh_key" || a.mode == "ssh" {
                    params.push(("privateKey", str(typed_ssh_field.text())))
                  } else if a.kind == "login" {
                    params.push(("username", str(typed_user_field.text())))
                    params.push(("password", str(typed_pass_field.text())))
                  } else {
                    params.push(("value", str(typed_value_field.text())))
                  }
                  pw_pending[a.request] = true
                  (core.call)("password.approve", obj(params), fn(res) {
                    pw_pending.remove(a.request)
                    match res {
                      Ok(_) => {
                        clear_typed()
                        pw_typed_open.remove(a.request)
                      }
                      Err(e) => (core.say)(error_text(e))
                    }
                  })
                },
                tone=Primary,
                disabled=busy,
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.deny") },
                deny_call,
                tone=Ghost,
                disabled=busy,
                card_words=true,
              )
              |> ignore
            })
            |> ignore
          }
          "approve" =>
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { fill("web-pages.passwords.card.approveFrom", [("provider", pw_provider_label(ask().provider))]) },
                fn() {
                  let a = @signals.untracked(ask)
                  if a.request == "" || pw_pending.contains(a.request) {
                    return
                  }
                  pw_pending[a.request] = true
                  if a.provider == "1password" && a.matched_id != "" {
                    match op_start_get(a.matched_id, "") {
                      Some(run) => {
                        op_run_ref.val = Some(run)
                        op_run_ver.set(op_run_ver.untracked() + 1)
                      }
                      None => {
                        pw_pending.remove(a.request)
                        (core.say)(tr("web-pages.passwords.opNotInstalledGuide"))
                      }
                    }
                    return
                  }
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
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.deny") },
                deny_call,
                tone=Ghost,
                disabled=busy,
                card_words=true,
              )
              |> ignore
            })
            |> ignore
          "disconnected" => {
            @sf.style_node(p, fn() { pw_card_foot_col })
            @sf.words_node(p, fn() { tr("web-pages.passwords.card.disconnectedGuide") }, fn() { pw_detail_muted }) |> ignore
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.fillOnce") },
                open_typed,
                tone=Primary,
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.goConnect") },
                fn() { (core.push)(Route::Passwords) },
                tone=Ghost,
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.deny") },
                deny_call,
                tone=Ghost,
                disabled=busy,
                card_words=true,
              )
              |> ignore
            })
            |> ignore
          }
          "locked" => {
            @sf.style_node(p, fn() { pw_card_foot_col })
            @sf.words_node(p, fn() { tr("web-pages.passwords.card.lockedGuide") }, fn() { pw_detail_muted }) |> ignore
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.unlock") },
                fn() { (core.push)(Route::Passwords) },
                tone=Primary,
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.fillOnce") },
                open_typed,
                tone=Ghost,
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.deny") },
                deny_call,
                tone=Ghost,
                disabled=busy,
                card_words=true,
              )
              |> ignore
            })
            |> ignore
          }
          "notFound" => {
            @sf.style_node(p, fn() { pw_card_foot_col })
            @sf.words_node(p, fn() { tr("web-pages.passwords.card.notFoundGuide") }, fn() { pw_detail_muted }) |> ignore
            @sf.ask_buttons_node(p, fn(row) {
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.resync") },
                fn() {
                  let a = @signals.untracked(ask)
                  if a.request == "" || pw_pending.contains(a.request) {
                    return
                  }
                  pw_pending[a.request] = true
                  (core.call)(
                    "password.sync",
                    obj([("workspace", str(@signals.untracked(ws)))]),
                    fn(res) {
                      pw_pending.remove(a.request)
                      match res {
                        Ok(_) => ()
                        Err(e) => (core.say)(error_text(e))
                      }
                    },
                  )
                },
                tone=Primary,
                disabled=busy,
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.fillOnce") },
                open_typed,
                tone=Ghost,
                card_words=true,
              )
              |> ignore
              @sf.button_node(
                row,
                fn() { tr("web-pages.passwords.card.deny") },
                deny_call,
                tone=Ghost,
                disabled=busy,
                card_words=true,
              )
              |> ignore
            })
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
}

///|
/// Single-line outcome summary once an external password request has been decided.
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
          if a.provider == "typed" {
            fill("web-pages.passwords.card.grantedTyped", [("name", label)])
          } else {
            fill("web-pages.passwords.card.grantedFrom", [("provider", pw_provider_label(a.provider)), ("name", label)])
          }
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
